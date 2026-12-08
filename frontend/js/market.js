// Marketplace: every open rxSOL, open to anyone (owner, 8 Dec, research/01 §36).
// Buy in at value (new shares, levered up to 3x by the rxSOL's buy route) or buy shares a holder
// listed. Every rxSOL is held near 3x on SOL, so what sets them apart is where each sits in its band,
// what a share has made since it opened ($1.00 a share on day one), and the listings' price.
import { html, raw, refs, setHTML, usd, usdK, signedPct, pct, num, lev, dayTime, tip, ladder, paramsOf } from './util.js';
import { app } from './core.js';
import { stageOf, bar } from './short.js';
import { openPosition, refreshPosition } from './position.js';

export const accent = 'var(--claret)';
let R = null, sort = 'value', only = 'all';

const view = () => html`
<div class="titlebar"><h1>Marketplace</h1><span class="sub">Buy into any rxSOL</span></div>
<p class="lede">Every rxSOL is split into shares. Buy new shares at its value, or buy shares a holder has listed. ${tip('New shares: your hyUSD joins the rxSOL at its value, and its buy route levers that money up to 3x on SOL at the route’s last price. The entry fee is that spread, kept in the rxSOL. Listed shares: you pay the seller directly; nothing in the pool trades. Every rxSOL is held near 3x on SOL, so a share earns what a new short would from here on.')}</p>
<div class="num strip" data-ref="strip"></div>
<div>
  <div class="tabsbar" role="tablist" data-ref="tabs"></div>
  <div class="scrollx"><table class="num tbl stk" style="min-width:900px" data-ref="table"></table></div>
</div>`;

export function mount(root) {
  root.className = 'main stack';
  root.innerHTML = String(view());
  R = refs(root);
  root.addEventListener('click', onClick);
}
export function unmount() { R = null; }

function onClick(e) {
  const t = e.target;
  const b = t.closest('[data-only]');
  if (b) { only = b.dataset.only; return update(app.s); }
  const s = t.closest('[data-sort]');
  if (s) { sort = s.dataset.sort; return update(app.s); }
  const a = t.closest('[data-pos-act]');
  if (a) return openPosition(a.dataset.posAct, a.dataset.short);
}

export function update(s) {
  if (!R) return;
  refreshPosition();
  const L = ladder(paramsOf(s));
  const live = s.shorts.filter(x => !x.wiped);
  const listed = live.flatMap(x => x.listings.map(l => ({ ...l, x })));
  const deals = listed.filter(l => !l.mine).sort((a, b) => a.vsValue - b.vsValue);
  const total = live.reduce((t, x) => t + x.value, 0);
  setHTML(R.strip, html`
    <div><b>${live.length}</b><span>rxSOL open</span></div>
    <div><b>${usdK(total)}</b><span>Their value</span></div>
    <div><b>${listed.length ? usdK(listed.reduce((t, l) => t + l.cost, 0)) : '–'}</b><span>Listed for sale ${listed.length ? `(${listed.length})` : ''}</span></div>
    <div><b class="${deals[0] && deals[0].vsValue < 0 ? 'up' : ''}">${deals[0] ? signedPct(deals[0].vsValue, 1) : '–'}</b><span>Best listing against value ${deals[0] ? `(#${deals[0].x.id})` : ''}</span></div>`);

  const views = { all: live, listed: live.filter(x => x.listings.some(l => !l.mine)), mine: live.filter(x => x.mine) };
  setHTML(R.tabs, html`
    <button type="button" role="tab" data-only="all" aria-selected="${only === 'all'}">All rxSOL <span class="num">${views.all.length}</span></button>
    <button type="button" role="tab" data-only="listed" aria-selected="${only === 'listed'}">For sale <span class="num">${views.listed.length}</span></button>
    <button type="button" role="tab" data-only="mine" aria-selected="${only === 'mine'}">Yours <span class="num">${views.mine.length}</span></button>
    <span class="tot sorts">Sort ${[['value', 'Value'], ['gain', 'Since open'], ['deal', 'Listing']].map(([k, t]) => html`<button type="button" class="link" data-sort="${k}" aria-pressed="${sort === k}">${t}</button>`)}</span>`);

  const gain = x => (x.perShare - 1) * 100;
  const best = x => x.listings.find(l => !l.mine) ?? null;
  const list = [...views[only]].sort((a, b) => sort === 'gain' ? gain(b) - gain(a) : sort === 'deal' ? (best(a)?.vsValue ?? 1e9) - (best(b)?.vsValue ?? 1e9) : b.value - a.value);
  setHTML(R.table, html`<thead><tr><th>rxSOL</th><th class="r">Value</th><th class="r">A share ${tip('Value divided by shares. A share was $1.00 when the rxSOL opened.')}</th><th class="r">Since open</th><th style="width:220px">Leverage on SOL</th><th class="r">Holders</th><th class="r">For sale</th><th></th></tr></thead>
    <tbody>${list.length ? list.map(x => {
      const st = stageOf(x, L), l = best(x), g = gain(x);
      const acts = x.closing ? html`<span class="small muted">Closing</span>` : html`
        ${l ? html`<button type="button" class="btn solid" data-pos-act="buy" data-short="${x.address}">Buy listed</button>` : ''}
        <button type="button" class="btn ${l ? 'quiet' : 'solid'}" data-pos-act="add" data-short="${x.address}">${x.mine ? 'Add' : 'Buy in'}</button>
        ${x.my?.held ? html`<button type="button" class="btn quiet" data-pos-act="sell" data-short="${x.address}">Sell</button>` : ''}`;
      return html`<tr>
        <td data-l="rxSOL"><b class="b">#${x.id}</b> <span class="small muted">by ${x.created ? 'you' : x.ownerLabel}</span><div class="small muted">${x.openedAt ? dayTime(x.openedAt) : 'open'}${x.my ? html` · you hold ${pct(x.my.pct, x.my.pct < 10 ? 1 : 0)}` : ''}</div></td>
        <td data-l="Value" class="r b">${usd(x.value)}</td>
        <td data-l="A share" class="r">${usd(x.perShare, 4)}</td>
        <td data-l="Since open" class="r ${g < 0 ? 'down' : 'up'}">${signedPct(g, 1)}</td>
        <td data-l="Leverage on SOL"><div class="levcell"><b>${lev(x.lev)}</b>${bar(x, L, st.dot)}</div></td>
        <td data-l="Holders" class="r" title="${x.holders.map(h => `${h.me ? 'You' : h.label}: ${num(h.pct, 1)}%`).join('\n')}">${x.holders.length}</td>
        <td data-l="For sale" class="r">${l ? html`<b>${usd(l.price, 4)}</b><div class="small ${l.vsValue > 0 ? 'down' : 'up'}">${signedPct(l.vsValue, 1)} · ${num(x.listings.filter(o => !o.mine).reduce((t, o) => t + o.shares, 0), 0)} shares</div>` : x.my?.listing ? html`<span class="small muted">Yours, ${usd(x.my.listing.price, 4)}</span>` : html`<span class="muted">–</span>`}</td>
        <td data-l="" class="act"><div class="btnrow">${acts}</div></td>
      </tr>`;
    }) : html`<tr class="empty"><td colspan="8">${only === 'listed' ? 'No shares are for sale right now.' : only === 'mine' ? html`You hold no rxSOL. <a class="link" href="/short">Open one</a> or buy in above.` : html`No rxSOL is open. <a class="link" href="/short">Open the first</a>.`}</td></tr>`}</tbody>`);
}
