// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The backend. One process: the JSON API, the frontend's files, the keeper, and (while this
// is a local fork) surfpool itself. It listens on this machine only.
//
//   bun backend/server.ts        from xasset-shorts/
//
// Reads go to the chain and to Postgres. Writes are never signed here for a user: the app asks
// for a prepared transaction, the wallet signs it, and the app sends the signature back.
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import * as L from '../demo/lib.ts';
import { FRONTEND, HOST, PORT, PROJECT } from './config.ts';
import * as C from './chain.ts';
import * as db from './db.ts';
import { R, label, adminLabel } from './runtime.ts';
import { ACTIONS, prepare, submit } from './actions.ts';
import * as J from './jupiter.ts';
import * as F from './fork.ts';
import * as K from './keeper.ts';
import * as Filler from './filler.ts';
import * as Flow from './flow.ts';
import * as A from './auth.ts';
import { getSettings, setSetting, withPrefs } from './settings.ts';
import { getMany } from './solana.ts';
import { readHyloAssets } from '../demo/hylo-live.ts';

const { UserError, tok } = C;
const step = s => { R.step = s; console.log('[backend]', s); };

// ---------- start ----------
async function boot() {
  try {
    step('Connecting to Postgres');
    await db.connect();
    const history = join(PROJECT, 'simulations/xsol90.json');
    if (existsSync(history)) {
      step('Loading the xSOL price history');
      await db.importPriceHistory('xSOL', JSON.parse(readFileSync(history, 'utf8')).prices);
    }
    // SOL's 90 days, for the Short page's SOL price and its 24-hour change.
    const solHistory = join(PROJECT, 'simulations/sol90.json');
    if (existsSync(solHistory)) await db.importPriceHistory('SOL', JSON.parse(readFileSync(solHistory, 'utf8')).prices);
    step('Starting the local fork');
    await F.startSurfpool();
    R.firstAdmin = F.ADMIN.address;
    await F.bootstrap(step);
    R.ready = true; R.error = null;
    step('Ready');
    K.start();
  } catch (e) {
    R.error = e.message;
    console.error('[backend] could not start:', e);
  }
}
function restartFork() {
  if (!R.ownsFork) throw new UserError('This fork was started outside the app, so the app cannot restart it. Stop it yourself, then start the backend again.');
  R.ready = false; R.error = null;
  K.stop();
  (async () => {
    try {
      step('Stopping the fork');
      if (R.fork) await db.endFork(R.fork.id);
      R.fork = null;
      await F.stopSurfpool();
      step('Starting a fresh fork');
      await F.startSurfpool();
      await F.bootstrap(step);
      R.ready = true;
      step('Ready');
      K.start();
    } catch (e) { R.error = e.message; console.error('[backend] restart failed:', e); }
  })();
  return { ok: true, message: 'Starting a fresh fork. It takes about half a minute.' };
}

// ---------- what the pages read ----------
// Positions as Hylo shows them (research/01 §50): one opens when the wallet goes from no rxSOL to some
// and closes when it is back to none. Sales use up the oldest lots first, so the open position's entry
// value is what the rxSOL still held cost. Values in USDC; prices are per rxSOL.
function positionsOf(trades, wallet, perShareOf, now) {
  const closed = []; let cur = null;
  for (const t of trades) {
    const d = t.data ?? {}, shares = Number(d.shares), amount = Number(d.usd) || 0, at = t.chain_unix === null ? now : Number(t.chain_unix);
    if (!(shares > 0)) continue;
    const bought = t.wallet === wallet && (d.cat === 'open' || d.cat === 'add' || d.cat === 'trade');
    const sold = (d.cat === 'takeout' && t.wallet === wallet) || (d.cat === 'trade' && d.seller === wallet);
    if (bought) {
      cur ??= { openedAt: at, bought: 0, boughtShares: 0, sold: 0, soldShares: 0, lots: [], realised: 0, book: d.short, trades: [] };
      cur.trades.push({ at, action: 'Buy', shares, price: amount / shares, usd: amount, sig: t.signature ?? null });
      cur.bought += amount; cur.boughtShares += shares; cur.book = d.short;
      cur.lots.push({ shares, cost: amount, sol: Number(d.sol) || null });
    } else if (sold && cur) {
      let left = shares, cost = 0;
      while (left > 1e-9 && cur.lots.length) {
        const l = cur.lots[0], take = Math.min(left, l.shares), part = l.cost * take / l.shares;
        l.shares -= take; l.cost -= part; cost += part; left -= take;
        if (l.shares <= 1e-9) cur.lots.shift();
      }
      cur.sold += amount; cur.soldShares += shares; cur.realised += amount - cost;
      cur.trades.push({ at, action: 'Sell', shares, price: amount / shares, usd: amount, sig: t.signature ?? null });
      const held = cur.lots.reduce((a, l) => a + l.shares, 0);
      if (held <= Math.max(1e-6, cur.boughtShares * 1e-6)) {
        closed.push({ asset: 'rxSOL', openedAt: cur.openedAt, closedAt: at, entry: cur.bought, entryAvg: cur.bought / cur.boughtShares, close: cur.sold, closeAvg: cur.sold / Math.max(cur.soldShares, 1e-12), pnl: cur.sold - cur.bought, pnlPct: cur.bought > 0 ? (cur.sold / cur.bought - 1) * 100 : 0, days: Math.floor((at - cur.openedAt) / 86_400), trades: cur.trades });
        cur = null;
      }
    }
  }
  let active = null;
  if (cur) {
    const held = cur.lots.reduce((a, l) => a + l.shares, 0), cost = cur.lots.reduce((a, l) => a + l.cost, 0), per = perShareOf(cur.book);
    const priced = cur.lots.filter(l => l.sol), w = priced.reduce((a, l) => a + l.cost, 0);
    active = { asset: 'rxSOL', book: cur.book, openedAt: cur.openedAt, held, entry: cost, entryAvg: held > 0 ? cost / held : 0, value: held * per, priceNow: per,
      pnl: held * per - cost, pnlPct: cost > 0 ? (held * per / cost - 1) * 100 : 0, realised: cur.realised, days: Math.floor((now - cur.openedAt) / 86_400), trades: cur.trades,
      entrySol: w > 0 ? priced.reduce((a, l) => a + l.sol * l.cost, 0) / w : null };
  }
  return { active: active ? [active] : [], closed: closed.reverse() };
}

// First in, first out (research/01 §48): every buy of rxSOL is a lot with its cost and SOL's price then.
// A sale uses up the oldest lots first; what it was paid over their cost is realised profit. What is
// left is what the wallet holds, at its cost, with the SOL price it was entered at (cost-weighted).
function fifo(trades, short, wallet) {
  const lots = []; let realised = 0;
  const use = (shares, proceeds) => {
    let left = shares, cost = 0;
    while (left > 1e-9 && lots.length) {
      const l = lots[0], take = Math.min(left, l.shares), part = l.cost * take / l.shares;
      l.shares -= take; l.cost -= part; cost += part; left -= take;
      if (l.shares <= 1e-9) lots.shift();
    }
    realised += proceeds - cost;
  };
  for (const t of trades) {
    const d = t.data ?? {};
    if (d.short !== short || !(Number(d.shares) > 0)) continue;
    const shares = Number(d.shares), amount = Number(d.usd) || 0, at = t.chain_unix === null ? null : Number(t.chain_unix);
    const buyer = t.wallet === wallet && (d.cat === 'open' || d.cat === 'add' || d.cat === 'trade');
    if (buyer) lots.push({ shares, cost: amount, sol: Number(d.sol) || null, at });
    else if (d.cat === 'takeout' && t.wallet === wallet) use(shares, amount);
    else if (d.cat === 'trade' && d.seller === wallet) use(shares, amount);
  }
  const held = lots.reduce((a, l) => a + l.shares, 0), cost = lots.reduce((a, l) => a + l.cost, 0);
  const priced = lots.filter(l => l.sol), w = priced.reduce((a, l) => a + l.cost, 0);
  return { shares: held, cost, realised, firstAt: lots[0]?.at ?? null, entrySol: w > 0 ? priced.reduce((a, l) => a + l.sol * l.cost, 0) / w : null,
    lots: lots.map(l => ({ shares: l.shares, cost: l.cost, sol: l.sol, at: l.at })) };
}

const DECIMALS = { [C.HYUSD_ADDR]: 6, [C.STABLE_ADDR]: 6, [C.XSOL_ADDR]: 6, [C.WSOL_ADDR]: 9 };
const tokenList = s => { const seen = new Map(); for (const t of [...s.jupiter.shortTokens, ...s.jupiter.lendTokens]) seen.set(t.mint, t); return [...seen.values()]; };
const fillerName = f => (f.filler === 'hylo' ? 'xSOL swap' : f.filler ? label(f.filler) : 'Inside the pool');

async function state(walletAddr) {
  const base = { ready: R.ready, step: R.step, error: R.error, mode: R.mode, ownsFork: R.ownsFork, live: R.ready ? F.liveFeed() : null };
  if (!R.ready) return base;
  if (walletAddr) C.parseAddress(walletAddr, 'wallet address');
  const [snap, settings] = await Promise.all([C.snapshot(), getSettings()]);
  const tokens = tokenList(settings), forkId = R.fork.id;
  const [wallets, view, fills, events, totals, hours, counts, closed, rows] = await Promise.all([
    F.testWalletBalances(snap.pool?.admin ?? null),
    walletAddr ? C.walletView(walletAddr, tokens) : null,
    db.listFills(forkId, 40), db.listEvents(forkId, 40), db.fillTotals(forkId), db.hourly(forkId, 8), db.shortCounts(forkId),
    walletAddr ? db.closedShorts(forkId, walletAddr, 30) : [], db.liveShorts(forkId),
  ]);
  const trades = walletAddr ? await db.walletTrades(forkId, walletAddr) : [];
  const { market, pool } = snap, nav = market.nav, mode = pool?.controls.hyloMode ?? 0;
  const openedAt = new Map(rows.map(r => [r.address, r.opened_unix === null ? null : Number(r.opened_unix)]));
  const shorts = snap.shorts.map(s => {
    // The shorter's value stops at zero. Past that, the shortfall is the lenders' (`hole`), not the shorter's.
    const reserve = tok(s.reserve), debt = tok(s.debt), deposited = tok(s.deposited), equity = reserve - debt * nav;
    const value = Math.max(0, equity), hole = Math.max(0, -equity);
    const wiped = s.levE4 !== null ? s.levE4 >= 99_999_999 : equity <= 0;
    const lev = wiped ? null : s.levE4 !== null ? s.levE4 / 1e4 : debt > 0 ? (market.lev * debt * nav) / value : 0;
    const created = s.owner === walletAddr;
    const hyloOpen = s.side === 2 ? market.canBuy : s.side === 1 ? market.canSell : false;
    // Shares (research/01 §36): who holds this rxSOL, what a share is worth, and what is for sale.
    const shares = tok(s.shares), perShare = shares > 0 ? value / shares : 0;
    const stakes = (snap.stakes ?? []).filter(x => x.short === s.address);
    const listings = (snap.listings ?? []).filter(x => x.short === s.address)
      .map(l => ({ seller: l.seller, sellerLabel: label(l.seller), shares: tok(l.shares), price: Number(l.priceE9) / 1e9, listedAt: l.listedAt, mine: l.seller === walletAddr }))
      .map(l => ({ ...l, cost: l.shares * l.price, vsValue: perShare > 0 ? (l.price / perShare - 1) * 100 : 0 }))
      .sort((a, b) => a.price - b.price);
    const listedBy = new Map(listings.map(l => [l.seller, l.shares]));
    const holders = [...new Set([...stakes.map(x => x.holder), ...listings.map(l => l.seller)])].map(h => {
      const st = stakes.find(x => x.holder === h), own = tok(st?.shares ?? 0n) + (listedBy.get(h) ?? 0);
      return { holder: h, label: label(h), shares: own, pct: shares > 0 ? own / shares * 100 : 0, creator: h === s.owner, me: h === walletAddr };
    }).sort((a, b) => b.shares - a.shares);
    const myStake = walletAddr ? stakes.find(x => x.holder === walletAddr) : null;
    const myListing = listings.find(l => l.mine) ?? null;
    const myListedPaid = walletAddr ? tok((snap.listings ?? []).find(x => x.short === s.address && x.seller === walletAddr)?.paid ?? 0n) : 0;
    const lots = walletAddr ? fifo(trades, s.address, walletAddr) : null;
    const my = myStake || myListing ? (() => {
      const held = tok(myStake?.shares ?? 0n), listed = myListing?.shares ?? 0, own = held + listed;
      // Paid in is what the rxSOL still held cost, first in, first out (research/01 §48). The chain's
      // running total (Stake::paid) is the fallback when the feed has no record of a buy.
      const fromLots = lots && Math.abs(lots.shares - own) <= Math.max(0.01, own * 1e-4);
      const paid = fromLots ? lots.cost : tok(myStake?.paid ?? 0n) + myListedPaid;
      const v = own * perShare;
      return { shares: own, held, listed, pct: shares > 0 ? own / shares * 100 : 0, value: v, paid, pnl: v - paid, all: myStake ? myStake.shares === s.shares : false, listing: myListing,
        entrySol: fromLots ? lots.entrySol : null, firstAt: fromLots ? lots.firstAt : null, realised: lots ? lots.realised : 0, lots: fromLots ? lots.lots : null };
    })() : null;
    const mine = !!my;
    return {
      address: s.address, owner: s.owner, ownerLabel: label(s.owner), mine, created, my, id: s.id, reserve, debt, deposited, value, hole, pnl: value - deposited,
      shares, perShare, holders, listings, banded: s.banded, trim: s.trim,
      cr: debt > 0 ? reserve / (debt * nav) : null, lev, wiped, closing: s.closing, side: s.side, since: s.since, bps: s.bps,
      price: Number(s.price) / 1e9, own: Number(s.own) / 1e9, firstBps: s.firstBps, fill: tok(s.fill), door: tok(s.door ?? 0n), exit: tok(s.exit ?? 0n), exitLast: tok(s.exitLast ?? 0n), lendFee: s.closing ? null : C.usdcLendFee(s.levE4, snap.pool?.params), exitFee: s.closing ? null : C.usdcExitFee(s.levE4), hyloBetter: s.hyloBetter, hyloOpen,
      hyloAllowed: hyloOpen && s.fill > 0n && (s.hyloBetter || mode === 2 || (mode === 1 && !!my?.all)), openedAt: openedAt.get(s.address) ?? null,
    };
  });
  const t = k => tok(totals[k]?.stable ?? 0);
  return {
    ...base,
    program: C.PROGRAM_ADDR, mints: { hyusd: C.HYUSD_ADDR, xsol: C.XSOL_ADDR, stable: C.STABLE_ADDR }, stableSymbol: C.STABLE_SYMBOL,
    chain: { now: snap.now, slot: snap.slot, epoch: snap.epoch, epochEndsIn: Math.round((432_000 - (snap.slot % 432_000)) * 0.4) },
    market: { usdc: market.usdc, navUsd: market.navUsd, sol: market.sol, solStart: market.solStart, nav, navLo: market.navLo, navHi: market.navHi, navStart: market.navStart, cr: market.cr, zone: market.zone, lev: market.lev, canSell: market.canSell, canBuy: market.canBuy, hyloBuyBps: market.hyloBuyBps, hyloSellBps: market.hyloSellBps, threshold: market.threshold, ready: market.ready, notReady: market.notReady },
    pool: pool && {
      address: pool.address, admin: pool.admin, adminLabel: label(pool.admin), pendingAdmin: pool.pendingAdmin, pendingAdminLabel: pool.pendingAdmin && label(pool.pendingAdmin),
      lent: tok(pool.lent), idle: tok(pool.idle), debt: tok(pool.debt), reserve: tok(pool.reserve), badDebt: tok(pool.badDebt), params: pool.params,
      // xSOL one yxSOL pays out now (withdraw_lend): its value as fixed when the yield last vested,
      // or less after a loss. Below 1 after a write-off, above 1 once yield has vested (research/01 §74).
      claimValue: C.claimValue(pool, market, snap.epoch),
      // The daily allowance for yxSOL leaving as xSOL, in USDC (research/01 §103): the cap (0 = none) and what today has used.
      redeem: C.redeemView(pool, nav, snap.now),
      // The protocol's fees (fees.rs, research/01 §38): rates in bps, whether xSOL is scarce now,
      // what the protocol keeps, and what the admin has chosen to pay lenders for losses (§82).
      fees: {
        rates: C.FEES,
        protocol: tok(pool.feeHyusd + pool.backstop), covered: tok(pool.covered), badDebt: tok(pool.badDebt),
        income: tok(pool.protocolIncome), lenders: tok(pool.lenderFees),
      },
      // The borrow rate (interest.rs, research/01 §47): yearly % of the debt's value, paid to lenders.
      borrow: (() => {
        const u = C.utilisationBps(pool), lev = C.bookLevE4(snap), r = C.rateBps(pool, lev), p = pool.params;
        return { rate: r / 100, base: pool.rate.base / 100, mult: C.multiplierBps(pool, lev) / 1e4, ceiling: pool.rate.mult / 1e4,
          bookLev: lev === null ? null : lev / 1e4, edges: { pause: p.sellTrigger / 1e4, start: p.buyTrigger / 1e4, full: p.buyOuter / 1e4 },
          utilisation: u / 100, lenderRate: r * u / 1e4 * (1 - C.HARVEST_FEE_BPS / 1e4) / 100,
          ...(() => {
            // The yxSOL APY as Hylo projects eHYUSD's (docs: Earn Pool, APY Calculation): one whole
            // epoch's yield at the pool as it is now, over what lenders hold, compounded over 182.5
            // epochs a year (research/01 §132). The rate is on the debt's value and paid in xSOL, so in
            // xSOL it is rate x share borrowed whatever xSOL's price; a price move changes it only
            // through the book's leverage (the multiplier) and the routes (the share borrowed). Route
            // gains and losses reach yxSOL's price, not this figure, as Hylo leaves rebalance P&L out.
            const lr = r * u / 1e4 * (1 - C.HARVEST_FEE_BPS / 1e4) / 1e4;
            const vested = C.claimValue(pool, market, snap.epoch), full = C.fullClaimValue(pool, market);
            const pending = Math.max(0, full - vested), left = Math.round((432_000 - (snap.slot % 432_000)) * 0.4);
            const epochRate = lr / 182.5;
            return { lenderApy: (Math.pow(1 + epochRate, 182.5) - 1) * 100, epochYield: epochRate * 100,
              vest: { epoch: pool.vestEpoch, pending: pending * tok(pool.lent), entry: C.fullClaimValue(pool, market, market.navLo), endsIn: left } };
          })(),
          accruedAt: pool.accruedAt, paid: tok(pool.interestPaid),
          pot: tok(pool.harvestHyusd), fee: tok(pool.feeHyusd), harvested: tok(pool.harvestedXasset), usdc: pool.stableMint === C.STABLE_ADDR };
      })(),
      controls: { hyloMode: pool.controls.hyloMode, shortsPaused: pool.controls.shortsPaused, lendingPaused: pool.controls.lendingPaused, reserveCap: tok(pool.controls.reserveCap), redeemCap: tok(pool.redeem.cap) },
      earn: snap.earn && {
        cash: tok(snap.earn.cashAtoms), earning: tok(snap.earn.earningAtoms), principal: tok(pool.earnPrincipal),
        // Not harvested yet: what the pool holds above what it owes shorts, lenders and the protocol.
        yield: Number(snap.earn.cashAtoms + snap.earn.earningAtoms - pool.reserve - pool.harvestHyusd - pool.feeHyusd - pool.backstop) / 1e6, sliceBps: 1500,
        pot: tok(pool.harvestHyusd), fee: tok(pool.feeHyusd), harvested: tok(pool.harvestedXasset),
        nav: pool.earnNav, epoch: pool.earnEpoch, navNow: snap.earn.supply > 0n ? Number(snap.earn.poolAtoms) / Number(snap.earn.supply) : 0,
      },
    },
    wallets,
    wallet: view && {
      address: view.address, label: label(view.address), isAdmin: !!pool && pool.admin === view.address, isPendingAdmin: !!pool && pool.pendingAdmin === view.address,
      sol: Number(view.lamports) / 1e9, hyusd: tok(view.hyusd), stable: tok(view.stable), xsol: tok(view.xsol), lent: tok(view.lent),
      tokens: Object.fromEntries(Object.entries(view.tokens).map(([mint, atoms]) => [mint, Number(atoms) / 10 ** (DECIMALS[mint] ?? tokens.find(x => x.mint === mint)?.decimals ?? 6)])),
    },
    shorts,
    positions: walletAddr ? positionsOf(trades, walletAddr, a => shorts.find(x => x.address === a)?.perShare ?? 0, snap.now) : { active: [], closed: [] },
    closed: closed.map(c => ({ id: Number(c.short_id), address: c.address, deposited: tok(c.deposited), payout: tok(c.payout ?? 0), openedAt: c.opened_unix === null ? null : Number(c.opened_unix), closedAt: Number(c.closed_unix), token: c.deposit_token })),
    fills: fills.map(f => ({ id: f.id, kind: f.kind, who: fillerName(f), xsol: tok(f.xasset), hyusd: tok(f.stable), bps: f.bps, units: f.units, at: Number(f.chain_unix) })),
    activity: events.map(e => ({ id: e.id, type: e.type, body: e.body, at: e.chain_unix === null ? null : Number(e.chain_unix), wall: e.created_at })),
    totals: { routes: t('buy_route') + t('sell_route'), netted: t('net'), hylo: t('hylo_buy') + t('hylo_sell') },
    hours: hours.map(h => ({ hour: Number(h.hour), selling: tok(h.selling), buying: tok(h.buying), netted: tok(h.netted), routes: tok(h.routes), hylo: tok(h.hylo) })),
    counts,
    settings: { jupiter: settings.jupiter },
  };
}

// A read can still fail for a moment (the fork fetching something from mainnet). The page then
// gets the last good answer, marked stale, instead of an error it can do nothing about.
const lastGood = new Map();
async function stateOrLast(walletAddr) {
  const key = walletAddr || '';
  try {
    const s = await state(walletAddr);
    if (s.ready) { lastGood.delete(key); lastGood.set(key, { at: Date.now(), fork: R.fork?.id, s }); if (lastGood.size > 40) lastGood.delete(lastGood.keys().next().value); }
    return s;
  } catch (e) {
    const g = lastGood.get(key);
    if (e instanceof UserError || !g || g.fork !== R.fork?.id || Date.now() - g.at > 20_000) throw e;
    console.error('[backend] state read failed, serving the last good one:', e.message);
    return { ...g.s, stale: true };
  }
}

const CHART_DAYS = { '1D': 1, '3D': 3, '1W': 7, '1M': 30, '90D': 90 };
async function chart(range, asset) {
  const days = CHART_DAYS[range] ?? 7, sol = asset === 'SOL';
  if (['rx', 'lev', 'oi', 'rate', 'yx', 'apy', 'mcap'].includes(asset)) return bookChart(range, days, asset);
  const hist = await db.priceHistory(sol ? 'SOL' : 'xSOL', new Date(Date.now() - days * 86_400_000));
  const live = R.fork ? await db.marketPoints(R.fork.id) : [];
  return { range, asset: sol ? 'SOL' : 'xSOL', points: [...hist.map(r => [new Date(r.ts).getTime(), r.price]), ...live.map(r => [Number(r.chain_unix) * 1000, sol ? r.sol : r.nav])] };
}

// The Short page's chart tabs (research/01 §139): rxSOL's price, the book's leverage on SOL, open
// interest and the borrow rate, and the Lend page's yxSOL price (in xSOL), APY and market cap, each minute of this fork, from the pool's books (pool_points) and
// Hylo's figures at the same minute (market_points). Leverage on SOL = xSOL's leverage × debt's
// value ÷ the book's equity, as chain.ts bookLevE4; the rate is chain.ts rateBps at that leverage,
// with the pool's base and edges as they are now.
async function bookChart(range, days, asset) {
  const fork = R.fork;
  if (!fork) return { range, asset, points: [] };
  const [snap, pts, mkt] = await Promise.all([C.snapshot(), db.poolPoints(fork.id, Math.floor(Date.now() / 1000) - days * 86_400 - 3600), db.marketPoints(fork.id)]);
  const pool = snap?.pool, out = [];
  let j = 0;
  for (const p of pts) {
    const at = Number(p.chain_unix);
    while (j + 1 < mkt.length && Number(mkt[j + 1].chain_unix) <= at) j++;
    const m = mkt[j], debtValue = p.debt * p.nav, equity = (p.reserve ?? 0) - debtValue;
    const levSol = m?.lev > 0 && p.debt > 0 && equity > 0 ? m.lev * debtValue / equity : null;
    const rateBps = pool ? C.rateBps(pool, levSol === null ? null : Math.round(levSol * 1e4)) : null;
    // The yxSOL APY as the state's lenderApy: rate × share borrowed, less the protocol's 5%, compounded over 182.5 epochs.
    const u = p.lent > 0 ? Math.min(1, p.debt / p.lent) : 0;
    const apy = rateBps === null ? null : (Math.pow(1 + rateBps / 1e4 * u * (1 - C.HARVEST_FEE_BPS / 1e4) / 182.5, 182.5) - 1) * 100;
    const v = asset === 'rx' ? p.rx_price
      : asset === 'oi' ? p.reserve
      : asset === 'lev' ? levSol
      : asset === 'yx' ? p.claim
      : asset === 'apy' ? apy
      : asset === 'mcap' ? p.lent * p.claim * p.nav
      : rateBps === null ? null : rateBps / 100;
    if (v !== null && v !== undefined && Number.isFinite(Number(v))) out.push([at * 1000, Number(v)]);
  }
  const cut = (Number(snap?.now ?? Date.now() / 1000) - days * 86_400) * 1000;
  return { range, asset, points: out.filter(q => q[0] >= cut) };
}

async function swapQuote(q) {
  // The user's own slippage and accepted swap cost, if sent (research/01 §136).
  const settings = withPrefs(await getSettings(), { slippageBps: q.get('slippageBps') || null, acceptImpactBps: q.get('acceptImpactBps') || null });
  const purpose = q.get('purpose') === 'lend' ? 'lend' : 'short';
  // A sale's payout in another token (research/01 §68): amount is the USDC to swap.
  // A lender's xSOL out, swapped to USDC (research/01 §175): amount is the xSOL to swap.
  if (q.get('dir') === 'out' && purpose === 'lend') {
    const out = await J.quoteXsolOut({ xsolAtoms: C.toAtoms(q.get('amount')), settings });
    return { ok: true, ...J.describe(out, settings) };
  }
  if (q.get('dir') === 'out') {
    const out = await J.quoteOut({ outputMint: q.get('token'), usdcAtoms: C.toAtoms(q.get('amount')), settings });
    return { ok: true, ...J.describeOut(out, settings) };
  }
  const quote = await J.quote({ purpose, inputMint: q.get('token'), amount: q.get('amount'), settings });
  return { ok: true, ...J.describe(quote, settings) };
}

// What a token is, read from its mint account, so the admin doesn't have to type decimals.
async function tokenInfo(mint) {
  const key = C.parseAddress(mint, 'token address');
  const [a] = await getMany([key], { fresh: true });
  if (!a || a.data.length < 82) throw new UserError('No token with that address');
  const owner = a.owner, classic = owner === L.b58enc(L.TOKEN), t22 = owner === L.b58enc(C.TOKEN_2022);
  if (!classic && !t22) throw new UserError('That address is not a token');
  return { ok: true, mint, decimals: a.data[44], token2022: t22 };
}

// ---------- portfolio and analytics ----------
const CATS = new Set(['open', 'close', 'fill', 'net', 'lend', 'withdraw', 'earn', 'harvest', 'yield', 'writeoff', 'add', 'takeout', 'list', 'trade', 'vest']);
const WINDOWS = { '24H': 86_400, '7D': 7 * 86_400, '30D': 30 * 86_400, All: null };
const num0 = v => (v === null || v === undefined ? null : Number(v));
const eventRow = e => {
  const d = e.data || {};
  return {
    id: Number(e.id), cat: d.cat, kind: d.kind ?? null, sig: d.sig ?? null, usd: num0(d.usd), xsol: num0(d.xsol), pnl: num0(d.pnl), bps: num0(d.bps), fee: num0(d.fee), epoch: num0(d.epoch), claims: num0(d.claims),
    shortId: e.short_id === null || e.short_id === undefined ? num0(d.id) : Number(e.short_id), owner: e.owner ?? d.owner ?? null,
    wallet: e.wallet, who: e.wallet ? label(e.wallet) : null, at: num0(e.chain_unix), body: e.body,
  };
};
async function activity(q) {
  const wallet = q.get('wallet') || null;
  if (wallet) C.parseAddress(wallet, 'wallet address');
  const cats = (q.get('cats') || '').split(',').filter(c => CATS.has(c));
  const size = [10, 25, 50].includes(Number(q.get('size'))) ? Number(q.get('size')) : 10;
  const page = Math.max(0, Math.min(10_000, Number(q.get('page')) || 0));
  const args = { forkId: R.fork.id, wallet, cats: cats.length ? cats : null };
  const [rows, total] = await Promise.all([db.moneyEvents({ ...args, limit: size, offset: page * size }), db.countMoneyEvents(args)]);
  return { ok: true, total, page, size, rows: rows.map(eventRow) };
}
// Buys and sales of rxSOL over the last 24 hours of chain time, all of them (not a page of rows).
async function dayFlow() {
  const snap = await C.snapshot();
  const rows = await db.flowTotals({ forkId: R.fork.id, cats: ['open', 'add', 'takeout'], since: snap.now - 86_400 });
  const by = Object.fromEntries(rows.map(r => [r.cat, r]));
  const n = c => by[c]?.n ?? 0, usd = c => by[c]?.usd ?? 0;
  return { ok: true, since: snap.now - 86_400, bought: usd('open') + usd('add'), buys: n('open') + n('add'), sold: usd('takeout'), sales: n('takeout') };
}
async function position(q) {
  const address = C.parseAddress(q.get('short') || '', 'position address');
  return { ok: true, rows: (await db.positionEvents(R.fork.id, L.addr(address))).map(eventRow) };
}
// The Portfolio page, as Hylo lays out its own (research/01 §58): what the wallet holds now in
// Riposte (rxSOL, yxSOL) and in its wallet (xSOL, USDC), its net value and PnL over the window, and
// its transactions with what was sent and received. Values in USDC.
// PnL = what the positions are worth + what came back out − what went in. History is rebuilt at
// each pool point (once a minute of chain time): rxSOL at the book's value per share then,
// (reserve − debt × NAV) ÷ supply, and yxSOL at the claim value and NAV then. The last point is the
// live one, from the same figures as the Short and Lend pages.
async function portfolio(q) {
  const wallet = q.get('wallet');
  C.parseAddress(wallet || '', 'wallet address');
  const win = ['24H', '7D', '30D', 'All'].includes(q.get('window')) ? q.get('window') : '30D';
  const forkId = R.fork.id;
  const [s, evs, supply, l] = await Promise.all([state(wallet), db.walletMoney(forkId, wallet), db.bookSupply(forkId), db.lendLedger(forkId, wallet)]);
  const nowAt = s.chain?.now ?? Math.floor(Date.now() / 1000);
  const since = win === 'All' ? 0 : nowAt - { '24H': 86_400, '7D': 7 * 86_400, '30D': 30 * 86_400 }[win];
  const pts = await db.poolPoints(forkId, since);
  const m = s.market, cv = s.pool?.claimValue ?? 1, usdc = m.usdc?.price ?? 1;

  // The wallet's events, in order, as changes to what it holds and to the money in and out.
  const flows = [], txs = [];
  for (const e of evs) {
    const d = e.data ?? {}, at = e.chain_unix === null ? nowAt : Number(e.chain_unix), usd = Number(d.usd) || 0, shares = Number(d.shares) || 0;
    const sig = e.signature ?? null;
    if (d.cat === 'open' || d.cat === 'add' || (d.cat === 'trade' && e.wallet === wallet)) {
      flows.push({ at, rx: shares, in: usd });
      txs.push({ at, type: 'Buy', sent: [usd, 'USDC'], got: [shares, 'rxSOL'], usd, sig });
    } else if (d.cat === 'takeout' || (d.cat === 'trade' && d.seller === wallet)) {
      flows.push({ at, rx: -shares, out: usd });
      txs.push({ at, type: 'Sell', sent: [shares, 'rxSOL'], got: [usd, 'USDC'], usd, sig });
    } else if (d.cat === 'lend') {
      const xsol = Number(d.xsol) || 0, stable = / USDC/.test(e.body ?? '');
      const claims = d.claims === undefined || d.claims === null ? null : Number(d.claims);
      flows.push({ at, yxXsol: xsol, claims: claims ?? undefined, in: usd });
      txs.push({ at, type: 'Lend', sent: stable ? [usd, 'USDC'] : [xsol, 'xSOL'], got: [null, 'yxSOL'], usd, sig, xsol, claims: claims ?? undefined });
    } else if (d.cat === 'withdraw') {
      const claims = Number(d.claims) || 0;
      flows.push({ at, yx: -claims, out: usd });
      txs.push({ at, type: 'Withdraw', sent: [claims, 'yxSOL'], got: [Number(d.xsol) || 0, 'xSOL'], usd, sig });
    }
  }
  // yxSOL a lend minted: its xSOL over the claim value at the last pool point before it.
  const allPts = since > 0 && flows.length && flows[0].at < since ? await db.poolPoints(forkId, flows[0].at - 120) : pts;
  const claimAt = t => { let c = 1; for (const p of allPts) { if (Number(p.chain_unix) > t) break; c = Number(p.claim); } return c || 1; };
  // The lend event keeps the yxSOL credited (after the deposit fee); a USDC lend has only an estimate.
  for (const f of flows) if (f.yxXsol !== undefined) f.yx = f.claims ?? f.yxXsol / claimAt(f.at);
  for (const t of txs) if (t.type === 'Lend') t.got[0] = t.claims ?? t.xsol / claimAt(t.at);

  // The book's supply at a time, from every buy and sale by anyone.
  const supplyAt = t => { let n = 0; for (const r of supply) { if (Number(r.chain_unix) > t) break; n += r.cat === 'takeout' ? -Number(r.shares) : Number(r.shares); } return n; };
  const heldAt = t => { const h = { rx: 0, yx: 0, in: 0, out: 0 }; for (const f of flows) { if (f.at > t) break; h.rx += f.rx ?? 0; h.yx += f.yx ?? 0; h.in += f.in ?? 0; h.out += f.out ?? 0; } return h; };
  const points = pts.map(p => {
    const t = Number(p.chain_unix), h = heldAt(t), nav = Number(p.nav), n = supplyAt(t);
    const per = n > 0 ? Math.max(0, (Number(p.reserve ?? 0) - Number(p.debt) * nav) / n) : 0;
    const value = Math.max(0, h.rx) * per + Math.max(0, h.yx) * Number(p.claim) * nav;
    return { at: t, value, pnl: value + h.out - h.in };
  });

  // Now, from the live figures.
  const act = s.positions?.active?.[0] ?? null, closedPnl = (s.positions?.closed ?? []).reduce((a, c) => a + c.pnl, 0);
  const w = s.wallet ?? {}, yx = w.lent ?? 0, yxValue = yx * cv * m.nav;
  const lendIn = txs.filter(t => t.type === 'Lend').reduce((a, t) => a + t.usd, 0), lendOut = txs.filter(t => t.type === 'Withdraw').reduce((a, t) => a + t.usd, 0);
  const rows = [
    { asset: 'rxSOL', badge: act ? `${(s.shorts.find(x => x.address === act.book)?.lev ?? 0).toFixed(2)}x` : null, size: act?.held ?? 0, value: act?.value ?? 0,
      unrealised: act?.pnl ?? 0, total: (act ? act.pnl + act.realised : 0) + closedPnl, href: '/short' },
    { asset: 'yxSOL', badge: `${(s.pool?.borrow?.lenderApy ?? 0).toFixed(2)}% APY`, size: yx, value: yxValue,
      unrealised: yx > 0 ? yxValue - Math.max(0, lendIn - lendOut) : 0, total: yxValue + lendOut - lendIn, href: '/lend' },
    { asset: 'xSOL', badge: null, size: w.xsol ?? 0, value: (w.xsol ?? 0) * m.nav, unrealised: null, total: null, href: null, wallet: true },
    { asset: 'USDC', badge: null, size: w.stable ?? 0, value: (w.stable ?? 0) * usdc, unrealised: null, total: null, href: null, wallet: true },
  ];
  const nowValue = rows[0].value + rows[1].value, nowPnl = rows[0].total + rows[1].total;
  points.push({ at: nowAt, value: nowValue, pnl: nowPnl });
  return {
    ok: true, window: win, points: thin(points), now: { value: nowValue, pnl: nowPnl, sol: m.sol, walletValue: rows[2].value + rows[3].value },
    rows, txs: txs.reverse(), lend: { put: Number(l.put), took: Number(l.took), since: num0(l.since) },
  };
}
// Keep a chart to at most `max` points by taking every n-th one (the last one always stays).
const thin = (rows, max = 240) => { if (rows.length <= max) return rows; const n = Math.ceil(rows.length / max); return rows.filter((_, i) => i % n === 0 || i === rows.length - 1); };
async function analytics(q) {
  const w = WINDOWS[q.get('window')] !== undefined ? q.get('window') : '7D';
  const snap = await C.snapshot();
  const since = WINDOWS[w] === null ? 0 : snap.now - WINDOWS[w];
  const forkId = R.fork.id;
  const [points, fills, harvests, writeOffs, hours] = await Promise.all([
    db.poolPoints(forkId, since), db.fillsSince(forkId, since),
    db.moneyEvents({ forkId, cats: ['harvest', 'yield', 'vest'], since, limit: 500 }), db.moneyEvents({ forkId, cats: ['writeoff'], since, limit: 500 }),
    db.hourly(forkId, 48),
  ]);
  const { market, pool, earn } = snap, nav = market.nav;
  const pts = thin(points).map(p => ({ at: Number(p.chain_unix), nav: p.nav, idle: p.idle, debt: p.debt, lent: p.lent, cash: p.cash, earning: p.earning, claim: p.claim, shorts: p.shorts, reserve: p.reserve ?? null, rxPrice: p.rx_price ?? null }));
  const now = pool && {
    at: snap.now, nav, idle: tok(pool.idle), debt: tok(pool.debt), lent: tok(pool.lent),
    cash: earn ? tok(earn.cashAtoms) : 0, earning: earn ? tok(earn.earningAtoms) : 0,
    claim: C.claimValue(pool, snap.market, snap.epoch), shorts: snap.shorts.length, reserve: tok(pool.reserve),
  };
  const first = pts[0] ?? now;
  // Leverage of each open short, for the histogram. Wiped ones count apart.
  const levs = snap.shorts.filter(s => s.debt > 0n).map(s => (s.levE4 === null || s.levE4 >= 99_999_999 ? null : s.levE4 / 1e4));
  return {
    ok: true, window: w, since, now, points: pts,
    claimStart: first?.claim ?? 1,
    fills: fills.map(f => ({ kind: f.kind, usd: tok(f.stable), xsol: tok(f.xasset), bps: f.bps, lendersUsd: tok(f.lenders ?? 0) * Number(f.nav_e9) / 1e9, at: Number(f.chain_unix), filler: f.kind === 'net' ? null : f.kind.startsWith('hylo') ? 'xSOL swap' : f.filler ? label(f.filler) : null })),
    hylo: { buyBps: market.hyloBuyBps, sellBps: market.hyloSellBps, canBuy: market.canBuy, canSell: market.canSell },
    levs: levs.filter(v => v !== null), wiped: levs.filter(v => v === null).length,
    params: pool?.params ?? null,
    harvests: harvests.map(eventRow), writeOffs: writeOffs.map(eventRow),
    hours: hours.filter(h => Number(h.hour) >= since - 3600).map(h => ({ hour: Number(h.hour), netted: tok(h.netted), routes: tok(h.routes), hylo: tok(h.hylo) })),
  };
}
// The admin's view of the backend's own bots: who they are, what they did, and why the filler
// filled or waited. The pages everyone reads show these wallets as plain addresses.
async function bots() {
  const settings = await getSettings();
  const fills = await db.fillsSince(R.fork.id, 0);
  const byBot = addr => fills.filter(f => f.filler === addr);
  const ff = byBot(Filler.address());
  return {
    ok: true,
    settings: { keeper: settings.keeper, filler: settings.filler },
    keeper: { address: F.KEEPER.address, ...K.stats },
    flow: Flow.view(),
    filler: { ...Filler.view(), wallet: await C.walletView(Filler.address()).then(v => ({ usdc: tok(v.stable), xsol: tok(v.xsol) })), stock: F.FILLER_STOCK, fills: ff.length, fillUsd: ff.reduce((t, f) => t + tok(f.stable), 0) },
  };
}

// ---------- routes ----------
const need =() => { if (!R.ready) throw new UserError(R.error ? `The backend could not start: ${R.error}` : `The backend is still starting (${R.step})`); };
const GET = {
  '/api/state': q => stateOrLast(q.get('wallet')),
  // Hylo's own assets, read from mainnet. Independent of the fork's price.
  '/api/hylo': () => readHyloAssets(),
  '/api/chart': q => chart(q.get('range'), q.get('asset')),
  '/api/swap/quote': q => { need(); return swapQuote(q); },
  '/api/activity': q => { need(); return activity(q); },
  '/api/day-flow': () => { need(); return dayFlow(); },
  '/api/position': q => { need(); return position(q); },
  '/api/portfolio': q => { need(); return portfolio(q); },
  '/api/analytics': q => { need(); return analytics(q); },
  '/api/admin/settings': async (q, req) => { need(); await A.adminOf(req); return { ok: true, settings: await getSettings(), log: (await db.listAdminLog(30)).map(l => ({ ...l, who: adminLabel(l.wallet) })), txs: (await db.listTxs(R.fork.id, 30)).map(x => ({ ...x, who: adminLabel(x.wallet) })) }; },
  '/api/admin/bots': async (q, req) => { need(); await A.adminOf(req); return bots(); },
};
const POST = {
  '/api/tx/prepare': b => { need(); if (!ACTIONS.includes(b.action)) throw new UserError('Unknown action'); return prepare(b.action, b.wallet, b.params || {}); },
  '/api/tx/submit': b => { need(); return submit(b.id, b.signature); },
  // Local fork only: the test wallets' signer. A browser wallet takes its place on a real network.
  '/api/dev/sign': async b => { need(); return { ok: true, signature: await F.signPrepared(b.id) }; },
  '/api/dev/sign-message': async b => { need(); return { ok: true, signature: await F.signChallenge(b.id) }; },
  '/api/admin/challenge': async b => { need(); return { ok: true, ...(await A.challenge(b.wallet)) }; },
  '/api/admin/session': b => { need(); return A.signIn(b.id, b.signature); },
  '/api/admin/settings': async (b, req) => { need(); const wallet = await A.adminOf(req); return { ok: true, settings: await setSetting(b.key, b.value, wallet) }; },
  '/api/admin/token': async (b, req) => { need(); await A.adminOf(req); return tokenInfo(b.mint); },
  // Local fork only: move SOL's price, move the clock, hand out test money, start over.
  // Fork controls are the admin's only (research/01 §59). The faucet stays open for test wallets.
  '/api/fork/live': async (b, req) => { need(); await A.adminOf(req); const r = await F.setLive({ on: b.on }); await K.tick().catch(() => {}); return r; },
  '/api/fork/price': async (b, req) => { need(); await A.adminOf(req); const r = await F.setPrice(b); await K.tick().catch(() => {}); return r; },
  '/api/fork/time': async (b, req) => { need(); await A.adminOf(req); const r = await F.advanceTime(b); await K.tick().catch(() => {}); return r; },
  '/api/fork/epoch': async (b, req) => { need(); await A.adminOf(req); const r = await F.nextEpoch(); await K.tick().catch(() => {}); return r; },
  '/api/fork/faucet': b => { need(); return F.faucet(b); },
  '/api/fork/reset': async (b, req) => { await A.adminOf(req); return restartFork(); },
};

// The app's pages are TypeScript (01 §113). A request for /js/x.js is answered from x.ts, turned into
// JavaScript by Bun's own transpiler and kept until the file changes. Imports are kept as written.
const transpiler = typeof Bun !== 'undefined' ? new Bun.Transpiler({ loader: 'ts', tsconfig: { compilerOptions: { verbatimModuleSyntax: true } } }) : null;
const scripts = new Map<string, { at: number; body: string }>();
async function script(file: string): Promise<string | Buffer> {
  const ts = file.slice(0, -3) + '.ts';
  let at: number;
  try { at = (await stat(ts)).mtimeMs; } catch { return readFile(file); }   // vendor files are plain JavaScript
  const had = scripts.get(ts);
  if (had && had.at === at) return had.body;
  if (!transpiler) throw new Error('The backend must run on Bun to serve the pages');
  const body = transpiler.transformSync(await readFile(ts, 'utf8'));
  scripts.set(ts, { at, body });
  return body;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
// Keep this list in step with isAppPath in frontend/js/route.js and frontend/sw.js.
const APP_PAGES = new Set(['short', 'lend', 'portfolio', 'analytics', 'admin', 'routes', 'pool', 'market']);
function isAppDocument(rel) {
  if (rel.includes('\0') || rel.includes('..')) return false;
  if (rel === '/' || rel === '') return true;
  const parts = rel.split('/').filter(Boolean);
  if (parts.length < 1 || parts.length > 4) return false;
  if (!APP_PAGES.has(parts[0].toLowerCase())) return false;
  return parts.every(p => /^[a-z0-9_-]+$/i.test(p));
}
const SECURITY = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const send = (res, status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type, ...SECURITY }); res.end(body); };
const json = (res, status, obj) => send(res, status, JSON.stringify(obj, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 65_536) throw new UserError('Request too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { const b = JSON.parse(Buffer.concat(chunks).toString('utf8')); return b && typeof b === 'object' ? b : {}; } catch { throw new UserError('The request was not JSON'); }
}

async function handle(req, res) {
  // Only this machine's own pages may talk to the backend.
  if (!HOSTS.has(req.headers.host || '')) return send(res, 403, 'Forbidden', 'text/plain');
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  if (path.startsWith('/api/')) {
    try {
      if (req.method === 'GET' && GET[path]) return json(res, 200, await GET[path](url.searchParams, req));
      if (req.method === 'POST' && POST[path]) {
        if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { ok: false, message: 'Send JSON' });
        if (req.headers.origin && !ORIGINS.has(req.headers.origin)) return json(res, 403, { ok: false, message: 'Forbidden' });
        return json(res, 200, await POST[path](await readBody(req), req));
      }
      return json(res, 404, { ok: false, message: 'Not found' });
    } catch (e) {
      if (e instanceof UserError) return json(res, 200, { ok: false, message: e.message, code: e.code ?? null });
      if (e instanceof A.AuthError) return json(res, 401, { ok: false, message: 'Sign in as the admin first', code: 'auth' });
      console.error('[backend]', req.method, path, e);
      return json(res, 500, { ok: false, message: 'The backend hit an error: ' + (e.message || 'unknown') });
    }
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
  let rel;
  try { rel = decodeURIComponent(path); } catch { return send(res, 400, 'Bad request', 'text/plain'); }
  if (rel.includes('\0') || rel.includes('..')) return send(res, 404, 'Not found', 'text/plain');
  // /analytics and /analytics/yield are the shell. The live address is /analytics?tab=yield (01 §104). Files keep their own paths.
  if (isAppDocument(rel)) rel = '/index.html';
  const file = join(FRONTEND, rel);
  if (!file.startsWith(FRONTEND + sep) || !TYPES[extname(file)]) return send(res, 404, 'Not found', 'text/plain');
  try { return send(res, 200, extname(file) === '.js' ? await script(file) : await readFile(file), TYPES[extname(file)]); } catch { return send(res, 404, 'Not found', 'text/plain'); }
}

const server = createServer((req, res) => { handle(req, res).catch(e => { console.error('[backend]', e); try { json(res, 500, { ok: false, message: 'The backend hit an error' }); } catch {} }); });
server.listen(PORT, HOST, () => { console.log(`[backend] http://${HOST}:${PORT}`); boot(); });

// ---------- stop ----------
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  K.stop();
  F.stopLiveFeed();
  server.close();
  try { if (R.ownsFork && R.fork) await db.endFork(R.fork.id); } catch {}
  try { await F.stopSurfpool(); } catch {}
  try { await db.close(); } catch {}
  process.exit(0);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, shutdown);
process.on('exit', () => F.stopSurfpoolNow());
