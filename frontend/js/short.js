// Short: the xSOL price, this wallet's rxSOL, and the panel that opens one.
import {
  html, raw, refs, setHTML, setText, usd, usdK, signedUsd, signedPct, pct, num, lev, bps, day, clock, dayTime, dur,
  tip, emptyRow, foldIcon, chevron, sheetTop, ladder, paramsOf, assetTabs, fillBps, niceTicks, WSOL, openFeeOf, closeBps, feeInfo, feeTip,
  sparkline, mechStrip,
} from './util.js';
import { app, get, runTx, sheet, intent } from './core.js';
import { bind, reflect } from './route.js';
import { AmountBox, quoter } from './ticket.js';
import { TVCandles } from './tv.js';
import { openPosition, refreshPosition, addQuote, outQuote, perAt } from './position.js';

export const accent = 'var(--claret)';
// The phone's bottom bar (research/01 §83): rxSOL's price, then Sell and Buy, which open the card as a sheet.
export const fab = () => [{ label: 'Sell', cls: 'cta ghost', act: 'sell' }, { label: 'Buy', cls: 'cta', act: 'buy' }];
export const onFab = act => { side = act === 'sell' ? 'sell' : 'buy'; reflect('short'); paintTicket(); sheet(true); };
export function applyRoute(part) {
  side = part?.side === 'sell' ? 'sell' : 'buy';
  tab = part?.tab === 'closed' ? 'closed' : 'open';
}
export const fabPrice = s => { const b = s.shorts.find(x => !x.closing && x.perShare > 0); return html`<b>${b ? usd(b.perShare, 4) : '–'}</b><span>rxSOL price</span>`; };

let R = null, box = null, sbox = null, rbox = null, quote = null, squote = null, tab = 'open', range = '90D', side = 'buy', infoShut = false;
bind('short', () => ({ side, tab }));
const openClosed = new Set();
export const OI_TIP = 'All the USDC behind rxSOL: what the shorts deposited and what the pool got for the xSOL they sold. The lenders’ share, the xSOL owed at NAV, comes first. The shorts own the rest.';
let chart = { points: [], at: 0, sol: 0 }, chartBusy = false, tv = null;

const view = () => html`
<section class="col">
  <div class="titlebar">
    <div class="title"><img class="badge" src="/tokens/rxsol.svg" alt="" width="40" height="40">
      <div><h1>rxSOL <span class="light">Riposte 3x Short SOL</span></h1><div class="sub">The mirror of xSOL: a short on SOL, borrowed from xSOL lenders</div></div></div>
    ${assetTabs('r')}
  </div>
  <div class="num strip" data-ref="strip"></div>
  <div class="num mech" data-ref="mech"></div>
  <div class="card chartcard">
    <div class="charthead">
      <h2>SOL price ${tip('SOL’s price in candles (15 minutes on 1D, 2 hours on 1W, 8 hours on 1M, a day on 90D): hourly history, then the price on this fork. The fork controls move it. When you hold rxSOL, the dashed line is your break-even: the SOL price at which your rxSOL is worth what you paid for it. Below it you are in profit.', 'About this chart')}</h2>
      <div class="seg" role="group" aria-label="Range" data-ref="ranges"></div>
    </div>
    <div class="tvwrap"><div data-ref="plot"></div><div class="empty tvempty" data-ref="chartEmpty" hidden>No price history for this range yet</div></div>
  </div>
  <div class="card tcard">
    <div class="tabsbar" role="tablist" data-ref="tabs"></div>
    <div class="scrollx"><table class="num tbl stk rowsel" style="min-width:780px" data-ref="table"></table></div>
  </div>
</section>
<div class="sidecol">
<aside class="side trade" aria-label="Buy or sell rxSOL">
  ${sheetTop}
  <div class="tradehead">
    <div class="sidetabs" role="tablist" aria-label="Buy or sell" data-ref="sides"></div>
    <span class="softpill num" data-ref="slip" hidden></span>
  </div>
  <div data-ref="buybox">${box.markup()}</div>
  <div data-ref="sellbox" class="sellstack" hidden>${sbox.markup()}
    <div class="flipwrap"><button type="button" class="flip" data-act="flip" aria-label="Switch to buying rxSOL">${raw('<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3"></path></svg>')}</button></div>
    ${rbox.markup()}</div>
  <div class="chips num" data-ref="chips"></div>
  <div class="expo num" data-ref="expo"></div>
  <button type="button" class="cta" data-act="trade" data-tx data-ref="cta">Buy rxSOL</button>
  <details class="quote" open data-ref="quote">
    <summary class="num"><span class="dot" aria-hidden="true"></span><span data-ref="rate"></span><span class="muted cost" data-ref="cost"></span>${foldIcon}</summary>
    <dl class="num rows" data-ref="rows"></dl>
  </details>
  <p class="note warnbox" data-ref="warn" hidden></p>
  <div class="infonote" data-ref="info" hidden></div>
</aside>
<div class="mini num" data-ref="day"></div>
<div class="mini num" data-ref="poolcard"></div>
</div>`;

export function mount(root) {
  root.className = 'main';
  box = new AmountBox({ id: 'amt', label: 'You invest', onChange: paintTicket });
  sbox = new AmountBox({ id: 'samt', label: 'You sell', pick: false, onChange: paintTicket });
  // What the sale pays, in the token the seller picks (research/01 §68): USDC as it is, or swapped on Jupiter.
  rbox = new AmountBox({ id: 'ramt', label: 'You receive', readOnly: true, via: t => t.direct ? 'No swap' : 'Swapped on Jupiter after the sale', onChange: paintTicket });
  quote = quoter('short', paintTicket);
  squote = quoter('short', paintTicket, 'out');
  if (intent.short) { side = intent.short; intent.short = null; reflect('short', 'replace'); }
  root.innerHTML = String(view());
  R = refs(root);
  box.bind(root);
  sbox.bind(root);
  rbox.bind(root);
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', e => { const row = e.target.closest?.('tr[data-cl]'); if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); } });
  tv = new TVCandles(R.plot, { fmt: v => usd(v), minMove: 0.01, height: matchMedia('(max-width:760px)').matches ? 260 : 366 });
  paintRanges();
  loadChart();
}
export function unmount() { tv?.destroy(); tv = null; R = null; }

// ---------- the page ----------
export function update(s) {
  refreshPosition();
  if (!R) return;
  const m = s.market;
  if (Date.now() - chart.at > 60_000 || (chart.sol && Math.abs(m.sol / chart.sol - 1) > 0.0005)) loadChart();
  drawChart();
  // The change over 24 hours, or since the fork's first price when it is younger than a day.
  const change = (asset, now) => {
    const ago = dayAgo(s.chain.now * 1000, asset);
    if (!ago) return '';
    const c = (now / ago.v - 1) * 100;
    const since = ago.full ? '24h' : `since ${s.chain.now - ago.at / 1000 < 86_400 ? clock(ago.at / 1000) : dayTime(ago.at / 1000)}`;
    return html`<span class="${c < 0 ? 'down' : 'up'}">${signedPct(c)}</span> ${since}`;
  };
  const oi = s.pool?.reserve ?? 0;                                         // all the USDC behind rxSOL
  const bookNow = s.shorts.find(x => !x.closing && x.perShare > 0) ?? null;
  const b = s.pool?.borrow, e = b?.edges;
  // Four tiles (research/01 §83): SOL, rxSOL, open interest, borrow rate. Leverage has the strip under them.
  const cut = (s.chain.now - 86_400) * 1000, solDay = weeks.SOL.points.filter(q => q[0] >= cut).map(q => q[1]);
  const LD = ladder(paramsOf(s)), span = LD.sell - LD.buy, g0 = LD.buy - span * 0.36, g1 = LD.sell + span * 0.43, G = v => (v - g0) / (g1 - g0);
  setHTML(R.strip, html`
    <div><b>${usd(m.sol)}</b><span>SOL price ${change('SOL', m.sol)}</span>${sparkline(solDay, '#1a1817')}</div>
    <div><b>${bookNow ? usd(bookNow.perShare, 4) : '–'}</b><span>rxSOL price ${rxChange(s, bookNow)}</span>${sparkline(rxAgo.series, '#990f3d')}</div>
    <div><b>${usdK(oi)}</b><span>Open interest ${tip(OI_TIP)}</span></div>
    <div><b>${pct(b?.rate ?? 0, 2)} <small>APR</small></b><span>Borrow rate ${tip(`What the book pays lenders a year on what its xSOL debt is worth. This pool's base is ${pct(b?.base ?? 0, 2)}${e ? `. As on Hylo, it is multiplied when the book is short of lent xSOL, from 1x at ${lev(e.start, 3)} to ${lev(b.ceiling, 1)} at ${lev(e.full, 3)}, and nothing is charged over ${lev(e.pause, 3)}. Now ${lev(b.mult, 2)}` : ''}.`)}</span></div>`);
  setHTML(R.mech, mechStrip({
    label: html`Leverage ${tip(`The rxSOL book’s leverage on SOL now. It floats between ${lev(LD.buy)} and ${lev(LD.sell)}; outside that its routes bring it back to the edge. xSOL itself is ${lev(m.lev, 2)}.`)}`,
    value: bookNow?.lev ? lev(bookNow.lev, 2) : '–', band: [G(LD.buy), G(LD.sell)], dot: bookNow?.lev ? G(bookNow.lev) : null,
    left: html`<span class="at" style="left:${(G(LD.buy) * 100).toFixed(1)}%">${lev(LD.buy)}</span>`, right: html`<span class="at" style="left:${(G(LD.sell) * 100).toFixed(1)}%">${lev(LD.sell)}</span>`,
  }));
  paintCards(s, bookNow);
  const pos = s.positions ?? { active: [], closed: [] };
  const lots = lotsOf(pos);
  setHTML(R.tabs, html`
    <button type="button" role="tab" data-tab="open" aria-selected="${tab === 'open'}">Active positions <span class="num">${lots.open.length}</span></button>
    <button type="button" role="tab" data-tab="closed" aria-selected="${tab === 'closed'}">Closed positions <span class="num">${lots.closed.length}</span></button>`);
  setHTML(R.table, tab === 'open' ? activeTable(s, lots.open, bookNow) : closedPositions(lots.closed));
  paintTicket();
}

export function stageOf(x, L) {
  const at = x.fill > 0 ? ` at ${bps(fillBps(x))}` : '';
  if (x.wiped) return { text: `Wiped: the loss stops at the deposit. ${x.debt > 0 ? 'The pool is buying the debt back; what it cannot buy is the lenders’ loss' : ''}`, cls: 'down', dot: '#a8201a' };
  if (x.closing) {
    return x.debt > 0
      ? { text: `Closing: ${num(x.debt)} xSOL to buy back${at}`, cls: 'warn', dot: '#8a4b00' }
      : { text: 'Bought back. Ready to collect', cls: 'up', dot: '#0b6b30' };
  }
  if (x.side === 1) return { text: `Buy route open: selling ${num(x.fill)} xSOL${at}`, cls: 'muted', dot: '#0b6a73' };
  if (x.side === 2) return { text: `Sell route open: buying back ${num(x.fill)} xSOL${at}`, cls: 'warn', dot: '#8a4b00' };
  if (Math.abs(x.lev / L.target - 1) < 0.02) return { text: 'At target', cls: 'muted', dot: '#0b6a73' };
  if (x.lev > L.target + (L.sell - L.target) * 0.6) return { text: `Near the sell route (${lev(L.sell)})`, cls: 'warn', dot: '#8a4b00' };
  if (x.lev < L.target - (L.target - L.buy) * 0.6) return { text: `Near the buy route (${lev(L.buy)})`, cls: 'muted', dot: '#0b6a73' };
  return { text: 'In range', cls: 'muted', dot: '#0b6a73' };
}
export function bar(x, L, dot) {
  const X = v => L.at(v) * 132 + 4;
  return html`<svg viewBox="0 0 140 14" width="140" height="14" aria-hidden="true"><rect x="0" y="6" width="140" height="2" fill="#e9c3b8"></rect><rect x="${X(L.buy).toFixed(1)}" y="5" width="${(X(L.sell) - X(L.buy)).toFixed(1)}" height="4" fill="#0b6b30" opacity=".25"></rect><path d="M${X(L.target).toFixed(1)} 3V11" stroke="#1a1817" stroke-width="1.5"></path><circle cx="${X(x.lev ?? L.outer).toFixed(1)}" cy="7" r="5" fill="${dot}" stroke="#fff1ec" stroke-width="1.5"></circle></svg>`;
}
// Positions as Hylo shows them (research/01 §50, §63): every buy of rxSOL is its own position. A sale
// uses up the oldest buys first; a buy is closed once its last rxSOL is sold.
const asset = sub => html`<div class="assetcell"><img src="/tokens/rxsol.svg" alt="" width="26" height="26"><div><b>rxSOL</b>${sub ? html`<div class="small muted">${sub}</div>` : ''}</div></div>`;
const when = t => t ? html`${day(t)}<div class="small muted">${clock(t)}</div>` : '–';
const money = (v, avg) => html`${usd(v)}<div class="small muted">${usd(avg, 4)} avg</div>`;
const pnlCell = (v, p) => html`<span class="${v < 0 ? 'down' : 'up'}">${signedUsd(v)}<div class="small">${signedPct(p)}</div></span>`;

// The wallet's buys and sales, in order, turned into one lot per buy (first in, first out).
export function lotsOf(pos) {
  const trades = [...(pos.closed ?? []).slice().reverse(), ...(pos.active ?? [])].flatMap(p => p.trades ?? []).sort((a, b) => a.at - b.at);
  const lots = [];
  for (const t of trades) {
    if (t.action === 'Buy') { lots.push({ at: t.at, shares: t.shares, cost: t.usd, left: t.shares, costLeft: t.usd, sold: 0, soldShares: 0, lastAt: null, trades: [t] }); continue; }
    let left = t.shares;
    for (const l of lots) {
      if (left <= 1e-9) break;
      if (l.left <= 1e-9) continue;
      const take = Math.min(left, l.left), part = l.costLeft * take / l.left, got = t.usd * take / t.shares;
      l.left -= take; l.costLeft -= part; l.sold += got; l.soldShares += take; l.lastAt = t.at; left -= take;
      l.trades.push({ ...t, shares: take, usd: got });
    }
  }
  const done = l => l.left <= Math.max(1e-6, l.shares * 1e-6);
  return { open: lots.filter(l => !done(l)).reverse(), closed: lots.filter(done).sort((a, b) => b.lastAt - a.lastAt) };
}
// SOL's price at which one lot is worth what it cost. A share of the book is worth (reserve − debt ×
// xSOL) ÷ shares, so the lot breaks even at xSOL = (reserve − cost × shares in the book ÷ its shares) ÷
// debt. xSOL moves with SOL at xSOL's leverage L: xSOL ÷ xSOL now = L × SOL ÷ SOL now − (L − 1).
function breakEvenSol(s, book, l) {
  const m = s.market;
  if (!book || !(book.debt > 0) || !(l.left > 0) || !(m.lev > 1)) return null;
  const nav = (book.reserve - l.costLeft * book.shares / l.left) / book.debt;
  const sol = m.sol * (nav / m.nav + m.lev - 1) / m.lev;
  return sol > 0 ? sol : null;
}
function activeTable(s, open, book) {
  const L = ladder(paramsOf(s)), per = book?.perShare ?? 0, now = s.chain.now;
  const st = book ? stageOf(book, L) : null;
  const rows = open.map(l => {
    const value = l.left * per, pnl = value - l.costLeft, be = breakEvenSol(s, book, l), realised = l.sold - (l.cost - l.costLeft);
    return html`<tr>
      <td data-l="Asset">${asset(book?.lev ? `${lev(book.lev, 2)} on SOL` : '')}</td>
      <td data-l="Date">${when(l.at)}</td>
      <td data-l="Entry value" class="r">${money(l.costLeft, l.costLeft / l.left)}</td>
      <td data-l="Value now" class="r b">${money(value, per)}</td>
      <td data-l="PnL" class="r">${pnlCell(pnl, l.costLeft > 0 ? (value / l.costLeft - 1) * 100 : 0)}${Math.abs(realised) >= 0.005 && l.soldShares > 0 ? html`<div class="small muted">${signedUsd(realised)} realised</div>` : ''}</td>
      <td data-l="Break-even" class="r">${be ? html`${usd(be)}<div class="small muted">${signedPct((be / s.market.sol - 1) * 100, 2)}</div>` : '–'}</td>
      <td data-l="Days held" class="r">${Math.floor((now - l.at) / 86_400)}d</td>
      <td class="act">${l.trades?.[0]?.sig ? html`<a class="exlink" href="${EXPLORER(l.trades[0].sig)}" target="_blank" rel="noopener noreferrer"><span>View on explorer</span>${arrowOut}</a>` : ''}</td>
    </tr>`;
  });
  const tot = open.reduce((a, l) => ({ e: a.e + l.costLeft, v: a.v + l.left * per, sh: a.sh + l.left }), { e: 0, v: 0, sh: 0 });
  const totBe = open.length ? breakEvenSol(s, book, { left: tot.sh, costLeft: tot.e }) : null;
  return html`${open.length ? html`<caption class="lotcap"><span class="assetcell"><img src="/tokens/rxsol.svg" alt="" width="22" height="22"><b>rxSOL</b></span><span class="muted">${open.length} position${open.length === 1 ? '' : 's'}</span></caption>` : ''}
    <thead><tr><th>Asset</th><th>Date</th><th class="r">Entry value</th><th class="r">Value now</th><th class="r">PnL</th><th class="r">Break-even ${tip('The SOL price at which this position is worth what you paid for it, and how far that is from SOL now. rxSOL is short SOL, so it gains while SOL stays under this. It drifts as borrow interest adds to the debt.', 'About break-even')}</th><th class="r">Days held</th><th></th></tr></thead>
    <tbody>${rows.length ? rows : emptyRow(8, s.wallet ? `${s.wallet.label} holds no rxSOL. Buy some in the panel.` : 'Connect a wallet to see its positions.')}</tbody>
    ${rows.length ? html`<tfoot><tr><td>Total rxSOL</td><td></td><td class="r">${usd(tot.e)}</td><td class="r b">${usd(tot.v)}</td><td class="r ${tot.v - tot.e < 0 ? 'down' : 'up'}">${signedUsd(tot.v - tot.e)}</td><td class="r">${totBe ? usd(totBe) : ''}</td><td></td><td></td></tr></tfoot>` : ''}`;
}
// Closed positions: one row per buy, opening to the buy and the sales that used it up (01 §57).
const keyOf = l => `${l.at}-${l.lastAt}-${l.shares}`;
const EXPLORER = sig => `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent('http://127.0.0.1:8899')}`;
const arrowOut = raw('<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"></path></svg>');
function tradeRows(p, cols) {
  return html`<tr class="more"><td colspan="${cols}"><div class="raised"><table class="num tbl">
    <thead><tr><th>Date</th><th>Action</th><th class="r">Amount</th><th class="r">Price</th><th class="r">Value</th><th></th></tr></thead>
    <tbody>${!p.trades?.length ? emptyRow(6, 'The trades in this position show after the app restarts.') : p.trades.map(t => html`<tr>
      <td>${when(t.at)}</td>
      <td class="${t.action === 'Buy' ? 'up' : 'down'} b">${t.action}</td>
      <td class="r">${num(t.shares, 2)} rxSOL</td>
      <td class="r">${usd(t.price, 4)}</td>
      <td class="r b">${usd(t.usd)}</td>
      <td class="r">${t.sig ? html`<a class="muted" href="${EXPLORER(t.sig)}" target="_blank" rel="noopener noreferrer" aria-label="Open this transaction on the local fork">${arrowOut}</a>` : ''}</td>
    </tr>`)}</tbody></table></div></td></tr>`;
}
function closedPositions(closed) {
  const rows = closed.map(l => {
    const k = keyOf(l), on = openClosed.has(k), pnl = l.sold - l.cost;
    return html`<tr data-cl="${k}" tabindex="0" aria-expanded="${on}" class="${on ? 'opened' : ''}">
      <td class="chev" aria-hidden="true">${chevron}</td>
      <td data-l="Asset">${asset(`${l.trades.length - 1} sale${l.trades.length === 2 ? '' : 's'}`)}</td>
      <td data-l="Date closed">${when(l.lastAt)}</td>
      <td data-l="Entry value" class="r">${money(l.cost, l.cost / l.shares)}</td>
      <td data-l="Close value" class="r b">${money(l.sold, l.sold / l.shares)}</td>
      <td data-l="PnL" class="r">${pnlCell(pnl, l.cost > 0 ? (l.sold / l.cost - 1) * 100 : 0)}</td>
      <td data-l="Days held" class="r">${Math.floor((l.lastAt - l.at) / 86_400)}d</td>
    </tr>${on ? tradeRows(l, 7) : ''}`;
  });
  const tot = closed.reduce((a, l) => ({ e: a.e + l.cost, c: a.c + l.sold }), { e: 0, c: 0 });
  return html`<thead><tr><th style="width:24px"></th><th>Asset</th><th>Date closed</th><th class="r">Entry value</th><th class="r">Close value</th><th class="r">PnL</th><th class="r">Days held</th></tr></thead>
    <tbody>${rows.length ? rows : emptyRow(7, 'No closed positions in this wallet yet.')}</tbody>
    ${rows.length ? html`<tfoot><tr><td></td><td>Total rxSOL</td><td></td><td class="r">${usd(tot.e)}</td><td class="r b">${usd(tot.c)}</td><td class="r ${tot.c - tot.e < 0 ? 'down' : 'up'}">${signedUsd(tot.c - tot.e)}</td><td></td></tr></tfoot>` : ''}`;
}

// rxSOL's price 24 hours ago, for the tile: the book's value per rxSOL then, (reserve − debt × xSOL)
// ÷ rxSOL in circulation then. Circulation then is now's, less what was bought since, plus what was sold.
const rxAgo = { at: 0, busy: false, v: null, t: null, series: [], day: null };
async function loadRxAgo(s) {
  if (rxAgo.busy || Date.now() - rxAgo.at < 60_000) return;
  rxAgo.busy = true; rxAgo.at = Date.now();
  try {
    const [a, ev] = await Promise.all([get('/api/analytics?window=24H'), get('/api/activity?cats=open,add,takeout&size=50')]);
    const book = s.shorts.find(x => x.perShare > 0);
    if (!a?.points?.length || !book || !ev?.rows) return;
    const sharesOf = r => { const m = (r.body ?? '').match(/([\d,.]+) rxSOL/); return m ? Number(m[1].replace(/,/g, '')) : r.cat === 'open' ? r.usd : 0; };
    const supplyAt = t => { let n = book.shares; for (const r of ev.rows) if (r.at > t) n += r.cat === 'takeout' ? sharesOf(r) : -sharesOf(r); return n; };
    // The earliest point in the window where the book already held something.
    const series = [];
    for (const p of a.points) {
      const n = supplyAt(p.at), reserve = p.reserve ?? p.cash;
      if (!(n > 0.5 && reserve > 0)) continue;
      const v = Math.max(0, (reserve - p.debt * p.nav) / n);
      if (!series.length) { rxAgo.v = v; rxAgo.t = p.at; }
      series.push(v);
    }
    rxAgo.series = [...series, book.perShare];
    // The day's buys and sales, for the small card under the trade card.
    const since = s.chain.now - 86_400, dayRows = ev.rows.filter(r => r.at >= since);
    const part = cats => dayRows.filter(r => cats.includes(r.cat));
    rxAgo.day = { bought: part(['open', 'add']).reduce((t, r) => t + (r.usd || 0), 0), buys: part(['open', 'add']).length, sold: part(['takeout']).reduce((t, r) => t + (r.usd || 0), 0), sales: part(['takeout']).length };
  } catch { /* the tile shows no change */ } finally { rxAgo.busy = false; }
}
function rxChange(s, book) {
  loadRxAgo(s);
  if (!book || !(rxAgo.v > 0)) return '';
  const c = (book.perShare / rxAgo.v - 1) * 100, full = s.chain.now - rxAgo.t >= 86_000;
  return html`<span class="${c < 0 ? 'down' : 'up'}">${signedPct(c)}</span> ${full ? '24h' : `since ${clock(rxAgo.t)}`}`;
}

// The two small cards under the trade card (research/01 §83): the day's buys against its sales, and the pool.
function paintCards(s, book) {
  const d = rxAgo.day, n = (c, one) => `${c} ${one}${c === 1 ? '' : 's'}`;
  setHTML(R.day, html`<h3>Last 24 hours</h3>
    <div class="duo"><div><b class="up">${d ? usdK(d.bought) : '–'}</b><span>${d ? `bought in ${n(d.buys, 'trade')}` : 'bought'}</span></div>
      <div><b class="down">${d ? usdK(d.sold) : '–'}</b><span>${d ? `sold in ${n(d.sales, 'trade')}` : 'sold'}</span></div></div>
    <div class="splitbar">${d && d.bought + d.sold > 0 ? html`<i style="flex:${d.bought};background:var(--profit)"></i><i style="flex:${d.sold};background:var(--loss)"></i>` : html`<i style="flex:1"></i>`}</div>`);
  const p = s.pool, nav = s.market.nav, owed = (p?.debt ?? 0) * nav, cv = p?.claimValue ?? 1;
  setHTML(R.poolcard, html`<h3>Pool</h3><dl class="rows">
    <dt>Collateral ratio ${tip('The USDC behind rxSOL over the xSOL it owes lenders, at NAV.')}</dt><dd>${owed > 0 ? pct((p.reserve ?? 0) / owed * 100, 1) : '–'}</dd>
    <dt>Lent by xSOL lenders</dt><dd>${usdK((p?.lent ?? 0) * cv * nav)}</dd>
    <dt>rxSOL market cap</dt><dd>${book ? usdK(book.shares * book.perShare) : '–'}</dd></dl>`);
}

// ---------- the panel: buy or sell rxSOL ----------
// One pooled rxSOL (research/01 §45–48): buying mints rxSOL at the book's value, selling burns it at
// the book's value, less the fees. The book's leverage floats; its routes act only outside the band.
const RX = 'rxSOL';
function paintTicket() {
  const s = app.s;
  if (!R || !s?.ready) return;
  const m = s.market, P = paramsOf(s), L = ladder(P), j = s.settings.jupiter, pool = s.pool;
  const uPx = m.usdc?.price ?? 1;                                             // USDC/USD from Pyth: amounts here are USDC
  const book = s.shorts.find(x => !x.closing && x.perShare > 0) ?? null, my = book?.my ?? null;
  const rate = pool?.borrow?.rate ?? 0;                                       // yearly %, on the debt's value
  setHTML(R.sides, html`${[['buy', 'Buy rxSOL'], ['sell', 'Sell rxSOL']].map(([k, t]) => html`<button type="button" role="tab" data-side="${k}" aria-selected="${side === k}">${t}</button>`)}`);
  R.buybox.hidden = side !== 'buy';
  R.sellbox.hidden = side !== 'sell';
  const rows = [];
  let warn = '', label = '', off = true, rateLine = '', costLine = '', expo = '', info = '', entered = false;
  const pctChips = [25, 50, 75, 100].map(v => html`<button type="button" data-pct="${v}">${v}%</button>`);
  let chips = pctChips;
  const b = pool?.borrow, e = b?.edges;
  const borrowRow = [html`Borrow rate ${tip('What the book pays lenders a year on its xSOL debt, from its USDC.')}`, `${pct(rate, 2)} APR`];

  if (side === 'buy') {
    const tokens = [{ symbol: 'USDC', mint: s.mints.stable, decimals: 6, direct: true }, ...(j.enabled ? j.shortTokens : [])];
    box.update(tokens, s.wallet?.tokens ?? {}, { [WSOL]: 0.02 });
    const t = box.token(), amount = box.value(), swap = !!t && !t.direct;
    entered = amount > 0;
    quote.want(swap ? t.mint : null, box.text());
    const q = quote.q;
    const deposit = swap ? q.data?.minOut ?? 0 : amount;                     // USDC that reaches the book
    box.setSub(!swap ? (amount > 0 ? `~${usd(amount * uPx)}` : '') : q.data ? `about ${num(q.data.out, 2)} USDC` : q.loading ? 'Getting a quote' : q.error ? 'No quote' : '');
    setText(R.slip, swap ? `Slippage ${pct(j.slippageBps / 100, 2)}` : '');
    R.slip.hidden = !swap;

    const [feeP, feeL] = openFeeOf(s, deposit), net = Math.max(0, deposit - feeP - feeL);
    let shares = 0, value = 0, oob = 0, levNow = L.target;
    if (book) {
      const bq = addQuote(book, deposit);
      shares = bq.shares; oob = bq.fee; value = shares * book.perShare;
      // The book's leverage after this money joins, then the buy route brings it back to its lower edge.
      const dv = book.debt * m.nav, after = book.value + net - oob;
      levNow = Math.max(after > 0 ? m.lev * dv / after : 0, L.buy);
    } else {
      // A new book (research/01 §95): the same out-of-band charge as any buy, on the debt to its lower
      // edge, then $1 an rxSOL with 0.1 kept back. The buy route levers it to that edge.
      oob = Math.min(net * L.buy / (m.lev || 1) * Math.abs(s.pool?.params?.buyEnd ?? -130) / 1e4, net / 2);
      shares = Math.max(0, net - oob - 0.1); value = shares; levNow = L.buy;
    }
    const impact = swap && q.data ? Math.max(0, q.data.out - q.data.minOut) : 0;
    const cost = feeP + feeL + oob;
    expo = html`<span>You receive</span><b><img class="tokic" src="/tokens/rxsol.svg" alt="" width="22" height="22">${deposit > 0 ? num(shares, 2) : '0'} rxSOL</b>`;
    chips = t?.direct ? [100, 500, 1000, 5000].map(v => html`<button type="button" data-chip="${v}">${usd(v, 0)}</button>`) : pctChips;
    rateLine = deposit > 0 ? `1 USDC = ${num(shares / deposit, 4)} rxSOL` : book ? `1 rxSOL = ${num(perAt(book, m.navLo ?? m.nav), 4)} USDC` : '1 rxSOL = 1 USDC';
    costLine = deposit > 0 ? `Cost: ${usd(cost + impact, 4)}` : '';
    // The same five lines as Hylo's ticket (research/01 §64); the token and its price are in the box above.
    rows.push(['Position value', deposit > 0 ? usd(value) : '–'],
      ['SOL entry price', usd(m.sol)],
      ['Effective leverage', `x${levNow.toFixed(2)}`],
      borrowRow,
      ['Execution cost', deposit > 0 ? usd(cost + impact, 4) : '–']);
    info = deposit > 0 || book ? html`Buying rxSOL now is equivalent to a <b>short</b> position on SOL @ <b>${usd(m.sol)}</b> with <b>${levNow.toFixed(2)}x</b> leverage. Leverage will be automatically adjusted for risk.` : '';

    const cap = pool?.controls.reserveCap ?? 0, paused = !!pool?.controls.shortsPaused;
    if (!m.ready) warn = `${m.notReady}. Nothing can trade until it does.`;
    else if (paused) warn = 'New buys are paused by the admin. Selling still works.';
    else if (swap && q.data?.tooCostly) warn = `This swap costs ${pct(q.data.impactBps / 100, 2)} against the market, over the ${pct(q.data.maxCostBps / 100, 2)} limit. Pay in USDC instead.`;
    else if (swap && q.error) warn = q.error;
    else if (cap > 0 && deposit > 0 && pool.reserve + deposit > cap) warn = `The pool is at its cap: ${usd(pool.reserve)} held of ${usd(cap)}.`;

    label = deposit > 0 ? `Buy ${num(shares, 2)} rxSOL` : 'Buy rxSOL';
    if (!s.wallet) label = 'Connect a wallet';
    else if (!pool) label = 'The pool is not created yet';
    else if (!m.ready) label = 'Not ready';
    else if (paused) label = 'Buying is paused';
    else if (!(amount > 0)) label = 'Enter an amount';
    else if (amount > box.maxAmount() + 1e-9) label = `Not enough ${t.symbol}`;
    else if (swap && !q.data) label = q.loading ? 'Getting a quote' : 'No quote for this swap';
    else if (swap && q.data.tooCostly) label = 'This swap costs too much';
    else if (deposit < 1) label = 'The smallest buy is 1 USDC';
    else off = false;
  } else {
    const held = my?.held ?? 0;
    sbox.balLabel = 'Held';
    sbox.update([{ symbol: RX, mint: RX, decimals: 6, direct: true }], { [RX]: held });
    const shares = Math.min(sbox.value(), held);
    entered = sbox.value() > 0;
    const oq = book && shares > 0 ? outQuote(book, shares) : null;
    sbox.setSub(oq ? `~${usd(oq.value * uPx)}` : '');
    const outs = [{ symbol: 'USDC', mint: s.mints.stable, decimals: 6, direct: true }, ...(j.enabled ? j.shortTokens : [])];
    rbox.update(outs, s.wallet?.tokens ?? {});
    const t = rbox.token(), swap = !!t && !t.direct;
    // The swap gets the payout less the 1% the backend holds back (actions.mjs, take_out). The
    // quote is asked at three significant figures, so a price tick doesn't ask again, then scaled.
    const usdcIn = oq ? oq.payout * 0.99 : 0, asked = usdcIn >= 1 ? Number(usdcIn.toPrecision(3)) : 0;
    squote.want(swap && asked > 0 ? t.mint : null, asked > 0 ? String(asked) : '');
    const q = squote.q, scale = q.data?.usdcIn > 0 ? usdcIn / q.data.usdcIn : 0;
    const outAmt = !oq ? 0 : swap ? (q.data ? q.data.out * scale : 0) : oq.payout;
    const swapCost = swap && q.data ? usdcIn * q.data.impactBps / 1e4 : 0;
    const recv = oq ? (oq.payout - swapCost) * uPx : 0;
    rbox.show(outAmt);
    rbox.setSub(!oq ? '' : !swap ? `~${usd(recv)}` : q.data ? `~${usd(recv)}` : q.loading ? 'Getting a quote' : q.error ? 'No quote' : '');
    setText(R.slip, swap ? `Slippage ${pct(j.slippageBps / 100, 2)}` : '');
    R.slip.hidden = !swap;
    // First in, first out (research/01 §48): the oldest rxSOL bought is the first sold.
    let basis = 0, left = shares;
    for (const l of my?.lots ?? []) { if (left <= 0) break; const take = Math.min(left, l.shares); basis += l.cost * take / l.shares; left -= take; }
    const known = !!my?.lots && left <= 1e-6;
    const cost = oq ? oq.fee + oq.feeP + swapCost : 0;
    // As Hylo's sell ticket: what this sale makes or loses against what it cost, then four rows.
    const pnl = oq && known ? recv - basis * uPx : null;
    expo = '';
    rateLine = !book ? 'No rxSOL book' : swap && q.data && shares > 0 ? `1 rxSOL = ${num(outAmt / shares, 6)} ${t.symbol}` : `1 rxSOL = ${num(Math.min(book.perShare, perAt(book, m.navHi ?? m.nav)), 4)} USDC`;
    costLine = oq ? `Cost: ${usd(cost, 4)}` : '';
    rows.push(['Value to receive', oq && (!swap || q.data) ? `~${usd(recv)}` : '–'],
      ['Position PnL', pnl == null ? '–' : signedUsd(pnl), pnl == null ? '' : pnl < 0 ? 'down' : 'up'],
      ['SOL exit price', usd(m.sol)],
      ['Effective leverage', oq ? (Number.isFinite(oq.levAfter) ? `x${oq.levAfter.toFixed(2)}` : '–') : book ? `x${(book.lev ?? 0).toFixed(2)}` : '–'],
      ['Execution cost', oq ? usd(cost, 4) : '–']);
    if (oq?.tooBig) warn = `Selling that much now would leave the book over ${lev(P.sellOuter / 1e4)} on SOL. Sell in parts: the sell route buys the debt back in between.`;
    else if (swap && q.data?.tooCostly) warn = `This swap costs ${pct(q.data.impactBps / 100, 2)} against the market, over the ${pct(q.data.maxCostBps / 100, 2)} limit. Receive USDC instead.`;
    else if (swap && q.error) warn = q.error;
    label = shares > 0 ? `Sell ${num(shares, 2)} rxSOL` : 'Sell rxSOL';
    if (!s.wallet) label = 'Connect a wallet';
    else if (!book || !(held > 0)) label = 'No rxSOL to sell';
    else if (!(shares > 0)) label = 'Enter an amount';
    else if (sbox.value() > held + 1e-9) label = 'Not that much rxSOL';
    else if (oq?.tooBig) label = 'Sell in parts';
    else if (swap && usdcIn < 1) label = 'Too little to swap';
    else if (swap && !q.data) label = q.loading ? 'Getting a quote' : 'No quote for this swap';
    else if (swap && q.data.tooCostly) label = 'This swap costs too much';
    else off = false;
  }
  setHTML(R.expo, expo);
  setHTML(R.chips, html`${chips}`);
  // What a buy gives sits above the button; the rows under it always show (research/01 §83).
  R.expo.hidden = !expo;
  R.quote.hidden = false;
  setText(R.rate, rateLine);
  setText(R.cost, costLine);
  setHTML(R.rows, html`${rows.map(([k, v, c]) => html`<dt>${k}</dt><dd class="${c ?? ''}">${v}</dd>`)}`);
  setHTML(R.info, info && !infoShut ? html`<p>${info}</p><button type="button" class="x" data-act="shutinfo" aria-label="Hide this note">${raw('<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>')}</button>` : '');
  R.info.hidden = !info || infoShut;
  setText(R.warn, warn);
  R.warn.hidden = !warn;
  setText(R.cta, label);
  R.cta.disabled = off;
}

function onClick(e) {
  const pa = e.target.closest('[data-pos-act]');
  if (pa) {
    // Buy more and Sell (Portfolio's buttons) use this card; List keeps its own dialog.
    if (pa.dataset.posAct === 'add' || pa.dataset.posAct === 'out') { side = pa.dataset.posAct === 'add' ? 'buy' : 'sell'; reflect('short'); paintTicket(); sheet(true); return (side === 'buy' ? R.buybox : R.sellbox).querySelector('input')?.focus(); }
    return openPosition(pa.dataset.posAct, pa.dataset.short);
  }
  const cl = e.target.closest('tr[data-cl]');
  if (cl && !e.target.closest('a')) { const k = cl.dataset.cl; if (openClosed.has(k)) openClosed.delete(k); else openClosed.add(k); return update(app.s); }
  const el = e.target.closest('[data-act],[data-chip],[data-pct],[data-range],[data-tab],[data-side]');
  if (!el || el.disabled) return;
  if (el.dataset.side) { side = el.dataset.side; reflect('short'); return paintTicket(); }
  if (el.dataset.chip) return box.set(Number(el.dataset.chip));
  if (el.dataset.pct) { const bx = side === 'buy' ? box : sbox; return bx.set(bx.maxAmount() * Number(el.dataset.pct) / 100); }
  if (el.dataset.range) { range = el.dataset.range; paintRanges(); return loadChart(); }
  if (el.dataset.tab) { tab = el.dataset.tab; reflect('short'); return update(app.s); }
  const act = el.dataset.act;
  if (act === 'closesheet') return sheet(false);
  if (act === 'shutinfo') { infoShut = true; return paintTicket(); }
  if (act === 'flip') { side = 'buy'; reflect('short'); paintTicket(); return R.buybox.querySelector('input')?.focus(); }
  if (act === 'trade') return side === 'buy' ? buy() : sell();
  if (act === 'hylo') return runTx('hylo', { short: el.dataset.short }, { title: "Trade on Hylo's swap" });
}
async function buy() {
  const t = box.token();
  const r = await runTx('open_short', t.direct ? { amount: box.text() } : { amount: box.text(), token: t.mint }, { title: 'Buy rxSOL' });
  if (r?.ok) { box.clear(); sheet(false); tab = 'open'; reflect('short'); }
}
async function sell() {
  const s = app.s, book = s.shorts.find(x => !x.closing && x.perShare > 0), held = book?.my?.held ?? 0;
  const all = sbox.value() >= held - 1e-6;
  const t = rbox.token(), out = t && !t.direct ? { token: t.mint } : {};
  const r = await runTx('take_out', all ? { short: book.address, pct: '100', ...out } : { short: book.address, shares: sbox.text(), ...out }, { title: 'Sell rxSOL' });
  if (r?.ok) { sbox.clear(); sheet(false); }
}

// ---------- the chart ----------
function paintRanges() {
  setHTML(R.ranges, html`${['1D', '1W', '1M', '90D'].map(r => html`<button type="button" data-range="${r}" aria-pressed="${r === range}">${r}</button>`)}`);
}
async function loadChart() {
  if (chartBusy) return;
  chartBusy = true;
  const asked = range;
  const r = await get(`/api/chart?range=${asked}&asset=SOL`);
  chartBusy = false;
  if (!R) return;
  if (asked !== range) return loadChart();
  chart.at = Date.now();
  if (!Array.isArray(r.points)) return;
  chart.points = r.points;
  chart.sol = app.s?.market?.sol ?? 0;
  if (app.s?.ready) update(app.s);
}
// The price 24 hours before `nowMs` (chain time): the last point at or before then, with full = true.
// A fork younger than a day has no such point: then it is the first point, with full = false,
// and the strip says "since <time>" instead of "24h".
// It reads a week of prices of its own, so the figure does not change with the chart's range.
const weeks = { xSOL: { points: [], at: 0, busy: false }, SOL: { points: [], at: 0, busy: false } };
async function loadWeek(asset) {
  const week = weeks[asset];
  if (week.busy || Date.now() - week.at < 60_000) return;
  week.busy = true;
  const r = await get(`/api/chart?range=1W&asset=${asset}`).catch(() => null);
  week.busy = false; week.at = Date.now();
  if (Array.isArray(r?.points)) { week.points = r.points; if (R && app.s?.ready) update(app.s); }
}
function dayAgo(nowMs, asset = 'xSOL') {
  loadWeek(asset);
  const week = weeks[asset];
  const target = nowMs - 86_400_000;
  let ref = null, first = null;
  for (const p of week.points.length ? week.points : asset === 'SOL' ? chart.points : []) {
    if (!(Number.isFinite(p[1]) && p[1] > 0)) continue;
    if (!first || p[0] < first[0]) first = p;
    if (p[0] <= target && (!ref || p[0] > ref[0])) ref = p;
  }
  const p = ref ?? first;
  return p ? { v: p[1], at: p[0], full: !!ref } : null;
}
// The SOL chart is TradingView's Lightweight Charts (tv.js, research/01 §60): the history for the
// range, then the live price as its last point. rxSOL is a short on SOL, so the chart is SOL's (01 §75).
function drawChart() {
  const s = app.s;
  const pts = chart.points.filter(p => Number.isFinite(p[1]) && p[1] > 0).sort((a, b) => a[0] - b[0]);
  if (!tv) return;
  R.chartEmpty.hidden = pts.length >= 2;
  tv.set(pts, s?.ready ? [s.chain.now * 1000, s.market.sol] : null, range, STEP[range] ?? 3600);
  tv.level(breakEvenSolAll(s), 'Break-even');
}
const STEP = { '1D': 900, '1W': 7200, '1M': 28_800, '90D': 86_400 };
// The xSOL price at which all the reader's rxSOL is worth what it cost them. A share of a short is
// worth (reserve − debt × xSOL price) ÷ shares, so across their shorts, with w = their share of
// each: break-even = (Σ w·reserve − paid) ÷ Σ w·debt. It drifts as borrow interest adds to debt.
// The same break-even as a SOL price: xSOL moves with SOL at xSOL's leverage L (see breakEvenSol).
function breakEvenSolAll(s) {
  const m = s?.market, nav = breakEven(s);
  if (!nav || !m || !(m.lev > 1) || !(m.nav > 0)) return null;
  const sol = m.sol * (nav / m.nav + m.lev - 1) / m.lev;
  return sol > 0 ? sol : null;
}
function breakEven(s) {
  let r = 0, d = 0, paid = 0;
  for (const x of s?.shorts ?? []) {
    if (!x.my || !(x.shares > 0) || x.wiped) continue;
    const w = x.my.shares / x.shares;
    r += w * x.reserve; d += w * x.debt; paid += x.my.paid;
  }
  return d > 0 && paid > 0 ? (r - paid) / d : null;
}
