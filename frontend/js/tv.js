// Price charts drawn with TradingView's Lightweight Charts (research/01 §60). The library is
// vendored in frontend/vendor/ (v5.3.0, Apache-2.0, checked against npm's registry signature and
// sha512 on 8 Dec 2026); it makes no network calls. Its attribution logo stays on, as its
// licence's NOTICE asks.
//
// One line (with a soft area under it) per chart. `set(points)` takes [[ms, value], ...] in time
// order. When only the last, live point moves, the chart updates that point and keeps the reader's
// zoom and scroll; new history redraws the whole line and fits it to the box.
import { createChart, AreaSeries, CandlestickSeries, CrosshairMode, LineStyle } from '../vendor/lightweight-charts-5.3.0.js';
import { day, clock } from './util.js';

const INK = '#1a1817', MUTED = '#5e5552', GRID = '#e9c3b8';
const hexA = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };

export class TVLine {
  constructor(el, { color = '#0b6a73', fmt = v => v.toFixed(4), minMove = 0.0001, height = 260 } = {}) {
    const f0 = fmt;
    fmt = v => f0(Math.abs(v) < minMove / 2 ? 0 : v);          // no "-0.00" at the bottom of a scale
    this.el = el;
    el.style.height = height + 'px';
    el.style.position = 'relative';
    this.chart = createChart(el, {
      autoSize: true,
      layout: { background: { color: 'transparent' }, textColor: MUTED, fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 12 },
      grid: { vertLines: { visible: false }, horzLines: { color: GRID } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.08 } },
      // Ticks in the reader's local time, as the crosshair label: a day where the day changes, else hh:mm.
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, fixLeftEdge: true, fixRightEdge: true, tickMarkFormatter: (t, type) => (type <= 2 ? day(t) : clock(t)) },
      crosshair: { mode: CrosshairMode.Magnet, vertLine: { color: MUTED, style: LineStyle.Dashed, labelBackgroundColor: INK }, horzLine: { color: MUTED, style: LineStyle.Dashed, labelBackgroundColor: INK } },
      localization: { timeFormatter: t => `${day(t)}, ${clock(t)}`, priceFormatter: fmt },
      // The wheel scrolls the page, not the chart; drag, pinch and the axes still move and zoom it.
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: true, mouseWheel: false, pinch: true },
    });
    this.series = this.chart.addSeries(AreaSeries, {
      lineColor: color, lineWidth: 2, topColor: hexA(color, 0.22), bottomColor: hexA(color, 0.01),
      priceFormat: { type: 'custom', formatter: fmt, minMove },
      lastValueVisible: true, priceLineVisible: true, priceLineStyle: LineStyle.Dotted, priceLineColor: color,
      crosshairMarkerRadius: 4, crosshairMarkerBorderColor: '#fff1ec', crosshairMarkerBackgroundColor: color,
    });
    this.key = '';
    this.last = 0;
  }
  // points: [[ms, value], ...]; `live` (optional) is the latest [ms, value], drawn as the last point.
  // `tag` names what is drawn: a new tag (PnL to net value, say) always redraws.
  set(points, live = null, tag = '') {
    const rows = [];
    for (const [ms, v] of points) {
      if (!Number.isFinite(v)) continue;
      const t = Math.floor(ms / 1000);
      if (rows.length && t <= rows[rows.length - 1].time) { rows[rows.length - 1] = { time: rows[rows.length - 1].time, value: v }; continue; }
      rows.push({ time: t, value: v });
    }
    const key = `${tag}|${rows.length}:${rows[0]?.time}:${rows[rows.length - 1]?.time}`;
    if (key !== this.key) {
      const retag = !this.key.startsWith(tag + '|');
      this.key = key;
      this.series.setData(rows);
      this.last = rows[rows.length - 1]?.time ?? 0;
      // Fit only when the range starts somewhere new (a new range picked), not on each refresh.
      if (retag || rows[0]?.time !== this.first) { this.first = rows[0]?.time; this.chart.timeScale().fitContent(); }
    }
    if (live && Number.isFinite(live[1])) {
      const t = Math.max(this.last, Math.floor(live[0] / 1000));
      this.series.update({ time: t, value: live[1] });
      this.last = t;
    }
  }
  color(c) { if (c !== this.c) { this.c = c; this.series.applyOptions({ lineColor: c, topColor: hexA(c, 0.22), bottomColor: hexA(c, 0.01), priceLineColor: c, crosshairMarkerBackgroundColor: c }); } }
  destroy() { this.chart.remove(); }
}

// Candles (research/01 §61): the same history cut into buckets, each candle opening where the one
// before closed. The live price moves the last candle, or starts a new one when its bucket begins.
// `level(price, title)` draws one dashed line across the chart (the reader's break-even), or none.
const UP = '#0b6b30', DOWN = '#a8201a', LEVEL = '#8a6a12';
export class TVCandles extends TVLine {
  constructor(el, opts = {}) {
    super(el, opts);
    this.chart.removeSeries(this.series);
    const fmt = this.chart.options().localization.priceFormatter, minMove = opts.minMove ?? 0.0001;
    this.series = this.chart.addSeries(CandlestickSeries, {
      upColor: UP, downColor: DOWN, borderUpColor: UP, borderDownColor: DOWN, wickUpColor: UP, wickDownColor: DOWN,
      priceFormat: { type: 'custom', formatter: fmt, minMove },
      lastValueVisible: true, priceLineVisible: true, priceLineStyle: LineStyle.Dotted,
      // Keep the break-even on screen even when the price has been far from it all range.
      autoscaleInfoProvider: base => {
        const r = base(), p = this.linePrice;
        if (!r || !(p > 0)) return r;
        return { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, p), maxValue: Math.max(r.priceRange.maxValue, p) } };
      },
    });
    this.chart.applyOptions({ crosshair: { mode: CrosshairMode.Normal } });
    this.bars = [];
    this.line = null;
  }
  // points: [[ms, price], ...] in time order; step: seconds per candle; live: the latest [ms, price].
  set(points, live = null, tag = '', step = 3600) {
    const bars = [];
    for (const [ms, v] of points) {
      if (!Number.isFinite(v) || v <= 0) continue;
      const t = Math.floor(ms / 1000 / step) * step, b = bars[bars.length - 1];
      if (b && t < b.time) continue;
      if (b && t === b.time) { b.close = v; b.high = Math.max(b.high, v); b.low = Math.min(b.low, v); continue; }
      const open = b ? b.close : v;
      bars.push({ time: t, open, high: Math.max(open, v), low: Math.min(open, v), close: v });
    }
    const key = `${tag}|${step}|${bars.length}:${bars[0]?.time}:${bars[bars.length - 1]?.time}:${bars[bars.length - 1]?.close}`;
    if (key !== this.key) {
      const retag = !this.key.startsWith(`${tag}|${step}|`);
      this.key = key;
      this.bars = bars;
      this.series.setData(bars);
      if (retag || bars[0]?.time !== this.first) { this.first = bars[0]?.time; this.chart.timeScale().fitContent(); }
    }
    if (live && Number.isFinite(live[1]) && live[1] > 0) {
      const last = this.bars[this.bars.length - 1];
      const t = Math.max(last?.time ?? 0, Math.floor(live[0] / 1000 / step) * step), v = live[1];
      const bar = last && t === last.time
        ? { ...last, close: v, high: Math.max(last.high, v), low: Math.min(last.low, v) }
        : { time: t, open: last ? last.close : v, high: Math.max(last ? last.close : v, v), low: Math.min(last ? last.close : v, v), close: v };
      this.series.update(bar);
      if (last && t === last.time) this.bars[this.bars.length - 1] = bar; else this.bars.push(bar);
    }
  }
  level(price, title = '') {
    const want = Number.isFinite(price) && price > 0 ? `${price}|${title}` : '';
    if (want === this.levelKey) return;
    this.levelKey = want;
    this.linePrice = want ? price : null;
    if (this.line) { this.series.removePriceLine(this.line); this.line = null; }
    if (want) this.line = this.series.createPriceLine({ price, color: LEVEL, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title, axisLabelColor: LEVEL, axisLabelTextColor: '#fff' });
  }
  color() {}
}
