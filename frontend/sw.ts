// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The open server was started before it knew these paths, and restarting it would wipe the fork.
// Until that next start, a refresh of /analytics/yield (or /analytics?tab=yield) asks this worker for the shell.
// It always fetches /index.html from the network. It does not cache the page.
// Keep the page list in step with isAppPath in frontend/js/route.js and backend/server.ts.

const PAGES = new Set(['short', 'lend', 'portfolio', 'analytics', 'admin', 'routes', 'pool', 'market']);

function isAppDocument(pathname) {
  let path = pathname || '/';
  try { path = decodeURIComponent(path); } catch { return false; }
  if (path.includes('\0') || path.includes('..')) return false;
  if (path === '/' || path === '') return true;
  const parts = path.split('/').filter(Boolean);
  if (parts.length < 1 || parts.length > 4) return false;
  if (!PAGES.has(parts[0].toLowerCase())) return false;
  return parts.every(p => /^[a-z0-9_-]+$/i.test(p));
}

self.addEventListener('install', () => (self as any).skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || req.mode !== 'navigate') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !isAppDocument(url.pathname)) return;
  event.respondWith(fetch(new Request('/index.html', { cache: 'no-store' })));
});
