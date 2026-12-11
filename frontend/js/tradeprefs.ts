// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Trade settings (research/01 §136): slippage and a priority fee, paid as a Jito tip. One set for
// every ticket, kept in this browser. The panel opens from a button in the ticket's header.
// A swap that costs more than the admin's limit is accepted per trade on the ticket itself (acceptBox).
import { html, raw } from './util.js';

const KEY = 'xs.tradeprefs';
const SLIPS = ['0.1', '0.3', '0.5'];
export const FEES = { low: '0.0005', normal: '0.001', turbo: '0.005' };
const FEE_NAMES = { low: 'Low', normal: 'Normal', turbo: 'Turbo' };
const TIP_MAX_SOL = 0.05, SLIP_MAX = 5;

const st = (() => {
  const d = { slip: '0.3', custom: '1', fee: 'low', feeSol: FEES.low };
  try { return { ...d, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return d; }
})();
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } };
const listeners = new Set();
const changed = () => { save(); listeners.forEach(f => f()); };

const num = s => { const v = parseFloat(String(s ?? '').replace(/,/g, '')); return isFinite(v) ? v : NaN; };
export function slipPct() {
  const v = st.slip === 'custom' ? num(st.custom) : num(st.slip);
  return isFinite(v) && v > 0 ? Math.min(v, SLIP_MAX) : 0.3;
}
export function tipSol() { const v = num(st.feeSol); return isFinite(v) && v > 0 ? Math.min(v, TIP_MAX_SOL) : 0; }

// What a trade sends to the backend as params.prefs; acceptBps when the user ticked the cost box.
export function prefs(acceptBps = 0) {
  return { slippageBps: Math.max(1, Math.round(slipPct() * 100)), tipLamports: Math.round(tipSol() * 1e9), ...(acceptBps > 0 ? { acceptImpactBps: acceptBps } : {}) };
}
// The same slippage for a quote's query string.
export const quoteQuery = () => `&slippageBps=${prefs().slippageBps}`;

const gear = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"></path></svg>';

export class TradeSettings {
  constructor(id, onChange = null) { this.id = id; this.onChange = onChange; this.open = false; this.root = null; }
  button() {
    return html`<button type="button" class="tsbtn num" data-ts="toggle" aria-expanded="false" aria-controls="${this.id}" aria-label="Trade settings"><span data-ts-v="label"></span>${raw(gear)}</button>`;
  }
  panel() {
    return html`<div class="tspanel" id="${this.id}" role="group" aria-label="Trade settings" hidden>
      <div class="tsrow"><span class="tsh">Slippage</span>
        <div class="tsseg four" role="radiogroup" aria-label="Slippage">${SLIPS.map(v => html`<button type="button" role="radio" data-ts="slip" data-v="${v}">${v}%</button>`)}<button type="button" role="radio" data-ts="slip" data-v="custom">Custom</button></div>
        <label class="tsin" data-ts-v="customwrap" hidden><input class="num" type="text" inputmode="decimal" autocomplete="off" aria-label="Slippage in percent" data-ts-in="custom"><span>%, up to ${SLIP_MAX}%</span></label>
      </div>
      <div class="tsrow"><span class="tsh">Priority fee</span>
        <div class="tsbox"><label class="tsin"><input class="num" type="text" inputmode="decimal" autocomplete="off" aria-label="Priority fee in SOL" data-ts-in="feeSol"><span>SOL</span></label>
          <div class="tsseg three" role="radiogroup" aria-label="Priority fee level">${Object.keys(FEES).map(k => html`<button type="button" role="radio" data-ts="fee" data-v="${k}">${FEE_NAMES[k]}</button>`)}</div></div>
      </div>
    </div>`;
  }
  bind(root) {
    this.root = root;
    this.off?.();
    const paint = () => { this.paint(); this.onChange?.(); };
    listeners.add(paint);
    this.off = () => listeners.delete(paint);
    root.addEventListener('click', e => {
      const b = e.target.closest('[data-ts]');
      if (!b || !root.contains(b)) return;
      const k = b.dataset.ts;
      if (k === 'toggle') { this.open = !this.open; return this.paint(); }
      if (k === 'slip') { st.slip = b.dataset.v; changed(); if (st.slip === 'custom') root.querySelector('[data-ts-in=custom]')?.focus(); return; }
      if (k === 'fee') { st.fee = b.dataset.v; st.feeSol = FEES[st.fee]; return changed(); }
    });
    root.addEventListener('input', e => {
      const f = e.target.dataset?.tsIn;
      if (!f) return;
      st[f] = String(e.target.value).replace(/[^\d.]/g, '');
      if (f === 'feeSol') st.fee = Object.keys(FEES).find(k => num(FEES[k]) === num(st.feeSol)) ?? null;
      changed();
    });
    // A value over the most allowed is shown at the most once the field is left.
    root.addEventListener('focusout', e => {
      const f = e.target.dataset?.tsIn;
      if (!f) return;
      if (f === 'custom') st.custom = String(slipPct());
      if (f === 'feeSol') st.feeSol = String(tipSol());
      changed();
    });
    this.paint();
  }
  unbind() { this.off?.(); this.off = null; this.root = null; }
  paint() {
    const r = this.root;
    if (!r) return;
    const q = s => r.querySelector(s);
    const lab = q('[data-ts-v=label]');
    if (lab) lab.textContent = `${trimPct(slipPct())}%`;
    q('[data-ts=toggle]')?.setAttribute('aria-expanded', String(this.open));
    const p = q('.tspanel');
    if (p) p.hidden = !this.open;
    r.querySelectorAll('[data-ts=slip]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === st.slip)));
    r.querySelectorAll('[data-ts=fee]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === st.fee)));
    const cw = q('[data-ts-v=customwrap]');
    if (cw) cw.hidden = st.slip !== 'custom';
    for (const f of ['custom', 'feeSol']) { const i = q(`[data-ts-in=${f}]`); if (i && document.activeElement !== i) i.value = st[f]; }
  }
}
const trimPct = v => String(Number(v.toFixed(2)));

// The cost box of a swap over the limit: shown when the swap is over the admin's limit and within
// the ceiling. The user accepts this cost plus a small margin for the price to move before the
// transaction is built; a new amount or token asks again. The cost comes from the ticket's quote, or
// from the backend's refusal when the swap it built costs more than the quote said (on the fork,
// where routes it cannot run are left out, that is most of them; or when the USDC door shut between
// the quote and the transaction). A refusal's cost holds for a minute, then the trade may be tried again.
export class AcceptBox {
  constructor(onChange) { this.onChange = onChange; this.key = ''; this.ok = false; this.forced = null; }
  // qd: the quoter's data; key: what the quote is for (token and amount).
  state(qd, key) {
    if (key !== this.key || (this.forced && Date.now() - this.forced.at > 60_000)) { if (key !== this.key) this.ok = false; this.key = key; this.forced = null; }
    let d = qd;
    if (this.forced && !(qd?.tooCostly && qd.impactBps >= this.forced.impactBps)) d = { ...(qd ?? {}), impactBps: this.forced.impactBps, maxCostBps: qd?.maxCostBps ?? 200, ceilingBps: qd?.ceilingBps ?? this.forced.ceilingBps ?? 2000, tooCostly: true };
    if (!d?.tooCostly) return { show: false, costly: false, bps: 0, d };
    const ceil = d.ceilingBps ?? 2000;
    if (d.impactBps > ceil) return { show: false, costly: true, over: true, bps: 0, d };
    return { show: true, costly: true, bps: Math.min(ceil, Math.ceil(d.impactBps) + 25), accepted: this.ok, d };
  }
  // A trade refused for its swap cost: show the box for that cost. Returns true when it was one.
  refused(message) {
    const m = /This swap costs ([\d.,]+)% against the market/.exec(String(message ?? ''));
    if (!m) return false;
    const impactBps = Math.round(parseFloat(m[1].replace(/,/g, '')) * 100);
    const c = /over the ([\d.,]+)% most a trade may accept/.exec(String(message));
    if (this.forced?.impactBps !== impactBps) this.ok = false;
    this.forced = { impactBps, ceilingBps: c ? Math.round(parseFloat(c[1]) * 100) : null, at: Date.now() };
    this.onChange();
    return true;
  }
  markup(s) {
    return s.show ? html`<label class="tsaccept"><input type="checkbox" data-accept${s.accepted ? raw(' checked') : ''}><span>I accept a swap cost of up to ${trimPct(s.bps / 100)}%</span></label>` : '';
  }
  bind(root) {
    root.addEventListener('change', e => { if (e.target.matches?.('[data-accept]')) { this.ok = e.target.checked; this.onChange(); } });
  }
}
