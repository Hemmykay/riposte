// Lending, as analytics: where lenders' yield comes from and every lender pool. It used to sit on
// the Lend page; the page is now the price, the yield and the panel only (01 §56). This module
// paints the Analytics page's Lending tab.
import { html, setHTML, usd, usdK, pct, num, tip, notBuilt, feeInfo, yxApy, apyPct } from './util.js';
import { iconOf } from './tokens.js';

const arrow = html`<div class="arw" aria-hidden="true"><svg width="28" height="16" viewBox="0 0 28 16"><path d="M2 8H24M18 2L25 8L18 14" fill="none" stroke="currentColor" stroke-width="2"></path></svg></div>`;

export const markup = () => html`
<div class="num strip" data-ref="lstrip"></div>
<div class="card" style="margin-top:22px">
  <h2>Where the yield comes from ${tip("Shorts borrow lenders' xSOL and pay a yearly rate on what that debt is worth, charged by the second from their USDC. Each pool has its own base rate. The base is multiplied when the book is short of lent xSOL (its leverage on SOL stays under the buy trigger), up to a ceiling, which pays lenders more to bring xSOL in. Nothing is charged while the book is over its sell trigger. 5% goes to the protocol. The rest becomes xSOL owed to lenders, through a short that wants more debt, with no market trade. Lenders earn the rate times the share borrowed: idle xSOL earns nothing.")}</h2>
  <div class="flow" data-ref="lflow"></div>
</div>
<div style="margin-top:22px"><h2 style="margin-bottom:6px">Lender pools</h2>
  <div class="scrollx"><table class="num tbl stk" style="min-width:640px" data-ref="lpools"></table></div></div>`;

export const borrowOf = p => ({ rate: 0, base: 0, mult: 1, ceiling: 2, bookLev: null, edges: { pause: 3.857, start: 2.538, full: 2.333 }, utilisation: 0, lenderApy: 0, paid: 0, pot: 0, fee: 0, harvested: 0, ...(p?.borrow ?? {}) });

export function paint(R, s) {
  const m = s.market, p = s.pool;
  const lent = p?.lent ?? 0, debt = p?.debt ?? 0, idle = p?.idle ?? 0, reserve = p?.reserve ?? 0;
  const b = borrowOf(p), cv = p?.claimValue ?? 1;
  setHTML(R.lstrip, html`
    <div><b>${num(lent)}</b><span>xSOL deposited (${usdK(lent * m.nav)})</span></div>
    <div><b>${lent > 0 ? pct((debt / lent) * 100) : '0%'}</b><span>Lent to shorts</span></div>
    <div><b>${num(idle)}</b><span>xSOL free to withdraw</span></div>
    <div><b>${cv.toFixed(6)}</b><span>xSOL per yxSOL</span></div>`);
  const u = b.utilisation, e = b.edges;
  setHTML(R.lflow, html`
    <div class="box"><div class="small muted">Borrowed by shorts</div><b class="num v">${pct(u, 1)}</b>
      <div class="bar2"><span style="flex:${u};background:var(--gold)"></span><span style="flex:${Math.max(0, 100 - u)};background:#8a7f7a"></span></div>
      <div class="num small muted">${num(debt)} of ${num(lent)} xSOL lent in. ${usdK(reserve)} USDC backs the shorts.</div></div>
    ${arrow}
    <div class="box"><div class="small muted">Borrow rate now</div><b class="num v">${pct(b.rate, 2)}</b>${curveSvg(b)}
      <div class="num small muted">Base ${pct(b.base, 2)} × ${b.mult.toFixed(2)}${b.bookLev ? `, the book at ${b.bookLev.toFixed(3)}x on SOL` : ''}. Up to ${b.ceiling}x under ${e.full.toFixed(3)}x; nothing over ${e.pause.toFixed(3)}x.</div></div>
    ${arrow}
    <div class="box big">
      <div class="line"><span>Lender yield now ${tip('The borrow rate, times the share of the lent xSOL that is borrowed, less the protocol’s 5%. This is what is accruing this second, paid in xSOL. It is zero while the book is outside its band. The yxSOL APY then drops to the xSOL already earned and still to be collected, and does not go to zero.')}</span><b class="num gold">${pct(b.lenderRate ?? 0, 2)} a year</b></div>
      <div class="line"><span>Interest charged so far</span><b class="num">${usd(b.paid)}</b></div>
      <div class="line"><span>Waiting to become xSOL</span><b class="num">${usd(b.pot)}</b></div>
      <div class="line"><span>Paid to lenders so far</span><b class="num">${num(b.harvested)} xSOL</b></div>
      <div class="line muted"><span>Protocol, 5% of the interest</span><b class="num">${usd(b.fee)}</b></div>
    </div>`);
  setHTML(R.lpools, html`<thead><tr><th>Pool</th><th class="r">Yield, in the xAsset</th><th class="r">Deposited</th><th class="r">Lent to shorts</th><th class="r">Free to withdraw now</th></tr></thead>
    <tbody><tr><td data-l="Pool" class="b"><img class="coin" src="${iconOf('xSOL')}" alt="" width="24" height="24">xSOL</td><td data-l="Yield, in the xAsset" class="r">${apyPct(yxApy(p))} a year</td><td data-l="Deposited" class="r">${usdK(lent * m.nav)}</td><td data-l="Lent to shorts" class="r">${lent > 0 ? pct((debt / lent) * 100) : '0%'}</td><td data-l="Free to withdraw now" class="r">${usdK(idle * m.nav)}</td></tr>
    ${['xBTC', 'xHYPE', 'xZEC'].map(a => html`<tr class="off"><td data-l="Pool" class="b"><img class="coin" src="${iconOf(a)}" alt="" width="24" height="24">${a}</td><td class="r full" colspan="4">${notBuilt()}</td></tr>`)}</tbody>`);
}

// The multiplier, drawn small: the book's leverage on SOL across, the multiplier up, a dot where the book is now.
function curveSvg(b) {
  const W = 160, H = 56, e = b.edges, lo = 2.0, hi = 4.3, top = Math.max(b.ceiling, 1);
  const x = l => ((Math.min(hi, Math.max(lo, l)) - lo) / (hi - lo)) * W, y = m => H - (m / top) * (H - 4);
  const pts = [[lo, top], [e.full, top], [e.start, 1], [e.pause, 1], [e.pause, 0], [hi, 0]].map(([l, m]) => `${x(l)},${y(m)}`).join(' ');
  return html`<svg viewBox="-2 -2 ${W + 4} ${H + 4}" width="100%" height="${H + 4}" style="display:block;margin:8px 0" role="img" aria-label="Multiplier on the base rate against the book's leverage">
    <polyline fill="none" stroke="#8a7f7a" stroke-width="1.5" points="${pts}"></polyline>
    ${[e.full, e.start, e.pause].map(l => html`<line x1="${x(l)}" x2="${x(l)}" y1="0" y2="${H}" stroke="#d6cfc8" stroke-dasharray="2 2"></line>`)}
    ${b.bookLev ? html`<circle cx="${x(b.bookLev)}" cy="${y(b.mult)}" r="4" fill="var(--gold)" stroke="#1a1817"></circle>` : ''}</svg>`;
}
