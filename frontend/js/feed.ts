// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Money events as a table: what happened, to which rxSOL, and the dollar figure. Portfolio shows
// one wallet's, Analytics everyone's. Chips filter by kind; a pager shows 10, 25 or 50 rows.
import { html, raw, setHTML, usd, signedUsd, num, bps, dayTime, emptyRow } from './util.js';
import { get } from './core.js';

const FILL = { buy_route: 'Buy route fill', sell_route: 'Sell route fill', hylo_buy: "xSOL swap, pool bought", hylo_sell: "xSOL swap, pool sold", close_fill: 'Close fill' };
export function what(r, pool = false) {
  const n = '';  // one pooled rxSOL (research/01 §45): its book number means nothing to holders
  switch (r.cat) {
    case 'open': return `Opened rxSOL${n}`;
    case 'close': return `Closed rxSOL${n}`;
    case 'fill': return `${FILL[r.kind] ?? 'Fill'}${n ? ',' + n : ''}`;
    case 'net': return `Netted${n ? ',' + n : ''}`;
    case 'lend': return 'Lent';
    case 'withdraw': return 'Withdrew';
    case 'earn': return 'Into the Earn Pool';
    case 'harvest': return 'Yield harvested';
    case 'yield': return pool ? `Yield to lenders${n ? ', via' + n : ''}` : `Buy route fill for lenders' yield${n ? ',' + n : ''}`;
    case 'writeoff': return `Written off${n ? ',' + n : ''}`;
    case 'add': return `Added to rxSOL${n}`;
    case 'takeout': return `Took part out of rxSOL${n}`;
    case 'list': return `Listed shares of rxSOL${n}`;
    case 'trade': return `Shares traded, rxSOL${n}`;
    default: return r.cat;
  }
}
// The second line: amounts in xSOL and the price against NAV, when the event has them.
function detail(r) {
  const bits = [];
  if (r.xsol) bits.push(`${num(r.xsol)} xSOL`);
  if ((r.cat === 'fill' || r.cat === 'net') && r.bps !== null) bits.push(`${bps(r.bps)} against NAV`);
  if (r.cat === 'harvest' && r.fee) bits.push(`${usd(r.fee)} protocol fee`);
  return bits.join(' · ');
}
// The dollar figure, signed and coloured only where it is a gain or a loss.
export function figure(r, pool = false) {
  if (r.cat === 'close' && r.pnl !== null) return html`${usd(r.usd)}<div class="small ${r.pnl < 0 ? 'down' : 'up'}">${signedUsd(r.pnl)}</div>`;
  if (r.cat === 'writeoff') return html`<span class="down">${usd(-Math.abs(r.usd))}</span>`;
  if (r.cat === 'takeout' && r.pnl !== null && r.pnl !== undefined) return html`${usd(r.usd)}<div class="small ${r.pnl < 0 ? 'down' : 'up'}">${signedUsd(r.pnl)}</div>`;
  if (r.cat === 'harvest' || (pool && r.cat === 'yield')) return html`<span class="up">${signedUsd(r.usd)}</span>`;
  return usd(r.usd);
}
export const eventRow = (r, who = false) => html`<tr>
  <td data-l="When" class="muted" style="width:120px">${r.at ? dayTime(r.at) : ''}</td>
  <td data-l="What"><span class="b">${what(r, who)}</span>${detail(r) ? html`<div class="small muted">${detail(r)}</div>` : ''}</td>
  ${who ? html`<td data-l="Who">${r.who ?? '–'}</td>` : ''}
  <td data-l="Amount" class="r">${figure(r, who)}</td></tr>`;

export class Feed {
  // chips: [{ key, label, cats: [...] }]
  constructor({ chips, who = false, empty }) { this.chips = chips; this.who = who; this.empty = empty; this.on = new Set(); this.page = 0; this.size = 10; this.data = null; this.key = ''; this.at = 0; this.el = null; }
  markup() {
    return html`<div class="chiprow" role="group" aria-label="Show" data-feed="chips"></div>
      <div class="scrollx"><table class="num tbl stk" data-feed="table"></table></div>
      <div class="pager num" data-feed="pager"></div>`;
  }
  bind(root) {
    this.el = { chips: root.querySelector('[data-feed=chips]'), table: root.querySelector('[data-feed=table]'), pager: root.querySelector('[data-feed=pager]') };
    root.addEventListener('click', e => {
      const c = e.target.closest('[data-chip]');
      if (c) { const k = c.dataset.chip; if (this.on.has(k)) this.on.delete(k); else this.on.add(k); this.page = 0; this.load(this.wallet, true); return; }
      const p = e.target.closest('[data-page]');
      if (p && !p.disabled) { this.page = Number(p.dataset.page); this.load(this.wallet, true); return; }
      const z = e.target.closest('[data-size]');
      if (z) { this.size = Number(z.dataset.size); this.page = 0; this.load(this.wallet, true); }
    });
    this.paint();
  }
  // Called on every refresh. Fetches again when the filter changed, or every 5 seconds.
  async load(wallet, force = false) {
    this.wallet = wallet;
    if (!this.el) return;
    const cats = this.chips.filter(c => this.on.has(c.key)).flatMap(c => c.cats);
    const all = this.chips.flatMap(c => c.cats);
    const q = new URLSearchParams({ cats: (cats.length ? cats : all).join(','), page: this.page, size: this.size });
    if (wallet) q.set('wallet', wallet);
    const key = q.toString();
    if (!force && key === this.key && Date.now() - this.at < 5000) return;
    this.key = key; this.at = Date.now();
    const r = await get('/api/activity?' + key);
    if (key !== this.key || !this.el) return;
    this.data = r.ok ? r : { rows: [], total: 0, page: 0, size: this.size };
    this.paint();
  }
  // No wallet: nothing to fetch, just say so.
  clear(text) { this.wallet = null; this.key = ''; this.data = { rows: [], total: 0, page: 0, size: this.size, note: text }; this.paint(); }
  paint() {
    if (!this.el) return;
    setHTML(this.el.chips, html`${this.chips.map(c => html`<button type="button" data-chip="${c.key}" aria-pressed="${this.on.has(c.key)}">${c.label}</button>`)}`);
    const d = this.data;
    const cols = this.who ? 4 : 3;
    setHTML(this.el.table, html`<thead><tr><th>When</th><th>What</th>${this.who ? html`<th>Who</th>` : ''}<th class="r">Amount</th></tr></thead>
      <tbody>${!d ? emptyRow(cols, 'Loading…') : d.rows.length ? d.rows.map(r => eventRow(r, this.who)) : emptyRow(cols, d.note ?? this.empty)}</tbody>`);
    const pages = d ? Math.max(1, Math.ceil(d.total / d.size)) : 1, at = d?.page ?? 0;
    setHTML(this.el.pager, d && d.total > 10 ? html`<span class="muted">${at * d.size + 1}–${Math.min(d.total, (at + 1) * d.size)} of ${d.total}</span>
      <span class="sizes">${[10, 25, 50].map(n => html`<button type="button" data-size="${n}" aria-pressed="${this.size === n}">${n}</button>`)}</span>
      <button type="button" class="btn quiet" data-page="${at - 1}" ${at <= 0 ? raw('disabled') : ''}>Newer</button>
      <button type="button" class="btn quiet" data-page="${at + 1}" ${at + 1 >= pages ? raw('disabled') : ''}>Older</button>` : '');
  }
}
