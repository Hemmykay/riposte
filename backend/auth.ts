// Admin sign-in. The admin proves who they are by signing a one-time message with the pool's
// admin wallet; the backend checks the signature and that the wallet really is the admin on
// chain, then hands out a session for the settings kept in Postgres. Settings kept on chain
// need no session: the program itself refuses a transaction the admin did not sign.
import { createHash, randomBytes } from 'node:crypto';
import * as C from './chain.ts';
import * as S from './solana.ts';
import * as db from './db.ts';
import { R } from './runtime.ts';

export class AuthError extends Error {}
const hash = token => createHash('sha256').update(token).digest('hex');

// Before the pool exists there is no admin on chain: only the wallet that will create it may sign in.
async function mustBeAdmin(wallet) {
  const pool = await C.readPool();
  if (wallet !== (pool ? pool.admin : (R as any).firstAdmin)) throw new C.UserError("Only the pool's admin wallet can sign in here");
}
export async function challenge(wallet) {
  C.parseAddress(wallet, 'wallet address');
  const message = `Admin sign-in\nwallet: ${wallet}\nnonce: ${randomBytes(16).toString('hex')}\nissued: ${new Date().toISOString()}`;
  return { id: await db.insertChallenge(wallet, message), message };
}
export async function signIn(id, signature) {
  const c = /^\d+$/.test(String(id)) ? await db.takeChallenge(String(id)) : null;
  if (!c) throw new C.UserError('That sign-in request expired. Try again.');
  const sig = Buffer.from(String(signature || ''), 'base64');
  if (sig.length !== 64 || !S.verifySignature(c.wallet, Buffer.from(c.message, 'utf8'), sig)) throw new C.UserError('That signature is not from the wallet');
  await mustBeAdmin(c.wallet);
  const token = randomBytes(32).toString('hex');
  await db.dropSessions();
  await db.insertSession(hash(token), c.wallet);
  return { ok: true, token, wallet: c.wallet };
}
// The wallet behind a request's session. A wallet that has handed the pool over loses access at once.
export async function adminOf(req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
  const s = m ? await db.getSession(hash(m[1])) : null;
  if (!s) throw new AuthError();
  try { await mustBeAdmin(s.wallet); } catch { throw new AuthError(); }
  return s.wallet;
}
