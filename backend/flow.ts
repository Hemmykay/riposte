// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Will our routes get filled, and by whom? (owner, research/01 §132)
//
// Natural flow: xSOL's mainnet supply moves only when people mint or redeem xSOL on Hylo, or swap
// hyUSD and xSOL there (liveprice.ts streams it). Up is people buying xSOL at Hylo's price, down is
// people selling. Those are the takers our routes could serve: someone buying xSOL anyway pays
// Hylo's toll (about 1%), so our buy route at about +0.2% saves them money, and the same for sellers
// and the sell route. Each xSOL of that flow can serve a route once: the filler draws on a bank of the
// last 10 minutes' flow on each side, and what it draws is gone. Without a listing on Jupiter or
// Titan these people never see our routes, so this is the most the routes could take, not a promise.
//
// The same people also trade xSOL in its DEX pools (Meteora, Raydium, Orca: about $45K a day on
// 9 Dec), which never moves the supply. Jupiter routes those trades, so with a listing it would send
// them to our routes when we price better: they count as natural flow too, read once a minute from
// GeckoTerminal's public trade feed for xSOL's busiest pools (no key, nothing of ours sent), each
// trade once by its transaction. Arbitrage bots trading between pools are in there as well, so this
// side counts high where the supply counts low.
//
// Once a minute a sample of the open routes against the market goes to route_samples:
//   arb     buy from one side and trade back at once at the market: route price against Jupiter at
//           that size. Fills at once when it clears the filler's arbitrage edge.
//   taker   a natural buyer or seller would rather trade with us than with Hylo or Jupiter: fills as
//           flow arrives, so the wait is the open route's dollars over the flow's dollars a minute.
//   none    no one gains from filling it: the route waits for its price to walk, or for SOL to move.
import * as C from './chain.ts';
import * as J from './jupiter.ts';
import * as LP from './liveprice.ts';
import * as db from './db.ts';
import { R } from './runtime.ts';
import { getSettings } from './settings.ts';
import { fork } from './fork.ts';

const BANK_MS = 10 * 60_000, SAMPLE_MS = 60_000, QUOTE_MS = 50_000;
const events = [];                     // { at, side: 'buy' | 'sell', xsol, left, source } newest last, an hour kept
const seenTx = new Set();             // DEX trades already counted
let lastNav = null, sampleTimer = null, unsub = null;
export const stats = { changes: 0, boughtXsol: 0, soldXsol: 0, drawnBuy: 0, drawnSell: 0, samples: 0, lastSample: null, lastError: null };

// Flow side, from a route's side: the buy route sells xSOL to people buying it; the sell route buys
// xSOL from people selling it.
const sideOf = route => (route === 'buy' ? 'buy' : 'sell');

export function start() {
  stop();
  unsub = LP.onSupply((delta, s) => {
    const side = delta > 0 ? 'buy' : 'sell', xsol = Math.abs(delta), usd = lastNav ? delta * lastNav : null;   // signed like the xSOL
    events.push({ at: Date.now(), side, xsol, left: xsol, source: 'hylo' });
    trim();
    stats.changes++; stats[side === 'buy' ? 'boughtXsol' : 'soldXsol'] += xsol;
    if (db.sql) db.insertFlow({ slot: s.slot ?? null, xsol: delta, usd, supply: s.atoms === null ? null : Number(s.atoms) / 1e6 }).catch(e => { stats.lastError = e.message; });
  });
  LP.startSupply(C.XSOL_ADDR).then(() => console.log(`[flow] xSOL supply ${LP.supply.atoms === null ? 'unread' : (Number(LP.supply.atoms) / 1e6).toFixed(0)}${LP.supply.error ? ` (${LP.supply.error})` : ''}`)).catch(e => { stats.lastError = e.message; console.error('[flow] supply:', e.message); });
  // Fill the last hour from the table, so a restart keeps the bank and the rate.
  if (db.sql) db.recentFlow(Date.now() - 3_600_000).then(rows => {
    for (const r of rows) { if (r.tx) { if (seenTx.has(r.tx)) continue; seenTx.add(r.tx); } const x = Number(r.xsol); events.push({ at: Number(r.at), side: x > 0 ? 'buy' : 'sell', xsol: Math.abs(x), left: Date.now() - Number(r.at) < BANK_MS ? Math.abs(x) : 0, source: r.source }); }
    events.sort((a, b) => a.at - b.at);
  }).catch(() => {});
  sampleTimer = setInterval(() => { dexTrades().catch(e => { stats.dexError = e.message; }); sample().catch(e => { if (stats.lastError !== e.message) console.error('[flow] sample:', e.message); stats.lastError = e.message; }); }, SAMPLE_MS);
}
export function stop() { clearInterval(sampleTimer); sampleTimer = null; if (unsub) unsub(); unsub = null; }

// ---------- DEX trades (GeckoTerminal) ----------
const GT = 'https://api.geckoterminal.com/api/v2/networks/solana';
let pools = [], poolsAt = 0;
async function gt(path) {
  const r = await fetch(GT + path, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`GeckoTerminal ${r.status}`);
  return r.json();
}
async function dexTrades() {
  if (Date.now() - poolsAt > 3_600_000) {
    // xSOL's four busiest pools by the day's volume, refreshed hourly.
    const p = await gt(`/tokens/${C.XSOL_ADDR}/pools?page=1`);
    pools = (p.data ?? []).map(x => ({ id: x.attributes.address, vol: Number(x.attributes.volume_usd?.h24 ?? 0) })).sort((a, b) => b.vol - a.vol).slice(0, 4).map(x => x.id);
    poolsAt = Date.now();
  }
  const cut = Date.now() - 3_600_000;
  for (const pool of pools) {
    const t = await gt(`/pools/${pool}/trades`);
    for (const x of t.data ?? []) {
      const a = x.attributes, tx = a.tx_hash, at = Date.parse(a.block_timestamp);
      if (!tx || seenTx.has(tx) || !(at >= cut)) continue;
      const buying = a.to_token_address === C.XSOL_ADDR, selling = a.from_token_address === C.XSOL_ADDR;
      if (buying === selling) continue;
      const xsol = Number(buying ? a.to_token_amount : a.from_token_amount), usd = Number(a.volume_in_usd);
      if (!(xsol > 0)) continue;
      seenTx.add(tx);
      const side = buying ? 'buy' : 'sell';
      events.push({ at, side, xsol, left: Date.now() - at < BANK_MS ? xsol : 0, source: 'dex' });
      stats.dexTrades = (stats.dexTrades ?? 0) + 1;
      if (db.sql) db.insertFlow({ xsol: buying ? xsol : -xsol, usd: Number.isFinite(usd) ? (buying ? usd : -usd) : null, source: 'dex', tx, at }).catch(() => {});
    }
  }
  events.sort((a, b) => a.at - b.at);
  trim();
  if (seenTx.size > 20_000) seenTx.clear();
  stats.dexError = null;
}

function trim() { const cut = Date.now() - 3_600_000; while (events.length && events[0].at < cut) events.shift(); }

// xSOL of natural flow on this side still in the bank (the last 10 minutes, not yet drawn).
export function banked(route) {
  const side = sideOf(route), cut = Date.now() - BANK_MS;
  return events.reduce((a, e) => (e.side === side && e.at >= cut ? a + e.left : a), 0);
}
// Draws up to `xsol` from the bank, oldest first; returns what was drawn.
export function draw(route, xsol) {
  const side = sideOf(route), cut = Date.now() - BANK_MS;
  let need = xsol;
  for (const e of events) {
    if (need <= 0) break;
    if (e.side !== side || e.at < cut || e.left <= 0) continue;
    const t = Math.min(e.left, need); e.left -= t; need -= t;
  }
  const got = xsol - need;
  stats[side === 'buy' ? 'drawnBuy' : 'drawnSell'] += got;
  return got;
}
// Natural flow on this side over the last hour, in xSOL.
const hourOf = side => events.reduce((a, e) => (e.side === side && e.at >= Date.now() - 3_600_000 ? a + e.xsol : a), 0);

// Jupiter at $1K and $10K each way, at most every 50 s (the filler asks its own sizes as it fills).
const quotes = new Map();
async function jupBps(buy, usd, nav) {
  if (!fork.live) return null;
  const k = `${buy ? 'buy' : 'sell'}:${usd}`, hit = quotes.get(k);
  if (hit && Date.now() - hit.at < QUOTE_MS) return hit.bps;
  let bps = null;
  try {
    if (buy) { const q = await J.marketQuote(C.STABLE_ADDR, C.XSOL_ADDR, BigInt(Math.round(usd * 1e6))); bps = ((Number(q.inAtoms) / Number(q.outAtoms)) / nav - 1) * 1e4; }
    else { const x = BigInt(Math.round(usd / nav * 1e6)); const q = await J.marketQuote(C.XSOL_ADDR, C.STABLE_ADDR, x); bps = ((Number(q.outAtoms) / Number(q.inAtoms)) / nav - 1) * 1e4; }
  } catch {}
  quotes.set(k, { at: Date.now(), bps });
  return bps;
}

const firstSeen = new Map();           // route key -> when this process first saw it open
const xs = a => Number(a) / 1e6;
const r2 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

async function sample() {
  if (!R.ready || !R.fork || !db.sql) return;
  const snap = await C.snapshot({});
  if (!snap.pool || !snap.market.ready) return;
  const m = snap.market, nav = m.nav, P = snap.pool.params;
  if (lastNav === null) db.priceFlow(nav).catch(() => {});
  lastNav = nav;
  const settings = (await getSettings()).filler;
  const now = Date.now(), seen = new Set();
  const side = (n, route) => {
    const open = snap.shorts.filter(s => s.side === n && s.fill > 0n);
    if (!open.length) return null;
    const x = open.reduce((a, s) => a + xs(s.fill), 0);
    let age = 0;
    for (const s of open) { const k = `${s.address}:${s.side}`; seen.add(k); if (!firstSeen.has(k)) firstSeen.set(k, now); age = Math.max(age, now - firstSeen.get(k)); }
    // The price a filler taking the whole route would get (one price per fill, research/01 §102).
    const best = open[0], price = C.routePriceFor(best, best.fill, m, P).price;
    return { x, usd: x * nav, bps: (price / nav - 1) * 1e4, age: Math.round(age / 1000), route };
  };
  const buy = side(1, 'buy'), sell = side(2, 'sell');
  for (const k of firstSeen.keys()) if (!seen.has(k)) firstSeen.delete(k);
  const [jb1, jb10, js1, js10] = [await jupBps(true, 1000, nav), await jupBps(true, 10_000, nav), await jupBps(false, 1000, nav), await jupBps(false, 10_000, nav)];
  const near = (o, a, b) => (o && o.usd > 5000 ? b : a) ?? b ?? a;   // the quote nearest the route's size
  const hyloBuy = m.canBuy ? m.hyloBuyBps : null, hyloSell = m.canSell ? m.hyloSellBps : null;
  // Buy route (we sell xSOL at +bps): an arb sells it back at Jupiter's bid; a natural buyer's
  // alternative is the cheaper of Jupiter's ask and Hylo's.
  const jb = near(buy, jb1, jb10), js = near(sell, js1, js10), jsb = near(buy, js1, js10), jbs = near(sell, jb1, jb10);
  const altBuy = [jb, hyloBuy].filter(v => v != null).reduce((a, b) => Math.min(a, b), Infinity);
  const altSell = [js, hyloSell].filter(v => v != null).reduce((a, b) => Math.max(a, b), -Infinity);
  const arbBuy = buy && jsb != null ? jsb - buy.bps : null;
  const arbSell = sell && jbs != null ? sell.bps - jbs : null;
  const takerBuy = buy && Number.isFinite(altBuy) ? altBuy - buy.bps : null;
  const takerSell = sell && Number.isFinite(altSell) ? sell.bps - altSell : null;
  const flowBuy = hourOf('buy') * nav, flowSell = hourOf('sell') * nav;
  const eta = (o, arb, taker, flowUsdHour) => {
    if (!o) return [null, null];
    if (arb != null && arb >= settings.arbBps) return [0, 'arb'];
    if (taker != null && taker >= (settings.takerBps ?? 20)) return flowUsdHour > 0 ? [o.usd / (flowUsdHour / 60), 'natural flow'] : [null, 'natural flow, none this hour'];
    return [null, 'no one profits'];
  };
  const [etaBuy, whoBuy] = eta(buy, arbBuy, takerBuy, flowBuy), [etaSell, whoSell] = eta(sell, arbSell, takerSell, flowSell);
  await db.insertRouteSample({
    fork_id: R.fork.id, sol: m.sol, nav, book_lev: r2(C.bookLevE4(snap) === null ? null : C.bookLevE4(snap) / 1e4),
    buy_open_xsol: buy?.x ?? 0, buy_open_usd: r2(buy?.usd ?? 0), buy_bps: r2(buy?.bps), buy_age_s: buy?.age ?? null,
    sell_open_xsol: sell?.x ?? 0, sell_open_usd: r2(sell?.usd ?? 0), sell_bps: r2(sell?.bps), sell_age_s: sell?.age ?? null,
    jup_buy_1k_bps: r2(jb1), jup_buy_10k_bps: r2(jb10), jup_sell_1k_bps: r2(js1), jup_sell_10k_bps: r2(js10),
    hylo_buy_bps: r2(hyloBuy), hylo_sell_bps: r2(hyloSell), flow_buy_usd_1h: r2(flowBuy), flow_sell_usd_1h: r2(flowSell),
    arb_buy_bps: r2(arbBuy), arb_sell_bps: r2(arbSell), taker_buy_bps: r2(takerBuy), taker_sell_bps: r2(takerSell),
    eta_buy_min: r2(etaBuy), eta_sell_min: r2(etaSell), who_buy: whoBuy, who_sell: whoSell,
  });
  stats.samples++; stats.lastSample = now; stats.lastError = null;
}

export const view = () => ({ ...stats, supply: { ...LP.supply, atoms: LP.supply.atoms === null ? null : Number(LP.supply.atoms) / 1e6 }, bankBuy: banked('buy'), bankSell: banked('sell'), hourBuy: hourOf('buy'), hourSell: hourOf('sell') });
