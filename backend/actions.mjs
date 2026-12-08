// Every transaction the app can make, in two halves.
//   prepare: check the request, build the instructions, compile the message, ask the program
//            (by simulation) whether it would accept it, store it, hand it out unsigned.
//   submit:  check the wallet's signature against the stored message, send it, read the
//            program's log, write what happened to Postgres.
// The backend never holds a user's key. On a local fork the test wallets sign in fork.mjs.
import * as L from '../demo/lib.mjs';
import { HYUSD, XSOL, swapIx } from '../demo/hylo.mjs';
import * as C from './chain.mjs';
import * as S from './solana.mjs';
import * as J from './jupiter.mjs';
import { saleTable } from './saletable.mjs';
// Jupiter venues whose swap failed on this fork (a program it cannot run, or a price account frozen
// at the moment it was copied): later sales on the same fork skip them.
const badVenues = { fork: null, labels: new Set() };
import * as db from './db.mjs';
import { R, label } from './runtime.mjs';
import { getSettings } from './settings.mjs';

const TTL_SECS = 90;
const { UserError, tok, n0, usd, bpsStr } = C;

const needPool = snap => {
  if (!snap.pool) throw new UserError('The pool has not been created yet. Its admin creates it on the Admin page.');
  if (!snap.market.ready) throw new UserError(`${snap.market.notReady}. Nothing can trade until it does.`);
};
const sortBy = (list, key, dir) => [...list].sort((a, b) => (a[key] > b[key] ? dir : a[key] < b[key] ? -dir : 0));
const sum = (list, f) => list.reduce((t, x) => t + f(x), 0n);
const pctOf = (part, whole) => `${(Number(part) / Number(whole) * 100).toFixed(Number(part) * 1000 < Number(whole) ? 2 : 1)}%`;
// A short the request names, open and not closing, with this wallet's stake and listing in it.
// A book that has ended (closing) may still be taken out of once its debt is all bought back.
function heldShort(snap, params, wallet, { ended = false } = {}) {
  const address = L.b58enc(C.parseAddress(params.short ?? snap.pool?.book, 'short'));
  const s = snap.shorts.find(x => x.address === address);
  if (!s) throw new UserError('That rxSOL book is not open');
  if (s.closing && !(ended && s.debt === 0n)) throw new UserError(`rxSOL book has ended and is still buying back its debt`);
  const stake = snap.stakes.find(x => x.short === address && x.holder === wallet) ?? null;
  const listing = snap.listings.find(x => x.short === address && x.seller === wallet) ?? null;
  return { address, s, stake, listing };
}
// Shares from either a count of shares or a percentage of what is held.
function sharesFrom(params, held) {
  if (params.pct !== undefined && params.pct !== null && params.pct !== '') {
    const pct = Number(params.pct);
    if (!(pct > 0 && pct <= 100)) throw new UserError('Pick a share between 0 and 100%');
    return pct === 100 ? held : held * BigInt(Math.round(pct * 100)) / 10_000n;
  }
  return C.toAtoms(params.shares);
}

// ---------- prepare ----------
const P = {
  async open_short({ wallet, owner, params, settings }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    if (snap.pool.controls.shortsPaused) throw new UserError('New shorts are paused by the admin');
    const viaJupiter = params.token && params.token !== C.STABLE_ADDR;
    let amount, before = [], tables = null, swap = null;
    if (viaJupiter) {
      swap = await J.plan({ purpose: 'short', wallet, inputMint: params.token, amount: params.amount, settings, maxAccounts: params.maxAccounts });
      amount = swap.minOut; before = swap.instructions; tables = swap.tables;
    } else {
      amount = C.toAtoms(params.amount);
      const view = await C.walletView(wallet, [], { fresh: true });
      if (view.stable < amount) throw new UserError(`This wallet holds ${usd(tok(view.stable))} of USDC`);
    }
    if (amount < 1_000_000n) throw new UserError('The smallest deposit is 1 USDC');
    const cap = snap.pool.controls.reserveCap;
    if (cap > 0n && snap.pool.reserve + amount > cap) throw new UserError(`The pool is at its cap: ${usd(tok(snap.pool.reserve))} held of ${usd(tok(cap))}`);
    // One pooled rxSOL (research/01 §45): a deposit buys rxSOL of the live book. Only when there is
    // none (the first deposit, or the last book was wiped) does it open a new book.
    const live = snap.pool.book ? snap.shorts.find(x => x.address === snap.pool.book) : null;
    const swapText = swap ? `Swap ${swap.inText} to USDC and buy rxSOL with at least ${usd(tok(amount))}` : `Buy rxSOL with ${usd(tok(amount))}`;
    if (live && !live.closing) {
      const ix = C.ix('add_to_short', { holder: owner, short: L.pk(live.address), stake: C.stakeAddress(live.address, owner), holder_stable: L.ata(owner, C.STABLE) }, L.u64le(amount));
      return {
        instructions: [...before, ix], tables, units: viaJupiter ? 1_400_000 : 300_000,
        store: { mode: 'add', id: live.id, short: live.address, owner: live.owner, amount: String(amount), swap: swap?.store ?? null },
        summary: swapText + feeText(C.openFees(snap.pool, amount)),
      };
    }
    const id = snap.pool.bookCount;
    const short = C.shortAddress(owner, id);
    const prev = snap.pool.book ? L.pk(snap.pool.book) : L.pk(C.POOL_ADDR);
    const open = C.ix('open_short', { owner, short, stake: C.stakeAddress(short, owner), owner_stable: L.ata(owner, C.STABLE), prev_book: prev }, Buffer.concat([L.u64le(id), L.u64le(amount)]));
    return {
      instructions: [...before, open], tables, units: viaJupiter ? 1_400_000 : 200_000,
      store: { mode: 'open', id, short: L.b58enc(short), amount: String(amount), swap: swap?.store ?? null },
      summary: `${swapText}. This opens the pool's rxSOL book` + feeText(C.openFees(snap.pool, amount)) + openCharge(snap, amount),
    };
  },

  // One pooled rxSOL (research/01 §45): closing is taking every rxSOL this wallet holds out of the
  // book. The book itself never closes on a holder's say (it keeps shares no one owns).
  async close_short({ wallet, owner, params, settings }) {
    const r = await P.take_out({ wallet, owner, params: { ...params, pct: 100 }, settings });
    return { ...r, store: { ...r.store, step: 'takeout' }, summary: r.summary.replace(/^Take 100(\.0)?% of|^Take [^ ]+ of/, 'Sell all your rxSOL in') };
  },
  async close_short_whole({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    // Any short this wallet holds every share of (the creator's, or one it bought all of).
    const address = params.short ? L.b58enc(C.parseAddress(params.short, 'short')) : L.b58enc(C.shortAddress(owner, Number(params.id)));
    const s = snap.shorts.find(x => x.address === address);
    if (!s) throw new UserError('That short is not open');
    const id = s.id;
    const st = snap.stakes.find(x => x.short === address && x.holder === wallet);
    if (!st || st.shares !== s.shares) throw new UserError(st ? `You hold ${pctOf(st.shares, s.shares)} of rxSOL. Only a holder of every share can close all of it; take your part out instead.` : 'This wallet holds no shares of that rxSOL');
    const accounts = { owner, short: L.pk(address), stake: C.stakeAddress(address, owner), owner_stable: L.ata(owner, C.STABLE) };
    if (s.debt === 0n) {
      return {
        instructions: [C.createTokenAccountIx(owner, owner, C.STABLE), ...(s.closing ? [] : [C.ix('request_close', accounts)]), C.ix('settle_close', accounts, Buffer.alloc(0), C.earnWithdrawRemaining())],
        units: 700_000,
        store: { id, short: address, step: 'settle', deposited: String(s.deposited), reserve: String(s.reserve), plan: [] }, summary: `Collect rxSOL`,
      };
    }
    // One transaction: mark it closing, net what another short is opening, then buy the rest
    // back here. Hylo's swap when that direction is open; otherwise the owner brings the xSOL.
    const ixs = [C.createTokenAccountIx(owner, owner, C.STABLE)];
    if (!s.closing) ixs.push(C.ix('request_close', accounts));
    const plan = [];
    // Net against up to three shorts on their buy route, most room first. Their snapshot `fill` is
    // capped by the pool's idle xSOL, but netting uses none (routes.rs handle_net), so with the pool
    // fully lent it reads 0 (stress run, 8 Dec). The room here is math.rs buy_fill at NAV, uncapped,
    // at the lower of a short's two aims, less 2% for the price moving before this lands. If a
    // filler takes a counter first, the program nets what is left and the buy-back below pays the rest.
    const nav = snap.market.nav, xlev = snap.market.lev, pp = snap.pool.params;
    const aim = (pp.buyTrigger + Math.floor(pp.buyTrigger / 1000)) / 1e4;
    const room = c => {
      const dv = Number(c.debt) * nav, x = (aim * (Number(c.reserve) - dv) - xlev * dv) / (xlev * nav);
      const est = x > 0 && Number.isFinite(x) ? BigInt(Math.floor(x * 0.98)) : 0n;
      return est > c.fill ? est : c.fill;
    };
    const counters = snap.shorts.filter(x => x.address !== address && x.quoted && x.side === 1 && !x.closing)
      .map(x => ({ x, room: room(x) })).filter(c => c.room > 0n).sort((a, b) => (a.room > b.room ? -1 : a.room < b.room ? 1 : 0));
    let netted = 0n;
    // Transaction size: with Hylo's swap and the Earn withdrawal one net fits (1,202 of 1,232 bytes);
    // with close_now, three (1,217).
    for (const { x: c, room: r } of counters.slice(0, snap.market.canBuy ? 1 : 3)) {
      if (netted >= s.debt) break;
      const take = s.debt - netted < r ? s.debt - netted : r;
      ixs.push(C.ix('net', { short_over: L.pk(address), short_under: L.pk(c.address) }, L.u64le(take)));
      plan.push({ short: address, other: c.address });
      netted += take;
    }
    const left = s.debt - netted;
    const navE9 = BigInt(Math.round(snap.market.nav * 1e9));
    const onHylo = snap.market.canBuy;
    const price = onHylo ? navE9 * (10_000n + BigInt(Math.max(0, Math.round(snap.market.hyloBuyBps)))) / 10_000n : navE9 * 10_110n / 10_000n;
    const cost = (left * price + 999_999_999n) / 1_000_000_000n;
    const reserveAfter = s.reserve - netted * navE9 / 1_000_000_000n;
    // Every close ends in a buy-back step, even when the plan nets it all: close_on_hylo and close_now
    // buy back only what the nets left (none, if they took it all) and then pay out, so a net that
    // comes up short of its estimate is paid for here instead of failing settle_close.
    if (left === 0n && !onHylo) {
      ixs.push(C.createTokenAccountIx(owner, owner, XSOL));
      ixs.push(C.ix('close_now', { ...accounts, owner_xasset: L.ata(owner, XSOL) }, Buffer.alloc(0), C.earnWithdrawRemaining()));
      plan.push({ short: address });
      return { instructions: ixs, units: 900_000, store: { id, short: address, step: 'settle', deposited: String(s.deposited), reserve: String(s.reserve), plan }, summary: `Close rxSOL against other shorts` };
    }
    if (onHylo && reserveAfter >= cost) {
      ixs.push(C.ix('close_on_hylo', accounts, Buffer.alloc(0), [...C.hyloRemaining(), ...C.earnWithdrawRemaining()]));
      plan.push({ short: address });
      return { instructions: ixs, units: 1_300_000, store: { id, short: address, step: 'settle', deposited: String(s.deposited), reserve: String(s.reserve), debt: String(s.debt), plan }, summary: `Close rxSOL on Hylo's swap` };
    }
    // Fresh: a wallet told to mint xSOL elsewhere would otherwise read as empty for up to five
    // minutes (solana.mjs remembers a missing account). Stress run, 8 Dec: about 60% of closes refused so.
    const view = await C.walletView(wallet, [], { fresh: true });
    if (view.xsol < left) {
      throw new UserError(onHylo
        ? `The reserve cannot cover Hylo's price for the ${n0(tok(left))} xSOL still owed. Mint that xSOL into this wallet and close again.`
        : `This close buys back ${n0(tok(left))} xSOL in the same transaction. Mint xSOL into this wallet first. Hylo's swap that buys xSOL is closed while its collateral ratio is at or above 150%.`);
    }
    ixs.push(C.createTokenAccountIx(owner, owner, XSOL));
    ixs.push(C.ix('close_now', { ...accounts, owner_xasset: L.ata(owner, XSOL) }, Buffer.alloc(0), C.earnWithdrawRemaining()));
    plan.push({ short: address });
    return { instructions: ixs, units: 1_000_000, store: { id, short: address, step: 'settle', deposited: String(s.deposited), reserve: String(s.reserve), debt: String(left), plan }, summary: `Close rxSOL, buying back ${n0(tok(left))} xSOL` };
  },

  // Buys new shares of any open rxSOL with hyUSD, at its value less the entry fee (shares.rs).
  async add_to_short({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    if (snap.pool.controls.shortsPaused) throw new UserError('New shorts are paused by the admin');
    const { address, s } = heldShort(snap, params, wallet);
    const amount = C.toAtoms(params.amount);
    if (amount < 1_000_000n) throw new UserError('The smallest amount is 1 USDC');
    const view = await C.walletView(wallet, [], { fresh: true });
    if (view.stable < amount) throw new UserError(`This wallet holds ${usd(tok(view.stable))} of USDC`);
    const ix = C.ix('add_to_short', { holder: owner, short: L.pk(address), stake: C.stakeAddress(address, owner), holder_stable: L.ata(owner, C.STABLE) }, L.u64le(amount));
    return {
      instructions: [ix], units: 300_000,
      store: { short: address, id: s.id, owner: s.owner, amount: String(amount) },
      summary: `Add ${usd(tok(amount))} to rxSOL` + feeText(C.openFees(snap.pool, amount)),
    };
  },

  // Takes part of this wallet's shares out at once. Every share of the short is a full close.
  async take_out({ wallet, owner, params, settings }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const { address, s, stake } = heldShort(snap, params, wallet, { ended: true });
    if (!stake || stake.shares === 0n) throw new UserError(`This wallet holds no rxSOL of the book`);
    const shares = sharesFrom(params, stake.shares);
    if (shares <= 0n || shares > stake.shares) throw new UserError('Not that many shares');
    // An instant sale may not leave the book over the sell route's outer bound (shares.rs, research/01 §46).
    if (s.debt > 0n) {
      const nav = snap.market.nav, dv = tok(s.debt) * nav, equity = tok(s.reserve) - dv, outer = snap.pool.params.sellOuter / 1e4;
      const left = equity - equity * Number(shares) / Number(s.shares), levAfter = left > 0 ? snap.market.lev * dv / left : Infinity;
      if (levAfter > outer) {
        const maxValue = Math.max(0, equity - snap.market.lev * dv / outer), maxPct = Math.min(100, maxValue / (equity * Number(stake.shares) / Number(s.shares)) * 100);
        throw new UserError(`Selling that much now would leave the book at ${levAfter.toFixed(1)}x on SOL, over its ${outer.toFixed(1)}x limit. Sell up to ${Math.floor(maxPct)}% of your rxSOL now (${usd(maxValue)}), and the rest once the sell route has bought the book's debt back.`);
      }
    }
    const ix = C.ix('take_out', { holder: owner, short: L.pk(address), stake: C.stakeAddress(address, owner), holder_stable: L.ata(owner, C.STABLE) }, L.u64le(shares), C.earnWithdrawRemaining());
    const sale = [C.createTokenAccountIx(owner, owner, C.STABLE), ix];
    const store = { short: address, id: s.id, owner: s.owner, shares: String(shares) };
    // Paid out in another token (research/01 §68): the sale pays USDC, and a Jupiter swap after it,
    // in the same transaction, turns that USDC into the token picked. The payout is read from the
    // program by simulating the sale alone; 1% of it is held back from the swap, because the book's
    // value can move before the wallet signs (on the scratch fork a fresh book being levered up moved
    // it 1.2% in that time). What the swap does not take stays in the wallet as USDC. If the sale
    // pays less than the swap takes, the rest comes from USDC already in the wallet, or, with none,
    // the transaction fails and nothing is done.
    if (params.token && params.token !== C.STABLE_ADDR) {
      const blockhash = await S.latestBlockhash();
      const alone = S.compileMessage({ payer: owner, instructions: [L.computeLimitIx(700_000), ...sale], blockhash, tables: null });
      const sim = await C.serial(async () => { await C.hooks.beforeSend(); return S.simulateMessage(alone.message); });
      if (!sim.ok) { const r = C.refusalOf(sim); throw new UserError(r.message, r.code); }
      const payout = BigInt(C.parseLogs(sim.logs).find(e => e.type === 'take_out')?.payout ?? 0);
      const usdcIn = payout * 99n / 100n;
      if (usdcIn < 1_000_000n) throw new UserError('This sale pays under 1 USDC: too little to swap. Receive USDC instead.');
      // The sale and the swap share one transaction, and the sale's accounts leave little room: ask
      // for smaller routes until one fits. On the fork a route can use a program the fork cannot run;
      // that venue is left out and Jupiter asked again.
      // The sale's fixed accounts are read from its own lookup table, so a swap with more steps
      // (SOL's, for one) still fits beside it.
      const own = await saleTable(sale, [owner, L.ata(owner, C.STABLE), C.stakeAddress(address, owner)]);
      let swap = null, why = '';
      if (badVenues.fork !== R.fork.id) { badVenues.fork = R.fork.id; badVenues.labels.clear(); }
      const exclude = [...badVenues.labels];
      for (const opt of [{ maxAccounts: 40 }, { maxAccounts: 28 }, { maxAccounts: 20 }, { maxAccounts: 14, direct: true }, { maxAccounts: 28 }, { maxAccounts: 14, direct: true }]) {
        let plan;
        try { plan = await J.planOut({ wallet, outputMint: params.token, usdcAtoms: usdcIn, settings, maxAccounts: opt.maxAccounts, direct: !!opt.direct, exclude }); }
        catch (e) { why = e.message; if (/no route/i.test(e.message)) continue; throw e; }
        const msg = S.compileMessage({ payer: owner, instructions: [L.computeLimitIx(1_400_000), ...sale, ...plan.instructions], blockhash, tables: [own, ...plan.tables] });
        if (msg.size > S.MAX_TX_BYTES) { why = 'too large for one transaction'; continue; }
        const full = await C.serial(async () => { await C.hooks.beforeSend(); return S.simulateMessage(msg.message); });
        if (full.ok) { swap = plan; break; }
        // A failure inside the swap (an instruction after the sale's) is the route's, whatever its
        // error number says: a venue's own 6004 reads like this program's OracleRejected when the
        // logs are cut short. A venue the fork cannot run is left out of this fork's later sales too.
        const at = full.err?.InstructionError?.[0];
        if ((typeof at === 'number' && at > sale.length) || full.logs.some(l => /Unsupported program id|ProgramAccountNotFound|program that does not exist/i.test(l)) || /Unsupported program|ProgramAccountNotFound/i.test(JSON.stringify(full.err))) {
          for (const l of plan.labels) { if (!exclude.includes(l)) exclude.push(l); badVenues.labels.add(l); }
          why = `Jupiter's route through ${plan.labels.join(', ')} failed here`;
          continue;
        }
        const r = C.refusalOf(full);
        throw new UserError(r.message, r.code);
      }
      if (!swap) throw new UserError(`No Jupiter route for this payout fits one transaction with the sale (${why}). Receive USDC instead, or sell less.`);
      return {
        instructions: [...sale, ...swap.instructions], tables: [own, ...swap.tables], units: 1_400_000,
        store: { ...store, swap: swap.store },
        summary: `Sell ${pctOf(shares, s.shares)} of rxSOL and swap ${usd(tok(usdcIn))} of the USDC to at least ${swap.store.outText} on Jupiter`,
      };
    }
    return {
      instructions: sale, units: 700_000, store,
      summary: `Take ${pctOf(shares, s.shares)} of rxSOL out`,
    };
  },

  // Lists shares at a price per share in hyUSD. Shares 0 only changes the price.
  async list_shares({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const { address, s, stake, listing } = heldShort(snap, params, wallet);
    const held = stake?.shares ?? 0n;
    const shares = params.pct || params.shares ? sharesFrom(params, held) : 0n;
    if (shares > held) throw new UserError('Not that many shares');
    if (shares === 0n && !listing) throw new UserError('Pick how many shares to list');
    const price = Number(params.price);
    if (!(price > 0)) throw new UserError('Set a price per share');
    const priceE9 = BigInt(Math.round(price * 1e9));
    const ix = C.ix('list_shares', { seller: owner, short: L.pk(address), stake: C.stakeAddress(address, owner), listing: C.listingAddress(address, owner) }, Buffer.concat([L.u64le(shares), L.u64le(priceE9)]));
    return {
      instructions: [ix], units: 200_000,
      store: { short: address, id: s.id, owner: s.owner, shares: String(shares), priceE9: String(priceE9) },
      summary: shares > 0n ? `List ${n0(tok(shares))} shares of rxSOL at $${price.toFixed(4)} a share` : `Reprice the rxSOL listing to $${price.toFixed(4)} a share`,
    };
  },

  async cancel_listing({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const address = L.b58enc(C.parseAddress(params.short, 'short'));
    const s = snap.shorts.find(x => x.address === address);
    const listing = snap.listings.find(x => x.short === address && x.seller === wallet);
    if (!s || !listing) throw new UserError('This wallet has no listing on that rxSOL');
    const ix = C.ix('cancel_listing', { seller: owner, short: L.pk(address), stake: C.stakeAddress(address, owner), listing: C.listingAddress(address, owner) });
    return { instructions: [ix], units: 100_000, store: { short: address, id: s.id, owner: s.owner, shares: String(listing.shares) }, summary: `Take the rxSOL listing down` };
  },

  // Buys listed shares, cheapest listing first unless a seller is named.
  async buy_listed({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const { address, s } = heldShort(snap, params, wallet);
    const open = snap.listings.filter(x => x.short === address && x.seller !== wallet && (!params.seller || x.seller === params.seller)).sort((a, b) => (a.priceE9 < b.priceE9 ? -1 : 1));
    const l = open[0];
    if (!l) throw new UserError(`No one else is selling shares of rxSOL`);
    let shares = params.usd ? C.toAtoms(params.usd) * 1_000_000_000n / l.priceE9 : params.shares ? C.toAtoms(params.shares) : l.shares;
    if (shares > l.shares) shares = l.shares;
    if (shares <= 0n) throw new UserError('Pick how many shares to buy');
    const cost = (shares * l.priceE9 + 999_999_999n) / 1_000_000_000n, fee = C.tradeFee(cost);
    const view = await C.walletView(wallet, [], { fresh: true });
    if (view.stable < cost + fee) throw new UserError(`This costs ${usd(tok(cost + fee))} with the ${usd(tok(fee))} trade fee, and this wallet holds ${usd(tok(view.stable))} of USDC`);
    const seller = L.pk(l.seller);
    const ix = C.ix('buy_listed', {
      buyer: owner, short: L.pk(address), listing: C.listingAddress(address, seller), seller,
      buyer_stake: C.stakeAddress(address, owner), buyer_stable: L.ata(owner, C.STABLE), seller_stable: L.ata(seller, C.STABLE),
    }, Buffer.concat([L.u64le(shares), L.u64le(l.priceE9)]));
    return {
      instructions: [C.createTokenAccountIx(owner, seller, C.STABLE), ix], units: 200_000,
      store: { short: address, id: s.id, owner: s.owner, seller: l.seller, shares: String(shares), cost: String(cost) },
      summary: `Buy ${n0(tok(shares))} shares of rxSOL for ${usd(tok(cost))}, plus a ${usd(tok(fee))} trade fee`,
    };
  },

  async lend({ wallet, owner, params, settings }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    if (snap.pool.controls.lendingPaused) throw new UserError('New lending is paused by the admin');
    if (params.stable) {
      const amount = C.toAtoms(params.amount);
      if (amount <= 0n) throw new UserError('Enter an amount');
      const view = await C.walletView(wallet, [], { fresh: true });
      if (view.stable < amount) throw new UserError(`This wallet holds ${usd(tok(view.stable))} of USDC`);
      // What the door can take is not capped by idle xSOL: it spends none (research/01 §85).
      const open = snap.shorts.filter(s => !s.closing && s.door > 0n).sort((a, b) => (a.door > b.door ? -1 : 1));
      const target = open[0];
      if (!target) throw new UserError(snap.shorts.some(s => !s.closing) ? 'The USDC door is shut. rxSOL is at its target leverage or over it. Lend xSOL instead.' : 'The USDC door is shut. Nobody holds rxSOL yet. Lend xSOL instead.');
      const ix = C.ix('lend_stable', {
        owner, lender: C.lenderAddress(owner), short: L.pk(target.address), owner_stable: L.ata(owner, C.STABLE),
      }, L.u64le(amount));
      return {
        instructions: [C.createTokenAccountIx(owner, owner, C.STABLE), ...harvestFirst(snap), ix], units: 400_000,
        store: { amount: String(amount), stable: true, short: target.address },
        summary: `Lend USDC against rxSOL`,
      };
    }
    const viaJupiter = params.token && params.token !== C.XSOL_ADDR;
    let amount, before = [], tables = null, swap = null;
    if (viaJupiter) {
      swap = await J.plan({ purpose: 'lend', wallet, inputMint: params.token, amount: params.amount, settings, maxAccounts: params.maxAccounts });
      amount = swap.minOut; before = swap.instructions; tables = swap.tables;
    } else {
      amount = C.toAtoms(params.amount);
      const view = await C.walletView(wallet, [], { fresh: true });
      if (view.xsol < amount) throw new UserError(`This wallet holds ${n0(tok(view.xsol))} xSOL`);
    }
    if (amount <= 0n) throw new UserError('Enter an amount');
    const lend = C.ix('lend', { owner, lender: C.lenderAddress(owner), owner_xasset: L.ata(owner, XSOL) }, L.u64le(amount));
    return {
      instructions: [...before, ...harvestFirst(snap), lend], tables, units: viaJupiter ? 1_400_000 : 300_000,
      store: { amount: String(amount), swap: swap?.store ?? null },
      summary: swap ? `Swap ${swap.inText} to xSOL and lend at least ${n0(tok(amount))} xSOL` : `Lend ${n0(tok(amount))} xSOL`,
    };
  },

  // Move hyUSD above the 15% cash slice into Hylo's Earn Pool. The keeper calls this with amount 0.
  async earn_deposit({ owner }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    return {
      instructions: [C.ix('earn_deposit', { caller: owner, shyusd_mint: C.SHYUSD_MINT, lp_vault: C.SHYUSD_VAULT }, L.u64le(0), C.earnDepositRemaining())],
      units: 400_000, store: {}, summary: "Deposit surplus hyUSD into Hylo's Earn Pool",
    };
  },

  async withdraw({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const amount = C.toAtoms(params.amount);
    if (amount <= 0n) throw new UserError('Enter an amount');
    const view = await C.walletView(wallet, [], { fresh: true });
    if (view.lent < amount) throw new UserError(view.lent > 0n ? `This wallet has ${n0(tok(view.lent))} xSOL lent` : 'This wallet has not lent anything');
    // Out in USDC from the book's reserve (research/01 §92): only while the book is over its target, and
    // only what brings it back there, as Hylo redeems hyUSD into a pool under 150% and never past it.
    if (params.stable) {
      const book = snap.shorts.find(s => s.address === snap.pool.book && !s.closing);
      const fee = book ? C.usdcExitFee(book.levE4) : null;
      if (!book || fee == null || book.exit <= 0n) throw new UserError(book ? 'The USDC exit is shut. rxSOL is at its target leverage or under it. Withdraw xSOL instead.' : 'The USDC exit is shut. Nobody holds rxSOL yet. Withdraw xSOL instead.');
      const x = claimX(snap, amount);
      if (x > book.exit) throw new UserError(`rxSOL takes back up to ${n0(tok(book.exit))} xSOL of debt now. Withdraw less, or take the rest in xSOL.`);
      return {
        instructions: [C.createTokenAccountIx(owner, owner, C.STABLE), ...harvestFirst(snap), C.ix('withdraw_stable', { owner, lender: C.lenderAddress(owner), short: L.pk(book.address), owner_stable: L.ata(owner, C.STABLE) }, L.u64le(amount))],
        store: { amount: String(amount), stable: true }, summary: `Withdraw ${n0(tok(amount))} yxSOL as USDC`, units: 400_000,
      };
    }
    // A claim returns its value as vested this epoch, or less after a loss, as withdraw_lend pays it.
    if (snap.pool.idle < claimX(snap, amount)) throw new UserError(`Only ${n0(tok(snap.pool.idle))} xSOL is idle right now. The rest is out with the shorts.`);
    return {
      instructions: [C.createTokenAccountIx(owner, owner, XSOL), ...harvestFirst(snap), C.ix('withdraw_lend', { owner, lender: C.lenderAddress(owner), owner_xasset: L.ata(owner, XSOL) }, L.u64le(amount))],
      store: { amount: String(amount) }, summary: `Withdraw ${n0(tok(amount))} xSOL`,
    };
  },

  // Sell xSOL into the open sell routes, best bid first.
  async sell_to_pool({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    let left = C.toAtoms(params.amount);
    if (left <= 0n) throw new UserError('Enter an amount');
    const view = await C.walletView(wallet, [], { fresh: true });
    if (view.xsol < left) throw new UserError(`This wallet holds ${n0(tok(view.xsol))} xSOL`);
    const routes = sortBy(snap.shorts.filter(s => s.side === 2 && s.fill > 0n), 'price', -1).slice(0, 6);
    if (!routes.length) throw new UserError('No sell route is open right now');
    const plan = [], ixs = [C.createTokenAccountIx(owner, owner, C.STABLE)];
    // Each fill carries the Earn withdrawal's accounts, so only two or three fit one transaction
    // (stress run, 8 Dec: four never did). Add routes while the transaction still fits.
    for (const s of routes) {
      if (left <= 0n) break;
      const take = left < s.fill ? left : s.fill;
      const fill = C.ix('fill_sell_route', { filler: owner, short: L.pk(s.address), filler_xasset: L.ata(owner, XSOL), filler_stable: L.ata(owner, C.STABLE) }, Buffer.concat([L.u64le(take), L.u64le(s.price * 999n / 1000n)]), C.earnWithdrawRemaining());
      if (plan.length && !fits(owner, [...ixs, fill], 300_000 + 80_000 * (plan.length + 1))) break;
      ixs.push(fill);
      plan.push({ short: s.address, take: String(take) });
      left -= take;
    }
    const sold = sum(plan, p => BigInt(p.take));
    return { instructions: ixs, units: 300_000 + 80_000 * plan.length, store: { plan }, summary: `Sell ${n0(tok(sold))} xSOL to the pool` + (left > 0n ? ` (the most one transaction takes; sell the other ${n0(tok(left))} next)` : '') };
  },

  // Buy xSOL from the open buy routes with hyUSD, best ask first. `amount` is hyUSD to spend.
  async buy_from_pool({ wallet, owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    let left = C.toAtoms(params.amount);
    if (left <= 0n) throw new UserError('Enter an amount');
    const view = await C.walletView(wallet, [], { fresh: true });
    if (view.stable < left) throw new UserError(`This wallet holds ${usd(tok(view.stable))} of USDC`);
    const routes = sortBy(snap.shorts.filter(s => s.side === 1 && s.fill > 0n), 'price', 1).slice(0, 6);
    if (!routes.length) throw new UserError('No buy route is open right now');
    const plan = [], ixs = [C.createTokenAccountIx(owner, owner, XSOL)];
    for (const s of routes) {
      const want = left * 1_000_000_000n / s.price;
      const take = want < s.fill ? want : s.fill;
      if (take <= 0n) break;
      const fill = C.ix('fill_buy_route', { filler: owner, short: L.pk(s.address), filler_xasset: L.ata(owner, XSOL), filler_stable: L.ata(owner, C.STABLE) }, Buffer.concat([L.u64le(take), L.u64le(s.price * 1001n / 1000n)]));
      if (plan.length && !fits(owner, [...ixs, fill], 300_000 + 80_000 * (plan.length + 1))) break;
      ixs.push(fill);
      plan.push({ short: s.address, take: String(take) });
      left -= (take * s.price + 999_999_999n) / 1_000_000_000n;
      if (left <= 0n) break;
    }
    if (!plan.length) throw new UserError('That is too little to buy any xSOL');
    return { instructions: ixs, units: 100_000 + 80_000 * plan.length, store: { plan }, summary: `Buy ${n0(tok(sum(plan, p => BigInt(p.take))))} xSOL from the pool` };
  },

  // A wallet's own trade between hyUSD and xSOL outside the pool: on Hylo's swap or on Jupiter.
  // Only the filler uses it, to trade back after it fills a route. Not offered to the pages.
  async market_swap({ wallet, owner, params }) {
    const sell = params.direction === 'sell';                 // sell xSOL for hyUSD, or buy xSOL with hyUSD
    const atoms = BigInt(params.atoms ?? 0);
    if (atoms <= 0n) throw new UserError('Enter an amount');
    const [inMint, outMint] = sell ? [C.XSOL_ADDR, C.STABLE_ADDR] : [C.STABLE_ADDR, C.XSOL_ADDR];
    const what = sell ? `${n0(tok(atoms))} xSOL` : `${usd(tok(atoms))} of USDC`;
    if (params.venue === 'hylo') {
      return {
        instructions: [C.createTokenAccountIx(owner, owner, sell ? HYUSD : XSOL), swapIx(sell ? 'lever_to_stable' : 'stable_to_lever', owner, C.live.oracle, atoms)],
        units: 300_000, store: { venue: 'hylo', direction: params.direction, atoms: String(atoms) }, summary: `${sell ? 'Sell' : 'Spend'} ${what} on Hylo's swap`,
      };
    }
    const j = await J.marketSwap(wallet, inMint, outMint, atoms, { slippageBps: 50, maxAccounts: params.maxAccounts ?? 40 });
    return {
      instructions: j.instructions, tables: j.tables, units: 1_000_000,
      store: { venue: 'jupiter', direction: params.direction, atoms: String(atoms), quoted: String(j.outAtoms), route: j.labels }, summary: `${sell ? 'Sell' : 'Spend'} ${what} on Jupiter`,
    };
  },

  // Move debt between shorts that need opposite trades, at NAV. Anyone may call it.
  async net({ params = {} } = {}) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const over = sortBy(snap.shorts.filter(s => s.side === 2 && s.debt > 0n), 'fill', -1);
    // A buy route's `fill` here is capped by the pool's idle xSOL, but netting moves debt between
    // shorts and uses no idle xSOL (routes.rs handle_net). Ranked by reserve, the room each can take.
    // Stress run, 8 Dec: with the pool fully lent, 1,517 shorts on their buy route showed a fill of
    // 0, so nothing netted while 1,419 shorts sat over their band after a 15% squeeze.
    const under = sortBy(snap.shorts.filter(s => s.side === 1 && !s.closing), 'reserve', -1);
    if (!over.length || !under.length) throw new UserError('Nothing to net: it takes one short with its sell route open and another with its buy route open');
    const plan = [], most = Math.min(Math.max(Number(params.pairs) || 4, 1), 8);
    for (let i = 0; i < Math.min(over.length, under.length, most); i++) plan.push({ short: over[i].address, other: under[i].address });
    return {
      instructions: plan.map(p => C.ix('net', { short_over: L.pk(p.short), short_under: L.pk(p.other) }, L.u64le(C.MAX_U64))),
      units: 60_000 + 60_000 * plan.length, store: { plan }, summary: 'Net the shorts against each other',
    };
  },

  // Once an epoch, after Hylo's own harvest: book the Earn Pool's rise as lenders' yield. The keeper calls it.
  async harvest() {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    return {
      instructions: [C.ix('harvest', { shyusd_mint: C.SHYUSD_MINT, lp_vault: C.SHYUSD_VAULT, earn_hyusd: C.EARN_HYUSD })],
      units: 100_000, store: {}, summary: "Harvest the Earn Pool's yield for this epoch",
    };
  },

  // Turn the lenders' pot of USDC into xSOL the book owes them (no trade, no route). The keeper calls it.
  async convert_harvest({ params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const s = snap.shorts.find(x => x.address === params.short);
    if (!s) throw new UserError('That short is not open');
    return {
      instructions: [C.ix('convert_harvest', { short: L.pk(s.address) })],
      units: 200_000, store: { short: s.address, id: s.id }, summary: `Turn lenders' USDC into xSOL owed by rxSOL`,
    };
  },

  // End a wiped short whose reserve the sell route has spent. Anyone may; the keeper does.
  async write_off({ params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const s = snap.shorts.find(x => x.address === params.short);
    if (!s) throw new UserError('That short is not open');
    return {
      instructions: [C.ix('write_off', { short: L.pk(s.address), owner: L.pk(s.owner) })],
      units: 200_000, store: { short: s.address, id: s.id, owner: s.owner, deposited: String(s.deposited) }, summary: `Write off wiped rxSOL`,
    };
  },

  // Make the pool trade on Hylo's own swap for one short. The program decides whether it may.
  async hylo({ owner, params }) {
    const snap = await C.snapshot({ fresh: true });
    needPool(snap);
    const s = snap.shorts.find(x => x.address === params.short);
    if (!s) throw new UserError('That short is not open');
    return {
      instructions: [C.ix('rebalance_on_hylo', { caller: owner, short: L.pk(s.address), caller_stake: C.stakeAddress(s.address, owner) }, L.u64le(C.MAX_U64), [...C.hyloRemaining(), ...C.earnWithdrawRemaining()])],
      units: 1_100_000, store: { plan: [{ short: s.address }], id: s.id, owner: s.owner }, summary: `Trade rxSOL on Hylo's swap`,
    };
  },

  // ----- the admin's transactions. The program checks the signer is the pool's admin. -----
  async init_pool({ owner, params }) {
    if (await C.readPool()) throw new UserError('The pool already exists');
    const p = params.params ?? C.DEFAULT_PARAMS, problem = C.paramsProblem(p);
    if (problem) throw new UserError(problem);
    return { instructions: [C.ix('init_pool', { admin: owner }, C.paramsArg(p))], units: 300_000, store: { params: p }, summary: 'Create the xSOL pool' };
  },
  async set_params({ wallet, owner, params }) {
    const pool = await adminPool(wallet);
    const p = { ...pool.params, ...(params.params || {}) }, problem = C.paramsProblem(p);
    if (problem) throw new UserError(problem);
    return { instructions: [C.ix('set_params', { admin: owner }, C.paramsArg(p))], store: { before: pool.params, params: p }, summary: 'Set the leverage ladder and route prices' };
  },
  async set_controls({ wallet, owner, params }) {
    const pool = await adminPool(wallet);
    const now = pool.controls;
    const hyloMode = params.hyloMode === undefined ? now.hyloMode : Number(params.hyloMode);
    if (![0, 1, 2].includes(hyloMode)) throw new UserError("Pick how Hylo's swap may be used");
    const reserveCap = params.reserveCap === undefined ? now.reserveCap : C.toAtoms(params.reserveCap || '0');
    if (reserveCap > C.MAX_U64) throw new UserError('That cap is too large');
    const c = { hyloMode, shortsPaused: params.shortsPaused === undefined ? now.shortsPaused : !!params.shortsPaused, lendingPaused: params.lendingPaused === undefined ? now.lendingPaused : !!params.lendingPaused, reserveCap };
    return {
      instructions: [C.ix('set_controls', { admin: owner }, C.controlsArg(c))],
      store: { before: { ...now, reserveCap: String(now.reserveCap) }, controls: { ...c, reserveCap: String(c.reserveCap) } }, summary: 'Set the pool controls',
    };
  },
  // This pool's base borrow rate (% a year) and the multiplier's ceiling (×), interest.rs, research/01 §52.
  async set_borrow_rate({ wallet, owner, params }) {
    const pool = await adminPool(wallet), now = pool.rate;
    const base = params.base === undefined || params.base === '' ? now.base : Math.round(Number(params.base) * 100);
    const mult = params.mult === undefined || params.mult === '' ? now.mult : Math.round(Number(params.mult) * 1e4);
    if (![base, mult].every(Number.isFinite) || base < 0) throw new UserError('Enter numbers');
    if (mult < 10_000 || mult > 50_000) throw new UserError('The ceiling must be from 1x to 5x, as Hylo allows');
    if (base * mult / 1e4 > 10_000) throw new UserError('The base times the ceiling must stay at or under 100% a year');
    const r = { base, mult };
    return {
      instructions: [C.ix('set_borrow_rate', { admin: owner }, Buffer.concat([L.u32le(base), L.u32le(mult)]))],
      store: { before: now, rate: r }, summary: `Set the borrow rate: ${base / 100}% a year, up to ${mult / 1e4}x when the book is short of xSOL`,
    };
  },
  async propose_admin({ wallet, owner, params }) {
    await adminPool(wallet);
    const cancel = !params.newAdmin;
    const next = cancel ? new Uint8Array(32) : C.parseAddress(params.newAdmin, 'wallet address');
    if (!cancel && params.newAdmin === wallet) throw new UserError('That wallet is already the admin');
    return { instructions: [C.ix('propose_admin', { admin: owner }, Buffer.from(next))], store: { newAdmin: cancel ? null : params.newAdmin }, summary: cancel ? 'Cancel the admin handover' : `Name ${C.shortAddr(params.newAdmin)} as the next admin` };
  },
  // The admin's choice to help lenders with a loss (research/01 §82): from the protocol's kept fees
  // or new USDC from the admin's wallet, into the lenders' harvest. Never automatic; no backstop.
  async cover_loss({ wallet, owner, params }) {
    const pool = await adminPool(wallet);
    const from = ['fees', 'wallet'].indexOf(params.from);
    if (from < 0) throw new UserError('Pick where the money comes from');
    const amount = C.toAtoms(params.amount || '0');
    if (!(amount > 0n)) throw new UserError('Enter an amount');
    if (pool.lent === 0n) throw new UserError('No one is lending: there is no one to pay');
    const pot = pool.feeHyusd + pool.backstop;
    if (from === 0 && amount > pot) throw new UserError(`The protocol's kept fees hold ${(Number(pot) / 1e6).toFixed(2)} USDC`);
    if (from === 1) {
      const have = (await C.walletView(wallet)).stable ?? 0n;
      if (amount > have) throw new UserError(`Your wallet holds ${(Number(have) / 1e6).toFixed(2)} USDC`);
    }
    const ix = from === 1
      ? C.ix('cover_loss_deposit', { admin: owner, admin_stable: L.ata(owner, C.STABLE) }, L.u64le(amount))
      : C.ix('cover_loss', { admin: owner }, L.u64le(amount));
    const src = ["the protocol's kept fees", 'your wallet'][from];
    return { instructions: [ix], store: { from: params.from, amount: String(amount) }, summary: `Pay ${(Number(amount) / 1e6).toFixed(2)} USDC to lenders from ${src}` };
  },
  async accept_admin({ wallet, owner }) {
    const pool = await C.readPool();
    if (!pool) throw new UserError('The pool has not been created yet');
    if (pool.pendingAdmin !== wallet) throw new UserError('This wallet has not been named as the next admin');
    return { instructions: [C.ix('accept_admin', { new_admin: owner })], store: { before: pool.admin }, summary: 'Become the pool admin' };
  },
};
async function adminPool(wallet) {
  const pool = await C.readPool();
  if (!pool) throw new UserError('The pool has not been created yet');
  if (pool.admin !== wallet) throw new UserError("Only the pool's admin wallet can change this");
  return pool;
}
// What the pages may ask for. market_swap is the filler's own trade elsewhere, run in the backend only.

// Lenders' doors (lend, lend_stable, withdraw_lend) are shut while Hylo has harvested this epoch and
// the pool has not booked its share yet (program: pool.rs `require_harvested`). Anyone may harvest, so
// the transaction does it first.
const harvestFirst = snap => {
  const p = snap.pool;
  if (!p || !(p.earnNav > 0) || p.earnEpoch >= snap.epoch || snap.market.hyloHarvestEpoch !== snap.epoch) return [];
  return [C.ix('harvest', { shyusd_mint: C.SHYUSD_MINT, lp_vault: C.SHYUSD_VAULT, earn_hyusd: C.EARN_HYUSD })];
};
// xSOL a claim returns, as withdraw_lend pays it: (idle + debt + pot at the upper NAV) / lent.
// xSOL a withdrawal of `amount` claims pays, as withdraw_lend does (pool.rs `exit_e12`, research/01 §74).
const claimX = (snap, amount) => {
  if (snap.pool.lent === 0n) return amount;
  return BigInt(Math.floor(Number(amount) * C.claimValue(snap.pool, snap.market, snap.epoch)));
};

// Whether these instructions still fit one transaction (prepare checks again with the real blockhash).
const fits = (owner, instructions, units) =>
  S.compileMessage({ payer: owner, instructions: [L.computeLimitIx(units), ...instructions], blockhash: '11111111111111111111111111111111', tables: null }).size <= S.MAX_TX_BYTES;

// close_short_whole is the old whole-short close: it needs a holder of every share, which the
// pooled book never has (research/01 §45), so it is not offered.
export const ACTIONS = Object.keys(P).filter(a => a !== 'market_swap' && a !== 'close_short_whole');

// `quiet` is for the keeper: a refusal it runs into is not worth a line in the activity feed.
export async function prepare(action, wallet, params = {}, { quiet = false } = {}) {
  if (!R.fork) throw new UserError('The backend is still starting');
  if (!P[action]) throw new UserError('Unknown action');
  const owner = C.parseAddress(wallet, 'wallet address');
  const settings = await getSettings();
  // A Jupiter route can be too large to share a transaction with the deposit: ask for a smaller one.
  let plan = null, compiled = null;
  for (const maxAccounts of [40, 28, 20]) {
    plan = await P[action]({ wallet, owner, params: { ...params, maxAccounts }, settings });
    const blockhash = await S.latestBlockhash();
    compiled = S.compileMessage({ payer: owner, instructions: [L.computeLimitIx(plan.units ?? 200_000), ...plan.instructions], blockhash, tables: plan.tables ?? null });
    if (compiled.size <= S.MAX_TX_BYTES || !plan.tables) break;
  }
  if (compiled.size > S.MAX_TX_BYTES) throw new UserError('This is too much for one transaction. Try a smaller amount, or deposit the token the pool takes.');
  if (compiled.signers.length !== 1 || compiled.signers[0] !== wallet) throw new Error('a prepared transaction must need the wallet and nobody else');
  // The program's own verdict, before anyone is asked to sign.
  const sim = await C.serial(async () => { await C.hooks.beforeSend(); return S.simulateMessage(compiled.message); });
  if (!sim.ok) {
    const r = C.refusalOf(sim);
    if (!quiet && ['RouteStillBetter', 'HyloSwapClosed', 'Paused', 'CapReached', 'NotEnoughIdle'].includes(r.code)) {
      await db.insertEvent({ forkId: R.fork.id, type: 'refused', wallet, body: `${plan.summary}: refused. ${r.message}`, chainUnix: Number((await L.clock()).unix) });
    }
    throw new UserError(r.message, r.code);
  }
  const row = await db.insertTx({ forkId: R.fork.id, action, wallet, params: plan.store ?? {}, message: compiled.message.toString('base64'), summary: plan.summary, ttlSecs: TTL_SECS });
  return { ok: true, id: row.id, summary: plan.summary, message: compiled.message.toString('base64'), tx: S.unsignedWire(compiled.message).toString('base64'), version: plan.tables ? 0 : 'legacy', expiresAt: row.expires_at, units: sim.units };
}

// ---------- submit ----------
export async function submit(id, signature) {
  if (!R.fork) throw new UserError('The backend is still starting');
  if (!/^\d+$/.test(String(id))) throw new UserError('Unknown transaction');
  const row = await db.getTx(String(id));
  if (!row || String(row.fork_id) !== String(R.fork.id)) throw new UserError('Unknown transaction');
  if (row.status !== 'prepared') throw new UserError('This transaction was already sent');
  if (row.expired) throw new UserError('This transaction is over 90 seconds old. Prepare it again.');
  const message = Buffer.from(row.message, 'base64');
  const sig = Buffer.from(String(signature || ''), 'base64');
  if (sig.length !== 64 || !S.verifySignature(row.wallet, message, sig)) throw new UserError('That signature is not from the wallet this transaction was prepared for');
  if (!(await db.claimTx(row.id))) throw new UserError('This transaction was already sent');
  let result;
  try {
    result = await C.serial(async () => { await C.hooks.beforeSend(); return S.sendWire(S.wireTx(message, [sig])); });
  } catch (e) {
    await db.finishTx(row.id, { status: 'failed', errorCode: 'SendFailed', errorMessage: e.message });
    throw e;
  }
  C.invalidate();
  const chainUnix = Number((await L.clock()).unix);
  result.events = C.parseLogs(result.logs);
  if (!result.ok) {
    const r = C.refusalOf(result);
    await db.finishTx(row.id, { status: 'failed', signature: result.sig, errorCode: r.code, errorMessage: r.message, units: result.units, chainUnix });
    await db.insertEvent({ forkId: R.fork.id, type: 'refused', wallet: row.wallet, body: `${row.summary}: refused. ${r.message}`, txId: row.id, chainUnix });
    return { ok: false, code: r.code, message: r.message, signature: result.sig };
  }
  await db.finishTx(row.id, { status: 'confirmed', signature: result.sig, units: result.units, chainUnix });
  const done = await F[row.action]({ row, params: row.params, result, chainUnix, who: label(row.wallet) });
  return { ok: true, id: row.id, signature: result.sig, units: result.units, message: done?.message ?? row.summary };
}

// ---------- what each confirmed transaction leaves in Postgres ----------
const note = (row, chainUnix, type, body, data = null) => db.insertEvent({ forkId: R.fork.id, type, wallet: row.wallet, body, data, txId: row.id, chainUnix });

async function recordFills({ row, params, result, chainUnix, who }) {
  const fills = result.events.filter(e => e.type === 'fill');
  const made = [];
  for (let i = 0; i < fills.length; i++) {
    const e = fills[i], p = params.plan?.[i] ?? {};
    const xsol = tok(e.xasset), hyusd = tok(e.stable), bps = Math.round((Number(e.price_e9) / Number(e.nav_e9) - 1) * 1e4);
    // A rebalance settles at NAV for the short; what the price was off NAV is the lenders' (owner, 8 Dec).
    const lenders = e.lenders ?? '0', lx = tok(lenders), lusd = lx * Number(e.nav_e9) / 1e9;
    const toLenders = lenders !== '0' ? `. Settled at NAV for the short: lenders ${lx >= 0 ? 'gained' : 'paid'} ${usd(Math.abs(lusd))}` : '';
    const say = {
      buy_route: `${who} bought ${n0(xsol)} xSOL from the pool for ${usd(hyusd)} (${bpsStr(bps)} against NAV)`,
      sell_route: `${who} sold ${n0(xsol)} xSOL to the pool for ${usd(hyusd)} (${bpsStr(bps)} against NAV)`,
      net: `${n0(xsol)} xSOL of debt (${usd(hyusd)}) moved between two shorts at NAV`,
      hylo_sell: `The pool sold ${n0(xsol)} xSOL on Hylo's swap for ${usd(hyusd)} (${bpsStr(bps)} against NAV)`,
      hylo_buy: `The pool bought ${n0(xsol)} xSOL on Hylo's swap for ${usd(hyusd)} (${bpsStr(bps)} against NAV)`,
      close_fill: `${who} brought ${n0(xsol)} xSOL to close a short, for ${usd(hyusd)} (${bpsStr(bps)} against NAV)`,
    }[e.kind] ?? e.kind;
    const body = say + toLenders;
    const filler = e.kind === 'net' ? null : e.kind.startsWith('hylo') ? 'hylo' : row.wallet;
    await db.insertFill({ forkId: R.fork.id, txId: row.id, kind: e.kind, short: p.short, shortOther: p.other, filler, xasset: e.xasset, stable: e.stable, priceE9: e.price_e9, navE9: e.nav_e9, bps, units: result.units, chainUnix, lenders });
    await note(row, chainUnix, 'fill', body, { cat: e.kind === 'net' ? 'net' : 'fill', kind: e.kind, usd: hyusd, xsol, bps, lendersUsd: lusd, short: p.short ?? null, other: p.other ?? null });
    made.push({ kind: e.kind, xsol, hyusd, bps, lendersUsd: lusd, body });
  }
  return made;
}
const totals = made => ({ x: made.reduce((t, f) => t + f.xsol, 0), h: made.reduce((t, f) => t + f.hyusd, 0) });

// "…, fees $x to the protocol and $y to lenders": the opening fee (fees.rs) in a summary.
// The first deposit's out-of-band charge (shorts.rs, research/01 §95): the buy route's last price on the
// debt that takes the new book to its buy trigger, to the lenders. An estimate; the program sizes it.
const openCharge = (snap, amount) => {
  const [p, l] = C.openFees(snap.pool, amount), net = tok(amount - p - l), P0 = snap.pool.params ?? C.DEFAULT_PARAMS;
  const charge = Math.min(net * (P0.buyTrigger / 1e4) / (snap.market.lev || 1) * Math.abs(P0.buyEnd ?? -130) / 1e4, net / 2);
  return charge > 0.005 ? `, and about ${usd(charge)} out-of-band charge to lenders` : '';
};
const feeText = ([p, l]) => `. Opening fee ${usd(tok(p))}${l > 0n ? `, plus ${usd(tok(l))} to lenders while xSOL is scarce` : ''}`;
const fees = e => ({ protocolFee: tok(e?.protocol_fee ?? e?.close_fee ?? e?.trade_fee ?? 0), lenderFee: tok(e?.lender_fee ?? 0) });
const feeBody = e => { const f = fees(e); return f.protocolFee > 0 ? `, protocol fee ${usd(f.protocolFee)}${f.lenderFee > 0 ? `, ${usd(f.lenderFee)} to lenders` : ''}` : ''; };

const F = {
  async open_short({ row, params, result, chainUnix, who }) {
    // A deposit into the live book (research/01 §45) is recorded as buying rxSOL.
    if (params.mode === 'add') {
      const e = result?.events?.find(x => x.type === 'add');
      const amount = tok(e?.amount ?? params.amount), shares = tok(e?.shares ?? 0), total = tok(e?.total_shares ?? 0);
      const how = params.swap ? `swapped ${params.swap.inText} on Jupiter and bought` : 'bought';
      const sol = (await C.snapshot()).market.sol;
      await note(row, chainUnix, 'add', `${who} ${how} ${n0(shares)} rxSOL for ${usd(amount)} (${total > 0 ? (shares / total * 100).toFixed(1) : '0'}% of the book)${tok(e?.fee ?? 0) > 0 ? `, out-of-band charge ${usd(tok(e.fee))} to lenders` : ''}` + feeBody(e), { cat: 'add', usd: amount, fee: tok(e?.fee ?? 0), shares, sol, short: params.short, id: params.id, ...fees(e) });
      return { message: `${n0(shares)} rxSOL bought for ${usd(amount)}. The book's leverage floats; its routes act only if it leaves the band.` };
    }
    const ev = result?.events?.find(x => x.type === 'open_short');
    C.trackShort(params.short);
    await db.recordShortOpen({ forkId: R.fork.id, address: params.short, owner: row.wallet, shortId: params.id, deposited: params.amount, openedUnix: chainUnix, depositToken: params.swap?.inputMint, depositAmount: params.swap?.inAtoms, txId: row.id });
    const amount = usd(tok(params.amount)), f0 = fees(ev);
    // The first buyer's rxSOL: the deposit less its fees, less the 0.1 dead shares no one holds (shorts.rs).
    const charge = tok(ev?.charge ?? 0n);
    const opened = Math.max(0, tok(params.amount) - f0.protocolFee - f0.lenderFee - charge - 0.1), sol = (await C.snapshot()).market.sol;
    await note(row, chainUnix, 'open', (params.swap ? `${who} swapped ${params.swap.inText} on Jupiter and opened rxSOL book with ${amount}` : `${who} opened rxSOL book with ${amount}`) + (charge > 0 ? `, out-of-band charge ${usd(charge)} to lenders` : '') + feeBody(ev), { cat: 'open', usd: tok(params.amount), shares: opened, sol, short: params.short, id: params.id, ...fees(ev) });
    return { message: `You opened the pool's rxSOL book with ${amount}. Its buy route is now selling xSOL for it.` };
  },
  async close_short(ctx) {
    if (ctx.params.step === 'takeout') return F.take_out(ctx);
    return F.close_short_whole(ctx);
  },
  async close_short_whole({ row, params, result, chainUnix, who }) {
    if (params.step === 'request') {
      await db.markShortClosing(R.fork.id, params.short, chainUnix);
      await note(row, chainUnix, 'close', `${who} asked to close rxSOL: ${n0(tok(params.debt))} xSOL to buy back`);
      return { message: `rxSOL is closing. Its sell route is buying back ${n0(tok(params.debt))} xSOL.` };
    }
    await recordFills({ row, params, result, chainUnix, who });
    const e = result.events.find(x => x.type === 'settle_close');
    const payout = e ? e.payout : params.reserve, deposited = e ? e.deposited : params.deposited;
    C.untrackShort(params.short);
    await db.markShortClosed(R.fork.id, params.short, { unix: chainUnix, payout, txId: row.id });
    await note(row, chainUnix, 'settle', `${who} closed rxSOL: ${usd(tok(deposited))} in, ${usd(tok(payout))} out` + feeBody(e), { cat: 'close', usd: tok(payout), pnl: tok(payout) - tok(deposited), short: params.short, id: params.id, ...fees(e) });
    return { message: `rxSOL is closed. ${usd(tok(payout))} is back in the wallet.` };
  },
  async lend({ row, params, result, chainUnix, who }) {
    const x = n0(tok(params.amount));
    // The USDC door takes only what the book wants, so the amounts come from the program's own log.
    const door = params.stable ? result?.events?.find(e => e.type === 'lend_stable') : null;
    const took = door?.stable ? tok(door.stable) + (door.fee ? tok(door.fee) : 0) : tok(params.amount);
    const body = params.stable ? `${who} lent ${usd(took)} of USDC against a short` : params.swap ? `${who} swapped ${params.swap.inText} on Jupiter and lent ${x} xSOL` : `${who} lent ${x} xSOL`;
    const nav = (await C.snapshot()).market.nav;
    // yxSOL credited, after the deposit fee, from the program's own log ("XS lend … credited=").
    const ev = result?.events?.find(x => x.type === 'lend'), credited = ev?.credited ? tok(ev.credited) : null;
    await note(row, chainUnix, 'lend', body, { cat: 'lend', usd: params.stable ? took : tok(params.amount) * nav, xsol: params.stable ? (door?.xasset ? tok(door.xasset) : took / nav) : tok(params.amount), claims: credited });
    const lendFee = door?.fee ? tok(door.fee) : 0;
    return { message: params.stable ? `${usd(took)} of USDC lent${lendFee > 0 ? `, ${usd(lendFee)} of it the fee` : ''}. The claim is in xSOL.` : `${x} xSOL lent to the pool.` };
  },
  async withdraw({ row, params, result, chainUnix, who }) {
    if (params.stable) {
      const e = result.events.find(x => x.type === 'withdraw_stable');
      const got = e ? tok(e.received) : 0, x = e ? tok(e.xasset) : 0, fee = e ? tok(e.fee) : 0;
      await note(row, chainUnix, 'withdraw', `${who} withdrew ${usd(got)} of USDC from rxSOL's reserve, ${n0(x)} xSOL of its debt`, { cat: 'withdraw', usd: got, xsol: x, claims: tok(params.amount) });
      return { message: `${usd(got)} of USDC is back in the wallet${fee > 0 ? ` after a ${usd(fee)} fee` : ', with no fee'}.` };
    }
    const e = result.events.find(x => x.type === 'withdraw_lend');
    const got = e ? tok(e.received) : tok(params.amount), nav = (await C.snapshot()).market.nav;
    await note(row, chainUnix, 'withdraw', `${who} withdrew ${n0(got)} xSOL`, { cat: 'withdraw', usd: got * nav, xsol: got, claims: tok(params.amount) });
    return { message: `${n0(got)} xSOL is back in the wallet.` };
  },
  async earn_deposit({ row, result, chainUnix, who }) {
    const e = result.events.find(x => x.type === 'earn_deposit');
    const sent = e?.hyusd ? usd(tok(e.hyusd)) : 'the surplus';
    await note(row, chainUnix, 'earn', `${who} deposited ${sent} of hyUSD into Hylo's Earn Pool`, { cat: 'earn', usd: e?.hyusd ? tok(e.hyusd) : null });
    return { message: `${sent} of hyUSD is in Hylo's Earn Pool as sHYUSD.` };
  },
  async sell_to_pool(ctx) { const t = totals(await recordFills(ctx)); return { message: `Sold ${n0(t.x)} xSOL to the pool for ${usd(t.h)}.` }; },
  async buy_from_pool(ctx) { const t = totals(await recordFills(ctx)); return { message: `Bought ${n0(t.x)} xSOL from the pool for ${usd(t.h)}.` }; },
  // Shares and the marketplace (shares.rs). Each event names the short so it shows on that short's trades.
  async add_to_short({ row, params, result, chainUnix, who }) {
    const e = result.events.find(x => x.type === 'add');
    const amount = tok(e?.amount ?? params.amount), fee = tok(e?.fee ?? 0), shares = tok(e?.shares ?? 0), total = tok(e?.total_shares ?? 0);
    await note(row, chainUnix, 'add', `${who} added ${usd(amount)} to rxSOL for ${n0(shares)} shares (${(shares / total * 100).toFixed(1)}%), entry fee ${usd(fee)}` + feeBody(e), { cat: 'add', usd: amount, fee, shares, short: params.short, id: params.id, ...fees(e) });
    return { message: `${usd(amount)} is in rxSOL: ${n0(shares)} shares. Its buy route levers the new money up to 3x.` };
  },
  async take_out({ row, params, result, chainUnix, who }) {
    const e = result.events.find(x => x.type === 'take_out');
    const payout = tok(e?.payout ?? 0), fee = tok(e?.fee ?? 0), paid = tok(e?.paid ?? 0), shares = tok(e?.shares ?? params.shares), sol = (await C.snapshot()).market.sol;
    const sw = params.swap, swapped = sw ? `. ${usd(tok(sw.usdcIn))} of it swapped on Jupiter to at least ${sw.outText}` : '';
    await note(row, chainUnix, 'takeout', `${who} sold ${n0(shares)} rxSOL: ${usd(payout)} paid out${fee > 0 ? `, out-of-band charge ${usd(fee)} to lenders` : ''}` + feeBody(e) + swapped, { cat: 'takeout', usd: payout, fee, pnl: payout - paid, shares, sol, short: params.short, id: params.id, ...fees(e), ...(sw ? { outToken: sw.symbol, outMin: sw.outText } : {}) });
    return { message: sw ? `${usd(payout)} paid out; at least ${sw.outText} is in the wallet${payout - tok(sw.usdcIn) >= 0.01 ? `, and ${usd(payout - tok(sw.usdcIn))} of USDC` : ''}.` : `${usd(payout)} of USDC is back in the wallet.` };
  },
  async list_shares({ row, params, chainUnix, who }) {
    const price = Number(params.priceE9) / 1e9, shares = tok(params.shares);
    await note(row, chainUnix, 'list', shares > 0 ? `${who} listed ${n0(shares)} shares of rxSOL at $${price.toFixed(4)} a share` : `${who} repriced their rxSOL listing to $${price.toFixed(4)} a share`, { cat: 'list', usd: shares * price, shares, price, short: params.short, id: params.id });
    return { message: shares > 0 ? `${n0(shares)} shares of rxSOL are on the marketplace at $${price.toFixed(4)}.` : `The listing is now $${price.toFixed(4)} a share.` };
  },
  async cancel_listing({ row, params, chainUnix, who }) {
    await note(row, chainUnix, 'list', `${who} took their rxSOL listing down`, { cat: 'unlist', short: params.short, id: params.id });
    return { message: `The rxSOL listing is down; its shares are back with you.` };
  },
  async buy_listed({ row, params, result, chainUnix, who }) {
    const e = result.events.find(x => x.type === 'buy_listed');
    const cost = tok(e?.cost ?? params.cost), shares = tok(e?.shares ?? params.shares), sellerPaid = tok(e?.seller_paid ?? 0), sol = (await C.snapshot()).market.sol;
    await note(row, chainUnix, 'trade', `${who} bought ${n0(shares)} shares of rxSOL from ${label(params.seller)} for ${usd(cost)}` + feeBody(e), { cat: 'trade', usd: cost, shares, sol, seller: params.seller, sellerPnl: cost - sellerPaid, short: params.short, id: params.id, ...fees(e) });
    return { message: `You hold ${n0(shares)} more shares of rxSOL, bought for ${usd(cost)}.` };
  },
  // A trade outside the pool: not pool activity, so nothing goes in the feeds.
  async market_swap({ params }) { return { message: `Traded on ${params.venue === 'hylo' ? "Hylo's swap" : 'Jupiter'}.` }; },
  async net(ctx) { const t = totals(await recordFills(ctx)); return { message: `Netted ${n0(t.x)} xSOL of debt (${usd(t.h)}) between shorts at NAV. No trade, no spread.` }; },
  async hylo(ctx) { const made = await recordFills(ctx); return { message: made[0]?.body ? made[0].body + '.' : "Traded on Hylo's swap." }; },
  async harvest({ row, result, chainUnix, who }) {
    const e = result.events.find(x => x.type === 'harvest');
    const gain = e ? tok(e.gain) : 0, fee = e ? tok(e.fee) : 0;
    await note(row, chainUnix, 'earn', `${who} harvested the Earn Pool for epoch ${e?.epoch ?? '?'}: ${usd(gain)} of yield, ${usd(fee)} to the protocol, the rest to lenders`, { cat: 'harvest', usd: gain, fee, epoch: e ? Number(e.epoch) : null });
    return { message: gain > 0 ? `Harvested ${usd(gain)}. ${usd(gain - fee)} is waiting to become xSOL for lenders.` : 'Price recorded for this epoch. No yield to harvest yet.' };
  },
  async convert_harvest({ row, params, result, chainUnix, who }) {
    const e = result.events.find(x => x.type === 'convert_harvest');
    const x = e ? tok(e.xasset) : 0, h = e ? tok(e.stable) : 0;
    // A few atoms of room at the cap is not a delivery worth a line.
    if (h >= 0.005) await note(row, chainUnix, 'earn', `${who} turned ${usd(h)} of lenders' USDC into ${n0(x)} xSOL owed by rxSOL`, { cat: 'yield', usd: h, xsol: x, short: params.short, id: params.id });
    return { message: `${usd(h)} of yield became ${n0(x)} xSOL owed to lenders.` };
  },
  async write_off({ row, params, result, chainUnix }) {
    const e = result.events.find(x => x.type === 'write_off');
    const debt = e ? tok(e.debt) : 0;
    C.untrackShort(params.short);
    await db.markShortClosed(R.fork.id, params.short, { unix: chainUnix, payout: 0, txId: row.id });
    const nav = (await C.snapshot()).market.nav;
    await note(row, chainUnix, 'settle', `rxSOL was wiped. Its owner lost the ${usd(tok(params.deposited))} deposit and no more. ${n0(debt)} xSOL its reserve could not buy back was written off the lenders' claim. The admin may choose to cover it`, { cat: 'writeoff', usd: debt * nav, xsol: debt, pnl: -tok(params.deposited), short: params.short, id: params.id, owner: params.owner, backstop: cover });
    return { message: `rxSOL is written off: ${n0(debt)} xSOL of debt moved onto the lenders' claim.` };
  },

  async init_pool({ row, params, result, chainUnix, who }) {
    const c = await L.clock();
    await db.setForkPool(R.fork.id, { pool: C.POOL_ADDR, initSig: result.sig, firstSlot: c.slot, firstUnix: c.unix });
    R.fork.pool = C.POOL_ADDR; R.fork.init_sig = result.sig;
    await db.insertAdminLog({ forkId: R.fork.id, wallet: row.wallet, action: 'init_pool', detail: params, txId: row.id });
    await note(row, chainUnix, 'admin', `${who} created the xSOL pool`);
    return { message: 'The xSOL pool exists.' };
  },
  async set_params({ row, params, chainUnix, who }) {
    await db.insertAdminLog({ forkId: R.fork.id, wallet: row.wallet, action: 'set_params', detail: params, txId: row.id });
    await note(row, chainUnix, 'admin', `${who} changed the leverage ladder or the route prices`);
    return { message: 'Saved on chain. Open routes are priced from the new numbers.' };
  },
  async set_controls({ row, params, chainUnix, who }) {
    await db.insertAdminLog({ forkId: R.fork.id, wallet: row.wallet, action: 'set_controls', detail: params, txId: row.id });
    await note(row, chainUnix, 'admin', `${who} changed the pool controls`);
    return { message: 'Saved on chain.' };
  },
  async set_borrow_rate({ row, params, chainUnix, who }) {
    await db.insertAdminLog({ forkId: R.fork.id, wallet: row.wallet, action: 'set_borrow_rate', detail: params, txId: row.id });
    const r = params.rate;
    await note(row, chainUnix, 'admin', `${who} set the borrow rate: ${r.base / 100}% a year, up to ${r.mult / 1e4}x when the book is short of xSOL`);
    return { message: 'Saved on chain. The book is charged at the new rate from now.' };
  },
  async propose_admin({ row, params, chainUnix, who }) {
    await db.insertAdminLog({ forkId: R.fork.id, wallet: row.wallet, action: 'propose_admin', detail: params, txId: row.id });
    await note(row, chainUnix, 'admin', params.newAdmin ? `${who} named ${label(params.newAdmin)} as the next admin` : `${who} cancelled the admin handover`);
    return { message: params.newAdmin ? 'Named. Nothing changes until that wallet accepts.' : 'The handover is cancelled.' };
  },
  async cover_loss({ row, params, chainUnix, who }) {
    await db.insertAdminLog({ forkId: R.fork.id, wallet: row.wallet, action: 'cover_loss', detail: params, txId: row.id });
    const src = { fees: "the protocol's kept fees", wallet: 'their wallet' }[params.from];
    await note(row, chainUnix, 'admin', `${who} paid ${(Number(params.amount) / 1e6).toFixed(2)} USDC to lenders from ${src}`);
    return { message: 'Paid into the lenders’ harvest. It becomes xSOL for them and vests at the end of the epoch.' };
  },
  async accept_admin({ row, params, chainUnix, who }) {
    await db.insertAdminLog({ forkId: R.fork.id, wallet: row.wallet, action: 'accept_admin', detail: params, txId: row.id });
    await note(row, chainUnix, 'admin', `${who} is now the pool admin`);
    return { message: 'This wallet is now the pool admin.' };
  },
};
