// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The backend's keeper. Every two seconds it plays the price feed (the fork's price account
// never updates by itself) and does what the admin has switched on:
//   latch      start the clock of a route whose trigger a short has crossed (the program's `poke`)
//   auto-net   move debt between shorts that need opposite trades
//   auto-Hylo  send a short to Hylo's swap when the program allows it
// Anyone could call these instructions. The keeper signs them with its own throwaway key.
import * as L from '../demo/lib.ts';
import * as C from './chain.ts';
import * as db from './db.ts';
import { R } from './runtime.ts';
import { getSettings } from './settings.ts';
import { KEEPER, runAs, fork, syncHylo, hyloSync } from './fork.ts';
import * as Filler from './filler.ts';
import * as Flow from './flow.ts';

let timer = null, busy = false, lastPoint = 0, lastPoolPoint = 0, lastAccrue = 0;
let convertedEpoch = null;   // the epoch whose start last turned the lenders' pot into xSOL
export const stats = { ticks: 0, pokes: 0, nets: 0, hylo: 0, earns: 0, writeOffs: 0, harvests: 0, converts: 0, accruals: 0, lastTick: 0, lastError: null };

// The filler (filler.ts) runs beside the keeper on its own clock: a slow Jupiter quote never holds up the keeper.
export function start() { stop(); timer = setInterval(() => { tick().catch(e => { stats.lastError = e.message; }); }, 2000); Filler.start(); Flow.start(); }
export function stop() { if (timer) clearInterval(timer); timer = null; Filler.stop(); Flow.stop(); }

export async function tick() {
  if (busy || !R.ready || !R.fork) return;
  busy = true;
  try {
    await C.serial(() => C.hooks.beforeSend());
    // Hylo's state and xSOL's supply copied from mainnet every 2 minutes, so xSOL's NAV here is mainnet's (research/01 §154).
    if (fork.live && Date.now() - hyloSync.at >= 120_000) {
      hyloSync.at = Date.now();
      await syncHylo().then(r => { if (r && r.navBefore && Math.abs(r.navAfter / r.navBefore - 1) > 0.001) console.log(`[hylo sync] xSOL NAV ${r.navBefore.toFixed(7)} -> ${r.navAfter.toFixed(7)}`); }).catch(e => { hyloSync.error = e.message; console.log(`[hylo sync] ${e.message}`); });
    }
    const settings = await getSettings();
    let snap = await C.snapshot({ fresh: true });
    stats.ticks++; stats.lastTick = Date.now();
    // The price chart: a point every 10 s while the price is live, every 30 s otherwise.
    if (Date.now() - lastPoint > (fork.live ? 10_000 : 30_000)) { lastPoint = Date.now(); await db.insertMarketPoint(R.fork.id, snap.now, snap.market); }
    if (!snap.pool || !snap.market.ready) return;
    // The pool's books once a minute of chain time, for the analytics charts.
    if (snap.now - lastPoolPoint >= 60) {
      lastPoolPoint = snap.now;
      const p = snap.pool, t = v => Number(v) / 1e6;
      // rxSOL's price as the page shows it (server.ts): the live book's value, never under 0, over its shares.
      const bk = snap.shorts.find(x => x.address === p.book && !x.closing && x.shares > 0n);
      const rxPrice = bk ? Math.max(0, t(bk.reserve) - t(bk.debt) * snap.market.nav) / t(bk.shares) : null;
      await db.insertPoolPoint(R.fork.id, {
        unix: snap.now, nav: snap.market.nav, idle: t(p.idle), debt: t(p.debt), lent: t(p.lent),
        cash: t(snap.earn?.cashAtoms ?? 0n), earning: t(snap.earn?.earningAtoms ?? 0n),
        claim: C.claimValue(p, snap.market, snap.epoch), shorts: snap.shorts.length, reserve: t(p.reserve), rxPrice,
      }).catch(() => {});
    }

    if (settings.keeper.latch) {
      // A short the program would now close as wiped is poked too, so the close is written on chain.
      const stale = snap.shorts.filter(s => s.quoted && (s.side !== s.storedSide || (s.levE4 >= 99_999_999 && !s.closing)));
      for (let i = 0; i < stale.length; i += 5) {
        const ixs = stale.slice(i, i + 5).map(s => C.ix('poke', { short: L.pk(s.address) }));
        const r = await C.serial(async () => { await C.hooks.beforeSend(); return L.sendIxs(KEEPER, ixs, { units: 600_000 }); });
        if (r.ok) stats.pokes += ixs.length;
      }
      if (stale.length) { C.invalidate(); snap = await C.snapshot({ fresh: true }); }
    }
    // Only when both sides have more than dust to trade: a rounding remainder of a few atoms
    // would otherwise be "netted" again on every check (seen 7 Dec: 32 atoms, nine times).
    const DUST = 1_000_000n;                                                  // 1 xSOL
    // A buy route's `fill` is capped by idle xSOL and netting uses none, so it is no gate on the
    // under side: with the pool fully lent (stress run, 8 Dec) the old gate netted nothing while
    // 1,419 shorts sat over their band. Up to three transactions of six pairs a tick.
    for (let k = 0; k < 3 && settings.keeper.autoNet; k++) {
      if (!(snap.shorts.some(s => s.side === 2 && s.debt > DUST && s.fill > DUST) && snap.shorts.some(s => s.side === 1 && !s.closing))) break;
      const r = await runAs(KEEPER, 'net', { pairs: 6 }, { quiet: true }).catch(() => null);
      if (!r?.ok) break;
      stats.nets++; snap = await C.snapshot({ fresh: true });
    }
    if (settings.keeper.autoHylo) {
      const mode = snap.pool.controls.hyloMode;
      const due = snap.shorts.filter(s => s.fill > 0n && (s.hyloBetter || mode === 2) && (s.side === 2 ? snap.market.canBuy : s.side === 1 ? snap.market.canSell : false));
      // Up to six a tick, biggest first. At two a tick, with 600 shorts and a 5.5 s tick, the keeper
      // levered about 22 shorts a minute, no faster than they were opened (stress run, 8 Dec).
      due.sort((a, b) => (a.fill > b.fill ? -1 : a.fill < b.fill ? 1 : 0));
      for (const s of due.slice(0, 6)) {
        const r = await runAs(KEEPER, 'hylo', { short: s.address }, { quiet: true }).catch(() => null);
        if (r?.ok) stats.hylo++;
      }
    }
    // A wiped short whose sell route can buy nothing more: the debt left goes onto the lenders' claim.
    // Up to ten a tick, one fresh snapshot after them: at two a tick with a snapshot after each,
    // 1,598 shorts wiped by a 35% jump would have taken over two hours (stress run, 8 Dec).
    let wrote = 0;
    for (const s of snap.shorts.filter(x => x.quoted && x.closing && x.debt > 0n && x.levE4 >= 99_999_999 && (x.fill === 0n || x.reserve < 1_000_000n)).slice(0, 10)) {
      const r = await runAs(KEEPER, 'write_off', { short: s.address }, { quiet: true }).catch(() => null);
      if (r?.ok) { stats.writeOffs++; wrote++; }
    }
    if (wrote) snap = await C.snapshot({ fresh: true });
    // Once an epoch, after Hylo's own harvest: book the Earn Pool's rise as lenders' yield.
    // It is refused until Hylo has harvested this epoch, so a failure here just means "not yet".
    if (snap.pool.earnNav > 0 && snap.pool.earnEpoch < snap.epoch) {
      const r = await runAs(KEEPER, 'harvest', {}, { quiet: true }).catch(() => null);
      if (r?.ok) { stats.harvests = (stats.harvests || 0) + 1; snap = await C.snapshot({ fresh: true }); }
    }
    // The borrow rate (program: interest.rs, research/01 §47): poking the live book charges it the rate
    // since its last charge, into the lenders' pot. Once a minute of chain time; buys and sales charge it too.
    if (snap.pool.book && snap.pool.rate.base > 0 && snap.now - lastAccrue >= 60) {
      lastAccrue = snap.now;
      const r = await C.serial(async () => { await C.hooks.beforeSend(); return L.sendIxs(KEEPER, [C.ix('poke', { short: L.pk(snap.pool.book) })], { units: 400_000 }); }).catch(() => null);
      if (r?.ok) { stats.accruals++; C.invalidate(); snap = await C.snapshot({ fresh: true }); }
    }
    // The lenders' pot of USDC (the borrow rate, charges, the admin's covers) becomes xSOL the book
    // owes them, with no trade and no wait for a route, as Hylo mints its yield (research/01 §86):
    // once a Solana epoch, at its start, as Hylo's harvest runs once an epoch (owner, research/01
    // §133). Until then the pot counts in what a yxSOL is worth at xSOL's price. Retried each tick
    // while the book is on its sell route or at that route's edge, where the program refuses it.
    if (convertedEpoch === null) convertedEpoch = snap.pool.vestEpoch;
    const pot = snap.pool.harvestHyusd;
    if (snap.epoch > convertedEpoch && pot < 10_000n) convertedEpoch = snap.epoch;
    else if (snap.epoch > convertedEpoch) {
      const st = snap.pool.params?.sellTrigger ?? C.DEFAULT_PARAMS.sellTrigger, cap = st - Math.floor(st / 1000);
      const s = snap.shorts.find(x => x.quoted && x.address === snap.pool.book && x.side !== 2 && !x.closing && !x.trim && x.levE4 != null && x.levE4 < cap - 5);
      if (s) {
        const r = await runAs(KEEPER, 'convert_harvest', { short: s.address }, { quiet: true }).catch(() => null);
        if (r?.ok) { convertedEpoch = snap.epoch; stats.converts = (stats.converts || 0) + 1; snap = await C.snapshot({ fresh: true }); }
      }
    }
    // Once a Solana epoch, as Hylo's harvest crank: vest the lenders' yield into what a yxSOL pays out
    // (research/01 §74). The poke above has just charged the book's interest, so it is in.
    if (snap.pool.lent > 0n && snap.epoch > snap.pool.vestEpoch) {
      if (snap.pool.book) await C.serial(async () => { await C.hooks.beforeSend(); return L.sendIxs(KEEPER, [C.ix('poke', { short: L.pk(snap.pool.book) })], { units: 400_000 }); }).catch(() => null);
      // What vests: the claim's full value over the value fixed at the last vest, on every yxSOL
      // (research/01 §98: the Yield tab's bar per epoch).
      const pre = await C.snapshot({ fresh: true }).catch(() => snap);
      const was = pre.pool.vestedE12 > 0n ? Number(pre.pool.vestedE12) / 1e12 : 1;
      const r = await C.serial(async () => { await C.hooks.beforeSend(); return L.sendIxs(KEEPER, [C.ix('settle_epoch', {})], { units: 200_000 }); }).catch(() => null);
      if (r?.ok) {
        stats.vests = (stats.vests || 0) + 1; C.invalidate(); snap = await C.snapshot({ fresh: true });
        const now = Number(snap.pool.vestedE12) / 1e12, lent = C.tok(snap.pool.lent), xsol = Math.max(0, (now - was) * lent), nav = snap.market.navHi ?? snap.market.nav;
        const epoch = snap.pool.vestEpoch - 1, usd = xsol * nav;
        await db.insertEvent({ forkId: R.fork.id, type: 'vest', wallet: null, body: `Epoch ${epoch}: ${usd.toFixed(2)} USD of yield vested into yxSOL (${xsol.toFixed(0)} xSOL)`,
          data: { cat: 'vest', usd, xsol, epoch, sig: r.sig ?? null }, chainUnix: snap.now }).catch(() => null);
      }
    }
    // Surplus hyUSD goes into Hylo's Earn Pool, in a band: only once cash is above 20% of the
    // shorts' reserve, and then down to the 15% slice (the program deposits down to 15%). At
    // "15% + $1" the keeper deposited on nearly every tick, and every hyUSD that comes back out
    // for a payout pays Hylo's 0.1% withdrawal fee (stress run, 8 Dec). The snapshot this tick
    // already holds is enough to decide: a second full snapshot re-quoted every short.
    let earnError = null;
    // A USDC pool keeps everything in its vault: nothing goes to Hylo's Earn Pool (research/01 §47).
    if (snap.pool.reserve > 0n && snap.pool.stableMint === C.HYUSD_ADDR) {
      const trigger = snap.pool.reserve * 2000n / 10000n;
      if (snap.earn && snap.earn.cashAtoms > trigger) {
        const r = await runAs(KEEPER, 'earn_deposit', {}, { quiet: true }).catch(e => ({ ok: false, err: e.message }));
        if (r?.ok) stats.earns++;
        else earnError = r?.err || 'sHYUSD refused the deposit';
      }
    }
    stats.lastError = earnError;
  } finally { busy = false; }
}
