// Pool: who is where on the leverage ladder, what the pool holds and owes, what the book traded
// to stay in its band, and the limits it runs under. No netting: one pooled book has no other
// short to net against (research/01 §45, §62).
import { html, refs, setHTML, usd, usdK, pct, num, lev, clock, clockS, dur, tip, emptyRow, ladder, paramsOf, assetTabs, feeInfo, feeTip } from './util.js';

export const accent = 'var(--ink)';
let R = null;

const view = () => html`
<div class="titlebar" style="align-items:flex-end"><h1>xSOL pool</h1>${assetTabs()}</div>
${body()}`;
// The pool's figures alone, for the Pool tab of Analytics (research/01 §49).
const body = () => html`
<div class="num strip" data-ref="strip"></div>
<div class="cards">
  <div class="card"><h2>Shorts by leverage on SOL</h2><div data-ref="hist"></div></div>
  <div class="card"><h2>Balance sheet ${tip('Lenders are paid first, in xSOL. Shorts keep the rest.')}</h2>
    <div class="num sheetcols" data-ref="sheet"></div><p class="num note" style="margin-top:12px" data-ref="idle"></p></div>
</div>
<div class="split">
  <div class="wide"><h2 style="margin-bottom:6px">Rebalancing, hour by hour ${tip("What the book traded each hour to stay in its band, in dollars: through the routes, and through Hylo's swap when it is the better price. Buyers and sellers of rxSOL already meet inside the book, so only the leftover trades.")}</h2>
    <div class="scrollx"><table class="num tbl stk" style="min-width:620px" data-ref="hours"></table></div></div>
  <div class="card card-r"><h2>Limits</h2><dl class="num kv" data-ref="limits"></dl><div class="meter" data-ref="meter" hidden><div></div></div></div>
</div>
<div><h2 style="margin-bottom:6px">What happened</h2>
  <div class="feed"><table class="num tbl" data-ref="feed"></table></div></div>`;

export function embed(el) { el.innerHTML = String(body()); R = refs(el); }
export function mount(root) { root.className = 'main stack'; root.innerHTML = String(view()); R = refs(root); }
export function unmount() { R = null; }

export function histogram(s, L) {
  const edges = [L.buy, ...[1, 2, 3, 4].map(i => L.buy + ((L.sell - L.buy) * i) / 5), L.sell];
  const bins = Array(7).fill(0);
  for (const x of s.shorts) {
    const v = x.wiped || x.lev === null ? Infinity : x.lev;
    let i = 0;
    while (i < 6 && v >= edges[i]) i++;
    if (v === L.buy) i = 0;
    bins[i]++;
  }
  const top = Math.max(1, ...bins), H = c => (c / top) * 160;
  const tx = 60 + ((L.target - L.buy) / (L.sell - L.buy)) * 300;
  const fill = i => (i === 0 ? '#0b6a73' : i === 6 ? '#990f3d' : '#8a7f7a');
  const mid = bins.slice(1, 6).reduce((a, b) => a + b, 0);
  return html`<svg viewBox="0 0 420 210" width="100%" role="img" aria-label="${bins[0]} shorts under ${lev(L.buy)}, ${mid} between ${lev(L.buy)} and ${lev(L.sell)}, ${bins[6]} over ${lev(L.sell)}">
    <rect x="0" y="0" width="60" height="170" fill="#0b6a73" opacity=".08"></rect><rect x="360" y="0" width="60" height="170" fill="#990f3d" opacity=".08"></rect>
    ${bins.map((c, i) => (c ? html`<rect x="${8 + 60 * i}" y="${(170 - H(c)).toFixed(1)}" width="44" height="${H(c).toFixed(1)}" fill="${fill(i)}"></rect>` : ''))}
    <path d="M0 170H420" stroke="#1a1817"></path><path d="M${tx.toFixed(1)} 0V170" stroke="#1a1817" stroke-dasharray="3 3"></path>
    <g font-family="Libre Franklin, sans-serif" font-size="11" text-anchor="middle" font-weight="600">${bins.map((c, i) => (c ? (H(c) > 22
      ? html`<text x="${30 + 60 * i}" y="${(170 - H(c) + 15).toFixed(1)}" fill="#fff1ec">${c}</text>`
      : html`<text x="${30 + 60 * i}" y="${(170 - H(c) - 5).toFixed(1)}" fill="#1a1817">${c}</text>`) : ''))}</g>
    ${s.shorts.length ? '' : html`<text x="210" y="90" text-anchor="middle" font-family="Libre Franklin, sans-serif" font-size="13" fill="#5e5552">No shorts are open</text>`}
    <g font-family="Libre Franklin, sans-serif" font-size="11" fill="#5e5552" text-anchor="middle"><text x="60" y="186">${lev(L.buy)}</text><text x="${tx.toFixed(1)}" y="186">${lev(L.target)}</text><text x="360" y="186">${lev(L.sell)}</text><text x="30" y="204">buy route</text><text x="390" y="204">sell route</text></g>
  </svg>`;
}

export function update(s) {
  if (!R) return;
  const m = s.market, p = s.pool, L = ladder(paramsOf(s));
  const reserve = p?.reserve ?? 0, debt = p?.debt ?? 0, lent = p?.lent ?? 0, idle = p?.idle ?? 0;
  const owed = debt * m.nav, equity = reserve - owed;
  const traded = s.totals.routes + s.totals.hylo;
  setHTML(R.strip, html`
    <div><b>${usdK(reserve)}</b><span>Reserve</span></div>
    <div><b>${owed > 0 ? pct((reserve / owed) * 100) : '–'}</b><span>Pool CR</span></div>
    <div><b>${s.counts.open}</b><span>Shorts open</span></div>
    <div><b>${usdK(traded)}</b><span>Rebalanced</span></div>`);
  setHTML(R.hist, histogram(s, L));

  const earning = p?.earn?.earning ?? 0, cash = p?.earn?.cash ?? reserve;
  setHTML(R.sheet, reserve > 0 ? html`
    <div><div class="seg2" style="flex:1;background:#0b6a73"><b>${usdK(reserve)}</b> USDC reserve</div><div class="cap">What the pool holds</div></div>
    <div>${equity > 0 ? html`<div class="seg2" style="flex:${Math.max(equity, reserve * 0.12).toFixed(0)};background:#990f3d"><b>${usdK(equity)}</b> shorts</div>` : ''}
      ${owed > 0 ? html`<div class="seg2" style="flex:${Math.max(owed, reserve * 0.12).toFixed(0)};background:#765d00"><b>${usdK(owed)}</b> lenders, ${num(debt)} xSOL</div>` : ''}
      <div class="cap">Who it belongs to</div></div>`
    : html`<div class="none">No shorts are open, so the pool holds no USDC.</div>`);
  setHTML(R.idle, html`Idle in the pool: <b class="b" style="color:#1a1817">${num(idle)} xSOL</b> (${usdK(idle * m.nav)}) of ${num(lent)} lent in. The reserve stays in USDC in the pool's vault. Lenders are paid by the book's ${pct(s.pool?.borrow?.rate ?? 0, 2)} borrow rate.`);

  setHTML(R.hours, html`<thead><tr><th>Hour</th><th class="r">Book selling xSOL</th><th class="r">Book buying xSOL</th><th class="r">Through routes</th><th class="r">Through Hylo's swap</th></tr></thead>
    <tbody>${s.hours.length ? s.hours.map(h => html`<tr>
      <td data-l="Hour">${clock(h.hour)}</td><td data-l="Book selling xSOL" class="r">${usd(h.selling, 0)}</td><td data-l="Book buying xSOL" class="r">${usd(h.buying, 0)}</td>
      <td data-l="Through routes" class="r">${usd(h.routes, 0)}</td><td data-l="Through Hylo's swap" class="r">${usd(h.hylo, 0)}</td>
    </tr>`) : emptyRow(5, 'The book has not needed a trade yet.')}</tbody>`);

  const c = p?.controls, cap = c?.reserveCap ?? 0;
  const policy = ['When its price beats the route', 'Owners at once, others when it beats the route', 'Whenever it is open'][c?.hyloMode ?? 0];
  const fe = feeInfo(s);
  setHTML(R.limits, html`
    <dt>Hylo's swap is used</dt><dd>${policy}</dd>
    <dt>Hylo now</dt><dd>CR ${pct(m.cr * 100, 1)}, ${m.canSell ? 'xSOL to hyUSD open' : m.canBuy ? 'hyUSD to xSOL open' : 'swap closed'}</dd>
    <dt>Hylo epoch ends in</dt><dd>${dur(s.chain.epochEndsIn)}</dd>
    <dt>New shorts</dt><dd>${c?.shortsPaused ? html`<span class="warn b">Paused</span>` : 'Open'}</dd>
    <dt>New lending</dt><dd>${c?.lendingPaused ? html`<span class="warn b">Paused</span>` : 'Open'}</dd>
    <dt>Cap on USDC for shorts</dt><dd>${cap > 0 ? `${usdK(reserve)} of ${usdK(cap)}` : 'No cap'}</dd>
    <dt>Fees ${tip(feeTip(s))}</dt><dd>${(r => `${pct(r.open / 100, 2)} open, ${pct((fe.scarce ? r.closeScarce : r.close) / 100, 2)} close, ${pct(r.trade / 100, 2)} trade${fe.scarce ? `, +${pct(r.openScarceLenders / 100, 2)} to lenders on opens while xSOL is scarce` : ''}`)(fe.rates)}</dd>
    <dt>Covered by the protocol</dt><dd>${usd(fe.covered ?? 0)} of losses, by the admin's choice</dd>
    <dt>Protocol income</dt><dd>${usd(fe.income ?? 0)} in all, ${usd(fe.protocol ?? 0)} kept${fe.lenders ? `; ${usd(fe.lenders)} of scarcity fees to lenders` : ''}</dd>`);
  R.meter.hidden = !(cap > 0);
  R.meter.firstElementChild.style.width = cap > 0 ? Math.min(100, (reserve / cap) * 100).toFixed(1) + '%' : '0';

  setHTML(R.feed, html`<tbody>${s.activity.length ? s.activity.map(a => html`<tr><td style="width:84px" class="muted">${a.at ? clockS(a.at) : ''}</td><td>${a.body}</td></tr>`) : emptyRow(2, 'Nothing yet on this fork.')}</tbody>`);
}
