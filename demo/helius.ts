// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Read-only mainnet RPCs, with automatic switching (research/01 §67).
//
// The list, tried in order:
//   1. the Helius key from HELIUS_RPC_URL, HELIUS_API_KEY or the Solana CLI config (as before)
//   2. XS_RPC_URLS, comma separated
//   3. ~/.config/riposte/rpcs.json: { "rpcs": [ { "name": "...", "url": "..." } ] }, outside this
//      folder. More Helius URLs and the OrbitFlare backup live there. The file is read again every
//      30 s, so an RPC added there is used without a restart.
//
// A call goes to the first RPC that is not resting. An RPC that is unreachable, rate-limited, out
// of credits or refuses the key rests for a while and the next one takes the call. A plain
// JSON-RPC error (a bad parameter, say) is the answer, not a failure of the RPC.
//
// Keys stay in the environment or in that file. They are never written here, never put on a
// command line, and never logged: every message passes through redact().
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const READS = new Set(['getAccountInfo', 'getMultipleAccounts', 'getProgramAccounts', 'getTokenSupply', 'getTokenAccountBalance', 'getEpochInfo', 'getHealth', 'getSlot', 'getBalance']);
// Never forwarded to mainnet, whoever asks.
export const WRITES = /^(send|requestAirdrop)/;

export const RPC_FILE = process.env.XS_RPC_FILE || join(homedir(), '.config/riposte/rpcs.json');

function keyFromSolanaConfig() {
  try {
    const text = readFileSync(join(homedir(), '.config/solana/cli/config.yml'), 'utf8');
    const line = text.split('\n').find(l => /^\s*json_rpc_url:/.test(l));
    if (!line) return '';
    const raw = line.replace(/^\s*json_rpc_url:\s*/, '').trim().replace(/^['"]|['"]$/g, '');
    return new URL(raw).searchParams.get('api-key') || '';
  } catch {
    return '';
  }
}

// Hylo is on mainnet. A Helius URL that points at devnet is rewritten to mainnet and keeps its key.
function mainnet(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (url.hostname.endsWith('helius-rpc.com')) { url.protocol = 'https:'; url.hostname = 'mainnet.helius-rpc.com'; }
  if (url.hostname === 'devnet.rpc.orbitflare.com') return null;
  return url.toString();
}
function legacyHelius() {
  if (process.env.HELIUS_RPC_URL) return mainnet(process.env.HELIUS_RPC_URL);
  const key = process.env.HELIUS_API_KEY || keyFromSolanaConfig();
  return /^[A-Za-z0-9_-]{8,128}$/.test(key) ? `https://mainnet.helius-rpc.com/?api-key=${key}` : null;
}
const nameOf = url => {
  const h = new URL(url).hostname;
  if (h.endsWith('helius-rpc.com')) return 'Helius';
  if (h.endsWith('orbitflare.com')) return `OrbitFlare ${h.split('.')[0].toUpperCase()}`;
  return h;
};

let cached = null, cachedAt = 0, fileStamp = null;
function fromFile() {
  try {
    const st = statSync(RPC_FILE);
    const body = JSON.parse(readFileSync(RPC_FILE, 'utf8'));
    fileStamp = st.mtimeMs;
    return (Array.isArray(body) ? body : body.rpcs || []).map(e => typeof e === 'string' ? { url: e } : e);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[rpc] ${RPC_FILE} could not be read${e instanceof SyntaxError ? ': it is not valid JSON' : ''}`);
    return [];
  }
}
// The RPCs, in the order they are tried: [{ name, url }].
export function endpoints() {
  let stamp = null;
  try { stamp = statSync(RPC_FILE).mtimeMs; } catch {}
  if (cached && Date.now() - cachedAt < 30_000 && stamp === fileStamp) return cached;
  const out = [], seen = new Set();
  const add = (url, name) => {
    const u = url && mainnet(url);
    if (!u || seen.has(u)) return;
    seen.add(u);
    out.push({ name: name || nameOf(u), url: u });
  };
  add(legacyHelius(), 'Helius');
  for (const u of (process.env.XS_RPC_URLS || '').split(',')) add(u.trim());
  for (const e of fromFile()) add(e?.url, e?.name);
  // Two Helius keys would both be called "Helius": number them.
  const count = {};
  for (const e of out) count[e.name] = (count[e.name] || 0) + 1;
  const n = {};
  for (const e of out) if (count[e.name] > 1) e.name = `${e.name} ${n[e.name] = (n[e.name] || 0) + 1}`;
  cached = out; cachedAt = Date.now(); fileStamp = stamp;
  return out;
}

// Rest state per URL: { until, reason, fails, ok, used }.
const health = new Map();
const state = url => { let s = health.get(url); if (!s) health.set(url, s = { until: 0, reason: null, fails: 0, ok: 0, used: 0 }); return s; };
let active = null;
function choose(url, why) {
  if (active === url) return;
  const from = active && endpoints().find(e => e.url === active);
  const to = endpoints().find(e => e.url === url);
  if (from && to) console.log(`[rpc] switched from ${from.name} to ${to.name}${why ? ` (${why})` : ''}`);
  else if (to) console.log(`[rpc] using ${to.name}`);
  active = url;
}
// The order to try: RPCs that are not resting, in list order, then the resting ones, soonest back first.
export function order() {
  const now = Date.now(), list = endpoints();
  const up = list.filter(e => state(e.url).until <= now);
  const resting = list.filter(e => state(e.url).until > now).sort((a, b) => state(a.url).until - state(b.url).until);
  return [...up, ...resting];
}
export function markDown(url, reason, ms) {
  const s = state(url);
  s.fails++;
  s.reason = reason;
  s.until = Date.now() + Math.min(ms * Math.min(4, s.fails), 30 * 60_000);
  const e = endpoints().find(x => x.url === url);
  console.log(`[rpc] ${e?.name ?? 'an RPC'} resting ${Math.round((s.until - Date.now()) / 1000)} s: ${redact(reason)}`);
}
export function markUp(url, why) {
  const s = state(url);
  s.ok++; s.used = Date.now(); s.fails = 0; s.until = 0; s.reason = null;
  choose(url, why);
}

// Is this answer the RPC failing (move on), or a real answer (return it)?
const PROVIDER_CODES = new Set([-32401, -32402, -32403, -32404, -32429, 429, 401, 403]);
function failure(status, body) {
  if (status === 429) return { reason: `HTTP 429${/credit|limit|quota|usage/i.test(body) ? ', out of credits or rate-limited' : ', rate-limited'}`, ms: /credit|quota|usage/i.test(body) ? 10 * 60_000 : 60_000 };
  if (status === 401 || status === 403) return { reason: `HTTP ${status}${/whitelist/i.test(body) ? ', IP not whitelisted' : ', key refused'}`, ms: 5 * 60_000 };
  if (status >= 500) return { reason: `HTTP ${status}`, ms: 30_000 };
  let j;
  try { j = JSON.parse(body); } catch { return status >= 400 ? { reason: `HTTP ${status}`, ms: 30_000 } : { reason: 'an answer that is not JSON', ms: 30_000 }; }
  const errs = (Array.isArray(j) ? j : [j]).map(x => x?.error).filter(Boolean);
  const bad = errs.find(e => PROVIDER_CODES.has(e.code) || /rate limit|credits|max usage|not whitelisted|invalid api key|missing api key/i.test(e.message || ''));
  if (bad) return { reason: redact(bad.message || `error ${bad.code}`), ms: /whitelist|api key/i.test(bad.message || '') ? 5 * 60_000 : 60_000 };
  if (status >= 400) return { reason: `HTTP ${status}`, ms: 30_000 };
  return null;
}

// Usage meter: every call sent to a mainnet RPC, by who asked and which method, with Helius'
// credit price (1 a call, getProgramAccounts 10: helius.dev/docs/billing/credits). A batch is
// counted call by call, as it is billed. Websocket bytes are added by liveprice.ts (2 credits per
// 0.1 MB). A summary goes to the log every 10 minutes; the admin page reads meter().
const CREDITS = { getProgramAccounts: 10 };
const usage = { since: Date.now(), calls: 0, credits: 0, failed: 0, wsBytes: 0, wsMessages: 0, by: {} as Record<string, number>, perRpc: {} as Record<string, number>, keys: {} as Record<string, number>, sample: null as string | null };
let recent = { since: Date.now(), calls: 0, credits: 0, by: {} as Record<string, number> };
function count(text, source, rpc) {
  let methods = [];
  try { const b = JSON.parse(text); methods = (Array.isArray(b) ? b : [b]).map(x => x?.method || '?'); } catch { methods = ['?']; }
  for (const m of methods) {
    const c = CREDITS[m] ?? 1, k = `${source} ${m}`;
    usage.calls++; usage.credits += c; usage.by[k] = (usage.by[k] || 0) + 1;
    recent.calls++; recent.credits += c; recent.by[k] = (recent.by[k] || 0) + 1;
  }
  usage.perRpc[rpc] = (usage.perRpc[rpc] || 0) + methods.length;
  // Which accounts the fork keeps asking mainnet for: a key asked again and again is a key the
  // fork can't keep (it doesn't exist on mainnet), so every read of it is a wasted credit.
  if (source === 'fork') {
    try {
      const b = JSON.parse(text);
      for (const x of Array.isArray(b) ? b : [b]) {
        const keys = x?.method === 'getMultipleAccounts' ? x.params?.[0] ?? [] : x?.method === 'getAccountInfo' || x?.method === 'getProgramAccounts' ? [x.params?.[0]] : [];
        for (const k of keys) if (typeof k === 'string') usage.keys[`${x.method} ${k}`] = (usage.keys[`${x.method} ${k}`] || 0) + 1;
        if (x?.method === 'getProgramAccounts') usage.sample = JSON.stringify(x).slice(0, 400);
      }
    } catch {}
  }
}
export function countWs(bytes) { usage.wsBytes += bytes; usage.wsMessages++; }
const wsCredits = () => Math.ceil(usage.wsBytes / 100_000) * 2;
export function meter() {
  const hours = Math.max(1 / 60, (Date.now() - usage.since) / 3_600_000);
  const credits = usage.credits + wsCredits();
  return { since: new Date(usage.since).toISOString(), hours: +hours.toFixed(2), calls: usage.calls, failed: usage.failed, wsMessages: usage.wsMessages, wsBytes: usage.wsBytes, credits, perDay: Math.round(credits / hours * 24), perMonth: Math.round(credits / hours * 24 * 30), by: usage.by, perRpc: usage.perRpc, topKeys: Object.entries(usage.keys).sort((a, b) => b[1] - a[1]).slice(0, 20), sample: usage.sample };
}
setInterval(() => {
  const mins = (Date.now() - recent.since) / 60_000;
  if (recent.calls) {
    const top = Object.entries(recent.by).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ${n}`).join(', ');
    const m = meter();
    console.log(`[rpc meter] last ${mins.toFixed(0)} min: ${recent.calls} calls, ${recent.credits} credits (${top}); since start about ${m.perDay.toLocaleString('en-US')} credits a day`);
  }
  recent = { since: Date.now(), calls: 0, credits: 0, by: {} };
}, 10 * 60_000).unref?.();
// The same figures in a file the admin (or a check) can read at any time: demo/out/rpc-meter.json.
const METER_FILE = join(import.meta.dirname ?? '.', 'out/rpc-meter.json');
setInterval(() => { try { writeFileSync(METER_FILE, JSON.stringify(meter(), null, 1)); } catch {} }, 60_000).unref?.();

// Send one JSON-RPC body (a single call or a batch) to the first RPC that answers.
// Returns { status, text, name }. Throws when every RPC failed. `source` names the caller for the meter.
export async function forward(text, { timeout = 20_000, source = 'backend' } = {}) {
  const list = order();
  if (!list.length) throw new Error('No mainnet RPC is set');
  const tried = [];
  for (const e of list) {
    let res, body;
    try {
      count(text, source, e.name);
      res = await fetch(e.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text, signal: AbortSignal.timeout(timeout) });
      body = await res.text();
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? 'timed out' : `unreachable (${redact(err?.message || err)})`;
      markDown(e.url, reason, 30_000);
      tried.push(`${e.name}: ${reason}`);
      continue;
    }
    const f = failure(res.status, body);
    if (f) { usage.failed++; markDown(e.url, f.reason, f.ms); tried.push(`${e.name}: ${f.reason}`); continue; }
    markUp(e.url, tried.at(-1));
    return { status: res.status, text: body, name: e.name };
  }
  throw new Error(`Every mainnet RPC failed. ${tried.join('; ')}`);
}

// A read from mainnet through the list.
export async function heliusRpc(method, params = [], source = 'backend') {
  if (!READS.has(method)) throw new Error('Mainnet reads only here');
  let got;
  try { got = await forward(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), { source }); } catch (e) { throw new Error(`${method} failed: ${redact(e.message || e)}`); }
  let body;
  try { body = JSON.parse(got.text); } catch { throw new Error(`${method} returned HTTP ${got.status}`); }
  if (body.error) throw new Error(`${method}: ${redact(body.error.message || 'refused')}`);
  return body.result;
}
export const rpcRead = heliusRpc;

// The URL to use right now: the first RPC that is not resting. Kept for callers that need one URL.
export function heliusUrl() { return order()[0]?.url ?? null; }

// What the admin may see: names and state, never a URL or a key.
export function rpcStatus() {
  const now = Date.now();
  return endpoints().map(e => {
    const s = state(e.url);
    return { name: e.name, host: new URL(e.url).hostname, active: e.url === active, resting: s.until > now, back: s.until > now ? new Date(s.until).toISOString() : null, reason: s.reason, lastOk: s.used ? new Date(s.used).toISOString() : null };
  });
}

let redacting = false;
export function redact(value) {
  let out = String(value ?? '');
  let list = cached;
  if (!list && !redacting) { redacting = true; try { list = endpoints(); } finally { redacting = false; } }
  for (const e of list || []) {
    try {
      const u = new URL(e.url);
      for (const [k, v] of u.searchParams) if (v && /key|token/i.test(k)) out = out.split(v).join('[key]');
    } catch {}
  }
  const legacy = legacyHelius();
  if (legacy) { const k = new URL(legacy).searchParams.get('api-key'); if (k) out = out.split(k).join('[key]'); }
  return out.replace(/(api[-_]?key=)[^&\s'"]+/gi, '$1[key]').replace(/ORBIT-[A-Z0-9]+-\d+-\d+/g, '[key]');
}
