// Paths, not hashes. /analytics/yield is the Analytics page on the Yield tab, and a refresh,
// the back button, and a shared link all open that same place.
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

function canonical(page, part) {
  if (page === 'lend') {
    const bits = ['/lend'];
    if (part.mode === 'wd') bits.push('withdraw');
    if (part.tab === 'tx') bits.push('transactions');
    return bits.join('/');
  }
  if (page === 'portfolio') return part.tab === 'tx' ? '/portfolio/transactions' : '/portfolio';
  if (page === 'analytics') return part.tab && part.tab !== 'overview' ? `/analytics/${part.tab}` : '/analytics';
  if (page === 'admin') return '/admin';
  const bits = ['/short'];
  if (part.side === 'sell') bits.push('sell');
  if (part.tab === 'closed') bits.push('closed');
  return bits.join('/');
}

function sanitize(page, part) {
  return partOf(page, page === 'analytics' ? [part?.tab] : page === 'short' ? [part?.side, part?.tab] : page === 'lend' ? [part?.mode === 'wd' ? 'withdraw' : 'deposit', part?.tab === 'tx' ? 'transactions' : 'position'] : page === 'portfolio' ? [part?.tab === 'tx' ? 'transactions' : 'positions'] : []);
}

// Same list as frontend/sw.js and the static handler in backend/server.mjs.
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

export function parsePath(pathname, hash = '') {
  const parts = partsOf(pathname, hash);
  const page = pageOf(parts);
  const part = partOf(page, restOf(parts));
  const path = canonical(page, part);
  let raw = pathname || '/';
  try { raw = decodeURIComponent(raw); } catch { /* keep it */ }
  const stripped = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  const replace = stripped !== path || (raw.length > 1 && raw.endsWith('/')) || /^#\//.test(hash || '');
  return { page, part, canonical: path, replace };
}

export function writePath(path, mode = 'push') {
  if (location.pathname === path && !location.hash) return false;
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
  const loc = hashed ? parsePath('/', attr) : parsePath(url.pathname, url.hash);
  writePath(loc.canonical, 'push');
  return true;
}
