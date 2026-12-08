// Lend: laid out like Hylo's Earn page (01 §56). yxSOL's price, the lenders' yield and what is
// lent above a chart of yxSOL's price; this wallet's position and transactions below; the panel to
// lend or withdraw on the side. The rest, the share lent to shorts included, is in Analytics, Lending.
import { html, raw, refs, setHTML, setText, usd, usdK, pct, num, signedPct, tip, sheetTop, xsolFees, assetTabs, emptyRow, foldIcon, sparkline, mechStrip, dayTime } from './util.js';
import { iconOf } from './tokens.js';
import { app, get, runTx, sheet, intent } from './core.js';
import { bind, reflect } from './route.js';
import { AmountBox, quoter } from './ticket.js';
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

let R = null, box = null, rbox = null, quote = null, mode = 'dep', tab = 'pos', win = '7D';
bind('lend', () => ({ mode, tab }));
let txs = { wallet: null, rows: null, at: 0, busy: false };
let tv = null;
let hist = { win: '', data: null, at: 0, busy: false };

const view = () => html`
<section class="col">
  <div class="titlebar">
    <div class="title"><img class="badge" src="/tokens/yxsol.svg" alt="" width="40" height="40">
      <div><h1>yxSOL <span class="light">lend xSOL</span></h1><div class="sub">Lend xSOL to rxSOL shorts and earn their borrow rate, paid in xSOL</div></div></div>
    ${assetTabs('r')}
  </div>
  <div class="num strip three" data-ref="strip"></div>
  <div class="num mech gold" data-ref="mech"></div>
  <div class="card chartcard">
    <div class="charthead">
      <h2>yxSOL price <span class="light">in xSOL</span> ${tip('xSOL one yxSOL is worth. The yield lenders earn (shorts’ borrow rate and the charges paid to lenders) vests into it once a Solana epoch, about every two days, as eHYUSD’s does. A write-off lowers it at once. In dollars it also moves with xSOL.', 'About this chart')}</h2>
      <div class="seg" role="group" aria-label="Range" data-ref="ranges"></div>
    </div>
    <div data-ref="plot"></div>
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
    <span class="softpill num" data-ref="slip" hidden></span></div>
  <div class="sellstack">${box.markup()}
    <div class="flipwrap"><button type="button" class="flip" data-act="flip" aria-label="Switch between lending and withdrawing">${raw('<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3"></path></svg>')}</button></div>
    ${rbox.markup()}</div>
  <div class="chips num">${[25, 50, 75, 100].map(v => html`<button type="button" data-pct="${v}">${v}%</button>`)}</div>
  <div class="expo num" data-ref="recv"></div>
  <button type="button" class="cta" data-act="go" data-tx data-ref="cta"></button>
  <details class="quote" open data-ref="quote">
    <summary class="num"><span class="dot" aria-hidden="true"></span><span data-ref="rate"></span><span class="muted cost" data-ref="cost"></span>${foldIcon}</summary>
    <dl class="num rows" data-ref="rows"></dl>
  </details>
  <p class="note warnbox" data-ref="warn" hidden></p>
</aside>
<div class="mini num" data-ref="poolcard"></div>
</div>`;

export function mount(root) {
  root.className = 'main';
  box = new AmountBox({ id: 'lamt', label: 'You send', onChange: paintTicket });
  rbox = new AmountBox({ id: 'lrecv', label: 'You receive', readOnly: true, onChange: paintTicket });
  quote = quoter('lend', paintTicket);
  if (intent.lend) { mode = intent.lend === 'wd' ? 'wd' : 'dep'; intent.lend = null; reflect('lend', 'replace'); }
  root.innerHTML = String(view());
  R = refs(root);
  tv = new TVLine(R.plot, { color: '#765d00', fmt: v => v.toFixed(4), minMove: 0.0001, height: matchMedia('(max-width:760px)').matches ? 220 : 330 });
  box.bind(root);
  rbox.bind(root);
  root.addEventListener('click', e => {
    const el = e.target.closest('[data-act],[data-mode],[data-win],[data-tab],[data-pct]');
    if (!el || el.disabled) return;
    if (el.dataset.pct) return box.set(box.maxAmount() * Number(el.dataset.pct) / 100);
    if (el.dataset.act === 'rowwd') { setMode('wd'); sheet(true); return root.querySelector('#lamt')?.focus(); }
    if (el.dataset.mode) return setMode(el.dataset.mode);
    if (el.dataset.win) { win = el.dataset.win; loadHist(); return update(app.s); }
    if (el.dataset.tab) { tab = el.dataset.tab; reflect('lend'); return update(app.s); }
    if (el.dataset.act === 'closesheet') return sheet(false);
    if (el.dataset.act === 'flip') return setMode(mode === 'dep' ? 'wd' : 'dep');
    if (el.dataset.act === 'go') return go();
  });
  loadHist();
}
export function unmount() { tv?.destroy(); tv = null; R = null; }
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

// yxSOL's history: the claim value in /api/analytics' points, for the chosen window, again every 30 seconds.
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
  setHTML(R.strip, html`
    <div><b>${cv.toFixed(4)} <small>xSOL</small></b><span>yxSOL price ${chg === null ? '' : html`<span class="${chg < 0 ? 'down' : 'up'}">${signedPct(chg, 2)} ${win}</span>`}</span>${d ? sparkline([...d.points.map(x => x.claim), cv], '#765d00') : ''}</div>
    <div><b>${pct(b.lenderApy, 2)}</b><span>yxSOL APY ${tip('The yield expected to vest at this epoch’s end, in xSOL, compounded over the 182.5 epochs in a year: what lenders have earned so far this epoch, plus the rest of it at today’s borrow rate times the share of lent xSOL that shorts borrow, less the protocol’s 5%.')}</span></div>
    <div><b>${usdK(lent * cv * m.nav)}</b><span>Market cap ${tip(`All yxSOL in circulation, ${num(lent)} yxSOL, at its price now: ${cv.toFixed(4)} xSOL each, at xSOL’s price.`)}</span></div>`);
  setHTML(R.ranges, html`${['24H', '7D', '30D', 'All'].map(k => html`<button type="button" data-win="${k}" aria-pressed="${win === k}">${k}</button>`)}`);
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
  if (d?.now && tv) tv.set(d.points.map(x => [x.at * 1000, x.claim]), [d.now.at * 1000, cv], win);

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
  const entered = amount > 0;
  quote.want(swap ? t.mint : null, box.text());
  const q = quote.q;
  setText(R.slip, swap ? `Slippage ${pct(j.slippageBps / 100, 2)}` : '');
  R.slip.hidden = !swap;

  const rows = [];
  let rateLine = '', cost = 0, recv = 0, sent = 0, value = 0;
  if (dep) {
    // xSOL that reaches the pool, then the yxSOL it buys.
    const xIn = stableDoor ? (m.navHi > 0 ? amount * (1 - (lendFee ?? 0)) / m.navHi : 0) : swap ? q.data?.minOut ?? 0 : amount * (1 - fees.depositBps / 1e4);
    recv = xIn / entry;
    value = recv * keep * m.nav;
    sent = stableDoor ? amount * uPx : swap ? (q.data ? q.data.out * m.nav : 0) : amount * m.nav;
    cost = Math.max(0, sent - value);
    box.setSub(!entered ? '' : swap ? (q.data ? `~${usd(sent)}` : q.loading ? 'Getting a quote' : q.error ? 'No quote' : '') : `~${usd(sent)}`);
    rbox.show(recv);
    setHTML(R.recv, html`<span>You receive</span><b><img src="${iconOf('yxSOL')}" alt="" width="20" height="20">${recv > 0 ? num(recv, recv < 100 ? 4 : 2) : '0'} yxSOL</b>`);
    rbox.setSub(recv > 0 ? `~${usd(value)}` : '');
    rateLine = recv > 0 ? `1 ${t.symbol} = ${num(recv / amount, 4)} yxSOL` : `1 yxSOL = ${num(keep, 4)} xSOL`;
    rows.push(['Position value', recv > 0 ? `~${usd(value)}` : '–'],
      ['yxSOL APY', pct(b.lenderApy ?? 0, 2), 'up'],
      [html`Projected yield ${tip('Position value times the yxSOL APY. The APY is the yield expected to vest at this epoch’s end (what lenders have earned so far this epoch, plus the rest of it at today’s borrow rate), compounded over the 182.5 epochs in a year.')}`, recv > 0 ? `~${usd(value * (b.lenderApy ?? 0) / 100)} per year` : '–'],
      [html`Execution cost ${tip('What you send, less the position’s value now: any fee (lending xSOL is free; lending USDC pays Hylo’s mint fee, 0.605% to 0.80% by how far rxSOL is under its target, to the protocol), any swap cost, and your share of this epoch’s yield not yet vested. A new yxSOL is priced with that yield in, and it comes back to you when the yield vests at the epoch’s end.')}`, recv > 0 ? usd(cost, 4) : '–']);
  } else {
    const shares = amount, outSym = stableExit ? 'USDC' : 'xSOL';
    const out = stableExit ? shares * keep * (m.navLo ?? m.nav) * (1 - (exitFee ?? 0)) : shares * keep * (1 - fees.withdrawBps / 1e4);
    recv = out; value = stableExit ? out * uPx : out * m.nav; sent = shares * keep * m.nav; cost = sent - value;
    box.setSub(entered ? `~${usd(sent)}` : '');
    rbox.show(out);
    setHTML(R.recv, html`<span>You receive</span><b><img src="${iconOf(outSym)}" alt="" width="20" height="20">${out > 0 ? num(out, out < 100 ? 4 : 2) : '0'} ${outSym}</b>`);
    rbox.setSub(out > 0 ? `~${usd(value)}` : '');
    rateLine = `1 yxSOL = ${num(keep, 4)} xSOL`;
    rows.push(['Value to receive', out > 0 ? `~${usd(value)}` : '–'],
      [html`Execution cost ${tip(stableExit
        ? 'The fee, to the protocol: the Earn Pool’s 0.1% plus Hylo’s redeem fee, 0% when rxSOL is far over its target and 0.2% at it, so 0.1% to 0.3%. USDC comes out of rxSOL’s reserve and cuts its debt, priced at the lower NAV. Yield earned since this epoch began vests at its end; it stays with the lenders who remain then.'
        : 'The withdrawal fee, 0.3%: the Earn Pool’s 0.1% plus the 0.2% Hylo charges to redeem hyUSD for USDC. Yield earned since this epoch began vests at its end; it stays with the lenders who remain then.')}`, out > 0 ? usd(cost, 4) : '–']);
  }
  R.quote.hidden = false;
  setText(R.rate, rateLine);
  setText(R.cost, entered && recv > 0 ? `Cost: ${usd(cost, 4)}` : '');
  setHTML(R.rows, html`${rows.map(([k, v, c]) => html`<dt>${k}</dt><dd class="${c ?? ''}">${v}</dd>`)}`);

  const paused = dep && !!p?.controls.lendingPaused;
  let warn = '';
  if (!m.ready) warn = `${m.notReady}. Nothing can trade until it does.`;
  else if (paused) warn = 'New lending is paused by the admin. Withdrawing still works.';
  else if (swap && q.data?.tooCostly) warn = `This swap costs ${pct(q.data.impactBps / 100, 2)} against the market, over the ${pct(q.data.maxCostBps / 100, 2)} limit. Lend xSOL instead.`;
  else if (swap && q.error) warn = q.error;
  else if (!dep && !stableExit && amount * keep > idle && amount <= lent) warn = `Only ${num(idle)} xSOL is idle right now. The rest is out with the shorts and comes back as they close or rebalance.`;
  setText(R.warn, warn);
  R.warn.hidden = !warn;

  let label = dep ? (stableDoor ? 'Lend USDC' : swap ? 'Swap and lend xSOL' : 'Lend xSOL') : 'Withdraw xSOL', off = true;
  if (!w) label = 'Connect a wallet';
  else if (!p) label = 'The pool is not created yet';
  else if (!m.ready) label = 'Hylo is not ready';
  else if (paused) label = 'New lending is paused';
  else if (!(amount > 0)) label = 'Enter an amount';
  else if (dep && amount > box.maxAmount() + 1e-9) label = `Not enough ${t.symbol}`;
  else if (!dep && amount > lent + 1e-9) label = 'More than you have lent';
  else if (stableExit && !exitOpen) label = 'The USDC exit is shut';
  else if (stableExit && amount * keep > exitCap + 1e-6) label = `rxSOL takes back up to ${num(exitCap / Math.max(keep, 1e-9), 2)} yxSOL now`;
  else if (!dep && !stableExit && amount * keep > idle + 1e-9) label = 'Not enough idle xSOL';
  else if (swap && !q.data) label = q.loading ? 'Getting a quote' : 'No quote for this swap';
  else if (swap && q.data.tooCostly) label = 'This swap costs too much';
  else if (stableDoor && !dollarsOpen) label = 'The USDC door is shut';
  else if (stableDoor && amount > doorCap + 0.005) label = `rxSOL takes up to ${usd(doorCap)} now`;
  else off = false;
  setText(R.cta, label);
  R.cta.disabled = off;
}

async function go() {
  const t = box.token();
  const r = mode === 'dep'
    ? await runTx('lend', t?.door === 'stable' ? { amount: box.text(), stable: true } : t.direct ? { amount: box.text() } : { amount: box.text(), token: t.mint }, { title: t?.door === 'stable' ? 'Lend USDC' : 'Lend xSOL' })
    : await runTx('withdraw', rbox.token()?.door === 'stable' ? { amount: box.text(), stable: true } : { amount: box.text() }, { title: rbox.token()?.door === 'stable' ? 'Withdraw as USDC' : 'Withdraw xSOL' });
  if (r?.ok) { box.clear(); sheet(false); }
}
