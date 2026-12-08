// Small SVG charts for Portfolio and Analytics: lines and stacked areas over time, dots over
// time, and plain bars. Same frame as the xSOL price chart (labels in HTML around the SVG, a
// hover line with one tooltip). Nothing outside this file draws them.
import { html, raw, setHTML, clock, clockS, day, dayTime, niceTicks } from './util.js';

const W = 800, H = 240;
const stamp = (span, unix) => (span <= 600 ? clockS(unix) : span <= 36 * 3600 ? clock(unix) : day(unix));

function frame(el) {
  if (el.__wired) return el.__parts;
  el.classList.add('chartbox');
  el.innerHTML = '<div class="plot"></div><div class="hit"><div class="vline" hidden></div><div class="tipbox num" hidden></div></div>';
  const [plot, hit] = el.children;
  const parts = { plot, hit, line: hit.children[0], tb: hit.children[1] };
  const move = e => el.__hover?.(e, parts);
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { parts.line.hidden = parts.tb.hidden = true; });
  el.__wired = true; el.__parts = parts;
  return parts;
}
function axes(k, Y, fmt, t0, t1) {
  const span = t1 - t0;
  const xl = [0, 1 / 3, 2 / 3, 1].map(f => ({ f, text: stamp(span, t0 + span * f) }));
  return html`<div class="num ylab" aria-hidden="true">${k.list.filter(v => v >= k.min).map(v => html`<span style="top:calc(${((Y(v) / H) * 100).toFixed(1)}% - 9px)">${fmt(v)}</span>`)}</div>
    <div class="num xlab" aria-hidden="true">${xl.map(x => html`<span style="left:${(x.f * 100).toFixed(1)}%;transform:translateX(${x.f === 0 ? '0' : x.f === 1 ? '-100%' : '-50%'})">${x.text}</span>`)}</div>`;
}
function placeTip(parts, xFrac, yFrac, text) {
  const { hit, line, tb } = parts, r = hit.getBoundingClientRect();
  line.hidden = tb.hidden = false;
  line.style.left = (xFrac * 100) + '%';
  tb.textContent = text;
  const half = tb.offsetWidth / 2, px = xFrac * r.width;
  tb.style.left = Math.max(half, Math.min(r.width - half, px)) + 'px';
  tb.style.top = Math.max(30, yFrac * r.height) + 'px';
}

// Axis tags, top to bottom, pushed apart so none covers another (18 px each).
function spread(tags, Y, el) {
  const gap = 18 / Math.max(120, (el.clientHeight || 260) - 20) * 100;
  const out = tags.map(g => ({ ...g, top: (Y(g.y) / H) * 100 })).sort((a, b) => a.top - b.top);
  for (let i = 1; i < out.length; i++) if (out[i].top - out[i - 1].top < gap) out[i].top = out[i - 1].top + gap;
  return out;
}

// rows: [{ t, v: [n, n, ...] }] in time order. series: [{ name, color }].
// stacked: areas on top of each other; otherwise one line per series.
// A value may be null: that line has a gap there. A series may set dash, width and step (holds
// each value until the next, as a level does).
// lines: [{ y, color, name, dash }] level lines drawn across, inside the scale, named at the left
// (the series ends at the right, where it would cross the names).
// tags: [{ y, color, text }] values marked on the price axis, as on a trading chart.
export function timeChart(el, { rows, series, stacked = false, fmt, label, empty = 'Nothing in this window yet', zero = true, lines = [], tags = [] }) {
  const parts = frame(el);
  if (rows.length < 2) { el.__hover = null; setHTML(parts.plot, html`<div class="empty">${empty}</div>`); return; }
  const t0 = rows[0].t, t1 = rows[rows.length - 1].t || t0 + 1;
  const fin = r => r.v.filter(Number.isFinite);
  const tops = rows.map(r => (stacked ? r.v.reduce((a, b) => a + b, 0) : Math.max(...fin(r)))).filter(Number.isFinite);
  const lows = rows.map(r => (stacked ? 0 : Math.min(...fin(r)))).filter(Number.isFinite);
  const ly = lines.map(l => l.y).filter(Number.isFinite);
  let lo = zero ? 0 : Math.min(...lows, ...ly), hi = Math.max(...tops, ...ly);
  if (!(hi > lo)) hi = lo + (Math.abs(lo) || 1) * 0.1;
  const k = niceTicks(lo, hi, 4), top = k.max + (k.max - k.min) * 0.04, bottom = k.min;
  const X = t => ((t - t0) / (t1 - t0 || 1)) * W, Y = v => H - ((v - bottom) / (top - bottom || 1)) * H;
  const grid = k.list.map(v => `M0 ${Y(v).toFixed(1)}H${W}`).join('');
  let paths = '';
  if (stacked) {
    const base = rows.map(() => 0);
    const layers = series.map((s, i) => {
      const lower = base.slice();
      rows.forEach((r, j) => { base[j] += r.v[i]; });
      const up = rows.map((r, j) => `${X(r.t).toFixed(1)} ${Y(base[j]).toFixed(1)}`);
      const down = rows.map((r, j) => `${X(r.t).toFixed(1)} ${Y(lower[j]).toFixed(1)}`).reverse();
      return `<path d="M${up.join('L')}L${down.join('L')}Z" fill="${s.color}" opacity=".85"></path>`;
    });
    paths = layers.join('');
  } else {
    paths = series.map((s, i) => {
      let d = '', on = false, x0 = null, x1 = 0;
      for (const r of rows) {
        const v = r.v[i];
        if (!Number.isFinite(v)) { on = false; continue; }
        d += on ? (s.step ? `H${X(r.t).toFixed(1)}V${Y(v).toFixed(1)}` : `L${X(r.t).toFixed(1)} ${Y(v).toFixed(1)}`) : `M${X(r.t).toFixed(1)} ${Y(v).toFixed(1)}`; on = true;
        x0 ??= X(r.t); x1 = X(r.t);
      }
      // `area` (an opacity) shades under one unbroken line, as the boards' charts do
      const under = d && s.area ? `<path d="${d}L${x1.toFixed(1)} ${H}L${x0.toFixed(1)} ${H}Z" fill="${s.color}" opacity="${s.area}"></path>` : '';
      return d ? `${under}<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 2.2}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''} stroke-linejoin="round" vector-effect="non-scaling-stroke"></path>` : '';
    }).join('');
  }
  const lv = lines.filter(l => Number.isFinite(l.y));
  const dashed = lv.map(l => `<path d="M0 ${Y(l.y).toFixed(1)}H${W}" stroke="${l.color}" stroke-width="1.5" stroke-dasharray="${l.dash ?? '6 5'}" fill="none" vector-effect="non-scaling-stroke"></path>`).join('');
  setHTML(parts.plot, html`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${label}">
      <path d="${grid}" stroke="#e9c3b8" stroke-width="1" fill="none" vector-effect="non-scaling-stroke"></path>${raw(dashed)}${raw(paths)}</svg>
    ${lv.length ? html`<div class="reflab left num" aria-hidden="true">${lv.map(l => html`<span style="top:calc(${((Y(l.y) / H) * 100).toFixed(1)}% - 18px);color:${l.color}">${l.name}</span>`)}</div>` : ''}${axes(k, Y, fmt, t0, t1)}
    ${tags.length ? html`<div class="ytags num" aria-hidden="true">${spread(tags.filter(g => Number.isFinite(g.y) && g.text), Y, el).map(g => html`<span style="top:calc(${g.top.toFixed(1)}% - 9px);background:${g.color};color:${g.fg ?? '#fff'}">${g.text}</span>`)}</div>` : ''}`);
  el.__hover = (e, p) => {
    const r = p.hit.getBoundingClientRect(), f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const t = t0 + (t1 - t0) * f;
    let best = rows[0];
    for (const row of rows) if (Math.abs(row.t - t) < Math.abs(best.t - t)) best = row;
    const sum = stacked ? best.v.reduce((a, b) => a + b, 0) : Math.max(...fin(best));
    const parts2 = series.map((s, i) => (Number.isFinite(best.v[i]) ? `${s.name} ${fmt(best.v[i])}` : null)).filter(Boolean);
    placeTip(p, (best.t - t0) / (t1 - t0 || 1), Y(sum) / H, `${dayTime(best.t)}  ${parts2.join(' · ')}`);
  };
}

// dots: [{ t, y, color, text }]. lines: [{ y, color, name }] drawn dashed across.
export function dotChart(el, { dots, lines = [], fmt, label, t0, t1, empty = 'No fills in this window' }) {
  const parts = frame(el);
  if (!dots.length) { el.__hover = null; setHTML(parts.plot, html`<div class="empty">${empty}</div>`); return; }
  t0 = Math.min(t0, ...dots.map(d => d.t)); t1 = Math.max(t1, ...dots.map(d => d.t), t0 + 60);
  const ys = [...dots.map(d => d.y), ...lines.map(l => l.y), 0];
  const k = niceTicks(Math.min(...ys), Math.max(...ys), 4), top = k.max + (k.max - k.min) * 0.04, bottom = k.min;
  const X = t => ((t - t0) / (t1 - t0 || 1)) * W, Y = v => H - ((v - bottom) / (top - bottom || 1)) * H;
  const grid = k.list.map(v => `M0 ${Y(v).toFixed(1)}H${W}`).join('');
  const dashed = lines.map(l => `<path d="M0 ${Y(l.y).toFixed(1)}H${W}" stroke="${l.color}" stroke-width="1.5" stroke-dasharray="6 5" fill="none" vector-effect="non-scaling-stroke"></path>`).join('');
  // Circles would stretch with the frame, so the dots are HTML on top of it.
  setHTML(parts.plot, html`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${label}">
      <path d="${grid}" stroke="#e9c3b8" stroke-width="1" fill="none" vector-effect="non-scaling-stroke"></path>${raw(dashed)}</svg>
    <div class="dots" aria-hidden="true">${dots.map(d => html`<i style="left:${((X(d.t) / W) * 100).toFixed(2)}%;top:${((Y(d.y) / H) * 100).toFixed(2)}%;background:${d.color}"></i>`)}</div>
    <div class="reflab num" aria-hidden="true">${lines.map(l => html`<span style="top:calc(${((Y(l.y) / H) * 100).toFixed(1)}% - 18px);color:${l.color}">${l.name}</span>`)}</div>
    ${axes(k, Y, fmt, t0, t1)}`);
  el.__hover = (e, p) => {
    const r = p.hit.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
    let best = null, bd = Infinity;
    for (const d of dots) { const dx = (X(d.t) / W - fx) * r.width, dy = (Y(d.y) / H - fy) * r.height, dd = dx * dx + dy * dy; if (dd < bd) { bd = dd; best = d; } }
    if (!best || bd > 900) { p.line.hidden = p.tb.hidden = true; return; }
    placeTip(p, X(best.t) / W, Y(best.y) / H, best.text);
  };
}

// bars: [{ name, parts: [{ v, color, fade?, dash? }], text }] left to right, stacked within a bar.
// A part with `dash` is the epoch still in progress: faded fill, dashed outline (research/01 §99).
export function barChart(el, { bars, fmt, label, empty = 'None' }) {
  const parts = frame(el);
  const total = b => b.parts.reduce((a, x) => a + x.v, 0);
  if (!bars.length || !bars.some(b => total(b) > 0)) { el.__hover = null; setHTML(parts.plot, html`<div class="empty">${empty}</div>`); return; }
  const k = niceTicks(0, Math.max(...bars.map(total)), 4), top = k.max, Y = v => H - (v / (top || 1)) * H;
  const n = bars.length, slot = W / n, bw = Math.max(2, Math.min(60, slot * 0.7));
  const grid = k.list.map(v => `M0 ${Y(v).toFixed(1)}H${W}`).join('');
  const rects = bars.map((b, i) => {
    let acc = 0;
    return b.parts.map(x => {
      const y0 = Y(acc), y1 = Y(acc + x.v); acc += x.v;
      if (!(x.v > 0)) return '';
      const stroke = x.dash ? ` stroke="${x.color}" stroke-width="1.25" stroke-dasharray="3 2" vector-effect="non-scaling-stroke"` : '';
      return `<rect x="${(i * slot + (slot - bw) / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, y0 - y1).toFixed(1)}" fill="${x.fade || x.color}"${stroke}></rect>`;
    }).join('');
  }).join('');
  const step = Math.ceil(n / 6);
  setHTML(parts.plot, html`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${label}">
      <path d="${grid}" stroke="#e9c3b8" stroke-width="1" fill="none" vector-effect="non-scaling-stroke"></path>${raw(rects)}</svg>
    <div class="num ylab" aria-hidden="true">${k.list.map(v => html`<span style="top:calc(${((Y(v) / H) * 100).toFixed(1)}% - 9px)">${fmt(v)}</span>`)}</div>
    <div class="num xlab" aria-hidden="true">${bars.map((b, i) => (i % step === 0 ? html`<span style="left:${(((i + 0.5) * slot) / W * 100).toFixed(1)}%;transform:translateX(-50%)">${b.name}</span>` : ''))}</div>`);
  el.__hover = (e, p) => {
    const r = p.hit.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n)));
    placeTip(p, (i + 0.5) / n, Y(total(bars[i])) / H, bars[i].text);
  };
}

// Bars above and below a zero line: one value a bar, `up` colour over zero and `down` under it.
export function signedBars(el, { bars, fmt, label, empty = 'None', up = '#0b6b30', down = '#a8201a' }) {
  const parts = frame(el);
  if (!bars.length || !bars.some(b => Math.abs(b.v) > 0.0001)) { el.__hover = null; setHTML(parts.plot, html`<div class="empty">${empty}</div>`); return; }
  const hi = Math.max(0, ...bars.map(b => b.v)), lo = Math.min(0, ...bars.map(b => b.v));
  const k = niceTicks(lo, hi > lo ? hi : lo + 1, 4), Y = v => H - ((v - k.min) / ((k.max - k.min) || 1)) * H, y0 = Y(0);
  const n = bars.length, slot = W / n, bw = Math.max(2, Math.min(60, slot * 0.7));
  const grid = k.list.map(v => `M0 ${Y(v).toFixed(1)}H${W}`).join('');
  const rects = bars.map((b, i) => {
    if (Math.abs(b.v) < 1e-9) return '';
    const y = Y(b.v), top = Math.min(y, y0), h = Math.max(1, Math.abs(y0 - y));
    return `<rect x="${(i * slot + (slot - bw) / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${b.v >= 0 ? up : down}"></rect>`;
  }).join('');
  const step = Math.ceil(n / 6);
  setHTML(parts.plot, html`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${label}">
      <path d="${grid}" stroke="#e9c3b8" stroke-width="1" fill="none" vector-effect="non-scaling-stroke"></path>
      <path d="M0 ${y0.toFixed(1)}H${W}" stroke="#1a1817" stroke-width="1.2" fill="none" vector-effect="non-scaling-stroke"></path>${raw(rects)}</svg>
    <div class="num ylab" aria-hidden="true">${k.list.map(v => html`<span style="top:calc(${((Y(v) / H) * 100).toFixed(1)}% - 9px)">${fmt(v)}</span>`)}</div>
    <div class="num xlab" aria-hidden="true">${bars.map((b, i) => (i % step === 0 ? html`<span style="left:${(((i + 0.5) * slot) / W * 100).toFixed(1)}%;transform:translateX(-50%)">${b.name}</span>` : ''))}</div>`);
  el.__hover = (e, p) => {
    const r = p.hit.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n)));
    placeTip(p, (i + 0.5) / n, Math.min(Y(bars[i].v), y0) / H, bars[i].text);
  };
}
