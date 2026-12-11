// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Analytics (research/01 §65): what Hylo's Protocol Stats and Transparency pages show, for Riposte,
// in Riposte's own look. Tabs: Overview, Volume, Revenue, Yield, Backing, Activity. Yield (§69) is
// after Hylo's Transparency › Yield: what reaches lenders and what rebalancing settled against them. One fetch of
// /api/analytics per window and every event in the window from /api/activity, again every 15 s.
import { html, raw, refs, setHTML, day, clock, usd, usdK, signedUsd, signedPct, pct, num, lev, bps, tip, emptyRow, ladder, paramsOf, shortAddr, yxApy, apyPct } from './util.js';
import { app, get } from './core.js';
import { bind, reflect } from './route.js';
import { barChart, signedBars, timeChart } from './charts.js';
import { iconOf } from './tokens.js';

export const accent = 'var(--ink)';
const TABS = [['overview', 'Overview'], ['volume', 'Volume'], ['revenue', 'Revenue'], ['yield', 'Yield'], ['backing', 'Backing'], ['activity', 'Activity']];
// Old addresses (/routes, /pool) open the nearest tab.
export const showTab = t => { tab = t === 'routes' ? 'volume' : t === 'pool' ? 'backing' : TABS.some(([k]) => k === t) ? t : tab; };
export function applyRoute(part) { showTab(part?.tab ?? 'overview'); }
const C = { line: '#e9c3b8', claret: '#990f3d', rose: '#c46a85', gold: '#765d00', sand: '#b8962e', teal: '#0b6a73', sea: '#6d9a9e', ink: '#1a1817', grey: '#8a7f7a', profit: '#0b6b30', loss: '#a8201a' };
const WINS = { '24H': 86_400, '7D': 7 * 86_400, '30D': 30 * 86_400, All: null };
let R = null, tab = 'overview', win = '7D', data = null, evs = null, epochRows = null, at = 0, asked = '', busy = false, fetchedTo = Infinity;
bind('analytics', () => ({ tab }));
let typeOn = 'all', sizeOn = 0, shown = 50, ySub = 'yield', yOpen = true, yShown = 25;
// Backing › Books: the rxSOL row opens to its rebalance levels over SOL's price (research/01 §77).
let byOpen = { usdc: false, xsol: false };   // what backs yxSOL (§84): class rows start closed
let bkOpen = true, lvRange = '1D', sol = { range: null, at: 0, points: [], book: [] }, solBusy = false;

const view = () => html`
<div class="titlebar"><h1>Analytics <span class="livedot" data-ref="asof"></span></h1>
  <div class="seg" role="group" aria-label="Window" data-ref="wins"></div></div>
<div class="tabsbar scrolltabs" role="tablist" data-ref="tabs"></div>
<section data-pane="overview">
  <div class="num strip" data-ref="tvl"></div>
  <div class="two" style="margin-top:16px">
    <div class="card"><h2>Total value locked</h2><div data-ref="tvlplot" style="margin-top:10px"></div></div>
    <div class="mini num" data-ref="tvlbar"></div>
  </div>
  <div class="card flush" style="margin-top:16px"><div class="cardhead"><h2>Products</h2></div>
    <div class="scrollx"><table class="num tbl stk prodtbl" data-ref="prods"></table></div></div>
</section>
<section data-pane="volume" hidden>
  <div class="anhero card flush">
    <div class="anside" data-ref="volside"></div>
    <div class="anchart"><div class="eyebrow" data-ref="volcap"></div><div class="legend" data-ref="volkey"></div><div data-ref="volbars"></div></div>
  </div>
  <div class="card flush" style="margin-top:22px"><div class="cardhead"><h2>By product</h2></div>
    <div class="scrollx"><table class="num tbl stk" data-ref="voltbl"></table></div></div>
  <div class="card flush" style="margin-top:22px"><div class="cardhead"><h2>Rebalancing ${tip('Trades the pool makes to keep rxSOL in its band, at the routes’ prices or on the xSOL swap. They settle at NAV for rxSOL; the gap is the lenders’.')}</h2></div>
    <div class="scrollx"><table class="num tbl stk" data-ref="rebal"></table></div></div>
</section>
<section data-pane="revenue" hidden>
  <div class="anhero card flush">
    <div class="anside" data-ref="revside"></div>
    <div class="anchart"><div class="eyebrow" data-ref="revcap"></div><div class="legend" data-ref="revkey"></div><div data-ref="revbars"></div></div>
  </div>
  <div class="card flush" style="margin-top:22px"><div class="cardhead"><h2>By source</h2><span class="muted num" data-ref="revtot"></span></div>
    <div data-ref="revsrc"></div></div>
</section>
<section data-pane="yield" hidden>
  <div class="cards wide">
    <div class="card">
      <div class="eyebrow">Yield this epoch · projected</div>
      <div class="anbig num" data-ref="ypot"></div>
      <div class="epochbar" role="img" data-ref="yprog" aria-label="Epoch elapsed"><i data-ref="yprogi"></i></div>
      <div class="epochmeta num" data-ref="ypotsub"></div>
      <div class="ysplit" data-ref="ysrc"></div>
    </div>
    <div class="card">
      <div class="eyebrow">Settlement net · this epoch</div>
      <div class="anbig num" data-ref="yset"></div>
      <div class="ysplit" data-ref="ysetrows"></div>
    </div>
  </div>
  <div class="card flush" style="margin-top:22px"><div class="cardhead"><h2>By lend pool</h2><span class="muted num" data-ref="ynet"></span></div>
    <button type="button" class="ybook" data-ref="ybook" data-ytoggle aria-expanded="true"></button>
    <div class="ypanel" data-ref="ypanel">
      <div class="seg" role="group" aria-label="Show" data-ref="ysub"></div>
      <div data-ref="ybars"></div>
      <div class="legend" data-ref="ykey"></div>
      <div class="scrollx"><table class="num tbl stk ytbl" data-ref="ytbl"></table></div>
      <div class="pager" data-ref="ymore"></div>
    </div>
    <div data-ref="yoff"></div>
  </div>
</section>
<section data-pane="backing" hidden>
  <div class="anstrip num" data-ref="bkstrip"></div>
  <div class="card flush bycard" style="margin-top:22px" data-ref="by"></div>
  <div class="card flush" style="margin-top:22px"><div class="cardhead left"><h2>Books</h2><span class="muted">One rxSOL book per xAsset</span></div>
    <div data-ref="bkrow"></div>
    <div class="lvpanel" id="lv-sol" data-ref="lv">
      <div class="lvside num" data-ref="lvside"></div>
      <div class="lvchart"><div class="lvhead"><h3>SOL price</h3><div class="seg" role="group" aria-label="Range" data-ref="lvwins"></div></div><div data-ref="lvplot"></div></div>
    </div>
    <div data-ref="bkoff"></div></div>
  <div class="cards wide" style="margin-top:22px">
    <div class="card"><h2>Paid to lenders</h2><div class="num anpair" data-ref="yieldnums"></div><div data-ref="yieldbars"></div></div>
    <div class="card"><h2>Security</h2><dl class="num kv seckv" data-ref="security"></dl></div>
  </div>
</section>
<section data-pane="activity" hidden>
  <div class="actfilters">
    <div class="chiprow" role="group" aria-label="Type" data-ref="types"></div>
    <div class="seg" role="group" aria-label="Size" data-ref="sizes"></div>
  </div>
  <div class="card flush"><div class="scrollx"><table class="num tbl acttbl" data-ref="acts"></table></div></div>
  <div class="pager" data-ref="more"></div>
</section>`;

export function mount(root) {
  root.className = 'main stack';
  root.innerHTML = String(view());
  R = refs(root);
  R.panes = Object.fromEntries([...root.querySelectorAll('[data-pane]')].map(el => [el.dataset.pane, el]));
  root.addEventListener('click', e => {
    const t = e.target.closest('[data-tab]');
    if (t) { tab = t.dataset.tab; reflect('analytics'); return update(app.s); }
    const w = e.target.closest('[data-win]');
    if (w) { win = w.dataset.win; data = null; evs = null; load(true); return update(app.s); }
    const ty = e.target.closest('[data-type]');
    if (ty) { typeOn = ty.dataset.type; shown = 50; return update(app.s); }
    const sz = e.target.closest('[data-size]');
    if (sz) { sizeOn = Number(sz.dataset.size); shown = 50; return update(app.s); }
    if (e.target.closest('[data-more]')) { shown += 50; return update(app.s); }
    const ys = e.target.closest('[data-ysub]');
    if (ys) { ySub = ys.dataset.ysub; yShown = 25; return update(app.s); }
    if (e.target.closest('[data-ytoggle]')) { yOpen = !yOpen; return update(app.s); }
    if (e.target.closest('[data-ymore]')) { yShown += 25; return update(app.s); }
    const by = e.target.closest('[data-bytoggle]');
    if (by) { byOpen[by.dataset.bytoggle] = !byOpen[by.dataset.bytoggle]; return update(app.s); }
    if (e.target.closest('[data-bktoggle]')) { bkOpen = !bkOpen; return update(app.s); }
    const lr = e.target.closest('[data-lvrange]');
    if (lr) { lvRange = lr.dataset.lvrange; loadSol(true); return update(app.s); }
  });
  load(true);
}
export function unmount() { R = null; }

// The window's analytics, then every money event in it (newest first, 50 a page).
const CATS = 'open,add,takeout,close,trade,lend,withdraw,fill,yield,harvest,writeoff,vest';
async function load(force = false) {
  // This epoch's cards ignore the window. Page activity back to the epoch's start even on 24H.
  const len = 172_800, c = app.s?.chain;
  const epochStart = c?.now != null && c.epochEndsIn != null ? c.now - (len - Math.min(len, Math.max(0, c.epochEndsIn))) : null;
  if (busy || (!force && Date.now() - at < 15_000 && asked === win && (epochStart == null || fetchedTo <= epochStart))) return;
  busy = true; asked = win; at = Date.now();
  try {
    const a = await get('/api/analytics?window=' + win);
    if (a.ok && a.window === win) data = a;
    const since = data?.since ?? 0, floor = epochStart == null ? since : Math.min(since, epochStart), rows = [];
    for (let page = 0; page < 40; page++) {
      const r = await get(`/api/activity?cats=${CATS}&size=50&page=${page}`);
      if (!r.ok) break;
      rows.push(...r.rows);
      if (r.rows.length < 50 || (r.rows[r.rows.length - 1]?.at ?? 0) < floor) break;
    }
    if (asked === win) {
      evs = rows.filter(r => (r.at ?? 0) >= since);
      epochRows = rows.filter(r => epochStart == null || (r.at ?? 0) >= epochStart);
      fetchedTo = floor;
    }
  } finally { busy = false; }
  if (R && app.s?.ready) update(app.s);
}

// SOL's price for the levels chart, and the pool's reserve and debt over the last 30 days (the
// keeper's points, every few minutes), again every minute while Backing is open.
async function loadSol(force = false) {
  if (solBusy || (!force && sol.range === lvRange && Date.now() - sol.at < 60_000)) return;
  solBusy = true;
  const want = lvRange;
  try {
    const [r, a] = await Promise.all([get(`/api/chart?range=${want}&asset=SOL`).catch(() => null), get('/api/analytics?window=30D').catch(() => null)]);
    if (r?.points && want === lvRange) sol = { range: want, at: Date.now(), points: r.points, book: a?.points ?? sol.book };
  } finally { solBusy = false; }
  if (R && app.s?.ready) update(app.s);
}

// The SOL price s at which a book with USDC reserve R and xSOL debt D has leverage T on SOL.
// One xSOL is a·s − b (a = SOL behind it, b = hyUSD it owes; from xSOL's NAV and leverage now),
// and the book's leverage is a·s·D / (R − D(a·s − b)), so s = T(R + D·b) / (D·a(1 + T)).
// It moves only when the book's R or D changes, not with SOL. research/01 §77.
function levelAt(R0, D, m, T) {
  if (!(D > 0) || !(R0 > 0) || !(m?.nav > 0) || !(m?.lev > 1) || !(m?.sol > 0)) return null;
  const a = m.lev * m.nav / m.sol, b = m.nav * (m.lev - 1);
  return T * (R0 + D * b) / (D * a * (1 + T));
}

// One event as a trade: its type, what went in and out, its value and its fee, all from the event.
const amt = (b, re) => { const m = (b ?? '').match(re); return m ? Number(m[1].replace(/,/g, '')) : 0; };
const POOL_SOLD = new Set(['buy_route', 'hylo_sell']);
function trade(r, s) {
  const b = r.body ?? '', nav = s.market.nav, claim = s.pool?.claimValue ?? 1;
  // A sale's note says "closing fee", a buy's "protocol fee": both are the protocol's (research/01 §134).
  const pf = amt(b, /protocol fee \$([\d,.]+)/) || amt(b, /closing fee \$([\d,.]+)/), lf = amt(b, /, \$([\d,.]+) to lenders/), oob = amt(b, /out-of-band charge \$([\d,.]+)/);
  const rx = amt(b, /([\d,.]+) (?:shares of )?rxSOL/);
  const base = { cat: r.cat, at: r.at, usd: r.usd ?? 0, who: r.who, pf, lf, oob, door: 0 };
  switch (r.cat) {
    case 'open': case 'add': return { ...base, type: 'Buy', src: 'rxSOL', from: [r.usd, 'USDC'], to: [rx || r.usd, 'rxSOL'], fee: pf + lf + oob };
    case 'trade': return { ...base, type: 'Buy', src: 'rxSOL', from: [r.usd, 'USDC'], to: [rx, 'rxSOL'], fee: pf };
    case 'takeout': return { ...base, type: 'Sell', src: 'rxSOL', from: [rx, 'rxSOL'], to: [r.usd, 'USDC'], fee: pf + oob };
    case 'close': return { ...base, type: 'Sell', src: 'rxSOL', from: [null, 'rxSOL'], to: [r.usd, 'USDC'], fee: pf };
    case 'lend': { const door = r.fee > 0 ? r.fee : r.claims ? Math.max(0, (r.xsol - r.claims * claim) * nav) : 0; return { ...base, door, type: 'Lend', src: 'yxSOL', from: [r.xsol, 'xSOL'], to: [r.claims, 'yxSOL'], fee: door }; }
    case 'withdraw': { const door = r.fee > 0 ? r.fee : r.claims ? Math.max(0, (r.claims * claim - r.xsol) * nav) : 0; return { ...base, door, type: 'Withdraw', src: 'yxSOL', from: [r.claims, 'yxSOL'], to: [r.xsol, 'xSOL'], fee: door }; }
    case 'fill': return POOL_SOLD.has(r.kind)
      ? { ...base, type: 'Rebalance', src: 'rebal', sold: true, from: [r.xsol, 'xSOL'], to: [r.usd, 'USDC'], fee: 0 }
      : { ...base, type: 'Rebalance', src: 'rebal', sold: false, from: [r.usd, 'USDC'], to: [r.xsol, 'xSOL'], fee: 0 };
    case 'yield': return { ...base, type: 'Yield', badge: 'Borrow-rate harvest', src: 'yield', from: [r.usd, 'USDC'], to: [r.xsol, 'xSOL'], fee: r.fee ?? 0 };
    case 'harvest': return { ...base, type: 'Yield', badge: 'Yield harvest', src: 'yield', from: [r.usd, 'USDC'], to: [r.xsol, 'xSOL'], fee: r.fee ?? 0 };
    case 'writeoff': return { ...base, type: 'Write-off', src: 'writeoff', from: [r.xsol, 'xSOL'], to: [null, ''], fee: 0 };
    default: return null;
  }
}

// Buckets: an hour on 24H, a day otherwise.
const bucketOf = () => (win === '24H' ? 3600 : 86_400);
const label = t => (win === '24H' ? clock(t) : day(t));
const sum = (list, f) => list.reduce((a, x) => a + (f(x) || 0), 0);
const key = items => html`${items.map(i => html`<span><i style="background:${i.color}"></i>${i.name}${i.pct !== undefined ? html` <b class="num">${pct(i.pct)}</b>` : ''}</span>`)}`;
const thin = parts => {
  const t = sum(parts, p => Math.max(0, p.v));
  return html`<div class="thinbar" role="img" aria-label="${parts.map(p => `${p.name} ${t > 0 ? Math.round(p.v / t * 100) : 0}%`).join(', ')}">${parts.filter(p => p.v > 0).map(p => html`<span style="flex:${p.v};background:${p.color}"></span>`)}</div>`;
};
function byBucket(list, series) {
  const step = bucketOf(), m = new Map();
  for (const x of list) { const k = Math.floor(x.at / step) * step; const o = m.get(k) ?? {}; for (const s of series) o[s.id] = (o[s.id] ?? 0) + Math.max(0, s.of(x)); m.set(k, o); }
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}
function side({ cap, total, list, bucketed, parts, what }) {
  const days = Math.max(1, (data.now.at - Math.max(data.since, data.points[0]?.at ?? data.now.at)) / 86_400);
  const best = bucketed.reduce((a, [k, o]) => { const v = sum(Object.values(o), x => x); return v > a.v ? { k, v } : a; }, { k: 0, v: 0 });
  const t = sum(parts, p => Math.max(0, p.v));
  return html`<div class="eyebrow">${cap}</div><div class="anbig num">${usd(total)}</div>
    <div class="small muted num">${win === '24H' ? '' : `≈ ${usdK(total / days)} a day · `}best ${win === '24H' ? 'hour' : 'day'} <b class="ink">${usdK(best.v)}</b>${best.k ? ` (${label(best.k)})` : ''} · ${list.length} ${what}</div>
    <div class="grow"></div>
    <div class="eyebrow" style="margin-top:22px">Where ${cap.startsWith('Revenue') ? 'it comes from' : 'the volume is'}</div>
    ${thin(parts)}<div class="legend tight">${key(parts.filter(p => p.v > 0).map(p => ({ ...p, pct: t > 0 ? p.v / t * 100 : 0 })))}</div>`;
}

// Sparklines for the products table.
function spark(vals, color) {
  const v = vals.filter(Number.isFinite);
  if (v.length < 2) return '';
  const lo = Math.min(...v), hi = Math.max(...v), W = 110, H = 30, X = i => (i / (v.length - 1)) * W, Y = x => H - 2 - ((x - lo) / (hi - lo || 1)) * (H - 4);
  const d = v.map((x, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(x).toFixed(1)}`).join('');
  return html`<svg class="spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true"><path d="${d}V${H}H0Z" fill="${color}" opacity=".12"></path><path d="${d}" fill="none" stroke="${color}" stroke-width="1.6"></path></svg>`;
}

// A Solana epoch on this fork: 432,000 slots at 0.4s. Yield vests when it ends (research/01 §74, §98).
const EPOCH_SECS = 172_800;
function epochClock(s) {
  const now = s.chain?.now ?? 0, endsIn = Math.max(0, s.chain?.epochEndsIn ?? 0), cur = s.chain?.epoch ?? 0;
  const start = now - (EPOCH_SECS - Math.min(endsIn, EPOCH_SECS));
  const of = t => (!t || t >= start ? cur : cur - (Math.floor((start - t) / EPOCH_SECS) + 1));
  const ofEvent = r => (r.epoch > 0 ? r.epoch : of(r.at));
  const endOf = n => start + EPOCH_SECS * (n - cur + 1);
  return { now, endsIn, cur, start, of, ofEvent, endOf };
}
const vestPhrase = sec => {
  if (!(sec > 30)) return 'when this epoch ends';
  if (sec < 3600) return `in ~${Math.max(1, Math.round(sec / 60))}m`;
  if (sec < 48 * 3600) return `in ~${Math.max(1, Math.round(sec / 3600))}h`;
  return `in ~${Math.max(1, Math.round(sec / 86400))}d`;
};
const dated = unix => `${day(unix)} ${new Date(unix * 1000).getFullYear()}`;
// Gross yield to lenders in these events: charges and the Earn Pool's net, and borrow interest as
// whatever of the converted pot is left. The protocol's 5% is taken before interest reaches the pot
// (interest.rs), so its dollar cut is that remainder times 0.05/0.95. Charges are entirely the
// lenders' (research/01 §95). `extra` is USDC still waiting to be converted, this epoch only.
// Each epoch's vest transaction (the keeper's settle_epoch, recorded as a 'vest' row; research/01 §99).
const TX = sig => `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent('http://127.0.0.1:8899')}`;
const ARROW = raw('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"></path></svg>');
function yieldParts(rows, s, extra = 0) {
  const trades = rows.map(r => trade(r, s)).filter(Boolean);
  const charges = sum(trades, t => t.lf + t.oob);
  const harvests = rows.filter(r => r.cat === 'harvest');
  const earn = sum(harvests, r => Math.max(0, (r.usd ?? 0) - (r.fee ?? 0)));
  const earnFee = sum(harvests, r => Math.max(0, r.fee ?? 0));
  const delivered = sum(rows.filter(r => r.cat === 'yield'), r => r.usd ?? 0);
  const interest = Math.max(0, delivered + extra - charges - earn);
  return { charges, interest, earn, total: charges + interest + earn, proto: interest * (0.05 / 0.95) + earnFee };
}
function fillNet(fills, offs) {
  const gained = sum(fills, f => Math.max(0, f.lendersUsd)), paid = sum(fills, f => Math.max(0, -f.lendersUsd)), lost = sum(offs, r => r.usd ?? 0);
  return { gained, paid, lost, net: gained - paid - lost };
}
// Activity rows carry the settlement in the sentence, not as a field. Used when the window starts
// after the epoch did, so /api/analytics has not sent the earlier fills.
function fillNetFromBodies(rows) {
  let gained = 0, paid = 0, lost = 0;
  for (const r of rows) {
    if (r.cat === 'writeoff') lost += r.usd ?? 0;
    else if (r.cat === 'fill') {
      const m = (r.body ?? '').match(/lenders (gained|paid) \$([\d,.]+)/);
      if (!m) continue;
      const v = Number(m[2].replace(/,/g, ''));
      if (m[1] === 'gained') gained += v; else paid += v;
    }
  }
  return { gained, paid, lost, net: gained - paid - lost };
}
const yline = (name, v) => {
  const z = Math.abs(v) < 0.005;
  return html`<div class="yline"><span>${name}</span><b class="num ${z ? '' : v < 0 ? 'down' : 'up'}">${z ? usd(0) : signedUsd(v)}</b></div>`;
};

export function update(s) {
  if (!R) return;
  load();
  setHTML(R.wins, html`${Object.keys(WINS).map(w => html`<button type="button" data-win="${w}" aria-pressed="${win === w}">${w}</button>`)}`);
  setHTML(R.tabs, html`${TABS.map(([k, l]) => html`<button type="button" role="tab" data-tab="${k}" aria-selected="${tab === k}">${l}</button>`)}`);
  setHTML(R.asof, s.ready ? html`<i></i>Data as of ${clock(s.chain.now)}` : '');
  for (const [k, el] of Object.entries(R.panes)) el.hidden = k !== tab;
  const d = data;
  if (!d?.now || !evs) { setHTML(R.tvl, html`<div><b class="na">Loading…</b></div>`); return; }
  const m = s.market, nav = m.nav, p = s.pool ?? {}, b = p.borrow ?? {}, book = s.shorts.find(x => x.perShare > 0) ?? null;
  const T = evs.map(r => trade(r, s)).filter(Boolean);
  const rebal = d.fills.filter(f => f.kind !== 'net');
  const lendersSpread = sum(rebal, f => f.lendersUsd);
  // What reaches lenders as xSOL (the Yield events) is their pot: borrow interest and the charges
  // paid to lenders together. The charges are counted where they are paid, so interest is the rest.
  const delivered = sum(T.filter(t => t.type === 'Yield'), t => t.usd), charges = sum(T, t => t.lf + t.oob);
  const interestK = delivered > 0 ? Math.max(0, delivered - charges) / delivered : 0;
  const revenue = sum(T, t => t.pf + t.lf + t.oob + t.door) + delivered * interestK + Math.max(0, lendersSpread);

  if (tab === 'overview') {
    const tvlOf = q => q.idle * q.nav + q.cash + (q.earning ?? 0);
    const tvl = tvlOf(d.now), first = d.points.find(q => tvlOf(q) > 0);
    const chg = first ? (tvl / tvlOf(first) - 1) * 100 : null;
    // Four tiles, then the chart beside the split by product (research/01 §83).
    const reserve = p.reserve ?? 0, owed = (p.debt ?? 0) * nav;
    setHTML(R.tvl, html`
      <div><b>${usd(tvl, 0)}</b><span>Total value locked ${chg === null ? '' : html`<span class="${chg < 0 ? 'down' : 'up'}">${signedPct(chg, 1)}</span> ${win}`}</span></div>
      <div><b>${usdK(revenue)}</b><span>Revenue, ${win}</span></div>
      <div><b>${owed > 0 ? pct(reserve / owed * 100, 1) : '–'}</b><span>Pool CR ${tip('The USDC behind rxSOL over the xSOL it owes lenders, at NAV.')}</span></div>
      <div><b>${apyPct(yxApy(p))}</b><span>yxSOL APY ${tip('While the borrow rate is on, how much more xSOL one yxSOL gains over a year at this epoch’s pace. When the rate is 0, this drops to the xSOL already earned and still to be collected. It does not go to zero.')}</span></div>`);
    timeChart(R.tvlplot, { rows: [...d.points, d.now].filter(q => tvlOf(q) > 0).map(q => ({ t: q.at, v: [tvlOf(q)] })), series: [{ name: 'Total value locked', color: C.ink, area: 0.1, width: 1.8 }], tags: [{ y: tvlOf(d.now), text: usdK(tvlOf(d.now)), color: C.ink, fg: '#ffe3dc' }], fmt: v => usdK(v), zero: false, label: `Total value locked over ${win === 'All' ? 'all time' : 'the last ' + win}` });
    const pot = b.pot ?? 0, equity = Math.max(0, reserve - owed), lenders = owed + d.now.idle * nav + pot, protocol = Math.max(0, d.now.cash - reserve - pot);
    const parts = [{ name: 'rxSOL', v: equity, color: C.claret }, { name: 'yxSOL', v: lenders, color: C.gold }, { name: 'Protocol', v: protocol, color: C.grey }];
    const tot = sum(parts, x => x.v);
    setHTML(R.tvlbar, html`<h3>Value locked by product</h3>
      <div class="splitbar">${parts.filter(x => x.v > 0).map(x => html`<i style="flex:${x.v};background:${x.color}"></i>`)}</div>
      ${parts.map(x => html`<div class="legrow"><i style="background:${x.color}"></i><span>${x.name}</span><b>${usdK(x.v)}</b><em>${tot > 0 ? pct(x.v / tot * 100) : '0%'}</em></div>`)}
      <div class="grow"></div>
      <dl class="rows"><dt>Borrow rate</dt><dd>${pct(b.rate ?? 0, 2)} APR</dd><dt>Open interest</dt><dd>${usdK(reserve)}</dd></dl>`);

    // rxSOL's price over the window: the book's value over rxSOL in circulation then.
    const supplyNow = book?.shares ?? 0;
    const supplyAt = t => {
      let n = supplyNow;
      for (const x of T) if (x.at > t) { if (x.cat === 'open' || x.cat === 'add') n -= x.to[0] ?? 0; else if (x.cat === 'takeout') n += x.from[0] ?? 0; }
      return n;
    };
    const pts = [...d.points, d.now];
    const rxPx = pts.map(q => { const n = supplyAt(q.at), r = q.reserve ?? q.cash; return n > 0.5 && r > 0 ? Math.max(0, (r - q.debt * q.nav) / n) : NaN; });
    // yxSOL is priced in xSOL (the claim). claim × NAV is xSOL's dollar price, which is what this row was showing.
    const yxPx = pts.map(q => q.claim);
    const chgOf = arr => { const v = arr.filter(x => Number.isFinite(x) && x > 0); return v.length > 1 ? (v[v.length - 1] / v[0] - 1) * 100 : null; };
    const row = (sym, kind, price, cap, c, metric, metricLabel, trend, href) => html`<tr>
      <td data-l="Product"><a class="assetcell plain" href="${href}"><img src="${iconOf(sym)}" alt="" width="26" height="26"><b>${sym}</b><span class="tag soft">${kind}</span></a></td>
      <td data-l="Price" class="r">${price}</td>
      <td data-l="Market cap" class="r b">${usdK(cap)}</td>
      <td data-l="${win} change" class="r">${c === null ? '–' : html`<span class="${c < 0 ? 'down' : 'up'}">${signedPct(c, 2)}</span>`}</td>
      <td data-l="Key metric" class="r">${metric}<div class="small muted">${metricLabel}</div></td>
      <td data-l="Trend" class="r">${trend}</td></tr>`;
    setHTML(R.prods, html`<thead><tr><th>Product</th><th class="r">Price</th><th class="r">Market cap</th><th class="r">${win} change</th><th class="r">Key metric</th><th class="r">Trend</th></tr></thead><tbody>
      ${row('rxSOL', 'Short', book ? usd(book.perShare, 4) : '–', book?.value ?? 0, chgOf(rxPx), book?.lev ? lev(book.lev, 2) : '–', 'Leverage on SOL', spark(rxPx, C.claret), '/short')}
      ${row('yxSOL', 'Lend', html`${num(p.claimValue ?? 1, 4)} <span class="muted">xSOL</span>`, (p.lent ?? 0) * (p.claimValue ?? 1) * nav, chgOf(yxPx), apyPct(yxApy(p)), 'APY', spark(yxPx, C.gold), '/lend')}
    </tbody>`);
  }

  if (tab === 'volume') {
    const S = [
      { id: 'rx', name: 'rxSOL', color: C.claret, of: x => (x.src === 'rxSOL' ? x.usd : 0) },
      { id: 'yx', name: 'yxSOL', color: C.gold, of: x => (x.src === 'yxSOL' ? x.usd : 0) },
      { id: 'rb', name: 'Rebalancing', color: C.teal, of: x => (x.src === 'rebal' ? x.usd : 0) },
    ];
    const list = T.filter(x => ['rxSOL', 'yxSOL', 'rebal'].includes(x.src)), total = sum(list, x => x.usd);
    const bk = byBucket(list, S);
    setHTML(R.volside, side({ cap: `Volume · ${win}`, total, list, bucketed: bk, what: 'trades', parts: S.map(x => ({ name: x.name, color: x.color, v: sum(list, x.of) })) }));
    setHTML(R.volcap, `Volume per ${win === '24H' ? 'hour' : 'day'}, by product`);
    setHTML(R.volkey, key(S));
    barChart(R.volbars, { bars: bk.map(([k, o]) => ({ name: label(k), parts: S.map(x => ({ v: o[x.id] ?? 0, color: x.color })), text: `${label(k)}  ${S.map(x => `${x.name} ${usdK(o[x.id] ?? 0)}`).join(' · ')}` })), fmt: usdK, label: 'Volume', empty: 'No trades in this window' });
    const r3 = (name, sub, a, bb, aL, bL, href) => html`<tr><td data-l="Product"><a class="plain b" href="${href}">${name}</a><div class="small muted">${sub}</div></td>
      <td data-l="${aL}" class="r">${usd(a, 0)}<div class="small muted">${aL}</div></td><td data-l="${bL}" class="r">${usd(bb, 0)}<div class="small muted">${bL}</div></td><td data-l="Total" class="r b">${usd(a + bb, 0)}</td></tr>`;
    const f = (src, type) => sum(T.filter(x => x.src === src && (type === undefined || x.type === type)), x => x.usd);
    const rs = T.filter(x => x.src === 'rebal');
    setHTML(R.voltbl, html`<thead><tr><th>Product</th><th class="r">In</th><th class="r">Out</th><th class="r">Total</th></tr></thead><tbody>
      ${r3('rxSOL', 'Bought and sold', f('rxSOL', 'Buy'), f('rxSOL', 'Sell'), 'Bought', 'Sold', '/short')}
      ${r3('yxSOL', 'Lent and withdrawn', f('yxSOL', 'Lend'), f('yxSOL', 'Withdraw'), 'Lent', 'Withdrawn', '/lend')}
      ${r3('Rebalancing', 'The pool’s own trades', sum(rs.filter(x => !x.sold), x => x.usd), sum(rs.filter(x => x.sold), x => x.usd), 'xSOL bought', 'xSOL sold', '/analytics')}
      <tr class="tot"><td>Total</td><td class="r">${usd(sum(list.filter(x => ['Buy', 'Lend'].includes(x.type) || (x.src === 'rebal' && !x.sold)), x => x.usd), 0)}</td><td class="r">${usd(sum(list.filter(x => ['Sell', 'Withdraw'].includes(x.type) || (x.src === 'rebal' && x.sold)), x => x.usd), 0)}</td><td class="r b">${usd(total, 0)}</td></tr></tbody>`);
    const KIND = { buy_route: 'Buy route', sell_route: 'Sell route', hylo_buy: "xSOL swap, pool bought", hylo_sell: "xSOL swap, pool sold", close_fill: 'Close fill' };
    const kinds = Object.keys(KIND).map(k => { const f2 = rebal.filter(x => x.kind === k), vol = sum(f2, x => x.usd); return { k, n: f2.length, vol, avg: vol > 0 ? sum(f2, x => x.bps * x.usd) / vol : null, lenders: sum(f2, x => x.lendersUsd) }; }).filter(r => r.n);
    const pnl = v => (Math.abs(v) < 0.005 ? '–' : html`<span class="${v > 0 ? 'up' : 'down'}">${signedUsd(v)}</span>`);
    setHTML(R.rebal, html`<thead><tr><th>Route</th><th class="r">Fills</th><th class="r">Against NAV</th><th class="r">Volume</th><th class="r">To lenders</th></tr></thead>
      <tbody>${kinds.length ? kinds.map(r => html`<tr><td data-l="Route">${KIND[r.k]}</td><td data-l="Fills" class="r">${r.n}</td><td data-l="Against NAV" class="r">${r.avg === null ? '–' : bps(r.avg)}</td><td data-l="Volume" class="r b">${usd(r.vol, 0)}</td><td data-l="To lenders" class="r">${pnl(r.lenders)}</td></tr>`) : emptyRow(5, 'No rebalancing in this window.')}</tbody>`);
  }

  if (tab === 'revenue') {
    const SRC = [
      { id: 'open', name: 'Opening fees', to: 'protocol', color: C.claret, of: x => (x.type === 'Buy' ? x.pf : 0) },
      { id: 'close', name: 'Closing fees', to: 'protocol', color: C.rose, of: x => (x.type === 'Sell' ? x.pf : 0) },
      { id: 'interest', name: 'Borrow interest', to: 'lenders', color: C.gold, of: x => (x.type === 'Yield' ? x.usd * interestK : 0) },
      { id: 'door', name: 'Lend and withdraw fees', to: 'protocol', color: C.sea, of: x => x.door },
    ];
    const list = T.filter(x => SRC.some(s2 => s2.of(x) > 0));
    const bk = byBucket(list, SRC);
    const parts = SRC.map(x => ({ name: x.name, color: x.color, v: sum(T, x.of) }));
    if (lendersSpread > 0.005) parts.push({ name: 'Route spread', color: C.profit, v: lendersSpread });
    const total = sum(parts, x => x.v);
    setHTML(R.revside, side({ cap: `Revenue · ${win}`, total, list, bucketed: bk, what: 'paying trades', parts }));
    setHTML(R.revcap, `Revenue per ${win === '24H' ? 'hour' : 'day'}`);
    setHTML(R.revkey, key(SRC.filter(x => sum(T, x.of) > 0)));
    barChart(R.revbars, { bars: bk.map(([k, o]) => ({ name: label(k), parts: SRC.map(x => ({ v: o[x.id] ?? 0, color: x.color })), text: `${label(k)}  ${usd(sum(Object.values(o), v => v))}` })), fmt: usdK, label: 'Revenue', empty: 'No revenue in this window yet' });
    setHTML(R.revtot, `${win} · ${usd(total)}`);
    const group = (title, rows) => {
      const g = sum(rows, r => r.v), top = Math.max(...rows.map(r => r.v), 1e-9);
      return html`<div class="srcgroup"><div class="srchead"><span><i style="background:${rows[0]?.color ?? C.grey}"></i>${title}</span><span class="num">${usd(g)} · ${total > 0 ? pct(g / total * 100) : '0%'}</span></div>
        ${rows.map(r => html`<div class="srcrow"><span>${r.name}</span><span class="srcbar"><span style="width:${(r.v / top * 100).toFixed(1)}%;background:${r.color}"></span></span><b class="num">${usd(r.v)}</b></div>`)}</div>`;
    };
    const L2 = parts.filter(x => SRC.find(s2 => s2.name === x.name)?.to !== 'protocol'), P2 = parts.filter(x => SRC.find(s2 => s2.name === x.name)?.to === 'protocol');
    setHTML(R.revsrc, html`${group('To lenders', L2)}${group('To the protocol', P2)}`);
  }

  if (tab === 'yield') {
    // This epoch, gross, apart from what settlements already did to the books (research/01 §98, §99).
    // A loss has already lowered what yxSOL pays, unless this yield covers it. What is left reaches
    // the price when the epoch vests. The window still drives the row's yield and settlement columns.
    const clockE = epochClock(s);
    const epochEv = (epochRows ?? evs).filter(r => clockE.ofEvent(r) === clockE.cur);
    const cur = yieldParts(epochEv, s, b.pot ?? 0);
    const elapsed = EPOCH_SECS > 0 ? Math.max(0, Math.min(100, (1 - clockE.endsIn / EPOCH_SECS) * 100)) : 0;
    R.yprogi.style.width = elapsed.toFixed(1) + '%';
    R.yprog.setAttribute('aria-label', `${Math.round(elapsed)}% of epoch ${clockE.cur} elapsed`);
    setHTML(R.ypot, html`<span class="${cur.total > 0.005 ? 'up' : ''}">${signedUsd(cur.total)}</span><span class="epno">epoch ${clockE.cur || '–'}</span>`);
    setHTML(R.ypotsub, html`<span>${Math.round(elapsed)}% elapsed</span><span>vests into yxSOL ${vestPhrase(clockE.endsIn)}</span>`);
    setHTML(R.ysrc, html`${yline('Borrow interest', cur.interest)}${yline('Earn Pool', cur.earn)}`);
    const covers = (d.since ?? 0) <= clockE.start;
    const epochSet = covers
      ? fillNet(d.fills.filter(f => f.kind !== 'net' && f.at >= clockE.start), (d.writeOffs ?? []).filter(r => (r.at ?? 0) >= clockE.start))
      : fillNetFromBodies(epochEv);
    setHTML(R.yset, html`<span class="${epochSet.net < -0.005 ? 'down' : epochSet.net > 0.005 ? 'up' : ''}">${signedUsd(epochSet.net)}</span>`);
    setHTML(R.ysetrows, html`${yline('Gained', epochSet.gained)}${yline('Paid', -epochSet.paid)}${yline('Written off', -epochSet.lost)}`);
    const winY = yieldParts(evs, s, 0);
    const fills = d.fills.filter(f => f.kind !== 'net' && Math.abs(f.lendersUsd) >= 0.000001);
    const winSet = fillNet(fills, d.writeOffs ?? []);
    setHTML(R.ynet, `${win} net to lenders · ${signedUsd(winY.total + winSet.net)}`);
    const chev = html`<svg class="ychev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 15l6-6 6 6"></path></svg>`;
    R.ybook.setAttribute('aria-expanded', String(yOpen));
    R.ybook.setAttribute('aria-label', `${yOpen ? 'Hide' : 'Show'} the yxSOL pool’s yield`);
    setHTML(R.ybook, html`<span class="assetcell"><img src="${iconOf('yxSOL')}" alt="" width="34" height="34"><span><b>yxSOL pool</b><span class="small muted">xSOL lent to shorts on SOL</span></span></span>
      <span class="num ywide"><b>${usd(winY.total)}</b><span class="small muted">yield · ${win}</span></span>
      <span class="num ywide"><b>~${usd(cur.total)}</b><span class="small muted">this epoch · projected</span></span>
      <span class="num ywide"><b class="${winSet.net < -0.005 ? 'down' : winSet.net > 0.005 ? 'up' : ''}">${signedUsd(winSet.net)}</b><span class="small muted">settlement net · ${win}</span></span>${chev}`);
    R.ypanel.hidden = !yOpen;
    setHTML(R.yoff, html`${[['xBTC', 'shorts on Bitcoin'], ['xHYPE', 'shorts on HYPE'], ['xZEC', 'shorts on Zcash']].map(([x, u]) => html`<div class="ybook off"><span class="assetcell"><img src="${iconOf(x)}" alt="" width="34" height="34"><span><b>y${x} pool</b><span class="small muted">${x} lent to ${u}</span></span></span><span class="muted small">Not live yet</span></div>`)}`);
    if (yOpen) {
      const yieldOn = ySub !== 'settle';
      setHTML(R.ysub, html`${[['yield', 'Yield'], ['settle', 'Settlements']].map(([k, l]) => html`<button type="button" data-ysub="${k}" aria-pressed="${(k === 'settle') !== yieldOn}">${l}</button>`)}`);
      if (yieldOn) {
        let first = clockE.cur;
        if ((d.since ?? 0) > 0) first = Math.min(clockE.cur, Math.max(clockE.cur - 39, clockE.of(d.since)));
        else {
          const times = evs.map(r => r.at).filter(t => t > 0);
          if (times.length) first = Math.max(clockE.cur - 39, Math.min(...times.map(t => clockE.of(t))));
        }
        const epochs = [];
        for (let n = first; n <= clockE.cur; n++) {
          const part = n === clockE.cur ? cur : yieldParts(evs.filter(r => clockE.ofEvent(r) === n), s, 0);
          epochs.push({ n, projected: n === clockE.cur, at: clockE.endOf(n), ...part });
        }
        barChart(R.ybars, {
          bars: epochs.map(e => ({
            name: day(e.at),
            parts: [{ v: e.total, color: C.gold, fade: e.projected ? 'rgba(118,93,0,.32)' : null, dash: e.projected }],
            text: e.projected ? `Epoch ${e.n}, in progress: about ${usd(e.total)} projected` : `Epoch ${e.n}, ${dated(e.at)}: ${usd(e.total)} to lenders`,
          })),
          fmt: usdK, label: `Yield to lenders per epoch over ${win === 'All' ? 'all time' : win}, with epoch ${clockE.cur} projected`, empty: 'No yield to lenders in this window yet',
        });
        setHTML(R.ykey, html`<span><i style="background:${C.gold}"></i>Yield to lenders</span><span><i class="dash"></i>Projected (epoch in progress)</span>`);
        const rows = [...epochs].reverse().filter(e => e.projected || e.total >= 0.005);
        setHTML(R.ytbl, html`<thead><tr><th>Epoch</th><th>Date</th><th class="r">To lenders</th><th class="r ywide">Protocol’s 5%</th><th class="r ywide">Tx</th></tr></thead><tbody>
          ${rows.length ? rows.slice(0, yShown).map(e => html`<tr>
            <td data-l="Epoch" class="${e.projected ? 'gold' : ''}">${e.n}${e.projected ? ' *' : ''}</td>
            <td data-l="Date" class="muted">${e.projected ? 'in progress' : dated(e.at)}</td>
            <td data-l="To lenders" class="r ${e.projected ? 'gold' : 'b'}">${e.projected ? `~${usd(e.total)}` : usd(e.total)}</td>
            <td data-l="Protocol’s 5%" class="r ywide muted">${e.projected ? '–' : usd(e.proto)}</td>
            <td data-l="Tx" class="r ywide muted">${(() => { const v = e.projected ? null : (evs ?? []).find(r => r.cat === 'vest' && r.epoch === e.n && r.sig); return v ? html`<a class="muted" href="${TX(v.sig)}" target="_blank" rel="noopener noreferrer" aria-label="Open epoch ${e.n}'s vest on the local fork">${shortAddr(v.sig)} ${ARROW}</a>` : '–'; })()}</td></tr>`) : emptyRow(5, 'No yield in this window.')}</tbody>`);
        setHTML(R.ymore, rows.length > yShown ? html`<span class="muted num">${yShown} of ${rows.length}</span><button type="button" class="btn quiet" data-ymore>Show more</button>` : '');
      } else {
        const step = bucketOf();
        const offs = d.writeOffs ?? [];
        const list = [...fills.map(f => ({ at: f.at, v: f.lendersUsd, xsol: f.xsol, kind: f.kind })), ...offs.map(r => ({ at: r.at, v: -(r.usd ?? 0), xsol: r.xsol ?? 0, kind: 'writeoff' }))].sort((a, c) => c.at - a.at);
        const m2 = new Map();
        for (const x of list) { const k = Math.floor(x.at / step) * step; m2.set(k, (m2.get(k) ?? 0) + x.v); }
        const bars = [...m2.entries()].sort((a, c) => a[0] - c[0]).map(([k, v]) => ({ name: label(k), v, text: `${label(k)}  ${signedUsd(v)} to lenders` }));
        signedBars(R.ybars, { bars, fmt: v => (v > 0 ? '+' : '') + usdK(v), label: 'Settlement net', empty: 'Nothing settled against lenders in this window', up: C.profit, down: C.loss });
        setHTML(R.ykey, key([{ name: 'Gained by lenders', color: C.profit }, { name: 'Paid by lenders', color: C.loss }]));
        const KIND = { buy_route: 'Buy route', sell_route: 'Sell route', hylo_buy: "xSOL swap", hylo_sell: "xSOL swap", close_fill: 'Close fill', writeoff: 'Wiped book' };
        const act = x => (x.kind === 'writeoff' ? ['Write-off', 'write-off'] : x.v >= 0 ? ['Gained', 'buy'] : ['Paid', 'sell']);
        setHTML(R.ytbl, html`<thead><tr><th>Time</th><th>Action</th><th class="ywide">From</th><th class="r ywide">xSOL</th><th class="r">Lenders</th></tr></thead><tbody>
          ${list.length ? list.slice(0, yShown).map(x => { const [a, c] = act(x); return html`<tr><td data-l="Time" class="muted">${day(x.at)}, ${clock(x.at)}</td><td data-l="Action"><span class="tbadge t-${c}">${a}</span></td><td data-l="From" class="ywide">${KIND[x.kind] ?? x.kind}</td><td data-l="xSOL" class="r ywide">${num(x.xsol, 0)}</td><td data-l="Lenders" class="r b"><span class="${x.v < 0 ? 'down' : 'up'}">${signedUsd(x.v, Math.abs(x.v) < 1 ? 4 : 2)}</span></td></tr>`; }) : emptyRow(5, 'Nothing settled against lenders in this window.')}</tbody>`);
        setHTML(R.ymore, list.length > yShown ? html`<span class="muted num">${yShown} of ${list.length}</span><button type="button" class="btn quiet" data-ymore>Show more</button>` : '');
      }
    }
  }

  if (tab === 'backing') {
    const reserve = p.reserve ?? 0, owed = (p.debt ?? 0) * nav, fees = p.fees ?? {};
    setHTML(R.bkstrip, html`
      <div><span class="eyebrow">USDC reserve</span><b>${usdK(reserve)}</b></div>
      <div><span class="eyebrow">Owed to lenders</span><b>${usdK(owed)}</b><span class="muted small">${num(p.debt ?? 0)} xSOL</span></div>
      <div><span class="eyebrow">Pool CR</span><b>${owed > 0 ? pct(reserve / owed * 100, 1) : '–'}</b></div>
      <div><span class="eyebrow">Written off ${tip('Debt that wiped shorts could not buy back, which lenders carry. There is no automatic backstop: the protocol may choose to cover a loss, and nothing makes it.')}</span><b>${usdK((fees.badDebt ?? 0) * nav)}</b><span class="muted small">${num(fees.badDebt ?? 0, 0)} xSOL · ${usdK(fees.covered ?? 0)} covered by the protocol</span></div>`);
    // What backs yxSOL (research/01 §84): everything the pool holds for lenders, by class. USDC is
    // the rxSOL book's reserve plus any USDC waiting to be delivered; xSOL is what sits idle, not lent.
    {
      const wait = b.pot ?? 0, idleUsd = (p.idle ?? 0) * nav, usdc = reserve + wait, tot = usdc + idleUsd, worth = (p.lent ?? 0) * (p.claimValue ?? 1) * nav;
      const sh = v => (tot > 0 ? pct(v / tot * 100, 1) : '–');
      const down = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg>`;
      const cls = (key, sym, v, color, subs) => html`<button type="button" class="byrow num" data-bytoggle="${key}" aria-expanded="${String(byOpen[key])}" aria-controls="by-${key}" aria-label="${byOpen[key] ? 'Hide' : 'Show'} what the ${sym} is">
          <span class="assetcell"><img src="${iconOf(sym)}" alt="" width="22" height="22"><b>${sym}</b></span><b>${usdK(v)}</b><span class="muted">${sh(v)}</span><span class="bychev">${down}</span></button>
        ${byOpen[key] ? html`<div class="bysub num" id="by-${key}">${subs.filter(Boolean).map(([name, note, x]) => html`<span><span>${name}</span><span class="small muted">${note}</span></span><span class="bybar" aria-hidden="true"><i style="width:${tot > 0 ? (x / tot * 100).toFixed(1) : 0}%;background:${color}"></i></span><span>${usdK(x)}</span><span class="muted">${sh(x)}</span><span></span>`)}</div>` : ''}`;
      setHTML(R.by, html`<div class="byhead"><h2><img src="${iconOf('yxSOL')}" alt="" width="24" height="24">What backs yxSOL</h2><b class="num">${usdK(tot)}</b>
          <span class="num small muted">${worth > 0 ? html`${pct(tot / worth * 100, 1)} of the ${usdK(worth)} yxSOL is worth` : 'Nothing lent yet'} ${tip('Everything held behind yxSOL, over what yxSOL is worth. Pool CR counts only the xSOL lent to shorts, so it reads higher.', 'About this figure')}</span></div>
        <div class="bybody"><div class="bysplit" role="img" aria-label="USDC ${sh(usdc)}, xSOL ${sh(idleUsd)}"><i style="flex:${Math.max(usdc, 0.0001)};background:${C.claret}"></i><i style="flex:${Math.max(idleUsd, 0.0001)};background:${C.teal}"></i></div>
          ${cls('usdc', 'USDC', usdc, C.claret, [['Reserve of the rxSOL book', `Secures ${num(p.debt ?? 0)} xSOL lent to shorts`, reserve], wait > 0.005 && ['Waiting to be delivered', 'Lenders’ USDC that becomes xSOL', wait]])}
          ${cls('xsol', 'xSOL', idleUsd, C.teal, [['Idle in the pool', `${num(p.idle ?? 0)} xSOL, not lent`, idleUsd]])}</div>`);
    }
    const L = ladder(paramsOf(s)), lo = 2, hi = 4.4, X = v => (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * 100;
    const v = book?.lev ?? null, status = v === null ? '–' : v > L.sell * 1.002 ? 'Over band' : v < L.buy * 0.998 ? 'Under band' : 'In band';   // the routes hold it at the edge it crossed
    const tone = status === 'In band' ? 'up' : 'down';
    const meter = html`<div class="band" role="img" aria-label="Book leverage ${v === null ? 'not set' : lev(v, 2)} on SOL, ${status.toLowerCase()}, band ${lev(L.buy, 2)} to ${lev(L.sell, 2)}"><div class="bandtop"><b class="num ${tone}">${v === null ? '–' : lev(v, 2)}</b><span class="bandstat ${tone}">${status}</span></div>
      <div class="bandbar"><span class="zone" style="left:${X(L.buy)}%;width:${X(L.sell) - X(L.buy)}%"></span>${v === null ? '' : html`<span class="tick" style="left:${X(v)}%"></span>`}</div>
      <div class="bandlab num"><span>${lev(L.buy, 2)}</span><span>${lev(L.sell, 2)}</span></div></div>`;
    const chev = html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg>`;
    const bookRow = (sym, under, live) => html`<div class="bookrow ${live ? '' : 'off'}">
      <span class="assetcell"><img src="${iconOf('r' + sym)}" alt="" width="30" height="30"><span><b>r${sym}</b><span class="small muted">${under}</span></span></span>
      ${live ? html`<span class="num"><b>${usd(m.sol)}</b><span class="small muted">Pyth price</span></span>
        <span class="num"><b>${usdK(reserve)}</b><span class="small muted">USDC reserve</span></span>${meter}
        <button type="button" class="bkchev" data-bktoggle aria-expanded="${bkOpen}" aria-controls="lv-sol" aria-label="${bkOpen ? 'Hide' : 'Show'} rxSOL rebalance levels">${chev}</button>` : html`<span class="muted small">Not live yet</span>`}</div>`;
    setHTML(R.bkrow, bookRow('xSOL', 'Short on SOL', true));
    setHTML(R.bkoff, html`${bookRow('xBTC', 'Short on Bitcoin', false)}${bookRow('xHYPE', 'Short on HYPE', false)}${bookRow('xZEC', 'Short on Zcash', false)}`);
    R.lv.hidden = !bkOpen;
    if (bkOpen) {
      loadSol();
      const R0 = p.reserve ?? 0, D0 = p.debt ?? 0;
      const dl = levelAt(R0, D0, m, L.sell), rl = levelAt(R0, D0, m, L.buy);
      const from = v => (v === null ? '' : html`<span class="${v >= m.sol ? 'up' : 'down'}">${signedPct((v / m.sol - 1) * 100, 1)}</span>`);
      const level = (name, key, v, cap) => html`<div class="lvrow"><div class="lvname"><svg width="22" height="6" aria-hidden="true"><path d="M0 3H22" stroke="${key.color}" stroke-width="2" stroke-dasharray="${key.dash}"></path></svg>${name}</div>
        <div class="lvval"><b>${v === null ? '–' : usd(v)}</b>${from(v)}</div><div class="small muted">${cap}</div></div>`;
      const DL = { color: C.claret, dash: '6 4' }, RL = { color: C.ink, dash: '2 3' };   // the board's keys: dashed claret, dotted ink
      setHTML(R.lvside, html`<div class="eyebrow lvtitle">Rebalance levels ${tip(`The SOL prices at which the book leaves its ${lev(L.buy, 2)}–${lev(L.sell, 2)} band. Above the first, its route buys back xSOL with USDC. Below the second, it borrows more of the lenders’ xSOL and sells it. They move each time shorts buy or sell.`)}</div>
        ${level('Deleverage', DL, dl, `Up to ${num(book?.reserve ?? 0, 0)} USDC`)}
        ${level('Releverage', RL, rl, `Up to ${num(p.idle ?? 0, 0)} xSOL`)}
        <div class="lvnow small muted">Current <b>${usd(m.sol)}</b> · ${v === null ? '–' : lev(v, 2)}</div>`);
      setHTML(R.lvwins, html`${['1D', '1W', '1M'].map(k => html`<button type="button" data-lvrange="${k}" aria-pressed="${lvRange === k}">${k}</button>`)}`);
      // Each SOL point takes the levels of the book as the keeper last recorded it then; none before the book.
      // The rows are SOL's points and the book's points together; each holds the other's last value.
      const pts = sol.range === lvRange ? sol.points : [], t0 = pts.length ? pts[0][0] / 1000 : Infinity;
      const ev = [...pts.map(([t, y]) => ({ at: t / 1000, sol: y })), ...(sol.book ?? []).filter(q => q.at >= t0).map(q => ({ at: q.at, q }))].sort((x, y) => x.at - y.at);
      let lastSol = null, lastQ = (sol.book ?? []).filter(q => q.at < t0).pop() ?? null;
      const rows = ev.map(e => {
        if (e.sol !== undefined) lastSol = e.sol; else lastQ = e.q;
        const q = lastQ;
        return { t: e.at, v: [lastSol, q ? levelAt(q.reserve, q.debt, m, L.sell) : null, q ? levelAt(q.reserve, q.debt, m, L.buy) : null] };
      }).filter(r => r.v[0] !== null);
      if (rows.length && m.sol > 0) rows.push({ t: Math.max(s.chain.now, rows[rows.length - 1].t + 1), v: [m.sol, dl, rl] });
      // The book's record starts when its fork did, often after the range opens (and SOL's history can
      // end before it), so the lines would only fill the last sliver. Before the first recorded levels,
      // the lines hold those levels, so both run the whole width (research/01 §94).
      const firstLv = rows.find(r => r.v[1] !== null || r.v[2] !== null);
      if (firstLv) for (const r of rows) { if (r === firstLv) break; r.v[1] = firstLv.v[1]; r.v[2] = firstLv.v[2]; }
      timeChart(R.lvplot, { rows, series: [{ name: 'SOL', color: C.ink }, { name: 'Deleverage', color: DL.color, width: 1.5, step: true, dash: '7 5' }, { name: 'Releverage', color: RL.color, width: 1.5, step: true, dash: '2 3' }],
        fmt: x => usd(x, x < 100 ? 2 : 0), zero: false,
        label: `SOL price over the last ${{ '1D': 'day', '1W': 'week', '1M': 'month' }[lvRange]} with the book's deleverage level, now ${dl === null ? 'not set' : usd(dl)}, and releverage level, now ${rl === null ? 'not set' : usd(rl)}`,
        empty: sol.range === lvRange ? 'No SOL prices for this range' : 'Loading…',
        tags: [{ y: dl, color: DL.color, text: dl === null ? '' : usd(dl) }, { y: m.sol, color: C.ink, text: usd(m.sol) }, { y: rl, color: C.line, fg: C.ink, text: rl === null ? '' : usd(rl) }] });
    }
    const paid = T.filter(x => x.type === 'Yield'), runRate = (b.rate ?? 0) / 100 * owed * 0.95;
    setHTML(R.yieldnums, html`<div><b>${usd(sum(paid, x => x.usd))}</b><span class="muted small">${win}</span></div><div><b>${usdK(runRate)}</b><span class="muted small">a year at today’s rate</span></div><div><b>${apyPct(yxApy(p))}</b><span class="muted small">yxSOL APY</span></div>`);
    const bk = byBucket(paid, [{ id: 'y', of: x => x.usd }]);
    barChart(R.yieldbars, { bars: bk.map(([k, o]) => ({ name: label(k), parts: [{ v: o.y ?? 0, color: C.gold }], text: `${label(k)}  ${usd(o.y ?? 0)} to lenders` })), fmt: usdK, label: 'Paid to lenders', empty: 'Nothing paid to lenders in this window yet' });
    const ex = a => `https://explorer.solana.com/address/${a}?cluster=custom&customUrl=${encodeURIComponent('http://127.0.0.1:8899')}`;
    const addr = a => (a ? html`<a class="mono" href="${ex(a)}" target="_blank" rel="noopener noreferrer">${shortAddr(a)} ↗</a>` : '–');
    setHTML(R.security, html`
      <dt>Program</dt><dd>${addr(s.program)}</dd>
      <dt>xSOL pool</dt><dd>${addr(p.address)}</dd>
      <dt>Admin</dt><dd>${addr(p.admin)}${p.pendingAdmin ? html` <span class="small muted">handing over to ${shortAddr(p.pendingAdmin)}</span>` : ''}</dd>
      <dt>Prices</dt><dd>Pyth SOL/USD and USDC/USD, read on chain</dd>
      <dt>Audits</dt><dd>None yet</dd>
      <dt>Network</dt><dd>A local fork of Solana mainnet</dd>`);
  }

  if (tab === 'activity') {
    const TYPES = [['all', 'All'], ['Buy', 'Buy'], ['Sell', 'Sell'], ['Lend', 'Lend'], ['Withdraw', 'Withdraw'], ['Rebalance', 'Rebalance'], ['Yield', 'Yield'], ['Write-off', 'Write-off']];
    setHTML(R.types, html`${TYPES.filter(([k]) => k === 'all' || T.some(x => x.type === k)).map(([k, l]) => html`<button type="button" data-type="${k}" aria-pressed="${typeOn === k}">${l}</button>`)}`);
    setHTML(R.sizes, html`<span class="seglab">Size</span>${[[0, 'Any'], [100, '$100+'], [1000, '$1K+'], [10000, '$10K+']].map(([v, l]) => html`<button type="button" data-size="${v}" aria-pressed="${sizeOn === v}">${l}</button>`)}`);
    const list = T.filter(x => (typeOn === 'all' || x.type === typeOn) && x.usd >= sizeOn);
    const tok = ([v, sym]) => (sym ? html`<span class="tokamt">${iconOf(sym) ? html`<img src="${iconOf(sym)}" alt="" width="18" height="18">` : ''}${v === null || v === undefined ? '' : num(v, v < 100 ? 2 : 0)} ${sym}</span>` : '–');
    const today = Math.floor(s.chain.now / 86_400);
    let lastDay = null;
    const rows = [];
    for (const x of list.slice(0, shown)) {
      const dk = Math.floor(x.at / 86_400);
      if (dk !== lastDay) { lastDay = dk; rows.push(html`<tr class="daysep"><td colspan="6">${dk === today ? 'Today' : day(x.at)}${dk === today ? html`<span class="live"><i></i>Live</span>` : ''}</td></tr>`); }
      rows.push(html`<tr><td data-l="Time" class="muted">${clock(x.at)}</td><td data-l="Type"><span class="tbadge t-${x.type.toLowerCase()}">${x.badge ?? x.type}</span></td>
        <td data-l="From">${tok(x.from)}</td><td data-l="To">${tok(x.to)}</td><td data-l="Value" class="r b">${usd(x.usd)}</td><td data-l="Fee" class="r muted">${x.fee > 0.00005 ? usd(x.fee, x.fee < 1 ? 4 : 2) : '–'}</td></tr>`);
    }
    setHTML(R.acts, html`<thead><tr><th>Time</th><th>Type</th><th>From</th><th>To</th><th class="r">Value</th><th class="r">Fee</th></tr></thead><tbody>${rows.length ? rows : emptyRow(6, 'Nothing in this window.')}</tbody>`);
    setHTML(R.more, list.length > shown ? html`<span class="muted num">${shown} of ${list.length}</span><button type="button" class="btn quiet" data-more>Show more</button>` : '');
  }
}
void raw;
