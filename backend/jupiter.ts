// Jupiter, used for two things: the user's own swap in front of a deposit, when they hold a
// token other than the one the pool takes (hyUSD for a short, xSOL for lending), and the
// filler's prices and trades back (filler.ts), like any outside filler would use it.
// The pool itself never trades here: it only ever uses its routes, netting and Hylo's swap.
// Quotes come from Jupiter's public API and are priced on mainnet.
import * as L from '../demo/lib.ts';
import { JUPITER_API, JUPITER_API_KEY } from './config.ts';
import * as C from './chain.ts';
import { readLookupTable } from './solana.ts';
import { heliusRpc } from '../demo/helius.ts';

async function call(path, init = {}) {
  const headers = { accept: 'application/json', ...((init as any).body ? { 'content-type': 'application/json' } : {}), ...(JUPITER_API_KEY ? { 'x-api-key': JUPITER_API_KEY } : {}) };
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(JUPITER_API + path, { ...init, headers, signal: AbortSignal.timeout(10_000) });
      const body = await r.json().catch(() => null);
      if (r.ok && body && !body.error) return body;
      last = body?.error || body?.message || `status ${r.status}`;
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { last = e.name === 'TimeoutError' ? 'no answer in 10 seconds' : e.message; }
  }
  throw new C.UserError(`Jupiter could not quote this swap (${String(last).slice(0, 120)})`);
}

function tokenFor(purpose, mint, settings) {
  const j = settings.jupiter;
  if (!j.enabled) throw new C.UserError('Deposits in other tokens are switched off by the admin');
  const t = (purpose === 'short' ? j.shortTokens : j.lendTokens).find(x => x.mint === mint);
  if (!t) throw new C.UserError('That token is not on the list the admin accepts');
  return t;
}
const ui = (atoms, decimals) => Number(atoms) / 10 ** decimals;
const trim = (v, max = 6) => Number(v).toLocaleString('en-US', { maximumFractionDigits: max });

// Jupiter's venue name for a program id, so a fork that cannot run one program leaves out only
// that venue (research/09 §65). Read once a day.
let labels = null, labelsAt = 0;
export async function venueOfProgram(programId) {
  if (!labels || Date.now() - labelsAt > 86_400_000) { try { labels = await call('/program-id-to-label'); labelsAt = Date.now(); } catch { labels = labels ?? {}; } }
  return labels?.[programId] ?? null;
}
export async function programsOfVenue(label) {
  await venueOfProgram('');
  return Object.entries(labels ?? {}).filter(([, v]) => v === label).map(([k]) => k);
}

// The quote, read into the numbers the app shows. `amount` is what the user typed, in the input token.
export async function quote({ purpose, inputMint, amount, settings, maxAccounts = 40, exclude = [] }) {
  const token = tokenFor(purpose, inputMint, settings);
  const outputMint = purpose === 'short' ? C.STABLE_ADDR : C.XSOL_ADDR;
  if (inputMint === outputMint) throw new C.UserError('That is already the token the pool takes');
  const inAtoms = C.toAtoms(amount, token.decimals);
  if (inAtoms <= 0n) throw new C.UserError('Enter an amount');
  const q = await call(`/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${inAtoms}&slippageBps=${settings.jupiter.slippageBps}&maxAccounts=${maxAccounts}${exclude.length ? `&excludeDexes=${encodeURIComponent(exclude.join(','))}` : ''}`);
  if (!q.outAmount || !q.routePlan?.length) throw new C.UserError('Jupiter found no route for this swap');
  const impactBps = Math.round(Math.abs(Number(q.priceImpactPct || 0)) * 1e4);
  return {
    raw: q, token, inputMint, outputMint, inAtoms, outAtoms: BigInt(q.outAmount), minOut: BigInt(q.otherAmountThreshold),
    impactBps, usdValue: Number(q.swapUsdValue || 0) || null,
    labels: q.routePlan.map(r => r.swapInfo?.label).filter(Boolean),
    wanted: purpose === 'short' ? 'USDC' : 'xSOL',
    tooCostly: impactBps > settings.jupiter.maxCostBps,
  };
}
// xSOL a lender takes out, swapped to USDC on Jupiter where rxSOL's USDC exit can't pay it (owner,
// research/01 §175). The lender bears the swap's cost, checked against the same limit as any swap.
export async function quoteXsolOut({ xsolAtoms, settings, maxAccounts = 40, exclude = [] }) {
  if (xsolAtoms <= 0n) throw new C.UserError('Enter an amount');
  const q = await call(`/quote?inputMint=${C.XSOL_ADDR}&outputMint=${C.STABLE_ADDR}&amount=${xsolAtoms}&slippageBps=${settings.jupiter.slippageBps}&maxAccounts=${maxAccounts}${exclude.length ? `&excludeDexes=${encodeURIComponent(exclude.join(','))}` : ''}`);
  if (!q.outAmount || !q.routePlan?.length) throw new C.UserError('Jupiter found no route for this swap');
  const impactBps = Math.round(Math.abs(Number(q.priceImpactPct || 0)) * 1e4);
  return {
    raw: q, token: { symbol: 'xSOL', decimals: 6 }, inputMint: C.XSOL_ADDR, outputMint: C.STABLE_ADDR, inAtoms: xsolAtoms,
    outAtoms: BigInt(q.outAmount), minOut: BigInt(q.otherAmountThreshold), impactBps, usdValue: Number(q.swapUsdValue || 0) || null,
    labels: q.routePlan.map(r => r.swapInfo?.label).filter(Boolean), wanted: 'USDC', tooCostly: impactBps > settings.jupiter.maxCostBps,
  };
}
export async function planXsolOut({ wallet, xsolAtoms, settings, maxAccounts = 40, exclude = [] }) {
  const q = await quoteXsolOut({ xsolAtoms, settings, maxAccounts, exclude });
  if (q.tooCostly) throw new C.UserError(`This swap costs ${(q.impactBps / 100).toFixed(2)}% against the market, over the ${limitText(settings, q.impactBps)}. Withdraw xSOL instead.`);
  const { instructions, tables } = await swapInstructions(q.raw, wallet);
  return {
    instructions, tables, outAtoms: q.outAtoms, minOut: q.minOut, impactBps: q.impactBps,
    store: { inputMint: C.XSOL_ADDR, symbol: 'xSOL', inAtoms: String(xsolAtoms), quoted: String(q.outAtoms), minOut: String(q.minOut), impactBps: q.impactBps, route: q.labels },
  };
}

// What the pages show before the user commits.
export function describe(q, settings) {
  return {
    token: q.token.symbol, tokenIn: trim(ui(q.inAtoms, q.token.decimals)), wanted: q.wanted,
    out: C.tok(q.outAtoms), minOut: C.tok(q.minOut), impactBps: q.impactBps, usdValue: q.usdValue, route: q.labels,
    slippageBps: settings.jupiter.slippageBps, maxCostBps: settings.jupiter.maxCostBps, ceilingBps: settings.jupiter.maxImpactCeilingBps ?? 2000, tooCostly: q.tooCostly,
  };
}

// A quote's swap as instructions (and the lookup tables they need) for one wallet.
async function swapInstructions(raw, wallet) {
  const s = await call('/swap-instructions', { method: 'POST', body: JSON.stringify({ quoteResponse: raw, userPublicKey: wallet, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: false }) });
  if (!s.swapInstruction) throw new C.UserError('Jupiter did not return a swap for this route');
  const instructions = [...(s.setupInstructions || []), s.swapInstruction, ...(s.cleanupInstruction ? [s.cleanupInstruction] : [])].map(conv);
  let tables = [];
  if (s.addressesByLookupTableAddress && Object.keys(s.addressesByLookupTableAddress).length) {
    tables = Object.entries(s.addressesByLookupTableAddress).map(([key, addresses]) => ({ key: L.b58dec(key), addresses }));
  } else {
    for (const a of s.addressLookupTableAddresses || []) { const t = await readLookupTable(a); if (t) tables.push(t); }
  }
  await freshTables(tables);
  return { instructions, tables };
}

// Jupiter's lookup tables as mainnet has them now. The fork keeps the copy it first loaded, and a
// table that has grown since makes the fork refuse the swap ("Address lookup ... contains an invalid
// index", the owner's $8,000 USDC lend of 11 Dec). A table shorter on the fork than Jupiter's list is
// copied again from mainnet (one getMultipleAccounts for all of them), with its last-extended slot
// cleared so every entry is usable at once on the fork's own slot.
export async function freshTables(tables) {
  const stale = [], slot = BigInt(await L.rpc('getSlot', []));
  for (const t of tables) {
    const key = L.b58enc(t.key), have = await readLookupTable(key).catch(() => null);
    if (!have || have.addresses.length < t.addresses.length) { stale.push(key); continue; }
    // Extended on mainnet at a slot the fork has not reached (the fork runs behind mainnet's slots):
    // those entries are unusable on the fork until then. Cleared in place, no mainnet read.
    const a = await L.getAccount(key), d = Buffer.from(a.data);
    if (d.length >= 56 && d.readBigUInt64LE(12) >= slot) {
      d.writeBigUInt64LE(0n, 12); d[20] = 0;
      await L.setAccountData(key, d);
      console.log(`[venues] lookup table ${key} was extended at a slot the fork has not reached; cleared`);
    }
  }
  if (!stale.length) return 0;
  const res = await heliusRpc('getMultipleAccounts', [stale, { encoding: 'base64' }], 'fresh-tables');
  let n = 0;
  for (let i = 0; i < stale.length; i++) {
    const a = res?.value?.[i];
    if (!a) continue;
    const d = Buffer.from(a.data[0], 'base64');
    if (d.length >= 56) { d.writeBigUInt64LE(0n, 12); d[20] = 0; }
    await L.rpc('surfnet_setAccount', [stale[i], { lamports: a.lamports, owner: a.owner, data: d.toString('hex') }]);
    n++;
  }
  if (n) console.log(`[venues] ${n} lookup table${n > 1 ? 's' : ''} copied fresh from mainnet: ${stale.join(', ')}`);
  return n;
}

// The open market between two tokens, at a size: what a filler checks a route against, and
// how it trades back afterwards. Priced on mainnet.
export async function marketQuote(inputMint, outputMint, atoms, { slippageBps = 30, maxAccounts = 40 } = {}) {
  const q = await call(`/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${atoms}&slippageBps=${slippageBps}&maxAccounts=${maxAccounts}`);
  if (!q.outAmount || !q.routePlan?.length) throw new C.UserError('Jupiter found no route');
  return { raw: q, inAtoms: BigInt(q.inAmount), outAtoms: BigInt(q.outAmount), minOut: BigInt(q.otherAmountThreshold), impactBps: Math.round(Math.abs(Number(q.priceImpactPct || 0)) * 1e4), labels: q.routePlan.map(r => r.swapInfo?.label).filter(Boolean) };
}
export async function marketSwap(wallet, inputMint, outputMint, atoms, opts = {}) {
  const q = await marketQuote(inputMint, outputMint, atoms, opts);
  return { ...q, ...(await swapInstructions(q.raw, wallet)) };
}

// The other way (research/01 §68): the USDC a sale of rxSOL pays, swapped to the token the seller
// picked. Same token list, slippage and cost limit as a deposit.
export async function quoteOut({ outputMint, usdcAtoms, settings, maxAccounts = 40, exclude = [], direct = false }) {
  const j = settings.jupiter;
  if (!j.enabled) throw new C.UserError('Payouts in other tokens are switched off by the admin');
  const token = j.shortTokens.find(x => x.mint === outputMint);
  if (!token) throw new C.UserError('That token is not on the list the admin accepts');
  if (usdcAtoms <= 0n) throw new C.UserError('Enter an amount');
  const q = await call(`/quote?inputMint=${C.STABLE_ADDR}&outputMint=${outputMint}&amount=${usdcAtoms}&slippageBps=${j.slippageBps}&maxAccounts=${maxAccounts}${exclude.length ? `&excludeDexes=${encodeURIComponent(exclude.join(','))}` : ''}${direct ? '&onlyDirectRoutes=true' : ''}`);
  if (!q.outAmount || !q.routePlan?.length) throw new C.UserError('Jupiter found no route for this swap');
  const impactBps = Math.round(Math.abs(Number(q.priceImpactPct || 0)) * 1e4);
  return {
    raw: q, token, inAtoms: usdcAtoms, outAtoms: BigInt(q.outAmount), minOut: BigInt(q.otherAmountThreshold), impactBps,
    usdValue: Number(q.swapUsdValue || 0) || null, labels: q.routePlan.map(r => r.swapInfo?.label).filter(Boolean), tooCostly: impactBps > j.maxCostBps,
  };
}
export function describeOut(q, settings) {
  const d = q.token.decimals;
  return {
    token: q.token.symbol, usdcIn: C.tok(q.inAtoms), out: ui(q.outAtoms, d), minOut: ui(q.minOut, d), impactBps: q.impactBps, usdValue: q.usdValue, route: q.labels,
    slippageBps: settings.jupiter.slippageBps, maxCostBps: settings.jupiter.maxCostBps, ceilingBps: settings.jupiter.maxImpactCeilingBps ?? 2000, tooCostly: q.tooCostly,
  };
}
export async function planOut({ wallet, outputMint, usdcAtoms, settings, maxAccounts = 40, exclude = [], direct = false }) {
  const q = await quoteOut({ outputMint, usdcAtoms, settings, maxAccounts, exclude, direct });
  if (q.tooCostly) throw new C.UserError(`This swap costs ${(q.impactBps / 100).toFixed(2)}% against the market, over the ${limitText(settings, q.impactBps)}. Receive USDC instead.`);
  const { instructions, tables } = await swapInstructions(q.raw, wallet);
  const d = q.token.decimals;
  return {
    instructions, tables, outAtoms: q.outAtoms, minOut: q.minOut, labels: q.labels,
    store: { outputMint, symbol: q.token.symbol, usdcIn: String(q.inAtoms), quoted: String(q.outAtoms), minOut: String(q.minOut), outText: `${trim(ui(q.minOut, d))} ${q.token.symbol}`, impactBps: q.impactBps, route: q.labels },
  };
}

// The limit a refused swap went over: the one in force, or the most a user may accept (research/01 §136).
const limitText = (settings, impactBps) => { const j = settings.jupiter, ceil = j.maxImpactCeilingBps ?? 2000; return impactBps > ceil ? `${(ceil / 100).toFixed(2)}% most a trade may accept` : `${(j.maxCostBps / 100).toFixed(2)}% limit`; };
const conv = i => ({ programId: L.b58dec(i.programId), keys: i.accounts.map(a => ({ pubkey: L.b58dec(a.pubkey), isSigner: !!a.isSigner, isWritable: !!a.isWritable })), data: Buffer.from(i.data, 'base64') });

// The swap as instructions the backend can put in front of its own deposit instruction.
// The deposit then uses the least the swap can return; anything over stays in the wallet.
export async function plan({ purpose, wallet, inputMint, amount, settings, maxAccounts = 40, exclude = [] }) {
  const q = await quote({ purpose, inputMint, amount, settings, maxAccounts, exclude });
  if (q.tooCostly) throw new C.UserError(`This swap costs ${(q.impactBps / 100).toFixed(2)}% against the market, over the ${limitText(settings, q.impactBps)}. Deposit ${q.wanted} directly.`);
  const view = await C.walletView(wallet, [q.token], { fresh: true });
  const have = view.tokens[inputMint] ?? 0n;
  const need = inputMint === C.WSOL_ADDR ? q.inAtoms + 15_000_000n : q.inAtoms;   // keep 0.015 SOL for fees and rent
  if (have < need) throw new C.UserError(`This wallet holds ${trim(ui(have, q.token.decimals))} ${q.token.symbol}`);
  const { instructions, tables } = await swapInstructions(q.raw, wallet);
  return {
    instructions, tables, minOut: q.minOut, outAtoms: q.outAtoms, impactBps: q.impactBps,
    inText: `${trim(ui(q.inAtoms, q.token.decimals))} ${q.token.symbol}`,
    store: { inputMint, symbol: q.token.symbol, inAtoms: String(q.inAtoms), inText: `${trim(ui(q.inAtoms, q.token.decimals))} ${q.token.symbol}`, quoted: String(q.outAtoms), minOut: String(q.minOut), impactBps: q.impactBps, route: q.labels },
  };
}
