// Fork controls: the things only a local fork lets you do. Move SOL's price, move the clock,
// hand out test money, start over. None of this exists on a real network.
import { $, html, refs, setHTML, setText, usd, pct, lev, dur, xprice, signedPct } from './util.js';
import { app, post, adminCall, refresh, toast, labelOf, scrim } from './core.js';

let open = false, armed = false, opener = null, R = null;
const el = () => $('#drawer');
const btn = (attrs, label, cls = 'btn') => html`<button type="button" class="${cls}" ${attrs}>${label}</button>`;

const view = () => html`
  <h2>Fork controls <button type="button" class="btn quiet" data-fk="close">Close</button></h2>
  <p class="note">This is a private copy of mainnet on this Mac, running Hylo's real program. Minted hyUSD and xSOL exist only here. Nothing reaches mainnet.</p>
  <section>
    <h3>SOL price</h3>
    <div data-ref="live"></div>
    <dl class="num kv" data-ref="stats"></dl>
    <div class="btnrow" style="margin-top:10px">${[-10, -5, 5, 12, 20].map(p => btn(html`data-fk="pct" data-v="${p}"`, signedPct(p, 0)))}</div>
    <div class="setrow"><input class="inp num" id="fk-sol" type="text" inputmode="decimal" autocomplete="off" placeholder="SOL price, in dollars" aria-label="SOL price, in dollars">${btn(html`data-fk="sol"`, 'Set', 'btn solid')}</div>
    <p class="note" style="margin-top:8px">With Live on, the fork follows SOL's price on mainnet within about two seconds. These buttons set a price of your own instead and switch Live off, so you can test a crash or a squeeze.</p>
  </section>
  <section>
    <h3>Time</h3>
    <div class="btnrow">${[[60, '+1 min'], [300, '+5 min'], [540, '+9 min'], [1800, '+30 min']].map(([v, t]) => btn(html`data-fk="time" data-v="${v}"`, t))}${btn('data-fk="epoch"', 'Next epoch')}</div>
    <p class="note" style="margin-top:8px" data-ref="timenote"></p>
  </section>
  <section>
    <h3 data-ref="who"></h3>
    <div class="btnrow">${[['hyusd', 1000, '+1,000 hyUSD'], ['xsol', 100000, '+100,000 xSOL'], ['usdc', 1000, '+1,000 USDC'], ['sol', 1, '+1 SOL']].map(([k, v, t]) => btn(html`data-fk="faucet" data-k="${k}" data-v="${v}"`, t))}</div>
  </section>
  <section>
    <h3>Start over</h3>
    <div class="btnrow" data-ref="reset"></div>
    <p class="note" style="margin-top:8px">Stops this fork and starts a fresh one from mainnet as it is now: pool created, 2,000,000 xSOL lent by the fork. About half a minute. Every short, fill and on-chain setting on this fork is lost. The backend's own settings are kept. Reset after a program change: the pool account is 357 bytes.</p>
  </section>`;

export function toggleFork(on) {
  open = on; armed = false;
  el().hidden = !on;
  scrim(on);
  if (on) { opener = document.activeElement; el().innerHTML = String(view()); R = refs(el()); paint(); $('[data-fk="close"]', el()).focus(); } else { R = null; opener?.focus?.(); }
}
export const forkOpen = () => open;
export function updateFork() { if (open) paint(); }

function paint() {
  const s = app.s;
  if (!R || !s?.ready) return;
  const m = s.market, lv = s.live;
  const age = lv?.ageMs === null || lv?.ageMs === undefined ? null : Math.max(0, Math.round(lv.ageMs / 1000));
  const status = !lv ? '' : !lv.on ? 'Off. SOL holds the price set here.'
    : lv.price ? `Pyth SOL/USD on mainnet, ${age === null ? '' : age <= 1 ? 'updated just now' : `updated ${dur(age)} ago`}${lv.source === 'backup' ? ', read every 3 s' : ''}. Range ±${usd(lv.conf ?? 0, 3)}.`
    : lv.error ? lv.error : 'Waiting for the first price from mainnet.';
  setHTML(R.live, lv ? html`<button type="button" class="sw" role="switch" aria-checked="${!!lv.on}" data-fk="live"><span class="knob" aria-hidden="true"></span><span class="txt"><b>Live price from mainnet</b><span>${status}</span></span></button>` : '');
  setHTML(R.stats, html`<dt>SOL</dt><dd>${usd(m.sol)} <span class="muted">(${signedPct((m.sol / m.solStart - 1) * 100)} since the fork began)</span></dd>
    <dt>xSOL</dt><dd>${xprice(m.nav)} <span class="muted">(${signedPct((m.nav / m.navStart - 1) * 100)})</span></dd>
    <dt>xSOL leverage</dt><dd>${lev(m.lev, 2)}</dd><dt>Hylo CR</dt><dd>${pct(m.cr * 100, 1)}</dd>`);
  setText(R.timenote, `Time does not move a route's price; leverage does. This Solana epoch ends in about ${Math.round(s.chain.epochEndsIn / 3600)} hours. Next epoch moves there at once and does what Hylo's keeper does at an epoch's start, so lenders' yield vests.`);
  setText(R.who, app.wallet ? `Mint onto ${labelOf(app.wallet)}` : 'Connect a wallet to mint');
  setHTML(R.reset, armed ? html`${btn(html`data-fk="reset2"`, 'Yes, wipe this fork', 'btn solid')}${btn(html`data-fk="disarm"`, 'Keep it')}` : btn(html`data-fk="reset"`, 'Reset the fork'));
}

async function act(path, body) {
  el().classList.add('working');
  // The price, the clock, the live feed and a reset need the admin's sign-in (01 §59); the faucet does not.
  const r = path === '/api/fork/faucet' ? await post(path, body) : await adminCall('POST', path, body);
  el().classList.remove('working');
  toast({ kind: r.ok ? 'ok' : 'bad', title: r.ok ? 'Done' : 'Not done', body: r.message });
  await refresh();
  return r;
}

export function wireFork() {
  el().addEventListener('click', e => {
    const b = e.target.closest('[data-fk]');
    if (!b || el().classList.contains('working')) return;
    const k = b.dataset.fk, v = Number(b.dataset.v);
    if (k === 'close') return toggleFork(false);
    if (k === 'live') return act('/api/fork/live', { on: !app.s?.live?.on });
    if (k === 'pct') return act('/api/fork/price', { pct: v });
    if (k === 'sol') {
      const input = $('#fk-sol'), val = input.value.trim();
      if (!val) return toast({ kind: 'bad', title: 'Enter a SOL price' });
      return act('/api/fork/price', { sol: val }).then(r => { if (r.ok) input.value = ''; });
    }
    if (k === 'time') return act('/api/fork/time', { seconds: v });
    if (k === 'epoch') return act('/api/fork/epoch', {});
    if (k === 'faucet') {
      if (!app.wallet) return toast({ kind: 'bad', title: 'Connect a wallet first' });
      return act('/api/fork/faucet', { wallet: app.wallet, [b.dataset.k]: v });
    }
    if (k === 'reset') { armed = true; return paint(); }
    if (k === 'disarm') { armed = false; return paint(); }
    if (k === 'reset2') { armed = false; return act('/api/fork/reset', {}).then(r => { if (r.ok) toggleFork(false); }); }
  });
}
