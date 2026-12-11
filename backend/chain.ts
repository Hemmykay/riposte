// The chain as the backend reads it: Hylo's market, the pool, every short with the program's
// own quote for it, and a wallet's balances. Also the instruction builders the prepared
// transactions are made from. Nothing in this file signs anything.
import * as L from '../demo/lib.ts';
import { HYLO_STATE, HYUSD, XSOL, SHYUSD, EARN_HYUSD_POOL, hyloIdl, readHylo, readOracle, swapAccounts, earnDepositMetas, earnWithdrawMetas } from '../demo/hylo.ts';
import { idl } from '../demo/interface.ts';
import { getMany, forgetMissing } from './solana.ts';

export class UserError extends Error {
  declare code: string | null;
  constructor(message: string, code: string | null = null) { super(message); this.code = code; }
}

export const PROGRAM = L.b58dec(idl.address);
export const PROGRAM_ADDR = idl.address;
export const HYUSD_ADDR = L.b58enc(HYUSD), XSOL_ADDR = L.b58enc(XSOL);
// The reserve's stable: USDC (research/01 §47). Shorters pay in it and are paid in it; fillers trade xSOL against it.
export const STABLE_ADDR = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', STABLE = L.b58dec(STABLE_ADDR), STABLE_SYMBOL = 'USDC';
// Pyth's USDC/USD account (the sponsored push feed, shard 0). The program values USDC with it (research/01 §53).
export const USDC_ORACLE_ADDR = 'Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX', USDC_ORACLE = L.b58dec(USDC_ORACLE_ADDR);
export const WSOL_ADDR = 'So11111111111111111111111111111111111111112';
export const TOKEN_2022 = L.b58dec('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
export const MAX_U64 = (1n << 64n) - 1n;
// The ladder and the route spreads (research/08), the same numbers demo/run.ts uses.
// 3x on SOL, Hylo's leverage at 165% / 135% / 175% / 120% collateral ratio.
export const DEFAULT_PARAMS = { target: 30_000, sellTrigger: 38_571, buyTrigger: 25_385, sellOuter: 60_000, buyOuter: 23_333, sellStart: -10, sellEnd: 110, buyStart: 10, buyEnd: -10, sellKnee: 50_000, sellKneeBps: 20 };
// The daily allowance for yxSOL leaving as xSOL, in USDC (research/01 §103): the owner's figure.
export const DEFAULT_REDEEM_CAP = 2_000_000_000_000n;
export const HYLO_MODES = ['when_better', 'owner_fast', 'hylo_first'];

export const [POOL] = L.findPda(['pool', XSOL], PROGRAM);
export const POOL_ADDR = L.b58enc(POOL);
export const [VAULT_AUTH] = L.findPda(['vault_auth', POOL], PROGRAM);
export const XASSET_VAULT = L.ata(VAULT_AUTH, XSOL), STABLE_VAULT = L.ata(VAULT_AUTH, STABLE);
export const shortAddress = (owner, id) => L.findPda(['short', POOL, L.pk(owner), L.u64le(id)], PROGRAM)[0];
export const lenderAddress = owner => L.findPda(['lender', POOL, L.pk(owner)], PROGRAM)[0];
// Shares in a short, and a holder's listing of them (instructions/shares.rs).
export const stakeAddress = (short, holder) => L.findPda(['stake', L.pk(short), L.pk(holder)], PROGRAM)[0];
export const listingAddress = (short, seller) => L.findPda(['listing', L.pk(short), L.pk(seller)], PROGRAM)[0];
export const tokenAccount = (owner, mint, token2022 = false) => (token2022 ? L.findPda([L.pk(owner), TOKEN_2022, L.pk(mint)], L.ATA_PROGRAM)[0] : L.ata(owner, mint));

// What changes while the backend runs. `oracle` is the price account Hylo reads.
export const live = { oracle: null, solStart: 0, navStart: 0 };
// Runs just before anything is simulated or sent. On a local fork it refreshes the price account.
export const hooks = { beforeSend: async () => {} };

// One chain-writing job at a time: price writes, time travel and transactions never interleave.
let tail = Promise.resolve();
export const serial = fn => { const p = tail.then(fn, fn); tail = p.catch(() => {}); return p; };

// ---------- numbers and words ----------
export const tok = atoms => Number(atoms) / 1e6;
export const n0 = v => Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 });
export const usd = v => '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const bpsStr = b => (b > 0 ? '+' : b < 0 ? '−' : '') + Math.abs(Math.round(b)) + ' bps';
export const shortAddr = a => { const s = L.addr(a); return s.slice(0, 4) + '…' + s.slice(-4); };
export function toAtoms(v, decimals = 6) {
  const s = String(v ?? '').replace(/[,$\s]/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) throw new UserError('Enter an amount');
  const [i, f = ''] = s.split('.');
  return BigInt(i) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
}
export function parseAddress(a, what = 'address') {
  try {
    if (typeof a !== 'string' || a.length < 32 || a.length > 44) throw 0;
    const b = L.b58dec(a);
    if (L.b58enc(b) !== a) throw 0;
    return b;
  } catch { throw new UserError(`That is not a valid ${what}`); }
}

// ---------- instructions ----------
export const paramsArg = p => Buffer.concat([L.u32le(p.target), L.u32le(p.sellTrigger), L.u32le(p.buyTrigger), L.u32le(p.sellOuter), L.i16le(p.sellStart), L.i16le(p.sellEnd), L.i16le(p.buyStart), L.i16le(p.buyEnd), u16le(Math.round((p.sellKnee ?? 0) / 10)), L.i16le(p.sellKneeBps ?? 0), L.u32le(p.buyOuter)]);
const u16le = v => { const b = Buffer.alloc(2); b.writeUInt16LE(Number(v)); return b; };
export const controlsArg = c => Buffer.concat([Buffer.from([c.hyloMode, c.shortsPaused ? 1 : 0, c.lendingPaused ? 1 : 0]), L.u64le(c.reserveCap)]);
// The same rule as the program's Params::is_valid, so a bad number is caught before signing.
export function paramsProblem(p) {
  const ints = ['target', 'sellTrigger', 'buyTrigger', 'sellOuter', 'buyOuter', 'sellStart', 'sellEnd', 'buyStart', 'buyEnd'];
  if (ints.some(k => !Number.isInteger(p[k]))) return 'Every number must be filled in';
  if (!(p.buyOuter > 0 && p.buyOuter < p.buyTrigger)) return 'The buy route\'s last price must be under where that route opens';
  if (!(p.buyTrigger > 0 && p.buyTrigger < p.target)) return 'The buy trigger must be under the target';
  if (!(p.target < p.sellTrigger)) return 'The sell trigger must be over the target';
  if (!(p.sellTrigger < p.sellOuter)) return 'The outer bound must be over the sell trigger';
  if (p.sellOuter > 4_000_000_000) return 'The outer bound is too large';
  if (!(p.sellStart <= p.sellEnd)) return "The sell route's bid must start at or under where it ends";
  if (!(p.buyStart >= p.buyEnd)) return "The buy route's ask must start at or over where it ends";
  if ([p.sellStart, p.sellEnd, p.buyStart, p.buyEnd].some(b => b < -2000 || b > 2000)) return 'Route prices must stay within 2,000 bps of NAV';
  // A fill aims 0.1% inside the edge it crossed; that aim has to stay inside the band.
  if (!(p.buyTrigger + Math.floor(p.buyTrigger / 1000) < p.target)) return 'The buy trigger is too close to the target';
  if (!(p.sellTrigger - Math.floor(p.sellTrigger / 1000) > p.target)) return 'The sell trigger is too close to the target';
  // The sell route's knee: 0 for none, else between the trigger and the outer bound, its bid between the two ends.
  if (!Number.isInteger(p.sellKnee) || !Number.isInteger(p.sellKneeBps)) { p.sellKnee = p.sellKnee ?? 0; p.sellKneeBps = p.sellKneeBps ?? 0; }
  if (p.sellKnee !== 0) {
    if (!(p.sellKnee > p.sellTrigger && p.sellKnee < p.sellOuter && p.sellKnee <= 655_350)) return "The sell route's knee must be between its trigger and its outer bound";
    if (!(p.sellStart <= p.sellKneeBps && p.sellKneeBps <= p.sellEnd)) return "The knee's bid must be between the sell route's first and last bid";
  }
  return null;
}
const common = () => ({ pool: POOL, vault_auth: VAULT_AUTH, xasset_mint: XSOL, stable_mint: STABLE, xasset_vault: XASSET_VAULT, stable_vault: STABLE_VAULT, hylo_state: HYLO_STATE, oracle: live.oracle, usdc_oracle: USDC_ORACLE, token_program: L.TOKEN, associated_token_program: L.ATA_PROGRAM, system_program: L.SYSTEM });
export const ix = (name, extra = {}, args = Buffer.alloc(0), remaining = []) => { const i = L.ixFromIdl(idl, PROGRAM, name, { ...common(), ...extra }, args); i.keys.push(...remaining); return i; };
// Hylo's 14 swap accounts with the pool's vault authority as the user (it signs inside the program).
export const hyloRemaining = () => {
  const acc = swapAccounts(VAULT_AUTH, live.oracle);
  return hyloIdl.instructions.find(i => i.name === 'convert_lever_to_stable_lst').accounts.map(a => ({ pubkey: acc[a.name], isSigner: false, isWritable: !!a.writable }));
};
// Hylo's Earn Pool accounts, with the vault authority as the user. A deposit creates the sHYUSD account; a withdrawal burns it.
export const SHYUSD_MINT = SHYUSD;
export const SHYUSD_VAULT = L.ata(VAULT_AUTH, SHYUSD);
export const EARN_HYUSD = EARN_HYUSD_POOL;
export const earnDepositRemaining = () => earnDepositMetas(VAULT_AUTH);
export const earnWithdrawRemaining = () => earnWithdrawMetas(VAULT_AUTH);
// Creates a wallet's token account if it isn't there yet (the associated-token program's idempotent create).
export const createTokenAccountIx = (payer, owner, mint) => ({
  programId: L.ATA_PROGRAM,
  keys: [
    { pubkey: L.pk(payer), isSigner: true, isWritable: true }, { pubkey: L.ata(owner, mint), isSigner: false, isWritable: true },
    { pubkey: L.pk(owner), isSigner: false, isWritable: false }, { pubkey: L.pk(mint), isSigner: false, isWritable: false },
    { pubkey: L.SYSTEM, isSigner: false, isWritable: false }, { pubkey: L.TOKEN, isSigner: false, isWritable: false },
  ],
  data: Buffer.from([1]),
});

// ---------- the program's log lines ----------
export const parseLogs = logs => (logs || []).filter(l => l.startsWith('Program log: XS ')).map(l => {
  const [type, ...kv] = l.slice(16).split(' ');
  return { type, ...Object.fromEntries(kv.map(s => { const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 1)]; })) };
});
// Why a transaction was refused, in the program's own words where it gave any.
export function refusalOf(r) {
  const logs = r.logs || [];
  const line = [...logs].reverse().find(x => x.includes('AnchorError'));
  const m = line && line.match(/Error Code: (\w+)\. Error Number: \d+\. Error Message: (.*?)\.?$/);
  if (m) return { code: m[1], message: m[2] };
  const hylo = [...logs].reverse().find(x => /Program HYEXCH\w+ failed/.test(x));
  if (logs.some(x => /insufficient funds/i.test(x))) return { code: 'InsufficientFunds', message: 'This wallet does not hold enough for that' };
  if (logs.some(x => /insufficient lamports/i.test(x))) return { code: 'InsufficientSol', message: 'This wallet does not hold enough SOL for that' };
  // Jupiter's program says 0x1771 (6001) when the swap comes out under its minimum. It quotes at
  // mainnet prices, so on a fork whose SOL price was moved a swap routed through Hylo trips this.
  const slip = logs.find(x => /SlippageToleranceExceeded|Slippage tolerance exceeded|Program JUP\w+ failed: custom program error: 0x1771/i.test(x));
  if (slip) return { code: 'Slippage', message: 'The swap would come out under its minimum, so nothing was done. Jupiter quotes at mainnet prices: after SOL has been moved on this fork, a swap that goes through Hylo comes out lower than quoted.' };
  const jup = [...logs].reverse().find(x => /^Program JUP\w+ failed: /.test(x));
  if (jup) return { code: 'SwapFailed', message: `Jupiter's swap failed (${jup.replace(/^Program \w+ failed: /, '')}), so nothing was done` };
  if (hylo) return { code: 'HyloFailed', message: "Hylo's program refused the trade" };
  const failed = [...logs].reverse().find(x => /^Program \w+ failed: /.test(x));
  if (failed) return { code: 'ProgramFailed', message: failed.replace(/^Program (\w{4})\w+ failed: /, 'Program $1… failed: ') };
  return { code: 'Error', message: L.errorName(idl, r.err) };
}

// ---------- reading ----------
// Hylo as the pages show it. The same formulas as the program's hylo.rs, in plain numbers.
export async function readMarket(clock) {
  const h = await readHylo();
  const o = await readOracle(h.oracle);
  // USDC/USD from Pyth, as the program reads it. null if the account can't be read.
  const u = await readOracle(USDC_ORACLE).catch(() => null);
  const lower = o.price - o.conf, upper = o.price + o.conf;
  const tvl = h.totalSol * o.price, tvlLo = h.totalSol * lower, tvlHi = h.totalSol * upper;
  const cr = tvlLo / h.vusd;
  const nav = (tvl - h.vusd) / h.xsolSupply, navLo = (tvlLo - h.vusd) / h.xsolSupply, navHi = (tvlHi - h.vusd) / h.xsolSupply;
  const zone = cr < 1 ? 'Depeg' : cr < 1.2 ? 'SellZone2' : cr < 1.35 ? 'SellZone1' : cr < 1.65 ? 'Neutral' : cr < 1.75 ? 'BuyZone1' : 'BuyZone2';
  const canSell = cr >= h.threshold, canBuy = !canSell && cr >= 1;
  const buyFee = zone === 'SellZone1' ? h.fees.sz1[0] : zone === 'SellZone2' ? h.fees.sz2[0] : h.fees.normal[0];
  const hyloBuy = navHi / (1 - buyFee), hyloSell = navLo * (1 - h.fees.normal[1]);
  const epochOk = !clock || h.solEpoch === clock.epoch;
  // A USDC pool counts xSOL in USDC: each NAV over USDC/USD, the band widened as hylo.rs widens it.
  const usdc = u && u.price > 0 ? { price: u.price, conf: u.conf, publishTime: Number(u.publishTime) } : null;
  const inStable = STABLE_ADDR !== HYUSD_ADDR && usdc;
  const navUsd = nav;
  return {
    usdc, navUsd, sol: o.price, solStart: live.solStart, nav: inStable ? nav / usdc.price : nav, navStart: live.navStart, cr, zone, lev: tvl / (tvl - h.vusd), canSell, canBuy,
    hyloBuyBps: (hyloBuy / nav - 1) * 1e4, hyloSellBps: (hyloSell / nav - 1) * 1e4, buyFee, sellFee: h.fees.normal[1],
    supply: h.xsolSupply, threshold: h.threshold, totalSol: h.totalSol, vusd: h.vusd,
    navLo: inStable ? navLo / (usdc.price + usdc.conf) : navLo, navHi: inStable ? navHi / (usdc.price - usdc.conf) : navHi,
    // The epoch of Hylo's last harvest_yield. Lenders' doors wait for this pool's own harvest after it.
    hyloHarvestEpoch: Number(h.harvestEpoch),
    ready: !h.paused && epochOk, notReady: h.paused ? 'Hylo is paused' : epochOk ? null : 'Hylo has not valued its collateral for this Solana epoch yet',
  };
}

const NO_KEY = L.b58enc(new Uint8Array(32));
// The protocol's fees, a copy of programs/xasset-shorts/src/fees.rs (research/01 §38). In bps.
// rxSOL's fees follow the book's leverage after the trade, in three zones (research/01 §103): up to the
// sell trigger, from there to the outer bound, over it. A selling fee is all the protocol's (§131).
export const FEES = { open: 50, close: 50, openZones: [50, 25, 0], closeZones: [50, 400, 800], trade: 10, deposit: 0, withdraw: 10 };
export const feeZone = (levE4, p) => (levE4 > p.sellOuter ? 2 : levE4 > p.sellTrigger ? 1 : 0);
// A route's price against NAV in bps with the book at leverage levE4: a copy of math.rs `curve_bps`.
export function curveBps(side, levE4, p) {
  const line = (x, x0, y0, x1, y1) => Math.trunc(y0 + (y1 - y0) * (x - x0) / Math.max(1, x1 - x0));
  if (side === 2) {
    if (levE4 <= p.sellTrigger) return p.sellStart;
    if (levE4 >= p.sellOuter) return p.sellEnd;
    const k = Math.round((p.sellKnee ?? 0) / 10) * 10;
    if (k > p.sellTrigger && k < p.sellOuter) return levE4 <= k ? line(levE4, p.sellTrigger, p.sellStart, k, p.sellKneeBps) : line(levE4, k, p.sellKneeBps, p.sellOuter, p.sellEnd);
    return line(levE4, p.sellTrigger, p.sellStart, p.sellOuter, p.sellEnd);
  }
  if (levE4 >= p.buyTrigger) return p.buyStart;
  if (levE4 <= p.buyOuter) return p.buyEnd;
  return line(p.buyTrigger - levE4, 0, p.buyStart, p.buyTrigger - p.buyOuter, p.buyEnd);
}
// yxSOL's USDC doors take Hylo's own fee curves (programs/.../fees.rs, research/01 §92), keyed on the
// book's leverage turned into Hylo's ratio, CR = L / (L - 1). Fees in 1e-5, as Hylo's N5.
const MINT_FEE = [[150_000, 800], [151_000, 780], [152_000, 750], [153_000, 740], [154_000, 720], [155_000, 710], [156_000, 700], [157_000, 690], [158_000, 680], [159_000, 670], [160_000, 660], [161_000, 650], [162_000, 650], [163_000, 640], [164_000, 630], [165_000, 630], [166_000, 620], [167_000, 610], [168_000, 610], [169_000, 605], [170_000, 605]];
const REDEEM_FEE = [[130_000, 0], [132_000, 45], [134_000, 77], [135_000, 91], [137_000, 113], [138_000, 123], [140_000, 140], [141_000, 148], [143_000, 162], [145_000, 174], [150_000, 200]];
const interp = (pts, x) => {
  if (x <= pts[0][0]) return pts[0][1];
  if (x >= pts.at(-1)[0]) return pts.at(-1)[1];
  for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return Math.trunc(y0 + (y1 - y0) * (x - x0) / (x1 - x0)); }
  return pts.at(-1)[1];
};
const crE5 = levE4 => (levE4 <= 10_000 ? Infinity : Math.floor(levE4 * 100_000 / (levE4 - 10_000)));
// Fee to lend USDC (Hylo's mint curve), null at or over the buy trigger: a lender's USDC never moves the
// book inside the neutral range (research/01 §173; fees.rs `usdc_lend_fee`). Fee to take yxSOL out as
// USDC (the Earn Pool's 0.1% plus Hylo's redeem curve), null at or under the target. Both in 1e-5.
export const usdcLendFee = (levE4, params = DEFAULT_PARAMS) => (levE4 == null || levE4 >= (params?.buyTrigger ?? DEFAULT_PARAMS.buyTrigger) ? null : interp(MINT_FEE, crE5(levE4)));
export const usdcExitFee = levE4 => (levE4 == null ? null : crE5(levE4) >= 150_000 ? null : 100 + interp(REDEEM_FEE, crE5(levE4)));
const feeOf = (atoms, bps) => (atoms * BigInt(bps) + 9_999n) / 10_000n;
// The opening fee on USDC put into the book, by the leverage that leaves it at (0 for a new book).
// Kept as a pair, [to the protocol, to lenders]: nothing goes to lenders since research/01 §103.
export const openFees = (pool, atoms, levAfterE4 = 0) => { const bps = FEES.openZones[feeZone(levAfterE4, pool?.params ?? DEFAULT_PARAMS)]; return [bps ? feeOf(atoms, bps) : 0n, 0n]; };
// The selling fee on USDC leaving the book, by the leverage that leaves it at: [to the protocol, staying in the book].
export const closeFees = (pool, atoms, levAfterE4 = 0) => { const z = feeZone(levAfterE4, pool?.params ?? DEFAULT_PARAMS), f = feeOf(atoms, FEES.closeZones[z]), book = 0n; return [f - book, book]; };
export const tradeFee = atoms => feeOf(atoms, FEES.trade);
// The daily allowance for yxSOL leaving as xSOL, as pool.rs `draw_allowance` applies it (research/01 §103):
// the cap and today's use in USDC, and `left`, the USDC value of xSOL that may still leave now: the idle xSOL
// over the buy route's hold, or what is left of the cap, whichever is more. `left` is null with no cap.
export function redeemView(pool, nav, now) {
  const t = a => Number(a) / 1e6, cap = t(pool.redeem.cap), used = pool.redeem.day === Math.floor(now / 86_400) ? t(pool.redeem.used) : 0, p = pool.params;
  const hold = t(pool.debt) * (p.buyTrigger - p.buyOuter) / Math.max(1, p.buyOuter), free = Math.max(0, t(pool.idle) - hold) * nav;
  return { cap, used, left: cap > 0 ? Math.max(free, cap - used) : null };
}
// The price a fill of `take` xSOL atoms gets on a book's open route (math.rs `route_quote`): one price for
// the whole fill, read off the curve at the leverage the fill leaves the book at, projected at NAV. A
// closing or trimming book pays its last price whatever the size. `s` is a short from the snapshot.
export function routePriceFor(s, take, market, params) {
  if (s.closing || s.trim || !s.banded) return { bps: s.bps, price: Number(s.price) / 1e9 };
  const nav = market.nav, dv = Number(s.debt) / 1e6 * nav, equity = Number(s.reserve) / 1e6 - dv;
  const moved = Math.max(0, dv + (s.side === 2 ? -1 : 1) * Number(take) / 1e6 * nav);
  const bps = curveBps(s.side, equity > 0 ? Math.round(market.lev * moved / equity * 1e4) : 4_000_000_000, params);
  return { bps, price: (s.side === 2 ? market.navLo ?? nav : market.navHi ?? nav) * (1 + bps / 1e4) };
}
export function decodePool(d) {
  if (d.length < 549) throw new UserError('This fork still has the previous pool. Reset the fork so the new program can create it.');
  const key = o => L.b58enc(d.subarray(o, o + 32));
  return {
    address: POOL_ADDR, admin: key(8),
    lent: d.readBigUInt64LE(232), idle: d.readBigUInt64LE(240), debt: d.readBigUInt64LE(248), reserve: d.readBigUInt64LE(256),
    params: { target: d.readUInt32LE(264), sellTrigger: d.readUInt32LE(268), buyTrigger: d.readUInt32LE(272), sellOuter: d.readUInt32LE(276), sellStart: d.readInt16LE(280), sellEnd: d.readInt16LE(282), buyStart: d.readInt16LE(284), buyEnd: d.readInt16LE(286), sellKnee: d.readUInt16LE(288) * 10, sellKneeBps: d.readInt16LE(290), buyOuter: d.readUInt32LE(292) },
    controls: { hyloMode: d[298], shortsPaused: d[299] !== 0, lendingPaused: d[300] !== 0, reserveCap: d.readBigUInt64LE(301) },
    pendingAdmin: key(309) !== NO_KEY ? key(309) : null,
    feeXasset: d.readBigUInt64LE(341),
    earnPrincipal: d.readBigUInt64LE(349),
    badDebt: d.readBigUInt64LE(357),
    // Harvest: the Earn Pool's price at the last harvest (hyUSD per sHYUSD, 12 decimals) and its epoch,
    // lenders' hyUSD not yet turned into xSOL, the protocol's cut, and xSOL added to lenders so far.
    earnNav: Number(d.readBigUInt64LE(365)) / 1e12, earnEpoch: Number(d.readBigUInt64LE(373)),
    harvestHyusd: d.readBigUInt64LE(381), feeHyusd: d.readBigUInt64LE(389), harvestedXasset: d.readBigUInt64LE(397),
    // The protocol's fees (programs/.../fees.rs, research/01 §38, §82): a backstop only an older
    // build fills (it joins the kept fees), what the admin has chosen to pay lenders for losses,
    // all the protocol's income, and opening fees paid to lenders while xSOL was scarce.
    backstop: d.readBigUInt64LE(405), covered: d.readBigUInt64LE(413), protocolIncome: d.readBigUInt64LE(421), lenderFees: d.readBigUInt64LE(429),
    // One pooled rxSOL (research/01 §45): the live book every deposit goes into, null when there is
    // none (before the first deposit, or after a wiped book is written off), and books opened so far.
    book: key(437) !== NO_KEY ? key(437) : null, bookCount: Number(d.readBigUInt64LE(469)),
    // The borrow rate (program: interest.rs, research/01 §47): yearly bps on the debt's value, when the
    // book was last charged, and all the interest charged so far.
    stableMint: key(72), accruedAt: Number(d.readBigInt64LE(481)), interestPaid: d.readBigUInt64LE(489),
    // This pool's base borrow rate, bps a year, and the multiplier's ceiling, bps of 1x (research/01 §52).
    rate: { base: d.readUInt32LE(477), mult: d.readUInt32LE(497) },
    // Epoch settlement (research/01 §74): the epoch the lenders' yield last vested in, and the xSOL a
    // claim pays out as fixed then (12 decimals).
    vestEpoch: Number(d.readBigUInt64LE(509)), vestedE12: d.readBigUInt64LE(517),
    // The daily allowance for yxSOL leaving as xSOL (research/01 §103): the cap in USDC (0 = none), the day
    // it counts for (unix time / 86,400) and the USDC value taken out that day, less what was lent in.
    redeem: { cap: d.readBigUInt64LE(525), day: Number(d.readBigInt64LE(533)), used: d.readBigUInt64LE(541) },
  };
}
// The borrow rate now, as interest.rs computes it: the pool's base rate times Hylo's multiplier, keyed on the
// book's leverage on SOL instead of Hylo's CR. No charge over the sell trigger, 1x down to the buy trigger,
// a straight line to the ceiling at the buy route's outer edge. Lenders get rate × share borrowed × 95%.
export const utilisationBps = pool => (pool.lent > 0n ? Math.min(10_000, Number(pool.debt * 10_000n / pool.lent)) : 0);
export function multiplierBps(pool, levE4) {
  const p = pool.params, top = Math.max(10_000, pool.rate.mult);
  if (levE4 === null || levE4 === undefined) return 10_000;
  if (levE4 > p.sellTrigger) return 0;
  if (levE4 >= p.buyTrigger) return 10_000;
  if (levE4 > p.buyOuter) return 10_000 + (top - 10_000) * (p.buyTrigger - levE4) / Math.max(1, p.buyTrigger - p.buyOuter);
  return top;
}
export const rateBps = (pool, levE4) => pool.rate.base * multiplierBps(pool, levE4) / 10_000;
// The book's leverage on SOL, in bps of 1x, as the program's quote gives it; null with no book or no debt.
export function bookLevE4(snap) {
  const s = snap?.pool && snap.shorts.find(x => x.address === snap.pool.book);
  if (!s || !(s.debt > 0n)) return null;
  if (s.levE4 !== null) return Math.min(s.levE4, 1e9);
  const debtValue = Number(s.debt) / 1e6 * snap.market.nav, equity = Number(s.reserve) / 1e6 - debtValue;
  return equity > 0 ? Math.round(snap.market.lev * debtValue / equity * 1e4) : 1e9;
}
export const HARVEST_FEE_BPS = 500;
// The lenders' part of the book's interest since it was last charged (interest.rs `accrue`), in USDC
// atoms. Every lender door charges it first (research/01 §102), so a claim is priced with it.
export function pendingInterest(snap) {
  const pool = snap?.pool, s = pool && snap.shorts.find(x => x.address === pool.book);
  if (!s || s.closing || !(s.debt > 0n) || !pool.accruedAt || snap.now <= pool.accruedAt) return 0n;
  const debtValue = Number(s.debt) * snap.market.nav, equity = Number(s.reserve) - debtValue;
  const lev = bookLevE4(snap), rate = lev === null ? 0 : rateBps(pool, lev);
  if (equity <= 0 || rate === 0) return 0n;
  const due = Math.min(debtValue * rate * (snap.now - pool.accruedAt) / (10_000 * 31_536_000), equity);
  return BigInt(Math.floor(due * (1 - HARVEST_FEE_BPS / 10_000)));
}
export async function readPool() {
  const a = await L.getAccount(POOL);
  return a ? decodePool(a.data) : null;
}

// Shorts the backend knows about on this fork (from Postgres at start, then as they open).
const tracked = new Set();
export const trackShort = address => tracked.add(L.addr(address));
export const untrackShort = address => tracked.delete(L.addr(address));
export const clearShorts = () => tracked.clear();
// Shorts already on the chain that the database has no record of (a fork started by something else).
export async function findShortsOnChain() {
  try {
    const r = await L.rpc('getProgramAccounts', [PROGRAM_ADDR, { encoding: 'base64', commitment: 'processed', filters: [{ dataSize: SHORT_SIZE }, { memcmp: { offset: 8, bytes: POOL_ADDR } }] }]);
    return (r.value ?? r).map(x => ({ address: x.pubkey, data: Buffer.from(x.account.data[0], 'base64') }));
  } catch { return []; }
}
const SHORT_SIZE = 125, STAKE_SIZE = 89, LISTING_SIZE = 105;
export const decodeShort = d => ({
  owner: L.b58enc(d.subarray(40, 72)), id: Number(d.readBigUInt64LE(72)), reserve: d.readBigUInt64LE(80), debt: d.readBigUInt64LE(88),
  deposited: d.readBigUInt64LE(96), closing: d[104] !== 0, storedSide: d[105], since: Number(d.readBigInt64LE(106)),
  banded: d[115] !== 0, shares: d.length >= SHORT_SIZE ? d.readBigUInt64LE(116) : 0n, trim: d.length >= SHORT_SIZE ? d[124] !== 0 : false,
});
const decodeStake = (address, d) => ({ address, short: L.b58enc(d.subarray(8, 40)), holder: L.b58enc(d.subarray(40, 72)), shares: d.readBigUInt64LE(72), paid: d.readBigUInt64LE(80) });
const decodeListing = (address, d) => ({
  address, short: L.b58enc(d.subarray(8, 40)), seller: L.b58enc(d.subarray(40, 72)), shares: d.readBigUInt64LE(72),
  priceE9: d.readBigUInt64LE(80), paid: d.readBigUInt64LE(88), listedAt: Number(d.readBigInt64LE(96)),
});
// Every stake and listing of this program, by account size. Empty stakes are left out.
async function readShares() {
  const all = async (size, decode) => {
    try {
      const r = await L.rpc('getProgramAccounts', [PROGRAM_ADDR, { encoding: 'base64', commitment: 'processed', filters: [{ dataSize: size }] }]);
      return (r.value ?? r).map(x => decode(x.pubkey, Buffer.from(x.account.data[0], 'base64')));
    } catch { return []; }
  };
  const [stakes, listings] = await Promise.all([all(STAKE_SIZE, decodeStake), all(LISTING_SIZE, decodeListing)]);
  return { stakes: stakes.filter(x => x.shares > 0n), listings: listings.filter(x => x.shares > 0n) };
}

// The program's own numbers for each short (leverage, route side, price, what is left to fill),
// read by simulating `poke`. Nothing is written.
async function quotes(list, simPayer) {
  const out = [];
  let hylo = null;
  for (let i = 0; i < list.length; i += 8) {
    const chunk = list.slice(i, i + 8);
    const ixs = chunk.map(s => ix('poke', { short: L.pk(s.address) }));
    let r = await L.simulateIxs(simPayer, ixs, { units: 1_400_000 });
    if (!r.ok) { await serial(() => hooks.beforeSend()); r = await L.simulateIxs(simPayer, ixs, { units: 1_400_000 }); }
    const ev = parseLogs(r.logs);
    hylo ??= ev.find(e => e.type === 'hylo') ?? null;
    const lines = ev.filter(e => e.type === 'short');
    for (let j = 0; j < chunk.length; j++) out.push(r.ok ? lines[j] ?? null : null);
  }
  return { out, hylo };
}

let simPayer = null;
export const setSimPayer = kp => { simPayer = kp; };
let cache = null, cacheAt = 0, inflight = null;
export const invalidate = () => { cache = null; forgetMissing(); };
export function snapshot({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cacheAt < 700) return Promise.resolve(cache);
  if (inflight) return inflight;
  inflight = build().then(s => { cache = s; cacheAt = Date.now(); return s; }).finally(() => { inflight = null; });
  return inflight;
}
async function build() {
  const clock = await L.clock();
  const [market, poolAcc, earn] = await Promise.all([readMarket(clock), L.getAccount(POOL), readEarn()]);
  const pool = poolAcc ? decodePool(poolAcc.data) : null;
  const addresses = [...tracked];
  const accs = pool ? await getMany(addresses) : [];
  const liveShorts = [];
  addresses.forEach((address, i) => { if (accs[i]) liveShorts.push({ address, ...decodeShort(accs[i].data) }); else tracked.delete(address); });
  const [q, held] = await Promise.all([
    pool && market.ready && liveShorts.length ? quotes(liveShorts, simPayer) : { out: [], hylo: null },
    pool && liveShorts.length ? readShares() : { stakes: [], listings: [] },
  ]);
  const shorts = liveShorts.map((s, i) => {
    const e = q.out[i];
    return {
      ...s, quoted: !!e,
      side: e ? Number(e.side) : s.storedSide, levE4: e ? Number(e.lev_e4) : null, bps: e ? Number(e.bps) : 0, firstBps: e?.first_bps !== undefined ? Number(e.first_bps) : e ? Number(e.bps) : 0,
      own: e ? BigInt(e.own_e9) : 0n, price: e ? BigInt(e.price_e9) : 0n, fill: e ? BigInt(e.fill) : 0n, door: e?.door ? BigInt(e.door) : 0n, exit: e?.exit ? BigInt(e.exit) : 0n, exitLast: e?.exit_last ? BigInt(e.exit_last) : 0n, hyloBetter: e ? e.hylo_better === '1' : false,
    };
  });
  const snap = { now: Number(clock.unix), slot: Number(clock.slot), epoch: Number(clock.epoch), market, pool, earn, shorts, stakes: held.stakes, listings: held.listings };
  if (pool) (pool as any).pendingHyusd = pendingInterest(snap);
  return snap;
}

// hyUSD in the vault, and what the sHYUSD is worth at the Earn Pool's current exchange.
// A USDC pool keeps everything in its own vault (research/01 §47), so only the vault is read: its
// sHYUSD account never exists, and asking for it sent the fork to mainnet on every snapshot (09 §51).
async function readEarn() {
  const usdcPool = STABLE_ADDR !== HYUSD_ADDR;
  const [cashAcc, lpAcc, poolAcc, mintAcc] = usdcPool
    ? [...(await getMany([STABLE_VAULT], { fresh: true })), null, null, null]
    : await getMany([STABLE_VAULT, SHYUSD_VAULT, EARN_HYUSD_POOL, SHYUSD], { fresh: true });
  const amt = a => (a && a.data.length >= 72 ? a.data.readBigUInt64LE(64) : 0n);
  const supply = mintAcc && mintAcc.data.length >= 44 ? mintAcc.data.readBigUInt64LE(36) : 0n;
  const lpAtoms = amt(lpAcc);
  const poolAtoms = amt(poolAcc);
  return {
    cashAtoms: amt(cashAcc), lpAtoms, supply, poolAtoms,
    earningAtoms: supply > 0n ? lpAtoms * poolAtoms / supply : 0n,
  };
}

// A wallet's balances. `tokens` are the extra deposit tokens to look up: [{ mint, token2022 }].
export async function walletView(address, tokens = [], { fresh = false } = {}) {
  const owner = L.pk(address);
  const extra = tokens.filter(t => t.mint !== WSOL_ADDR && t.mint !== HYUSD_ADDR && t.mint !== XSOL_ADDR && t.mint !== STABLE_ADDR);
  const a = await getMany([owner, L.ata(owner, HYUSD), L.ata(owner, XSOL), lenderAddress(owner), L.ata(owner, STABLE), ...extra.map(t => tokenAccount(owner, t.mint, t.token2022))], { fresh });
  const bal = x => (x && x.data.length >= 72 ? x.data.readBigUInt64LE(64) : 0n);
  const lamports = BigInt(a[0]?.lamports ?? 0);
  const out: any = { address: L.addr(address), lamports, hyusd: bal(a[1]), xsol: bal(a[2]), hasHyusd: !!a[1], hasXsol: !!a[2], lent: a[3] ? a[3].data.readBigUInt64LE(72) : 0n, tokens: {} };
  out.stable = bal(a[4]); out.hasStable = !!a[4];
  out.tokens[HYUSD_ADDR] = out.hyusd; out.tokens[XSOL_ADDR] = out.xsol; out.tokens[WSOL_ADDR] = lamports; out.tokens[STABLE_ADDR] = out.stable;
  extra.forEach((t, i) => { out.tokens[t.mint] = bal(a[5 + i]); });
  return out;
}

// A lender claim's full value in xSOL: (idle + debt + the lenders' unconverted pot at `nav`) / lent
// (program: pool.rs `full_e12`). A new claim is priced at it, with the pot at the lower NAV.
export const fullClaimValue = (pool, market, nav = market?.navHi) => {
  if (!pool || pool.lent === 0n) return 1;
  const potAtoms = pool.harvestHyusd + (pool.pendingHyusd ?? 0n);
  const pot = potAtoms > 0n && nav > 0 ? Number(potAtoms) / nav : 0;
  return (Number(pool.idle + pool.debt) + pot) / Number(pool.lent);
};
// xSOL one claim returns, as withdraw_lend pays it (pool.rs `exit_e12`, research/01 §74): the full
// value, but no more than the value fixed when the yield last vested, once a Solana epoch. This is
// yxSOL's price: it steps up once an epoch, as eHYUSD's does, and a loss lowers it at once. A new
// epoch's first vest is shown as already done, since any lend, withdrawal or the keeper makes it.
export const claimValue = (pool, market, epoch = null) => {
  const full = fullClaimValue(pool, market);
  if (!pool || pool.lent === 0n || pool.vestedE12 === 0n || (epoch != null && epoch > pool.vestEpoch)) return full;
  return Math.min(full, Number(pool.vestedE12) / 1e12);
};
