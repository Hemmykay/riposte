// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// The amount box of a trade panel (label, balance and Max / amount and token / value line),
// its list of tokens, and the Jupiter quote for a deposit in another token.
import { $, html, setHTML, setText, chevron, commaInput, parseAmount, cleanAmount, amountText, trim } from './util.js';
import { get } from './core.js';
import { iconOf } from './tokens.js';
import { quoteQuery } from './tradeprefs.js';

export class AmountBox {
  // tokens: [{ symbol, mint, decimals, direct }]; `direct` marks the token the pool takes as it is.
  // readOnly: a box that shows an amount (what a sale pays) instead of taking one. via: the line
  // under each token in the menu.
  constructor({ id, label, pick = true, readOnly = false, via = null, onChange }) {
    this.id = id; this.label = label; this.pick = pick; this.readOnly = readOnly; this.via = via; this.onChange = onChange;
    this.tokens = []; this.mint = null; this.balances = {}; this.open = false; this.reserve = {}; this.balLabel = "Balance";
  }
  markup() {
    return html`<div data-box="${this.id}">
      <div class="amount">
        <div class="amount-top num"><label for="${this.id}" data-b="label">${this.label}</label><span class="bal" data-b="bal"></span>${this.readOnly ? '' : html`<button type="button" class="max half" data-b="half">Half</button><button type="button" class="max" data-b="max">Max</button>`}</div>
        <div class="amount-mid"><input id="${this.id}" class="num${this.readOnly ? ' shown' : ''}" type="text" inputmode="decimal" autocomplete="off" placeholder="0" data-b="input"${this.readOnly ? ' readonly tabindex="-1"' : ''}>
          ${this.pick
            ? html`<div class="tokwrap" data-b="wrap"><button type="button" class="tokpill" data-b="tok" aria-haspopup="listbox" aria-expanded="false" aria-controls="${this.id}-menu"><img class="tokic" data-b="ic" alt="" width="22" height="22" hidden><span data-b="sym"></span>${chevron}</button>
              <div class="tokmenu" id="${this.id}-menu" role="listbox" aria-label="Token" data-b="menu" hidden></div></div>`
            : html`<span class="tokpill"><img class="tokic" data-b="ic" alt="" width="22" height="22" hidden><span data-b="sym"></span></span>`}</div>
        <div class="amount-sub num"><span data-b="sub"></span></div>
      </div>
    </div>`;
  }
  bind(root) {
    const box = $(`[data-box="${this.id}"]`, root);
    this.el = Object.fromEntries([...box.querySelectorAll('[data-b]')].map(e => [e.dataset.b, e]));
    this.el.input.addEventListener('input', () => { commaInput(this.el.input, this.token()?.decimals ?? 6); this.size(); this.onChange?.(); });
    this.el.max?.addEventListener('click', () => { this.set(this.maxAmount()); });
    this.el.half?.addEventListener('click', () => { this.set(this.maxAmount() / 2); });
    if (this.pick) {
      this.el.tok.addEventListener('click', () => this.toggle(!this.open));
      this.el.menu.addEventListener('click', e => {
        const b = e.target.closest('button[data-mint]');
        if (!b) return;
        this.mint = b.dataset.mint; this.toggle(false); this.el.tok.focus(); this.paint(); this.onChange?.();
      });
      // Closes on a click anywhere else, or Escape.
      document.addEventListener('pointerdown', e => { if (this.open && !this.el.wrap.contains(e.target)) this.toggle(false); });
      this.el.wrap.addEventListener('keydown', e => { if (e.key === 'Escape' && this.open) { e.stopPropagation(); this.toggle(false); this.el.tok.focus(); } });
    }
  }
  toggle(on) { this.open = on; this.el.menu.hidden = !on; this.el.tok?.setAttribute('aria-expanded', String(on)); if (on) this.paintMenu(); }
  size() { this.el.input.classList.toggle('long', this.el.input.value.length > 9); }
  token() { return this.tokens.find(t => t.mint === this.mint) ?? this.tokens[0] ?? null; }
  balance() { const t = this.token(); return t ? this.balances[t.mint] ?? 0 : 0; }
  // SOL pays the fees, so Max leaves a little of it behind.
  maxAmount() { const t = this.token(); return Math.max(0, this.balance() - (t && this.reserve[t.mint] ? this.reserve[t.mint] : 0)); }
  value() { return parseAmount(this.el.input.value); }
  text() { return cleanAmount(this.el.input.value); }
  set(v) { const t = this.token(); this.el.input.value = v > 0 ? amountText(v, t?.decimals ?? 6) : ''; this.size(); this.onChange?.(); }
  // A read-only box's amount: two decimals, four for a token with more than six (SOL), or empty.
  show(v) { const t = this.token(); const text = v > 0 ? trim(v, (t?.decimals ?? 6) > 6 ? 4 : 2) : ''; if (this.el.input.value !== text) { this.el.input.value = text; this.size(); } }
  clear() { this.el.input.value = ''; this.size(); this.onChange?.(); }
  setLabel(text) { setText(this.el.label, text); }
  setSub(text) { setText(this.el.sub, text); this.el.sub.parentElement.hidden = !text; }
  // Called on every refresh: the tokens on offer and what the wallet holds of each.
  update(tokens, balances, reserve = {}) {
    this.tokens = tokens; this.balances = balances || {}; this.reserve = reserve;
    if (!this.tokens.some(t => t.mint === this.mint)) this.mint = this.tokens[0]?.mint ?? null;
    this.paint();
  }
  paint() {
    const t = this.token();
    setText(this.el.sym, t?.symbol ?? '');
    const ic = iconOf(t?.symbol); if (this.el.ic.getAttribute('src') !== ic) { if (ic) this.el.ic.setAttribute('src', ic); this.el.ic.hidden = !ic; this.el.ic.parentElement.classList.toggle('hasic', !!ic); }
    setText(this.el.bal, t ? this.balLabel + ' ' + trim(this.balance(), t.decimals > 6 ? 4 : 2) : '');
    if (this.pick) { this.el.tok.disabled = this.tokens.length < 2; this.el.tok.lastElementChild.style.display = this.tokens.length < 2 ? 'none' : ''; }
    if (this.open) this.paintMenu();
  }
  paintMenu() {
    const check = html`<svg class="tick" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>`;
    setHTML(this.el.menu, html`${this.tokens.map(t => {
      const ic = iconOf(t.symbol), on = t.mint === this.mint;
      return html`<button type="button" role="option" class="num" data-mint="${t.mint}" aria-selected="${on}">
        ${ic ? html`<img class="tokic" src="${ic}" alt="" width="28" height="28">` : html`<span class="tokic none" aria-hidden="true">${t.symbol.slice(0, 2)}</span>`}
        <span class="nm"><b>${t.symbol}</b><span class="via">${this.via ? this.via(t) : t.direct ? 'No swap' : 'Swapped on Jupiter first'}</span></span>
        <span class="bal">${trim(this.balances[t.mint] ?? 0, t.decimals > 6 ? 4 : 2)}</span>${on ? check : html`<span class="tick"></span>`}</button>`;
    })}`);
  }

}

// A quote for the swap in front of a deposit. It is only what the panel shows: the backend
// asks Jupiter again when it prepares the transaction.
export function quoter(purpose, onChange, dir = 'in') {
  let key = '', timer = null, seq = 0, at = 0;
  const q = { loading: false, data: null, error: null };
  async function ask(mine, mint, amount) {
    const r = await get(`/api/swap/quote?purpose=${purpose}${dir === 'out' ? '&dir=out' : ''}&token=${encodeURIComponent(mint)}&amount=${encodeURIComponent(amount)}${quoteQuery()}`);
    if (mine !== seq) return;
    q.loading = false; at = Date.now();
    if (r.ok) { q.data = r; q.error = null; } else { q.data = null; q.error = r.message; }
    onChange();
  }
  return {
    q,
    // Call on every change and every refresh. Nothing is fetched while the request is the same
    // and under 30 seconds old.
    want(mint, amount) {
      const k = mint && amount && parseAmount(amount) > 0 ? mint + '|' + amount + quoteQuery() : '';
      if (k === key) {
        if (k && !q.loading && Date.now() - at > 30_000) { q.loading = true; const mine = ++seq; ask(mine, mint, amount); }
        return;
      }
      key = k; clearTimeout(timer); seq++;
      q.data = null; q.error = null; q.loading = !!k;
      if (!k) return;
      const mine = seq;
      timer = setTimeout(() => ask(mine, mint, amount), 450);
    },
  };
}
