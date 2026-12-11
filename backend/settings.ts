// What the admin sets off-chain (kept in Postgres): which other tokens a deposit may start
// from and how much a Jupiter swap may cost, and what the keeper does by itself.
import * as db from './db.ts';
import { HYUSD_ADDR, XSOL_ADDR, WSOL_ADDR, UserError, parseAddress } from './chain.ts';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const DEFAULTS = {
  jupiter: {
    enabled: true,
    slippageBps: 30,      // how far under the quote a swap may land before it is undone
    maxCostBps: 200,      // a swap that costs more than this against the market is refused, unless the user accepts more
    maxImpactCeilingBps: 2000, // the most a user may accept on their own trade (research/01 §136)
    shortTokens: [{ symbol: 'USDT', mint: USDT, decimals: 6 }, { symbol: 'SOL', mint: WSOL_ADDR, decimals: 9 }, { symbol: 'hyUSD', mint: HYUSD_ADDR, decimals: 6 }],
    lendTokens: [{ symbol: 'SOL', mint: WSOL_ADDR, decimals: 9 }, { symbol: 'USDC', mint: USDC, decimals: 6 }, { symbol: 'hyUSD', mint: HYUSD_ADDR, decimals: 6 }],
  },
  // The keeper always could do these; the switches decide whether this backend's keeper does.
  keeper: { latch: true, autoNet: false, autoHylo: false },
  // The filler (filler.ts): a wallet that fills routes when it earns, like an outside market maker.
  //   arbBps   fill when the route beats the best price elsewhere (Hylo's swap or Jupiter) by this
  //   mmBps    fill from stock with no trade back when the route beats NAV by this
  //   maxUsd   the most it fills in one go
  //   takerBps fill from stock when the route beats doing the same trade elsewhere (Jupiter, or Hylo's 1% toll) by this
  filler: { on: true, arbBps: 3, mmBps: 25, takerBps: 20, maxUsd: 5000 },
};

let cached = null;
export async function getSettings() {
  if (!cached) {
    const s = await db.loadSettings();
    cached = { jupiter: { ...DEFAULTS.jupiter, ...(s.jupiter || {}) }, keeper: { ...DEFAULTS.keeper, ...(s.keeper || {}) }, filler: { ...DEFAULTS.filler, ...(s.filler || {}) } };
  }
  return cached;
}
export const forgetSettings = () => { cached = null; };

// A user's own trade settings (research/01 §136), sent with each trade and never stored here:
//   slippageBps      how far under the quote their swap may land (0.1%, 0.3%, 0.5% or their own, up to 5%)
//   acceptImpactBps  a swap's cost against the market they accepted on the ticket, past the admin's
//                    limit, up to the admin's ceiling
//   tipLamports      the priority fee, paid as a Jito tip (Low, Normal, Turbo or their own)
export const TIP_MAX_LAMPORTS = 50_000_000;   // 0.05 SOL
export const TIP_PRESETS = { low: 500_000, normal: 1_000_000, turbo: 5_000_000 };
export function prefsOf(p) {
  if (!p || typeof p !== 'object') return { slippageBps: null, acceptImpactBps: 0, tipLamports: 0 };
  return {
    slippageBps: p.slippageBps == null ? null : int(p.slippageBps, 1, 500, 'Slippage'),
    acceptImpactBps: p.acceptImpactBps == null ? 0 : int(p.acceptImpactBps, 0, 5000, 'The accepted swap cost'),
    tipLamports: p.tipLamports == null ? 0 : int(p.tipLamports, 0, TIP_MAX_LAMPORTS, 'The priority fee in lamports'),
  };
}
// The admin's settings as this one trade sees them.
export function withPrefs(settings, prefs) {
  const p = prefsOf(prefs), j = settings.jupiter, ceiling = j.maxImpactCeilingBps ?? 2000;
  return { ...settings, jupiter: { ...j, slippageBps: p.slippageBps ?? j.slippageBps, maxCostBps: Math.max(j.maxCostBps, Math.min(p.acceptImpactBps, ceiling)) } };
}

const int = (v, lo, hi, what) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new UserError(`${what} must be a whole number from ${lo} to ${hi}`); return n; };
function tokens(list, what) {
  if (!Array.isArray(list) || list.length > 12) throw new UserError(`${what}: at most 12 tokens`);
  const seen = new Set();
  return list.map(t => {
    const symbol = String(t.symbol ?? '').trim();
    if (!/^[A-Za-z0-9.$]{1,12}$/.test(symbol)) throw new UserError(`${what}: a token needs a short name (letters and digits)`);
    parseAddress(t.mint, 'token address');
    if (seen.has(t.mint)) throw new UserError(`${what}: ${symbol} is listed twice`);
    seen.add(t.mint);
    return { symbol, mint: t.mint, decimals: int(t.decimals, 0, 12, 'Decimals'), ...(t.token2022 ? { token2022: true } : {}) };
  });
}
const CLEAN = {
  jupiter: v => ({
    enabled: !!v.enabled,
    slippageBps: int(v.slippageBps, 1, 500, 'Slippage'),
    maxCostBps: int(v.maxCostBps, 0, 2000, 'The cost limit'),
    maxImpactCeilingBps: v.maxImpactCeilingBps === undefined ? 2000 : int(v.maxImpactCeilingBps, 0, 5000, 'The ceiling a user may accept'),
    shortTokens: tokens(v.shortTokens, 'Tokens for shorts').filter(t => t.mint !== USDC),  // USDC is the reserve's own stable: paid in directly (research/01 §47)
    lendTokens: tokens(v.lendTokens, 'Tokens for lenders').filter(t => t.mint !== XSOL_ADDR),
  }),
  keeper: v => ({ latch: !!v.latch, autoNet: !!v.autoNet, autoHylo: !!v.autoHylo }),
  filler: v => ({ on: !!v.on, arbBps: int(v.arbBps, 0, 200, 'The arbitrage edge'), mmBps: int(v.mmBps, 0, 500, 'The stock edge'), takerBps: v.takerBps === undefined ? 20 : int(v.takerBps, 0, 500, 'The taker edge'), maxUsd: int(v.maxUsd, 10, 1_000_000, 'The largest fill') }),
};
export async function setSetting(key, value, wallet) {
  if (!CLEAN[key] || !value || typeof value !== 'object') throw new UserError('Unknown setting');
  const clean = CLEAN[key](value);
  await db.saveSetting(key, clean, wallet);
  await db.insertAdminLog({ wallet, action: 'settings.' + key, detail: clean });
  cached = null;
  return getSettings();
}
