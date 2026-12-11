// @ts-nocheck  Not yet typed (research/01 §113): remove this line once the file passes the type check.
// Admin: everything the pool's admin sets.
//   On chain (the program refuses anyone but the admin wallet): the leverage ladder and route
//   prices, how Hylo's swap may be used, the pause switches, the cap, and handing the pool over.
//   In Postgres (behind a signed-message sign-in): which other tokens a deposit may start from
//   and what a Jupiter swap may cost, and what this backend's bots (the keeper and the filler) do.
//   The bots' settings and activity are read behind that sign-in only: to everyone else they
//   are plain wallets.
import { $, html, refs, setHTML, setText, usd, num, pct, lev, dur, dayTime, shortAddr, tip, emptyRow, ladder, paramsOf } from './util.js';
import { app, runTx, adminCall, refresh, signOut, toast } from './core.js';

export const accent = 'var(--claret)';
let R = null, root = null;
// What the admin has typed and not saved yet. Each form is filled from the chain once, then left alone.
let draft = { params: null, controls: null, jupiter: null, keeper: null, filler: null };
let book = { log: null, txs: null, bots: null, at: 0, loading: false };
let handTo = '';
// After a save the chain (or the database) takes a moment to show in the polled state.
const settling = {};

const LADDER = [
  ['target', 'Open a new short at', 'x', 'A new short is brought here. Later trades do not pull it back to this number.'],
  ['buyTrigger', 'Nothing trades above', 'x', 'Once opened, a short under this buys its way back up to this edge.'],
  ['sellTrigger', 'Nothing trades below', 'x', 'A short over this sells its way back down to this edge.'],
  ['buyOuter', 'Buy route pays its last price at', 'x', 'From the low edge down to here the ask falls at once.'],
  ['sellOuter', 'Sell route pays its last price at', 'x', 'From the high edge up to here the bid climbs at once.'],
  ['sellKnee', 'Sell route: knee at', 'x', 'The bid climbs gently from the high edge to here, then steeply to its last price. 0 for one straight line.'],
];
const PRICES = [
  ['sellStart', 'Sell route: first bid', 'bps'], ['sellKneeBps', 'Sell route: bid at the knee', 'bps'], ['sellEnd', 'Sell route: last bid', 'bps'],
  ['buyStart', 'Buy route: first ask', 'bps'], ['buyEnd', 'Buy route: last ask', 'bps'],
];
const MODES = [
  ['Route first', "The xSOL swap is used only once its price is at least as good for the pool as the route's own. The route never pays a filler more than the swap would."],
  ['Owners may go straight to the swap', "As above, and a short's owner may also send their own short to the xSOL swap at once, without waiting for the route."],
  ['Swap first', "Anyone may send a short to the xSOL swap whenever that swap is open the right way."],
];

const sw = (key, on, title, text) => html`<button type="button" class="sw" role="switch" aria-checked="${on}" data-sw="${key}"><span class="knob" aria-hidden="true"></span><span class="txt"><b>${title}</b><span>${text}</span></span></button>`;
const field = (form, key, label, unit, hint = '') => html`<div class="field"><label for="f-${key}">${label}</label><div class="unit"><input class="inp num" id="f-${key}" data-f="${form}.${key}" type="text" inputmode="decimal" autocomplete="off"><span>${unit}</span></div>${hint ? html`<div class="hint">${hint}</div>` : ''}<div class="hint" data-now="${form}.${key}"></div></div>`;
const foot = (name, label) => html`<div class="formfoot"><span class="msg" data-msg="${name}"></span><button type="button" class="btn quiet" data-reset="${name}">Undo changes</button><button type="button" class="btn solid" data-save="${name}" data-tx>${label}</button></div>`;

const view = () => html`
<div class="titlebar"><h1>Admin ${tip("Settings marked on chain are transactions signed by the pool's admin wallet: the program refuses anyone else. The others are kept in the backend's database, behind a sign-in with the same wallet.")}</h1>
  <button type="button" class="btn" data-g="fork" aria-haspopup="dialog" data-ref="forkbtn" hidden>Fork controls</button></div>
<div class="banner" data-ref="banner"></div>
<div class="num strip" data-ref="strip"></div>
<div class="cards wide">
  <fieldset class="card" data-ref="fsParams">
    <h2>Leverage ladder and route prices <span class="tag">on chain</span></h2>
    ${LADDER.map(([k, label, unit, hint]) => field('params', k, label, unit, hint))}
    <div class="rng" style="margin:14px 0 6px" data-ref="preview"></div>
    <p class="note" data-ref="risk"></p>
    <div class="subhead">Route prices, against xSOL's NAV</div>
    ${PRICES.map(([k, label, unit]) => field('params', k, label, unit))}
    ${foot('params', 'Save on chain')}
  </fieldset>
  <fieldset class="card" data-ref="fsControls">
    <h2>Pool controls <span class="tag">on chain</span></h2>
    <div class="subhead" style="margin-top:0">When the pool may trade on the xSOL swap</div>
    <div role="radiogroup" aria-label="When the pool may trade on the xSOL swap" data-ref="modes"></div>
    <div class="subhead">Switches</div>
    <div data-ref="pauses"></div>
    ${field('controls', 'reserveCap', 'Cap on hyUSD held for shorts', 'hyUSD', '0 means no cap. A new short that would take the pool over it is refused.')}
    ${field('controls', 'redeemCap', 'Daily allowance for xSOL withdrawals', 'USDC', '0 means no cap. In a day lenders may take out the larger of this and the idle xSOL the buy route does not need. Taking USDC does not count.')}
    ${foot('controls', 'Save on chain')}
  </fieldset>
  <fieldset class="card" data-ref="fsRate">
    <h2>Borrow rate <span class="tag">on chain</span></h2>
    <p class="small muted" style="margin:0 0 10px">The book pays this pool's base rate on what its xSOL debt is worth. It is multiplied when the book is short of lent xSOL: 1x down to the buy trigger, a straight line to the ceiling at the buy route's outer edge, and nothing over the sell trigger. Lenders earn the rate times the share borrowed, less 5%.</p>
    ${field('rate', 'base', "This pool's base rate", '% a year')}
    ${field('rate', 'mult', 'Ceiling on the multiplier', '×', 'From 1x to 5x. The base times the ceiling stays at or under 100% a year.')}
    ${foot('rate', 'Save on chain')}
  </fieldset>
  <fieldset class="card" data-ref="fsCover">
    <h2>Cover a lenders' loss <span class="tag">on chain</span> ${tip('Your choice, never automatic: there is no backstop, so lenders carry what a wiped short leaves unless you cover it. The money goes into the lenders’ harvest, becomes xSOL for them and vests at the end of the epoch, as yield does.')}</h2>
    <dl class="num kv" data-ref="coverNow"></dl>
    <div class="subhead">Pay from</div>
    <div role="radiogroup" aria-label="Pay from" data-ref="coverFrom"></div>
    ${field('cover', 'amount', 'Amount', 'USDC')}
    <div class="formfoot"><span class="msg" data-msg="cover"></span><button type="button" class="btn solid" data-cover data-tx>Pay to lenders</button></div>
  </fieldset>
  <fieldset class="card" data-ref="fsJupiter">
    <h2>Deposits in other tokens <span class="tag">backend</span></h2>
    <div data-ref="jupSwitch"></div>
    ${field('jupiter', 'slippageBps', 'Slippage a swap may take', 'bps', 'The deposit uses the least the swap can return. Anything over stays in the wallet.')}
    ${field('jupiter', 'maxCostBps', 'Refuse a swap that costs over', 'bps', 'Measured as the price impact Jupiter reports.')}
    <div class="subhead">A short may be opened from <span class="muted" style="font-weight:400">(besides hyUSD)</span></div>
    <div class="toklist" data-ref="shortTokens"></div>
    <div class="subhead">Lenders may deposit <span class="muted" style="font-weight:400">(besides xSOL)</span></div>
    <div class="toklist" data-ref="lendTokens"></div>
    <div class="subhead">Add a token</div>
    <div class="addtok"><input class="inp left mono" data-ref="addMint" type="text" autocomplete="off" spellcheck="false" placeholder="Token address" aria-label="Token address"><input class="inp left" data-ref="addSym" type="text" autocomplete="off" maxlength="12" placeholder="Name" aria-label="Token name"><span></span></div>
    <div class="btnrow" style="margin-top:8px"><button type="button" class="btn" data-add="shortTokens">Add for shorts</button><button type="button" class="btn" data-add="lendTokens">Add for lenders</button></div>
    ${foot('jupiter', 'Save')}
  </fieldset>
  <div style="display:grid;gap:22px;min-width:0">
    <fieldset class="card" data-ref="fsKeeper">
      <h2>Bots <span class="tag">backend, admin only</span> ${tip('The backend runs two bots with their own throwaway keys. The keeper calls instructions anyone may call. The filler is a market maker that fills routes when it earns. On every other page both are plain wallet addresses.')}</h2>
      <p class="note" data-ref="botsGate"></p>
      <div data-ref="botsBody">
        <div class="subhead">Keeper</div>
        <div data-ref="keeper"></div>
        ${foot('keeper', 'Save')}
        <div class="subhead">Filler</div>
        <div data-ref="fillerSw"></div>
        ${field('filler', 'arbBps', 'Fill and trade back when the route beats the best price elsewhere by', 'bps', "Elsewhere is the xSOL swap when that way is open, and Jupiter at the same size.")}
        ${field('filler', 'mmBps', 'Fill from stock when the route beats NAV by', 'bps', 'No trade back: the filler keeps the other token, as long as what it pays with stays at least 35% of its book at NAV.')}
        ${field('filler', 'maxUsd', 'Largest fill', 'USD')}
        ${foot('filler', 'Save')}
        <dl class="num kv" style="margin-top:10px" data-ref="kstats"></dl>
      </div>
    </fieldset>
    <fieldset class="card" data-ref="fsHand">
      <h2>Hand the pool to another admin <span class="tag">on chain</span> ${tip('Two steps, so the pool cannot be handed to a wallet nobody holds: you name the next admin, and nothing changes until that wallet accepts.')}</h2>
      <dl class="num kv" data-ref="who"></dl>
      <div class="setrow"><input class="inp left mono" data-ref="handTo" type="text" autocomplete="off" spellcheck="false" placeholder="Next admin's wallet address" aria-label="Next admin's wallet address"><button type="button" class="btn solid" data-act="propose" data-tx>Name</button></div>
      <div class="btnrow" style="margin-top:8px" data-ref="handPicks"></div>
    </fieldset>
  </div>
</div>
<div data-ref="fillerBox" hidden>
  <h2 style="margin-bottom:6px">What the filler saw ${tip('Every few seconds the filler looks at the best open route each way and compares it with the best price it could trade back at. Newest first.')}</h2>
  <div class="scrollx"><table class="num tbl stk" style="min-width:760px" data-ref="fillerLog"></table></div>
</div>
<div>
  <div class="tabsbar" style="border:0;margin-bottom:6px"><h2>Changes and transactions</h2><span class="tot"><button type="button" class="btn" data-act="book" data-ref="bookBtn">Sign in to see them</button></span></div>
  <div class="cards wide">
    <div class="scrollx"><table class="num tbl" data-ref="log"></table></div>
    <div class="scrollx"><table class="num tbl" data-ref="txs"></table></div>
  </div>
</div>`;

export function mount(el) {
  root = el;
  root.className = 'main stack';
  draft = { params: null, controls: null, jupiter: null, keeper: null, filler: null };
  book = { log: null, txs: null, bots: null, at: 0, loading: false };
  root.innerHTML = String(view());
  R = refs(root);
  root.addEventListener('click', onClick);
  root.addEventListener('input', onInput);
}
export function unmount() { R = null; }

// ---------- reading the forms ----------
const toX = v => String(Number((v / 1e4).toFixed(4)));
const fromX = str => Math.round(parseFloat(String(str).replace(/,/g, '')) * 1e4);
const whole = str => (/^-?\d+$/.test(String(str).trim()) ? Number(String(str).trim()) : NaN);
const inputOf = key => $(`[data-f="${key}"]`, root);
function seed(s) {
  const p = paramsOf(s), c = s.pool?.controls ?? { hyloMode: 0, shortsPaused: false, lendingPaused: false, reserveCap: 0, redeemCap: 0 };
  if (!draft.params) {
    draft.params = { ...p };
    for (const [k] of LADDER) inputOf('params.' + k).value = toX(p[k]);
    for (const [k] of PRICES) inputOf('params.' + k).value = String(p[k]);
  }
  if (!draft.controls) { draft.controls = { ...c }; inputOf('controls.reserveCap').value = String(c.reserveCap); inputOf('controls.redeemCap').value = String(c.redeemCap ?? 0); }
  if (!draft.rate && s.pool?.borrow) { draft.rate = rateNow(s); for (const k of RATE_KEYS) inputOf('rate.' + k).value = String(draft.rate[k]); }
  if (!draft.jupiter) {
    const j = s.settings.jupiter;
    draft.jupiter = { ...j, shortTokens: j.shortTokens.map(t => ({ ...t })), lendTokens: j.lendTokens.map(t => ({ ...t })) };
    inputOf('jupiter.slippageBps').value = String(j.slippageBps); inputOf('jupiter.maxCostBps').value = String(j.maxCostBps);
  }
  // The bots' settings arrive with the admin's sign-in.
  const b = book.bots?.settings;
  if (b && !draft.keeper) draft.keeper = { ...b.keeper };
  if (b && !draft.filler) {
    draft.filler = { ...b.filler };
    for (const k of ['arbBps', 'mmBps', 'maxUsd']) inputOf('filler.' + k).value = String(b.filler[k]);
  }
}
const fillerOf = () => ({ on: draft.filler.on, arbBps: whole(inputOf('filler.arbBps').value), mmBps: whole(inputOf('filler.mmBps').value), maxUsd: whole(inputOf('filler.maxUsd').value) });
function readParams() {
  const p = {};
  for (const [k] of LADDER) p[k] = fromX(inputOf('params.' + k).value);
  for (const [k] of PRICES) p[k] = whole(inputOf('params.' + k).value);
  return p;
}
// The same checks the program makes, so a mistake shows before anything is signed.
function paramsProblem(p) {
  if (Object.values(p).some(v => !Number.isInteger(v))) return 'Every number must be filled in. Prices are whole numbers.';
  if (!(p.buyOuter > 0 && p.buyOuter < p.buyTrigger)) return 'The buy route’s last price must be under where that route opens';
  if (!(p.buyTrigger > 0 && p.buyTrigger < p.target)) return 'The low edge must be under the open target';
  if (!(p.target < p.sellTrigger)) return 'The high edge must be over the open target';
  if (!(p.sellTrigger < p.sellOuter)) return 'The sell route’s last price must be over the high edge';
  if (!(p.sellStart <= p.sellEnd)) return "The sell route's bid must start at or under where it ends";
  if (!(p.buyStart >= p.buyEnd)) return "The buy route's ask must start at or over where it ends";
  if ([p.sellStart, p.sellEnd, p.buyStart, p.buyEnd].some(b => b < -2000 || b > 2000)) return 'Route prices must stay within 2,000 bps of NAV';
  if (p.sellKnee !== 0 && !(p.sellKnee > p.sellTrigger && p.sellKnee < p.sellOuter)) return 'The knee must be between the high edge and where the sell route pays its last price, or 0';
  if (p.sellKnee !== 0 && !(p.sellStart <= p.sellKneeBps && p.sellKneeBps <= p.sellEnd)) return "The knee's bid must be between the sell route's first and last bid";
  return null;
}
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
const same = (a, b) => stable(a) === stable(b);
const jupiterOf = () => ({ ...draft.jupiter, slippageBps: whole(inputOf('jupiter.slippageBps').value), maxCostBps: whole(inputOf('jupiter.maxCostBps').value) });
const RATE_KEYS = ['base', 'mult'];
const rateNow = s => ({ base: s.pool.borrow.base, mult: s.pool.borrow.ceiling });
const rateOf = () => Object.fromEntries(RATE_KEYS.map(k => { const v = parseFloat(String(inputOf('rate.' + k).value).replace(/,/g, '')); return [k, Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN]; }));
const rateProblem = r => (RATE_KEYS.some(k => Number.isNaN(r[k])) ? 'Fill in every number'
  : !(r.mult >= 1 && r.mult <= 5) ? 'The ceiling must be from 1x to 5x'
  : !(r.base >= 0 && r.base * r.mult <= 100) ? 'The base times the ceiling must stay at or under 100% a year' : null);
const redeemOf = () => { const v = parseFloat(String(inputOf('controls.redeemCap').value).replace(/,/g, '')); return Number.isFinite(v) && v >= 0 ? v : NaN; };
const capOf = () => { const v = parseFloat(String(inputOf('controls.reserveCap').value).replace(/,/g, '')); return Number.isFinite(v) && v >= 0 ? v : NaN; };

// ---------- painting ----------
export function update(s) {
  if (!R) return;
  seed(s);
  const pool = s.pool, w = s.wallet, isAdmin = !!w?.isAdmin, pending = !!w?.isPendingAdmin;
  R.forkbtn.hidden = !isAdmin;                     // fork controls are the admin's only (01 §59)

  // who is looking
  if (!pool) {
    setHTML(R.banner, html`<p><b class="b">The xSOL pool has not been created on this fork.</b> The wallet that creates it becomes its admin.</p><button type="button" class="btn solid" data-act="init" data-tx>Create the xSOL pool</button>`);
  } else if (isAdmin) {
    setHTML(R.banner, html`<p><b class="b">${w.label} is the pool's admin.</b> On-chain settings are signed by this wallet. The backend's settings need a sign-in with it, asked for when you first save one.</p>
      <span class="${app.session?.wallet === w.address ? 'pill-on' : 'pill-off'}">${app.session?.wallet === w.address ? 'Signed in' : 'Not signed in'}</span>
      ${app.session?.wallet === w.address ? html`<button type="button" class="btn" data-act="signout">Sign out</button>` : html`<button type="button" class="btn solid" data-act="signin">Sign in</button>`}`);
  } else if (pending) {
    setHTML(R.banner, html`<p><b class="b">${w.label} has been named as the next admin</b> by ${pool.adminLabel}. Nothing changes until this wallet accepts.</p><button type="button" class="btn solid" data-act="accept" data-tx>Become the pool admin</button>`);
  } else {
    setHTML(R.banner, html`<p><b class="b">The pool's admin is ${pool.adminLabel}</b> (${shortAddr(pool.admin)}). ${w ? `You are using ${w.label}` : 'Connect your wallet'}, so everything below is read-only until that admin wallet signs.</p>`);
  }
  for (const k of ['fsParams', 'fsControls', 'fsRate', 'fsCover', 'fsJupiter', 'fsKeeper', 'fsHand']) R[k].disabled = !isAdmin;

  const L0 = ladder(paramsOf(s)), c = pool?.controls;
  setHTML(R.strip, html`
    <div><b>${lev(L0.target, 2)}</b><span>Target, between ${lev(L0.buy, 2)} and ${lev(L0.sell, 2)}</span></div>
    <div><b>${['Route first', 'Owners first', 'Swap first'][c?.hyloMode ?? 0]}</b><span>xSOL swap</span></div>
    <div><b>${c?.shortsPaused || c?.lendingPaused ? [c.shortsPaused && 'Shorts', c.lendingPaused && 'Lending'].filter(Boolean).join(', ') + ' paused' : 'Open'}</b><span>New shorts and lending</span></div>
    <div><b>${c?.reserveCap > 0 ? usd(c.reserveCap, 0) : 'No cap'}</b><span>Cap, ${usd(pool?.reserve ?? 0, 0)} held now</span></div>`);

  paintParams(s);
  paintControls(s);
  paintRate(s);
  paintCover(s);
  paintJupiter(s);
  paintKeeper(s);
  paintHand(s);
  paintBook(s);
}

function setMsg(name, text, cls = '') { const el = $(`[data-msg="${name}"]`, root); if (el) { setText(el, text); el.className = 'msg ' + cls; } }
function setFoot(name, problem, dirty) {
  if (!dirty) delete settling[name];
  else if (settling[name] && Date.now() - settling[name] < 6000) dirty = false;
  setMsg(name, problem ?? (dirty ? 'Changed, not saved yet' : 'Saved'), problem ? 'bad' : dirty ? 'dirty' : '');
  $(`[data-save="${name}"]`, root).disabled = !!problem || !dirty;
  $(`[data-reset="${name}"]`, root).hidden = !dirty;
}

function paintParams(s) {
  const now = paramsOf(s), p = readParams(), problem = paramsProblem(p);
  for (const [k] of LADDER) setText($(`[data-now="params.${k}"]`, root), p[k] !== now[k] ? `On chain now: ${toX(now[k])}x` : '');
  for (const [k, , unit] of PRICES) setText($(`[data-now="params.${k}"]`, root), p[k] !== now[k] ? `On chain now: ${now[k]} ${unit}` : '');
  if (!problem) {
    const L = ladder(p), at = v => (L.at(v) * 100).toFixed(1);
    setHTML(R.preview, html`<div class="track" aria-hidden="true"><i class="band" style="left:${at(L.buy)}%;width:${(at(L.sell) - at(L.buy)).toFixed(1)}%"></i><i class="tick" style="left:${at(L.buy)}%"></i><i class="tick" style="left:${at(L.sell)}%"></i><i class="mark" style="left:${at(L.target)}%"></i><i class="knob" style="left:${at(L.target)}%"></i></div>
      <div class="num lab"><span style="left:${at(L.buy)}%">${lev(L.buy, 2)}</span><span class="t" style="left:${at(L.target)}%">${lev(L.target, 2)}</span><span style="left:${at(L.sell)}%">${lev(L.sell, 2)}</span></div>`);
    setText(R.risk, `With these numbers a short at its target is wiped by SOL rising ${pct(100 / L.target, 1)} in one jump, and a short at the sell trigger by ${pct(100 / L.sell, 1)}. A route's price is set by where a short's leverage sits between its edge and its last-price line.`);
  }
  const { rampSecs: _unused, ...onChain } = now; // the program no longer uses the walk time, and the form does not show it
  setFoot('params', problem, !same(p, onChain));
}
function paintControls(s) {
  const now = { redeemCap: 0, ...(s.pool?.controls ?? { hyloMode: 0, shortsPaused: false, lendingPaused: false, reserveCap: 0 }) }, d = draft.controls, cap = capOf(), red = redeemOf();
  setHTML(R.modes, html`${MODES.map(([title, text], i) => html`<button type="button" class="opt" role="radio" aria-checked="${d.hyloMode === i}" data-mode="${i}"><span class="ring" aria-hidden="true"></span><span class="txt"><b>${title}${i === 0 ? ' (the default)' : ''}</b><span>${text}</span></span></button>`)}`);
  setHTML(R.pauses, html`${sw('shortsPaused', d.shortsPaused, 'Pause new shorts', 'Closing a short and filling routes always stay open.')}${sw('lendingPaused', d.lendingPaused, 'Pause new lending', 'Withdrawing always stays open.')}`);
  setText($('[data-now="controls.reserveCap"]', root), cap !== now.reserveCap && !Number.isNaN(cap) ? `On chain now: ${now.reserveCap > 0 ? num(now.reserveCap) + ' hyUSD' : 'no cap'}` : '');
  setText($('[data-now="controls.redeemCap"]', root), red !== now.redeemCap && !Number.isNaN(red) ? `On chain now: ${now.redeemCap > 0 ? num(now.redeemCap) + ' USDC a day' : 'no cap'}` : '');
  const next = { hyloMode: d.hyloMode, shortsPaused: d.shortsPaused, lendingPaused: d.lendingPaused, reserveCap: cap, redeemCap: red };
  setFoot('controls', Number.isNaN(cap) ? 'The cap must be 0 or more' : Number.isNaN(red) ? 'The daily allowance must be 0 or more' : null, !same(next, now));
}
function paintRate(s) {
  if (!s.pool?.borrow || !draft.rate) return;
  const now = rateNow(s), r = rateOf();
  for (const k of RATE_KEYS) setText($(`[data-now="rate.${k}"]`, root), r[k] !== now[k] && !Number.isNaN(r[k]) ? `On chain now: ${now[k]}${k === 'mult' ? 'x' : '%'}` : '');
  setFoot('rate', rateProblem(r), !same(r, now));
}
// Cover a lenders' loss (research/01 §82): what each source holds, and the admin's pick.
let coverFrom = 'fees';
function coverProblem(s) {
  const f = s.pool?.fees ?? {}, a = parseFloat(String(inputOf('cover.amount')?.value ?? '').replace(/,/g, ''));
  if (!(s.pool?.lent > 0)) return 'No one is lending: there is no one to pay';
  if (!(a > 0)) return 'Enter an amount';
  const have = coverFrom === 'fees' ? f.protocol ?? 0 : (s.wallet?.stable ?? Infinity);
  if (a > have + 1e-9) return `${coverFrom === 'fees' ? "The protocol's kept fees hold" : 'Your wallet holds'} ${usd(have)}`;
  return null;
}
function paintCover(s) {
  const p = s.pool ?? {}, f = p.fees ?? {}, nav = s.market?.nav ?? 0;
  setHTML(R.coverNow, html`
    <dt>Written off, all time</dt><dd>${num(p.badDebt ?? 0, 0)} xSOL <span class="muted">${usd((p.badDebt ?? 0) * nav)} now</span></dd>
    <dt>Covered so far</dt><dd>${usd(f.covered ?? 0)}</dd>
    <dt>Protocol's kept fees</dt><dd>${usd(f.protocol ?? 0)}</dd>`);
  setHTML(R.coverFrom, html`${[['fees', "The protocol's kept fees"], ['wallet', 'Your wallet']].map(([k, l]) => html`<button type="button" class="opt" role="radio" aria-checked="${coverFrom === k}" data-coverfrom="${k}"><span class="ring" aria-hidden="true"></span><span class="txt"><b>${l}</b></span></button>`)}`);
  const problem = coverProblem(s);
  setMsg('cover', problem ?? '', problem ? 'bad' : '');
  const btn = $('[data-cover]', root);
  if (btn) btn.disabled = !!problem;
}
function tokenRows(list, key) {
  return html`${list.length ? list.map((t, i) => html`<div class="tokrow"><b class="b">${t.symbol}</b><span class="m mono" title="${t.mint}">${t.mint}</span><button type="button" class="btn quiet" data-drop="${key}" data-i="${i}" aria-label="Remove ${t.symbol}">Remove</button></div>`) : html`<div class="tokrow"><span class="muted" style="grid-column:1/-1">None</span></div>`}`;
}
function paintJupiter(s) {
  const now = s.settings.jupiter, j = jupiterOf();
  setHTML(R.jupSwitch, sw('jupiter.enabled', draft.jupiter.enabled, 'Take deposits in other tokens', "The backend puts the user's own Jupiter swap in front of the deposit, in one transaction. The pool itself never trades there."));
  setHTML(R.shortTokens, tokenRows(draft.jupiter.shortTokens, 'shortTokens'));
  setHTML(R.lendTokens, tokenRows(draft.jupiter.lendTokens, 'lendTokens'));
  for (const k of ['slippageBps', 'maxCostBps']) setText($(`[data-now="jupiter.${k}"]`, root), j[k] !== now[k] && !Number.isNaN(j[k]) ? `Saved now: ${now[k]} bps` : '');
  const problem = !(j.slippageBps >= 1 && j.slippageBps <= 500) ? 'Slippage must be a whole number from 1 to 500' : !(j.maxCostBps >= 0 && j.maxCostBps <= 2000) ? 'The cost limit must be a whole number from 0 to 2000' : null;
  setFoot('jupiter', problem, !same(j, now));
}
const VENUE = { hylo: "xSOL swap", jupiter: 'Jupiter' };
const bpsTxt = v => (v === null || v === undefined ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`);
function paintKeeper(s) {
  const bots = book.bots, signedIn = !!app.session && app.session.wallet === s.wallet?.address && !!s.wallet?.isAdmin;
  R.botsBody.hidden = !bots; R.fillerBox.hidden = !bots;
  setText(R.botsGate, bots ? '' : signedIn ? 'Loading' : s.wallet?.isAdmin ? 'Sign in as the admin to see and set the bots.' : 'Only the admin sees the bots.');
  if (!bots || !draft.keeper) return;
  const now = bots.settings.keeper, k = draft.keeper, st = bots.keeper, f = bots.filler, fs = f.stats;
  setHTML(R.keeper, html`
    ${sw('keeper.latch', k.latch, "Start a route's clock", "When a short crosses a trigger the keeper records it, so the route's price starts to walk.")}
    ${sw('keeper.autoHylo', k.autoHylo, "Send shorts to the xSOL swap", 'Whenever the program allows it under the rule set in Pool controls.')}`);
  setFoot('keeper', null, !same(k, now));
  const fd = fillerOf(), fnow = bots.settings.filler;
  setHTML(R.fillerSw, sw('filler.on', draft.filler.on, 'Fill routes', 'Looks every five seconds at the best open route each way.'));
  for (const key of ['arbBps', 'mmBps', 'maxUsd']) setText($(`[data-now="filler.${key}"]`, root), fd[key] !== fnow[key] && !Number.isNaN(fd[key]) ? `Saved now: ${fnow[key]}` : '');
  const fProblem = !(fd.arbBps >= 0 && fd.arbBps <= 200) ? 'The first edge must be a whole number from 0 to 200' : !(fd.mmBps >= 0 && fd.mmBps <= 500) ? 'The stock edge must be a whole number from 0 to 500' : !(fd.maxUsd >= 10) ? 'The largest fill must be 10 or more' : null;
  setFoot('filler', fProblem, !same(fd, fnow));
  setHTML(R.kstats, html`
    <dt>Keeper wallet</dt><dd class="mono">${shortAddr(st.address)}</dd>
    <dt>Keeper checks</dt><dd>${num(st.ticks)}, last ${st.lastTick ? dur((Date.now() - st.lastTick) / 1000) + ' ago' : 'not yet'}</dd>
    <dt>Route clocks started</dt><dd>${num(st.pokes)}</dd><dt>Sent to the xSOL swap</dt><dd>${num(st.hylo)}</dd>
    <dt>Harvests</dt><dd>${num(st.harvests || 0)}, ${num(st.converts || 0)} turned into xSOL</dd>
    ${st.lastError ? html`<dt>Keeper's last problem</dt><dd class="down small">${st.lastError}</dd>` : ''}
    <dt>Filler wallet</dt><dd class="mono">${shortAddr(f.address)}</dd>
    <dt>Filler holds</dt><dd>${usd(f.wallet.usdc, 0)} USDC, ${num(f.wallet.xsol)} xSOL <span class="muted small">(started with ${usd(f.stock.usdc, 0)}, ${num(f.stock.xsol)})</span></dd>
    <dt>Filler fills</dt><dd>${num(fs.fills)} (${num(fs.arbs)} traded back, ${num(fs.stock)} from stock), ${usd(fs.volumeUsd, 0)}</dd>
    <dt>Filler's edge, estimated</dt><dd class="${fs.edgeUsd >= 0 ? 'up' : 'down'}">${usd(fs.edgeUsd, 2)}</dd>
    ${fs.tradeBackFailed ? html`<dt>Trades back refused</dt><dd class="down">${num(fs.tradeBackFailed)}</dd>` : ''}
    ${fs.lastError ? html`<dt>Filler's last problem</dt><dd class="down small">${fs.lastError}</dd>` : ''}`);
  const rows = f.decisions;
  setHTML(R.fillerLog, html`<thead><tr><th>When</th><th>Route</th><th class="r">Route vs NAV</th><th class="r">xSOL swap</th><th class="r">Jupiter</th><th class="r">Edge</th><th>Did</th></tr></thead>
    <tbody>${rows.length ? rows.map(d => html`<tr>
      <td data-l="When" class="muted">${dur((Date.now() - d.at) / 1000)} ago</td>
      <td data-l="Route">${d.route === 'sell' ? 'Sell' : 'Buy'} · rxSOL</td>
      <td data-l="Route vs NAV" class="r">${bpsTxt(d.routeBps)}</td>
      <td data-l="xSOL swap" class="r">${d.hyloBps === null ? html`<span class="muted">closed</span>` : bpsTxt(d.hyloBps)}</td>
      <td data-l="Jupiter" class="r">${bpsTxt(d.jupiterBps)}${d.jupiterRoute?.length ? html`<div class="small muted">${d.jupiterRoute.join(' › ')}</div>` : ''}</td>
      <td data-l="Edge" class="r ${d.edgeBps >= 0 ? 'up' : 'down'}">${bpsTxt(d.edgeBps)}</td>
      <td data-l="Did">${d.action === 'fill' ? html`<b class="b">${d.mode === 'arb' ? (d.tradeBack ? 'Filled, traded back' : 'Filled, kept') : 'Filled from stock'}</b> ${num(d.xsol)} xSOL, ${usd(d.usd, 0)}${d.mode === 'arb' ? html`<div class="small muted">${d.tradeBack ? 'on ' + d.tradeBack : d.reason}</div>` : ''}` : d.action === 'refused' ? html`<span class="down">Refused</span><div class="small muted">${d.reason}</div>` : html`Waited<div class="small muted">${d.reason}</div>`}</td>
    </tr>`) : emptyRow(7, 'No route has been open since the backend started.')}</tbody>`);
}
function paintHand(s) {
  const pool = s.pool;
  setHTML(R.who, html`<dt>Admin now</dt><dd>${pool ? html`${pool.adminLabel} <span class="mono muted">${shortAddr(pool.admin)}</span>` : 'nobody yet'}</dd>
    <dt>Named as next</dt><dd>${pool?.pendingAdmin ? html`${pool.pendingAdminLabel} <span class="mono muted">${shortAddr(pool.pendingAdmin)}</span> <button type="button" class="link" data-act="cancelhand" data-tx>Cancel</button>` : 'nobody'}</dd>
    <dt>Program</dt><dd class="mono">${shortAddr(s.program)}</dd><dt>Pool account</dt><dd class="mono">${pool ? shortAddr(pool.address) : '–'}</dd>`);
  setHTML(R.handPicks, html`${s.wallets.filter(x => !x.isAdmin).map(x => html`<button type="button" class="btn quiet" data-pick="${x.address}">${x.label}</button>`)}`);
}
function paintBook(s) {
  const signedIn = !!app.session && app.session.wallet === s.wallet?.address && !!s.wallet?.isAdmin;
  R.bookBtn.hidden = !s.wallet?.isAdmin;
  setText(R.bookBtn, signedIn ? 'Refresh' : 'Sign in to see them');
  if (signedIn && !book.loading && Date.now() - book.at > 10_000) loadBook();
  const what = { init_pool: 'Created the pool', set_params: 'Ladder and route prices', set_controls: 'Pool controls', set_borrow_rate: 'Borrow rate', propose_admin: 'Named the next admin', accept_admin: 'Became the admin', 'settings.jupiter': 'Deposits in other tokens', 'settings.keeper': 'Keeper switches', 'settings.filler': 'Filler' };
  setHTML(R.log, html`<thead><tr><th>When</th><th>Who</th><th>Changed</th><th>To</th></tr></thead><tbody>${!signedIn ? emptyRow(4, s.wallet?.isAdmin ? 'Sign in as the admin to see the change log.' : 'Only the admin sees the change log.')
    : !book.log ? emptyRow(4, 'Loading') : book.log.length ? book.log.map(l => html`<tr><td class="muted">${dayTime(new Date(l.created_at).getTime() / 1000)}</td><td>${l.who}</td><td>${what[l.action] ?? l.action}</td><td class="small" style="max-width:320px;overflow-wrap:anywhere">${summary(l)}</td></tr>`) : emptyRow(4, 'No changes yet.')}</tbody>`);
  setHTML(R.txs, html`<thead><tr><th>When</th><th>Who</th><th>Transaction</th><th class="r">Result</th></tr></thead><tbody>${!signedIn ? emptyRow(4, 'Every transaction the backend prepared, with what the program said.')
    : !book.txs ? emptyRow(4, 'Loading') : book.txs.length ? book.txs.map(x => html`<tr><td class="muted">${dayTime(new Date(x.created_at).getTime() / 1000)}</td><td>${x.who}</td><td>${x.summary}${x.error_message ? html`<div class="small down">${x.error_message}</div>` : ''}</td>
      <td class="r ${x.status === 'confirmed' ? 'up' : x.status === 'failed' ? 'down' : 'muted'}">${x.status === 'confirmed' ? 'Confirmed' : x.status === 'failed' ? 'Refused' : x.status === 'prepared' ? 'Not signed' : x.status}</td></tr>`) : emptyRow(4, 'No transactions yet.')}</tbody>`);
}
function summary(l) {
  const d = l.detail || {};
  if (l.action === 'set_params' && d.params) { const p = d.params; return `target ${toX(p.target)}x, routes at ${toX(p.buyTrigger)}x and ${toX(p.sellTrigger)}x (last price at ${toX(p.sellOuter)}x); sell ${p.sellStart} to ${p.sellEnd} bps, buy ${p.buyStart} to ${p.buyEnd} bps`; }
  if (l.action === 'set_controls' && d.controls) { const c = d.controls; return `xSOL swap: ${MODES[c.hyloMode]?.[0] ?? c.hyloMode}; new shorts ${c.shortsPaused ? 'paused' : 'open'}; new lending ${c.lendingPaused ? 'paused' : 'open'}; cap ${Number(c.reserveCap) > 0 ? num(Number(c.reserveCap) / 1e6) + ' hyUSD' : 'none'}${c.redeemCap !== undefined ? `; xSOL out a day ${Number(c.redeemCap) > 0 ? num(Number(c.redeemCap) / 1e6) + ' USDC' : 'no cap'}` : ''}`; }
  if (l.action === 'set_borrow_rate' && d.rate) { const r = d.rate; return `base ${r.base / 100}% a year, ceiling ${r.mult / 1e4}x`; }
  if (l.action === 'propose_admin') return d.newAdmin ? shortAddr(d.newAdmin) : 'cancelled';
  if (l.action === 'settings.keeper') return `start route clocks ${d.latch ? 'on' : 'off'}, xSOL swap ${d.autoHylo ? 'on' : 'off'}`;
  if (l.action === 'settings.filler') return `${d.on ? 'on' : 'off'}; trade back at ${d.arbBps} bps; from stock at ${d.mmBps} bps; up to ${usd(d.maxUsd, 0)} a fill`;
  if (l.action === 'settings.jupiter') return `${d.enabled ? 'on' : 'off'}; slippage ${d.slippageBps} bps; cost limit ${d.maxCostBps} bps; shorts: ${(d.shortTokens || []).map(t => t.symbol).join(', ') || 'none'}; lenders: ${(d.lendTokens || []).map(t => t.symbol).join(', ') || 'none'}`;
  return '';
}
async function loadBook() {
  book.loading = true;
  const [r, b] = [await adminCall('GET', '/api/admin/settings'), await adminCall('GET', '/api/admin/bots')];
  book.loading = false; book.at = Date.now();
  if (b.ok) book.bots = b;
  if (r.ok) { book.log = r.log; book.txs = r.txs; } else toast({ kind: 'bad', title: 'Could not load the change log', body: r.message });
  if (app.s?.ready) update(app.s);
}

// ---------- acting ----------
function onInput(e) {
  const el = e.target;
  if (el.dataset.ref === 'handTo') { handTo = el.value.trim(); return; }
  if (el.dataset.f && app.s?.ready) update(app.s);
}
async function onClick(e) {
  const el = e.target.closest('button');
  if (!el || el.disabled || !app.s?.ready) return;
  const s = app.s, d = el.dataset, repaint = () => update(app.s);
  if (d.mode !== undefined) { draft.controls.hyloMode = Number(d.mode); return repaint(); }
  if (d.sw) {
    const [a, b] = d.sw.includes('.') ? d.sw.split('.') : ['controls', d.sw];
    draft[a][b] = !draft[a][b];
    return repaint();
  }
  if (d.drop) { draft.jupiter[d.drop].splice(Number(d.i), 1); return repaint(); }
  if (d.add) return addToken(d.add);
  if (d.pick) { handTo = d.pick; R.handTo.value = d.pick; return; }
  if (d.reset) { draft[d.reset] = null; return repaint(); }
  if (d.save === 'params') {
    const r = await runTx('set_params', { params: readParams() }, { title: 'Set the ladder and route prices' });
    if (r?.ok) { settling.params = Date.now(); book.at = 0; }
    return;
  }
  if (d.save === 'controls') {
    const c = draft.controls;
    const r = await runTx('set_controls', { hyloMode: c.hyloMode, shortsPaused: c.shortsPaused, lendingPaused: c.lendingPaused, reserveCap: String(capOf()), redeemCap: String(redeemOf()) }, { title: 'Set the pool controls' });
    if (r?.ok) { settling.controls = Date.now(); book.at = 0; }
    return;
  }
  if (d.coverfrom) { coverFrom = d.coverfrom; return repaint(); }
  if (d.cover !== undefined) {
    const amount = String(inputOf('cover.amount').value).replace(/,/g, '').trim();
    const r = await runTx('cover_loss', { from: coverFrom, amount }, { title: 'Pay to lenders' });
    if (r?.ok) { inputOf('cover.amount').value = ''; book.at = 0; }
    return repaint();
  }
  if (d.save === 'rate') {
    const r = await runTx('set_borrow_rate', rateOf(), { title: 'Set the borrow rate' });
    if (r?.ok) { settling.rate = Date.now(); book.at = 0; }
    return;
  }
  if (d.save === 'jupiter' || d.save === 'keeper' || d.save === 'filler') {
    const key = d.save, value = key === 'jupiter' ? jupiterOf() : key === 'filler' ? fillerOf() : draft.keeper;
    const r = await adminCall('POST', '/api/admin/settings', { key, value });
    if (!r.ok) return void toast({ kind: 'bad', title: 'Not saved', body: r.message });
    toast({ title: 'Saved', body: key === 'jupiter' ? 'Deposits in other tokens follow the new settings from now on.' : `The ${key} follows the new settings from its next look.` });
    if (book.bots && key !== 'jupiter') book.bots.settings[key] = r.settings[key];
    // The backend tidies what it stores (a token the pool already takes is dropped), so show what it kept.
    const kept = r.settings[key];
    draft[key] = key === 'jupiter' ? { ...kept, shortTokens: kept.shortTokens.map(x => ({ ...x })), lendTokens: kept.lendTokens.map(x => ({ ...x })) } : { ...kept };
    settling[key] = Date.now(); book.at = 0;
    return refresh();
  }
  const act = d.act;

  if (act === 'signin' || act === 'book') { book.at = 0; return loadBook(); }
  if (act === 'signout') { signOut(); book = { log: null, txs: null, bots: null, at: 0, loading: false }; draft.keeper = draft.filler = null; return repaint(); }
  if (act === 'init') return runTx('init_pool', {}, { title: 'Create the xSOL pool' });
  if (act === 'accept') return runTx('accept_admin', {}, { title: 'Become the pool admin' });
  if (act === 'cancelhand') return runTx('propose_admin', { newAdmin: '' }, { title: 'Cancel the handover' });
  if (act === 'propose') {
    if (!handTo) return void toast({ kind: 'bad', title: 'Enter the next admin’s wallet address' });
    const r = await runTx('propose_admin', { newAdmin: handTo }, { title: 'Name the next admin' });
    if (r?.ok) { handTo = ''; R.handTo.value = ''; book.at = 0; }
  }
}
async function addToken(list) {
  const mint = R.addMint.value.trim(), symbol = R.addSym.value.trim();
  if (!mint || !symbol) return void toast({ kind: 'bad', title: 'Enter the token’s address and a short name' });
  if (draft.jupiter[list].some(t => t.mint === mint)) return void toast({ kind: 'bad', title: `${symbol} is already on that list` });
  const r = await adminCall('POST', '/api/admin/token', { mint });
  if (!r.ok) return void toast({ kind: 'bad', title: 'Not added', body: r.message });
  draft.jupiter[list].push({ symbol, mint, decimals: r.decimals, ...(r.token2022 ? { token2022: true } : {}) });
  R.addMint.value = ''; R.addSym.value = '';
  update(app.s);
}
