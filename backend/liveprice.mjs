// The live SOL price for the fork. The fork's copy of Pyth's SOL/USD account never updates by
// itself, so this reads the same account on mainnet (the one Hylo's program reads there) and
// the keeper writes its price and confidence onto the fork every two seconds.
//
//   stream   a websocket to the first mainnet RPC that is up (Helius, then the others on the list,
//            research/01 §67), accountSubscribe on that account: an update as Pyth posts one
//   backup   a plain read of the account every 3 s through the same list, only while the stream is quiet
//
// Nothing here calls Hylo, and nothing is sent to mainnet. The keys never leave this process and
// are redacted from every message.
import { heliusRpc, markDown, order, redact } from '../demo/helius.mjs';
import { decodeOracle } from '../demo/hylo.mjs';
import { addr } from '../demo/lib.mjs';

export const feed = {
  account: null, source: null, price: null, conf: null, publishTime: null, slot: null,
  at: 0, updates: 0, error: null, connected: false,
};
const listeners = new Set();
export const onPrice = fn => { listeners.add(fn); return () => listeners.delete(fn); };

let ws = null, retry = 0, pollTimer = null, watchTimer = null, running = false, subId = null;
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
  };
  ws.onmessage = ev => {
    let m;
    try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
    if (m.id === 1) {
      if (m.error) { feed.error = redact(m.error.message || 'subscription refused'); markDown(url, feed.error, 5 * 60_000); try { ws.close(); } catch {} }
      else { subId = m.result; feed.connected = true; subscribed = true; }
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
  ws.onclose = () => { if (!subscribed) markDown(url, 'websocket closed before subscribing', 60_000); feed.connected = false; subId = null; ws = null; schedule(); };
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
      const r = await heliusRpc('getAccountInfo', [feed.account, { encoding: 'base64', commitment: 'confirmed' }]);
      if (r?.value?.data) take(r.value.data[0], 'backup', r.context?.slot);
    } catch (e) { feed.error = redact(e.message); }
  }
}

// USDC/USD from mainnet's Pyth account, read every 15 s (USDC moves slowly). The fork's copy is
// rewritten at this price before each transaction, as the SOL price is (research/01 §53).
export const usdc = { account: null, price: null, conf: null, publishTime: null, at: 0, error: null };
let usdcTimer = null;
async function pollUsdc() {
  try {
    const r = await heliusRpc('getAccountInfo', [usdc.account, { encoding: 'base64', commitment: 'confirmed' }]);
    const o = decodeOracle(Buffer.from(r.value.data[0], 'base64'));
    if (o.price > 0 && Number.isFinite(o.price)) Object.assign(usdc, { price: o.price, conf: o.conf, publishTime: Number(o.publishTime), at: Date.now(), error: null });
  } catch (e) { usdc.error = redact(e.message); }
}
export function startUsdc(account) {
  stopUsdc();
  usdc.account = addr(account);
  pollUsdc().catch(() => {});
  usdcTimer = setInterval(() => { pollUsdc().catch(() => {}); }, 15_000);
}
export function stopUsdc() { clearInterval(usdcTimer); usdcTimer = null; }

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
