// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Lend: laid out like Hylo's Earn page (01 §56). yxSOL's price, the lenders' yield and what is
// lent above a chart of yxSOL's price; this wallet's position and transactions below; the panel to
// lend or withdraw on the side. The rest, the share lent to shorts included, is in Analytics, Lending.
import { html, raw, refs, setHTML, setText, usd, usdK, pct, num, signedPct, tip, sheetTop, xsolFees, assetTabs, emptyRow, foldIcon, mechStrip, dayTime, paramsOf, curveBps, yxYield, yxApy, apyPct } from './util.js';
import { iconOf } from './tokens.js';
import { app, get, runTx, sheet, intent } from './core.js';
import { bind, reflect } from './route.js';
import { AmountBox, quoter } from './ticket.js';
import { TradeSettings, AcceptBox, prefs } from './tradeprefs.js';
let ts = null, acc = null, accBps = 0;
import { TVLine } from './tv.js';
import { txTable, explorerLink } from './portfolio.js';
import { borrowOf } from './lending.js';

export const accent = 'var(--gold)';
export const fab = () => [{ label: 'Withdraw', cls: 'cta ghost', act: 'wd' }, { label: 'Lend', cls: 'cta', act: 'dep' }];
export const onFab = act => { setMode(act); sheet(true); };
export function applyRoute(part) {
  mode = part?.mode === 'wd' ? 'wd' : 'dep';
  tab = part?.tab === 'tx' ? 'tx' : 'pos';
}
export const fabPrice = s => html`<b>${(s.pool?.claimValue ?? 1).toFixed(4)} xSOL</b><span>yxSOL price</span>`;

let R = null, box = null, rbox = null, quote = null, mode = 'dep', tab = 'pos', win = '24H', range = '15m', ctab = 'yx';
// A USDC lend over what the door takes: the amount typed and the part quoted for the swap.
let splitQ = { text: '', rest: 0 }, outQ = { text: '', x: 0 }, xquote = null;
let infoShut = false;
bind('lend', () => ({ mode, tab }));
let txs = { wallet: null, rows: null, at: 0, busy: false };
let tv = null, chart = { points: [], at: 0, busy: false };
let hist = { win: '', data: null, at: 0, busy: false };

const view = () => html`
<section class="col">
  <div class="titlebar">
    <div class="title"><img class="badge" src="/tokens/yxsol.svg" alt="" width="40" height="40">
      <div><h1>yxSOL <span class="light">lend xSOL</span></h1><div class="sub">Lend xSOL to rxSOL shorts and earn their borrow rate, paid in xSOL</div></div></div>
    ${assetTabs('r')}
  </div>
  <div class="num strip three chtabs" role="tablist" aria-label="Chart" data-ref="strip"></div>
  <div class="num mech gold" data-ref="mech"></div>
  <div class="card chartcard">
    <div class="charthead"><div class="seg" role="group" aria-label="Interval" data-ref="ranges"></div></div>
    <div class="tvwrap"><div data-ref="plot"></div><div class="empty tvempty" data-ref="chartEmpty" hidden>No history for this interval yet</div></div>
  </div>
  <div class="card tcard">
    <div class="tabsbar" role="tablist" data-ref="tabs"></div>
    <div data-ref="pospane"><div class="scrollx"><table class="num tbl stk" style="min-width:640px" data-ref="pos"></table></div></div>
    <div class="scrollx" data-ref="txpane" hidden><table class="num tbl stk" style="min-width:640px" data-ref="txs"></table></div>
  </div>
</section>
<div class="sidecol">
<aside class="side trade gold-accent" aria-label="Lend or withdraw">
  ${sheetTop}
  <div class="tradehead"><div class="sidetabs" role="tablist" aria-label="Lend or withdraw" data-ref="modes"></div>
    ${ts.button()}</div>
  ${ts.panel()}
  <div class="sellstack">${box.markup()}
    <div class="flipwrap"><button type="button" class="flip" data-act="flip" aria-label="Switch between lending and withdrawing">${raw('<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3"></path></svg>')}</button></div>
    ${rbox.markup()}</div>
  <div class="chips num">${[25, 50, 75, 100].map(v => html`<button type="button" data-pct="${v}">${v}%</button>`)}</div>
  <div class="expo num" data-ref="recv"></div>
  <div data-ref="accept"></div>
  <button type="button" class="cta" data-act="go" data-tx data-ref="cta"></button>
  <details class="quote" open data-ref="quote">
    <summary class="num"><span class="dot" aria-hidden="true"></span><span data-ref="rate"></span><span class="muted cost" data-ref="cost"></span>${foldIcon}</summary>
    <dl class="num rows" data-ref="rows"></dl>
  </details>
  <p class="note warnbox" data-ref="warn" hidden></p>
  <div class="infonote" data-ref="info" hidden></div>
</aside>
<div class="mini num" data-ref="poolcard"></div>
</div>`;

export function mount(root) {
  root.className = 'main';
  box = new AmountBox({ id: 'lamt', label: 'You send', onChange: paintTicket });
  rbox = new AmountBox({ id: 'lrecv', label: 'You receive', readOnly: true, onChange: paintTicket });
  ts = new TradeSettings('ts-lend', paintTicket);
  acc = new AcceptBox(paintTicket);
  quote = quoter('lend', paintTicket);
  xquote = quoter('lend', paintTicket, 'out');
  if (intent.lend) { mode = intent.lend === 'wd' ? 'wd' : 'dep'; intent.lend = null; reflect('lend', 'replace'); }
  root.innerHTML = String(view());
  R = refs(root);
  makeChart();
  loadChart();
  box.bind(root);
  rbox.bind(root);
  ts.bind(root);
  acc.bind(root);
  root.addEventListener('keydown', e => { const t = e.target.closest?.('[data-chart]'); if (t && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); t.click(); } });
  root.addEventListener('click', e => {
    const el = e.target.closest('[data-act],[data-mode],[data-range],[data-tab],[data-pct],[data-chart]');
    if (!el || el.disabled) return;
    if (el.dataset.pct) return box.set(box.maxAmount() * Number(el.dataset.pct) / 100);
    if (el.dataset.act === 'rowwd') { setMode('wd'); sheet(true); return root.querySelector('#lamt')?.focus(); }
    if (el.dataset.mode) return setMode(el.dataset.mode);
    if (el.dataset.range) { range = el.dataset.range; chart.points = []; loadChart(); return update(app.s); }
    if (el.dataset.chart) { if (e.target.closest('.i')) return; if (ctab !== el.dataset.chart) { ctab = el.dataset.chart; makeChart(); chart.points = []; loadChart(); update(app.s); } return; }
    if (el.dataset.tab) { tab = el.dataset.tab; reflect('lend'); return update(app.s); }
    if (el.dataset.act === 'closesheet') return sheet(false);
    if (el.dataset.act === 'flip') return setMode(mode === 'dep' ? 'wd' : 'dep');
    if (el.dataset.act === 'shutinfo') { infoShut = true; return paintTicket(); }
    if (el.dataset.act === 'go') return go();
  });
  loadHist();
}
export function unmount() { ts?.unbind(); tv?.destroy(); tv = null; R = null; }
// This wallet's lends and withdrawals, as Hylo lists them: date, type, sent, received, value, link.
// From /api/portfolio, the same rows the Portfolio page shows, again every 10 seconds.
async function loadTxs(wallet) {
  if (txs.busy || (wallet === txs.wallet && Date.now() - txs.at < 10_000)) return;
  txs.busy = true;
  try {
    const r = await get(`/api/portfolio?wallet=${encodeURIComponent(wallet)}&window=24H`);
    txs = { wallet, rows: r.ok && r.txs ? r.txs.filter(t => t.type === 'Lend' || t.type === 'Withdraw') : null, at: Date.now(), busy: false };
  } finally { txs.busy = false; }
  if (R && app.s?.ready) update(app.s);
}
function setMode(next) { mode = next === 'wd' ? 'wd' : 'dep'; reflect('lend'); box.clear(); }
const YX = { symbol: 'yxSOL', mint: 'yxSOL', decimals: 6, direct: true };

// The chart: each tab's history, each minute of this fork (/api/chart, research/01 §139), with the live figure last.
const IV = { '5m': [300, '1D'], '15m': [900, '3D'], '1h': [3600, '1W'], '4h': [14_400, '1M'], '1d': [86_400, '90D'] };
const CH = {
  yx: { fmt: v => v.toFixed(4), minMove: 0.0001, live: s => s.pool?.claimValue },
  apy: { fmt: v => apyPct(v), minMove: 0.0001, live: s => yxApy(s.pool) },
  mcap: { fmt: v => usdK(v), minMove: 1, live: s => (s.pool?.lent ?? 0) * (s.pool?.claimValue ?? 1) * s.market.nav },
};
function makeChart() {
  tv?.destroy();
  const c = CH[ctab];
  tv = new TVLine(R.plot, { color: '#765d00', fmt: c.fmt, minMove: c.minMove, height: matchMedia('(max-width:760px)').matches ? 220 : 330 });
}
async function loadChart() {
  if (chart.busy) return;
  chart.busy = true;
  const asked = range, what = ctab;
  const r = await get(`/api/chart?range=${IV[asked][1]}&asset=${what}`).catch(() => ({}));
  chart.busy = false;
  if (!R) return;
  if (asked !== range || what !== ctab) return loadChart();
  chart.at = Date.now();
  if (Array.isArray(r.points)) { chart.points = r.points; if (app.s?.ready) update(app.s); }
}
function drawChart(s) {
  if (!tv) return;
  const step = IV[range][0], line = [];
  const pts = chart.points.filter(p => Number.isFinite(p[1])).sort((a, b) => a[0] - b[0]);
  for (const p of pts) {
    const t = Math.floor(p[0] / 1000 / step) * step * 1000;
    if (line.length && line[line.length - 1][0] === t) line[line.length - 1] = [t, p[1]]; else line.push([t, p[1]]);
  }
  R.chartEmpty.hidden = line.length >= 2;
  const now = s?.ready ? CH[ctab].live(s) : null;
  const liveT = s?.ready ? Math.floor(s.chain.now / step) * step * 1000 : 0;
  tv.set(line, Number.isFinite(now) ? [liveT, now] : null, ctab + range);
}

// yxSOL's change over 24 hours, for its tile: the claim value in /api/analytics' points, again every 30 seconds.
async function loadHist() {
  if (hist.busy) return;
  hist.busy = true;
  const asked = win;
  try {
    const r = await get('/api/analytics?window=' + asked);
    if (r.ok) hist = { ...hist, win: asked, data: r, at: Date.now() };
  } finally { hist.busy = false; }
  if (R && app.s?.ready) update(app.s);
}

export function update(s) {
  if (!R) return;
  if (hist.win !== win || Date.now() - hist.at > 30_000) loadHist();
  const m = s.market, p = s.pool, w = s.wallet;
  const lent = p?.lent ?? 0, debt = p?.debt ?? 0, idle = p?.idle ?? 0;
  const b = borrowOf(p), cv = p?.claimValue ?? 1;
  const d = hist.win === win ? hist.data : null;
  const chg = d?.claimStart ? (cv / d.claimStart - 1) * 100 : null;
  // The tiles are the chart's tabs, as on the Short page (research/01 §139).
  const T = (k, label, value) => html`<div role="tab" tabindex="0" data-chart="${k}" aria-selected="${k === ctab}"><span class="lab">${label}</span><b>${value}</b></div>`;
  setHTML(R.strip, html`
    ${T('yx', html`yxSOL price ${chg === null ? '' : html`<span class="${chg < 0 ? 'down' : 'up'}">${signedPct(chg, 2)}</span>`}`, html`${cv.toFixed(4)} <small>xSOL</small>`)}
    ${T('apy', html`yxSOL APY ${tip('While the borrow rate is on, how much more xSOL one yxSOL gains over a year at this epoch’s pace. When the rate is 0, nothing more accrues, so this drops to the xSOL already earned and still to be collected. The drop is large, and it does not go to zero. Counted in xSOL per yxSOL, not in dollars.')}`, apyPct(yxApy(p)))}
    ${T('mcap', html`Market cap ${tip(`All yxSOL in circulation, ${num(lent)} yxSOL, at its price now: ${cv.toFixed(4)} xSOL each, at xSOL’s price.`)}`, usdK(lent * cv * m.nav))}`);
  setHTML(R.ranges, html`${Object.keys(IV).map(r => html`<button type="button" data-range="${r}" aria-pressed="${r === range}">${r}</button>`)}`);
  // The strip under the tiles (research/01 §83): how long until this epoch's yield vests into yxSOL's price.
  const EPOCH = 172_800, left = Math.max(0, s.chain.epochEndsIn ?? 0), dd = Math.floor(left / 86_400), hh = Math.floor((left % 86_400) / 3600), mm = Math.floor((left % 3600) / 60);
  setHTML(R.mech, mechStrip({
    label: html`Next yield ${tip('Lenders’ yield vests into yxSOL’s price once a Solana epoch, about every two days. This is the time left in the epoch now running.')}`,
    value: dd ? `${dd}d ${hh}h` : `${hh}h ${mm}m`, fill: 1 - left / EPOCH, dot: 1 - left / EPOCH,
    left: html`<span>Epoch ${s.chain.epoch}</span>`, right: html`<span>${dayTime(s.chain.now + left)}</span>`,
  }));
  const owed = debt * m.nav;
  setHTML(R.poolcard, html`<h3>Pool</h3><dl class="rows">
    <dt>Collateral ratio ${tip('The USDC behind rxSOL over the xSOL it owes lenders, at NAV.')}</dt><dd>${owed > 0 ? pct((p.reserve ?? 0) / owed * 100, 1) : '–'}</dd>
    <dt>Borrow rate</dt><dd>${pct(b.rate, 2)} APR</dd>
    <dt>Protocol’s share of the yield</dt><dd>5%</dd></dl>`);
  // yxSOL's price in xSOL, drawn with TradingView's Lightweight Charts (tv.js, 01 §60).
  if (Date.now() - chart.at > 60_000) loadChart();
  drawChart(s);

  if (w) loadTxs(w.address);
  const mineTx = w && txs.wallet === w.address ? txs.rows : null, total = mineTx?.length;
  setHTML(R.tabs, html`<button type="button" role="tab" data-tab="pos" aria-selected="${tab === 'pos'}">Your position</button>
    <button type="button" role="tab" data-tab="tx" aria-selected="${tab === 'tx'}">Transactions ${total ? html`<span class="num">${total}</span>` : ''}</button>`);
  R.pospane.hidden = tab !== 'pos';
  R.txpane.hidden = tab !== 'tx';
  setHTML(R.txs, !w ? html`<tbody>${emptyRow(6, 'Connect a wallet to see its transactions.')}</tbody>` : mineTx ? txTable(mineTx, 'No lending from this wallet yet.') : html`<tbody>${emptyRow(6, 'Loading…')}</tbody>`);
  const mine = w?.lent ?? 0;
  setHTML(R.pos, html`<thead><tr><th>Pool</th><th class="r">yxSOL</th><th class="r">Worth in xSOL</th><th class="r">Value now</th><th class="r">Share of the pool</th><th class="r">xSOL in the wallet</th><th></th></tr></thead>
    <tbody>${!w ? emptyRow(7, 'Connect a wallet to see its position.') : !(mine > 0) ? emptyRow(7, 'This wallet has not lent yet.')
      : html`<tr><td data-l="Pool" class="b"><img class="coin" src="${iconOf('yxSOL')}" alt="" width="24" height="24">yxSOL</td><td data-l="yxSOL" class="r">${num(mine)}</td><td data-l="Worth in xSOL" class="r">${num(mine * cv)}</td><td data-l="Value now" class="r b">${usd(mine * cv * m.nav)}</td><td data-l="Share of the pool" class="r">${lent > 0 ? pct((mine / lent) * 100, 1) : '0%'}</td><td data-l="xSOL in the wallet" class="r">${num(w?.xsol ?? 0)}</td><td class="act">${explorerLink(mineTx, t => t.type === 'Lend')}</td></tr>`}</tbody>`);
  paintTicket();
}

// Laid out like Hylo's eHYUSD ticket (research/01 §74): what you send, what you receive in yxSOL,
// the rate and the cost on one line, then Position value, yxSOL APY, Projected yield and Execution cost.
function paintTicket() {
  const s = app.s;
  if (!R || !s?.ready) return;
  const m = s.market, p = s.pool, w = s.wallet, j = s.settings.jupiter, dep = mode === 'dep';
  const uPx = m.usdc?.price ?? 1;
  const xsol = { symbol: 'xSOL', mint: s.mints.xsol, decimals: 6, direct: true };
  const hy = { symbol: 'USDC', mint: s.mints.stable, decimals: 6, direct: true, door: 'stable' };
  const idle = p?.idle ?? 0, lent = w?.lent ?? 0, b = p?.borrow ?? {};
  const fees = xsolFees(p);
  // What one yxSOL pays out now (its value as vested this epoch), and what a new one costs: its full
  // value, this epoch's yield not yet vested included, so joining late in an epoch earns none of it.
  const keep = p?.claimValue ?? 1, entry = Math.max(keep, b.vest?.entry ?? keep);
  // The USDC doors (research/01 §85, §89, §92), priced as Hylo prices hyUSD: in while the book is under its
  // target (Hylo's mint fee), out while it is over (the Earn Pool's 0.1% plus Hylo's redeem fee), each only
  // as far as the target.
  const book = (s.shorts ?? []).find(x => !x.closing) ?? null;
  const lendFee = book?.lendFee == null ? null : book.lendFee / 1e5, exitFee = book?.exitFee == null ? null : book.exitFee / 1e5;
  // The door is open only under the buy trigger and fills only to it (research/01 §173); the rest is swapped to xSOL.
  const doorCap = lendFee == null ? 0 : (book.door ?? 0) * (m.navHi ?? 0) / (1 - lendFee), dollarsOpen = doorCap > 0.005;
  const exitCap = exitFee == null ? 0 : book.exit ?? 0, exitOpen = exitCap > 1e-6;
  const usdcOut = { symbol: 'USDC', mint: s.mints.stable, decimals: 6, direct: true, door: 'stable' };
  setHTML(R.modes, html`<button type="button" role="tab" data-mode="dep" aria-selected="${dep}">Lend xSOL</button><button type="button" role="tab" data-mode="wd" aria-selected="${!dep}">Withdraw xSOL</button>`);
  box.balLabel = dep ? 'Balance' : 'Lent';
  rbox.balLabel = dep ? 'Lent' : 'Balance';
  if (dep) box.update([xsol, hy, ...(j.enabled ? j.lendTokens.filter(t => t.mint !== s.mints.stable) : [])], w?.tokens ?? {}, { So11111111111111111111111111111111111111112: 0.02 });
  else box.update([YX], { yxSOL: lent }, { yxSOL: Math.max(0, lent - idle / Math.max(keep, 1e-9)) });
  rbox.update(dep ? [YX] : [xsol, usdcOut], dep ? { yxSOL: lent } : { [xsol.mint]: w?.xsol ?? 0, [usdcOut.mint]: w?.stable ?? 0 });
  const t = box.token(), amount = box.value(), stableDoor = dep && t?.door === 'stable', swap = dep && !!t && !t.direct && !stableDoor;
  const stableExit = !dep && rbox.token()?.door === 'stable';
  // USDC out: rxSOL's exit pays what brings it back to its target; the rest leaves as xSOL and is swapped to
  // USDC on Jupiter in the same transaction, at the lender's cost (owner, research/01 §175). Quoted again
  // only when the xSOL to swap moves by more than 2%.
  // The exit stops at rxSOL's sell trigger (research/01 §176); only when the rest can't leave as xSOL (idle
  // short, or the day's allowance spent) does it pay all of it, down to the target at most.
  let exitShares = stableExit ? Math.min(amount, exitOpen ? exitCap / Math.max(keep, 1e-9) : 0) : 0;
  const leaves = sh => sh * keep <= idle + 1e-9 && !(p?.redeem?.left != null && sh * keep * m.nav > p.redeem.left + 0.005);
  const exitLast = exitFee == null ? 0 : book.exitLast ?? 0, lastResort = stableExit && amount > exitShares + 1e-9 && !leaves(amount - exitShares);
  if (lastResort) exitShares = amount;
  const outRest = stableExit ? Math.max(0, amount - exitShares) : 0;
  const outX = outRest * keep * (1 - fees.withdrawBps / 1e4) * 0.9995, wsplit = stableExit && outRest > 1e-6 && j.enabled;
  if (wsplit && (outQ.text !== box.text() || Math.abs(outX - outQ.x) > outQ.x * 0.02)) outQ = { text: box.text(), x: outX };
  xquote.want(wsplit ? xsol.mint : null, wsplit ? outQ.x.toFixed(6) : '');
  const xq = xquote.q;
  const entered = amount > 0;
  // USDC over what the door takes is swapped to xSOL and lent as xSOL in the same transaction
  // (research/01 §108). The door's room moves with the price, so the swap is quoted again only
  // when the part to swap has moved by more than 2%.
  const doorPart = stableDoor ? Math.min(amount, dollarsOpen ? doorCap : 0) : 0, rest = stableDoor ? amount - doorPart : 0;
  const split = stableDoor && rest >= 1 && j.enabled;
  if (split && (splitQ.text !== box.text() || Math.abs(rest - splitQ.rest) > splitQ.rest * 0.02)) splitQ = { text: box.text(), rest };
  quote.want(swap || split ? t.mint : null, split ? splitQ.rest.toFixed(2) : box.text());
  const q = quote.q;
  // Shown at the quote's expected amount, as Hylo shows it; the slippage floor is its own row (owner, research/01 §154).
  const swapX = split && q.data ? q.data.out * rest / splitQ.rest : 0, swapXMin = split && q.data ? q.data.minOut * rest / splitQ.rest : 0;
  // A USDC deposit may need a swap even when the door seems open: the door can shut before the trade is built.
  const ac = acc.state(swap || split ? q.data : wsplit ? xq.data : null, swap || stableDoor ? t.mint + '|' + box.text() : wsplit ? 'out|' + box.text() : '');
  accBps = ac.show && ac.accepted ? ac.bps : 0;
  setHTML(R.accept, acc.markup(ac));
  R.accept.hidden = !ac.show;
  R.cta.closest('.trade').classList.toggle('wd', !dep);

  const rows = [];
  let rateLine = '', cost = 0, recv = 0, sent = 0, value = 0;
  if (dep) {
    // xSOL that reaches the pool, then the yxSOL it buys.
    const doorX = stableDoor ? (m.navHi > 0 ? doorPart * (1 - (lendFee ?? 0)) / m.navHi : 0) : 0;
    const xIn = stableDoor ? doorX + swapX : swap ? q.data?.out ?? 0 : amount * (1 - fees.depositBps / 1e4);
    const xMin = stableDoor ? doorX + swapXMin : swap ? q.data?.minOut ?? 0 : xIn;
    recv = xIn / entry;
    const recvMin = xMin / entry, swapped = (swap || split) && !!q.data;
    value = recv * keep * m.nav;
    sent = stableDoor ? amount * uPx : swap ? (q.data ? q.data.out * m.nav : 0) : amount * m.nav;
    cost = Math.max(0, sent - value);
    box.setSub(!entered ? '' : swap ? (q.data ? `~${usd(sent)}` : q.loading ? 'Getting a quote' : q.error ? 'No quote' : '') : `~${usd(sent)}`);
    rbox.show(recv);
    setHTML(R.recv, html`<span>You receive</span><b><img src="${iconOf('yxSOL')}" alt="" width="20" height="20">${recv > 0 ? num(recv, recv < 100 ? 4 : 2) : '0'} yxSOL</b>`);
    rbox.setSub(recv > 0 ? `~${usd(value)}` : '');
    rateLine = recv > 0 ? `1 ${t.symbol} = ${num(recv / amount, 4)} yxSOL` : `1 yxSOL = ${num(keep, 4)} xSOL`;
    rows.push(['Position value', recv > 0 ? `~${usd(value)}` : '–'],
      ...(swapped && recvMin > 0 ? [['Minimum received', `${num(recvMin, recvMin < 100 ? 4 : 2)} yxSOL`]] : []),
      ['yxSOL APY', apyPct(yxApy(p)), 'up'],
      [html`Projected yield ${tip('Extra xSOL this position gains over a year. While the borrow rate is on, each epoch is taken to add what this one will. When the rate is 0, only the xSOL already earned and still to be collected is counted.')}`, recv > 0 ? `~${num(yxYield(p).year(recv), yxYield(p).year(recv) < 100 ? 2 : 0)} xSOL a year` : '–'],
      [html`Execution cost ${tip('What you send, less the position’s value now: any fee (lending xSOL is free; lending USDC: under 2.54x rxSOL’s door takes it up to there at the hyUSD mint fee, 0.605% to 0.63%; the rest, and all of it from 2.54x up, is swapped to xSOL first), any swap cost, and your share of this epoch’s yield not yet vested. A new yxSOL is priced with that yield in, and it comes back to you when the yield vests at the epoch’s end.')}`, recv > 0 ? usd(cost, 4) : '–']);
  } else {
    const shares = amount, outSym = stableExit ? 'USDC' : 'xSOL';
    // An exit in USDC that leaves rxSOL still past its sell trigger fills the sell route (research/01 §107): it
    // is paid that route's bid at the leverage it leaves the book at, with no fee. Otherwise the lower NAV less the fee.
    const P = paramsOf(s), bookDv = (book?.debt ?? 0) * m.nav, leftE4 = book && book.value > 0 ? Math.round(m.lev * Math.max(0, bookDv - exitShares * keep * m.nav) / book.value * 1e4) : 0;
    const routed = stableExit && book && book.banded && !book.trim && leftE4 > P.sellTrigger;
    const swapOut = wsplit && xq.data ? xq.data.out * outX / outQ.x : 0, swapMin = wsplit && xq.data ? xq.data.minOut * outX / outQ.x : 0;
    const doorOut = exitShares * keep * (m.navLo ?? m.nav) * (routed ? 1 + curveBps(P, 2, leftE4) / 1e4 : 1 - (exitFee ?? 0));
    const out = stableExit ? doorOut + swapOut : shares * keep * (1 - fees.withdrawBps / 1e4);
    const outMin = stableExit ? doorOut + swapMin : out;
    recv = out; value = stableExit ? out * uPx : out * m.nav; sent = shares * keep * m.nav; cost = sent - value;
    box.setSub(entered ? `~${usd(sent)}` : '');
    rbox.show(out);
    setHTML(R.recv, html`<span>You receive</span><b><img src="${iconOf(outSym)}" alt="" width="20" height="20">${out > 0 ? num(out, out < 100 ? 4 : 2) : '0'} ${outSym}</b>`);
    rbox.setSub(out > 0 ? `~${usd(value)}` : '');
    rateLine = `1 yxSOL = ${num(keep, 4)} xSOL`;
    rows.push(['Value to receive', out > 0 ? `~${usd(value)}` : '–'],
      ...(wsplit && xq.data && outMin > 0 ? [['Minimum received', `${num(outMin, 2)} USDC`]] : []),
      [html`Execution cost ${tip(stableExit
        ? 'Over 3.86x rxSOL pays USDC from its reserve at its sell route’s price, no fee, up to what brings it back to 3.86x. The rest leaves as xSOL (0.1%) and is swapped to USDC, and you bear that swap’s cost. Only if that xSOL can’t leave now does rxSOL pay it all, down to 3x at most, at the lower NAV less 0.19% to 0.3%. Yield earned since this epoch began vests at its end; it stays with the lenders who remain then.'

        : 'The withdrawal fee, 0.1%, the Earn Pool’s. Yield earned since this epoch began vests at its end; it stays with the lenders who remain then.')}`, out > 0 ? usd(cost, 4) : '–']);
  }
  R.quote.hidden = false;
  setText(R.rate, rateLine);
  setText(R.cost, entered && recv > 0 ? `Cost: ${usd(cost, 4)}` : '');
  setHTML(R.rows, html`${rows.map(([k, v, c]) => html`<dt>${k}</dt><dd class="${c ?? ''}">${v}</dd>`)}`);

  const paused = dep && !!p?.controls.lendingPaused;
  let warn = '';
  if (!m.ready) warn = `${m.notReady}. Nothing can trade until it does.`;
  else if (paused) warn = 'New lending is paused by the admin. Withdrawing still works.';
  else if ((swap || stableDoor) && ac.costly) warn = ac.show
    ? `This swap costs ${pct(ac.d.impactBps / 100, 2)} against the market. Trades stop at ${pct(ac.d.maxCostBps / 100, 2)} unless you accept more.`
    : `This swap costs ${pct(ac.d.impactBps / 100, 2)} against the market, over the ${pct((ac.d.ceilingBps ?? 2000) / 100, 2)} most a trade may accept. Lend xSOL instead.`;
  else if ((swap || split) && q.error) warn = q.error;
  else if (wsplit && ac.costly) warn = ac.show
    ? `This swap costs ${pct(ac.d.impactBps / 100, 2)} against the market. Trades stop at ${pct(ac.d.maxCostBps / 100, 2)} unless you accept more.`
    : `This swap costs ${pct(ac.d.impactBps / 100, 2)} against the market, over the ${pct((ac.d.ceilingBps ?? 2000) / 100, 2)} most a trade may accept. Withdraw xSOL instead.`;
  else if (wsplit && xq.error) warn = xq.error;
  else if (!dep && !stableExit && amount * keep > idle && amount <= lent) warn = `Only ${num(idle)} xSOL is idle right now. The rest is out with the shorts and comes back as they close or rebalance.`;
  setText(R.warn, warn);
  R.warn.hidden = !warn;
  // What a lender holds, said the way the Short ticket says it (owner, research/01 §110): a claim on
  // xSOL, so a long on SOL at xSOL's own leverage, collateral over what it is borrowed against.
  const xLev = m.cr > 1 ? m.cr / (m.cr - 1) : null, info = dep && xLev && m.sol > 0 && !infoShut;
  setHTML(R.info, info ? html`<p>Lending now is equivalent to a <b>long</b> position on SOL @ <b>${usd(m.sol)}</b> with <b>${xLev.toFixed(2)}x</b> leverage. Its value in dollars moves with xSOL.</p><button type="button" class="x" data-act="shutinfo" aria-label="Hide this note">${raw('<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>')}</button>` : '');
  R.info.hidden = !info;

  let label = dep ? (stableDoor ? 'Lend USDC' : swap ? 'Swap and lend xSOL' : 'Lend xSOL') : 'Withdraw xSOL', off = true;
  if (!w) label = 'Connect a wallet';
  else if (!p) label = 'The pool is not created yet';
  else if (!m.ready) label = 'xSOL is not ready';
  else if (paused) label = 'New lending is paused';
  else if (!(amount > 0)) label = 'Enter an amount';
  else if (dep && amount > box.maxAmount() + 1e-9) label = `Not enough ${t.symbol}`;
  else if (!dep && amount > lent + 1e-9) label = 'More than you have lent';
  else if (!dep && !stableExit && p.redeem?.left != null && amount * keep * m.nav > p.redeem.left + 0.005) label = `Up to ${usd(p.redeem.left)} of xSOL can leave today`;
  else if (lastResort && amount * keep > exitLast + 1e-6) label = `rxSOL can pay up to ${num(exitLast / Math.max(keep, 1e-9), 2)} yxSOL in USDC now`;
  else if (stableExit && outRest > 1e-6 && !j.enabled) label = 'Swaps are off. Withdraw xSOL instead';
  else if (wsplit && p.redeem?.left != null && outRest * keep * m.nav > p.redeem.left + 0.005) label = `Up to ${usd(p.redeem.left)} of xSOL can leave today`;
  else if (wsplit && outRest * keep > idle + 1e-9) label = 'Not enough idle xSOL';
  else if (wsplit && !xq.data) label = xq.loading ? 'Getting a quote' : 'No quote for this swap';
  else if (wsplit && ac.costly && !ac.show) label = 'This swap costs too much';
  else if (wsplit && ac.show && !ac.accepted) label = 'Accept the swap cost first';
  else if (!dep && !stableExit && amount * keep > idle + 1e-9) label = 'Not enough idle xSOL';
  else if ((swap || split) && !q.data) label = q.loading ? 'Getting a quote' : 'No quote for this swap';
  else if ((swap || stableDoor) && ac.costly && !ac.show) label = 'This swap costs too much';
  else if ((swap || stableDoor) && ac.show && !ac.accepted) label = 'Accept the swap cost first';
  else if (stableDoor && !split && !dollarsOpen) label = j.enabled ? 'Lend at least 1 USDC' : 'Swaps are off. Lend xSOL instead';
  else off = false;
  setText(R.cta, label);
  R.cta.disabled = off;
}

async function go() {
  const t = box.token();
  const r = mode === 'dep'
    ? await runTx('lend', t?.door === 'stable' ? { amount: box.text(), stable: true, prefs: prefs(accBps) } : t.direct ? { amount: box.text(), prefs: prefs() } : { amount: box.text(), token: t.mint, prefs: prefs(accBps) }, { title: t?.door === 'stable' ? 'Lend USDC' : 'Lend xSOL' })
    : await runTx('withdraw', rbox.token()?.door === 'stable' ? { amount: box.text(), stable: true, prefs: prefs(accBps) } : { amount: box.text(), prefs: prefs() }, { title: rbox.token()?.door === 'stable' ? 'Withdraw as USDC' : 'Withdraw xSOL' });
  if (r?.ok) { box.clear(); sheet(false); }
  else if (r && mode === 'dep') acc.refused(r.message);
}
