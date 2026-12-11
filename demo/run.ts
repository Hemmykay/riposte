// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The scaffold end to end on a surfpool mainnet fork, against Hylo's real program.
//
//   1. Alice opens a short. The buy route lends her xSOL: a buyer fills part at the
//      ask, and once the ask has walked down to Hylo's price a keeper sells the rest
//      on Hylo's own swap (open, because Hylo's CR is above 150%).
//   2. SOL jumps 12%. Alice is over-levered and Hylo's swap is closed in the direction
//      she needs. Bob opens a short: the pool nets her extra debt into his, for free,
//      and an xSOL holder leaving sells the rest into her sell route.
//   3. SOL falls under Hylo's 150% line. Alice closes: Bob takes part of her debt at
//      NAV, and a keeper buys the rest back on Hylo's swap (now open the other way).
//      Bob closes into the sell route. The lender takes the xSOL back.
//
// Run (see demo/README.md):  node demo/run.ts      with surfpool already started.
// Wallets are throwaway keys in demo/.keys, funded with surfpool cheatcodes.
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from './lib.ts';
import { HYLO_STATE, HYUSD, XSOL, hyloIdl, readHylo, readOracle, setSolPrice, swapAccounts } from './hylo.ts';
import { idl } from './interface.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const soPath = join(root, 'target/deploy/xasset_shorts.so');
if (!existsSync(soPath)) { console.error('Build first: anchor build --no-idl'); process.exit(1); }
const PROGRAM = L.b58dec(idl.address);

// ---------- parameters: the ladder and the route spreads (research/08) ----------
const PARAMS = { target: 30_000, sellTrigger: 38_571, buyTrigger: 25_385, sellOuter: 60_000, buyOuter: 23_333, sellStart: -100, sellEnd: 150, buyStart: 95, buyEnd: -130, rampSecs: 600 };
const paramsArg = Buffer.concat([L.u32le(PARAMS.target), L.u32le(PARAMS.sellTrigger), L.u32le(PARAMS.buyTrigger), L.u32le(PARAMS.sellOuter), L.i16le(PARAMS.sellStart), L.i16le(PARAMS.sellEnd), L.i16le(PARAMS.buyStart), L.i16le(PARAMS.buyEnd), L.u32le(PARAMS.rampSecs), L.u32le(PARAMS.buyOuter)]);
const MAX = (1n << 64n) - 1n;

// ---------- wallets and addresses ----------
const key = n => L.loadOrCreateKeypair(join(here, '.keys', n + '.json'));
const W = Object.fromEntries(['payer', 'lender', 'alice', 'bob', 'buyer', 'seller', 'keeper'].map(n => [n, key(n)]));
const [pool] = L.findPda(['pool', XSOL], PROGRAM);
const [vaultAuth] = L.findPda(['vault_auth', pool], PROGRAM);
const xassetVault = L.ata(vaultAuth, XSOL), stableVault = L.ata(vaultAuth, HYUSD);
const shortOf = (owner, id) => L.findPda(['short', pool, owner.pub, L.u64le(id)], PROGRAM)[0];
const lenderOf = owner => L.findPda(['lender', pool, owner.pub], PROGRAM)[0];

// ---------- formatting ----------
const n2 = (v, d = 2) => Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = atoms => '$' + n2(Number(atoms) / 1e6);
const xsol = atoms => n2(Number(atoms) / 1e6, 0) + ' xSOL';
const lev = e4 => (Number(e4) / 1e4).toFixed(2) + 'x';
const bpsStr = b => (Number(b) > 0 ? '+' : '') + Number(b) + ' bps';
const SIDE = { 0: 'no route (inside its band)', 1: 'buy route open', 2: 'sell route open' };
const out = [];
const say = (s = '') => { console.log(s); out.push(s); };

// ---------- chain state the script tracks ----------
const hylo0 = await readHylo().catch(() => null);
if (!hylo0) { console.error('No surfpool fork at ' + L.RPC + '. Start it first (demo/README.md).'); process.exit(1); }
const oracle = hylo0.oracle;
let solPrice = (await readOracle(oracle)).price;
const fills = [];
let step = '';

const common = { pool, vault_auth: vaultAuth, xasset_mint: XSOL, stable_mint: HYUSD, xasset_vault: xassetVault, stable_vault: stableVault, hylo_state: HYLO_STATE, oracle, token_program: L.TOKEN, associated_token_program: L.ATA_PROGRAM, system_program: L.SYSTEM };
const ix = (name, extra = {}, args = Buffer.alloc(0), remaining = []) => { const i = L.ixFromIdl(idl, PROGRAM, name, { ...common, ...extra }, args); i.keys.push(...remaining); return i; };
// Hylo's 14 swap accounts with the pool's vault authority as the user (it signs inside the program).
const hyloRemaining = () => {
  const acc = swapAccounts(vaultAuth, oracle);
  return hyloIdl.instructions.find(i => i.name === 'convert_lever_to_stable_lst').accounts.map(a => ({ pubkey: acc[a.name], isSigner: false, isWritable: !!a.writable }));
};
const parse = logs => logs.filter(l => l.startsWith('Program log: XS ')).map(l => {
  const [type, ...kv] = l.slice(16).split(' ');
  return { type, ...Object.fromEntries(kv.map(s => { const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 1)]; })) };
});
const refusal = r => {
  const l = [...r.logs].reverse().find(x => x.includes('AnchorError'));
  const m = l && l.match(/Error Code: (\w+)\. Error Number: \d+\. Error Message: (.*?)\.?$/);
  return m ? `${m[1]}: ${m[2]}` : L.errorName(idl, r.err);
};

// Every transaction first refreshes the oracle account at the scenario's SOL price
// (Hylo, and this program, refuse a price older than 10 seconds).
async function tx(signer, instructions, { units = 400_000, expectFail = false } = {}) {
  await setSolPrice(oracle, solPrice);
  const r = await L.sendIxs(signer, instructions, { units });
  r.events = parse(r.logs);
  if (!r.ok && !expectFail) { console.error(r.logs.join('\n')); throw new Error('transaction failed: ' + refusal(r)); }
  return r;
}
function shortLine(name, e) {
  const route = e.side === '0' ? SIDE[0] : `${SIDE[e.side]} at ${bpsStr(e.bps)} vs NAV${e.price_e9 !== e.own_e9 ? ' (held at Hylo\'s price)' : ''}, ${xsol(e.fill)} to go`;
  return `      ${name}: reserve ${usd(e.reserve)}, owes ${xsol(e.debt)}, ${lev(e.lev_e4)} on SOL, ${route}`;
}
function record(who, r, names) {
  for (const e of r.events) {
    if (e.type === 'fill') {
      const priceBps = Math.round((Number(e.price_e9) / Number(e.nav_e9) - 1) * 1e4);
      fills.push({ step, kind: e.kind, who, xasset: Number(e.xasset) / 1e6, stable: Number(e.stable) / 1e6, bps: priceBps, units: r.units });
      const what = { buy_route: `${who} bought ${xsol(e.xasset)} from the pool for ${usd(e.stable)}`, sell_route: `${who} sold ${xsol(e.xasset)} to the pool for ${usd(e.stable)}`, net: `${xsol(e.xasset)} of debt (${usd(e.stable)}) moved between the two shorts`, hylo_sell: `the pool sold ${xsol(e.xasset)} on Hylo's swap for ${usd(e.stable)}`, hylo_buy: `the pool bought ${xsol(e.xasset)} on Hylo's swap for ${usd(e.stable)}` }[e.kind];
      say(`   -> ${what}: ${bpsStr(priceBps)} vs NAV`);
    }
    if (e.type === 'short' && e.tag !== 'refused') say(shortLine(names[e.id] || 'short ' + e.id, e));
  }
}
const NAMES = { 1: 'Alice', 2: 'Bob' };
async function poke(owner, id, { quiet = false } = {}) {
  const r = await tx(W.keeper, [ix('poke', { short: shortOf(owner, id) })]);
  const h = r.events.find(e => e.type === 'hylo'), s = r.events.find(e => e.type === 'short');
  if (!quiet) say(shortLine(NAMES[id], s));
  return { h, s };
}
async function market(title) {
  const { h } = await poke(W.alice, 1, { quiet: true });
  say(`\n${title}`);
  say(`   SOL $${n2(Number(h.sol_e9) / 1e9)} | Hylo CR ${(Number(h.cr_e9) / 1e7).toFixed(1)}% | xSOL NAV $${(Number(h.nav_e9) / 1e9).toFixed(6)}, ${lev(h.lev_e4)} on SOL | Hylo's swap: ${h.can_sell === '1' ? 'xSOL -> hyUSD open, hyUSD -> xSOL closed' : 'hyUSD -> xSOL open, xSOL -> hyUSD closed'}`);
  return h;
}
// The fork's clock jumps forward; nothing else changes.
async function wait(seconds) {
  const before = await L.clock();
  await L.timeTravelTo(Number(before.unix) + seconds);
  const after = await L.clock();
  if (after.epoch !== before.epoch) throw new Error('time travel crossed an epoch; restart surfpool and rerun');
  say(`   ... ${Math.round(Number(after.unix - before.unix) / 60)} minutes pass (fork clock moved ${Number(after.unix - before.unix)} s) ...`);
}
const bal = async (who, mint) => L.tokenBalance(L.ata(who.pub, mint));

// ---------- 0. setup ----------
say('xAsset shorts scaffold on a surfpool mainnet fork');
say(`fork: ${L.RPC} | program ${L.b58enc(PROGRAM)} | Hylo state ${L.b58enc(HYLO_STATE)}`);
for (const w of Object.values(W)) await L.setLamports(w.pub, 20_000_000_000);
if (!(await L.getAccount(PROGRAM))) {
  process.stdout.write('deploying the program to the fork ... ');
  // Relative paths from the project folder: the Solana CLI rejects key paths that contain spaces.
  execFileSync('solana', ['program', 'deploy', '--url', L.RPC, '--keypair', 'demo/.keys/payer.json', '--program-id', 'target/deploy/xasset_shorts-keypair.json', '--use-rpc', 'target/deploy/xasset_shorts.so'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  console.log('done');
}
if (await L.getAccount(pool)) { console.error('This fork already has a pool. Restart surfpool for a clean run.'); process.exit(1); }
await L.setTokenBalance(W.lender.pub, XSOL, 3_000_000_000_000);   // 3,000,000 xSOL
await L.setTokenBalance(W.alice.pub, HYUSD, 10_000_000_000);      // $10,000
await L.setTokenBalance(W.bob.pub, HYUSD, 3_000_000_000);         // $3,000
await L.setTokenBalance(W.buyer.pub, HYUSD, 6_000_000_000);
await L.setTokenBalance(W.buyer.pub, XSOL, 0);
await L.setTokenBalance(W.seller.pub, XSOL, 1_500_000_000_000);
await L.setTokenBalance(W.seller.pub, HYUSD, 0);

// SOL prices for the three acts, set from Hylo's live balance sheet.
const priceAtCr = cr => (cr * hylo0.vusd) / hylo0.totalSol;
const P1 = priceAtCr(1.58), P2 = P1 * 1.12, P3 = priceAtCr(1.44);
solPrice = P1;

await tx(W.payer, [ix('init_pool', { admin: W.payer.pub }, paramsArg)]);
say(`\nSetup`);
say(`   pool created: target ${lev(PARAMS.target)} on SOL, buy route under ${lev(PARAMS.buyTrigger)}, sell route over ${lev(PARAMS.sellTrigger)}`);
say(`   buy route ask ${bpsStr(PARAMS.buyStart)} -> ${bpsStr(PARAMS.buyEnd)}, sell route bid ${bpsStr(PARAMS.sellStart)} -> ${bpsStr(PARAMS.sellEnd)}, over ${PARAMS.rampSecs / 60} minutes`);
await tx(W.lender, [ix('lend', { owner: W.lender.pub, lender: lenderOf(W.lender), owner_xasset: L.ata(W.lender.pub, XSOL) }, L.u64le(3_000_000_000_000n))]);
say('   lender deposits 3,000,000 xSOL');

// ---------- 1. open: route first, Hylo once it is the better price ----------
step = '1 open';
const A = shortOf(W.alice, 1), B = shortOf(W.bob, 2);
await tx(W.alice, [ix('open_short', { owner: W.alice.pub, short: A, owner_stable: L.ata(W.alice.pub, HYUSD) }, Buffer.concat([L.u64le(1), L.u64le(10_000_000_000n)]))]);
await market('Act 1. Alice opens a short with $10,000');
let q = await poke(W.alice, 1);
let r = await tx(W.keeper, [ix('rebalance_on_hylo', { caller: W.keeper.pub, short: A }, L.u64le(MAX), hyloRemaining())], { units: 800_000, expectFail: true });
say(`   keeper tries Hylo's swap at once -> ${r.ok ? 'UNEXPECTEDLY ACCEPTED' : 'refused: ' + refusal(r)}`);
r = await tx(W.buyer, [ix('fill_buy_route', { filler: W.buyer.pub, short: A, filler_xasset: L.ata(W.buyer.pub, XSOL), filler_stable: L.ata(W.buyer.pub, HYUSD) }, Buffer.concat([L.u64le(400_000_000_000n), L.u64le(BigInt(q.s.price_e9) * 1001n / 1000n)]))]);
record('a buyer', r, NAMES);
await wait(540);
q = await poke(W.alice, 1);
r = await tx(W.keeper, [ix('rebalance_on_hylo', { caller: W.keeper.pub, short: A }, L.u64le(MAX), hyloRemaining())], { units: 800_000 });
record('keeper', r, NAMES);

// ---------- 2. SOL +12%: net first, then the sell route ----------
step = '2 squeeze';
solPrice = P2;
await market('Act 2. SOL jumps 12%');
q = await poke(W.alice, 1);
r = await tx(W.keeper, [ix('rebalance_on_hylo', { caller: W.keeper.pub, short: A }, L.u64le(MAX), hyloRemaining())], { units: 800_000, expectFail: true });
say(`   keeper tries Hylo's swap -> ${r.ok ? 'UNEXPECTEDLY ACCEPTED' : 'refused: ' + refusal(r)}`);
await tx(W.bob, [ix('open_short', { owner: W.bob.pub, short: B, owner_stable: L.ata(W.bob.pub, HYUSD) }, Buffer.concat([L.u64le(2), L.u64le(3_000_000_000n)]))]);
say('   Bob opens a short with $3,000');
r = await tx(W.keeper, [ix('net', { short_over: A, short_under: B }, L.u64le(MAX))]);
record('keeper', r, NAMES);
q = await poke(W.alice, 1, { quiet: true });
r = await tx(W.seller, [ix('fill_sell_route', { filler: W.seller.pub, short: A, filler_xasset: L.ata(W.seller.pub, XSOL), filler_stable: L.ata(W.seller.pub, HYUSD) }, Buffer.concat([L.u64le(MAX), L.u64le(BigInt(q.s.price_e9) * 999n / 1000n)]))]);
record('an xSOL holder', r, NAMES);

// ---------- 3. SOL falls under Hylo's 150% line: close through netting and Hylo ----------
step = '3 close';
solPrice = P3;
await market('Act 3. SOL falls; Hylo\'s CR drops under 150%');
await poke(W.alice, 1);
await poke(W.bob, 2);
await tx(W.alice, [ix('request_close', { owner: W.alice.pub, short: A })]);
say('   Alice asks to close');
r = await tx(W.keeper, [ix('net', { short_over: A, short_under: B }, L.u64le(MAX))]);
record('keeper', r, NAMES);
r = await tx(W.keeper, [ix('rebalance_on_hylo', { caller: W.keeper.pub, short: A }, L.u64le(MAX), hyloRemaining())], { units: 800_000, expectFail: true });
say(`   keeper tries Hylo's swap at once -> ${r.ok ? 'UNEXPECTEDLY ACCEPTED' : 'refused: ' + refusal(r)}`);
await wait(540);
await poke(W.alice, 1);
r = await tx(W.keeper, [ix('rebalance_on_hylo', { caller: W.keeper.pub, short: A }, L.u64le(MAX), hyloRemaining())], { units: 800_000 });
record('keeper', r, NAMES);
r = await tx(W.alice, [ix('settle_close', { owner: W.alice.pub, short: A, owner_stable: L.ata(W.alice.pub, HYUSD) })]);
const aliceOut = await bal(W.alice, HYUSD);
say(`   Alice is paid ${usd(aliceOut)}`);

await tx(W.bob, [ix('request_close', { owner: W.bob.pub, short: B })]);
say('   Bob asks to close');
q = await poke(W.bob, 2, { quiet: true });
r = await tx(W.seller, [ix('fill_sell_route', { filler: W.seller.pub, short: B, filler_xasset: L.ata(W.seller.pub, XSOL), filler_stable: L.ata(W.seller.pub, HYUSD) }, Buffer.concat([L.u64le(MAX), L.u64le(BigInt(q.s.price_e9) * 999n / 1000n)]))]);
record('an xSOL holder', r, NAMES);
await tx(W.bob, [ix('settle_close', { owner: W.bob.pub, short: B, owner_stable: L.ata(W.bob.pub, HYUSD) })]);
const bobOut = await bal(W.bob, HYUSD);
say(`   Bob is paid ${usd(bobOut)}`);

await tx(W.lender, [ix('withdraw_lend', { owner: W.lender.pub, lender: lenderOf(W.lender), owner_xasset: L.ata(W.lender.pub, XSOL) }, L.u64le(3_000_000_000_000n))]);
const lenderOut = await bal(W.lender, XSOL);
say(`   lender withdraws ${xsol(lenderOut)}`);

// ---------- results ----------
const p = (await L.getAccount(pool)).data;
const poolNow = { lent: p.readBigUInt64LE(232), idle: p.readBigUInt64LE(240), debt: p.readBigUInt64LE(248), reserve: p.readBigUInt64LE(256) };
const vaults = { xasset: await L.tokenBalance(xassetVault), stable: await L.tokenBalance(stableVault) };
say('\nResult');
say(`   SOL: $${n2(P1)} -> $${n2(P2)} (+12.0%) -> $${n2(P3)} (${n2((P3 / P1 - 1) * 100, 1)}% from the start)`);
say(`   Alice: $10,000.00 in, ${usd(aliceOut)} out (${n2((Number(aliceOut) / 1e10 - 1) * 100, 1)}%). Opened before the jump, held through it, closed after the fall.`);
say(`   Bob:   $3,000.00 in, ${usd(bobOut)} out (${n2((Number(bobOut) / 3e9 - 1) * 100, 1)}%). Opened after the jump, closed after the fall.`);
say(`   Lender: 3,000,000 xSOL in, ${xsol(lenderOut)} out.`);
say(`   Pool books after: lent ${poolNow.lent}, idle ${poolNow.idle}, debt ${poolNow.debt}, reserve ${poolNow.reserve} (atoms); vaults hold ${vaults.xasset} xSOL atoms and ${vaults.stable} hyUSD atoms.`);
say('\nEvery trade the pool made');
say('   act        how            who             xSOL          hyUSD      price vs NAV   compute units');
for (const f of fills) say(`   ${f.step.padEnd(10)} ${f.kind.padEnd(14)} ${f.who.padEnd(15)} ${n2(f.xasset, 0).padStart(9)} ${('$' + n2(f.stable)).padStart(14)} ${bpsStr(f.bps).padStart(12)} ${n2(f.units ?? 0, 0).padStart(15)}`);
const sum = k => fills.filter(f => f.kind.startsWith(k)).reduce((a, f) => a + f.stable, 0);
say(`   on routes $${n2(sum('buy_route') + sum('sell_route'))}, netted $${n2(sum('net'))}, on Hylo's swap $${n2(sum('hylo'))}; at market: $0.00`);
mkdirSync(join(here, 'out'), { recursive: true });
writeFileSync(join(here, 'out/run.txt'), out.join('\n') + '\n');
writeFileSync(join(here, 'out/run.json'), JSON.stringify({ params: PARAMS, prices: { P1, P2, P3 }, fills, aliceOut: Number(aliceOut) / 1e6, bobOut: Number(bobOut) / 1e6, lenderOut: Number(lenderOut) / 1e6, pool: Object.fromEntries(Object.entries(poolNow).map(([k, v]) => [k, v.toString()])) }, null, 1));
