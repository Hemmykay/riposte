// Routes, as analytics: the prices the pool posts when shorts leave their range, and who
// fills them. Nobody fills them by hand here: on chain, fillers (searchers and market makers)
// reach them through aggregators like Jupiter and Titan, and the backend runs one filler of its
// own (backend/filler.mjs). This module paints the live part of the Analytics page's Routes tab.
import { html, setHTML, setText, usd, usdK, num, lev, bps, bpsNum, clockS, dur, tip, emptyRow, ladder, paramsOf, fillBps } from './util.js';

export const markup = () => html`
<div class="num strip" data-ref="rstrip"></div>
<div class="cards wide" style="margin-top:22px">
  <div class="card routecard">
    <div class="routehead"><h2>Sell route</h2><span data-ref="selltip"></span><span data-ref="sellpill"></span><span class="num cnt" data-ref="sellcnt"></span></div>
    <div data-ref="sellcurve"></div>
  </div>
  <div class="card routecard">
    <div class="routehead"><h2>Buy route</h2><span data-ref="buytip"></span><span data-ref="buypill"></span><span class="num cnt" data-ref="buycnt"></span></div>
    <div data-ref="buycurve"></div>
  </div>
</div>
<div style="margin-top:22px">
  <h2 style="margin-bottom:6px">Open routes ${tip("The book's route opens when its leverage leaves the band and closes when it is back at the edge it crossed. Fillers trade against it; when Hylo's swap pays better the pool uses it.")}</h2>
  <div class="scrollx"><table class="num tbl stk" style="min-width:680px" data-ref="ropen"></table></div>
</div>
<div style="margin-top:22px">
  <h2 style="margin-bottom:6px">Recent fills ${tip("Hylo's swap is one-way: xSOL to hyUSD is open while Hylo is at 150% or more, hyUSD to xSOL opens under 150%.")}</h2>
  <div class="scrollx"><table class="num tbl stk" style="min-width:620px" data-ref="rfills"></table></div>
</div>`;

// One route's price curve: from its first price to its last, with a dot for every open route.
function curve({ start, end, hylo, hyloText, dots, left, right, name }) {
  const lo = Math.min(start, end, 0, hylo ?? 0), hi = Math.max(start, end, 0, hylo ?? 0), pad = (hi - lo) * 0.1;
  const Y = b => 18 + ((hi + pad - b) / (hi - lo + 2 * pad)) * 122;
  const U = b => Math.max(0, Math.min(1, (b - start) / (end - start || 1)));
  const best = dots.length ? dots[0] : null;
  const ticks = [[end, bpsNum(end)], [0, 'NAV'], [start, bpsNum(start)]];
  const hyloUp = hylo !== null && Y(hylo) < 34;
  const hyloRight = hylo !== null && Math.abs(end - hylo) > Math.abs(start - hylo);   // the label goes where the route's line is far away
  return html`<svg class="curve" viewBox="0 0 340 170" role="img" aria-label="${name} price: starts at ${bps(start)} against NAV and walks to ${bps(end)}.${best === null ? ' No route is open.' : ` Now ${bps(best)}.`}${hylo === null ? '' : ` ${hyloText} ${bps(hylo)}.`}">
    <g font-size="10" fill="#5e5552" font-family="Libre Franklin, sans-serif">${ticks.map(([b, t]) => html`<text x="304" y="${(Y(b) + 3.5).toFixed(1)}">${t}</text>`)}<text x="0" y="164">${left}</text><text x="300" y="164" text-anchor="end">${right}</text></g>
    <path d="M0 ${Y(0).toFixed(1)}H300" stroke="#1a1817" stroke-width="1"></path>
    ${hylo === null ? '' : html`<path d="M0 ${Y(hylo).toFixed(1)}H300" stroke="#a8201a" stroke-width="1" stroke-dasharray="4 3"></path><text x="${hyloRight ? 294 : 6}" y="${(Y(hylo) + (hyloUp ? 13 : -5)).toFixed(1)}" text-anchor="${hyloRight ? 'end' : 'start'}" font-size="10" fill="#a8201a" font-family="Libre Franklin, sans-serif" stroke="#fff1ec" stroke-width="3" paint-order="stroke">${hyloText} ${bpsNum(hylo)}</text>`}
    <path d="M0 ${Y(start).toFixed(1)}L300 ${Y(end).toFixed(1)}" fill="none" stroke="#0b6a73" stroke-width="2.5"></path>
    ${dots.slice(0, 8).reverse().map(b => html`<circle cx="${(U(b) * 300).toFixed(1)}" cy="${Y(start + (end - start) * U(b)).toFixed(1)}" r="6" fill="#990f3d" stroke="#fff1ec" stroke-width="2"></circle>`)}
    ${best === null ? '' : html`<text x="${Math.min(232, U(best) * 300 + 10).toFixed(1)}" y="${(Y(start + (end - start) * U(best)) + (end > start ? 17 : -9)).toFixed(1)}" font-size="11" font-weight="600" fill="#1a1817" font-family="Libre Franklin, sans-serif" stroke="#fff1ec" stroke-width="3" paint-order="stroke">now ${bpsNum(best)}</text>`}
  </svg>`;
}

export function paint(R, s) {
  if (!R?.rstrip || !s?.ready) return;
  const m = s.market, P = paramsOf(s), L = ladder(P);
  // best price first, the order fillers take them in
  const sells = s.shorts.filter(x => x.side === 2 && x.fill > 0).sort((a, b) => b.price - a.price);
  const buys = s.shorts.filter(x => x.side === 1 && x.fill > 0).sort((a, b) => a.price - b.price);
  const any = sells[0] ?? buys[0];
  const nav = any ? any.own / (1 + any.bps / 1e4) : m.nav;                    // the NAV the program priced from
  const sellSize = sells.reduce((t, x) => t + x.fill, 0), buySize = buys.reduce((t, x) => t + x.fill, 0);

  setHTML(R.rstrip, html`
    <div><b>${sells.length ? bps(fillBps(sells[0])) : 'Closed'}</b><span>Sell route bid</span></div>
    <div><b>${usdK(sellSize * nav)}</b><span>Sell route size</span></div>
    <div><b>${buys.length ? bps(fillBps(buys[0])) : 'Closed'}</b><span>Buy route ask</span></div>
    <div><b>${usdK(buySize * nav)}</b><span>Buy route size</span></div>`);

  // The collateral ratio at which xSOL has this leverage: L = CR / (CR - 1), so CR = L / (L - 1).
  const crOf = l => `${Math.round(l / (l - 1) * 100)}%`;
  const pill = on => (on ? html`<span class="pill-on">Open</span>` : html`<span class="pill-off">Closed</span>`);
  const count = (n, what) => (n ? `${n} short${n === 1 ? '' : 's'} ${what}` : 'No short needs it now');
  setHTML(R.selltip, tip(`The pool buys xSOL back for USDC. The bid runs between the collateral-ratio edges CR ${crOf(L.sell)} and ${crOf(L.outer)}, written as leverage (xSOL's leverage is CR / (CR − 1)). It is set by how far a short sits past ${lev(L.sell)}: ${bps(P.sellStart)} there, ${bps(P.sellEnd)} at ${lev(L.outer)}, a straight line between. A short that is closing or wiped pays the last price. A rebalance settles at NAV for the short, and the bid's gap from NAV is the lenders' gain or loss, as Hylo settles its rebalances against its Earn Pool. Closing pays its own spread.`));
  setHTML(R.buytip, tip(`The pool sells lent xSOL for USDC. The ask runs between the collateral-ratio edges CR ${crOf(L.buy)} and ${crOf(L.buyOuter)}, written as leverage. It is set by how far a short sits under ${lev(L.buy)}: ${bps(P.buyStart)} there, ${bps(P.buyEnd)} at ${lev(L.buyOuter)}, a straight line between. A new short has no debt yet, so it opens at the last price and pays that spread itself. After that, a rebalance settles at NAV for the short, and the ask's gap from NAV is the lenders' gain or loss.`));
  setHTML(R.sellpill, pill(sells.length)); setHTML(R.buypill, pill(buys.length));
  setText(R.sellcnt, count(sells.length, 'buying xSOL back'));
  setText(R.buycnt, count(buys.length, 'selling xSOL'));

  // Hylo's swap is one-way. Whichever way is open, it marks one line on each card: on one the
  // price a filler would get from Hylo instead, on the other the price at which the pool goes to Hylo.
  setHTML(R.sellcurve, curve({
    name: 'Sell route', start: P.sellStart, end: P.sellEnd, dots: sells.map(x => x.bps),
    hylo: m.canSell ? m.hyloSellBps : m.canBuy ? m.hyloBuyBps : null, hyloText: m.canSell ? 'Hylo pays' : 'Hylo takes over at',
    left: `at ${lev(L.sell)} · CR ${crOf(L.sell)}`, right: `at ${lev(L.outer)} · CR ${crOf(L.outer)}, or closing`,
  }));
  setHTML(R.buycurve, curve({
    name: 'Buy route', start: P.buyStart, end: P.buyEnd, dots: buys.map(x => x.bps),
    hylo: m.canBuy ? m.hyloBuyBps : m.canSell ? m.hyloSellBps : null, hyloText: m.canBuy ? 'Hylo charges' : 'Hylo takes over at',
    left: `at ${lev(L.buy)} · CR ${crOf(L.buy)}`, right: `at ${lev(L.buyOuter)} · CR ${crOf(L.buyOuter)}, or opening`,
  }));

  const open = s.shorts.filter(x => x.side !== 0);
  setHTML(R.ropen, html`<thead><tr><th>Short</th><th>Route</th><th class="r">Size</th><th class="r">Price vs NAV</th><th class="r">Open for</th><th>Hylo's swap</th></tr></thead>
    <tbody>${open.length ? open.map(x => html`<tr>
      <td data-l="Short"><b class="b">rxSOL</b></td>
      <td data-l="Route">${x.side === 2 ? (x.closing ? 'Sell route, closing' : 'Sell route') : 'Buy route'}<div class="small muted">${x.side === 2 ? 'the pool buys xSOL back' : 'the pool sells lent xSOL'}</div></td>
      <td data-l="Size" class="r">${num(x.fill)} xSOL<div class="small muted">${usd(x.fill * nav)}</div></td>
      <td data-l="Price vs NAV" class="r">${x.fill > 0 ? bps(fillBps(x)) : '–'}</td>
      <td data-l="Open for" class="r">${x.since > 0 ? dur(s.chain.now - x.since) : 'not latched yet'}</td>
      <td data-l="Hylo's swap">${!x.hyloOpen ? 'Closed this way' : x.hyloBetter ? html`<span class="up b">Better price now</span>` : 'Route still better'}</td>
    </tr>`) : emptyRow(6, 'No route is open. Every short is inside its range.')}</tbody>`);

  const names = { buy_route: 'Buy route', sell_route: 'Sell route', net: 'Netted', hylo_sell: "Hylo's swap", hylo_buy: "Hylo's swap", close_fill: 'Close fill' };
  setHTML(R.rfills, html`<thead><tr><th>Time</th><th>Route</th><th class="r">xSOL</th><th class="r">Value</th><th class="r">Price vs NAV</th><th class="r">Filled by</th></tr></thead>
    <tbody>${s.fills.length ? s.fills.map(f => html`<tr>
      <td data-l="Time">${clockS(f.at)}</td><td data-l="Route">${names[f.kind] ?? f.kind}</td>
      <td data-l="xSOL" class="r">${num(f.xsol)}</td><td data-l="Value" class="r">${usd(f.hyusd)}</td>
      <td data-l="Price vs NAV" class="r">${bps(f.bps)}</td><td data-l="Filled by" class="r">${f.who}</td>
    </tr>`) : emptyRow(6, 'Nothing has been filled yet.')}</tbody>`);
}
