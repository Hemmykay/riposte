// The live SOL price for the fork. The fork's copy of Pyth's SOL/USD account never updates by
// itself, so this reads the same account on mainnet (the one Hylo's program reads there) and
// the keeper writes its price and confidence onto the fork every two seconds.
//
//   stream   a websocket to the first mainnet RPC that is up (Helius, then the others on the list,
//            research/01 §67), accountSubscribe on that account: an update as Pyth posts one
//   backup   a plain read of the account every 3 s through the same list, only while the stream is quiet
//
// USDC/USD rides the same websocket (a second subscription), so it costs streamed bytes, not a
// credit a read (research/09 §51). It is read directly only when the stream has said nothing for a minute.
//
// Nothing here calls Hylo, and nothing is sent to mainnet. The keys never leave this process and
// are redacted from every message.
import { countWs, heliusRpc, markDown, order, redact } from '../demo/helius.ts';
import { decodeOracle } from '../demo/hylo.ts';
import { addr } from '../demo/lib.ts';

export const feed = {
  account: null, source: null, price: null, conf: null, publishTime: null, slot: null,
  at: 0, updates: 0, error: null, connected: false,
};
const listeners = new Set<(feed: any) => void>();
export const onPrice = fn => { listeners.add(fn); return () => listeners.delete(fn); };

let ws = null, retry = 0, pollTimer = null, watchTimer = null, running = false, subId = null, usdcSub = null;
const QUIET_MS = 8_000;          // no stream update for this long: start the backup reads
const POLL_MS = 3_000;

function take(data, source, slot) {
  let o;
  try { o = decodeOracle(Buffer.from(data, 'base64')); } catch { return; }
  if (!(o.price > 0) || !Number.isFinite(o.price)) return;
  const publishTime = Number(o.publishTime);
  if (feed.publishTime && publishTime < feed.publishTime) return;           // never go back in time
  Object.assign(feed, { source, price: o.price, conf: o.conf, publishTime, slot: slot ?? null, at: Date.now(), error: null });
  feed.updates++;
  for (const fn of listeners) { try { fn(feed); } catch (e) { console.error('[live price]', e.message); } }
}

function connect() {
  if (!running) return;
  const url = order()[0]?.url;
  if (!url) { feed.error = 'No mainnet RPC is set, so there is no live price'; return; }
  let subscribed = false;
  try { ws = new WebSocket(url.replace(/^http/, 'ws')); } catch (e) { feed.error = redact(e.message); markDown(url, 'websocket did not open', 60_000); return schedule(); }
  ws.onopen = () => {
    retry = 0;
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'accountSubscribe', params: [feed.account, { encoding: 'base64', commitment: 'confirmed' }] }));
    subscribeUsdc();
    subscribeSupply();
  };
  ws.onmessage = ev => {
    let m;
    const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
    countWs(Buffer.byteLength(text));
    try { m = JSON.parse(text); } catch { return; }
    if (m.id === 1) {
      if (m.error) { feed.error = redact(m.error.message || 'subscription refused'); markDown(url, feed.error, 5 * 60_000); try { ws.close(); } catch {} }
      else { subId = m.result; feed.connected = true; subscribed = true; }
      return;
    }
    if (m.id === 2) { if (!m.error) usdcSub = m.result; return; }
    if (m.id === 3) { if (!m.error) { supplySub = m.result; console.log('[flow] streaming xSOL supply'); } else { supply.error = redact(m.error.message || 'subscription refused'); console.error('[flow] xSOL supply stream refused:', supply.error); } return; }
    if (m.method === 'accountNotification' && supplySub !== null && m.params?.subscription === supplySub) {
      const v = m.params.result?.value;
      takeSupply(Array.isArray(v?.data) ? v.data[0] : v?.data, m.params.result?.context?.slot);
      return;
    }
    if (m.method === 'accountNotification' && usdcSub !== null && m.params?.subscription === usdcSub) {
      const v = m.params.result?.value;
      takeUsdc(Array.isArray(v?.data) ? v.data[0] : v?.data);
      return;
    }
    if (m.method === 'accountNotification' && m.params?.subscription === subId) {
      const v = m.params.result?.value;
      take(Array.isArray(v?.data) ? v.data[0] : v?.data, 'stream', m.params.result?.context?.slot);
    }
  };
  ws.onerror = () => { feed.error = 'The live price stream dropped'; };
  // A socket that closed before it subscribed means this RPC is not serving us: rest it, so the
  // next try goes to the next RPC on the list.
  ws.onclose = () => { if (!subscribed) markDown(url, 'websocket closed before subscribing', 60_000); feed.connected = false; subId = null; usdcSub = null; supplySub = null; ws = null; schedule(); };
}
function schedule() {
  if (!running) return;
  const wait = Math.min(30_000, 1_000 * 2 ** retry++);
  setTimeout(connect, wait);
}
async function poll() {
  if (!running) return;
  if (Date.now() - feed.at > QUIET_MS) {
    try {
      const r = await heliusRpc('getAccountInfo', [feed.account, { encoding: 'base64', commitment: 'confirmed' }], 'sol-backup');
      if (r?.value?.data) take(r.value.data[0], 'backup', r.context?.slot);
    } catch (e) { feed.error = redact(e.message); }
  }
}

// USDC/USD from mainnet's Pyth account: pushed on the websocket above, read directly once at start
// and again only if the stream has been quiet for a minute. The fork's copy is rewritten at this
// price before each transaction, as the SOL price is (research/01 §53).
export const usdc = { account: null, price: null, conf: null, publishTime: null, at: 0, error: null };
let usdcTimer = null;
const USDC_QUIET_MS = 60_000;
function takeUsdc(data) {
  try {
    const o = decodeOracle(Buffer.from(data, 'base64'));
    if (!(o.price > 0) || !Number.isFinite(o.price)) return;
    if (usdc.publishTime && Number(o.publishTime) < usdc.publishTime) return;
    Object.assign(usdc, { price: o.price, conf: o.conf, publishTime: Number(o.publishTime), at: Date.now(), error: null });
  } catch {}
}
function subscribeUsdc() {
  if (!usdc.account || !ws || ws.readyState !== 1 || usdcSub !== null) return;
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'accountSubscribe', params: [usdc.account, { encoding: 'base64', commitment: 'confirmed' }] }));
}
async function pollUsdc() {
  try {
    const r = await heliusRpc('getAccountInfo', [usdc.account, { encoding: 'base64', commitment: 'confirmed' }], 'usdc-price');
    takeUsdc(r.value.data[0]);
  } catch (e) { usdc.error = redact(e.message); }
}
export function startUsdc(account) {
  stopUsdc();
  usdc.account = addr(account);
  usdcSub = null;
  pollUsdc().catch(() => {});
  subscribeUsdc();
  usdcTimer = setInterval(() => {
    subscribeUsdc();
    if (Date.now() - usdc.at > USDC_QUIET_MS) pollUsdc().catch(() => {});
  }, 15_000);
}
export function stopUsdc() { clearInterval(usdcTimer); usdcTimer = null; }

// xSOL's supply on mainnet, on the same websocket (research/01 §132): it changes only when someone
// mints or redeems xSOL on Hylo, or swaps hyUSD and xSOL there. Each change is one slot's net flow,
// people buying xSOL (up) or selling it (down) at Hylo's own price: the natural flow our routes could
// take, if they were offered where those people trade. Read directly once at the start, then streamed.
// A slot with both a mint and a redemption shows only their difference, so this counts low.
export const supply = { mint: null, atoms: null, slot: null, at: 0, changes: 0, error: null };
const supplyListeners = new Set<(delta: number, s: any) => void>();
export const onSupply = fn => { supplyListeners.add(fn); return () => supplyListeners.delete(fn); };
let supplySub = null;
function takeSupply(data, slot) {
  try {
    const b = Buffer.from(data, 'base64');
    if (b.length < 44) return;
    const atoms = b.readBigUInt64LE(36), prev = supply.atoms;
    if (prev !== null && slot != null && supply.slot != null && slot <= supply.slot) return;
    Object.assign(supply, { atoms, slot: slot ?? supply.slot, at: Date.now(), error: null });
    if (prev === null || atoms === prev) return;
    supply.changes++;
    const delta = Number(atoms - prev) / 1e6;
    for (const fn of supplyListeners) { try { fn(delta, supply); } catch (e) { console.error('[xsol flow]', e.message); } }
  } catch {}
}
function subscribeSupply() {
  if (!supply.mint || !ws || ws.readyState !== 1 || supplySub !== null) return;
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'accountSubscribe', params: [supply.mint, { encoding: 'base64', commitment: 'confirmed' }] }));
}
export async function startSupply(mint) {
  supply.mint = addr(mint);
  supplySub = null;
  try {
    const r = await heliusRpc('getAccountInfo', [supply.mint, { encoding: 'base64', commitment: 'confirmed' }], 'xsol-supply');
    if (r?.value?.data) takeSupply(r.value.data[0], r.context?.slot);
  } catch (e) { supply.error = redact(e.message); }
  subscribeSupply();
}

export function start(account) {
  stop();
  running = true;
  Object.assign(feed, { account: addr(account), source: null, price: null, conf: null, publishTime: null, slot: null, at: 0, updates: 0, error: null, connected: false });
  connect();
  pollTimer = setInterval(() => { poll().catch(() => {}); }, POLL_MS);
  poll().catch(() => {});
}
export function stop() {
  running = false;
  clearInterval(pollTimer); clearInterval(watchTimer);
  pollTimer = watchTimer = null;
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} ws = null; }
  feed.connected = false;
}
