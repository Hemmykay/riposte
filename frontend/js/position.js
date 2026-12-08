// One rxSOL, one action: add hyUSD, take part out, list shares for sale, or buy shares.
// Shared by the Short page, Portfolio and the Marketplace (research/01 §36).
//
// The fees shown are the program's own (instructions/shares.rs):
//   add       the new money is levered up on the buy route at its last price. The entry fee is that
//             spread on the debt it adds, kept in the rxSOL so the other holders don't pay for it.
//   take out  the debt stays, so the sell route buys back what the part carried at its last price.
//             The exit fee is that spread, kept in the rxSOL.
import { html, raw, setHTML, usd, num, pct, signedPct, lev, parseAmount, commaInput, tip, openFeeOf, closeFeeOf, closeBps, tradeFeeOf, feeInfo, feeTip } from './util.js';
import { app, runTx } from './core.js';

let dlg = null, st = null;
const E4 = 1e4;

function ensure() {
  if (dlg) return dlg;
  dlg = document.createElement('dialog');
  dlg.className = 'posdlg';
  dlg.setAttribute('aria-label', 'rxSOL position');
  document.body.appendChild(dlg);
  dlg.addEventListener('click', onClick);
  dlg.addEventListener('input', () => paint());
  dlg.addEventListener('close', () => { st = null; });
  // A click on the backdrop closes it.
  dlg.addEventListener('mousedown', e => { if (e.target === dlg) dlg.close(); });
  return dlg;
}

// mode: add | out | sell | buy. `short` is an entry of app.s.shorts (its address is what counts).
export function openPosition(mode, address) {
  ensure();
  st = { mode, address, pct: mode === 'out' ? 25 : mode === 'sell' ? 100 : null, seller: null };
  dlg.innerHTML = '';
  paint();
  if (!dlg.open) dlg.showModal();
  dlg.querySelector('input')?.focus();
}
export const refreshPosition = () => { if (dlg?.open && st) paint(); };

const shortOf = () => app.s?.shorts?.find(x => x.address === st.address) ?? null;
const P = () => app.s?.pool?.params ?? { target: 30_000, buyTrigger: 25_385, sellTrigger: 38_571, sellOuter: 60_000, buyEnd: -130, sellEnd: 150 };
// Debt value at leverage `l` (×1e4) on SOL for a given equity: equity × l / L, L being xSOL's leverage.
const debtAt = (equity, l) => (equity * l) / E4 / Math.max(app.s.market.lev, 1e-9);

// The book's value per rxSOL with its debt priced at `nav`: one edge of the oracle's confidence band.
export const perAt = (x, nav) => x.shares > 0 ? Math.max(0, x.reserve - x.debt * nav) / x.shares : 0;
export function addQuote(x, amount) {
  const [feeP, feeL] = openFeeOf(app.s, amount), net = amount - feeP - feeL;   // the opening fee comes off first
  // Hylo-style (shares.rs, research/01 §46): rxSOL at the book's value. Only debt this money leaves
  // the book short of past the buy trigger, beyond what it already lacked, pays the route's last price.
  const debtValue = x.debt * app.s.market.nav, edge = P().buyTrigger;
  const before = Math.max(0, debtAt(x.value, edge) - debtValue), after = Math.max(0, debtAt(x.value + net, edge) - debtValue);
  const fee = Math.min(Math.max(0, after - before) * Math.abs(P().buyEnd) / E4, net / 2);
  // Minted at the book's value with its debt at the lower NAV bound, as the program does (research/01 §49).
  const per = perAt(x, app.s.market.navLo ?? app.s.market.nav), shares = per > 0 ? (net - fee) / per : 0;
  return { fee, feeP, feeL, shares, pct: x.shares + shares > 0 ? (shares / (x.shares + shares)) * 100 : 0 };
}
export function outQuote(x, shares) {
  // Burned at the book's value with its debt at the upper NAV bound (research/01 §49).
  const value = shares * Math.min(x.perShare, perAt(x, app.s.market.navHi ?? app.s.market.nav)), debtValue = x.debt * app.s.market.nav, left = x.value - value, edge = P().sellTrigger;
  // Hylo-style (shares.rs, research/01 §46): paid at the book's value. Only debt this sale leaves over
  // the sell trigger, beyond what was already over it, pays the route's last price.
  const before = Math.max(0, debtValue - debtAt(x.value, edge)), after = Math.max(0, debtValue - debtAt(left, edge));
  const fee = Math.min(Math.max(0, after - before) * Math.max(0, P().sellEnd) / E4, value / 2), feeP = closeFeeOf(app.s, value - fee);
  // An instant sale may not leave the book over the sell route's outer bound.
  const levAfter = left > 0 ? app.s.market.lev * debtValue / left : Infinity;
  return { value, fee, feeP, payout: value - fee - feeP, levAfter, tooBig: debtValue > 0 && levAfter * E4 > P().sellOuter };
}

function field(name, label, value, hint = '', unit = '') {
  const el = dlg.querySelector(`[name="${name}"]`);
  return html`<label class="dlgfield"><span>${label}</span><span class="dlgin"><input name="${name}" inputmode="decimal" autocomplete="off" value="${el ? el.value : value}">${unit ? html`<em>${unit}</em>` : ''}</span>${hint ? html`<small>${hint}</small>` : ''}</label>`;
}
const val = name => parseAmount(dlg.querySelector(`[name="${name}"]`)?.value);
const row = (k, v, cls = '') => html`<div class="dlgrow"><span>${k}</span><b class="${cls}">${v}</b></div>`;

function paint() {
  if (!dlg || !st) return;
  const x = shortOf(), w = app.s?.wallet;
  if (!x) { setHTML(dlg, html`<div class="dlgbody"><h2>rxSOL closed</h2><p class="muted">This rxSOL is no longer open.</p><button type="button" class="cta ghost" data-act="cancel">Close</button></div>`); return; }
  const my = x.my, head = html`<div class="dlghead"><div><h2>${{ add: my?.held ? 'Buy more' : 'Buy', out: 'Sell', sell: 'List', buy: 'Buy' }[st.mode]} rxSOL</h2>
    <p class="small muted">${lev(x.lev, 2)} on SOL · value ${usd(x.value)} · ${usd(x.perShare, 4)} an rxSOL · ${x.holders.length} holder${x.holders.length === 1 ? '' : 's'}</p></div>
    <button type="button" class="x" data-act="cancel" aria-label="Close">${raw('<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>')}</button></div>`;
  let body = '', cta = '', can = false;

  if (st.mode === 'add' || (st.mode === 'buy' && !x.listings.some(l => !l.mine))) {
    const amount = val('amount'), q = addQuote(x, amount), have = w?.hyusd ?? 0;
    can = !!w && amount >= 1 && amount <= have && !x.closing;
    body = html`${field('amount', 'hyUSD to spend', '', w ? html`In the wallet: ${usd(have)} <button type="button" class="link" data-max="${have}">Max</button>` : 'Connect a wallet first', 'hyUSD')}
      <div class="dlgsum">
        ${row('rxSOL you get', amount ? num(q.shares, 2) : '–')}
        ${row('Your part after', amount ? pct((my?.shares ?? 0) + q.shares > 0 ? (((my?.shares ?? 0) + q.shares) / (x.shares + q.shares)) * 100 : 0, 1) : '–')}
        ${row(html`Out-of-band charge ${tip(`rxSOL is bought at the book's value, as xSOL is minted at Hylo's NAV. Only if this money takes the book under ${(P().buyTrigger / E4).toFixed(2)}x does it pay the buy route's last price (${Math.abs(P().buyEnd)} bps) on the debt it leaves the book short of. That spread goes to the lenders, whose xSOL the route sells.`)}`, amount ? usd(q.fee) : '–')}
        ${row(html`Opening fee ${tip(feeTip(app.s))}`, amount ? `${usd(q.feeP)}${q.feeL > 0 ? ` + ${usd(q.feeL)} to lenders` : ''}` : pct(feeInfo(app.s).rates.open / 100, 2))}
      </div>`;
    cta = html`<button type="button" class="cta claret" data-act="go" data-tx ${can ? '' : raw('disabled')}>${!w ? 'Connect a wallet' : amount > have ? 'Not enough hyUSD' : `Buy ${amount ? usd(amount) : ''}`}</button>`;
    st.run = () => runTx('add_to_short', { short: x.address, amount: String(amount) }, { title: 'Buy rxSOL' });
  } else if (st.mode === 'out') {
    const held = my?.held ?? 0, all = !!my?.all, n = (held * (st.pct ?? 0)) / 100, closeAll = all && st.pct === 100;
    const q = outQuote(x, n);
    can = held > 0 && n > 0 && (!x.closing || x.debt === 0) && !q.tooBig;
    body = html`<div class="dlgfield"><span>How much of your part</span>
        <div class="chips">${[25, 50, 75, 100].map(p => html`<button type="button" data-pct="${p}" aria-pressed="${st.pct === p}">${p}%</button>`)}</div>
        <small>You hold ${num(held, 2)} rxSOL (${pct(my?.pct ?? 0, 1)} of the book)${my?.listed ? html`, and ${num(my.listed, 2)} more are listed for sale` : ''}.</small></div>
      <div class="dlgsum">
        ${closeAll ? html`${row('This closes the whole rxSOL', '')}<p class="small muted">You hold every share. Closing buys the whole debt back (on Hylo's swap when it is open, or with xSOL you bring), then pays out what is left, less the ${pct(closeBps(app.s) / 100, 2)} closing fee.</p>`
        : html`${row('rxSOL sold', num(n, 2))}${row('Worth', usd(q.value))}
          ${row(html`Out-of-band charge ${tip(`rxSOL is sold at the book's value, as xSOL is redeemed at Hylo's NAV. Only if this sale takes the book over ${(P().sellTrigger / E4).toFixed(2)}x does it pay the sell route's last price (+${P().sellEnd} bps) on the debt it leaves over. That spread goes to the lenders. A sale may not leave the book over ${(P().sellOuter / E4).toFixed(1)}x: sell in parts.`)}`, usd(q.fee))}
          ${row('Book leverage after', Number.isFinite(q.levAfter) ? lev(q.levAfter, 2) : '–', q.tooBig ? 'down' : '')}
          ${row(html`Closing fee ${tip(feeTip(app.s))}`, usd(q.feeP))}
          ${row('Paid to you now', usd(q.payout), 'big')}`}
      </div>`;
    cta = html`<button type="button" class="cta" data-act="go" data-tx ${can ? '' : raw('disabled')}>Sell</button>`;
    st.run = () => closeAll ? runTx('close_short', { short: x.address }, { title: 'Close rxSOL' }) : runTx('take_out', { short: x.address, pct: st.pct }, { title: 'Sell rxSOL' });
  } else if (st.mode === 'sell') {
    const held = my?.held ?? 0, n = (held * (st.pct ?? 0)) / 100, mine = my?.listing;
    const p = val('price') || x.perShare;
    const vs = x.perShare > 0 ? (p / x.perShare - 1) * 100 : 0;
    can = (n > 0 || !!mine) && p > 0 && !x.closing;
    body = html`${mine ? html`<div class="dlgnote">Listed now: ${num(mine.shares, 2)} shares at ${usd(mine.price, 4)} (${signedPct(mine.vsValue, 1)} against value). <button type="button" class="link" data-act="unlist">Take it down</button></div>` : ''}
      <div class="dlgfield"><span>Shares to list</span>
        <div class="chips">${[25, 50, 100].map(q => html`<button type="button" data-pct="${q}" aria-pressed="${st.pct === q}" ${held ? '' : raw('disabled')}>${q}%</button>`)}</div>
        <small>${held ? html`${num(n, 2)} of the ${num(held, 2)} shares in your stake` : mine ? 'All your shares are listed. Set a new price below.' : 'You hold no shares of this rxSOL'}</small></div>
      ${field('price', 'Price per share', x.perShare.toFixed(4), html`Value now ${usd(x.perShare, 4)} a share. ${signedPct(vs, 1)} against it.`, 'hyUSD')}
      <div class="dlgsum">${row('Buyers pay you', usd((n + (mine?.shares ?? 0)) * p))}<p class="small muted">A buyer pays you directly in hyUSD, and pays a ${pct(feeInfo(app.s).rates.trade / 100, 2)} trade fee on top to the protocol. Nothing in the pool moves, so neither side pays the routes' spread. Listed shares stay yours until they sell, and take-outs or closes skip them.</p></div>`;
    cta = html`<button type="button" class="cta" data-act="go" data-tx ${can ? '' : raw('disabled')}>${n > 0 ? `List ${num(n, 2)} shares` : 'Change the price'}</button>`;
    st.run = () => runTx('list_shares', { short: x.address, pct: n > 0 ? st.pct : null, price: String(p) }, { title: 'List rxSOL' });
  } else {
    // Buy listed shares (cheapest first), or new shares at value.
    const others = x.listings.filter(l => !l.mine), l = others.find(o => o.seller === st.seller) ?? others[0];
    st.seller = l.seller;
    const spend = val('spend'), shares = Math.min(l.shares, spend / l.price), cost = shares * l.price, have = w?.hyusd ?? 0;
    const tfee = tradeFeeOf(app.s, cost), add = addQuote(x, spend);
    can = !!w && shares > 0 && cost + tfee <= have + 1e-9 && !x.closing;
    body = html`<div class="dlgfield"><span>Listings</span><table class="num tbl small"><tbody>${others.map(o => html`<tr class="${o.seller === l.seller ? 'on' : ''}" data-seller="${o.seller}"><td>${o.sellerLabel}</td><td class="r">${num(o.shares, 2)} shares</td><td class="r b">${usd(o.price, 4)}</td><td class="r ${o.vsValue > 0 ? 'down' : 'up'}">${signedPct(o.vsValue, 1)}</td></tr>`)}</tbody></table>
        <small>Pick a listing. Against value: under 0 is a discount.</small></div>
      ${field('spend', 'hyUSD to spend', '', w ? html`Up to ${usd(l.cost)} on this listing. In the wallet: ${usd(have)} <button type="button" class="link" data-max="${Math.min(have, l.cost)}">Max</button>` : 'Connect a wallet first', 'hyUSD')}
      <div class="dlgsum">${row('Shares', spend ? num(shares, 2) : '–')}${row('Price', spend ? usd(cost) : '–')}${row(html`Trade fee ${tip('A small fee on each marketplace trade, paid by the buyer to the protocol.')}`, spend ? usd(tfee) : pct(feeInfo(app.s).rates.trade / 100, 2))}${row('You pay', spend ? usd(cost + tfee) : '–', 'big')}
        <p class="small muted">${spend && add.shares > 0 ? html`New shares cost ${usd(spend / add.shares, 4)} each after the entry fee, so this listing is ${l.price <= spend / add.shares ? 'the cheaper way in' : 'dearer than new shares'}. ` : ''}<button type="button" class="link" data-act="asadd">Buy new shares at value instead</button></p></div>`;
    cta = html`<button type="button" class="cta buy" data-act="go" data-tx ${can ? '' : raw('disabled')}>${!w ? 'Connect a wallet' : cost + tfee > have ? 'Not enough hyUSD' : `Buy ${spend ? num(shares, 2) + ' shares' : ''}`}</button>`;
    st.run = () => runTx('buy_listed', { short: x.address, seller: l.seller, shares: shares.toFixed(6) }, { title: 'Buy listed rxSOL' });
  }
  const focus = document.activeElement?.name, caret = document.activeElement?.selectionStart;
  setHTML(dlg, html`${head}<div class="dlgbody">${body}${cta}</div>`);
  dlg.querySelectorAll('input[inputmode=decimal]').forEach(i => commaInput(i));
  if (focus) { const i = dlg.querySelector(`[name="${focus}"]`); if (i) { i.focus(); try { i.setSelectionRange(caret, caret); } catch {} } }
}

async function onClick(e) {
  const t = e.target;
  if (t.closest('[data-act=cancel]')) return dlg.close();
  const p = t.closest('[data-pct]');
  if (p && !p.disabled) { st.pct = Number(p.dataset.pct); return paint(); }
  const m = t.closest('[data-max]');
  if (m) { const i = dlg.querySelector('input'); i.value = String(Math.floor(Number(m.dataset.max) * 100) / 100); return paint(); }
  const s = t.closest('tr[data-seller]');
  if (s) { st.seller = s.dataset.seller; return paint(); }
  if (t.closest('[data-act=asadd]')) { st.mode = 'add'; dlg.innerHTML = ''; return paint(); }
  if (t.closest('[data-act=unlist]')) { dlg.close(); return runTx('cancel_listing', { short: st.address }, { title: 'Take the listing down' }); }
  if (t.closest('[data-act=go]')) { const run = st.run; dlg.close(); return run(); }
}

// The buttons on a row of the wallet's own rxSOL. Close stays for a holder of every share.
export function posButtons(x) {
  const waiting = x.closing && x.debt > 0, my = x.my ?? {};
  if (x.closing) return !waiting && my.held ? html`<button type="button" class="btn" data-pos-act="out" data-short="${x.address}">Collect</button>` : html`<span class="small muted">${waiting ? 'Wiped: buying its debt back' : 'Ended'}</span>`;
  // No marketplace (research/01 §49): rxSOL is bought and sold against the book on the card.
  return html`<button type="button" class="btn quiet" data-pos-act="add" data-short="${x.address}">Buy more</button>${my.held ? html`<button type="button" class="btn" data-pos-act="out" data-short="${x.address}">Sell</button>` : ''}`;
}
