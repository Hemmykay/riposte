// The filler: a market maker that fills the pool's routes from its own wallet, the way an
// outside filler (a person, a searcher bot) would. It holds hyUSD and xSOL. Every few seconds,
// for the best open route each way, it compares the route's price with the best price it could
// trade back at elsewhere at the same size: Hylo's swap (when that way is open) and Jupiter.
//   arb    the route beats the best price elsewhere by `arbBps`: fill, then trade back there.
//   stock  the route beats NAV by `mmBps` and the fill keeps the wallet's book balanced (the
//          token it pays with stays at least 35% of what it holds, at NAV): fill, keep the
//          other token. A market maker that holds xSOL marks it at NAV, not at the exit price. Hylo's builders saw fills bunch at the edge of their zones (Slack,
//          1 Dec): a filler waits for a route's price to walk to it, so this one does too.
//   wait   neither: the route's price keeps walking and the filler looks again.
// It signs with a throwaway key (demo/.keys/filler.json) through the same prepare/submit path
// as everyone else, so on the pages it is a plain address. Only the admin sees it named.
import * as C from './chain.mjs';
import * as J from './jupiter.mjs';
import { R } from './runtime.mjs';
import { getSettings } from './settings.mjs';
import { FILLER, runAs, fork } from './fork.mjs';

const EVERY_MS = 5000, QUOTE_MS = 15_000;
let timer = null, busy = false, lastRun = 0;
export const stats = { looks: 0, fills: 0, arbs: 0, stock: 0, tradesBack: 0, tradeBackFailed: 0, volumeUsd: 0, edgeUsd: 0, lastRun: 0, lastError: null };
export const decisions = [];                 // the newest first, at most 60: the admin's view
const remember = d => { decisions.unshift({ at: Date.now(), ...d }); decisions.length = Math.min(decisions.length, 60); };

export function start() { stop(); timer = setInterval(() => { run().catch(e => { stats.lastError = e.message; }); }, EVERY_MS); }
export function stop() { if (timer) clearInterval(timer); timer = null; }
export const address = () => FILLER.address;

// Jupiter, asked at most every 15 seconds for each way and size (a real searcher would ask
// more often; this keeps the free API quiet).
const quotes = new Map();
// Hylo's swap trades xSOL against hyUSD. The filler holds USDC (research/01 §47), so it trades back on Jupiter only.
const HYLO_BACK = C.STABLE_ADDR === C.HYUSD_ADDR;
async function jupiter(sell, atoms) {
  // Jupiter prices mainnet. With SOL's price moved by hand the fork is another market: skip it.
  if (!fork.live) return { at: Date.now(), atoms, price: null, error: 'SOL is moved by hand, so mainnet prices do not apply' };
  const k = sell ? 'sell' : 'buy', hit = quotes.get(k);
  if (hit && Date.now() - hit.at < QUOTE_MS && Math.abs(Number(hit.atoms - atoms)) <= Number(atoms) / 4) return hit;
  const [inMint, outMint] = sell ? [C.XSOL_ADDR, C.STABLE_ADDR] : [C.STABLE_ADDR, C.XSOL_ADDR];
  try {
    const q = await J.marketQuote(inMint, outMint, atoms);
    // the price of one xSOL in hyUSD, either way
    const price = sell ? Number(q.outAtoms) / Number(q.inAtoms) : Number(q.inAtoms) / Number(q.outAtoms);
    const r = { at: Date.now(), atoms, price, labels: q.labels, impactBps: q.impactBps };
    quotes.set(k, r);
    return r;
  } catch (e) { const r = { at: Date.now(), atoms, price: null, error: e.message }; quotes.set(k, r); return r; }
}

const xs = a => Number(a) / 1e6;
// A route the program refused is left alone for a minute (its snapshot was a moment old), and
// one with less than $10 left is dust not worth a transaction.
const resting = new Map();
const rest = s => resting.set(`${s.address}:${s.side}`, Date.now() + 60_000);
const awake = s => (resting.get(`${s.address}:${s.side}`) ?? 0) < Date.now();
const MIN_USD = 10;
const bpsOf = (a, b) => (a / b - 1) * 1e4;

export async function run({ force = false } = {}) {
  if (busy || !R.ready || !R.fork) return;
  if (!force && Date.now() - lastRun < EVERY_MS - 200) return;
  const settings = (await getSettings()).filler;
  if (!settings.on) return;
  busy = true; lastRun = Date.now();
  try {
    const snap = await C.snapshot({ fresh: true });
    if (!snap.pool || !snap.market.ready) return;
    stats.lastRun = Date.now();
    const m = snap.market, nav = m.nav;
    const open = s => s.fill > 0n && xs(s.fill) * nav >= MIN_USD && awake(s);
    const sells = snap.shorts.filter(s => s.side === 2 && open(s)).sort((a, b) => (a.price > b.price ? -1 : 1));
    const buys = snap.shorts.filter(s => s.side === 1 && open(s)).sort((a, b) => (a.price < b.price ? -1 : 1));
    if (!sells.length && !buys.length) return;
    stats.looks++;
    const maxX = BigInt(Math.floor(settings.maxUsd / nav * 1e6));
    if (sells[0]) await sellRoute(sells[0], { m, nav, w: await C.walletView(FILLER.address), settings, maxX });
    if (buys[0]) await buyRoute(buys[0], { m, nav, w: await C.walletView(FILLER.address), settings, maxX });
    stats.lastError = null;
  } finally { busy = false; }
}

// The pool buys xSOL back: the filler sells xSOL at the route's bid, and could buy it back
// on Hylo's swap (hyUSD to xSOL, open under Hylo's 150%) or on Jupiter.
// How much of `pay` the wallet can spend and still hold 35% of its book in it.
const MIN_SHARE = 0.35;
const spareOf = (payUsd, bookUsd) => Math.max(0, payUsd - MIN_SHARE * bookUsd);

async function sellRoute(s, { m, nav, w, settings, maxX }) {
  let take = [s.fill, maxX, w.xsol].reduce((a, b) => (a < b ? a : b));
  const bid = Number(s.price) / 1e9;
  const venues = [];
  if (HYLO_BACK && m.canBuy) venues.push({ venue: 'hylo', price: nav * (1 + m.hyloBuyBps / 1e4) });
  const j = await jupiter(false, BigInt(Math.floor(xs(take) * bid * 1e6)) || 1_000_000n);
  if (j.price) venues.push({ venue: 'jupiter', price: j.price });
  venues.sort((a, b) => a.price - b.price);                        // the cheapest place to buy xSOL back
  const best = venues[0] ?? null;
  const base = { route: 'sell', short: s.id, routeBps: bpsOf(bid, nav), hyloBps: m.canBuy ? m.hyloBuyBps : null, jupiterBps: j.price ? bpsOf(j.price, nav) : null, jupiterRoute: j.labels ?? null };
  const arbEdge = best ? bpsOf(bid, best.price) : null, stockEdge = bpsOf(bid, nav);
  if (best && arbEdge >= settings.arbBps && take > 0n) return fill('arb', s, take, bid, { ...base, edgeBps: arbEdge, venue: best.venue, backPrice: best.price }, nav);
  const spare = BigInt(Math.floor(spareOf(xs(w.xsol) * nav, xs(w.stable) + xs(w.xsol) * nav) / nav * 1e6));
  if (take > spare) take = spare;
  if (stockEdge >= settings.mmBps && take > 0n) return fill('stock', s, take, bid, { ...base, edgeBps: stockEdge }, nav);
  remember({ ...base, action: 'wait', edgeBps: arbEdge ?? stockEdge, reason: take <= 0n ? 'Holding too little xSOL to sell more' : best ? `Best elsewhere is ${best.venue === 'hylo' ? "Hylo's swap" : 'Jupiter'} at ${bpsOf(best.price, nav).toFixed(1)} bps; the route pays ${base.routeBps.toFixed(1)} bps` : 'No other place to buy xSOL back' });
}

// The pool sells lent xSOL: the filler buys at the route's ask, and could sell it on Hylo's
// swap (xSOL to hyUSD, open at Hylo's 150% or more) or on Jupiter.
async function buyRoute(s, { m, nav, w, settings, maxX }) {
  const ask = Number(s.price) / 1e9;
  let take = [s.fill, maxX, BigInt(Math.floor(xs(w.stable) / ask * 1e6))].reduce((a, b) => (a < b ? a : b));
  const venues = [];
  if (HYLO_BACK && m.canSell) venues.push({ venue: 'hylo', price: nav * (1 + m.hyloSellBps / 1e4) });
  const j = await jupiter(true, take > 0n ? take : 1_000_000n);
  if (j.price) venues.push({ venue: 'jupiter', price: j.price });
  venues.sort((a, b) => b.price - a.price);                        // the best place to sell xSOL
  const best = venues[0] ?? null;
  const base = { route: 'buy', short: s.id, routeBps: bpsOf(ask, nav), hyloBps: m.canSell ? m.hyloSellBps : null, jupiterBps: j.price ? bpsOf(j.price, nav) : null, jupiterRoute: j.labels ?? null };
  const arbEdge = best ? bpsOf(best.price, ask) : null, stockEdge = bpsOf(nav, ask);
  if (best && arbEdge >= settings.arbBps && take > 0n) return fill('arb', s, take, ask, { ...base, edgeBps: arbEdge, venue: best.venue, backPrice: best.price }, nav);
  const spare = BigInt(Math.floor(spareOf(xs(w.stable), xs(w.stable) + xs(w.xsol) * nav) / ask * 1e6));
  if (take > spare) take = spare;
  if (stockEdge >= settings.mmBps && take > 0n) return fill('stock', s, take, ask, { ...base, edgeBps: stockEdge }, nav);
  remember({ ...base, action: 'wait', edgeBps: arbEdge ?? stockEdge, reason: take <= 0n ? 'Holding too little USDC to buy more' : best ? `Best elsewhere is ${best.venue === 'hylo' ? "Hylo's swap" : 'Jupiter'} at ${bpsOf(best.price, nav).toFixed(1)} bps; the route asks ${base.routeBps.toFixed(1)} bps` : 'No other place to sell xSOL' });
}

async function fill(mode, s, take, price, d, nav) {
  const sell = d.route === 'sell';
  const amount = sell ? xs(take).toFixed(6) : xs((take * s.price + 999_999_999n) / 1_000_000_000n).toFixed(6);
  const r = await runAs(FILLER, sell ? 'sell_to_pool' : 'buy_from_pool', { amount }, { quiet: true }).catch(e => ({ ok: false, message: e.message }));
  if (!r?.ok) { rest(s); remember({ ...d, action: 'refused', mode, xsol: xs(take), reason: `${r?.message ?? 'refused'}. Leaving this route for a minute.` }); return; }
  const usdV = xs(take) * price;
  stats.fills++; stats.volumeUsd += usdV; stats[mode === 'arb' ? 'arbs' : 'stock']++;
  stats.edgeUsd += usdV * d.edgeBps / 1e4;
  const out = { ...d, action: 'fill', mode, xsol: xs(take), usd: usdV, edgeUsd: usdV * d.edgeBps / 1e4 };
  if (mode === 'arb') {
    // Trade back where it was cheapest: the xSOL sold is bought back, or the xSOL bought is sold.
    const atoms = sell ? BigInt(Math.floor(usdV * 1e6)) : take;
    const back = await runAs(FILLER, 'market_swap', { venue: d.venue, direction: sell ? 'buy' : 'sell', atoms: String(atoms) }, { quiet: true }).catch(e => ({ ok: false, message: e.message }));
    if (back?.ok) { stats.tradesBack++; out.tradeBack = `${d.venue === 'hylo' ? "Hylo's swap" : 'Jupiter'}`; }
    else { stats.tradeBackFailed++; out.tradeBack = null; out.reason = `Kept the stock: the trade back was refused (${String(back?.message ?? '').slice(0, 120)})`; }
  }
  remember(out);
}

export const view = () => ({ address: FILLER.address, stats, decisions: decisions.slice(0, 40), quotes: Object.fromEntries([...quotes.entries()].map(([k, q]) => [k, { at: q.at, price: q.price, route: q.labels ?? null, impactBps: q.impactBps ?? null, error: q.error ?? null }])) });
