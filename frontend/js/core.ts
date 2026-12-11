// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// What every page shares: the backend's API, the state it polls, the selected wallet, the
// one way a transaction is made (prepared by the backend, signed by the wallet, sent back),
// and the messages that report on it.
import { $, html, setHTML } from './util.js';
import { bytesToB64, signMessage, signTransaction } from './wallet.js';

// ---------- the API ----------
async function call(method, path, body, headers = {}) {
  let r;
  try {
    r = await fetch(path, { method, cache: 'no-store', headers: body ? { 'content-type': 'application/json', ...headers } : headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    return { ok: false, code: 'offline', message: 'The backend is not answering. Is it still running?' };
  }
  try { return await r.json(); } catch { return { ok: false, message: `The backend answered ${r.status}` }; }
}
export const get = (path: string, headers?: Record<string, string>) => call('GET', path, null, headers);
export const post = (path: string, body: unknown = {}, headers?: Record<string, string>) => call('POST', path, body, headers);

// ---------- state ----------
const stored = k => { try { return localStorage.getItem(k); } catch { return null; } };
const keep = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } };
export const app = {
  s: null,                         // the last answer of /api/state
  wallet: stored('xs.wallet'),     // the selected wallet's address
  busy: false,                     // a transaction is on its way
  offline: false,
  session: null,                   // { token, wallet } once the admin has signed in
};
try { app.session = JSON.parse(sessionStorage.getItem('xs.admin') || 'null'); } catch { app.session = null; }

const listeners = new Set();
export const onState = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => { for (const fn of listeners) { try { fn(app.s); } catch (e) { console.error(e); } } };

let inflight = null, again = false, misses = 0;
export function refresh() {
  if (inflight) { again = true; return inflight; }
  inflight = (async () => {
    const asked = app.wallet;
    const s = await get('/api/state' + (asked ? '?wallet=' + encodeURIComponent(asked) : ''));
    // one missed answer is a blip; two in a row and the page says so
    if (s.code === 'offline' || s.ready === undefined) { if (++misses >= 2 || !app.s) { app.offline = true; emit(); } return; }
    misses = 0;
    app.offline = false;
    if (asked !== app.wallet) { again = true; return; }
    app.s = s;
    emit();
  })().catch(e => console.error(e)).finally(() => { inflight = null; if (again) { again = false; refresh(); } });
  return inflight;
}
export function setWallet(address) {
  app.wallet = address;
  keep('xs.wallet', address);
  return refresh();
}
export const walletInfo = address => app.s?.wallets?.find(w => w.address === address) ?? null;
export const labelOf = address => walletInfo(address)?.label ?? (address ? address.slice(0, 4) + '…' + address.slice(-4) : 'no wallet');

let timer = null;
export function startPolling() {
  clearInterval(timer);
  timer = setInterval(() => { if (!document.hidden) refresh(); }, 2000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  return refresh();
}

// ---------- messages ----------
const box = () => $('#toasts');
export function toast({ title, body = '', kind = 'ok', ms }: { title: any; body?: any; kind?: string; ms?: number }) {
  const el = document.createElement('div');
  let hide = null;
  const t = {
    el,
    set(next) {
      Object.assign(t, next);
      el.className = 'toast ' + t.kind;
      setHTML(el, html`<span class="dot" aria-hidden="true"></span><b>${t.title}</b><button type="button" aria-label="Dismiss">✕</button>${t.body ? html`<p>${t.body}</p>` : ''}`);
      clearTimeout(hide);
      const life = next.ms ?? (t.kind === 'wait' ? 0 : t.kind === 'bad' ? 12_000 : 7000);
      if (life) hide = setTimeout(t.close, life);
      return t;
    },
    close() { clearTimeout(hide); el.remove(); },
  };
  el.addEventListener('click', e => { if (e.target.closest('button')) t.close(); });
  box().append(el);
  while (box().children.length > 4) box().firstElementChild.remove();
  return t.set({ title, body, kind, ms });
}

// ---------- one transaction ----------
// The backend builds it and asks the program whether it would accept it. The connected
// wallet signs exactly those bytes. The backend checks the signature and sends it to surfpool.
export async function runTx(action, params = {}, { wallet = app.wallet, title = null } = {}) {
  if (app.busy) return null;
  if (!wallet) { toast({ title: 'Connect a wallet first', kind: 'bad' }); return null; }
  if ((app.s?.wallet?.sol ?? 0) < 0.001) {
    toast({ title: 'This wallet needs SOL for fees', body: 'Open the wallet menu and mint a little SOL. It stays on this fork.', kind: 'bad' });
    return null;
  }
  app.busy = true;
  document.body.classList.add('busy');
  const who = labelOf(wallet);
  const t = toast({ kind: 'wait', title: title ?? 'Preparing the transaction', body: 'The backend is building it and asking the program whether it would accept it.' });
  try {
    const p = await post('/api/tx/prepare', { action, wallet, params });
    if (!p.ok) { t.set({ kind: 'bad', title: (title ?? 'Transaction') + ': not sent', body: p.message }); return p; }
    t.set({ kind: 'wait', title: p.summary, body: `Confirm it in ${who}.` });
    let signature;
    try { signature = bytesToB64(await signTransaction(p.tx)); }
    catch (e) { t.set({ kind: 'bad', title: p.summary + ': not signed', body: e?.message || 'The wallet did not sign' }); return null; }
    t.set({ kind: 'wait', title: p.summary, body: 'Sending to the local fork.' });
    const r = await post('/api/tx/submit', { id: p.id, signature });
    if (!r.ok) { t.set({ kind: 'bad', title: p.summary + ': refused', body: r.message }); return r; }
    t.set({ kind: 'ok', title: p.summary, body: r.message });
    return r;
  } finally {
    app.busy = false;
    document.body.classList.remove('busy');
    refresh();
  }
}

// ---------- the admin's session (for the settings kept in Postgres) ----------
const setSession = s => { app.session = s; try { s ? sessionStorage.setItem('xs.admin', JSON.stringify(s)) : sessionStorage.removeItem('xs.admin'); } catch { /* ignore */ } };
export const authHeader = () => (app.session ? { authorization: 'Bearer ' + app.session.token } : {});
export async function adminSignIn() {
  const wallet = app.wallet;
  const c = await post('/api/admin/challenge', { wallet });
  if (!c.ok) return c;
  let signature;
  try { signature = bytesToB64(await signMessage(c.message)); }
  catch (e) { return { ok: false, message: e?.message || 'The wallet did not sign' }; }
  const r = await post('/api/admin/session', { id: c.id, signature });
  if (r.ok) setSession({ token: r.token, wallet: r.wallet });
  return r;
}
// A call that needs the session: signs in first when there is none, once more if it expired.
export async function adminCall(method, path, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!app.session || app.session.wallet !== app.wallet) {
      const r = await adminSignIn();
      if (!r.ok) return r;
      toast({ title: 'Signed in as the admin', body: `${labelOf(app.wallet)} signed a one-time message.`, ms: 4000 });
    }
    const r = method === 'GET' ? await get(path, authHeader()) : await post(path, body, authHeader());
    if (r.code !== 'auth') return r;
    setSession(null);
  }
  return { ok: false, message: 'Could not sign in as the admin' };
}
export const signOut = () => setSession(null);

// What a page should open with when another page sends the reader to it: Portfolio's Sell and
// Withdraw buttons set this, Short and Lend read it once when they mount.
export const intent = { short: null, lend: null };

// ---------- the phone's bottom sheet ----------
// (a scrim behind it takes the taps, so nothing on the page underneath is pressed by accident)
export function sheet(on) {
  $('#app').classList.toggle('sheet', !!on);
  scrim(!!on, 'forsheet');
}
export function scrim(on, cls = '') {
  const el = $('#scrim');
  if (on) { el.className = cls; el.hidden = false; } else if (el.className === cls) el.hidden = true;
}
