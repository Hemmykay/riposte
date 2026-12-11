// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Dependency-free Solana client for the surfpool demo: base58, ed25519 keys,
// program addresses, legacy transactions, JSON-RPC and surfpool cheatcodes.
// Node 18+. Nothing here talks to mainnet; the RPC is the local surfpool fork.
import { createHash, createPrivateKey, createPublicKey, sign as edSign, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

export const RPC = process.env.SURFPOOL_RPC || 'http://127.0.0.1:8899';
export const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- base58 ----------
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58enc(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}
export function b58dec(str, len = 32) {
  let n = 0n;
  for (const c of str) { const i = ALPHA.indexOf(c); if (i < 0) throw new Error('bad base58: ' + str); n = n * 58n + BigInt(i); }
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  if (n !== 0n) throw new Error('base58 value longer than ' + len + ' bytes');
  return out;
}
export const pk = s => (typeof s === 'string' ? b58dec(s) : s);
export const addr = k => (typeof k === 'string' ? k : b58enc(k));

// ---------- keys (ed25519 through node:crypto) ----------
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
export function keypairFromSeed(seed) {
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
  const pub = new Uint8Array(createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32));
  return { priv, pub, address: b58enc(pub) };
}
// Solana CLI keypair file: JSON array of 64 bytes (32-byte seed, then the public key).
// Demo keys only. They are created on first use, never printed, and git-ignored.
export function loadOrCreateKeypair(path) {
  if (existsSync(path)) return keypairFromSeed(Uint8Array.from(JSON.parse(readFileSync(path))).subarray(0, 32));
  mkdirSync(dirname(path), { recursive: true });
  const seed = randomBytes(32);
  const kp = keypairFromSeed(seed);
  writeFileSync(path, JSON.stringify([...seed, ...kp.pub]));
  chmodSync(path, 0o600);
  return kp;
}

// ---------- program addresses ----------
const P = 2n ** 255n - 19n;
const mod = a => ((a % P) + P) % P;
function powm(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; } return r; }
const D = mod(-121665n * powm(121666n, P - 2n));
export function isOnCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  y &= (1n << 255n) - 1n;
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const x2 = (mod(y2 - 1n) * powm(mod(D * y2 + 1n), P - 2n)) % P;
  return x2 === 0n || powm(x2, (P - 1n) / 2n) === 1n;
}
export function findPda(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256');
    for (const s of seeds) h.update(typeof s === 'string' ? Buffer.from(s) : s);
    h.update(Buffer.from([bump])); h.update(pk(programId)); h.update('ProgramDerivedAddress');
    const out = new Uint8Array(h.digest());
    if (!isOnCurve(out)) return [out, bump];
  }
  throw new Error('no program address found');
}
export const SYSTEM = new Uint8Array(32);
export const TOKEN = b58dec('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM = b58dec('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const COMPUTE_BUDGET = b58dec('ComputeBudget111111111111111111111111111111');
export const CLOCK = b58dec('SysvarC1ock11111111111111111111111111111111');
export const ata = (owner, mint) => findPda([pk(owner), TOKEN, pk(mint)], ATA_PROGRAM)[0];

// ---------- little-endian helpers ----------
export const u64le = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
export const i64le = v => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
export const u32le = v => { const b = Buffer.alloc(4); b.writeUInt32LE(Number(v)); return b; };
export const i16le = v => { const b = Buffer.alloc(2); b.writeInt16LE(Number(v)); return b; };

// ---------- transactions (legacy format) ----------
function shortvec(n) { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); break; } } return out; }
export const computeLimitIx = units => ({ programId: COMPUTE_BUDGET, keys: [], data: Buffer.concat([Buffer.from([2]), u32le(units)]) });
export function buildTx({ payer, instructions, blockhash, signers = [] }) {
  const metas = new Map();
  const add = (key, signer, writable) => {
    const a = b58enc(key);
    const m = metas.get(a) || { key, a, signer: false, writable: false };
    m.signer ||= signer; m.writable ||= writable; metas.set(a, m);
  };
  add(payer.pub, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) add(pk(k.pubkey), !!k.isSigner, !!k.isWritable);
    add(pk(ix.programId), false, false);
  }
  const rank = m => (m.signer ? 0 : 2) + (m.writable ? 0 : 1);
  const all = [...metas.values()];
  const ordered = [all[0], ...all.slice(1).sort((x, y) => rank(x) - rank(y))];
  const index = new Map(ordered.map((m, i) => [m.a, i]));
  const nSig = ordered.filter(m => m.signer).length;
  const nRoSig = ordered.filter(m => m.signer && !m.writable).length;
  const nRoUnsig = ordered.filter(m => !m.signer && !m.writable).length;
  const parts = [Buffer.from([nSig, nRoSig, nRoUnsig]), Buffer.from(shortvec(ordered.length)), ...ordered.map(m => Buffer.from(m.key)), Buffer.from(b58dec(blockhash)), Buffer.from(shortvec(instructions.length))];
  for (const ix of instructions) {
    parts.push(Buffer.from([index.get(b58enc(pk(ix.programId)))]), Buffer.from(shortvec(ix.keys.length)), Buffer.from(ix.keys.map(k => index.get(b58enc(pk(k.pubkey))))), Buffer.from(shortvec(ix.data.length)), Buffer.from(ix.data));
  }
  const message = Buffer.concat(parts);
  const byAddr = new Map([payer, ...signers].map(s => [s.address, s]));
  const sigs = ordered.filter(m => m.signer).map(m => {
    const s = byAddr.get(m.a);
    if (!s) throw new Error('missing signer for ' + m.a);
    return edSign(null, message, s.priv);
  });
  const tx = Buffer.concat([Buffer.from(shortvec(sigs.length)), ...sigs, message]);
  if (tx.length > 1232) throw new Error('transaction too large: ' + tx.length + ' bytes');
  return tx;
}

// ---------- JSON-RPC ----------
const redactText = t => t.replace(/([?&](?:api[-_]?key|key|token)=)[^&\s"']+/gi, '$1REDACTED').replace(/(https?:\/\/[^\s"']*?)\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '$1/REDACTED');
export const redact = v => v == null ? v : typeof v === 'string' ? redactText(v) : JSON.parse(redactText(JSON.stringify(v)));
export async function rpc(method, params = [], url = RPC) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await res.json();
  // A fork's upstream errors can quote its RPC URL, API key included: never let that reach a log.
  if (j.error) throw Object.assign(new Error(`${method}: ${redact(j.error.message)}`), { data: redact(j.error.data), code: j.error.code });
  return j.result;
}
export async function getAccount(address) {
  const r = await rpc('getAccountInfo', [addr(address), { encoding: 'base64', commitment: 'processed' }]);
  if (!r.value) return null;
  return { ...r.value, data: Buffer.from(r.value.data[0], 'base64') };
}
export async function tokenBalance(tokenAccount) {
  const a = await getAccount(tokenAccount);
  return a ? a.data.readBigUInt64LE(64) : 0n;
}
export async function mintSupply(mint) { return (await getAccount(mint)).data.readBigUInt64LE(36); }
export async function clock() {
  const d = (await getAccount(CLOCK)).data;
  return { slot: d.readBigUInt64LE(0), epoch: d.readBigUInt64LE(16), unix: d.readBigInt64LE(32) };
}

// Sends instructions and waits for the result. Never throws on a program error:
// returns { ok, err, logs, units } so the demo can show refusals too.
export async function sendIxs(payer, instructions, { signers = [], units = 400_000, label = '' } = {}) {
  const { value: { blockhash } } = await rpc('getLatestBlockhash', [{ commitment: 'processed' }]);
  const tx = buildTx({ payer, instructions: [computeLimitIx(units), ...instructions], blockhash, signers });
  let sig;
  try {
    sig = await rpc('sendTransaction', [tx.toString('base64'), { encoding: 'base64', skipPreflight: false, preflightCommitment: 'processed' }]);
  } catch (e) {
    return { ok: false, label, err: e.data?.err ?? e.message, logs: e.data?.logs ?? [], units: e.data?.unitsConsumed };
  }
  let status = null;
  for (let i = 0; i < 150 && !status; i++) {
    status = (await rpc('getSignatureStatuses', [[sig], { searchTransactionHistory: true }])).value[0];
    if (!status) await sleep(100);
  }
  if (!status) return { ok: false, label, sig, err: 'not confirmed after 15 s', logs: [] };
  let info = null;
  for (let i = 0; i < 30 && !info; i++) {
    info = await rpc('getTransaction', [sig, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]).catch(() => null);
    if (!info) await sleep(100);
  }
  return { ok: !status.err, label, sig, err: status.err, logs: info?.meta?.logMessages ?? [], units: info?.meta?.computeUnitsConsumed };
}
// Runs instructions without committing anything (used to read a quote from the program's logs).
export async function simulateIxs(payer, instructions, { signers = [], units = 400_000 } = {}) {
  const { value: { blockhash } } = await rpc('getLatestBlockhash', [{ commitment: 'processed' }]);
  const tx = buildTx({ payer, instructions: [computeLimitIx(units), ...instructions], blockhash, signers });
  const r = await rpc('simulateTransaction', [tx.toString('base64'), { encoding: 'base64', sigVerify: false, commitment: 'processed' }]);
  return { ok: !r.value.err, err: r.value.err, logs: r.value.logs ?? [], units: r.value.unitsConsumed };
}

// ---------- surfpool cheatcodes (local fork only) ----------
export const setLamports = (address, lamports) => rpc('surfnet_setAccount', [addr(address), { lamports }]);
export const setAccountData = (address, data) => rpc('surfnet_setAccount', [addr(address), { data: Buffer.from(data).toString('hex') }]);
export const setTokenBalance = (owner, mint, amount) => rpc('surfnet_setTokenAccount', [addr(owner), addr(mint), { amount: Number(amount), state: 'initialized' }, addr(TOKEN)]);
export const timeTravelTo = unixSeconds => rpc('surfnet_timeTravel', [{ absoluteTimestamp: Number(unixSeconds) * 1000 }]);

// ---------- Anchor IDL helpers ----------
export function ixFromIdl(idl, programId, name, accounts, args = Buffer.alloc(0)) {
  const ix = idl.instructions.find(i => i.name === name);
  if (!ix) throw new Error('no instruction ' + name);
  const keys = ix.accounts.map(a => {
    const k = accounts[a.name];
    if (!k) throw new Error(`missing account ${a.name} for ${name}`);
    return { pubkey: pk(k), isSigner: !!a.signer, isWritable: !!a.writable };
  });
  return { programId: pk(programId), keys, data: Buffer.concat([Buffer.from(ix.discriminator), args]) };
}
export function errorName(idl, err) {
  const code = err?.InstructionError?.[1]?.Custom;
  if (code === undefined) return typeof err === 'string' ? err : JSON.stringify(err);
  const e = (idl.errors || []).find(x => x.code === code);
  return e ? `${e.name} (${code})${e.msg ? ': ' + e.msg : ''}` : `custom error ${code}`;
}
