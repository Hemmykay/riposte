// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Everything that exists only because this is a local fork: starting surfpool, deploying the
// program to it, the test wallets and the signer that stands in for a browser wallet, the
// faucet, and the controls that move SOL's price and the clock.
// The keys are the throwaway ones in demo/.keys. Nothing here can reach mainnet: every call
// goes to the fork's own RPC on this machine.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as L from '../demo/lib.ts';
import { endpoints, heliusRpc, redact } from '../demo/helius.ts';
import { startProxy } from './rpcproxy.ts';
import { HYLO_STATE, HYUSD, XSOL, readHylo, readOracle, setSolPrice } from '../demo/hylo.ts';
import { ROOT, OWNER_ADMIN } from './config.ts';
import * as C from './chain.ts';
import * as S from './solana.ts';
import * as db from './db.ts';
import { R } from './runtime.ts';
import { prepare, submit } from './actions.ts';
import * as LP from './liveprice.ts';

const run = promisify(execFile);
const { UserError, usd, n0 } = C;
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SEED_LEND = 2_000_000;        // xSOL the Lender wallet has already lent when the fork starts
const SOL_EACH = 20;

const key = n => L.loadOrCreateKeypair(join(ROOT, 'demo/.keys', n + '.json'));
export const PAYER = key('payer'), KEEPER = key('keeper');
// The filler: an ordinary wallet with USDC and xSOL that fills routes when it pays (filler.ts).
// Everyone sees it as a plain address; only the admin sees which bot it is.
export const FILLER = key('filler');
export const FILLER_STOCK = { usdc: 25_000, xsol: 2_500_000 };
export const TEST_WALLETS = [
  { name: 'admin', label: 'Admin', file: 'admin', hyusd: 0, xsol: 0, usdc: 0 },
  { name: 'shorter1', label: 'Shorter 1', file: 'alice', hyusd: 2_000, xsol: 0, usdc: 10_000 },
  { name: 'shorter2', label: 'Shorter 2', file: 'bob', hyusd: 1_000, xsol: 0, usdc: 3_000 },
  { name: 'lender', label: 'Lender', file: 'lender', hyusd: 0, xsol: 3_000_000, usdc: 0 },
  { name: 'trader', label: 'Trader', file: 'buyer', hyusd: 2_000, xsol: 1_500_000, usdc: 6_000 },
].map(w => { const kp = key(w.file); return { ...w, kp, address: kp.address }; });
const byAddress = new Map([...TEST_WALLETS.map(w => [w.address, w.kp]), [KEEPER.address, KEEPER]]);
export const ADMIN = TEST_WALLETS[0];

// The fork's SOL price. The fork's copy of the price account never updates by itself, so the
// backend rewrites it: at this price, at the fork's current time, before anything runs.
// Live (the default): the price and confidence follow mainnet's Pyth SOL/USD account
// (liveprice.ts). Moving the price by hand switches Live off until it is switched back on.
export const fork = { solPrice: 0, solConf: null, live: process.env.XS_LIVE_PRICE !== '0' };
let stopLive = null;
function followLive(oracle) {
  stopLive?.();
  LP.start(oracle);
  stopLive = LP.onPrice(p => { if (fork.live) { fork.solPrice = p.price; fork.solConf = p.conf; } });
}
export function stopLiveFeed() { stopLive?.(); stopLive = null; LP.stop(); LP.stopUsdc(); }
export const liveFeed = () => {
  const f = LP.feed;
  return { on: fork.live, source: f.source, price: f.price, conf: f.conf, ageMs: f.at ? Date.now() - f.at : null, publishTime: f.publishTime, connected: f.connected, updates: f.updates, error: f.error };
};
export function setLive({ on }) {
  return C.serial(async () => {
    fork.live = !!on;
    if (!fork.live) { fork.solConf = null; await log('price', 'Live SOL price switched off'); return { ok: true, message: 'Live price off. SOL stays where it is until you move it.' }; }
    const f = LP.feed;
    if (!(f.price > 0)) return { ok: true, message: 'Live price on. Waiting for the first price from mainnet.' };
    fork.solPrice = f.price; fork.solConf = f.conf;
    await C.hooks.beforeSend();
    C.invalidate();
    const after = await C.readMarket();
    await db.insertMarketPoint(R.fork.id, Number((await L.clock()).unix), after);
    await log('price', `Live SOL price switched on: SOL ${usd(f.price)}, xSOL $${after.nav.toFixed(6)}`);
    return { ok: true, message: `Live price on. SOL is ${usd(f.price)} from mainnet, xSOL $${after.nav.toFixed(6)}.` };
  });
}

// ---------- the signer that stands in for a browser wallet ----------
// It signs two things only: a transaction this backend prepared for that test wallet, and an
// admin sign-in request this backend issued to it.
export async function signPrepared(id) {
  const row = /^\d+$/.test(String(id)) ? await db.getTx(String(id)) : null;
  if (!row || row.status !== 'prepared' || row.expired) throw new UserError('Unknown or expired transaction');
  const kp = byAddress.get(row.wallet);
  if (!kp) throw new UserError('That is not one of the test wallets');
  return S.signBytes(kp, Buffer.from(row.message, 'base64')).toString('base64');
}
export async function signChallenge(id) {
  const c = /^\d+$/.test(String(id)) ? await db.getChallenge(String(id)) : null;
  if (!c) throw new UserError('Unknown or expired sign-in request');
  const kp = byAddress.get(c.wallet);
  if (!kp) throw new UserError('That is not one of the test wallets');
  return S.signBytes(kp, Buffer.from(c.message, 'utf8')).toString('base64');
}
// Prepare, sign and submit as one of the fork's own wallets (the keeper, or the starting state).
export async function runAs(kp, action, params = {}, opts = {}) {
  const p = await prepare(action, kp.address, params, opts);
  return submit(p.id, S.signBytes(kp, Buffer.from(p.message, 'base64')).toString('base64'));
}

// ---------- surfpool ----------
const bin = name => {
  const dirs = [...(process.env.PATH || '').split(':'), join(homedir(), '.cargo/bin'), join(homedir(), '.local/share/solana/install/active_release/bin'), join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) if (d && existsSync(join(d, name))) return join(d, name);
  throw new Error(`${name} is not installed where this backend can find it`);
};
let child = null, orphan = null, stopping = false;
const alive = async () => { try { await L.rpc('getSlot', []); return true; } catch { return false; } };
// The process id of the surfpool this app started, so a later run can recognise and stop it
// if the backend was killed before it could.
const PIDFILE = join(ROOT, 'demo/out/surfpool-app.pid');
const running = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function ownSurfpool() {
  try {
    const pid = Number(readFileSync(PIDFILE, 'utf8').trim());
    if (pid > 1 && running(pid) && /surfpool/.test(execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }))) return pid;
  } catch {}
  return null;
}

// Surfpool is the replica of mainnet. It copies from the local RPC proxy (rpcproxy.ts), which
// passes each read to the first mainnet RPC on the list that answers: Helius, more Helius keys,
// then the OrbitFlare backup (research/01 §67). No key is on surfpool's command line or in its
// environment. With no RPC set, the public RPC is used.
let proxyUrl = null;
async function ensureProxy() {
  if (!endpoints().length) return null;
  try { proxyUrl = await startProxy(); } catch (e) { console.error('[fork] the RPC proxy did not start:', redact(e.message)); proxyUrl = null; }
  return proxyUrl;
}
function surfpoolLaunch() {
  const args = ['start', '--no-tui', '--no-deploy', '--no-studio', '--disable-instruction-profiling', '--airdrop-keypair-path', 'demo/.keys/payer.json', '--log-path', 'demo/out/surfpool-logs'];
  const env = { ...process.env };
  if (proxyUrl) {
    env.SURFPOOL_DATASOURCE_RPC_URL = proxyUrl;
    return { args, env, upstream: 'rpc list' };
  }
  delete env.SURFPOOL_DATASOURCE_RPC_URL;
  args.splice(1, 0, '--network', 'mainnet');
  return { args, env, upstream: 'public' };
}
function scrubSurfpoolLogs() {
  const paths = [join(ROOT, 'demo/out/surfpool-app.log')];
  const dir = join(ROOT, 'demo/out/surfpool-logs');
  if (existsSync(dir)) {
    try {
      for (const name of readdirSync(dir)) paths.push(join(dir, name));
    } catch {}
  }
  for (const path of paths) {
    try {
      const text = readFileSync(path, 'utf8');
      const clean = redact(text);
      if (clean !== text) writeFileSync(path, clean);
    } catch {}
  }
}

export async function startSurfpool() {
  await ensureProxy();
  if (await alive()) { orphan = ownSurfpool(); R.ownsFork = !!orphan; return; }
  mkdirSync(join(ROOT, 'demo/out'), { recursive: true });
  const log = openSync(join(ROOT, 'demo/out/surfpool-app.log'), 'a');
  stopping = false;
  // --airdrop-keypair-path: without it surfpool reads the machine's default Solana wallet file.
  const launch = surfpoolLaunch();
  console.log(`[fork] datasource: ${launch.upstream === 'rpc list' ? `mainnet through ${endpoints().map(e => e.name).join(', then ')}` : 'public mainnet'}`);
  child = spawn(bin('surfpool'), launch.args, { cwd: ROOT, env: launch.env, stdio: ['ignore', log, log] });
  const mine = child;
  writeFileSync(PIDFILE, String(child.pid));
  child.on('exit', () => {
    if (child === mine) child = null;
    if (!stopping) { R.ready = false; R.error = 'The local fork stopped. Restart the backend.'; }
  });
  R.ownsFork = true;
  for (let i = 0; i < 180; i++) {
    if (await alive()) { scrubSurfpoolLogs(); return; }
    if (!child) throw new Error('surfpool stopped while starting. Its output is in demo/out/surfpool-app.log');
    await L.sleep(500);
  }
  scrubSurfpoolLogs();
  throw new Error('surfpool did not answer after 90 seconds');
}
export async function stopSurfpool() {
  const pid = child ? child.pid : orphan;
  if (!pid) return;
  stopping = true;
  try { process.kill(pid, 'SIGINT'); } catch {}
  for (let i = 0; i < 60 && running(pid); i++) await L.sleep(100);
  if (running(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} for (let i = 0; i < 30 && running(pid); i++) await L.sleep(100); }
  for (let i = 0; i < 50 && (await alive()); i++) await L.sleep(100);
  child = null; orphan = null;
  rmSync(PIDFILE, { force: true });
}
export const stopSurfpoolNow = () => { const pid = child ? child.pid : orphan; if (pid) { stopping = true; try { process.kill(pid, 'SIGKILL'); } catch {} child = null; orphan = null; rmSync(PIDFILE, { force: true }); } };

// ---------- the starting state ----------
const must = async (p, what) => { const r = await p; if (!r.ok) throw new Error(`${what}: ${r.message}`); return r; };

export async function bootstrap(step = () => {}) {
  step('Reading xSOL and hyUSD from the fork');
  const h = await readHylo();
  C.live.oracle = h.oracle;
  fork.solPrice = (await readOracle(h.oracle)).price;
  fork.solConf = null;
  C.hooks.beforeSend = async () => {
    await setSolPrice(C.live.oracle, fork.solPrice, 2, fork.live ? fork.solConf : null);
    // USDC/USD at mainnet's latest price, or its current one refreshed, so the program's age check passes.
    if (C.STABLE_ADDR !== C.HYUSD_ADDR) await setSolPrice(C.USDC_ORACLE, LP.usdc.price, 2, LP.usdc.price ? LP.usdc.conf : null);
  };
  followLive(h.oracle);
  LP.startUsdc(C.USDC_ORACLE);
  C.setSimPayer(KEEPER);
  C.clearShorts();
  C.invalidate();
  R.labels = new Map(TEST_WALLETS.map(w => [w.address, w.label]));
  R.bots = new Map([[KEEPER.address, 'Keeper'], [FILLER.address, 'Filler']]);
  for (const kp of [PAYER, KEEPER, FILLER, ...TEST_WALLETS.map(w => w.kp)]) await L.setLamports(kp.pub, SOL_EACH * 1e9);
  await C.hooks.beforeSend();

  if (!(await L.getAccount(C.PROGRAM))) {
    step('Deploying the program to the fork');
    // Relative paths from the project folder: the Solana CLI rejects key paths that contain spaces.
    await run(bin('solana'), ['program', 'deploy', '--url', L.RPC, '--keypair', 'demo/.keys/payer.json', '--program-id', 'target/deploy/xasset_shorts-keypair.json', '--use-rpc', 'target/deploy/xasset_shorts.so'], { cwd: ROOT });
  }

  let fresh = false;
  if (!(await C.readPool())) {
    fresh = true;
    R.fork = await db.newFork(L.RPC, C.PROGRAM_ADDR);
    step('Creating the pool as the Admin wallet');
    await must(runAs(ADMIN.kp, 'init_pool', {}), 'creating the pool');
    if (OWNER_ADMIN && OWNER_ADMIN !== ADMIN.address) {
      step('Naming the owner as the next admin');
      await must(runAs(ADMIN.kp, 'propose_admin', { newAdmin: OWNER_ADMIN }), 'naming the owner as admin');
    }
    step('Funding the test wallets');
    for (const w of TEST_WALLETS) {
      if (w.hyusd) await L.setTokenBalance(w.kp.pub, HYUSD, w.hyusd * 1e6);
      if (w.xsol) await L.setTokenBalance(w.kp.pub, XSOL, w.xsol * 1e6);
      if (w.usdc) await L.setTokenBalance(w.kp.pub, USDC, w.usdc * 1e6);
    }
    await L.setTokenBalance(FILLER.pub, USDC, FILLER_STOCK.usdc * 1e6);
    await L.setTokenBalance(FILLER.pub, XSOL, FILLER_STOCK.xsol * 1e6);
    step('Lending the first xSOL');
    await must(runAs(TEST_WALLETS.find(w => w.name === 'lender').kp, 'lend', { amount: String(SEED_LEND) }), 'the first lend');
  } else {
    // A fork that already has a pool. Keep its history if this database is the one that wrote it.
    step('Reading the pool already on this fork');
    let row = await db.openFork(L.RPC);
    if (!(row && row.init_sig && (await S.signatureKnown(row.init_sig)))) {
      row = await db.newFork(L.RPC, C.PROGRAM_ADDR);
      await db.setForkPool(row.id, { pool: C.POOL_ADDR });
    }
    R.fork = row;
    const known = new Set();
    for (const s of await db.liveShorts(row.id)) { C.trackShort(s.address); known.add(s.address); }
    for (const s of await C.findShortsOnChain()) {
      C.trackShort(s.address);
      if (known.has(s.address)) continue;
      const d = C.decodeShort(s.data);
      await db.recordShortOpen({ forkId: row.id, address: s.address, owner: d.owner, shortId: d.id, deposited: d.deposited, openedUnix: null });
    }
  }
  const now = Number((await L.clock()).unix);
  const m = await C.readMarket();
  const first = await db.firstMarketPoint(R.fork.id);
  C.live.solStart = first ? first.sol : m.sol;
  C.live.navStart = first ? first.nav : m.nav;
  if (!first) await db.insertMarketPoint(R.fork.id, now, m);
  // Jito's tip accounts hold SOL on mainnet; on the fork they may not be copied yet, and a tip under
  // the rent minimum cannot open one. Give each 0.01 SOL if it has less (research/01 §136).
  const { JITO_TIP_ACCOUNTS } = await import('./actions.ts');
  for (const a of JITO_TIP_ACCOUNTS) { try { if (((await L.rpc('getBalance', [a]))?.value ?? 0) < 10_000_000) await L.setLamports(a, 10_000_000); } catch {} }
  C.invalidate();
  return { fresh };
}

// One call for every test wallet's balances (the wallet menu).
export async function testWalletBalances(admin) {
  const keys = TEST_WALLETS.flatMap(w => [w.kp.pub, L.ata(w.kp.pub, HYUSD), L.ata(w.kp.pub, XSOL), L.ata(w.kp.pub, USDC)]);
  const a = await S.getMany(keys);
  const bal = x => (x && x.data.length >= 72 ? Number(x.data.readBigUInt64LE(64)) / 1e6 : 0);
  return TEST_WALLETS.map((w, i) => ({
    name: w.name, label: w.label, address: w.address, short: C.shortAddr(w.address), isAdmin: w.address === admin,
    sol: (a[4 * i]?.lamports ?? 0) / 1e9, hyusd: bal(a[4 * i + 1]), xsol: bal(a[4 * i + 2]), usdc: bal(a[4 * i + 3]),
  }));
}

// ---------- fork controls ----------
const log = (type, body) => db.insertEvent({ forkId: R.fork.id, type, body });

export function setPrice({ sol, pct }) {
  return C.serial(async () => {
    const next = pct !== undefined && pct !== null && pct !== '' ? fork.solPrice * (1 + Number(pct) / 100) : Number(String(sol ?? '').replace(/[$,\s]/g, ''));
    if (!(next > 0) || !Number.isFinite(next)) throw new UserError('Enter a SOL price');
    const m = await C.readMarket();
    const cr = (m.totalSol * next * 0.9998) / m.vusd;
    if (cr < 1.01) throw new UserError(`At SOL ${usd(next)} hyUSD's CR would be ${(cr * 100).toFixed(0)}%. Under 100% the xAsset has no value and the program stops pricing routes.`);
    const wasLive = fork.live;
    fork.live = false; fork.solConf = null;                              // a price set by hand holds
    fork.solPrice = next;
    await C.hooks.beforeSend();
    C.invalidate();
    const after = await C.readMarket();
    await db.insertMarketPoint(R.fork.id, Number((await L.clock()).unix), after);
    await log('price', `SOL moved to ${usd(next)}: xSOL $${after.nav.toFixed(6)}, hyUSD CR ${(after.cr * 100).toFixed(1)}%`);
    return { ok: true, message: `SOL is now ${usd(next)}. xSOL is $${after.nav.toFixed(6)} and hyUSD's CR is ${(after.cr * 100).toFixed(1)}%.${wasLive ? ' Live price is off until you switch it back on.' : ''}` };
  });
}

export function advanceTime({ seconds }) {
  return C.serial(async () => {
    const s = Math.round(Number(seconds));
    if (!(s >= 1 && s <= 3600)) throw new UserError('Between 1 second and 1 hour at a time');
    const before = await L.clock();
    const slotsLeft = 432_000 - Number(before.slot % 432_000n);
    if (s * 2.5 >= slotsLeft - 200) throw new UserError('That would cross into the next Solana epoch, where the xSOL program refuses trades until its start-of-epoch update has run. Reset the fork instead.');
    await L.timeTravelTo(Number(before.unix) + s);
    const after = await L.clock();
    await C.hooks.beforeSend();
    C.invalidate();
    const moved = Number(after.unix - before.unix);
    const words = moved >= 120 ? `${Math.round(moved / 60)} minutes` : `${moved} seconds`;
    await log('time', `${words} passed on the fork`);
    if (after.epoch !== before.epoch) return { ok: false, message: 'The fork crossed a Solana epoch, so the xSOL program refuses trades. Reset the fork.' };
    return { ok: true, message: `${words} passed on the fork. Open routes have walked their prices.` };
  });
}

// Hylo's xSOL pool in step with mainnet (owner, research/01 §154). xSOL's NAV is Hylo's collateral
// (state: total SOL @312, its hyUSD @433) at the oracle's price over xSOL's supply. The oracle follows
// mainnet already (liveprice.ts); the state and the supply only change on the fork through the fork's
// own trades, so they drift (1.06% under mainnet on 11 Dec). This copies Hylo's state account and
// xSOL's mint from mainnet, keeping the fork's two epoch marks (@304, @321: Hylo refuses trades whose
// caches are from another epoch, and the fork's epoch is moved by nextEpoch). Only while the price is
// live; one mainnet read (getMultipleAccounts) each time.
const SOL_EPOCH_AT = 304, HARVEST_EPOCH_AT = 321;
export const hyloSync = { at: 0, runs: 0, navBefore: null, navAfter: null, error: null };
const navNow = async () => { try { return (await C.snapshot({ fresh: true })).market.nav ?? null; } catch { return null; } };
export async function syncHylo() {
  if (!fork.live) return null;
  const res = await heliusRpc('getMultipleAccounts', [[L.b58enc(HYLO_STATE), L.b58enc(XSOL)], { encoding: 'base64' }], 'hylo-sync');
  const [st, mint] = res?.value ?? [];
  if (!st || !mint) throw new Error('mainnet did not return Hylo\'s state or xSOL\'s mint');
  const navBefore = await navNow();
  await C.serial(async () => {
    const cur = Buffer.from((await L.getAccount(HYLO_STATE)).data);
    const d = Buffer.from(st.data[0], 'base64');
    if (d.length !== cur.length) throw new Error(`Hylo's state is ${d.length} bytes on mainnet and ${cur.length} on the fork`);
    cur.copy(d, SOL_EPOCH_AT, SOL_EPOCH_AT, SOL_EPOCH_AT + 8);
    cur.copy(d, HARVEST_EPOCH_AT, HARVEST_EPOCH_AT, HARVEST_EPOCH_AT + 8);
    await L.setAccountData(HYLO_STATE, d);
    await L.setAccountData(XSOL, Buffer.from(mint.data[0], 'base64'));
    C.invalidate();
  });
  Object.assign(hyloSync, { at: Date.now(), runs: hyloSync.runs + 1, navBefore, navAfter: await navNow(), error: null });
  return hyloSync;
}

// The next Solana epoch, at once (research/01 §74): the lenders' yield vests once an epoch, and on
// the fork an epoch would take two days. On mainnet Hylo's keeper values its collateral and
// harvests at each epoch's start, and Hylo refuses trades until it has. On the fork that keeper
// does not run, so this marks Hylo's epoch caches as done for the new epoch, its prices unchanged,
// as if it had. Then our keeper vests the lenders' yield.
export function nextEpoch() {
  return C.serial(async () => {
    const before = await L.clock();
    const epoch = Number(before.epoch) + 1;
    await L.rpc('surfnet_timeTravel', [{ absoluteEpoch: epoch }]);
    const after = await L.clock();
    if (Number(after.epoch) !== epoch) throw new UserError(`The fork did not move to epoch ${epoch}`);
    const a = await L.getAccount(HYLO_STATE);
    const d = Buffer.from(a.data);
    d.writeBigUInt64LE(BigInt(epoch), 304);   // Hylo's collateral valued this epoch (hylo.rs OFF_TOTAL_SOL_EPOCH)
    d.writeBigUInt64LE(BigInt(epoch), 321);   // and its yield harvested (OFF_YIELD_HARVEST_EPOCH)
    await L.setAccountData(HYLO_STATE, d);
    await C.hooks.beforeSend();
    C.invalidate();
    await log('time', `The fork moved to Solana epoch ${epoch}`);
    return { ok: true, message: `The fork is in Solana epoch ${epoch}. Lenders' yield vests now.` };
  });
}

export function faucet({ wallet, hyusd = 0, xsol = 0, usdc = 0, sol = 0 }) {
  return C.serial(async () => {
    const owner = C.parseAddress(wallet, 'wallet address');
    const add = { hyusd: Number(hyusd) || 0, xsol: Number(xsol) || 0, usdc: Number(usdc) || 0, sol: Number(sol) || 0 };
    if (Object.values(add).some(v => v < 0 || v > 1e9) || !Object.values(add).some(v => v > 0)) throw new UserError('Enter an amount to add');
    const a = await S.getMany([owner, L.ata(owner, HYUSD), L.ata(owner, XSOL), L.ata(owner, USDC)], { fresh: true });
    const have = x => (x && x.data.length >= 72 ? x.data.readBigUInt64LE(64) : 0n);
    const atoms = v => BigInt(Math.round(v * 1e6));
    if (add.hyusd) await L.setTokenBalance(owner, HYUSD, have(a[1]) + atoms(add.hyusd));
    if (add.xsol) await L.setTokenBalance(owner, XSOL, have(a[2]) + atoms(add.xsol));
    if (add.usdc) await L.setTokenBalance(owner, USDC, have(a[3]) + atoms(add.usdc));
    if (add.sol) await L.setLamports(owner, (a[0]?.lamports ?? 0) + Math.round(add.sol * 1e9));
    C.invalidate();                                                            // a token account may be new
    const what = [add.hyusd && `${usd(add.hyusd)} of hyUSD`, add.xsol && `${n0(add.xsol)} xSOL`, add.usdc && `${n0(add.usdc)} USDC`, add.sol && `${add.sol} SOL`].filter(Boolean).join(', ');
    const name = R.labels.get(wallet) ?? C.shortAddr(wallet);
    await log('faucet', `${name} was given ${what} (test money, fork only)`);
    return { ok: true, message: `${what} added to ${name}.` };
  });
}
