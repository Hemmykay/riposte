// Transactions as the backend handles them: it compiles the message and hands it out
// unsigned, the wallet signs it, and the backend checks that signature before sending.
// Legacy messages carry the program's own instructions. Version-0 messages (with address
// lookup tables) are used when Jupiter's swap sits in front of a deposit.
import { createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto';
import * as L from '../demo/lib.ts';

const shortvec = n => { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); break; } } return Buffer.from(out); };
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
export const MAX_TX_BYTES = 1232;

export function verifySignature(pub, message, signature) {
  try { return edVerify(null, message, createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(L.pk(pub))]), format: 'der', type: 'spki' }), signature); }
  catch { return false; }
}
export const signBytes = (kp, bytes) => edSign(null, bytes, kp.priv);

// tables: [{ key, addresses: [base58, ...] }] turns the message into version 0.
// Returns the message bytes and the addresses that must sign, fee payer first.
export function compileMessage({ payer, instructions, blockhash, tables = null }) {
  const metas = new Map();
  const add = (key, signer, writable, program) => {
    const a = L.b58enc(key);
    const m = metas.get(a) || { key, a, signer: false, writable: false, program: false };
    m.signer ||= signer; m.writable ||= writable; m.program ||= program; metas.set(a, m);
  };
  add(L.pk(payer), true, true, false);
  for (const ix of instructions) {
    for (const k of ix.keys) add(L.pk(k.pubkey), !!k.isSigner, !!k.isWritable, false);
    add(L.pk(ix.programId), false, false, true);
  }
  const all = [...metas.values()];
  // An account that neither signs nor is called as a program can be read from a lookup table.
  const lookups = [], moved = new Set();
  for (const t of tables || []) {
    const at = new Map<string, number>(t.addresses.map((a: string, i: number) => [a, i]));
    const entry = { key: L.pk(t.key), w: [], r: [] };
    for (const m of all.slice(1)) {
      const i = at.get(m.a);
      if (i === undefined || i > 255 || m.signer || m.program || moved.has(m.a)) continue;
      moved.add(m.a);
      (m.writable ? entry.w : entry.r).push({ m, i });
    }
    if (entry.w.length + entry.r.length) lookups.push(entry);
  }
  const rank = m => (m.signer ? 0 : 2) + (m.writable ? 0 : 1);
  const statics = [all[0], ...all.slice(1).filter(m => !moved.has(m.a)).sort((x, y) => rank(x) - rank(y))];
  const ordered = [...statics, ...lookups.flatMap(l => l.w.map(x => x.m)), ...lookups.flatMap(l => l.r.map(x => x.m))];
  if (ordered.length > 256) throw new Error('too many accounts in one transaction');
  const index = new Map(ordered.map((m, i) => [m.a, i]));
  const signers = statics.filter(m => m.signer);
  const parts = [];
  if (tables) parts.push(Buffer.from([0x80]));
  parts.push(
    Buffer.from([signers.length, signers.filter(m => !m.writable).length, statics.filter(m => !m.signer && !m.writable).length]),
    shortvec(statics.length), ...statics.map(m => Buffer.from(m.key)), Buffer.from(L.b58dec(blockhash)), shortvec(instructions.length));
  for (const ix of instructions) {
    parts.push(Buffer.from([index.get(L.b58enc(L.pk(ix.programId)))]), shortvec(ix.keys.length),
      Buffer.from(ix.keys.map(k => index.get(L.b58enc(L.pk(k.pubkey))))), shortvec(ix.data.length), Buffer.from(ix.data));
  }
  if (tables) {
    parts.push(shortvec(lookups.length));
    for (const l of lookups) parts.push(Buffer.from(l.key), shortvec(l.w.length), Buffer.from(l.w.map(x => x.i)), shortvec(l.r.length), Buffer.from(l.r.map(x => x.i)));
  }
  const message = Buffer.concat(parts);
  const size = 1 + 64 * signers.length + message.length;
  return { message, signers: signers.map(m => m.a), size };
}

export const wireTx = (message, signatures) => Buffer.concat([shortvec(signatures.length), ...signatures.map(s => Buffer.from(s)), message]);
export const unsignedWire = (message, nSigners = 1) => wireTx(message, Array.from({ length: nSigners }, () => Buffer.alloc(64)));

export const latestBlockhash = async () => (await L.rpc('getLatestBlockhash', [{ commitment: 'processed' }])).value.blockhash;

// Runs a message without committing it, signatures unchecked: the program's own verdict before anyone signs.
export async function simulateMessage(message, nSigners = 1) {
  const r = await L.rpc('simulateTransaction', [unsignedWire(message, nSigners).toString('base64'), { encoding: 'base64', sigVerify: false, commitment: 'processed' }]);
  return { ok: !r.value.err, err: r.value.err, logs: r.value.logs ?? [], units: r.value.unitsConsumed };
}

// Sends a signed transaction and waits for it. Never throws on a program error.
export async function sendWire(wire) {
  let sig;
  try {
    sig = await L.rpc('sendTransaction', [wire.toString('base64'), { encoding: 'base64', skipPreflight: false, preflightCommitment: 'processed' }]);
  } catch (e) {
    return { ok: false, err: e.data?.err ?? e.message, logs: e.data?.logs ?? [], units: e.data?.unitsConsumed };
  }
  let status = null;
  for (let i = 0; i < 150 && !status; i++) {
    status = (await L.rpc('getSignatureStatuses', [[sig], { searchTransactionHistory: true }])).value[0];
    if (!status) await L.sleep(100);
  }
  if (!status) return { ok: false, sig, err: 'not confirmed after 15 s', logs: [] };
  let info = null;
  for (let i = 0; i < 30 && !info; i++) {
    info = await L.rpc('getTransaction', [sig, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]).catch(() => null);
    if (!info) await L.sleep(100);
  }
  return { ok: !status.err, sig, err: status.err, logs: info?.meta?.logMessages ?? [], units: info?.meta?.computeUnitsConsumed };
}

export const signatureKnown = async sig => !!(await L.rpc('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]).catch(() => ({ value: [null] }))).value[0];

// Several accounts in one call.
// The fork asks mainnet for any account it does not hold, every single time (0.6 to 2 seconds,
// and the public RPC drops some of those requests). So an account found missing is not asked
// for again until something could have created it: a transaction sent through this backend or
// a fork control (both call forgetMissing), or five minutes.
const missing = new Map();
const MISSING_FOR = 300_000;
export const forgetMissing = () => missing.clear();
const remoteHiccup = e => e?.code === -32603 || /fetch accounts from remote|error sending request/i.test(String(e?.data ?? '') + String(e?.message ?? ''));
export async function getMany(keys, { fresh = false } = {}) {
  const addrs = keys.map(L.addr), out = new Array(keys.length).fill(null), now = Date.now();
  const ask = [];
  addrs.forEach((a, i) => { if (fresh || !(missing.get(a) > now)) ask.push(i); });
  for (let i = 0; i < ask.length; i += 100) {
    const part = ask.slice(i, i + 100);
    let r = null;
    for (let attempt = 0; !r; attempt++) {
      try { r = await L.rpc('getMultipleAccounts', [part.map(j => addrs[j]), { encoding: 'base64', commitment: 'processed' }]); }
      catch (e) { if (attempt >= 2 || !remoteHiccup(e)) throw e; await L.sleep(200 * (attempt + 1)); }
    }
    r.value.forEach((v, k) => {
      const j = part[k];
      if (v) { out[j] = { ...v, data: Buffer.from(v.data[0], 'base64') }; missing.delete(addrs[j]); }
      else missing.set(addrs[j], now + MISSING_FOR);
    });
  }
  return out;
}

// The addresses inside an address lookup table account (56-byte header, then 32 bytes each).
export async function readLookupTable(address) {
  const a = await L.getAccount(address);
  if (!a || a.data.length < 56) return null;
  const addresses = [];
  for (let o = 56; o + 32 <= a.data.length; o += 32) addresses.push(L.b58enc(a.data.subarray(o, o + 32)));
  return { key: L.pk(address), addresses };
}
