// Portfolio, laid out as Hylo lays out its own (research/01 §58): net value and total PnL at the
// top, a chart of PnL or net value over a window, then the wallet's positions and its transactions.
// Everything comes from /api/portfolio (backend/server.ts), fetched again every 10 seconds.
import { html, raw, refs, setHTML, usd, signedUsd, signedPct, pct, num, lev, day, clock, tip, emptyRow, chevron, yxApy, apyPct } from './util.js';
import { iconOf } from './tokens.js';
import { app, get, intent } from './core.js';
import { bind, reflect } from './route.js';
import { TVLine } from './tv.js';

export const accent = 'var(--ink)';
let R = null, tab = 'pos', win = '30D', series = 'pnl', data = null, at = 0, asked = '', busy = false;
bind('portfolio', () => ({ tab }));
export function applyRoute(part) { tab = part?.tab === 'tx' ? 'tx' : 'pos'; }
const open = new Set();
let tv = null;

// Laid out as the canvas has it (research/01 §83): four tiles, the chart, the positions in a card;
// beside them what the wallet's Riposte value is made of and what the wallet itself holds.
const view = () => html`
<section class="col">
  <div class="titlebar"><h1>Your portfolio</h1><span class="sub" data-ref="who"></span></div>
  <div class="num strip" data-ref="strip"></div>
  <div class="card chartcard pfchart">
    <div class="charthead">
      <div class="seg" role="group" aria-label="Series" data-ref="series"></div>
      <div class="seg" role="group" aria-label="Window" data-ref="wins"></div>
    </div>
    <div class="tvwrap"><div data-ref="plot"></div><div class="empty tvempty" data-ref="plotNote" hidden></div></div>
  </div>
  <div class="card tcard">
    <div class="tabsbar" role="tablist" data-ref="tabs"></div>
    <div class="scrollx"><table class="num tbl stk rowsel" style="min-width:760px" data-ref="table"></table></div>
  </div>
</section>
<div class="sidecol pad">
  <div class="mini num" data-ref="alloc"></div>
  <div class="mini num" data-ref="inwallet"></div>
</div>`;

export function mount(root) {
  root.className = 'main';
  root.innerHTML = String(view());
  R = refs(root);
  tv = new TVLine(R.plot, { fmt: v => usd(v), minMove: 0.01, height: matchMedia('(max-width:760px)').matches ? 240 : 340 });
  root.addEventListener('click', e => {
    const t = e.target;
    const b = t.closest('[data-tab]');
    if (b) { tab = b.dataset.tab; reflect('portfolio'); return update(app.s); }
    const w = t.closest('[data-win]');
    if (w) { win = w.dataset.win; load(app.s?.wallet?.address, true); return update(app.s); }
    const s = t.closest('[data-series]');
    if (s) { series = s.dataset.series; return update(app.s); }
    // Sell and Withdraw go to the asset's page, with its card already on that side.
    const go = t.closest('[data-go]');
    if (go) { if (go.dataset.go.startsWith('yx')) intent.lend = 'wd'; else intent.short = 'sell'; return; }
    if (t.closest('a')) return;
    const row = t.closest('tr[data-asset]');
    if (row) { const k = row.dataset.asset; if (open.has(k)) open.delete(k); else open.add(k); return update(app.s); }
  });
  root.addEventListener('keydown', e => { const row = e.target.closest?.('tr[data-asset]'); if (row && !e.target.closest('a') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); } });
}
export function unmount() { tv?.destroy(); tv = null; R = null; }

async function load(wallet, force = false) {
  if (!wallet) { data = null; return; }
  const key = wallet + win;
  if (busy || (!force && key === asked && Date.now() - at < 10_000)) return;
  busy = true; asked = key; at = Date.now();
  try {
    const r = await get(`/api/portfolio?wallet=${encodeURIComponent(wallet)}&window=${win}`);
    if (r.ok && r.points && asked === key) data = r;   // an older backend answers without points: keep waiting
  } finally { busy = false; }
  if (R && app.s?.ready) update(app.s);
}

const EXPLORER = sig => `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent('http://127.0.0.1:8899')}`;
const arrowOut = raw('<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"></path></svg>');
// A position's row ends in an arrow to its latest transaction on the explorer (research/01 §88, §89):
// the newest one that added to it, or failing that the newest of any kind.
export const explorerLink = (list, added) => {
  const t = (list ?? []).filter(x => x.sig).sort((a, b) => (added(b) - added(a)) || b.at - a.at)[0];
  return t ? html`<a class="exlink" href="${EXPLORER(t.sig)}" target="_blank" rel="noopener noreferrer"><span>View on explorer</span>${arrowOut}</a>` : '';
};
const coin = sym => html`<img class="coin" src="${iconOf(sym)}" alt="" width="22" height="22">`;
const signed = v => (v === null || v === undefined ? html`<span class="muted">–</span>` : html`<span class="${v < -0.004 ? 'down' : v > 0.004 ? 'up' : 'muted'}">${signedUsd(v)}</span>`);
const amt = (v, sym) => (v === null || v === undefined ? '–' : html`${num(v, sym === 'USDC' ? 2 : v < 100 ? 4 : 2)} ${coin(sym)} ${sym}`);
const when = t => html`${day(t)}<div class="small muted">${clock(t)}</div>`;
const TYPE = { Buy: 'up', Sell: 'down', Lend: 'up', Withdraw: 'down' };

export function txTable(list, empty) {
  return html`<thead><tr><th>Date</th><th>Type</th><th>Sent</th><th>Received</th><th class="r">Value</th><th></th></tr></thead>
    <tbody>${list.length ? list.map(t => html`<tr>
      <td data-l="Date">${when(t.at)}</td>
      <td data-l="Type" class="b ${TYPE[t.type] ?? ''}">${t.type}</td>
      <td data-l="Sent">${amt(t.sent[0], t.sent[1])}</td>
      <td data-l="Received">${amt(t.got[0], t.got[1])}</td>
      <td data-l="Value" class="r b">${usd(t.usd)}</td>
      <td class="r">${t.sig ? html`<a class="muted" href="${EXPLORER(t.sig)}" target="_blank" rel="noopener noreferrer" aria-label="Open this transaction on the local fork">${arrowOut}</a>` : ''}</td>
    </tr>`) : emptyRow(6, empty)}</tbody>`;
}

export function update(s) {
  if (!R) return;
  const w = s.wallet;
  load(w?.address);
  const d = w && data && asked === w.address + win ? data : null;
  setHTML(R.who, w ? w.label : '');

  // ---- the head ----
  const n = d?.now;
  const bk = s.shorts?.find(x => !x.closing && x.perShare > 0);
  setHTML(R.strip, html`
    <div><b>${n ? usd(n.value) : '–'}</b><span>Net value ${tip('rxSOL at the book’s value now and yxSOL at what it is worth in xSOL, at xSOL’s price.')}</span></div>
    <div><b class="${!n ? '' : n.pnl < 0 ? 'down' : 'up'}">${n ? signedUsd(n.pnl) : '–'}</b><span>Total PnL</span></div>
    <div><b>${apyPct(yxApy(s.pool))}</b><span>yxSOL APY, paid in xSOL ${tip('While the borrow rate is on, how much more xSOL one yxSOL gains over a year at this epoch’s pace. When the rate is 0, this drops to the xSOL already earned and still to be collected. It does not go to zero.')}</span></div>
    <div><b>${bk?.lev ? lev(bk.lev, 2) : '–'}</b><span>rxSOL leverage, on SOL</span></div>`);
  // What the Riposte value is made of, and what sits in the wallet beside it.
  const valueOf = a => d?.rows.find(r => r.asset === a && !r.wallet)?.value ?? 0, rxV = valueOf('rxSOL'), yxV = valueOf('yxSOL'), both = rxV + yxV;
  setHTML(R.alloc, html`<h3>Allocation</h3>
    <div class="duo"><div><b class="claret">${both > 0 ? pct(rxV / both * 100, 1) : '–'}</b><span>rxSOL, short</span></div>
      <div><b class="gold">${both > 0 ? pct(yxV / both * 100, 1) : '–'}</b><span>yxSOL, lent</span></div></div>
    <div class="splitbar">${both > 0 ? html`<i style="flex:${rxV};background:var(--claret)"></i><i style="flex:${yxV};background:var(--gold)"></i>` : html`<i style="flex:1"></i>`}</div>`);
  setHTML(R.inwallet, html`<h3>In the wallet</h3>${w
    ? [['USDC', w.stable ?? 0, 2], ['xSOL', w.xsol ?? 0, 0], ['SOL', w.sol ?? 0, 3]].map(([sym, v, dp]) => html`<div class="wrow"><img src="${iconOf(sym)}" alt="" width="22" height="22"><span>${sym}</span><b>${num(v, dp)}</b></div>`)
    : html`<p class="note">Connect a wallet to see what it holds.</p>`}`);

  // ---- the chart ----
  setHTML(R.series, html`${[['pnl', 'PnL'], ['value', 'Net value']].map(([k, t]) => html`<button type="button" data-series="${k}" aria-pressed="${series === k}">${t}</button>`)}`);
  setHTML(R.wins, html`${['24H', '7D', '30D', 'All'].map(k => html`<button type="button" data-win="${k}" aria-pressed="${win === k}">${k}</button>`)}`);
  // PnL or net value, drawn with TradingView's Lightweight Charts (tv.js, 01 §60).
  R.plotNote.hidden = !!d;
  R.plotNote.textContent = w ? 'Loading…' : 'Connect a wallet to see its portfolio, positions and PnL.';
  if (d && tv) {
    tv.color(series === 'pnl' ? (n.pnl < 0 ? '#a8201a' : '#0b6b30') : '#1a1817');
    tv.set(d.points.map(p => [p.at * 1000, series === 'pnl' ? p.pnl : p.value]), null, series + win);
  }

  // ---- positions and transactions ----
  const txs = d?.txs ?? [];
  setHTML(R.tabs, html`<button type="button" role="tab" data-tab="pos" aria-selected="${tab === 'pos'}">Your positions</button>
    <button type="button" role="tab" data-tab="tx" aria-selected="${tab === 'tx'}">Transactions ${d ? html`<span class="num">${txs.length}</span>` : ''}</button>`);
  if (!w) { setHTML(R.table, html`<tbody>${emptyRow(6, 'Connect a wallet to see its positions.')}</tbody>`); return; }
  if (!d) { setHTML(R.table, html`<tbody>${emptyRow(6, 'Loading…')}</tbody>`); return; }
  if (tab === 'tx') { setHTML(R.table, txTable(txs, 'No transactions from this wallet yet.')); return; }

  const mineOf = a => txs.filter(t => t.sent[1] === a || t.got[1] === a);
  // Only Riposte's own tokens (rxSOL, yxSOL, and the other rx and yx assets as they go live): what sits in the wallet is not a position (01 §66).
  const rows = d.rows.filter(r => !r.wallet).map(r => {
    const list = r.wallet ? [] : mineOf(r.asset), can = list.length > 0, on = can && open.has(r.asset);
    return html`<tr ${can ? raw(`data-asset="${r.asset}" tabindex="0" aria-expanded="${on}"`) : ''} class="${on ? 'opened' : ''}">
      <td class="chev" aria-hidden="true">${can ? chevron : ''}</td>
      <td data-l="Asset"><div class="assetcell">${coin(r.asset)}<span class="nm"><b>${r.asset}</b>${r.asset.startsWith('yx') ? html`<span class="small muted">Lent, ${apyPct(yxApy(s.pool))} APY</span>` : r.badge ? html`<span class="small muted">Short, ${r.badge} on SOL</span>` : ''}</span></div></td>
      <td data-l="Position size" class="r">${num(r.size, r.asset.startsWith('yx') || r.size >= 1e5 ? 0 : 2)}</td>
      <td data-l="Position value" class="r b">${usd(r.value)}</td>
      <td data-l="Unrealized PnL" class="r">${signed(r.unrealised)}${r.value - r.unrealised > 0.005 ? html`<span class="small pc ${r.unrealised < -0.005 ? 'down' : r.unrealised > 0.005 ? 'up' : 'muted'}">${signedPct(r.unrealised / (r.value - r.unrealised) * 100, 1)}</span>` : ''}</td>
      <td data-l="Total PnL" class="r">${signed(r.total)}</td>
      <td class="act">${r.size > 0 ? explorerLink(list, t => t.got[1] === r.asset) : ''}</td>
    </tr>${on ? html`<tr class="more"><td colspan="7"><div class="raised"><table class="num tbl">${txTable(list, '')}</table></div></td></tr>` : ''}`;
  });
  setHTML(R.table, html`<thead><tr><th style="width:24px"></th><th>Asset</th><th class="r">Position size</th><th class="r">Position value</th><th class="r">Unrealized PnL</th><th class="r">Total PnL</th><th></th></tr></thead>
    <tbody>${rows}</tbody>`);
}
