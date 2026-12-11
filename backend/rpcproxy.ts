// The fork's door to mainnet (research/01 §67). Surfpool copies mainnet accounts from one URL,
// fixed when it starts. That URL is this proxy on 127.0.0.1, which sends each read to the first
// mainnet RPC that answers (demo/helius.ts), so the fork keeps copying when Helius runs out or
// goes down. Writes (send…, requestAirdrop) are refused here: nothing reaches mainnet.
import { createServer } from 'node:http';
import { WRITES, forward, heliusRpc, redact } from '../demo/helius.ts';

// Surfpool passes every getProgramAccounts to mainnet, to merge mainnet's accounts with its own.
// For a program that is not on mainnet (ours, deployed only on the fork) mainnet's answer is always
// empty, and each ask costs 10 credits: the keeper's snapshot asked about 75 times a minute
// (research/09 §51). Whether a program is on mainnet is asked once (1 credit) and remembered; for
// one that isn't, the proxy answers the empty list itself and surfpool adds the fork's own accounts.
const onMainnet = new Map<string, Promise<boolean>>();
function programOnMainnet(id: string) {
  let p = onMainnet.get(id);
  if (!p) {
    p = heliusRpc('getAccountInfo', [id, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }], 'fork-check')
      .then(r => !!r?.value)
      .catch(() => { onMainnet.delete(id); return true; });   // unsure: ask mainnet as before
    onMainnet.set(id, p);
  }
  return p;
}
export const proxyStats = { localAnswers: 0 };
async function localAnswer(body) {
  if (Array.isArray(body) || body?.method !== 'getProgramAccounts') return null;
  const [id, opts] = body.params ?? [];
  if (typeof id !== 'string' || opts?.withContext) return null;
  if (await programOnMainnet(id)) return null;
  proxyStats.localAnswers++;
  return JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result: [] });
}

export const PROXY_PORT = Number(process.env.XS_RPC_PROXY_PORT || 8896);
let server = null;

const methodsOf = body => (Array.isArray(body) ? body : [body]).map(x => x?.method).filter(Boolean);

export function startProxy() {
  if (server) return Promise.resolve(`http://127.0.0.1:${PROXY_PORT}`);
  server = createServer(async (req, res) => {
    const reply = (status, text) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(text); };
    if (req.method === 'GET') return reply(200, '{"ok":true}');
    if (req.method !== 'POST') return reply(405, '{"error":"POST only"}');
    let text = '';
    for await (const chunk of req) { text += chunk; if (text.length > 4_000_000) return reply(413, '{"error":"too large"}'); }
    let body;
    try { body = JSON.parse(text); } catch { return reply(400, '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}'); }
    if (methodsOf(body).some(m => WRITES.test(m))) {
      const deny = x => ({ jsonrpc: '2.0', id: x?.id ?? null, error: { code: -32601, message: 'Writes to mainnet are refused by this fork' } });
      return reply(200, JSON.stringify(Array.isArray(body) ? body.map(deny) : deny(body)));
    }
    try {
      const local = await localAnswer(body);
      if (local) return reply(200, local);
      const got = await forward(text, { timeout: 30_000, source: 'fork' });
      reply(got.status, got.text);
    } catch (e) {
      console.error('[rpc proxy]', redact(e.message || e));
      reply(503, JSON.stringify({ jsonrpc: '2.0', id: Array.isArray(body) ? null : body?.id ?? null, error: { code: -32000, message: 'No mainnet RPC answered' } }));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', e => { server = null; reject(e); });
    server.listen(PROXY_PORT, '127.0.0.1', () => resolve(`http://127.0.0.1:${PROXY_PORT}`));
  });
}
export function stopProxy() { if (server) { server.close(); server = null; } }
