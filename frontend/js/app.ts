// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The shell: which page is showing, the top bar, the wallet menu, and the refresh that keeps
// every page on the chain's current state.
import { $, $$, html, setHTML, setText, num, pct, trim, usd, shortAddr } from './util.js';
import { parsePath, takeLink, writePath } from './route.js';
import { iconOf } from './tokens.js';
import { app, onState, startPolling, setWallet, sheet, post, toast, refresh } from './core.js';
import { toggleFork, updateFork, wireFork, forkOpen } from './fork.js';
import { connect, connectedWallet, disconnect, onWallet, startWallet, walletList, walletRestoring } from './wallet.js';
import * as short from './short.js';
import * as lend from './lend.js';
import * as pool from './pool.js';
import * as admin from './admin.js';
import * as portfolio from './portfolio.js';
import * as analytics from './analytics.js';
import * as market from './market.js';

const PAGES = { short, lend, market, pool, portfolio, analytics, admin };
const TITLES = { short: 'Short SOL', lend: 'Lend xSOL', market: 'Marketplace', pool: 'xSOL pool', portfolio: 'Portfolio', analytics: 'Analytics', admin: 'Admin' };
// On a phone the bar holds four pages and More; More opens the rest.
const MORE = new Set(['analytics', 'pool', 'admin']);
let moreOpen = false;
function toggleMore(on) {
  moreOpen = on;
  $('#moremenu').hidden = !on;
  $('[data-more]').setAttribute('aria-expanded', String(on));
}
let current = null, currentId = null, menuOpen = false;

// The address is the page and its tab. Old hashes (#/analytics, #/routes, #/pool, #/market)
// still open the same place, then the bar is rewritten to the path.

function mountPage(id) {
  current?.unmount?.();
  sheet(false);
  const old = $('#main'), fresh = old.cloneNode(false);
  old.replaceWith(fresh);
  current = PAGES[id]; currentId = id;
  current.mount(fresh);
  // The phone's bottom bar: the page's price on the left (fabPrice), its actions on the right.
  setHTML($('#fab'), current.fab ? html`<div class="fabpx num" id="fabpx"></div>${current.fab().map(b => html`<button type="button" class="${b.cls}" data-fab="${b.act}">${b.label}</button>`)}` : '');
  window.scrollTo(0, 0);
}

function bootScreen(s) {
  current?.unmount?.();
  current = null; currentId = null;
  setHTML($('#fab'), '');
  const main = $('#main');
  main.className = 'main';
  const failed = !!s?.error, down = app.offline && !s;
  setHTML(main, html`<div class="boot"><div>
    <h1>${failed ? 'The backend could not start' : down ? 'The backend is not answering' : 'Starting the local fork'}</h1>
    <p class="step">${failed ? s.error : down ? 'Start it again and this page picks up by itself.' : html`<span class="dot" aria-hidden="true"></span>${s?.step ?? 'Connecting'}`}</p>
    ${failed || down ? '' : html`<p class="note" style="margin-top:10px">A fresh copy of mainnet, the program deployed, the pool created. About half a minute.</p>`}
  </div></div>`);
}

function paintShell(s) {
  const m = s.market, w = s.wallet;
  const chip = $('#crchip');
  chip.hidden = false;
  setHTML(chip, m.ready
    ? html`${s.live?.on && s.live.price ? html`<b class="up">Live</b> · ` : ''}hyUSD CR <b>${pct(m.cr * 100, 1)}</b> · ${m.canSell ? 'swap open: xSOL → hyUSD' : m.canBuy ? 'swap open: hyUSD → xSOL' : 'swap closed'}`
    : html`<b>xSOL is not ready</b> · ${m.notReady ?? ''}`);
  // The button shows everything the wallet is worth: Riposte positions and tokens, in dollars.
  const total = w && m.ready ? assetsOf(s)?.total : null;
  const wtext = w ? (total == null ? `${num(w.stable ?? 0, 2)} USDC` : usd(total)) : null;
  setText($('#wbal'), w ? wtext : walletRestoring() ? 'Reconnecting…' : 'Connect');
  setText($('#waddr'), w ? w.label : '');
  $('#wbtn').setAttribute('aria-label', w ? `Wallet: ${w.label}, worth ${wtext}` : 'Connect a wallet');
  $('#fwrap').hidden = s.mode !== 'fork';
  if (menuOpen) paintMenu(s);
}
// The wallet menu: what this wallet holds that Riposte deals in, valued in dollars. Minting
// test tokens is the faucet's job (the button beside it), so this reads like a live app's menu.
const TK = { rxSOL: '#990f3d', yxSOL: '#765d00', xSOL: '#0b6a73', hyUSD: '#1a1817', SOL: '#5e5552', USDC: '#2775ca', USDT: '#26a17b' };
const MARK = { rxSOL: 'rx', yxSOL: 'yx', xSOL: 'xS', hyUSD: 'hy', SOL: 'S', USDC: 'U', USDT: 'T' };
const badge = sym => iconOf(sym) ? html`<img class="tk" src="${iconOf(sym)}" alt="" width="30" height="30">` : html`<span class="tk" style="background:${TK[sym] ?? '#8a7f7a'}" aria-hidden="true">${MARK[sym] ?? sym.slice(0, 2)}</span>`;
function assetsOf(s) {
  const w = s.wallet, m = s.market, nav = m.nav;
  if (!w) return null;
  const mine = s.shorts.filter(x => x.mine);
  const claimX = (w.lent ?? 0) * (s.pool?.claimValue ?? 1);
  const known = new Map([...(s.settings?.jupiter?.shortTokens ?? []), ...(s.settings?.jupiter?.lendTokens ?? [])].map(t => [t.mint, t.symbol]));
  const extra = Object.entries(w.tokens ?? {}).filter(([mint, v]) => v > 0 && mint !== s.mints.hyusd && mint !== s.mints.xsol && known.get(mint) !== 'SOL')
    .map(([mint, v]) => ({ sym: known.get(mint) ?? shortAddr(mint), amt: v, usd: known.get(mint) === 'USDC' ? v * (m.usdc?.price ?? 1) : known.get(mint) === 'USDT' ? v : null }));
  const positions = [
    { sym: 'rxSOL', name: 'rxSOL', sub: mine.length ? `${mine.length} open short${mine.length === 1 ? '' : 's'} on SOL` : 'No open short', amt: null, usd: mine.reduce((t, x) => t + x.my.value, 0), href: '/portfolio' },
    { sym: 'yxSOL', name: 'yxSOL', sub: w.lent > 0 ? `${num(w.lent)} yxSOL · worth ${num(claimX)} xSOL, paid first` : 'Nothing lent', amt: null, usd: claimX * nav, href: '/lend' },
  ];
  const tokens = [
    { sym: 'xSOL', name: 'xSOL', sub: `${num(w.xsol)} · ${num(m.lev, 2)}x on SOL`, usd: w.xsol * nav },
    { sym: 'hyUSD', name: 'hyUSD', sub: `${num(w.hyusd, 2)} · stablecoin`, usd: w.hyusd },
    { sym: 'SOL', name: 'SOL', sub: `${trim(w.sol, 4)} · for fees`, usd: w.sol * m.sol },
    ...extra.map(e => ({ sym: e.sym, name: e.sym, sub: num(e.amt, 2), usd: e.usd })),
  ];
  const total = [...positions, ...tokens].reduce((t, r) => t + (r.usd ?? 0), 0);
  return { positions, tokens, total };
}
const assetRow = r => {
  const inner = html`${badge(r.sym)}<span class="an"><b>${r.name}</b><span>${r.sub}</span></span><span class="av num"><b>${r.usd === null ? '–' : usd(r.usd)}</b></span>`;
  return r.href ? html`<a class="arow" href="${r.href}">${inner}</a>` : html`<div class="arow">${inner}</div>`;
};
function paintMenu(s) {
  const live = connectedWallet();
  const choices = walletList();
  const icon = c => c.icon ? html`<img class="wicon" src="${c.icon}" alt="" width="28" height="28">` : html`<span class="wicon blank" aria-hidden="true"></span>`;
  const a = live ? assetsOf(s) : null;
  setHTML($('#wmenu'), html`<h3>${live ? 'Your wallet' : walletRestoring() ? 'Reconnecting your wallet' : 'Connect a Solana wallet'}</h3>
    ${live ? html`
      <div class="mint" style="padding-bottom:0"><div class="live">${icon(live)}<span><b>${live.name}</b> <span class="mono">${live.address.slice(0, 4)}…${live.address.slice(-4)}</span></span></div></div>
      ${a ? html`
        <div class="total"><b class="num">${usd(a.total)}</b><span>on Riposte and in the wallet</span></div>
        <div class="sub">On Riposte</div><div class="assets-list">${a.positions.map(assetRow)}</div>
        <div class="sub">Tokens Riposte takes</div><div class="assets-list">${a.tokens.map(assetRow)}</div>`
      : html`<p class="bals">Reading balances…</p>`}
      <div class="wact"><button type="button" class="btn" data-g="faucet">Get test tokens</button><button type="button" class="btn" data-disconnect>Disconnect</button></div>`
    : choices.length ? choices.map(c => html`<button type="button" class="w" data-connect="${c.name}">
      ${icon(c)}<span class="who">${c.name}</span><span class="addr">Detected</span></button>`)
      : html`<p class="foot">No Solana wallet found in this browser. Install or unlock Backpack or Phantom, then reload this page.</p>`}
    <div class="foot">${live ? html`Set ${live.name}'s RPC to <span class="mono">http://127.0.0.1:8899</span> so it talks to this fork.` : 'The wallet stays connected after a refresh until you disconnect.'}${canAdmin(s) ? html` <a href="/admin">Admin</a>` : ''}</div>`);
}
// The faucet: test hyUSD, xSOL, USDC and SOL for the connected wallet. Only on this local fork.
let faucetOpen = false;
function paintFaucet(s) {
  const w = s.wallet;
  setHTML($('#fmenu'), html`<h3>Test faucet</h3>
    ${w ? html`<div class="mint">
      <p class="note">Mints onto ${w.label}. hyUSD and xSOL are the real mints, copied onto the fork, so every program on it accepts them. None of it exists on mainnet.</p>
      <label>hyUSD <input class="inp num" id="mint-hy" type="text" inputmode="decimal" value="10000" autocomplete="off"></label>
      <label>xSOL <input class="inp num" id="mint-x" type="text" inputmode="decimal" value="100000" autocomplete="off"></label>
      <label>USDC <input class="inp num" id="mint-usdc" type="text" inputmode="decimal" value="10000" autocomplete="off"></label>
      <label>SOL <input class="inp num" id="mint-sol" type="text" inputmode="decimal" value="2" autocomplete="off"></label>
      <div class="btnrow"><button type="button" class="btn solid" data-mint>Mint</button></div>
    </div>` : html`<div class="mint"><p class="note">Connect a wallet first. The faucet mints test tokens onto it, on this local fork only.</p><div class="btnrow"><button type="button" class="btn solid" data-g="wallets">Connect a wallet</button></div></div>`}
    <div class="foot">Only on this local fork. A live network has no faucet.</div>`);
}
function toggleFaucet(on) {
  faucetOpen = on;
  $('#fmenu').hidden = !on;
  $('#fbtn').setAttribute('aria-expanded', String(on));
  if (on) { toggleMenu(false); if (app.s?.ready) paintFaucet(app.s); }
}
function toggleMenu(on) {
  menuOpen = on;
  if (on && faucetOpen) toggleFaucet(false);
  $('#wmenu').hidden = !on;
  $('#wbtn').setAttribute('aria-expanded', String(on));
  if (on && app.s?.ready) paintMenu(app.s);
}

// The Admin tab exists only for the admin's wallet, and for the wallet named to take over (so it can accept).
const canAdmin = s => !!(s?.wallet?.isAdmin || s?.wallet?.isPendingAdmin);

function render() {
  const s = app.s;
  let loc = parsePath(location.pathname, location.hash, location.search);
  const admin = canAdmin(s);
  for (const a of $$('[data-nav="admin"]')) a.hidden = !admin;
  if (loc.page === 'admin' && !admin && s?.ready && !walletRestoring()) {
    writePath('/short', 'replace');
    loc = parsePath(location.pathname, location.hash, location.search);
  } else if (loc.replace) {
    writePath(loc.canonical, 'replace');
    loc = parsePath(location.pathname, location.hash, location.search);
  }
  if (loc.page === 'short') short.applyRoute(loc.part);
  else if (loc.page === 'lend') lend.applyRoute(loc.part);
  else if (loc.page === 'portfolio') portfolio.applyRoute(loc.part);
  else if (loc.page === 'analytics') analytics.applyRoute(loc.part);
  let id = loc.page;
  for (const a of $$('[data-nav]')) { if (a.dataset.nav === id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  const more = $('[data-more]');
  if (MORE.has(id)) more.setAttribute('aria-current', 'page'); else more.removeAttribute('aria-current');
  $('.nav').style.setProperty('--accent', PAGES[id].accent ?? 'var(--ink)');
  document.title = `Riposte: ${TITLES[id]}`;
  document.body.classList.toggle('offline', app.offline);
  $('#forkbar').hidden = !app.offline;            // the fork banner shows only when the backend stops answering (01 §59)
  if (!s?.ready) return bootScreen(s);
  if (currentId !== id) mountPage(id);
  current.update(s);
  if (current.fabPrice) setHTML($('#fabpx'), current.fabPrice(s));
  paintShell(s);
  updateFork();
}

document.addEventListener('click', e => {
  if (takeLink(e)) { toggleMenu(false); toggleFaucet(false); toggleMore(false); render(); return; }
  const t = e.target;
  // the scrim sits behind the fork drawer and behind the phone's sheet: a tap on it closes them
  if (t.id === 'scrim') { if (forkOpen()) toggleFork(false); sheet(false); return; }
  const g = t.closest('[data-g]');
  if (g?.dataset.g === 'fork') return toggleFork(true);
  if (g?.dataset.g === 'wallets') return toggleMenu(!menuOpen);
  if (g?.dataset.g === 'faucet') return toggleFaucet(!faucetOpen);
  if (g?.dataset.g === 'more') return toggleMore(!moreOpen);
  if (moreOpen && !t.closest('#moremenu')) toggleMore(false);
  const connectBtn = t.closest('[data-connect]');
  if (connectBtn) {
    connect(connectBtn.dataset.connect).then(() => toggleMenu(false)).catch(e => toast({ kind: 'bad', title: 'Could not connect', body: e?.message || 'The wallet refused' }));
    return;
  }
  if (t.closest('[data-disconnect]')) { disconnect(); return; }
  if (t.closest('[data-mint]')) return mintToWallet();
  const f = t.closest('[data-fab]');
  if (f) { e.stopPropagation(); return current?.onFab?.(f.dataset.fab); }
  if (menuOpen && !t.closest('.wwrap')) toggleMenu(false);
  if (faucetOpen && !t.closest('.fwrap')) toggleFaucet(false);
  if (menuOpen && t.closest('.wmenu a.arow')) toggleMenu(false);
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (menuOpen) return toggleMenu(false);
  if (faucetOpen) return toggleFaucet(false);
  if (moreOpen) return toggleMore(false);
  if (forkOpen()) return toggleFork(false);
  sheet(false);
});
const onAddress = () => { toggleMenu(false); toggleFaucet(false); toggleMore(false); render(); };
window.addEventListener('popstate', onAddress);
window.addEventListener('hashchange', onAddress);

async function mintToWallet() {
  if (!app.wallet) return toast({ kind: 'bad', title: 'Connect a wallet first' });
  const numOf = id => { const v = Number(String($('#' + id)?.value ?? '').replace(/[, ]/g, '')); return Number.isFinite(v) && v > 0 ? v : 0; };
  const body = { wallet: app.wallet, hyusd: numOf('mint-hy'), xsol: numOf('mint-x'), usdc: numOf('mint-usdc'), sol: numOf('mint-sol') };
  if (!(body.hyusd || body.xsol || body.usdc || body.sol)) return toast({ kind: 'bad', title: 'Enter an amount to mint' });
  const r = await post('/api/fork/faucet', body);
  toast({ kind: r.ok ? 'ok' : 'bad', title: r.ok ? 'Minted on this fork' : 'Not minted', body: r.message });
  if (r.ok) { toggleFaucet(false); refresh(); }
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
wireFork();
// The page's wallet follows the connected one. While the reconnect after a refresh is still
// in flight, the last address stays, so balances show at once.
function syncWallet() {
  if (walletRestoring()) return;
  const address = connectedWallet()?.address ?? null;
  if (address !== app.wallet) setWallet(address);
}
startWallet();
syncWallet();
onWallet(() => { syncWallet(); if (app.s?.ready) paintShell(app.s); });
onState(render);
render();
startPolling();
