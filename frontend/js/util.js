// Small helpers shared by every page. No packages.
import { iconOf } from './tokens.js';
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------- safe markup ----------
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ESC[c]);
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = s => new Raw(String(s ?? ''));
const part = v => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join('') : v === null || v === undefined || v === false ? '' : esc(v));
// html`…` escapes every value put into it, unless the value is itself html`…` or raw(…).
export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += part(vals[i]) + strings[i + 1];
  return new Raw(out);
}
// Writes a block only when it changed, so hover, focus and scroll survive the 2-second refresh.
export function setHTML(el, h) { const s = String(h ?? ''); if (el && el.__h !== s) { el.innerHTML = s; el.__h = s; } }
export function setText(el, t) { const s = String(t ?? ''); if (el && el.textContent !== s) el.textContent = s; }
export const refs = root => Object.fromEntries($$('[data-ref]', root).map(el => [el.dataset.ref, el]));

// ---------- numbers ----------
const MINUS = '−';
const abs = (v, d) => Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const neg = (v, d) => v < 0 && Math.abs(v) >= 0.5 / 10 ** d;
export const num = (v, d = 0) => (neg(v, d) ? MINUS : '') + abs(v, d);
export const usd = (v, d = 2) => (neg(v, d) ? MINUS : '') + '$' + abs(v, d);
export const signedUsd = (v, d = 2) => (neg(v, d) ? MINUS : '+') + '$' + abs(v, d);
export const signedPct = (v, d = 1) => (neg(v, d) ? MINUS : '+') + abs(v, d) + '%';
export const signedNum = (v, d = 0) => (neg(v, d) ? MINUS : '+') + abs(v, d);
export const pct = (v, d = 0) => num(v, d) + '%';
export function compact(v) {
  const a = Math.abs(v), s = v < 0 ? MINUS : '';
  if (a >= 1e9) return s + abs(a / 1e9, 2) + 'B';
  if (a >= 1e6) return s + abs(a / 1e6, a >= 1e8 ? 0 : a >= 1e7 ? 1 : 2) + 'M';
  if (a >= 1e4) return s + abs(a / 1e3, a >= 1e5 ? 0 : 1) + 'K';
  return s + abs(a, 0);
}
export const usdK = v => (Math.abs(v) >= 1e4 ? (v < 0 ? MINUS : '') + '$' + compact(Math.abs(v)) : usd(v, Math.abs(v) >= 1000 ? 0 : 2));
export const lev = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : abs(v, d) + 'x');
export const bps = v => { const r = Math.round(v); return (r < 0 ? MINUS : r > 0 ? '+' : '') + Math.abs(r) + ' bps'; };
export const bpsNum = v => { const r = Math.round(v); return (r < 0 ? MINUS : r > 0 ? '+' : '') + Math.abs(r); };
export const xprice = v => '$' + Number(v).toFixed(5);
export const trim = (v, max = 6) => Number(v).toLocaleString('en-US', { maximumFractionDigits: max });
export const shortAddr = a => (a && a.length > 10 ? a.slice(0, 4) + '…' + a.slice(-4) : a || '');

// ---------- time ----------
const two = n => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const clock = unix => { const d = new Date(unix * 1000); return two(d.getHours()) + ':' + two(d.getMinutes()); };
export const clockS = unix => { const d = new Date(unix * 1000); return clock(unix) + ':' + two(d.getSeconds()); };
export const day = unix => { const d = new Date(unix * 1000); return d.getDate() + ' ' + MONTHS[d.getMonth()]; };
export const dayTime = unix => day(unix) + ', ' + clock(unix);
export function dur(secs) {
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  if (m) return r ? `${m} min ${r} s` : `${m} min`;
  return `${s} s`;
}

// ---------- amounts typed by a person ----------
export const parseAmount = str => { const v = parseFloat(String(str ?? '').replace(/,/g, '')); return Number.isFinite(v) && v > 0 ? v : 0; };
export const cleanAmount = str => String(str ?? '').replace(/,/g, '').trim();
export function groupDigits(str) {
  const [int, frac] = String(str).split('.');
  const g = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac !== undefined ? g + '.' + frac : g;
}
// A number as text for an amount box: no rounding up past what the wallet holds.
export function amountText(v, decimals = 6) {
  const f = 10 ** Math.min(decimals, 6);
  const floored = Math.floor(v * f + 1e-7) / f;
  return groupDigits(floored.toFixed(Math.min(decimals, 6)).replace(/\.?0+$/, ''));
}
// Commas while typing, keeping the caret where it was.
export function commaInput(input, decimals = 6) {
  const before = input.value;
  const caret = input.selectionStart ?? before.length;
  const kept = before.slice(0, caret).replace(/[^0-9.]/g, '').length;
  let v = before.replace(/[^0-9.]/g, '');
  const dot = v.indexOf('.');
  if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, '').slice(0, decimals);
  if (/^0\d/.test(v)) v = v.replace(/^0+(?=\d)/, '');
  const next = groupDigits(v);
  if (next === before) return;
  input.value = next;
  let pos = 0, seen = 0;
  while (pos < next.length && seen < kept) { if (/[0-9.]/.test(next[pos])) seen++; pos++; }
  try { input.setSelectionRange(pos, pos); } catch { /* not focused */ }
}

// ---------- shared pieces of markup ----------
export const tip = (text, label = 'About this', side = '') => html`<span class="i ${side}"><button type="button" aria-label="${label}">i</button><span class="tb" role="tooltip">${text}</span></span>`;
export const notBuilt = (text = 'Not built yet') => html`<span class="tag">${text}</span>`;
export const emptyRow = (cols, text) => html`<tr class="empty"><td colspan="${cols}">${text}</td></tr>`;
export const chevron = raw('<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg>');
export const foldIcon = raw('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#5e5552" stroke-width="2.2" aria-hidden="true"><path d="M6 15l6-6 6 6"></path></svg>');
export const sheetTop = raw('<div class="sheetx"><span aria-hidden="true"></span><button type="button" aria-label="Close" data-act="closesheet"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1a1817" stroke-width="2.2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg></button></div>');

// The leverage ladder, as numbers the pages draw: the pool stores them times 10,000.
export function ladder(p) {
  const buyOuter = (p.buyOuter ?? 23_333) / 1e4;
  const buy = p.buyTrigger / 1e4, target = p.target / 1e4, sell = p.sellTrigger / 1e4, outer = p.sellOuter / 1e4;
  const lo = buyOuter - (outer - buyOuter) * 0.06, hi = outer + (outer - buyOuter) * 0.06;
  const at = v => Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  return { buy, target, sell, outer, buyOuter, at };
}

// yxSOL's xSOL doors take Hylo's buffer fees (research/01 §92): lending xSOL is free, as minting hyUSD
// with USDC is; withdrawing xSOL pays 0.3%, the Earn Pool's 0.1% plus the USDC redeem fee's 0.2%.
export function xsolFees(pool) {
  const lent = Number(pool?.lent ?? 0), idle = Number(pool?.idle ?? 0);
  const scarce = lent > 0 && idle * 10 < lent, r = pool?.fees?.rates ?? {};
  return { scarce, depositBps: r.deposit ?? 0, withdrawBps: r.withdraw ?? 30 };
}

// ---------- shared by several pages ----------
export const WSOL = 'So11111111111111111111111111111111111111112';
export const DEFAULT_PARAMS = { target: 30_000, sellTrigger: 38_571, buyTrigger: 25_385, sellOuter: 60_000, buyOuter: 23_333, sellStart: -100, sellEnd: 150, buyStart: 95, buyEnd: -130, rampSecs: 600 };
export const paramsOf = s => s?.pool?.params ?? DEFAULT_PARAMS;
// Only xSOL is built. The other xAssets are shown as planned, switched off.
const tabIcon = a => html`<img class="tabic" src="${iconOf(a)}" alt="" width="18" height="18">`;
export const assetTabs = (pre = '') => html`<div class="assets" role="tablist" aria-label="xAsset"><button type="button" role="tab" aria-selected="true" class="on">${tabIcon(pre + 'xSOL')}${pre}xSOL</button>${['xBTC', 'xHYPE', 'xZEC'].map(a => html`<button type="button" role="tab" aria-selected="false" disabled title="Not built yet">${tabIcon(pre + a)}${pre}${a}</button>`)}</div>`;
// The price a filler gets on a short's open route, against NAV. The program quotes the route's
// own price; when Hylo's swap is open the same way, the filler's price stops at Hylo's.
export const fillBps = x => (x.own > 0 && x.price > 0 && x.price !== x.own ? ((1 + x.bps / 1e4) * (x.price / x.own) - 1) * 1e4 : x.bps);
// Round steps for an axis.
export function niceTicks(lo, hi, n = 4) {
  if (!(hi > lo)) { const mid = lo || 1; lo = mid * 0.97; hi = mid * 1.03; }
  const rough = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(rough)), f = rough / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const min = Math.floor(lo / step + 1e-9) * step, max = Math.ceil(hi / step - 1e-9) * step;
  const list = [];
  for (let v = min; v <= max + step / 2; v += step) list.push(v);
  let d = 2;
  while (d < 7 && Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) > 1e-6) d++;
  return { min, max, list, step, decimals: d };
}

// The protocol's fees (programs/xasset-shorts/src/fees.rs, research/01 §38), from /api/state's pool.fees.
// open: [to the protocol, to lenders] on hyUSD put into an rxSOL; close: on hyUSD paid out; trade: on a listed-share price.
const FEE0 = { rates: { open: 30, openScarceLenders: 50, close: 30, closeScarce: 10, trade: 10 }, scarce: false };
export const feeInfo = s => s?.pool?.fees ?? FEE0;
export const openFeeOf = (s, amount) => { const f = feeInfo(s); return [amount * f.rates.open / 1e4, f.scarce ? amount * f.rates.openScarceLenders / 1e4 : 0]; };
export const closeBps = s => { const f = feeInfo(s); return f.scarce ? f.rates.closeScarce : f.rates.close; };
export const closeFeeOf = (s, payout) => payout * closeBps(s) / 1e4;
export const tradeFeeOf = (s, cost) => cost * feeInfo(s).rates.trade / 1e4;
export const feeTip = s => { const f = feeInfo(s), r = f.rates; return `Riposte charges ${pct(r.open / 100, 2)} to open or add and ${pct(r.close / 100, 2)} to close or take out, as Hylo charges to mint and redeem xSOL. While idle xSOL is scarce, opening costs ${pct(r.openScarceLenders / 100, 2)} more, paid to lenders, and closing costs only ${pct(r.closeScarce / 100, 2)}.`; };

// A small line for a tile or a table row: the values left to right, no axes.
export function sparkline(vals, color = '#1a1817', W = 64, H = 22) {
  const v = (vals ?? []).filter(Number.isFinite);
  if (v.length < 2) return '';
  const lo = Math.min(...v), hi = Math.max(...v), X = i => (i / (v.length - 1)) * W, Y = x => H - 1.5 - ((x - lo) / (hi - lo || 1)) * (H - 3);
  const d = v.map((x, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(x).toFixed(1)}`).join('');
  return html`<svg class="sp" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"></path></svg>`;
}
// The strip under the tiles: a figure with its label, and a track with a band or a fill and a dot.
// band: [from, to] as shares of the track (0 to 1); fill: a share filled from the left; dot: where the figure sits.
export function mechStrip({ label, value, band = null, fill = null, dot = null, left = '', right = '', cls = '' }) {
  const p = x => (Math.max(0, Math.min(1, x)) * 100).toFixed(1) + '%';
  return html`<div class="mk"><span>${label}</span><b>${value}</b></div>
    <div class="gauge ${cls}"><div class="trk">${band ? html`<i class="band" style="left:${p(band[0])};width:${p(band[1] - band[0])}"></i>` : ''}${fill !== null ? html`<i class="fill" style="width:${p(fill)}"></i>` : ''}${dot !== null ? html`<i class="dot" style="left:${p(dot)}"></i>` : ''}</div>
      <div class="labs">${left}${right}</div></div>`;
}
