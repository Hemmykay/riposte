// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Hylo's addresses (01 §104): the page is the path, and the open tab is ?tab=, as in
// hylo.so/transparency?tab=config. A refresh, the back button, and a shared link open that
// same place. Older path tabs (/analytics/yield, /short/sell/closed) still open the right
// page, then the address is rewritten to the query form. Chart ranges stay off the address.
// The page modules register a reader with bind() and call reflect() when a tab changes.
// This file imports none of them, so they can import it.

const PAGES = new Set(['short', 'lend', 'portfolio', 'analytics', 'admin']);
const ANALYTICS = new Set(['overview', 'volume', 'revenue', 'yield', 'backing', 'activity']);

const readers = new Map();

export function bind(page, read) { readers.set(page, read); }

function analyticsTab(t) {
  if (t === 'routes') return 'volume';
  if (t === 'pool') return 'backing';
  return ANALYTICS.has(t) ? t : 'overview';
}

function parseShort(rest) {
  let side = 'buy', tab = 'open';
  for (const p of rest) {
    if (p === 'sell' || p === 'buy') side = p;
    else if (p === 'closed') tab = 'closed';
    else if (p === 'open' || p === 'active' || p === 'positions') tab = 'open';
  }
  return { side, tab };
}

function parseLend(rest) {
  let mode = 'dep', tab = 'pos';
  for (const p of rest) {
    if (p === 'withdraw' || p === 'wd') mode = 'wd';
    else if (p === 'deposit' || p === 'dep' || p === 'lend') mode = 'dep';
    else if (p === 'transactions' || p === 'transaction' || p === 'tx' || p === 'txs') tab = 'tx';
    else if (p === 'position' || p === 'positions' || p === 'pos') tab = 'pos';
  }
  return { mode, tab };
}

function parsePortfolio(rest) {
  let tab = 'pos';
  for (const p of rest) {
    if (p === 'transactions' || p === 'transaction' || p === 'tx' || p === 'txs') tab = 'tx';
    else if (p === 'positions' || p === 'position' || p === 'pos') tab = 'pos';
  }
  return { tab };
}

function partsOf(pathname, hash) {
  let path = pathname || '/';
  try { path = decodeURIComponent(path); } catch { /* keep the raw path */ }
  const parts = (path === '/' ? [] : path.split('/').filter(Boolean)).map(s => s.toLowerCase());
  const hashParts = (/^#\/([\w/-]+)/.exec(hash || '')?.[1] ?? '').split('/').filter(Boolean).map(s => s.toLowerCase());
  const known = new Set([...PAGES, 'routes', 'pool', 'market']);
  if (hashParts.length && !known.has(parts[0])) return hashParts;
  return parts;
}

function pageOf(parts) {
  const first = parts[0];
  if (first === 'routes' || first === 'pool') return 'analytics';
  if (first === 'market') return 'short';
  if (PAGES.has(first)) return first;
  return 'short';
}

function restOf(parts) {
  const first = parts[0];
  if (first === 'routes') return ['volume'];
  if (first === 'pool') return ['backing'];
  if (first === 'market' || !PAGES.has(first)) return [];
  return parts.slice(1);
}

function partOf(page, rest) {
  if (page === 'short') return parseShort(rest);
  if (page === 'lend') return parseLend(rest);
  if (page === 'portfolio') return parsePortfolio(rest);
  if (page === 'analytics') return { tab: analyticsTab(rest[0] || 'overview') };
  return {};
}

function queryOf(search) {
  const q = new URLSearchParams(typeof search === 'string' ? search : '');
  const get = k => (q.get(k) || '').trim().toLowerCase();
  return { tab: get('tab'), side: get('side'), mode: get('mode') };
}

// The query is the address. A path left over from §97 still counts when the query is empty.
function partFrom(page, rest, q) {
  const fromPath = partOf(page, rest);
  if (page === 'analytics') return { tab: analyticsTab(q.tab || fromPath.tab || 'overview') };
  if (page === 'short') {
    const side = q.side === 'sell' || q.side === 'buy' ? q.side : fromPath.side;
    let tab = fromPath.tab;
    if (q.tab === 'closed' || q.tab === 'open') tab = q.tab;
    else if (q.tab === 'positions' || q.tab === 'active') tab = 'open';
    return { side, tab };
  }
  if (page === 'lend') {
    let mode = fromPath.mode;
    if (q.mode === 'withdraw' || q.mode === 'wd') mode = 'wd';
    else if (q.mode === 'deposit' || q.mode === 'dep' || q.mode === 'lend') mode = 'dep';
    let tab = fromPath.tab;
    if (q.tab === 'transactions' || q.tab === 'transaction' || q.tab === 'tx' || q.tab === 'txs') tab = 'tx';
    else if (q.tab === 'position' || q.tab === 'positions' || q.tab === 'pos') tab = 'pos';
    return { mode, tab };
  }
  if (page === 'portfolio') {
    let tab = fromPath.tab;
    if (q.tab === 'transactions' || q.tab === 'transaction' || q.tab === 'tx' || q.tab === 'txs') tab = 'tx';
    else if (q.tab === 'positions' || q.tab === 'position' || q.tab === 'pos') tab = 'pos';
    return { tab };
  }
  return fromPath;
}

function canonical(page, part) {
  const base = page === 'admin' ? '/admin' : `/${page}`;
  const q = new URLSearchParams();
  if (page === 'analytics' && part.tab && part.tab !== 'overview') q.set('tab', part.tab);
  if (page === 'short') {
    if (part.tab === 'closed') q.set('tab', 'closed');
    if (part.side === 'sell') q.set('side', 'sell');
  }
  if (page === 'lend') {
    if (part.tab === 'tx') q.set('tab', 'transactions');
    if (part.mode === 'wd') q.set('mode', 'withdraw');
  }
  if (page === 'portfolio' && part.tab === 'tx') q.set('tab', 'transactions');
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

function sanitize(page, part) {
  return partOf(page, page === 'analytics' ? [part?.tab] : page === 'short' ? [part?.side, part?.tab] : page === 'lend' ? [part?.mode === 'wd' ? 'withdraw' : 'deposit', part?.tab === 'tx' ? 'transactions' : 'position'] : page === 'portfolio' ? [part?.tab === 'tx' ? 'transactions' : 'positions'] : []);
}

// Same list as frontend/sw.js and the static handler in backend/server.ts.
export function isAppPath(pathname) {
  let path = pathname || '/';
  try { path = decodeURIComponent(path); } catch { return false; }
  if (path.includes('\0') || path.includes('..')) return false;
  if (path === '/' || path === '') return true;
  const parts = path.split('/').filter(Boolean);
  if (parts.length < 1 || parts.length > 4) return false;
  const known = new Set([...PAGES, 'routes', 'pool', 'market']);
  if (!known.has(parts[0].toLowerCase())) return false;
  return parts.every(p => /^[a-z0-9_-]+$/i.test(p));
}

export function parsePath(pathname, hash = '', search = '') {
  const parts = partsOf(pathname, hash);
  const page = pageOf(parts);
  const part = partFrom(page, restOf(parts), queryOf(search));
  const path = canonical(page, part);
  let raw = pathname || '/';
  try { raw = decodeURIComponent(raw); } catch { /* keep it */ }
  const stripped = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  const here = stripped + (search || '');
  const replace = here !== path || (raw.length > 1 && raw.endsWith('/')) || /^#\//.test(hash || '');
  return { page, part, canonical: path, replace };
}

export function writePath(path, mode = 'push') {
  const here = location.pathname + location.search;
  if (here === path && !location.hash) return false;
  history[mode === 'replace' ? 'replaceState' : 'pushState']({ riposte: 1 }, '', path);
  return true;
}

// Push the address for the page that is open. replace on first paint, so a landing
// does not add a history entry. Clicks push, so Back returns to the previous tab.
export function reflect(page, mode = 'push') {
  const read = readers.get(page);
  if (!read) return false;
  return writePath(canonical(page, sanitize(page, read())), mode);
}

// In-app links stay on this page. Explorer links and anything with its own target do not.
export function takeLink(e) {
  const a = e.target?.closest?.('a[href]');
  if (!a || e.defaultPrevented || e.button !== 0) return false;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  if (a.target && a.target !== '_self') return false;
  if (a.hasAttribute('download')) return false;
  const attr = a.getAttribute('href') || '';
  let url;
  try { url = new URL(attr, location.origin); } catch { return false; }
  if (url.origin !== location.origin) return false;
  if (url.pathname.startsWith('/api/')) return false;
  const leaf = url.pathname.split('/').pop() || '';
  if (leaf.includes('.')) return false;
  const hashed = attr.startsWith('#/');
  if (!hashed && !isAppPath(url.pathname)) return false;
  e.preventDefault();
  const loc = hashed ? parsePath('/', attr, '') : parsePath(url.pathname, url.hash, url.search);
  writePath(loc.canonical, 'push');
  return true;
}
