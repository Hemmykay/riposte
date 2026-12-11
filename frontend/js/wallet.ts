// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The connected browser wallet, through the Solana wallet standard (what the Solana wallet
// adapter uses). Wallets register themselves on the page; the menu lists each Solana wallet
// once, with its icon. This page never holds a key: it asks the wallet to sign, and the
// backend sends the signed transaction to the local surfpool fork.
//
// The chosen wallet's name is remembered. On the next load the page asks that wallet for a
// silent connect (no popup); a wallet that already trusts this page answers with its account,
// so a refresh keeps the wallet connected. Disconnect forgets it.
//
// Point the wallet's RPC at http://127.0.0.1:8899 before you confirm anything. The
// blockhash was made by surfpool, and the tokens you mint exist only on that fork.
const NAME_KEY = 'xs.walletName';
const REGISTER_WAIT_MS = 4000;  // how long a remembered wallet has to show up after a load
const SILENT_WAIT_MS = 10000;   // how long its silent connect may take

const stored = () => { try { return localStorage.getItem(NAME_KEY); } catch { return null; } };
const remember = name => { try { name ? localStorage.setItem(NAME_KEY, name) : localStorage.removeItem(NAME_KEY); } catch { /* private mode */ } };

const list = [];
const listeners = new Set<() => void>();
let current = null;     // { wallet, account }
let pendingName = null; // the remembered wallet we are waiting for
let restoring = null;   // a promise while the reconnect after a load is in flight
let endRestore = () => {};
let waitTimer = null;

const emit = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };
export const onWallet = fn => { listeners.add(fn); return () => listeners.delete(fn); };

const isSolanaChain = c => String(c).startsWith('solana:');
// The same test the wallet adapter makes, narrowed to sign-only: the backend sends the
// transaction, so the wallet must be able to sign without sending.
const isSolanaWallet = w => !!(w && typeof w.name === 'string' && w.name
  && (w.chains || []).some(isSolanaChain)
  && w.features?.['standard:connect'] && w.features?.['standard:events']
  && w.features?.['solana:signTransaction']);
const solanaAccount = accounts => (accounts || []).find(a => a?.address && (!a.chains?.length || a.chains.some(isSolanaChain))) ?? null;
const iconOf = w => (typeof w.icon === 'string' && /^data:image\/(svg\+xml|webp|png|gif|jpeg)[;,]/.test(w.icon) ? w.icon : null);

function finishRestore() {
  if (!restoring) return;
  clearTimeout(waitTimer);
  if (!current) remember(null);
  pendingName = null;
  restoring = null;
  endRestore();
  emit();
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new Error('timed out')), ms); })]).finally(() => clearTimeout(t));
}

async function restore(wallet) {
  pendingName = null;
  clearTimeout(waitTimer);
  try {
    let account = solanaAccount(wallet.accounts);
    if (!account) {
      const out = await withTimeout(wallet.features['standard:connect'].connect({ silent: true }), SILENT_WAIT_MS);
      account = solanaAccount(out?.accounts) ?? solanaAccount(wallet.accounts);
    }
    if (account && !current) current = { wallet, account };
  } catch { /* the wallet no longer trusts this page: show Connect */ }
  finishRestore();
}

function add(wallet) {
  if (!isSolanaWallet(wallet) || list.some(w => w === wallet || w.name === wallet.name)) return;
  list.push(wallet);
  wallet.features['standard:events'].on('change', props => {
    if (!props || !('accounts' in props) || current?.wallet !== wallet) return;
    const account = solanaAccount(props.accounts);
    if (account) current.account = account;
    else { current = null; remember(null); }
    emit();
  });
  if (pendingName && wallet.name === pendingName) restore(wallet);
  emit();
}

const api = { register(...wallets) { for (const w of wallets.flat()) add(w); return () => {}; } };

export function startWallet() {
  pendingName = stored();
  if (pendingName) {
    restoring = new Promise(done => { endRestore = done; });
    waitTimer = setTimeout(finishRestore, REGISTER_WAIT_MS);
  }
  window.addEventListener('wallet-standard:register-wallet', event => {
    try { event.detail(api); } catch (e) { console.error(e); }
  });
  try { window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api })); } catch { /* ignore */ }
}

const rank = w => { const n = w.name.toLowerCase(); return n.includes('backpack') ? 0 : n.includes('phantom') ? 1 : 2; };
export const walletList = () => [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).map(w => ({ name: w.name, icon: iconOf(w) }));
export const connectedWallet = () => (current ? { name: current.wallet.name, icon: iconOf(current.wallet), address: current.account.address } : null);
export const walletRestoring = () => !!restoring;

export async function connect(name) {
  const wallet = list.find(w => w.name === name);
  if (!wallet) throw new Error(`${name} is not installed in this browser`);
  const out = await wallet.features['standard:connect'].connect();
  const account = solanaAccount(out?.accounts) ?? solanaAccount(wallet.accounts);
  if (!account) throw new Error('The wallet did not return a Solana account');
  current = { wallet, account };
  remember(wallet.name);
  if (restoring) finishRestore(); else emit();
  return account.address;
}

export async function disconnect() {
  const feature = current?.wallet?.features?.['standard:disconnect'];
  current = null;
  remember(null);
  finishRestore();
  emit();
  try { await feature?.disconnect?.(); } catch { /* the menu has already forgotten it */ }
}

function chainOf(wallet) {
  const chains = wallet.chains || [];
  return chains.find(c => c === 'solana:mainnet') || chains.find(isSolanaChain) || 'solana:mainnet';
}

// Signing right after a refresh waits for the reconnect instead of failing.
async function signer() {
  if (!current && restoring) await restoring;
  if (!current) throw new Error('Connect a wallet first');
  return current;
}

const b64ToBytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export const bytesToB64 = bytes => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// A wire transaction starts with a shortvec count of signatures, then the signatures. The fee
// payer's signature comes first, and the fee payer is the connected wallet.
function firstSignature(bytes) {
  let i = 0, n = 0, shift = 0;
  while (i < bytes.length) {
    const b = bytes[i++];
    n |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  if (n < 1 || i + 64 > bytes.length) throw new Error('The wallet returned a transaction with no signature');
  return bytes.slice(i, i + 64);
}

// `wire` is the unsigned transaction the backend prepared, base64.
export async function signTransaction(wire) {
  const { wallet, account } = await signer();
  const [out] = await wallet.features['solana:signTransaction'].signTransaction({ account, transaction: b64ToBytes(wire), chain: chainOf(wallet) });
  const signed = out?.signedTransaction;
  if (!signed) throw new Error('The wallet did not return a signature');
  return firstSignature(signed);
}

export async function signMessage(text) {
  const { wallet, account } = await signer();
  const feature = wallet.features['solana:signMessage'];
  if (!feature) throw new Error(`${wallet.name} cannot sign a message`);
  const [out] = await feature.signMessage({ account, message: new TextEncoder().encode(text) });
  if (!out?.signature) throw new Error('The wallet did not return a signature');
  return out.signature;
}
