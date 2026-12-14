(() => {
'use strict';
/* --- api.js --- */
/**
 * API & Real-Time SSE Client for the Nifty 50 24-Factor Option Scanner Backend.
 */

async function fetchSnapshot() {
  const resp = await fetch('/api/snapshot', { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function fetchBacktest(seed = 2026, sessions = 5) {
  const resp = await fetch(`/api/backtest?seed=${seed}&sessions=${sessions}`, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function postControl(patch) {
  const resp = await fetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

async function exchangeOauthCode(payload) {
  const resp = await fetch('/api/oauth/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

async function openPaperTrade(lots, optionType = null, moneyness = null) {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'open', lots, option_type: optionType, moneyness }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

async function openStrategyTrade(lots, ticket = null) {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'open_strategy', lots, ticket }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

async function resetCircuitBreaker() {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'reset_breaker' }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

async function closePaperTrade(id) {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'close', id }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

function connectLiveStream(onMessage, onStatus) {
  let es = null;
  let retryTimer = null;

  function start() {
    if (es) es.close();
    onStatus('connecting');
    es = new EventSource('/api/stream');
    es.onopen = () => onStatus('live');
    es.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        onMessage(data);
      } catch (_) {
        // Ignore malformed frame
      }
    };
    es.onerror = () => {
      onStatus('reconnecting');
      es.close();
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          start();
        }, 2000);
      }
    };
  }

  start();
  return () => {
    if (retryTimer) clearTimeout(retryTimer);
    if (es) es.close();
  };
}

/* --- twin-navigation.js --- */
// A null end time follows the feed. A historical view stays on its candle as the buffer rolls.
const twinStamp = candle => (candle.date || '') + '|' + candle.timestamp;
function twinBound(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function twinView(ui, key) {
  ui.twinView ??= {};
  const view = ui.twinView[key] ??= { panOffset: 0, yScaleMult: 1, yPanPrice: 0 };
  if (!view.annotations) {
    Object.assign(view, { end: null, marks: [], annotations: new Map(), draft: null, contract: '' });
  }
  return view;
}

function twinEndIndex(candles, count, end) {
  if (!end) return candles.length;
  const next = candles.findIndex(c => twinStamp(c) > end);
  return Math.max(count, next < 0 ? candles.length : next);
}

function drawTwinAnnotations(ctx, vp, view, color) {
  // Each annotation belongs to the option contract and candle interval it was drawn on.
  const contract = vp.spec.contract + '|' + vp.tfMin;
  if (contract !== view.contract) {
    if (view.marks.length) view.annotations.set(view.contract, view.marks);
    else view.annotations.delete(view.contract);
    view.contract = contract;
    view.marks = view.annotations.get(contract) || [];
    view.draft = null;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(vp.padL, vp.padT, vp.plotW, vp.plotH);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.font = 'bold 11px monospace';
  ctx.textAlign = 'left';
  for (const mark of view.draft ? [...view.marks, view.draft] : view.marks) {
    const y1 = vp.yOf(mark.a.price), y2 = vp.yOf(mark.b.price);
    let x1 = vp.padL, x2 = vp.w - vp.padR;
    if (mark.tool !== 'level') {
      const i = vp.cs.findIndex(c => twinStamp(c) === mark.a.time);
      const j = vp.cs.findIndex(c => twinStamp(c) === mark.b.time);
      if (i < 0 || j < 0) continue;
      x1 = vp.xOfBar(i);
      x2 = vp.xOfBar(j);
    }
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    if (mark.tool === 'measure') {
      const diff = mark.b.price - mark.a.price;
      const label = (diff >= 0 ? '+' : '') + diff.toFixed(2) + ' pts (' + (100 * diff / mark.a.price).toFixed(2) + '%)';
      ctx.fillText(label, twinBound(x2, vp.padL, vp.w - vp.padR - ctx.measureText(label).width), twinBound(y2 - 5, vp.padT + 12, vp.h - vp.padB));
    } else if (mark.tool === 'level') {
      ctx.fillText('₹' + mark.a.price.toFixed(2), x1 + 5, y1 - 4);
    }
  }
  ctx.restore();
}

function bindTwinNavigation({
  ui, key, canvas, viewport, controls, redraw, setBars, resetBars, minBars, maxBars,
  inspect, clearHover, select, hitAt, chartConfig, saveConfig,
}) {
  const view = twinView(ui, key);
  function setEnd(end) {
    view.end = end;
    view.panOffset = 0;
    if (ui.twinSyncPan) {
      const other = twinView(ui, key === 'ce_atm' ? 'pe_atm' : 'ce_atm');
      other.end = end;
      other.panOffset = 0;
    }
  }
  const tool = controls.querySelector('select');
  const undo = controls.querySelector('[data-undo]');
  const pointers = new Map();
  let gesture;
  const local = e => {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  const bar = (vp, x) => twinBound(Math.round(vp.barFromX(x)), vp.startIdx, vp.endIdx - 1);
  const point = (vp, p) => ({
    time: twinStamp(vp.cs[bar(vp, p.x)]),
    price: Math.max(0.05, vp.priceFromY(twinBound(p.y, vp.padT, vp.h - vp.padB))),
  });
  function position(vp, count, start) {
    const end = twinBound(Math.round(start) + count, count, vp.total);
    setEnd(end === vp.total ? null : twinStamp(vp.cs[end - 1]));
  }
  function zoom(vp, anchor, x, bars) {
    const n = twinBound(Math.round(bars), minBars, maxBars);
    const count = Math.min(n, vp.total);
    const fraction = twinBound((x - vp.padL) / vp.plotW, 0, 1);
    position(vp, count, anchor + 0.5 - fraction * (count + vp.rightPadBars));
    setBars(n);
  }
  function reset() {
    setEnd(null);
    view.yScaleMult = 1;
    view.yPanPrice = 0;
    ui.twinMeasure = null;
    clearHover();
    resetBars();
  }
  controls.querySelector('[data-live]').addEventListener('click', reset);
  undo.addEventListener('click', () => { view.marks.pop(); redraw(); });
  tool.addEventListener('change', () => { view.draft = null; canvas.focus({ preventScroll: true }); redraw(); });
  canvas.addEventListener('wheel', e => {
    const vp = viewport();
    if (!vp) return;
    e.preventDefault();
    const p = local(e);
    if (p.x >= vp.w - vp.padR) {
      view.yScaleMult = twinBound(view.yScaleMult * (e.deltaY > 0 ? 1 / 1.15 : 1.15), 0.25, 5);
      redraw();
    } else {
      zoom(vp, vp.barFromX(p.x), p.x, vp.count * (e.deltaY > 0 ? 1.18 : 1 / 1.18));
    }
  }, { passive: false });
  canvas.addEventListener('dblclick', e => {
    e.preventDefault();
    const vp = viewport(), p = local(e);
    if (!vp) return;
    if (p.x >= vp.w - vp.padR) {
      view.yScaleMult = 1;
      view.yPanPrice = 0;
      redraw();
    } else if (p.y >= vp.h - vp.padB) resetBars();
    else if (tool.value === 'pan') reset();
  });
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 || pointers.size >= 2) return;
    const vp = viewport();
    if (!vp) return;
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    const p = local(e);
    pointers.set(e.pointerId, p);
    if (pointers.size === 2) {
      const [a, b] = pointers.values();
      view.draft = null;
      gesture = { mode: 'pinch', vp, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), anchor: vp.barFromX((a.x + b.x) / 2) };
      return;
    }
    let mode = e.shiftKey ? 'ruler' : tool.value;
    if (p.x >= vp.w - vp.padR) mode = 'scale';
    else if (p.y >= vp.h - vp.padB) mode = 'timeScale';
    const hit = mode === 'pan' ? hitAt(p) : null;
    if (hit?.kind === 'label' && ui.selectedChartObj?.chart === key && ui.selectedChartObj.id === hit.id) mode = 'label';
    gesture = { mode, vp, p, scale: view.yScaleMult, shift: view.yPanPrice, moved: false, contract: view.contract };
    ui.twinDrag = { key, mode: mode === 'scale' ? 'yscale' : mode === 'timeScale' ? 'xscale' : mode };
    if (ui.twinMeasure?.key === key) ui.twinMeasure = null;
    if (mode === 'label') {
      gesture.id = hit.id;
      gesture.offset = chartConfig().labelOffsets[hit.id] || { dx: 0, dy: 0 };
    } else if (mode === 'ruler') {
      const start = { idx: bar(vp, p.x), price: point(vp, p).price };
      ui.twinMeasure = { key, p1: start, p2: start };
    }
    if (['trend', 'level', 'measure'].includes(mode)) {
      const a = point(vp, p);
      view.draft = { tool: mode, a, b: a };
      redraw();
    }
  });
  canvas.addEventListener('pointermove', e => {
    const p = local(e);
    if (!pointers.has(e.pointerId)) {
      if (!pointers.size) inspect(p);
      return;
    }
    pointers.set(e.pointerId, p);
    if (!gesture) return;
    const { vp, mode } = gesture;
    if (mode === 'pinch') {
      const [a, b] = pointers.values();
      const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      zoom(vp, gesture.anchor, (a.x + b.x) / 2, vp.count * gesture.distance / distance);
      return;
    }
    const dx = p.x - gesture.p.x, dy = p.y - gesture.p.y;
    gesture.moved ||= Math.hypot(dx, dy) > 4;
    if (!gesture.moved) return;
    if (mode === 'timeScale' || mode === 'stretch') {
      // Drag right to spread candles apart. Use the initial viewport throughout
      // the gesture so repeated move events don't compound the zoom.
      const count = vp.count * Math.exp(-2 * dx / vp.plotW);
      if (mode === 'stretch') view.yScaleMult = twinBound(gesture.scale * Math.exp(-dy / 100), 0.25, 5);
      zoom(vp, vp.barFromX(gesture.p.x), gesture.p.x, count);
      return;
    }
    if (mode === 'scale') view.yScaleMult = twinBound(gesture.scale * Math.exp(-dy / 100), 0.25, 5);
    else if (mode === 'label') {
      chartConfig().labelOffsets[gesture.id] = {
        dx: Math.round(gesture.offset.dx + dx), dy: Math.round(gesture.offset.dy + dy),
      };
    } else if (mode === 'ruler' && ui.twinMeasure) {
      ui.twinMeasure.p2 = { idx: bar(vp, p.x), price: point(vp, p).price };
    } else if (mode === 'pan') {
      position(vp, vp.count, vp.startIdx - dx * vp.totalSlots / vp.plotW);
      view.yPanPrice = gesture.shift + dy * (vp.maxP - vp.minP) / vp.plotH;
    }
    else if (view.draft && mode !== 'level') view.draft.b = point(vp, p);
    redraw();
  });
  function release(e, cancelled) {
    if (!pointers.delete(e.pointerId)) return;
    const finished = gesture;
    if (ui.twinDrag?.key === key) ui.twinDrag = null;
    if (finished?.mode === 'label' && finished.moved) saveConfig();
    gesture = null;
    if (view.draft && !cancelled && finished?.contract === view.contract &&
        (finished.mode === 'level' || finished.moved)) {
      view.marks.push(view.draft);
    }
    view.draft = null;
    if (finished?.mode === 'pan' && !finished.moved && !cancelled) {
      const p = local(e);
      inspect(p);
      select(p);
    }
    redraw();
  }
  canvas.addEventListener('pointerup', e => release(e, false));
  canvas.addEventListener('pointercancel', e => release(e, true));
  canvas.addEventListener('lostpointercapture', e => release(e, true));
  canvas.addEventListener('pointerleave', () => { if (!pointers.size) { ui.twinHoverZone = null; clearHover(); } });
  canvas.addEventListener('keydown', e => {
    const vp = viewport();
    if (!vp || e.altKey) return;
    if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === 'z' && view.marks.length) {
        view.marks.pop();
        redraw();
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    switch (e.key) {
      case 'End': reset(); break;
      case 'Home': position(vp, vp.count, 0); redraw(); break;
      case 'ArrowLeft': case 'ArrowRight':
        position(vp, vp.count, vp.startIdx + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1));
        redraw(); break;
      case '+': case '=': case '-':
        zoom(vp, vp.startIdx + vp.count / 2, vp.xOfBar(vp.startIdx + vp.count / 2), vp.count * (e.key === '-' ? 1.25 : 0.8));
        break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  });
}

/* --- chart.js --- */
/**
 * High-DPI TradingView-Grade Interactive Canvas Chart Renderer for:
 *  1. NIFTY 50 Spot Chart with ON-CHART CE/PE ITM · ATM · OTM Signal Price Callouts
 *  2. Live CE / PE Option Premium Charts (ITM / ATM / OTM) with SL / T1 / T2 levels & Option-Native Signals
 *  3. TradingView Styles (Candles, Heikin-Ashi, Hollow Candles, Line/Area) + Volume Overlay
 *  4. Interactive Drawing Engine (Trendline, Horizontal S/R, Fibonacci Retracement, Measure Ruler, Long/Short R:R Boxes, Magnet OHLC Snap)
 *  5. Synchronized Crosshair with Right Price-Axis Badge, Bottom Time-Axis Pill, Live Bar Countdown & Y-Axis Manual Scaling
 *  6. Lower Sub-Chart (Composite Score / RSI+ADX / Intraday ΔOI Flow) & OI Wall / Backtest Equity Charts
 */

const CHART_LOT_SIZE = 65;

// CanvasRenderingContext2D.roundRect is missing on Firefox < 112 / Safari < 16 -> polyfill so charts never throw
if (typeof CanvasRenderingContext2D !== 'undefined' && !CanvasRenderingContext2D.prototype.roundRect) {
  CanvasRenderingContext2D.prototype.roundRect = function roundRectPolyfill(x, y, w, h, r) {
    const rad = Math.max(0, Math.min(typeof r === 'number' ? r : 0, Math.abs(w) / 2, Math.abs(h) / 2));
    this.moveTo(x + rad, y);
    this.arcTo(x + w, y, x + w, y + h, rad);
    this.arcTo(x + w, y + h, x, y + h, rad);
    this.arcTo(x, y + h, x, y, rad);
    this.arcTo(x, y, x + w, y, rad);
    this.closePath();
    return this;
  };
}

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  const g = (k, fb) => (cs.getPropertyValue(k) || '').trim() || fb;
  return {
    bg: g('--surface-2', '#171d26'),
    surface: g('--surface', '#121720'),
    fg: g('--fg', '#eef2f6'),
    muted: g('--fg-muted', '#8f9db2'),
    border: g('--border', '#293241'),
    borderStrong: g('--border-strong', '#3b485e'),
    accent: g('--accent', '#3b9eff'),
    bull: g('--bull', '#24ba74'),
    bear: g('--bear', '#e83e49'),
    warn: g('--warn', '#f5a623'),
    teal: g('--teal', '#29b8a8'),
  };
}

function prepCanvas(canvas) {
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(200, Math.floor(rect.width));
  const h = Math.max(100, Math.floor(rect.height));
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineWidth = 1; // baseline stroke (scaled by the Customize › Chart line width setting)
  return { ctx, w, h };
}

function emaSeries(closes, p) {
  if (!closes.length) return [];
  const k = 2 / (p + 1);
  const out = [closes[0]];
  for (let i = 1; i < closes.length; i++) out.push(closes[i] * k + out[i - 1] * (1 - k));
  return out;
}

const TF_OPTIONS = [1, 3, 5, 15, 30, 60];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function fmtTf(tf) {
  const n = Number(tf) || 5;
  return n === 60 ? '1h' : `${n}m`;
}

function fmtDateShort(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return String(iso || '');
  return `${m[3]} ${MONTHS_SHORT[Number(m[2]) - 1] || 'Dec'}`;
}

function fmtDateFull(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return String(iso || '');
  return `${m[3]} ${MONTHS_SHORT[Number(m[2]) - 1] || 'Dec'} ${m[1]}`;
}

function fmtDateDow(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return String(iso || '');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return `${DOW_SHORT[d.getUTCDay()]}, ${fmtDateFull(iso)}`;
}

function hhmmToMins(ts) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(ts || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
}

function nseBucketHHMM(mins, tfMin) {
  const tf = Math.max(1, Number(tfMin) || 5);
  const openM = 9 * 60 + 15;
  const b = mins >= openM ? openM + Math.floor((mins - openM) / tf) * tf : Math.floor(Math.max(0, mins) / tf) * tf;
  return `${String(Math.floor(b / 60) % 24).padStart(2, '0')}:${String(b % 60).padStart(2, '0')}`;
}

function getChartTf(data, ui, target) {
  const baseTf = Number((data && data.timeframe_min) || 5);
  if (!ui || ui.syncTf !== false) return baseTf;
  return Number(ui.chartTfs && ui.chartTfs[target]) || baseTf;
}

function countdownForTf(data, tfMin) {
  if (data && data.playing === false) return 'PAUSED';
  const tfSec = Math.max(1, Number(tfMin) || 5) * 60;
  const istSec = Math.floor(Date.now() / 1000) + 330 * 60;
  const sinceOpen = istSec - (9 * 3600 + 15 * 60);
  const rem = tfSec - (((sinceOpen % tfSec) + tfSec) % tfSec);
  return `${String(Math.floor(rem / 60)).padStart(2, '0')}:${String(rem % 60).padStart(2, '0')}`;
}

function normCdf(x) {
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sgn = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.sqrt(2);
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-ax * ax);
  return 0.5 * (1 + sgn * y);
}

function bsPriceJs(S, K, T, sigma, optType) {
  if (T <= 1e-5 || sigma <= 1e-4) return Math.max(0.05, optType === 'CE' ? S - K : K - S);
  const r = 0.066, sqT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqT);
  const d2 = d1 - sigma * sqT;
  const px = optType === 'CE'
    ? S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2)
    : K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
  return Math.max(0.05, px);
}

function calcRsiSimple(closes, period = 14) {
  if (!closes.length) return [];
  const out = [50];
  let ag = 0, al = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = Math.max(0, d), l = Math.max(0, -d);
    ag = i <= period ? (ag * (i - 1) + g) / i : (ag * (period - 1) + g) / period;
    al = i <= period ? (al * (i - 1) + l) / i : (al * (period - 1) + l) / period;
    out.push(al < 1e-6 ? 85 : 100 - 100 / (1 + ag / al));
  }
  return out;
}

function calcSupertrendSimple(candles, mult = 3.0, period = 10) {
  const p = Math.max(2, Math.round(period) || 10);
  const m = Math.max(0.5, Number(mult) || 3.0);
  const st = [], dirs = [];
  let prevUpper = 0, prevLower = 0, dir = 1, atr = 25;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i], pc = i > 0 ? candles[i - 1].close : c.open;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    atr = i === 0 ? Math.max(tr, 8) : (atr * (p - 1) + tr) / p;
    const hl2 = (c.high + c.low) / 2;
    let up = hl2 + m * atr, dn = hl2 - m * atr;
    if (i > 0) {
      if (dn < prevLower && pc > prevLower) dn = prevLower;
      if (up > prevUpper && pc < prevUpper) up = prevUpper;
      if (dir === 1 && c.close < prevLower) dir = -1;
      else if (dir === -1 && c.close > prevUpper) dir = 1;
    }
    prevUpper = up; prevLower = dn;
    dirs.push(dir); st.push(dir === 1 ? dn : up);
  }
  return { st, dirs };
}

const CHART_CFG_STORAGE_KEY = 'nifty_chart_cfg_v1';

function makeDefaultChartCfg() {
  return {
    scaleMode: 'regular',      // 'regular' | 'percent' | 'log'
    upColor: '',
    downColor: '',
    showWicks: true,
    showBorders: true,
    bodyWidthPct: 66,
    rightMarginBars: 4,
    showBb: false,
    bbPeriod: 20,
    bbStd: 2.0,
    bbColor: '#a855f7',
    showVpvr: false,
    vpvrBins: 18,
    vpvrWidthPct: 18,
    pocColor: '#eab308',
    showOrb: false,
    orbColor: '#06b6d4',
    vwapBandMult: 1.0,
    vwapColor: '',
    ema1Period: 9,
    ema2Period: 21,
    ema3Period: 50,
    ema1Color: '',
    ema2Color: '',
    ema3Color: '',
    stPeriod: 10,
    stMult: 3.0,
    textSelectMode: false,
    showIndTags: true,
    fontScale: 1.0,
    calloutMode: 'auto',
    badgeOpacity: 0.94,
    showWatermark: true,
    watermarkOpacity: 0.055,
    gridMode: 'both',
    gridOpacity: 0.45,
    crosshairStyle: 'dashed',
    showSessionBreaks: true,
    lineStyles: {},
    labelStyles: {},
    labelOffsets: {},
    hiddenItems: {},
  };
}

function ensureChartCfg(ui) {
  if (!ui) return makeDefaultChartCfg();
  if (!ui.chartCfg || typeof ui.chartCfg !== 'object') {
    ui.chartCfg = makeDefaultChartCfg();
  } else {
    const def = makeDefaultChartCfg();
    for (const k of Object.keys(def)) {
      if (ui.chartCfg[k] === undefined) ui.chartCfg[k] = def[k];
    }
    for (const mapKey of ['lineStyles', 'labelStyles', 'labelOffsets', 'hiddenItems']) {
      if (!ui.chartCfg[mapKey] || typeof ui.chartCfg[mapKey] !== 'object') ui.chartCfg[mapKey] = {};
    }
  }
  return ui.chartCfg;
}

function calcBollingerBands(closes, period = 20, mult = 2.0) {
  const n = closes.length;
  const p = Math.max(2, Math.round(period) || 20);
  const m = Math.max(0.25, Number(mult) || 2.0);
  const mid = new Array(n).fill(0);
  const upper = new Array(n).fill(0);
  const lower = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const s = Math.max(0, i - p + 1);
    const cnt = i - s + 1;
    let sum = 0;
    for (let j = s; j <= i; j++) sum += closes[j];
    const mean = sum / cnt;
    let vSum = 0;
    for (let j = s; j <= i; j++) { const d = closes[j] - mean; vSum += d * d; }
    const sd = Math.sqrt(vSum / cnt);
    mid[i] = mean;
    upper[i] = mean + m * sd;
    lower[i] = mean - m * sd;
  }
  return { mid, upper, lower };
}

function calcVolumeProfile(candles, startIdx, endIdx, bins = 18) {
  const s = Math.max(0, startIdx || 0);
  const e = Math.min(candles.length, endIdx || candles.length);
  const nb = Math.max(6, Math.min(48, Math.round(bins) || 18));
  if (e <= s) return null;
  let lo = Infinity, hi = -Infinity;
  for (let i = s; i < e; i++) {
    if (candles[i].low < lo) lo = candles[i].low;
    if (candles[i].high > hi) hi = candles[i].high;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return null;
  const step = (hi - lo) / nb;
  const rows = Array.from({ length: nb }, (_, idx) => ({
    low: lo + idx * step,
    high: lo + (idx + 1) * step,
    mid: lo + (idx + 0.5) * step,
    vol: 0,
    bullVol: 0,
    bearVol: 0,
  }));
  let totalVol = 0;
  for (let i = s; i < e; i++) {
    const c = candles[i];
    const v = Math.max(c.volume || 1, 1);
    const up = c.close >= c.open;
    const b0 = Math.max(0, Math.min(nb - 1, Math.floor((c.low - lo) / step)));
    const b1 = Math.max(b0, Math.min(nb - 1, Math.floor((c.high - lo) / step)));
    const share = v / (b1 - b0 + 1);
    for (let b = b0; b <= b1; b++) {
      rows[b].vol += share;
      if (up) rows[b].bullVol += share;
      else rows[b].bearVol += share;
    }
    totalVol += v;
  }
  let pocIdx = 0;
  let maxVol = 0;
  for (let b = 0; b < nb; b++) {
    if (rows[b].vol > maxVol) { maxVol = rows[b].vol; pocIdx = b; }
  }
  // 70% Value Area expansion around POC
  let vaLo = pocIdx, vaHi = pocIdx, accVol = rows[pocIdx].vol;
  const targetVol = totalVol * 0.70;
  while (accVol < targetVol && (vaLo > 0 || vaHi < nb - 1)) {
    const downV = vaLo > 0 ? rows[vaLo - 1].vol : -1;
    const upV = vaHi < nb - 1 ? rows[vaHi + 1].vol : -1;
    if (upV >= downV && vaHi < nb - 1) { vaHi++; accVol += rows[vaHi].vol; }
    else if (vaLo > 0) { vaLo--; accVol += rows[vaLo].vol; }
    else break;
  }
  return {
    rows,
    maxVol: Math.max(maxVol, 1),
    pocPrice: rows[pocIdx].mid,
    vahPrice: rows[vaHi].high,
    valPrice: rows[vaLo].low,
  };
}

function calcSessionOrb(candles) {
  if (!candles || !candles.length) return null;
  let sessStart = 0;
  for (let i = 1; i < candles.length; i++) {
    const cd = candles[i].date, pd = candles[i - 1].date;
    if ((cd && pd && cd !== pd) || hhmmToMins(candles[i].timestamp) < hhmmToMins(candles[i - 1].timestamp)) {
      sessStart = i;
    }
  }
  const openMins = hhmmToMins(candles[sessStart].timestamp);
  const orbCut = (openMins >= 0 ? openMins : 9 * 60 + 15) + 15;
  let orbHigh = -Infinity, orbLow = Infinity, sessHigh = -Infinity, sessLow = Infinity, orbEndIdx = sessStart;
  for (let i = sessStart; i < candles.length; i++) {
    const c = candles[i];
    const m = hhmmToMins(c.timestamp);
    if (i === sessStart || (m >= 0 && m < orbCut)) {
      if (c.high > orbHigh) orbHigh = c.high;
      if (c.low < orbLow) orbLow = c.low;
      orbEndIdx = i;
    }
    if (c.high > sessHigh) sessHigh = c.high;
    if (c.low < sessLow) sessLow = c.low;
  }
  if (!Number.isFinite(orbHigh) || !Number.isFinite(orbLow)) return null;
  return { sessStartIdx: sessStart, orbEndIdx, orbHigh, orbLow, sessHigh, sessLow };
}

function dashArrayFor(style) {
  if (Array.isArray(style)) return style;
  if (style === 'dashed') return [6, 4];
  if (style === 'dotted') return [2, 3];
  return [];
}

function resolveLineCfg(cfg, styleKey, fallbackColor, fallbackWidth = 1.5, fallbackDash = 'solid') {
  const ov = (cfg.lineStyles && cfg.lineStyles[styleKey]) || {};
  return {
    color: ov.color || fallbackColor,
    width: Math.max(0.8, Math.min(5, Number(ov.width) || fallbackWidth)),
    dashName: ov.dash || fallbackDash,
    dash: dashArrayFor(ov.dash || fallbackDash),
  };
}

function resolveLabelCfg(cfg, id, categoryKey, fallbackColor) {
  const catOv = (categoryKey && cfg.labelStyles && cfg.labelStyles[categoryKey]) || {};
  const idOv = (cfg.labelStyles && cfg.labelStyles[id]) || {};
  const off = (cfg.labelOffsets && cfg.labelOffsets[id]) || { dx: 0, dy: 0 };
  const hidden = Boolean((cfg.hiddenItems && cfg.hiddenItems[id]) || (categoryKey && cfg.hiddenItems && cfg.hiddenItems[categoryKey]));
  return {
    hidden,
    color: idOv.color || catOv.color || fallbackColor,
    scale: Math.max(0.65, Math.min(1.85, (Number(idOv.scale || catOv.scale) || 1.0) * (Number(cfg.fontScale) || 1.0))),
    rawScale: Number(idOv.scale || catOv.scale) || 1.0,
    customText: idOv.customText !== undefined ? idOv.customText : '',
    dx: Number(off.dx) || 0,
    dy: Number(off.dy) || 0,
  };
}

function ensureScene(ui, chartKey) {
  if (!ui) return { items: [], domLabels: [] };
  if (!ui.chartScene || typeof ui.chartScene !== 'object') ui.chartScene = {};
  ui.chartScene[chartKey] = { items: [], domLabels: [] };
  return ui.chartScene[chartKey];
}

function distToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTestChartScene(scene, px, py) {
  if (!scene || !Array.isArray(scene.items)) return null;
  const items = scene.items;
  // Pass 1: Top-most text / callout labels & drawing boxes
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.rect) {
      const pad = it.hitPad ?? 3;
      if (px >= it.rect.x - pad && px <= it.rect.x + it.rect.w + pad && py >= it.rect.y - pad && py <= it.rect.y + it.rect.h + pad) {
        if (Array.isArray(it.handles)) {
          for (const h of it.handles) {
            if (Math.hypot(px - h.x, py - h.y) <= 9) return { ...it, activeHandle: h.name };
          }
        }
        return it;
      }
    }
  }
  // Pass 2: Drawing segments & endpoint handles
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'drawing') continue;
    if (Array.isArray(it.handles)) {
      for (const h of it.handles) {
        if (Math.hypot(px - h.x, py - h.y) <= 9) return { ...it, activeHandle: h.name };
      }
    }
    if (Array.isArray(it.segments)) {
      for (const [x1, y1, x2, y2] of it.segments) {
        if (distToSeg(px, py, x1, y1, x2, y2) <= 6.5) return it;
      }
    }
  }
  // Pass 3: Indicator & reference horizontal lines + polylines
  let best = null;
  let bestD = 6.8;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.hline) {
      if (px >= it.hline.x1 && px <= it.hline.x2) {
        const d = Math.abs(py - it.hline.y);
        if (d < bestD) { bestD = d; best = it; }
      }
    } else if (Array.isArray(it.points) && it.points.length >= 2) {
      for (let j = 1; j < it.points.length; j++) {
        const p0 = it.points[j - 1], p1 = it.points[j];
        if (!p0 || !p1) continue;
        const d = distToSeg(px, py, p0[0], p0[1], p1[0], p1[1]);
        if (d < bestD) { bestD = d; best = it; }
      }
    }
  }
  return best;
}

function drawSceneSelectionOverlay(ctx, vp, col, scene, ui, chartKey) {
  if (!scene || !ui) return;
  const targets = [];
  if (ui.hoveredChartObj && ui.hoveredChartObj.chart === chartKey) {
    const hIt = scene.items.find(x => x.id === ui.hoveredChartObj.id);
    if (hIt) targets.push({ item: hIt, selected: false });
  }
  if (ui.selectedChartObj && ui.selectedChartObj.chart === chartKey) {
    const sIt = scene.items.find(x => x.id === ui.selectedChartObj.id);
    if (sIt) targets.push({ item: sIt, selected: true });
  }
  if (!targets.length) return;

  ctx.save();
  for (const { item, selected } of targets) {
    const clr = item.color || col.accent;
    if (item.points && item.points.length >= 2) {
      ctx.save();
      ctx.strokeStyle = clr;
      ctx.globalAlpha = selected ? 0.35 : 0.22;
      ctx.lineWidth = (item.width || 1.6) + (selected ? 4 : 2.5);
      ctx.beginPath();
      item.points.forEach((pt, idx) => { idx === 0 ? ctx.moveTo(pt[0], pt[1]) : ctx.lineTo(pt[0], pt[1]); });
      ctx.stroke();
      ctx.globalAlpha = 1;
      const step = Math.max(1, Math.floor(item.points.length / 7));
      for (let k = 0; k < item.points.length; k += step) {
        const [nx, ny] = item.points[k];
        if (nx < vp.padL || nx > vp.w - vp.padR) continue;
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = clr;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(nx, ny, selected ? 4 : 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    } else if (item.hline) {
      const { x1, x2, y } = item.hline;
      ctx.save();
      ctx.strokeStyle = clr;
      ctx.globalAlpha = selected ? 0.34 : 0.2;
      ctx.lineWidth = 5;
      ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();
      ctx.globalAlpha = 1;
      for (let k = 0; k <= 4; k++) {
        const nx = x1 + ((x2 - x1) * (k + 0.5)) / 5;
        ctx.fillStyle = '#ffffff'; ctx.strokeStyle = clr; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(nx, y, selected ? 4 : 3, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      ctx.restore();
    }
    if (item.rect) {
      const { x, y, w, h } = item.rect;
      ctx.save();
      ctx.strokeStyle = selected ? col.accent : clr;
      ctx.lineWidth = selected ? 1.8 : 1.25;
      ctx.setLineDash(selected ? [4, 2] : [3, 3]);
      ctx.strokeRect(x - 2, y - 2, w + 4, h + 4);
      ctx.setLineDash([]);
      if (selected) {
        for (const [cx, cy] of [[x - 2, y - 2], [x + w + 2, y - 2], [x - 2, y + h + 2], [x + w + 2, y + h + 2]]) {
          ctx.fillStyle = '#ffffff';
          ctx.strokeStyle = col.accent;
          ctx.lineWidth = 1.6;
          ctx.fillRect(cx - 2.5, cy - 2.5, 5, 5);
          ctx.strokeRect(cx - 2.5, cy - 2.5, 5, 5);
        }
      }
      ctx.restore();
    }
    if (selected && Array.isArray(item.handles)) {
      for (const hnd of item.handles) {
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = col.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(hnd.x, hnd.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
  }
  ctx.restore();
}

function syncDomTextLayer(layerEl, scene, ui, chartKey = 'main') {
  if (!layerEl) return;
  const cfg = ensureChartCfg(ui);
  if (!cfg.textSelectMode || !scene || !Array.isArray(scene.domLabels)) {
    layerEl.classList.add('hidden');
    if (layerEl.childElementCount) layerEl.innerHTML = '';
    return;
  }
  layerEl.classList.remove('hidden');
  if (typeof window !== 'undefined' && window.getSelection) {
    const curSel = window.getSelection();
    if (curSel && String(curSel.toString() || '').trim() && curSel.anchorNode && layerEl.contains(curSel.anchorNode)) {
      return;
    }
  }
  const existing = new Map();
  for (const ch of [...layerEl.children]) {
    if (ch.dataset && ch.dataset.sceneId) existing.set(ch.dataset.sceneId, ch);
  }
  const seen = new Set();
  for (const d of scene.domLabels) {
    seen.add(d.id);
    let el = existing.get(d.id);
    if (!el) {
      el = document.createElement('span');
      el.className = 'chart-dom-label';
      el.dataset.sceneChart = chartKey;
      el.dataset.sceneId = d.id;
      el.title = 'Drag cursor across text to highlight & copy, or click to customize';
      layerEl.appendChild(el);
    }
    const sel = ui.selectedChartObj && ui.selectedChartObj.chart === chartKey && ui.selectedChartObj.id === d.id;
    el.style.left = `${Math.round(d.x)}px`;
    el.style.top = `${Math.round(d.y)}px`;
    el.style.background = d.bg || 'rgba(15, 23, 42, 0.90)';
    el.style.border = sel ? '2px solid #ffffff' : `1px solid ${d.color || 'var(--accent)'}`;
    const nextTxt = String(d.text ?? '');
    if (el.textContent !== nextTxt) el.textContent = nextTxt;
  }
  for (const [id, el] of existing) {
    if (!seen.has(id)) el.remove();
  }
}

function getSpotSeriesForTf(data, tfMin) {
  if (!data || !data.candles || !data.candles.length) return { candles: [], meta: [] };
  const tf = Math.max(1, Number(tfMin) || 5);
  const sDate = data.stream_date || '';
  if (tf === Number(data.timeframe_min || 5)) {
    return {
      candles: data.candles.map(c => ({ ...c, date: c.date || sDate })),
      meta: data.bar_meta || [],
    };
  }
  const src1m = Array.isArray(data.base_candles_1m) && data.base_candles_1m.length
    ? data.base_candles_1m.map(r => ({ date: r[0] || sDate, timestamp: r[1], open: Number(r[2]), high: Number(r[3]), low: Number(r[4]), close: Number(r[5]), volume: Number(r[6] || 0) }))
    : data.candles.map(c => ({ ...c, date: c.date || sDate }));
  const out = [];
  let curKey = '';
  for (const c of src1m) {
    const bts = nseBucketHHMM(hhmmToMins(c.timestamp), tf);
    const bk = `${c.date || sDate}|${bts}`;
    if (out.length && curKey === bk) {
      const last = out[out.length - 1];
      last.high = Number(Math.max(last.high, c.high).toFixed(2));
      last.low = Number(Math.min(last.low, c.low).toFixed(2));
      last.close = c.close;
      last.volume += c.volume;
    } else {
      curKey = bk;
      out.push({ date: c.date || sDate, timestamp: bts, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
    }
  }
  const candles = out.slice(-130);
  const closes = candles.map(c => c.close);
  const { vwap } = vwapStdSeries(candles, 10);
  const stObj = calcSupertrendSimple(candles, 3.0);
  const rsiArr = calcRsiSimple(closes, 14);
  const sigByBucket = {};
  for (const s of (data.signals_log || [])) {
    const bts = nseBucketHHMM(hhmmToMins(s.time), tf);
    const k = `${s.date || sDate}|${bts}`;
    if (!sigByBucket[k]) sigByBucket[k] = s;
  }
  const ev = data.evaluation || {};
  const ceLiveIv = Number(data.live_moneyness?.ce?.atm?.iv || data.india_vix || 15);
  const peLiveIv = Number(data.live_moneyness?.pe?.atm?.iv || data.india_vix || 15.4);
  const atmLiveIv = Number(((ceLiveIv + peLiveIv) / 2).toFixed(2));
  const atmPath = synthesizeAnchoredIvPath(candles, atmLiveIv, null);
  const cePath = synthesizeAnchoredIvPath(candles, ceLiveIv, 'CE');
  const pePath = synthesizeAnchoredIvPath(candles, peLiveIv, 'PE');
  let sessOpenIv = atmPath[0] || atmLiveIv;
  let prevD = '';
  const meta = candles.map((c, i) => {
    const cDate = c.date || sDate;
    if (i === 0 || (prevD && cDate !== prevD)) sessOpenIv = atmPath[i] || atmLiveIv;
    const sameD = i > 0 && prevD === cDate;
    prevD = cDate;
    const sg = sigByBucket[`${cDate}|${c.timestamp}`];
    const r = rsiArr[i] || 50, sdir = stObj.dirs[i] || 1, vw = vwap[i] || c.close;
    const sc = sg ? sg.score : (i === candles.length - 1 && Number.isFinite(ev.composite_score) ? ev.composite_score : Math.max(-95, Math.min(95, (r - 50) * 1.4 + (c.close >= vw ? 14 : -14) + (sdir === 1 ? 15 : -15))));
    const aIv = atmPath[i] || atmLiveIv;
    const pIv = sameD ? (atmPath[i - 1] || aIv) : aIv;
    return {
      vwap: vw, supertrend: stObj.st[i] || c.close, supertrend_dir: sdir,
      score: Number(sc.toFixed(1)), rsi: r, adx: 20 + Math.min(35, Math.abs(r - 50) * 0.9),
      net_oi_l: Number((sc * 0.4).toFixed(1)),
      atm_iv: aIv, ce_iv: cePath[i] || ceLiveIv, pe_iv: pePath[i] || peLiveIv,
      india_vix: Number(((Number(data.india_vix || atmLiveIv)) + (aIv - atmLiveIv) * 0.85).toFixed(2)),
      iv_chg: Number((aIv - pIv).toFixed(2)),
      iv_sess_chg: Number((aIv - sessOpenIv).toFixed(2)),
      signal: sg ? sg.signal : null, option_prices: sg ? sg.option_prices : null,
    };
  });
  return { candles, meta };
}

function solveIvJs(marketPrice, spot, strike, tYears, optType) {
  const t = Math.max(tYears, 1e-4);
  const intr = optType === 'CE' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  if (!Number.isFinite(marketPrice) || marketPrice <= intr + 0.05) return 0.14;
  let lo = 0.04, hi = 1.8;
  for (let i = 0; i < 28; i++) {
    const mid = 0.5 * (lo + hi);
    if (bsPriceJs(spot, strike, t, mid, optType) > marketPrice) hi = mid;
    else lo = mid;
  }
  return 0.5 * (lo + hi);
}

function synthesizeAnchoredIvPath(candles, targetIv, optType = null, baseSeries = null) {
  const n = candles ? candles.length : 0;
  if (!n) return [];
  const tgt = Math.max(6, Math.min(95, Number(targetIv) || 15.0));
  if (n === 1) return [Number(tgt.toFixed(2))];
  const ranges = candles.map(c => (Math.max(c.high, c.low) - Math.min(c.high, c.low)) / Math.max(Math.abs(c.close || 1), 1));
  const vols = candles.map(c => Math.max(1, Number(c.volume || 0)));
  const avgRng = ranges.reduce((a, b) => a + b, 0) / n || 0.0025;
  const avgVol = vols.reduce((a, b) => a + b, 0) / n || 1;
  const raw = [];
  let ema = 0;
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const baseV = (Array.isArray(baseSeries) && i < baseSeries.length && Number.isFinite(Number(baseSeries[i]))) ? Number(baseSeries[i]) : null;
    const relR = ranges[i] / Math.max(avgRng, 1e-5);
    const relV = vols[i] / Math.max(avgVol, 1);
    const ret = (c.close - c.open) / Math.max(Math.abs(c.open || 1), 1);
    const rngImp = Math.max(-0.55, Math.min(1.85, (relR - 0.92) * 0.58 + (relV - 1.0) * 0.24));
    let skewImp;
    if (optType === 'CE') skewImp = ret > 0 ? Math.min(0.95, ret * 145) : Math.max(-0.4, ret * 55);
    else if (optType === 'PE') skewImp = Math.max(-0.35, Math.min(1.25, -ret * 180));
    else skewImp = Math.max(-0.3, Math.min(1.05, -ret * 120 + Math.abs(ret) * 48));
    const imp = rngImp + skewImp;
    ema = i === 0 ? imp : ema * 0.62 + imp * 0.38;
    raw.push(baseV != null ? (baseV + ema * 0.42) : (tgt + ema * 0.95));
  }
  const shift = tgt - raw[n - 1];
  return raw.map(v => Number(Math.max(6, Math.min(95, v + shift)).toFixed(2)));
}

function computeIvSeries(candles, meta, optSpec = null, data = null) {
  const n = candles ? candles.length : 0;
  if (!n) {
    return {
      isOpt: Boolean(optSpec), iv: [], ceIv: [], peIv: [], d1: [], d3: [], d3Pct: [],
      sessOpen: 15, sessChg: [], sessChgPct: [], liveIv: 15, liveD1: 0, liveSessChg: 0,
      liveSessChgPct: 0, surges: [], byBar: {},
    };
  }
  const isOpt = Boolean(optSpec);
  const optType = optSpec ? optSpec.option_type : null;
  const ceLive = Number(data?.live_moneyness?.ce?.atm?.iv || data?.india_vix || 15);
  const peLive = Number(data?.live_moneyness?.pe?.atm?.iv || data?.india_vix || 15.4);
  const fallbackLive = isOpt
    ? Number(optSpec.iv || (optType === 'CE' ? ceLive : peLive) || 15)
    : Number(((ceLive + peLive) / 2).toFixed(2));

  let iv = [];
  let ceIv = [];
  let peIv = [];
  if (isOpt) {
    const hasCandleIv = candles.every(c => Number.isFinite(Number(c.iv)) && Number(c.iv) > 0);
    const minC = hasCandleIv ? Math.min(...candles.map(c => Number(c.iv))) : 0;
    const maxC = hasCandleIv ? Math.max(...candles.map(c => Number(c.iv))) : 0;
    if (hasCandleIv && maxC - minC > 0.02) {
      iv = candles.map(c => Number(Number(c.iv).toFixed(2)));
    } else {
      iv = synthesizeAnchoredIvPath(candles, fallbackLive, optType);
    }
  } else {
    const hasMetaIv = Array.isArray(meta) && meta.length === n && meta.every(m => m && Number.isFinite(Number(m.atm_iv)) && Number(m.atm_iv) > 0);
    const minM = hasMetaIv ? Math.min(...meta.map(m => Number(m.atm_iv))) : 0;
    const maxM = hasMetaIv ? Math.max(...meta.map(m => Number(m.atm_iv))) : 0;
    if (hasMetaIv && maxM - minM > 0.02) {
      iv = meta.map(m => Number(Number(m.atm_iv).toFixed(2)));
      ceIv = meta.map(m => Number(Number(m.ce_iv || m.atm_iv).toFixed(2)));
      peIv = meta.map(m => Number(Number(m.pe_iv || m.atm_iv).toFixed(2)));
    } else {
      iv = synthesizeAnchoredIvPath(candles, fallbackLive, null);
      ceIv = synthesizeAnchoredIvPath(candles, ceLive, 'CE');
      peIv = synthesizeAnchoredIvPath(candles, peLive, 'PE');
    }
  }

  let sessStart = 0;
  for (let i = n - 1; i > 0; i--) {
    const curD = candles[i].date || '';
    const prvD = candles[i - 1].date || '';
    if ((curD && prvD && curD !== prvD) || candles[i].timestamp < candles[i - 1].timestamp) {
      sessStart = i;
      break;
    }
  }
  const d1 = new Array(n).fill(0);
  const d3 = new Array(n).fill(0);
  const d3Pct = new Array(n).fill(0);
  const sessChg = new Array(n).fill(0);
  const sessChgPct = new Array(n).fill(0);
  const byBar = {};
  let curSessOpen = iv[0];
  for (let i = 0; i < n; i++) {
    const sameD = i > 0 && (!candles[i].date || !candles[i - 1].date || candles[i].date === candles[i - 1].date) && candles[i].timestamp >= candles[i - 1].timestamp;
    if (!sameD) curSessOpen = iv[i];
    d1[i] = sameD ? Number((iv[i] - iv[i - 1]).toFixed(2)) : 0;
    const b3 = Math.max(sameD ? Math.max(0, i - 3) : i, i >= sessStart ? sessStart : 0);
    d3[i] = Number((iv[i] - iv[b3]).toFixed(2));
    d3Pct[i] = Number(((d3[i] / Math.max(iv[b3], 1)) * 100).toFixed(1));
    sessChg[i] = Number((iv[i] - curSessOpen).toFixed(2));
    sessChgPct[i] = Number(((sessChg[i] / Math.max(curSessOpen, 1)) * 100).toFixed(1));
    byBar[i] = {
      iv: iv[i],
      ceIv: ceIv[i] ?? null,
      peIv: peIv[i] ?? null,
      d1: d1[i],
      d3: d3[i],
      d3Pct: d3Pct[i],
      sessChg: sessChg[i],
      sessChgPct: sessChgPct[i],
      expanding: d1[i] >= 0.04,
      surging: d1[i] >= 0.20 || d3[i] >= 0.42,
    };
  }

  // Detect clearest IV-Increase surge peaks (spaced >= 5 bars apart so labels stay crisp)
  const rawCands = [];
  for (let i = 2; i < n; i++) {
    const score = d1[i] * 1.45 + Math.max(0, d3[i]) * 0.72;
    const isPeak = (i === n - 1 || d1[i] >= d1[i + 1] - 0.02) && d1[i] > 0.06;
    if (isPeak && (d1[i] >= 0.16 || d3[i] >= 0.34)) {
      const c = candles[i];
      const upBar = c.close >= c.open;
      let context;
      if (isOpt) {
        context = upBar ? 'Vega Tailwind (+ΔIV)' : 'IV Bid Cushion';
      } else {
        const rngPct = ((c.high - c.low) / Math.max(c.close, 1)) * 100;
        context = !upBar ? 'Put Panic IV ↑' : (rngPct > 0.24 ? 'Breakout Call IV ↑' : 'Pre-Move IV Coil ↑');
      }
      const strong = d1[i] >= 0.35 || d3[i] >= 0.75;
      const dispDelta = d3[i] > d1[i] * 1.15 ? d3[i] : d1[i];
      rawCands.push({
        idx: i,
        score,
        iv: iv[i],
        d1: d1[i],
        d3: d3[i],
        dispDelta: Number(dispDelta.toFixed(2)),
        dispPct: d3[i] > d1[i] * 1.15 ? d3Pct[i] : Number(((d1[i] / Math.max(iv[i - 1], 1)) * 100).toFixed(1)),
        strong,
        context,
        shortTxt: `⚡ IV↑ +${dispDelta.toFixed(1)}`,
        line1: `${strong ? '⚡ IV SURGE' : '⚡ IV ↑'} +${dispDelta.toFixed(2)}%`,
        line2: `IV ${iv[i].toFixed(1)}% · ${context}`,
      });
    }
  }
  rawCands.sort((a, b) => b.score - a.score);
  const surges = [];
  for (const cand of rawCands) {
    if (surges.some(s => Math.abs(s.idx - cand.idx) < 5)) continue;
    surges.push(cand);
    if (surges.length >= 6) break;
  }
  surges.sort((a, b) => a.idx - b.idx);

  return {
    isOpt,
    iv,
    ceIv,
    peIv,
    d1,
    d3,
    d3Pct,
    sessOpen: iv[sessStart] ?? iv[0],
    sessChg,
    sessChgPct,
    liveIv: iv[n - 1],
    liveD1: d1[n - 1],
    liveSessChg: sessChg[n - 1],
    liveSessChgPct: sessChgPct[n - 1],
    surges,
    byBar,
  };
}

function drawIvOverlayRibbon(ctx, vp, col, ivInfo, scene, cfg, opts = {}) {
  if (!ivInfo || !ivInfo.iv || ivInfo.iv.length < 2) return null;
  const { startIdx, endIdx, padL, padR, padT, padB, w, h, plotH, xOfBar } = vp;
  const plotBottom = h - padB;
  const compact = Boolean(opts.compact);
  const bandH = Math.max(compact ? 26 : 38, Math.round(plotH * (compact ? 0.24 : 0.23)));
  const bandBottom = plotBottom - 2;
  const bandTop = Math.max(padT + 14, bandBottom - bandH);

  let loIv = Infinity, hiIv = -Infinity;
  for (let i = startIdx; i < endIdx; i++) {
    const v = ivInfo.iv[i];
    if (v < loIv) loIv = v;
    if (v > hiIv) hiIv = v;
  }
  if (!Number.isFinite(loIv)) return null;
  const span = Math.max(hiIv - loIv, 0.8);
  const minIv = loIv - span * 0.14;
  const maxIv = hiIv + span * 0.18;
  const yIv = (v) => bandBottom - ((v - minIv) / Math.max(maxIv - minIv, 0.1)) * (bandBottom - bandTop);

  const lineId = opts.lineId || 'ind:iv_curve';
  const lblId = opts.lblId || 'lbl:iv_now';
  const lineCfg = resolveLineCfg(cfg, lineId, '#e879f9', compact ? 1.5 : 1.9, 'solid');
  if (lineCfg.hidden) return null;

  ctx.save();
  // Subtle session-open IV reference line inside the ribbon
  if (ivInfo.sessOpen >= minIv && ivInfo.sessOpen <= maxIv) {
    const yOpen = Math.round(yIv(ivInfo.sessOpen)) + 0.5;
    ctx.strokeStyle = 'rgba(217, 70, 239, 0.26)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, yOpen);
    ctx.lineTo(w - padR, yOpen);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const pts = [];
  for (let i = startIdx; i < endIdx; i++) {
    const x = xOfBar(i);
    const y = yIv(ivInfo.iv[i]);
    pts.push([x, y]);
    if (i > startIdx) {
      const px = xOfBar(i - 1);
      const py = yIv(ivInfo.iv[i - 1]);
      const d = ivInfo.iv[i] - ivInfo.iv[i - 1];
      const rising = d > 0.015;
      const sharp = d >= 0.20;

      // Highlight IV INCREASE segments with glowing magenta/amber area fill
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(x, y);
      ctx.lineTo(x, bandBottom);
      ctx.lineTo(px, bandBottom);
      ctx.closePath();
      if (sharp) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.30)';
      } else if (rising) {
        ctx.fillStyle = 'rgba(217, 70, 239, 0.22)';
      } else {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.05)';
      }
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(x, y);
      ctx.strokeStyle = sharp ? '#fbbf24' : (rising ? lineCfg.color : 'rgba(168, 85, 247, 0.45)');
      ctx.lineWidth = rising ? lineCfg.width + (sharp ? 0.5 : 0.15) : Math.max(1, lineCfg.width - 0.55);
      ctx.setLineDash(rising ? lineCfg.dash : [3, 2]);
      ctx.stroke();

      if (sharp) {
        ctx.setLineDash([]);
        ctx.fillStyle = '#fbbf24';
        ctx.beginPath();
        ctx.arc(x, y, compact ? 2.4 : 3.0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.setLineDash([]);
  ctx.restore();

  let pillRect = null;
  if (scene) {
    const lastIdx = endIdx - 1;
    const chg = ivInfo.sessChg[lastIdx] || 0;
    const sign = chg >= 0 ? '+' : '';
    const title = opts.title || (ivInfo.isOpt ? 'Option Implied Volatility (IV %)' : 'NIFTY ATM IV / VIX (%)');
    scene.items.push({
      id: lineId,
      styleKey: lineId,
      kind: 'line',
      title,
      text: `${title}: ${ivInfo.iv[lastIdx].toFixed(1)}% (Sess ${sign}${chg.toFixed(2)} pts · 1b ${ivInfo.d1[lastIdx] >= 0 ? '+' : ''}${ivInfo.d1[lastIdx].toFixed(2)})`,
      color: lineCfg.color,
      width: lineCfg.width,
      dash: lineCfg.dashName,
      points: pts,
    });

    // Right-edge compact IV value tag (selectable + draggable)
    const lCfg = resolveLabelCfg(cfg, lblId, 'cat:iv', chg >= 0.05 ? '#d946ef' : (chg <= -0.05 ? '#38bdf8' : '#a855f7'));
    if (!lCfg.hidden && pts.length) {
      const [lx, ly] = pts[pts.length - 1];
      const arrow = chg > 0.03 ? '▲' : chg < -0.03 ? '▼' : '•';
      const pillTxt = lCfg.customText || `IV ${ivInfo.iv[lastIdx].toFixed(1)}% ${arrow}${sign}${chg.toFixed(1)}`;
      ctx.save();
      const fs = compact ? 8.5 : 9.5;
      ctx.font = `700 ${fs}px ui-monospace, monospace`;
      const bw = Math.ceil(ctx.measureText(pillTxt).width) + 9;
      const bh = compact ? 13 : 15;
      const bx = Math.max(padL + 2, Math.min(w - padR - bw - 3, Math.min(lx + 4, w - padR - bw - 4) + lCfg.dx));
      const by = Math.max(bandTop, Math.min(bandBottom - bh, ly - bh / 2 + lCfg.dy));
      pillRect = { x: bx, y: by, w: bw, h: bh };
      ctx.fillStyle = lCfg.color;
      ctx.globalAlpha = 0.90;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 3);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.fillText(pillTxt, bx + bw / 2, by + (compact ? 9.5 : 11));
      ctx.restore();
      scene.items.push({
        id: lblId,
        kind: 'label',
        categoryKey: 'cat:iv',
        title,
        text: `${title}: ${ivInfo.iv[lastIdx].toFixed(1)}% (${arrow}${sign}${chg.toFixed(2)} pts vs open)`,
        customText: lCfg.customText,
        color: lCfg.color,
        scale: lCfg.rawScale,
        rect: pillRect,
      });
      scene.domLabels.push({ id: lblId, x: bx, y: by, text: pillTxt, color: lCfg.color, bg: lCfg.color });
    }
  }
  return { yIv, bandTop, bandBottom, pillRect };
}

function drawIvSurgeBadges(ctx, vp, ivInfo, placedBoxes, boxHits, scene, cfg, opts = {}) {
  if (!ivInfo || !ivInfo.surges || !ivInfo.surges.length) return;
  const { startIdx, endIdx, padL, padR, padT, padB, w, h, xOfBar, yOf } = vp;
  const plotBottom = h - padB;
  const compact = Boolean(opts.compact);
  const maxBadges = opts.maxBadges || (compact ? 2 : 3);
  const cs = vp.dispCandles || vp.dispCs || vp.rawCandles || vp.cs;
  const rawCs = vp.rawCandles || vp.cs || cs;
  const visSurges = ivInfo.surges
    .filter(s => s.idx >= startIdx && s.idx < endIdx)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxBadges);

  for (const s of visSurges) {
    const c = cs[s.idx];
    const rc = rawCs[s.idx] || c;
    if (!c) continue;
    const id = `${opts.idPrefix || 'iv:surge'}:${rc.timestamp}`;
    const bgDefault = s.strong ? '#d946ef' : '#a855f7';
    const lCfg = resolveLabelCfg(cfg, id, 'cat:iv', bgDefault);
    if (lCfg.hidden) continue;
    const x = xOfBar(s.idx);
    const l1 = lCfg.customText || (compact ? s.shortTxt : s.line1);
    const l2 = (!compact && !lCfg.customText) ? s.line2 : '';
    ctx.save();
    const f1 = Math.max(8, Math.round((compact ? 8.5 : 9.5) * lCfg.scale));
    const f2 = Math.max(7.5, Math.round(8.2 * lCfg.scale));
    ctx.font = `700 ${f1}px ui-monospace, monospace`;
    const w1 = ctx.measureText(l1).width;
    ctx.font = `600 ${f2}px ui-monospace, monospace`;
    const w2 = l2 ? ctx.measureText(l2).width : 0;
    const bw = Math.ceil(Math.max(w1, w2)) + (compact ? 8 : 12);
    const bh = l2 ? Math.round(f1 + f2 + 9) : Math.round(f1 + 6);
    const bx0 = Math.max(padL + 2, Math.min(w - padR - bw - 2, x - bw / 2));

    let chosenY = null;
    const topAnchor = yOf(c.high) - bh - 6;
    const botAnchor = yOf(c.low) + 6;
    for (let k = 0; k < 4 && chosenY == null; k++) {
      for (const cand of [topAnchor - k * (bh + 4), botAnchor + k * (bh + 4)]) {
        if (cand < padT + 2 || cand + bh > plotBottom - 2) continue;
        if (!boxHits(bx0, cand, bw, bh)) { chosenY = cand; break; }
      }
    }
    if (chosenY == null) { ctx.restore(); continue; }
    const bx = Math.max(padL + 1, Math.min(w - padR - bw - 1, bx0 + lCfg.dx));
    const by = Math.max(padT + 1, Math.min(plotBottom - bh - 1, chosenY + lCfg.dy));
    placedBoxes.push({ x: bx, y: by, w: bw, h: bh });

    const above = by + bh <= yOf(c.high) + 4;
    const tipY = above ? yOf(c.high) - 2 : yOf(c.low) + 2;
    const joinY = above ? by + bh : by;
    ctx.strokeStyle = lCfg.color;
    ctx.lineWidth = 1.1;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.moveTo(x, tipY);
    ctx.lineTo(Math.max(bx + 4, Math.min(bx + bw - 4, x)), joinY);
    ctx.stroke();

    ctx.fillStyle = lCfg.color;
    ctx.globalAlpha = 0.92;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 4);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.font = `700 ${f1}px ui-monospace, monospace`;
    ctx.fillText(l1, bx + bw / 2, by + (l2 ? f1 + 2 : bh / 2 + f1 * 0.34));
    if (l2) {
      ctx.font = `600 ${f2}px ui-monospace, monospace`;
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.fillText(l2, bx + bw / 2, by + f1 + f2 + 4.5);
    }
    ctx.restore();

    if (scene) {
      const fullTxt = `${s.line1} (${s.dispPct >= 0 ? '+' : ''}${s.dispPct}%) · ${s.line2} · ${rc.timestamp} IST`;
      scene.items.push({
        id,
        kind: 'label',
        categoryKey: 'cat:iv',
        title: 'IV Expansion / Increase Surge',
        text: fullTxt,
        customText: lCfg.customText,
        color: lCfg.color,
        scale: lCfg.rawScale,
        rect: { x: bx, y: by, w: bw, h: bh },
      });
      scene.domLabels.push({ id, x: bx, y: by, text: l1, color: lCfg.color, bg: lCfg.color });
    }
  }
}

function getOptionSpecForTf(data, key, tfMin) {
  if (!data || !data.option_charts || !data.option_charts[key]) return null;
  const baseSpec = data.option_charts[key];
  const tf = Math.max(1, Number(tfMin) || 5);
  const sDate = data.stream_date || '';
  if (tf === Number(data.timeframe_min || 5)) {
    return { ...baseSpec, candles: (baseSpec.candles || []).map(c => ({ ...c, date: c.date || sDate })) };
  }
  const [side, mon] = String(key).split('_');
  const leg = data.live_moneyness?.[side]?.[mon] || baseSpec;
  const targetLtp = Math.max(0.05, Number(baseSpec.ltp || leg.ltp || 0.05));
  const legIvLive = Number(Number(leg.iv || baseSpec.iv || data.india_vix || 15).toFixed(2));
  const vol0 = Math.max(legIvLive / 100, 0.04);
  const tY = Math.max(Number(data.dte_days || 5), 0.15) / 365;
  const { candles: spotCs } = getSpotSeriesForTf(data, tf);
  if (!spotCs.length) return { ...baseSpec, candles: [] };

  const lastSpot = spotCs[spotCs.length - 1].close;
  const futBasis = Number(data.fut_basis || 0);
  const pSpot = bsPriceJs(lastSpot, baseSpec.strike, tY, vol0, baseSpec.option_type);
  const pFut = bsPriceJs(lastSpot + futBasis, baseSpec.strike, tY, vol0, baseSpec.option_type);
  const uShift = Math.abs(pFut - targetLtp) + 0.5 < Math.abs(pSpot - targetLtp) ? futBasis : 0;
  const effVol = Math.max(solveIvJs(targetLtp, Math.max(1, lastSpot + uShift), baseSpec.strike, tY, baseSpec.option_type), 0.04);
  const pLast = bsPriceJs(Math.max(1, lastSpot + uShift), baseSpec.strike, tY, effVol, baseSpec.option_type);
  const remAdj = targetLtp - pLast;
  const ivPath = synthesizeAnchoredIvPath(spotCs, legIvLive, baseSpec.option_type);

  const cs = [];
  let prevDate = '', prevMins = -1;
  let sessOpenIv = ivPath[0] || legIvLive;
  for (let idx = 0; idx < spotCs.length; idx++) {
    const c = spotCs[idx];
    const cDate = c.date || sDate;
    const curMins = hhmmToMins(c.timestamp);
    const sameSess = cs.length > 0 && (!prevDate || cDate === prevDate) && (prevMins < 0 || curMins >= prevMins);
    if (!sameSess) sessOpenIv = ivPath[idx] || legIvLive;
    const uO = Math.max(1, c.open + uShift), uC = Math.max(1, c.close + uShift);
    const uH = Math.max(1, c.high + uShift), uL = Math.max(1, c.low + uShift);
    const po = Math.max(0.05, bsPriceJs(uO, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const pc = Math.max(0.05, bsPriceJs(uC, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const ph = Math.max(0.05, bsPriceJs(baseSpec.option_type === 'CE' ? uH : uL, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const pl = Math.max(0.05, bsPriceJs(baseSpec.option_type === 'CE' ? uL : uH, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const o = sameSess ? cs[cs.length - 1].close : Number(po.toFixed(2));
    const cl = idx === spotCs.length - 1 ? Number(targetLtp.toFixed(2)) : Number(pc.toFixed(2));
    const curIv = ivPath[idx] || legIvLive;
    const prevIv = sameSess && idx > 0 ? (ivPath[idx - 1] || curIv) : curIv;
    cs.push({
      date: cDate,
      timestamp: c.timestamp,
      open: o,
      high: Number(Math.max(o, cl, ph).toFixed(2)),
      low: Number(Math.max(0.05, Math.min(o, cl, pl)).toFixed(2)),
      close: cl,
      volume: Math.round((c.volume || 0) * (baseSpec.moneyness === 'ATM' ? 0.45 : 0.28)),
      iv: curIv,
      iv_chg: Number((curIv - prevIv).toFixed(2)),
      iv_sess_chg: Number((curIv - sessOpenIv).toFixed(2)),
    });
    prevDate = cDate;
    if (curMins >= 0) prevMins = curMins;
  }
  const lastC = cs[cs.length - 1] || { iv: legIvLive, iv_chg: 0, iv_sess_chg: 0 };
  return { ...baseSpec, iv: legIvLive, iv_chg: lastC.iv_chg, iv_sess_chg: lastC.iv_sess_chg, candles: cs };
}

function findBarIdxForHover(candles, ui, tfMin) {
  if (!candles || !candles.length || !ui) return -1;
  if (ui.hoverKey) {
    const [hDate, hTime] = String(ui.hoverKey).split('|');
    const bts = nseBucketHHMM(hhmmToMins(hTime || '09:15'), tfMin);
    for (let i = candles.length - 1; i >= 0; i--) {
      if ((candles[i].date || '') === hDate && candles[i].timestamp === bts) return i;
    }
    const targetCmp = `${hDate}|${hTime}`;
    for (let i = candles.length - 1; i >= 0; i--) {
      if (`${candles[i].date || ''}|${candles[i].timestamp}` <= targetCmp) return i;
    }
  }
  if (ui.hoverIdx >= 0 && ui.hoverIdx < candles.length) return ui.hoverIdx;
  return -1;
}

function vwapStdSeries(candles, minStd) {
  let cpv = 0, cv = 0, cpv2 = 0;
  let prevMins = -1, prevDate = '';
  const vwap = [], std = [];
  for (const c of candles) {
    // Anchored intraday VWAP resets at each new session (calendar date change or HH:MM rollover)
    const curMins = hhmmToMins(c.timestamp);
    const cDate = c.date || '';
    if ((prevDate && cDate && cDate !== prevDate) || (prevMins >= 0 && curMins >= 0 && curMins < prevMins)) {
      cpv = 0; cv = 0; cpv2 = 0;
    }
    if (curMins >= 0) prevMins = curMins;
    if (cDate) prevDate = cDate;
    const tp = (c.high + c.low + c.close) / 3;
    const v = Math.max(c.volume || 1, 1);
    cpv += tp * v;
    cv += v;
    cpv2 += tp * tp * v;
    const vw = cpv / cv;
    vwap.push(vw);
    std.push(Math.max(minStd, Math.sqrt(Math.max(0.01, cpv2 / cv - vw * vw))));
  }
  return { vwap, std };
}

function toHeikinAshi(candles) {
  const out = [];
  let prevOpen = 0, prevClose = 0, prevDate = '', prevMins = -1;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const curMins = hhmmToMins(c.timestamp);
    const cDate = c.date || '';
    const newSess = i === 0 || (prevDate && cDate && cDate !== prevDate) || (prevMins >= 0 && curMins >= 0 && curMins < prevMins);
    const haClose = (c.open + c.high + c.low + c.close) / 4;
    const haOpen = newSess ? (c.open + c.close) / 2 : (prevOpen + prevClose) / 2;
    const haHigh = Math.max(c.high, haOpen, haClose);
    const haLow = Math.min(c.low, haOpen, haClose);
    out.push({
      ...c,
      open: haOpen,
      high: haHigh,
      low: haLow,
      close: haClose,
    });
    prevOpen = haOpen;
    prevClose = haClose;
    if (cDate) prevDate = cDate;
    if (curMins >= 0) prevMins = curMins;
  }
  return out;
}

function formatAxisPrice(price, isOptionChart) {
  if (isOptionChart) return `₹${Number(price).toFixed(1)}`;
  return Number(price).toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function formatGridPrice(price, isOptionChart) {
  if (isOptionChart) return `₹${Number(price).toFixed(1)}`;
  return Math.round(price).toLocaleString('en-IN');
}

/**
 * Shared exact coordinate viewport used by both rendering and TradingView mouse/touch interaction.
 */
function getChartViewport(canvas, data, ui) {
  if (!canvas || !canvas.parentElement || !data || !data.candles || !data.candles.length) return null;
  const cfg = ensureChartCfg(ui);
  const rect = canvas.parentElement.getBoundingClientRect();
  const w = Math.max(200, Math.floor(rect.width));
  const h = Math.max(100, Math.floor(rect.height));

  const mainTf = getChartTf(data, ui, 'main');
  const isOptionChart = Boolean(
    ui.chartInstrument && ui.chartInstrument !== 'spot' && data.option_charts && data.option_charts[ui.chartInstrument]
  );
  const spotSeries = getSpotSeriesForTf(data, mainTf);
  const optSpec = isOptionChart ? getOptionSpecForTf(data, ui.chartInstrument, mainTf) : null;
  const rawCandles = isOptionChart ? (optSpec && optSpec.candles) : spotSeries.candles;
  if (!rawCandles || !rawCandles.length) return null;

  const displayCandles = ui.chartStyle === 'heikin' ? toHeikinAshi(rawCandles) : rawCandles;
  const meta = spotSeries.meta || data.bar_meta || [];

  const padL = 10;
  const padR = 82;
  const padT = 32;
  const padB = 30;
  const plotW = Math.max(80, w - padL - padR);
  const plotH = Math.max(60, h - padT - padB);

  const total = displayCandles.length;
  const count = Math.min(Math.max(14, Math.round(ui.visibleBars || 68)), total);
  const panOffset = Math.max(0, Math.min(Math.max(0, total - count), Math.round(ui.panOffset || 0)));
  const endIdx = Math.max(count, total - panOffset);
  const startIdx = Math.max(0, endIdx - count);
  const visibleCount = Math.max(1, endIdx - startIdx);
  const rightPadBars = panOffset === 0 ? Math.max(2, Math.min(24, Math.round(cfg.rightMarginBars ?? 4))) : 0;
  const totalSlots = visibleCount + rightPadBars;

  let rawMin = Infinity;
  let rawMax = -Infinity;
  for (let i = startIdx; i < endIdx; i++) {
    const c = displayCandles[i];
    if (c.low < rawMin) rawMin = c.low;
    if (c.high > rawMax) rawMax = c.high;
    if (!isOptionChart && ui.showSt && meta[i] && meta[i].supertrend) {
      rawMin = Math.min(rawMin, meta[i].supertrend);
      rawMax = Math.max(rawMax, meta[i].supertrend);
    }
  }
  if (isOptionChart && optSpec) {
    rawMin = Math.min(rawMin, optSpec.sl * 0.98);
    rawMax = Math.max(rawMax, optSpec.t1 * 1.02);
  }
  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) {
    rawMin = 0;
    rawMax = 100;
  }

  const padP = Math.max((rawMax - rawMin) * 0.15, isOptionChart ? 6 : 24);
  const baseMin = Math.max(isOptionChart ? 0.5 : -Infinity, rawMin - padP);
  const baseMax = rawMax + padP;

  const yScale = Math.max(0.25, Math.min(5.0, ui.yScaleMult || 1.0));
  const yPan = Number(ui.yPanPrice || 0);
  const mid = (baseMin + baseMax) / 2 + yPan;
  const halfSpan = ((baseMax - baseMin) / 2) / yScale;
  const scaleMode = cfg.scaleMode || 'regular';
  const minFloor = scaleMode === 'log' || isOptionChart ? 0.5 : -Infinity;
  const minP = Math.max(minFloor, mid - halfSpan);
  const maxP = Math.max(minP + (isOptionChart ? 2 : 10), mid + halfSpan);
  const refOpen = Math.max(0.05, Number(displayCandles[startIdx]?.open || displayCandles[0]?.open || 100));

  const xOfBar = (absIdx) => padL + ((absIdx - startIdx + 0.5) / totalSlots) * plotW;
  const logMin = scaleMode === 'log' ? Math.log(Math.max(0.5, minP)) : 0;
  const logMax = scaleMode === 'log' ? Math.log(Math.max(minP + 1e-3, maxP)) : 1;
  const yOf = scaleMode === 'log'
    ? (price) => padT + ((logMax - Math.log(Math.max(0.5, price))) / Math.max(logMax - logMin, 1e-6)) * plotH
    : (price) => padT + ((maxP - price) / Math.max(maxP - minP, 1e-6)) * plotH;
  const barFromX = (px) => startIdx + ((px - padL) / Math.max(plotW, 1)) * totalSlots - 0.5;
  const priceFromY = scaleMode === 'log'
    ? (py) => Math.exp(logMax - ((py - padT) / Math.max(plotH, 1)) * (logMax - logMin))
    : (py) => maxP - ((py - padT) / Math.max(plotH, 1)) * (maxP - minP);

  const snapToOhlc = (px, py) => {
    const idx = Math.max(0, Math.min(total - 1, Math.round(barFromX(px))));
    const c = displayCandles[idx];
    const candidates = [c.open, c.high, c.low, c.close];
    let bestP = c.close;
    let bestDist = Infinity;
    for (const cand of candidates) {
      const d = Math.abs(yOf(cand) - py);
      if (d < bestDist) {
        bestDist = d;
        bestP = cand;
      }
    }
    return { idx, price: bestP, x: xOfBar(idx), y: yOf(bestP), snapped: true };
  };

  return {
    w, h, padL, padR, padT, padB, plotW, plotH,
    total, count, panOffset, startIdx, endIdx, visibleCount, rightPadBars, totalSlots,
    minP, maxP, baseMin, baseMax, scaleMode, refOpen, tfMin: mainTf, barMeta: meta,
    isOptionChart, optSpec, rawCandles, displayCandles, meta,
    xOfBar, yOf, barFromX, priceFromY, snapToOhlc,
  };
}

function drawRightAxisPill(ctx, vp, y, text, bgColor, fgColor = '#ffffff') {
  const pillH = 20;
  const clampedY = Math.max(vp.padT + pillH / 2, Math.min(vp.h - vp.padB - pillH / 2, y));
  ctx.save();
  ctx.fillStyle = bgColor;
  ctx.beginPath();
  ctx.roundRect(vp.w - vp.padR + 2, clampedY - pillH / 2, vp.padR - 4, pillH, 4);
  ctx.fill();
  ctx.fillStyle = fgColor;
  ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.fillText(text, vp.w - vp.padR + 6, clampedY + 4);
  ctx.restore();
}

function drawMeasureOverlay(ctx, vp, col, d, tfMin) {
  const x1 = vp.xOfBar(d.p1.idx);
  const y1 = vp.yOf(d.p1.price);
  const x2 = vp.xOfBar(d.p2.idx);
  const y2 = vp.yOf(d.p2.price);

  const rx = Math.min(x1, x2);
  const ry = Math.min(y1, y2);
  const rw = Math.max(2, Math.abs(x2 - x1));
  const rh = Math.max(2, Math.abs(y2 - y1));

  const diff = d.p2.price - d.p1.price;
  const pct = (diff / Math.max(Math.abs(d.p1.price), 0.1)) * 100;
  const bars = Math.abs(Math.round(d.p2.idx) - Math.round(d.p1.idx));
  const mins = bars * (tfMin || 5);
  const lotPnl = Math.round(diff * CHART_LOT_SIZE);
  const isUp = diff >= 0;
  const baseClr = d.color || (isUp ? col.accent : col.bear);

  ctx.save();
  ctx.fillStyle = baseClr;
  ctx.globalAlpha = 0.17;
  ctx.fillRect(rx, ry, rw, rh);
  ctx.globalAlpha = 0.9;
  ctx.strokeStyle = baseClr;
  ctx.lineWidth = d.width || 1.4;
  ctx.strokeRect(rx, ry, rw, rh);

  const midX = rx + rw / 2;
  const midY = ry + rh / 2;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(rx, midY); ctx.lineTo(rx + rw, midY);
  ctx.moveTo(midX, ry); ctx.lineTo(midX, ry + rh);
  ctx.stroke();
  ctx.setLineDash([]);

  const pfx = vp.isOptionChart ? '₹' : '';
  const l1 = d.text || `${diff >= 0 ? '+' : ''}${pfx}${diff.toFixed(1)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
  const l2 = `${bars} bars (${mins}m) · 1L: ${lotPnl >= 0 ? '+' : ''}₹${lotPnl.toLocaleString('en-IN')}`;
  ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  const tw = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width) + 18;
  const th = 36;
  const bx = Math.max(vp.padL + 4, Math.min(vp.w - vp.padR - tw - 4, midX - tw / 2));
  const by = isUp
    ? Math.max(vp.padT + 4, ry - th - 6)
    : Math.min(vp.h - vp.padB - th - 4, ry + rh + 6);

  ctx.fillStyle = baseClr;
  ctx.beginPath();
  ctx.roundRect(bx, by, tw, th, 5);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.fillText(l1, bx + tw / 2, by + 14);
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(l2, bx + tw / 2, by + 29);
  ctx.restore();
  return { rect: { x: bx, y: by, w: tw, h: th }, text: `${l1} · ${l2}`, color: baseClr };
}

function drawUserDrawings(ctx, vp, col, drawings, draft, tfMin, scene, cfg) {
  const committed = drawings || [];
  const all = [...committed];
  if (draft) all.push({ ...draft, _isDraft: true });
  if (!all.length) return;

  const axisTags = [];
  const fScale = Number(cfg?.fontScale) || 1.0;

  ctx.save();
  ctx.beginPath();
  ctx.rect(vp.padL, vp.padT, vp.plotW, vp.plotH);
  ctx.clip();

  for (let di = 0; di < all.length; di++) {
    const d = all[di];
    if (!d._isDraft && !d.id) d.id = `drw_${di}_${d.type}`;
    const dId = d.id || `draft_${d.type}`;
    if (!d._isDraft && cfg?.hiddenItems?.[dId]) continue;

    if (d.type === 'hline') {
      const y = vp.yOf(d.price);
      const clr = d.color || col.warn;
      const lw = Number(d.width) || 1.6;
      const dsh = d.dash ? dashArrayFor(d.dash) : [6, 4];
      const lblTxt = d.text || `S/R ${formatAxisPrice(d.price, vp.isOptionChart)}`;
      ctx.save();
      ctx.strokeStyle = clr;
      ctx.lineWidth = lw;
      ctx.setLineDash(dsh);
      ctx.beginPath();
      ctx.moveTo(vp.padL, y);
      ctx.lineTo(vp.w - vp.padR, y);
      ctx.stroke();
      ctx.setLineDash([]);
      const fs = Math.round(11 * (Number(d.scale) || 1) * fScale);
      ctx.fillStyle = clr;
      ctx.font = `700 ${fs}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.textAlign = 'left';
      const tw = ctx.measureText(lblTxt).width + 8;
      ctx.fillText(lblTxt, vp.padL + 8, y - 5);
      ctx.restore();
      axisTags.push({ y, text: formatAxisPrice(d.price, vp.isOptionChart), bg: clr, fg: '#ffffff' });
      if (!d._isDraft && scene) {
        scene.items.push({
          id: dId, kind: 'drawing', subKind: 'hline', title: 'Horizontal S/R Line',
          text: `${lblTxt} (${formatAxisPrice(d.price, vp.isOptionChart)})`,
          customText: d.text || '', color: clr, width: lw, dash: d.dash || 'dashed', scale: Number(d.scale) || 1,
          rect: { x: vp.padL + 6, y: y - fs - 6, w: tw, h: fs + 6 },
          segments: [[vp.padL, y, vp.w - vp.padR, y]],
          drawingRef: d,
        });
        scene.domLabels.push({ id: dId, x: vp.padL + 6, y: y - fs - 7, text: lblTxt, color: clr });
      }
    } else if (d.type === 'trendline') {
      const x1 = vp.xOfBar(d.p1.idx);
      const y1 = vp.yOf(d.p1.price);
      const x2 = vp.xOfBar(d.p2.idx);
      const y2 = vp.yOf(d.p2.price);
      const clr = d.color || col.accent;
      const lw = Number(d.width) || 2;
      ctx.save();
      ctx.strokeStyle = clr;
      ctx.lineWidth = lw;
      ctx.setLineDash(dashArrayFor(d.dash || 'solid'));
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const [px, py] of [[x1, y1], [x2, y2]]) {
        ctx.fillStyle = col.surface;
        ctx.strokeStyle = clr;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(px, py, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      const diff = d.p2.price - d.p1.price;
      const pct = (diff / Math.max(Math.abs(d.p1.price), 0.1)) * 100;
      const lbl = d.text || `${diff >= 0 ? '+' : ''}${vp.isOptionChart ? '₹' : ''}${diff.toFixed(1)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
      const fs = Math.round(11 * (Number(d.scale) || 1) * fScale);
      ctx.font = `700 ${fs}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      const tw = ctx.measureText(lbl).width + 12;
      const lx = Math.max(vp.padL + 4, Math.min(vp.w - vp.padR - tw - 4, x2 + 8));
      const ly = Math.max(vp.padT + 16, Math.min(vp.h - vp.padB - 8, y2 - 8));
      ctx.fillStyle = col.surface;
      ctx.strokeStyle = clr;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(lx, ly - 14, tw, 18, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = col.fg;
      ctx.textAlign = 'left';
      ctx.fillText(lbl, lx + 6, ly - 1);
      ctx.restore();
      if (!d._isDraft && scene) {
        scene.items.push({
          id: dId, kind: 'drawing', subKind: 'trendline', title: 'Trendline',
          text: `Trendline ${lbl}`, customText: d.text || '', color: clr, width: lw, dash: d.dash || 'solid', scale: Number(d.scale) || 1,
          rect: { x: lx, y: ly - 14, w: tw, h: 18 },
          segments: [[x1, y1, x2, y2]],
          handles: [{ name: 'p1', x: x1, y: y1 }, { name: 'p2', x: x2, y: y2 }],
          drawingRef: d,
        });
        scene.domLabels.push({ id: dId, x: lx, y: ly - 14, text: lbl, color: clr });
      }
    } else if (d.type === 'rect') {
      const x1 = vp.xOfBar(d.p1.idx), y1 = vp.yOf(d.p1.price);
      const x2 = vp.xOfBar(d.p2.idx), y2 = vp.yOf(d.p2.price);
      const rx = Math.min(x1, x2), ry = Math.min(y1, y2);
      const rw = Math.max(4, Math.abs(x2 - x1)), rh = Math.max(4, Math.abs(y2 - y1));
      const clr = d.color || col.accent;
      const lw = Number(d.width) || 1.5;
      const loP = Math.min(d.p1.price, d.p2.price), hiP = Math.max(d.p1.price, d.p2.price);
      const lbl = d.text || `Zone ${formatAxisPrice(loP, vp.isOptionChart)}–${formatAxisPrice(hiP, vp.isOptionChart)}`;
      ctx.save();
      ctx.fillStyle = clr;
      ctx.globalAlpha = 0.14;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = clr;
      ctx.lineWidth = lw;
      ctx.setLineDash(dashArrayFor(d.dash || 'solid'));
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
      const fs = Math.round(10.5 * (Number(d.scale) || 1) * fScale);
      ctx.font = `700 ${fs}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillStyle = clr;
      ctx.textAlign = 'left';
      ctx.fillText(lbl, rx + 6, Math.max(vp.padT + 12, ry + 13));
      ctx.restore();
      if (!d._isDraft && scene) {
        scene.items.push({
          id: dId, kind: 'drawing', subKind: 'rect', title: 'Price Zone Box',
          text: lbl, customText: d.text || '', color: clr, width: lw, dash: d.dash || 'solid', scale: Number(d.scale) || 1,
          rect: { x: rx, y: ry, w: rw, h: rh },
          handles: [{ name: 'p1', x: x1, y: y1 }, { name: 'p2', x: x2, y: y2 }],
          drawingRef: d,
        });
        scene.domLabels.push({ id: dId, x: rx + 4, y: Math.max(vp.padT + 2, ry + 2), text: lbl, color: clr });
      }
    } else if (d.type === 'text') {
      const x = vp.xOfBar(d.p1.idx);
      const y = vp.yOf(d.p1.price);
      const clr = d.color || col.accent;
      const sc = (Number(d.scale) || 1.0) * fScale;
      const fs = Math.max(9, Math.round(11.5 * sc));
      const txt = d.text || `📌 Note @ ${formatAxisPrice(d.p1.price, vp.isOptionChart)}`;
      ctx.save();
      ctx.font = `700 ${fs}px sans-serif`;
      const bw = Math.ceil(ctx.measureText(txt).width) + 14;
      const bh = Math.round(fs + 10);
      const bx = Math.max(vp.padL + 2, Math.min(vp.w - vp.padR - bw - 2, x - bw / 2));
      const by = Math.max(vp.padT + 2, Math.min(vp.h - vp.padB - bh - 2, y - bh / 2));
      ctx.fillStyle = clr;
      ctx.globalAlpha = 0.94;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.fillText(txt, bx + bw / 2, by + bh / 2 + fs * 0.34);
      ctx.restore();
      if (!d._isDraft && scene) {
        scene.items.push({
          id: dId, kind: 'drawing', subKind: 'text', title: 'Chart Text Label',
          text: txt, customText: txt, color: clr, scale: Number(d.scale) || 1.0,
          rect: { x: bx, y: by, w: bw, h: bh },
          drawingRef: d,
        });
        scene.domLabels.push({ id: dId, x: bx, y: by, text: txt, color: clr, bg: clr });
      }
    } else if (d.type === 'fib') {
      const x1 = vp.xOfBar(d.p1.idx);
      const x2 = vp.xOfBar(d.p2.idx);
      const lx = Math.min(x1, x2);
      const rx = Math.max(x1, x2, lx + 70);
      const p1 = d.p1.price;
      const p2 = d.p2.price;
      const span = p2 - p1;
      const clr = d.color || col.accent;

      const levels = [
        { r: 0, clr: col.muted },
        { r: 0.236, clr: col.bear },
        { r: 0.382, clr: col.warn },
        { r: 0.5, clr: col.bull },
        { r: 0.618, clr: clr },
        { r: 0.786, clr: col.accent },
        { r: 1.0, clr: col.muted },
      ];

      ctx.save();
      const y50 = vp.yOf(p2 - span * 0.5);
      const y618 = vp.yOf(p2 - span * 0.618);
      ctx.fillStyle = col.warn;
      ctx.globalAlpha = 0.14;
      ctx.fillRect(lx, Math.min(y50, y618), rx - lx, Math.abs(y618 - y50));

      const y382 = vp.yOf(p2 - span * 0.382);
      ctx.fillStyle = col.bull;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(lx, Math.min(y382, y50), rx - lx, Math.abs(y50 - y382));
      ctx.globalAlpha = 1;

      ctx.strokeStyle = col.muted;
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x1, vp.yOf(p1));
      ctx.lineTo(x2, vp.yOf(p2));
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      const segs = [[x1, vp.yOf(p1), x2, vp.yOf(p2)]];
      for (const lv of levels) {
        const pr = p2 - span * lv.r;
        const y = vp.yOf(pr);
        ctx.strokeStyle = lv.clr;
        ctx.lineWidth = (lv.r === 0.5 || lv.r === 0.618) ? (Number(d.width) || 1.6) : 1.1;
        ctx.beginPath();
        ctx.moveTo(lx, y);
        ctx.lineTo(rx, y);
        ctx.stroke();
        segs.push([lx, y, rx, y]);

        ctx.fillStyle = lv.clr;
        ctx.textAlign = 'left';
        const tag = lv.r === 0.618 ? `0.618★ (${formatAxisPrice(pr, vp.isOptionChart)})` : `${lv.r.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} (${formatAxisPrice(pr, vp.isOptionChart)})`;
        ctx.fillText(tag, lx + 4, y - 3);
      }
      ctx.restore();
      if (!d._isDraft && scene) {
        scene.items.push({
          id: dId, kind: 'drawing', subKind: 'fib', title: 'Fibonacci Retracement',
          text: `Fib ${formatAxisPrice(p1, vp.isOptionChart)} → ${formatAxisPrice(p2, vp.isOptionChart)} (0.618 @ ${formatAxisPrice(p2 - span * 0.618, vp.isOptionChart)})`,
          customText: d.text || '', color: clr, width: Number(d.width) || 1.6, dash: 'solid', scale: 1,
          segments: segs,
          handles: [{ name: 'p1', x: x1, y: vp.yOf(p1) }, { name: 'p2', x: x2, y: vp.yOf(p2) }],
          drawingRef: d,
        });
      }
    } else if (d.type === 'measure') {
      const mRes = drawMeasureOverlay(ctx, vp, col, d, tfMin);
      if (!d._isDraft && scene && mRes) {
        scene.items.push({
          id: dId, kind: 'drawing', subKind: 'measure', title: 'Measure Ruler',
          text: mRes.text, customText: d.text || '', color: mRes.color, width: Number(d.width) || 1.4, dash: 'solid', scale: 1,
          rect: mRes.rect,
          handles: [{ name: 'p1', x: vp.xOfBar(d.p1.idx), y: vp.yOf(d.p1.price) }, { name: 'p2', x: vp.xOfBar(d.p2.idx), y: vp.yOf(d.p2.price) }],
          drawingRef: d,
        });
        scene.domLabels.push({ id: dId, x: mRes.rect.x, y: mRes.rect.y, text: mRes.text, color: mRes.color });
      }
    } else if (d.type === 'rr_long' || d.type === 'rr_short') {
      const isLong = d.type === 'rr_long';
      const x1 = vp.xOfBar(d.entryIdx);
      const x2 = Math.max(x1 + 92, vp.xOfBar(d.endIdx));
      const bw = x2 - x1;
      const yEnt = vp.yOf(d.entry);
      const yTgt = vp.yOf(d.target);
      const ySl = vp.yOf(d.sl);

      const rew = Math.abs(d.target - d.entry);
      const rsk = Math.max(Math.abs(d.entry - d.sl), 0.1);
      const rr = rew / rsk;
      const rewRs = Math.round(rew * CHART_LOT_SIZE);
      const rskRs = Math.round(rsk * CHART_LOT_SIZE);

      ctx.save();
      ctx.fillStyle = col.bull;
      ctx.globalAlpha = 0.18;
      ctx.fillRect(x1, Math.min(yEnt, yTgt), bw, Math.abs(yTgt - yEnt));
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = col.bull;
      ctx.lineWidth = 1.4;
      ctx.strokeRect(x1, Math.min(yEnt, yTgt), bw, Math.abs(yTgt - yEnt));

      ctx.fillStyle = col.bear;
      ctx.globalAlpha = 0.18;
      ctx.fillRect(x1, Math.min(yEnt, ySl), bw, Math.abs(ySl - yEnt));
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = col.bear;
      ctx.lineWidth = 1.4;
      ctx.strokeRect(x1, Math.min(yEnt, ySl), bw, Math.abs(ySl - yEnt));

      ctx.strokeStyle = col.fg;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x1, yEnt);
      ctx.lineTo(x2, yEnt);
      ctx.stroke();

      ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.fillStyle = col.bull;
      ctx.fillText(`TGT ${formatAxisPrice(d.target, vp.isOptionChart)} (+₹${rewRs.toLocaleString('en-IN')}/L)`, x1 + 6, isLong ? Math.min(yTgt, yEnt) + 14 : Math.max(yTgt, yEnt) - 5);

      ctx.fillStyle = col.bear;
      ctx.fillText(`SL ${formatAxisPrice(d.sl, vp.isOptionChart)} (-₹${rskRs.toLocaleString('en-IN')}/L)`, x1 + 6, isLong ? Math.max(ySl, yEnt) - 5 : Math.min(ySl, yEnt) + 14);

      const midLbl = d.text || `${isLong ? 'LONG' : 'SHORT'} R:R 1:${rr.toFixed(1)}`;
      const mw = ctx.measureText(midLbl).width + 12;
      ctx.fillStyle = col.surface;
      ctx.strokeStyle = col.borderStrong;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(x1 + bw / 2 - mw / 2, yEnt - 9, mw, 18, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = col.fg;
      ctx.textAlign = 'center';
      ctx.fillText(midLbl, x1 + bw / 2, yEnt + 4);
      ctx.restore();
      if (!d._isDraft && scene) {
        const topY = Math.min(yEnt, yTgt, ySl), botY = Math.max(yEnt, yTgt, ySl);
        scene.items.push({
          id: dId, kind: 'drawing', subKind: d.type, title: `${isLong ? 'Long' : 'Short'} R:R Position`,
          text: `${midLbl} · Entry ${formatAxisPrice(d.entry, vp.isOptionChart)} · SL ${formatAxisPrice(d.sl, vp.isOptionChart)} · TGT ${formatAxisPrice(d.target, vp.isOptionChart)}`,
          customText: d.text || '', color: isLong ? col.bull : col.bear, width: 1.5, dash: 'solid', scale: 1,
          rect: { x: x1, y: topY, w: bw, h: Math.max(12, botY - topY) },
          drawingRef: d,
        });
        scene.domLabels.push({ id: dId, x: x1 + bw / 2 - mw / 2, y: yEnt - 9, text: midLbl, color: isLong ? col.bull : col.bear });
      }
    }
  }

  ctx.restore();

  for (const t of axisTags) {
    if (t.y >= vp.padT && t.y <= vp.h - vp.padB) drawRightAxisPill(ctx, vp, t.y, t.text, t.bg, t.fg);
  }
}

// =========================================================================
// SENIOR INSTITUTIONAL TRADER & TRADING PSYCHOLOGIST ORDER-FLOW ENGINE
// =========================================================================
function analyzeSmartMoneyAndPsych(candles, opts = {}) {
  const isOpt = !!opts.isOpt;
  const n = Array.isArray(candles) ? candles.length : 0;
  const empty = {
    consolidationZones: [], orderBlocks: [], fvgs: [], events: [], byBar: {},
    counts: { bulk: 0, consolidation: 0, sl_hunt: 0, traps: 0 },
    livePsych: { bg: 'rgba(59,158,255,0.16)', fg: 'var(--accent)', tag: '🧠 PSYCH & FLOW', text: 'Waiting for sufficient intraday bars...' },
  };
  if (n < 6) return empty;

  const pFmt = (v) => isOpt ? `₹${Number(v).toFixed(1)}` : Math.round(v).toLocaleString('en-IN');
  const sessBreak = new Array(n).fill(false);
  const ranges = new Array(n).fill(0);
  const bodies = new Array(n).fill(0);
  const atrs = new Array(n).fill(0);
  const rvols = new Array(n).fill(1);
  const volZs = new Array(n).fill(0);
  let prevDate = '', prevMins = -1;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const cDate = c.date || '';
    const curMins = hhmmToMins(c.timestamp);
    if (i > 0 && ((prevDate && cDate && cDate !== prevDate) || (prevMins >= 0 && curMins >= 0 && curMins < prevMins))) {
      sessBreak[i] = true;
    }
    if (cDate) prevDate = cDate;
    if (curMins >= 0) prevMins = curMins;
    const rng = Math.max(c.high - c.low, isOpt ? 0.15 : 0.5);
    ranges[i] = rng;
    bodies[i] = Math.abs(c.close - c.open);
    const tr = (i === 0 || sessBreak[i])
      ? rng
      : Math.max(rng, Math.abs(c.high - candles[i - 1].close), Math.abs(c.low - candles[i - 1].close));
    atrs[i] = i === 0 ? tr : (atrs[i - 1] * 13 + tr) / 14;

    const vStart = Math.max(0, i - 16);
    let vSum = 0, vCnt = 0;
    for (let j = vStart; j < i; j++) { vSum += Math.max(candles[j].volume || 0, 0); vCnt++; }
    const meanV = vCnt > 0 ? vSum / vCnt : Math.max(c.volume || 0, 1);
    let varSum = 0;
    for (let j = vStart; j < i; j++) { const dv = (candles[j].volume || 0) - meanV; varSum += dv * dv; }
    const stdV = vCnt > 1 ? Math.sqrt(varSum / vCnt) : 0;
    const curV = Math.max(c.volume || 0, 0);
    rvols[i] = meanV > 0 ? curV / meanV : 1;
    volZs[i] = stdV > meanV * 0.06 ? (curV - meanV) / stdV : 0;
  }

  const { vwap, std } = vwapStdSeries(candles, isOpt ? 4 : 12);
  const chartMeanAtr = Math.max(atrs.reduce((a, b) => a + b, 0) / n, isOpt ? 1.0 : 4.0);
  const byBar = {};
  const ensureBar = (idx) => {
    if (!byBar[idx]) byBar[idx] = { zone: null, events: [] };
    return byBar[idx];
  };

  // 1. CONSOLIDATION / VOLATILITY COMPRESSION / THETA-CHOP ZONES
  const consolidationZones = [];
  let s = 0;
  while (s <= n - 6) {
    let bestEnd = -1, bestHi = -Infinity, bestLo = Infinity;
    for (let e = s + 5; e < Math.min(n, s + 22); e++) {
      let hasBrk = false;
      for (let k = s + 1; k <= e; k++) { if (sessBreak[k]) { hasBrk = true; break; } }
      if (hasBrk) break;
      let hi = -Infinity, lo = Infinity, sumRng = 0, maxBody = 0;
      for (let k = s; k <= e; k++) {
        hi = Math.max(hi, candles[k].high);
        lo = Math.min(lo, candles[k].low);
        sumRng += ranges[k];
        maxBody = Math.max(maxBody, bodies[k]);
      }
      const span = Math.max(hi - lo, 1e-6);
      const refAtr = Math.max(atrs[e], chartMeanAtr * 0.88);
      const netDisp = Math.abs(candles[e].close - candles[s].open);
      const chopRatio = sumRng / span;
      if (span <= refAtr * 2.18 && netDisp / span <= 0.48 && chopRatio >= 2.38 && maxBody <= refAtr * 1.18) {
        bestEnd = e; bestHi = hi; bestLo = lo;
      } else if (bestEnd >= 0 && e > bestEnd + 1) {
        break;
      }
    }
    if (bestEnd >= s + 5) {
      const refAtr = Math.max(atrs[bestEnd], chartMeanAtr * 0.85);
      let status = bestEnd >= n - 2 ? 'ACTIVE_COIL' : 'RANGE';
      let breakIdx = null;
      if (bestEnd + 1 < n && !sessBreak[bestEnd + 1]) {
        const nxt = candles[bestEnd + 1];
        if (nxt.close > bestHi + refAtr * 0.08) { status = 'BREAKOUT_UP'; breakIdx = bestEnd + 1; }
        else if (nxt.close < bestLo - refAtr * 0.08) { status = 'BREAKDOWN_DN'; breakIdx = bestEnd + 1; }
      }
      const barsCnt = bestEnd - s + 1;
      const spanVal = bestHi - bestLo;
      const spanTxt = isOpt ? `₹${spanVal.toFixed(1)}` : `${Math.round(spanVal)}pt`;
      const lbl = status === 'BREAKOUT_UP'
        ? `📦 CONSOLIDATION (${barsCnt}b · ${spanTxt}) → ⚡ BREAKOUT ▲`
        : status === 'BREAKDOWN_DN'
          ? `📦 CONSOLIDATION (${barsCnt}b · ${spanTxt}) → ⚡ BREAKDOWN ▼`
          : status === 'ACTIVE_COIL'
            ? `📦 CONSOLIDATION COIL (${barsCnt}b · ${spanTxt}) · THETA CHOP`
            : `📦 CONSOLIDATION (${barsCnt}b · ${spanTxt})`;
      const psych = status === 'ACTIVE_COIL'
        ? `Consolidation / Theta-Chop Box (${pFmt(bestLo)}–${pFmt(bestHi)}, ${barsCnt} bars): Option buyers bleed Theta inside tight coils. Resist boredom trades — wait for a strong body close outside the box!`
        : status === 'BREAKOUT_UP'
          ? `Volatility Expansion UP out of ${barsCnt}-bar Consolidation (${pFmt(bestHi)} cleared): Institutions absorbed overhead supply. Ride momentum or buy pullback to ${pFmt(bestHi)}; avoid fighting the breakout.`
          : status === 'BREAKDOWN_DN'
            ? `Breakdown ▼ out of ${barsCnt}-bar Consolidation (${pFmt(bestLo)} lost): Trapped range longs liquidating. Favor PE / never average down losing Calls below a broken base.`
            : `${barsCnt}-bar Consolidation balance zone (${pFmt(bestLo)}–${pFmt(bestHi)}): Institutional accumulation/distribution balance before expansion.`;
      const zObj = { startIdx: s, endIdx: bestEnd, high: bestHi, low: bestLo, bars: barsCnt, span: spanVal, status, breakIdx, label: lbl, shortLabel: `📦 CHOP (${barsCnt}b)`, psych };
      consolidationZones.push(zObj);
      for (let k = s; k <= bestEnd; k++) ensureBar(k).zone = zObj;
      s = bestEnd + 1;
    } else {
      s++;
    }
  }

  const events = [];
  const orderBlocks = [];
  const fvgs = [];
  let lastHuntBull = -10, lastHuntBear = -10;
  let lastBulkBuy = -10, lastBulkSell = -10;
  let lastTrap = -10;
  let sessStart = 0;

  for (let i = 0; i < n; i++) {
    if (sessBreak[i]) sessStart = i;
    const c = candles[i];
    const rng = ranges[i];
    const body = bodies[i];
    const bodyRatio = body / rng;
    const upWick = c.high - Math.max(c.open, c.close);
    const loWick = Math.min(c.open, c.close) - c.low;
    const refAtr = Math.max(atrs[i], chartMeanAtr * 0.75);
    const barsInSess = i - sessStart;

    // 2. STOPLOSS HUNTING / LIQUIDITY SWEEP (Bull Trap & Bear Trap)
    if (barsInSess >= 5) {
      const lbStart = Math.max(sessStart, i - 16);
      let pLow = Infinity, pLowIdx = -1, pHigh = -Infinity, pHighIdx = -1;
      for (let j = lbStart; j <= i - 2; j++) {
        if (candles[j].low < pLow) { pLow = candles[j].low; pLowIdx = j; }
        if (candles[j].high > pHigh) { pHigh = candles[j].high; pHighIdx = j; }
      }
      const prev = candles[i - 1];
      if (pLowIdx >= 0) {
        const priorMin = Math.min(...candles.slice(lbStart, i).map(x => x.low));
        const wickSweepBull = c.low < priorMin - refAtr * 0.04 && c.close > priorMin && (loWick / rng >= 0.34 || (c.close > c.open && loWick / rng >= 0.24));
        const twoBarReclaimBull = i - 1 > lbStart && (() => {
          const baseMin = Math.min(...candles.slice(lbStart, i - 1).map(x => x.low));
          return prev.low < baseMin - refAtr * 0.04 && prev.close <= baseMin && c.close > baseMin && c.close > c.open && body >= refAtr * 0.45;
        })();
        if ((wickSweepBull || twoBarReclaimBull) && i - lastHuntBull >= 7) {
          const sweptLvl = wickSweepBull ? priorMin : Math.min(...candles.slice(lbStart, i - 1).map(x => x.low));
          let piv = lbStart;
          for (let j = lbStart; j < i; j++) { if (Math.abs(candles[j].low - sweptLvl) < 1e-4) { piv = j; break; } }
          lastHuntBull = i;
          const evObj = {
            idx: i, category: 'sl_hunt', kind: 'SL_HUNT_BULL', side: 'bull', priority: 1,
            badgeBg: '#6d28d9',
            line1: '🎯 SL HUNT ▲ · Bear Trap',
            line2: `Swept ${pFmt(sweptLvl)} Stops → Reclaimed`,
            short1: '🎯 SL HUNT ▲',
            sweptLevel: sweptLvl, pivotIdx: piv,
            psychTitle: 'Stoploss Hunt ▲ (Retail Long Stops Swept)',
            psychNote: `Price pierced ${pFmt(sweptLvl)} support to trigger retail stoplosses & lure breakdown shorts, then snapped back above! Smart money absorbed panic sellers — high-conviction reversal zone; do NOT revenge-short.`,
          };
          events.push(evObj);
          ensureBar(i).events.push(evObj);
        }
      }
      if (pHighIdx >= 0) {
        const priorMax = Math.max(...candles.slice(lbStart, i).map(x => x.high));
        const wickSweepBear = c.high > priorMax + refAtr * 0.04 && c.close < priorMax && (upWick / rng >= 0.34 || (c.close < c.open && upWick / rng >= 0.24));
        const twoBarRejectBear = i - 1 > lbStart && (() => {
          const baseMax = Math.max(...candles.slice(lbStart, i - 1).map(x => x.high));
          return prev.high > baseMax + refAtr * 0.04 && prev.close >= baseMax && c.close < baseMax && c.close < c.open && body >= refAtr * 0.45;
        })();
        if ((wickSweepBear || twoBarRejectBear) && i - lastHuntBear >= 7 && lastHuntBull !== i) {
          const sweptLvl = wickSweepBear ? priorMax : Math.max(...candles.slice(lbStart, i - 1).map(x => x.high));
          let piv = lbStart;
          for (let j = lbStart; j < i; j++) { if (Math.abs(candles[j].high - sweptLvl) < 1e-4) { piv = j; break; } }
          lastHuntBear = i;
          const evObj = {
            idx: i, category: 'sl_hunt', kind: 'SL_HUNT_BEAR', side: 'bear', priority: 1,
            badgeBg: '#9333ea',
            line1: '🎯 SL HUNT ▼ · Bull Trap',
            line2: `Swept ${pFmt(sweptLvl)} High → Rejected`,
            short1: '🎯 SL HUNT ▼',
            sweptLevel: sweptLvl, pivotIdx: piv,
            psychTitle: 'Stoploss Hunt ▼ (Breakout FOMO Bull Trap)',
            psychNote: `Price spiked above ${pFmt(sweptLvl)} to hunt short stops & trap FOMO breakout Call buyers, then slammed back below! Cut trapped longs immediately — hope-holding a failed breakout destroys capital.`,
          };
          events.push(evObj);
          ensureBar(i).events.push(evObj);
        }
      }
    }

    // 3. INSTITUTIONAL BULK BUYING & BULK SELLING (+ Demand / Supply Order Blocks)
    if (i >= 2) {
      const prev = candles[i - 1];
      const rv = rvols[i], vz = volZs[i];
      const strongVol = rv >= 1.15 || vz >= 0.68;
      const singleImpulse = body >= refAtr * 0.56 && bodyRatio >= 0.45 && (strongVol || body >= refAtr * 0.80);
      const twoBarBull = !sessBreak[i] && c.close > c.open && prev.close > prev.open && (c.close - prev.open) >= refAtr * 0.96 && bodyRatio >= 0.40 && (rv >= 1.02 || rvols[i - 1] >= 1.12);
      const twoBarBear = !sessBreak[i] && c.close < c.open && prev.close < prev.open && (prev.open - c.close) >= refAtr * 0.96 && bodyRatio >= 0.40 && (rv >= 1.02 || rvols[i - 1] >= 1.12);
      const threeBarBull = i >= 3 && !sessBreak[i] && !sessBreak[i - 1] && c.close > c.open && prev.close > prev.open && candles[i - 2].close > candles[i - 2].open && (c.close - candles[i - 2].open) >= refAtr * 1.24 && bodyRatio >= 0.38;
      const threeBarBear = i >= 3 && !sessBreak[i] && !sessBreak[i - 1] && c.close < c.open && prev.close < prev.open && candles[i - 2].close < candles[i - 2].open && (candles[i - 2].open - c.close) >= refAtr * 1.24 && bodyRatio >= 0.38;

      if ((singleImpulse || twoBarBull || threeBarBull) && c.close > c.open && upWick / rng <= 0.36 && i - lastBulkBuy >= 7) {
        lastBulkBuy = i;
        const obBaseCandle = (twoBarBull || threeBarBull) && prev.low < c.low ? prev : c;
        const zBot = obBaseCandle.low;
        const zTop = Math.max(zBot + rng * 0.35, Math.min(c.open, zBot + refAtr * 0.58));
        let endOb = n - 1, mitigated = false;
        for (let f = i + 1; f < n; f++) {
          if (candles[f].close < zBot) { endOb = f; mitigated = true; break; }
        }
        orderBlocks.push({ kind: 'DEMAND', startIdx: i, endIdx: endOb, top: zTop, bot: zBot, rvol: rv, mitigated });
        const rLbl = rv >= 1.12 ? `${rv.toFixed(1)}x Vol` : `${((threeBarBull ? (c.close - candles[i - 2].open) : twoBarBull ? (c.close - prev.open) : body) / refAtr).toFixed(1)}x ATR`;
        const evObj = {
          idx: i, category: 'bulk', kind: 'BULK_BUY', side: 'bull', priority: 1,
          badgeBg: '#047857',
          line1: `🐋 BULK BUY · ${rLbl}`,
          line2: `Demand ${pFmt(zBot)}–${pFmt(zTop)}`,
          short1: '🐋 BULK ▲',
          sweptLevel: null, pivotIdx: null,
          psychTitle: `Institutional Bulk Buying (${rLbl})`,
          psychNote: `Heavy institutional buying displacement left an unmitigated Demand Zone at ${pFmt(zBot)}–${pFmt(zTop)}. Psychology rule: Don't FOMO-chase extended green candles — stalk controlled pullbacks into Demand / VWAP.`,
        };
        events.push(evObj);
        ensureBar(i).events.push(evObj);
      } else if ((singleImpulse || twoBarBear || threeBarBear) && c.close < c.open && loWick / rng <= 0.36 && i - lastBulkSell >= 7) {
        lastBulkSell = i;
        const obTopCandle = (twoBarBear || threeBarBear) && prev.high > c.high ? prev : c;
        const zTop = obTopCandle.high;
        const zBot = Math.min(zTop - rng * 0.35, Math.max(c.open, zTop - refAtr * 0.58));
        let endOb = n - 1, mitigated = false;
        for (let f = i + 1; f < n; f++) {
          if (candles[f].close > zTop) { endOb = f; mitigated = true; break; }
        }
        orderBlocks.push({ kind: 'SUPPLY', startIdx: i, endIdx: endOb, top: zTop, bot: zBot, rvol: rv, mitigated });
        const rLbl = rv >= 1.12 ? `${rv.toFixed(1)}x Vol` : `${((threeBarBear ? (candles[i - 2].open - c.close) : twoBarBear ? (prev.open - c.close) : body) / refAtr).toFixed(1)}x ATR`;
        const evObj = {
          idx: i, category: 'bulk', kind: 'BULK_SELL', side: 'bear', priority: 1,
          badgeBg: '#be123c',
          line1: `🐋 BULK SELL · ${rLbl}`,
          line2: `Supply ${pFmt(zBot)}–${pFmt(zTop)}`,
          short1: '🐋 BULK ▼',
          sweptLevel: null, pivotIdx: null,
          psychTitle: `Institutional Bulk Selling (${rLbl})`,
          psychNote: `Aggressive institutional distribution created overhead Supply at ${pFmt(zBot)}–${pFmt(zTop)}. Psychology rule: Never try to catch a falling knife in Calls — wait for Supply retest rejection to join Puts.`,
        };
        events.push(evObj);
        ensureBar(i).events.push(evObj);
      }

      // Unfilled 3-Bar Fair Value Gap (FVG Imbalance)
      if (!sessBreak[i] && !sessBreak[i - 1]) {
        const c0 = candles[i - 2];
        if (c.low > c0.high + refAtr * 0.12 && candles[i - 1].close > candles[i - 1].open) {
          let filled = false;
          for (let f = i + 1; f < n; f++) { if (candles[f].low <= c0.high) { filled = true; break; } }
          if (!filled) fvgs.push({ kind: 'BULL_FVG', startIdx: i - 1, endIdx: n - 1, top: c.low, bot: c0.high });
        } else if (c.high < c0.low - refAtr * 0.12 && candles[i - 1].close < candles[i - 1].open) {
          let filled = false;
          for (let f = i + 1; f < n; f++) { if (candles[f].high >= c0.low) { filled = true; break; } }
          if (!filled) fvgs.push({ kind: 'BEAR_FVG', startIdx: i - 1, endIdx: n - 1, top: c0.low, bot: c.high });
        }
      }
    }

    // 4. TRADING PSYCHOLOGY EXTREMES: FOMO CLIMAX, PANIC CAPITULATION & VWAP ABSORPTION
    if (barsInSess >= 4 && i - lastTrap >= 7 && ensureBar(i).events.length === 0) {
      const vw = vwap[i] || c.close, sd = Math.max(std[i] || refAtr, refAtr * 0.8);
      const zUp = (c.high - vw) / sd;
      const zDn = (vw - c.low) / sd;
      const runUp = i >= 3 && candles[i - 1].close > candles[i - 1].open && candles[i - 2].close > candles[i - 2].open && candles[i - 3].close > candles[i - 3].open;
      const runDn = i >= 3 && candles[i - 1].close < candles[i - 1].open && candles[i - 2].close < candles[i - 2].open && candles[i - 3].close < candles[i - 3].open;

      if ((zUp >= 1.75 || runUp) && (upWick / rng >= 0.42 || (zUp >= 2.0 && c.close < c.open))) {
        lastTrap = i;
        const evObj = {
          idx: i, category: 'traps', kind: 'FOMO_TOP', side: 'bear', priority: 3,
          badgeBg: '#b45309',
          line1: '⚠️ FOMO EXHAUSTION',
          line2: `+${zUp.toFixed(1)}σ VWAP Stretch`,
          short1: '⚠️ FOMO TOP',
          sweptLevel: null, pivotIdx: null,
          psychTitle: 'FOMO Climax Warning (+VWAP Overextension)',
          psychNote: `Price stretched +${zUp.toFixed(1)}σ above VWAP with upper-wick supply rejection. 80% of retail losses happen buying the 4th green bar out of FOMO — trail stops & book partial profits instead of chasing!`,
        };
        events.push(evObj);
        ensureBar(i).events.push(evObj);
      } else if ((zDn >= 1.75 || runDn) && (loWick / rng >= 0.42 || (zDn >= 2.0 && c.close > c.open))) {
        lastTrap = i;
        const evObj = {
          idx: i, category: 'traps', kind: 'PANIC_BOT', side: 'bull', priority: 3,
          badgeBg: '#0369a1',
          line1: '⚠️ PANIC EXHAUSTION',
          line2: `−${zDn.toFixed(1)}σ Capitulation`,
          short1: '⚠️ PANIC BOT',
          sweptLevel: null, pivotIdx: null,
          psychTitle: 'Panic Capitulation Absorption (−VWAP Stretch)',
          psychNote: `Emotional panic selling stretched −${zDn.toFixed(1)}σ below VWAP into institutional limit bids. Avoid buying late Puts at the hole — snapback short-covering rallies are violent here.`,
        };
        events.push(evObj);
        ensureBar(i).events.push(evObj);
      } else if (loWick / rng >= 0.56 && c.low <= vw && c.close > vw && rvols[i] >= 1.12) {
        lastTrap = i;
        const evObj = {
          idx: i, category: 'traps', kind: 'ABSORPTION_BULL', side: 'bull', priority: 3,
          badgeBg: '#0f766e',
          line1: '🛡️ VWAP ABSORPTION',
          line2: `Passive Bids @ ${pFmt(vw)}`,
          short1: '🛡️ ABSORB ▲',
          sweptLevel: null, pivotIdx: null,
          psychTitle: 'Institutional Passive Bid Absorption at VWAP',
          psychNote: `Sellers slammed into intraday VWAP (${pFmt(vw)}) and were completely absorbed (56%+ lower wick). Disciplined institutional pullback entry spot with tight risk below wick.`,
        };
        events.push(evObj);
        ensureBar(i).events.push(evObj);
      } else if (upWick / rng >= 0.56 && c.high >= vw && c.close < vw && rvols[i] >= 1.12) {
        lastTrap = i;
        const evObj = {
          idx: i, category: 'traps', kind: 'ABSORPTION_BEAR', side: 'bear', priority: 3,
          badgeBg: '#9f1239',
          line1: '🛡️ VWAP REJECTION',
          line2: `Passive Offers @ ${pFmt(vw)}`,
          short1: '🛡️ ABSORB ▼',
          sweptLevel: null, pivotIdx: null,
          psychTitle: 'Institutional Passive Offer Defense at VWAP',
          psychNote: `Buyers tested VWAP (${pFmt(vw)}) from below and hit a wall of institutional limit offers. High-R:R trend continuation setup; avoid hoping for a V-recovery.`,
        };
        events.push(evObj);
        ensureBar(i).events.push(evObj);
      }
    }
  }

  const counts = {
    bulk: events.filter(e => e.category === 'bulk').length,
    consolidation: consolidationZones.length,
    sl_hunt: events.filter(e => e.category === 'sl_hunt').length,
    traps: events.filter(e => e.category === 'traps').length + fvgs.length,
  };

  const lastIdx = n - 1;
  const activeZone = byBar[lastIdx]?.zone || (byBar[lastIdx - 1]?.zone?.status === 'ACTIVE_COIL' ? byBar[lastIdx - 1].zone : null);
  const recentEv = [...events].reverse().find(e => lastIdx - e.idx <= 3);
  const lastC = candles[lastIdx];
  const lastVw = vwap[lastIdx] || lastC.close;
  const lastSd = Math.max(std[lastIdx] || chartMeanAtr, chartMeanAtr * 0.8);
  const stretchZ = (lastC.close - lastVw) / lastSd;

  let livePsych;
  if (recentEv && recentEv.category === 'sl_hunt') {
    livePsych = {
      bg: 'rgba(139, 92, 246, 0.20)', fg: '#c4b5fd',
      tag: recentEv.side === 'bull' ? '🎯 SL HUNT REVERSAL ▲' : '🎯 BULL TRAP ALERT ▼',
      text: recentEv.psychNote,
    };
  } else if (activeZone && activeZone.status === 'ACTIVE_COIL') {
    livePsych = {
      bg: 'rgba(245, 166, 35, 0.18)', fg: 'var(--warn)',
      tag: '📦 CONSOLIDATION · HANDS OFF',
      text: activeZone.psych,
    };
  } else if (recentEv && recentEv.category === 'bulk') {
    livePsych = {
      bg: recentEv.side === 'bull' ? 'rgba(36, 186, 116, 0.18)' : 'rgba(232, 62, 73, 0.18)',
      fg: recentEv.side === 'bull' ? 'var(--bull)' : 'var(--bear)',
      tag: recentEv.side === 'bull' ? '🐋 BULK BUY SPONSORSHIP' : '🐋 BULK SELL DISTRIBUTION',
      text: recentEv.psychNote,
    };
  } else if (Math.abs(stretchZ) >= 1.85) {
    livePsych = {
      bg: 'rgba(245, 166, 35, 0.18)', fg: 'var(--warn)',
      tag: stretchZ > 0 ? `⚠️ FOMO DANGER (+${stretchZ.toFixed(1)}σ)` : `⚠️ PANIC STRETCH (${stretchZ.toFixed(1)}σ)`,
      text: stretchZ > 0
        ? `Price is +${stretchZ.toFixed(1)}σ extended above VWAP (${pFmt(lastVw)}). Do NOT FOMO-buy late Calls at the top — trail stops on existing longs or wait for VWAP/Demand pullback.`
        : `Price is ${stretchZ.toFixed(1)}σ stretched below VWAP (${pFmt(lastVw)}). Avoid chasing late Puts into oversold liquidity — wait for a bounce rejection.`,
    };
  } else {
    const lastOb = [...orderBlocks].reverse().find(ob => !ob.mitigated);
    livePsych = {
      bg: 'rgba(59, 158, 255, 0.16)', fg: 'var(--accent)',
      tag: '⚖️ DISCIPLINED EXECUTION',
      text: lastOb
        ? `Active institutional ${lastOb.kind === 'DEMAND' ? 'Demand' : 'Supply'} zone at ${pFmt(lastOb.bot)}–${pFmt(lastOb.top)} | VWAP ${pFmt(lastVw)}. Wait for A+ confluence at key levels — zero impulse trades.`
        : `Price trading near fair value (VWAP ${pFmt(lastVw)}). Patience pays: let Bulk Flow or an SL-Hunt Sweep confirm institutional intent before risking capital.`,
    };
  }

  return { consolidationZones, orderBlocks, fvgs, events, byBar, counts, livePsych };
}

function drawSmartMoneyZones(ctx, vp, col, sm, filter, scene, cfg) {
  if (!sm) return;
  const { padL, padR, w, startIdx, endIdx, xOfBar, yOf, isOptionChart } = vp;
  const barHalf = Math.max(3, (vp.plotW / vp.totalSlots) * 0.42);
  const pFmt = (v) => isOptionChart ? `₹${Number(v).toFixed(1)}` : Math.round(v).toLocaleString('en-IN');

  if (filter === 'all' || filter === 'bulk') {
    const visObs = sm.orderBlocks.filter(ob => ob.endIdx >= startIdx && ob.startIdx < endIdx && !ob.mitigated).slice(-3);
    for (const ob of visObs) {
      const obId = `zone:ob:${ob.kind}:${ob.startIdx}`;
      const lCfg = resolveLabelCfg(cfg, obId, 'cat:bulk', ob.kind === 'DEMAND' ? col.bull : col.bear);
      if (lCfg.hidden) continue;
      const x1 = xOfBar(Math.max(startIdx, ob.startIdx)) - barHalf;
      const x2 = ob.endIdx >= endIdx - 1 ? (w - padR - 2) : (xOfBar(Math.min(endIdx - 1, ob.endIdx)) + barHalf);
      if (x2 <= x1 + 6) continue;
      const yT = yOf(ob.top), yB = yOf(ob.bot);
      const boxH = Math.max(3, yB - yT);
      const clr = lCfg.color;
      const lbl = lCfg.customText || (ob.kind === 'DEMAND' ? `🐋 DEMAND ${pFmt(ob.bot)}–${pFmt(ob.top)}` : `🐋 SUPPLY ${pFmt(ob.bot)}–${pFmt(ob.top)}`);
      const fs = Math.max(8.5, Math.round(9.5 * lCfg.scale));
      ctx.save();
      ctx.fillStyle = clr;
      ctx.globalAlpha = 0.095;
      ctx.fillRect(x1, yT, x2 - x1, boxH);
      ctx.globalAlpha = 0.55;
      ctx.strokeStyle = clr;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x1, ob.kind === 'DEMAND' ? yT : yB);
      ctx.lineTo(x2, ob.kind === 'DEMAND' ? yT : yB);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.9;
      ctx.font = `700 ${fs}px ui-monospace, monospace`;
      ctx.fillStyle = clr;
      const tw = ctx.measureText(lbl).width + 6;
      const lx = Math.max(padL + 2, Math.min(w - padR - tw - 2, x2 - tw - 2 + lCfg.dx));
      const ly = (ob.kind === 'DEMAND' ? yB - fs - 4 : yT + 2) + lCfg.dy;
      ctx.textAlign = 'left';
      ctx.fillText(lbl, lx + 2, ly + fs);
      ctx.restore();
      if (scene) {
        scene.items.push({
          id: obId, kind: 'label', categoryKey: 'cat:bulk', title: `${ob.kind} Order Block`,
          text: `${lbl} (${ob.rvol?.toFixed(1) || '1.3'}x Vol)`, customText: lCfg.customText,
          color: clr, scale: lCfg.rawScale, rect: { x: lx, y: ly, w: tw, h: fs + 4 },
        });
        scene.domLabels.push({ id: obId, x: lx, y: ly, text: lbl, color: clr });
      }
    }
  }

  if (filter === 'all' || filter === 'traps') {
    const visFvgs = sm.fvgs.filter(g => g.endIdx >= startIdx && g.startIdx < endIdx).slice(-2);
    for (const g of visFvgs) {
      const fvgId = `zone:fvg:${g.kind}:${g.startIdx}`;
      const lCfg = resolveLabelCfg(cfg, fvgId, 'cat:traps', '#06b6d4');
      if (lCfg.hidden) continue;
      const x1 = xOfBar(Math.max(startIdx, g.startIdx));
      const x2 = w - padR - 2;
      if (x2 <= x1 + 8) continue;
      const yT = yOf(g.top), yB = yOf(g.bot);
      const clr = lCfg.color;
      const lbl = lCfg.customText || (g.kind === 'BULL_FVG' ? '⚡ BULL FVG' : '⚡ BEAR FVG');
      const fs = Math.max(8.5, Math.round(9 * lCfg.scale));
      ctx.save();
      ctx.fillStyle = clr;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(x1, yT, x2 - x1, Math.max(2, yB - yT));
      ctx.globalAlpha = 0.8;
      ctx.fillStyle = clr;
      ctx.font = `700 ${fs}px ui-monospace, monospace`;
      const tw = ctx.measureText(lbl).width + 6;
      const lx = Math.max(padL + 2, Math.min(w - padR - tw - 2, x2 - tw - 2 + lCfg.dx));
      const ly = (yT + yB) / 2 - fs / 2 + lCfg.dy;
      ctx.textAlign = 'left';
      ctx.fillText(lbl, lx + 2, ly + fs);
      ctx.restore();
      if (scene) {
        scene.items.push({
          id: fvgId, kind: 'label', categoryKey: 'cat:traps', title: 'Fair Value Gap (FVG)',
          text: `${lbl} (${pFmt(g.bot)}–${pFmt(g.top)})`, customText: lCfg.customText,
          color: clr, scale: lCfg.rawScale, rect: { x: lx, y: ly, w: tw, h: fs + 4 },
        });
        scene.domLabels.push({ id: fvgId, x: lx, y: ly, text: lbl, color: clr });
      }
    }
  }

  if (filter === 'all' || filter === 'consolidation') {
    for (const z of sm.consolidationZones) {
      if (z.endIdx < startIdx || z.startIdx >= endIdx) continue;
      const zId = `zone:consol:${z.startIdx}`;
      const defClr = z.status === 'BREAKOUT_UP' ? col.bull : z.status === 'BREAKDOWN_DN' ? col.bear : '#f59e0b';
      const lCfg = resolveLabelCfg(cfg, zId, 'cat:consolidation', defClr);
      if (lCfg.hidden) continue;
      const x1 = Math.max(padL + 1, xOfBar(Math.max(startIdx, z.startIdx)) - barHalf);
      const x2 = Math.min(w - padR - 2, xOfBar(Math.min(endIdx - 1, z.endIdx)) + barHalf);
      if (x2 <= x1 + 8) continue;
      const yT = yOf(z.high), yB = yOf(z.low);
      const bdrClr = lCfg.color;
      ctx.save();
      ctx.fillStyle = '#f59e0b';
      ctx.globalAlpha = z.status === 'ACTIVE_COIL' ? 0.11 : 0.075;
      ctx.fillRect(x1, yT, x2 - x1, Math.max(4, yB - yT));
      ctx.globalAlpha = 0.82;
      ctx.strokeStyle = bdrClr;
      ctx.lineWidth = 1.3;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(Math.round(x1) + 0.5, Math.round(yT) + 0.5, Math.max(4, Math.round(x2 - x1)), Math.max(4, Math.round(yB - yT)));
      ctx.setLineDash([]);
      const fs = Math.max(8.5, Math.round(9.5 * lCfg.scale));
      ctx.font = `700 ${fs}px ui-monospace, monospace`;
      const txt = lCfg.customText || ((x2 - x1) > 205 ? z.label : z.shortLabel);
      const fullTw = ctx.measureText(txt).width + 10;
      if (w - padR - 4 - x1 >= Math.min(fullTw, 48)) {
        const lx = Math.max(padL + 2, Math.min(w - padR - fullTw - 2, x1 + lCfg.dx));
        const hy = Math.max(vp.padT + 2, Math.min(vp.h - vp.padB - 16, yT - 15 + lCfg.dy));
        const hh = Math.round(fs + 5);
        ctx.globalAlpha = 0.94;
        ctx.fillStyle = col.surface;
        ctx.beginPath(); ctx.roundRect(lx, hy, fullTw, hh, 3); ctx.fill();
        ctx.strokeStyle = bdrClr; ctx.lineWidth = 1; ctx.stroke();
        ctx.fillStyle = bdrClr;
        ctx.textAlign = 'left';
        ctx.fillText(txt, lx + 5, hy + hh - 4);
        if (scene) {
          scene.items.push({
            id: zId, kind: 'label', categoryKey: 'cat:consolidation', title: 'Consolidation / Theta-Chop Box',
            text: `${z.label} · ${z.psych}`, customText: lCfg.customText,
            color: bdrClr, scale: lCfg.rawScale, rect: { x: lx, y: hy, w: fullTw, h: hh },
          });
          scene.domLabels.push({ id: zId, x: lx, y: hy, text: txt, color: bdrClr });
        }
      }
      ctx.restore();
    }
  }

  if (filter === 'all' || filter === 'sl_hunt') {
    for (const ev of sm.events) {
      if (ev.category !== 'sl_hunt' || ev.idx < startIdx || ev.idx >= endIdx) continue;
      const xSweep = xOfBar(ev.idx);
      const xPiv = ev.pivotIdx != null ? xOfBar(Math.max(startIdx, ev.pivotIdx)) : Math.max(padL, xSweep - 40);
      const yLvl = yOf(ev.sweptLevel);
      const c = vp.displayCandles[ev.idx];
      const yTip = ev.side === 'bull' ? yOf(c.low) : yOf(c.high);
      ctx.save();
      ctx.strokeStyle = '#a855f7';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(xPiv, yLvl);
      ctx.lineTo(xSweep, yLvl);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = '#e879f9';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(xSweep, yTip, 4.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }
}

function drawSmartMoneyCallouts(ctx, vp, col, sm, placedBoxes, boxHits, plotTop, plotBottom, filter, scene, cfg) {
  if (!sm || !sm.events.length) return;
  const { padL, padR, w, startIdx, endIdx, rawCandles, displayCandles, xOfBar, yOf } = vp;
  const mode = cfg?.calloutMode || 'auto';
  const badgeOp = Math.max(0.45, Math.min(1.0, Number(cfg?.badgeOpacity) || 0.94));
  const visEvents = sm.events
    .filter(ev => ev.idx >= startIdx && ev.idx < endIdx && (filter === 'all' || ev.category === filter))
    .sort((a, b) => (a.priority - b.priority) || (b.idx - a.idx))
    .slice(0, filter === 'all' ? 10 : 14);

  for (const ev of visEvents) {
    const c = displayCandles[ev.idx];
    const rc = rawCandles[ev.idx] || c;
    if (!c) continue;
    const itemId = `sm:${ev.kind}:${rc.date || ''}:${rc.timestamp}`;
    const catKey = `cat:${ev.category}`;
    const lCfg = resolveLabelCfg(cfg, itemId, catKey, ev.badgeBg);
    if (lCfg.hidden) continue;

    const x = xOfBar(ev.idx);
    const below = ev.side === 'bull';
    const anchorY = below ? yOf(c.low) + 9 : yOf(c.high) - 9;
    const f1 = Math.max(8.5, Math.round(10 * lCfg.scale));
    const f2 = Math.max(8, Math.round(9.5 * lCfg.scale));

    ctx.save();
    const l1Text = lCfg.customText || ev.line1;
    const shortText = lCfg.customText || ev.short1;
    const variants = [];
    if (mode !== 'compact' && (mode === 'full' || filter !== 'all' || ev.priority <= 2)) {
      ctx.font = `700 ${f1}px sans-serif`;
      const w1 = ctx.measureText(l1Text).width;
      ctx.font = `600 ${f2}px ui-monospace, monospace`;
      const w2 = (!lCfg.customText && ev.line2) ? ctx.measureText(ev.line2).width : 0;
      const has2 = Boolean(!lCfg.customText && ev.line2);
      variants.push({ t1: l1Text, t2: has2 ? ev.line2 : '', bw: Math.max(w1, w2) + 12, bh: has2 ? Math.round(f1 + f2 + 9) : Math.round(f1 + 8) });
    }
    ctx.font = `700 ${f1}px sans-serif`;
    variants.push({ t1: shortText, t2: '', bw: ctx.measureText(shortText).width + 10, bh: Math.round(f1 + 7) });

    let fit = null;
    for (const v of variants) {
      const bx = Math.max(padL + 2, Math.min(w - padR - v.bw - 2, x - v.bw / 2));
      for (let k = 0; k < 6 && !fit; k++) {
        const raw = below ? anchorY + k * (v.bh + 4) : anchorY - v.bh - k * (v.bh + 4);
        const by = Math.max(plotTop, Math.min(plotBottom - v.bh, raw));
        if (!boxHits(bx, by, v.bw, v.bh)) fit = { ...v, bx, by };
      }
      if (fit) break;
    }

    if (fit) {
      const bx = Math.max(padL + 1, Math.min(w - padR - fit.bw - 1, fit.bx + lCfg.dx));
      const by = Math.max(plotTop, Math.min(plotBottom - fit.bh, fit.by + lCfg.dy));
      placedBoxes.push({ x: bx, y: by, w: fit.bw, h: fit.bh });
      const tipY = below ? yOf(c.low) + 3 : yOf(c.high) - 3;
      const joinY = below ? by : by + fit.bh;
      const legX = Math.max(bx + 4, Math.min(bx + fit.bw - 4, x));
      ctx.strokeStyle = lCfg.color;
      ctx.lineWidth = 1.1;
      ctx.globalAlpha = 0.82;
      ctx.beginPath(); ctx.moveTo(x, tipY); ctx.lineTo(legX, joinY); ctx.stroke();
      ctx.globalAlpha = badgeOp;
      ctx.fillStyle = lCfg.color;
      ctx.beginPath(); ctx.roundRect(bx, by, fit.bw, fit.bh, 4); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = `700 ${f1}px sans-serif`;
      ctx.fillText(fit.t1, bx + fit.bw / 2, by + (fit.t2 ? f1 + 2 : fit.bh / 2 + f1 * 0.34));
      if (fit.t2) {
        ctx.fillStyle = 'rgba(255,255,255,0.9)';
        ctx.font = `600 ${f2}px ui-monospace, monospace`;
        ctx.fillText(fit.t2, bx + fit.bw / 2, by + f1 + f2 + 4);
      }
      if (scene) {
        const fullTxt = `${fit.t1}${fit.t2 ? ' · ' + fit.t2 : ''} (${rc.timestamp} IST) — ${ev.psychNote}`;
        scene.items.push({
          id: itemId, kind: 'label', categoryKey: catKey, title: ev.psychTitle || 'Smart Money Label',
          text: fullTxt, customText: lCfg.customText, color: lCfg.color, scale: lCfg.rawScale,
          rect: { x: bx, y: by, w: fit.bw, h: fit.bh },
        });
        scene.domLabels.push({ id: itemId, x: bx, y: by, text: `${fit.t1}${fit.t2 ? ' · ' + fit.t2 : ''}`, color: lCfg.color, bg: lCfg.color });
      }
    }
    ctx.restore();
  }
}

function renderPsychCoachBar(ui, sm, focusIdx, candles) {
  if (typeof document === 'undefined') return;
  const barEl = document.getElementById('psychCoachBar');
  if (!barEl) return;
  barEl.classList.toggle('hidden', ui.showSmartMoney === false);
  if (ui.showSmartMoney === false || !sm) return;

  const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v); };
  setTxt('smCntBulk', sm.counts.bulk);
  setTxt('smCntConsol', sm.counts.consolidation);
  setTxt('smCntHunt', sm.counts.sl_hunt);
  setTxt('smCntTraps', sm.counts.traps);
  document.querySelectorAll('#smFilterGroup [data-sm-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.smFilter === (ui.smartFilter || 'all'));
  });

  const chip = document.getElementById('psychStateChip');
  const txt = document.getElementById('psychCoachText');
  if (!chip || !txt) return;

  const barInfo = sm.byBar[focusIdx];
  const isHovering = (ui.hoverIdx >= 0 || !!ui.hoverKey) && focusIdx >= 0 && focusIdx < candles.length;
  if (isHovering && barInfo && (barInfo.events.length || barInfo.zone)) {
    const c = candles[focusIdx];
    if (barInfo.events.length) {
      const ev = barInfo.events[0];
      chip.style.background = ev.badgeBg;
      chip.style.color = '#ffffff';
      chip.textContent = `${c.timestamp} · ${ev.short1}`;
      txt.textContent = ev.psychNote;
      return;
    }
    if (barInfo.zone) {
      chip.style.background = 'rgba(245, 166, 35, 0.22)';
      chip.style.color = 'var(--warn)';
      chip.textContent = `${c.timestamp} · 📦 CONSOLIDATION`;
      txt.textContent = barInfo.zone.psych;
      return;
    }
  }
  chip.style.background = sm.livePsych.bg;
  chip.style.color = sm.livePsych.fg;
  chip.textContent = sm.livePsych.tag;
  txt.textContent = sm.livePsych.text;
}

function drawMainChart(canvas, data, ui) {
  const cfg = ensureChartCfg(ui);
  const scene = ensureScene(ui, 'main');
  const vp = getChartViewport(canvas, data, ui);
  if (!vp) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const upClr = cfg.upColor || col.bull;
  const downClr = cfg.downColor || col.bear;
  const fScale = Math.max(0.75, Math.min(1.5, Number(cfg.fontScale) || 1.0));
  const {
    padL, padR, padT, padB, plotW, plotH,
    startIdx, endIdx, minP, maxP, totalSlots, scaleMode, refOpen,
    isOptionChart, optSpec, rawCandles, displayCandles, meta,
    xOfBar, yOf,
  } = vp;
  const ev = data.evaluation || {};

  const fmtAxisLbl = (price, gridRound = false) => {
    if (scaleMode === 'percent') {
      const pct = ((price - refOpen) / Math.max(refOpen, 0.05)) * 100;
      return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
    }
    return gridRound ? formatGridPrice(price, isOptionChart) : formatAxisPrice(price, isOptionChart);
  };

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle Institutional Background Watermark
  if (cfg.showWatermark !== false) {
    ctx.save();
    const wmText = isOptionChart && optSpec ? `${optSpec.contract} · ${fmtTf(vp.tfMin)}` : `NIFTY 50 · ${fmtTf(vp.tfMin)}`;
    ctx.font = `800 ${Math.round(Math.min(plotW * 0.055, 38))}px sans-serif`;
    ctx.fillStyle = col.fg;
    ctx.globalAlpha = Math.max(0.015, Math.min(0.25, Number(cfg.watermarkOpacity) || 0.055));
    ctx.textAlign = 'center';
    ctx.fillText(wmText, padL + plotW / 2, padT + plotH * 0.54);
    ctx.restore();
  }

  // Right Y-axis & bottom time-axis separator chrome
  ctx.strokeStyle = col.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(w - padR + 0.5, 0); ctx.lineTo(w - padR + 0.5, h);
  ctx.moveTo(0, h - padB + 0.5); ctx.lineTo(w, h - padB + 0.5);
  ctx.stroke();

  const gMode = cfg.gridMode || 'both';
  const gAlpha = Math.max(0.05, Math.min(0.9, Number(cfg.gridOpacity) ?? 0.45));

  // Horizontal Price Grid & Right Price Axis Labels
  ctx.font = `${Math.round(11 * fScale)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.fillStyle = col.muted;
  ctx.textAlign = 'left';
  for (let g = 0; g <= 5; g++) {
    const p = scaleMode === 'log'
      ? Math.exp(Math.log(Math.max(0.5, minP)) + (g / 5) * (Math.log(Math.max(minP + 1e-3, maxP)) - Math.log(Math.max(0.5, minP))))
      : (minP + (g / 5) * (maxP - minP));
    const y = Math.round(yOf(p)) + 0.5;
    if (gMode === 'both' || gMode === 'h') {
      ctx.strokeStyle = col.border;
      ctx.globalAlpha = gAlpha;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.fillText(fmtAxisLbl(p, true), w - padR + 6, y + 4);
  }

  // Session Date Break Lines + Bottom Date & Time Axis
  const visibleCount = endIdx - startIdx;
  const stepT = Math.max(1, Math.floor(visibleCount / 6));
  const dateBreaks = new Set();
  for (let i = startIdx + 1; i < endIdx; i++) {
    const curD = rawCandles[i].date, prevD = rawCandles[i - 1].date;
    if ((curD && prevD && curD !== prevD) || hhmmToMins(rawCandles[i].timestamp) < hhmmToMins(rawCandles[i - 1].timestamp)) {
      dateBreaks.add(i);
      if (cfg.showSessionBreaks !== false) {
        const bx = Math.round(xOfBar(i)) + 0.5;
        ctx.save(); ctx.strokeStyle = col.accent; ctx.globalAlpha = 0.42; ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(bx, padT); ctx.lineTo(bx, h - padB); ctx.stroke(); ctx.restore();
      }
    }
  }
  ctx.textAlign = 'center';
  const firstBrk = [...dateBreaks][0];
  const skipStartForBrk = firstBrk !== undefined && (xOfBar(firstBrk) - xOfBar(startIdx)) < 98;
  let lastRightX = -999;
  for (let i = startIdx; i < endIdx; i++) {
    const isBrk = dateBreaks.has(i);
    const isTick = ((i - startIdx) % stepT === 0);
    if (!isBrk && !isTick) continue;
    if (i === startIdx && !isBrk && skipStartForBrk) continue;
    const x = Math.round(xOfBar(i)) + 0.5;
    if (!isBrk && (gMode === 'both' || gMode === 'v')) {
      ctx.strokeStyle = col.border; ctx.globalAlpha = gAlpha * 0.75;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke(); ctx.globalAlpha = 1;
    }
    const showDate = (i === startIdx || isBrk) && rawCandles[i].date;
    const lbl = showDate ? `${fmtDateShort(rawCandles[i].date)} ${rawCandles[i].timestamp}` : rawCandles[i].timestamp;
    ctx.font = showDate
      ? `700 ${Math.round(11 * fScale)}px ui-monospace, SFMono-Regular, Menlo, monospace`
      : `${Math.round(11 * fScale)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillStyle = showDate ? col.accent : col.muted;
    const hw = Math.ceil(ctx.measureText(lbl).width / 2) + 3;
    const cxClamp = Math.max(padL + hw, Math.min(w - padR - hw, x));
    if (cxClamp - hw < lastRightX + 8) continue;
    ctx.fillText(lbl, cxClamp, h - 10);
    lastRightX = cxClamp + hw;
  }

  // Indicators computed on real rawCandles
  const closes = rawCandles.map(c => c.close);
  const e1Len = Math.max(2, Math.round(cfg.ema1Period) || 9);
  const e2Len = Math.max(2, Math.round(cfg.ema2Period) || 21);
  const e3Len = Math.max(3, Math.round(cfg.ema3Period) || 50);
  const ema1 = emaSeries(closes, e1Len);
  const ema2 = emaSeries(closes, e2Len);
  const ema3 = emaSeries(closes, e3Len);
  const { vwap, std } = vwapStdSeries(rawCandles, isOptionChart ? 4 : 12);
  const stCustom = calcSupertrendSimple(rawCandles, cfg.stMult || 3.0, cfg.stPeriod || 10);
  const sm = analyzeSmartMoneyAndPsych(rawCandles, { isOpt: isOptionChart });
  ui.lastSmartMoney = sm;

  if (typeof document !== 'undefined') {
    const emaLbl = document.getElementById('lblChkEma');
    if (emaLbl) emaLbl.textContent = `EMA ${e1Len}/${e2Len}/${e3Len}`;
  }

  // Helper to draw & register selectable horizontal reference lines + text labels
  const usedRefYs = [];
  const drawSelectableHLine = (id, styleKey, price, label, defColor, defDash = 'dashed', align = 'right') => {
    if (!Number.isFinite(price) || price < minP || price > maxP) return;
    if (cfg.hiddenItems?.[id] || cfg.hiddenItems?.[styleKey]) return;
    const lStyle = resolveLineCfg(cfg, styleKey, defColor, 1.3, defDash);
    const lblCfg = resolveLabelCfg(cfg, id, styleKey, lStyle.color);
    if (lblCfg.hidden) return;
    const y = yOf(price);
    let textY = y - 4;
    for (let tries = 0; tries < 5; tries++) {
      if (!usedRefYs.some((uy) => Math.abs(uy - textY) < 13)) break;
      textY += 13;
    }
    usedRefYs.push(textY);
    const clr = lblCfg.color || lStyle.color;
    const txt = lblCfg.customText || label;
    const fs = Math.max(9, Math.round(11 * lblCfg.scale));
    ctx.save();
    ctx.setLineDash(lStyle.dash);
    ctx.strokeStyle = clr;
    ctx.lineWidth = lStyle.width;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = clr;
    ctx.font = `600 ${fs}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const tw = ctx.measureText(txt).width + 8;
    const lx = align === 'left'
      ? Math.max(padL + 4, Math.min(w - padR - tw - 4, padL + 6 + lblCfg.dx))
      : Math.max(padL + 4, Math.min(w - padR - tw - 4, w - padR - tw - 4 + lblCfg.dx));
    const ly = Math.max(padT + fs, Math.min(h - padB - 3, textY + lblCfg.dy));
    ctx.textAlign = 'left';
    ctx.fillText(txt, lx + 2, ly);
    ctx.restore();

    scene.items.push({
      id, styleKey, kind: 'label', isRefLine: true, title: label,
      text: `${txt} @ ${formatAxisPrice(price, isOptionChart)}`,
      customText: lblCfg.customText, color: clr, width: lStyle.width, dash: lStyle.dashName, scale: lblCfg.rawScale,
      rect: { x: lx, y: ly - fs, w: tw, h: fs + 4 },
      hline: { x1: padL, x2: w - padR, y },
    });
    scene.domLabels.push({ id, x: lx, y: ly - fs, text: txt, color: clr });
  };

  // Helper to queue selectable end-of-line indicator tags (flushed cleanly after candles & callouts)
  const pendingIndTags = [];
  const drawIndEndTag = (id, styleKey, shortTxt, fullTitle, priceVal, color, lineItem) => {
    if (!cfg.showIndTags || cfg.hiddenItems?.[id] || !Number.isFinite(priceVal)) return;
    const yRaw = yOf(priceVal);
    if (yRaw < padT + 4 || yRaw > h - padB - 4) return;
    const lblCfg = resolveLabelCfg(cfg, id, styleKey, color);
    if (lblCfg.hidden) return;
    pendingIndTags.push({ id, styleKey, shortTxt, fullTitle, priceVal, yRaw, lblCfg, lineItem });
  };

  // Clip main plot area for overlays & price series
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL, padT, plotW, plotH);
  ctx.clip();

  // Volume Profile Visible Range (VPVR + POC + Value Area)
  if (cfg.showVpvr) {
    const vpvr = calcVolumeProfile(rawCandles, startIdx, endIdx, cfg.vpvrBins || 18);
    if (vpvr && !cfg.hiddenItems?.['ind:poc']) {
      const maxBarW = plotW * (Math.max(8, Math.min(35, Number(cfg.vpvrWidthPct) || 18)) / 100);
      for (const r of vpvr.rows) {
        const yTop = yOf(r.high), yBot = yOf(r.low);
        const rh = Math.max(1.5, Math.abs(yBot - yTop) - 1);
        const totW = (r.vol / vpvr.maxVol) * maxBarW;
        const bullW = r.vol > 0 ? totW * (r.bullVol / r.vol) : 0;
        ctx.save();
        ctx.globalAlpha = 0.24;
        ctx.fillStyle = upClr;
        ctx.fillRect(padL, Math.min(yTop, yBot), bullW, rh);
        ctx.fillStyle = downClr;
        ctx.fillRect(padL + bullW, Math.min(yTop, yBot), Math.max(0, totW - bullW), rh);
        ctx.restore();
      }
      const pocStyle = resolveLineCfg(cfg, 'ind:poc', cfg.pocColor || '#eab308', 1.8, 'dashed');
      const yPoc = yOf(vpvr.pocPrice);
      ctx.save();
      ctx.strokeStyle = pocStyle.color;
      ctx.lineWidth = pocStyle.width;
      ctx.setLineDash(pocStyle.dash);
      ctx.beginPath(); ctx.moveTo(padL, yPoc); ctx.lineTo(w - padR, yPoc); ctx.stroke();
      ctx.setLineDash([2, 3]);
      ctx.globalAlpha = 0.55;
      for (const vaP of [vpvr.vahPrice, vpvr.valPrice]) {
        const yVa = yOf(vaP);
        ctx.beginPath(); ctx.moveTo(padL, yVa); ctx.lineTo(w - padR, yVa); ctx.stroke();
      }
      ctx.restore();
      scene.items.push({
        id: 'ind:poc', styleKey: 'ind:poc', kind: 'line', title: 'Volume Profile POC',
        text: `VPVR POC ${formatAxisPrice(vpvr.pocPrice, isOptionChart)} | VAH ${formatAxisPrice(vpvr.vahPrice, isOptionChart)} | VAL ${formatAxisPrice(vpvr.valPrice, isOptionChart)}`,
        color: pocStyle.color, width: pocStyle.width, dash: pocStyle.dashName,
        hline: { x1: padL, x2: w - padR, y: yPoc },
      });
      drawIndEndTag('lbl:poc', 'ind:poc', 'POC', 'Volume Profile POC', vpvr.pocPrice, pocStyle.color);
    }
  }

  // 15m Opening Range Breakout (ORB) & Session High/Low
  if (cfg.showOrb) {
    const orb = calcSessionOrb(rawCandles);
    if (orb && orb.sessStartIdx < endIdx && !cfg.hiddenItems?.['ind:orb']) {
      const orbStyle = resolveLineCfg(cfg, 'ind:orb', cfg.orbColor || '#06b6d4', 1.4, 'dashed');
      const x1 = xOfBar(Math.max(startIdx, orb.sessStartIdx));
      const x2 = w - padR;
      const yOh = yOf(orb.orbHigh), yOl = yOf(orb.orbLow);
      ctx.save();
      ctx.fillStyle = orbStyle.color;
      ctx.globalAlpha = 0.07;
      ctx.fillRect(x1, Math.min(yOh, yOl), Math.max(4, x2 - x1), Math.abs(yOl - yOh));
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = orbStyle.color;
      ctx.lineWidth = orbStyle.width;
      ctx.setLineDash(orbStyle.dash);
      ctx.beginPath();
      ctx.moveTo(x1, yOh); ctx.lineTo(x2, yOh);
      ctx.moveTo(x1, yOl); ctx.lineTo(x2, yOl);
      ctx.stroke();
      ctx.restore();
      scene.items.push({
        id: 'ind:orb', styleKey: 'ind:orb', kind: 'line', title: '15m Opening Range (ORB)',
        text: `15m ORB High ${formatAxisPrice(orb.orbHigh, isOptionChart)} · ORB Low ${formatAxisPrice(orb.orbLow, isOptionChart)} | Day H ${formatAxisPrice(orb.sessHigh, isOptionChart)} · Day L ${formatAxisPrice(orb.sessLow, isOptionChart)}`,
        color: orbStyle.color, width: orbStyle.width, dash: orbStyle.dashName,
        hline: { x1, x2, y: yOh },
      });
      drawIndEndTag('lbl:orb_h', 'ind:orb', 'ORB H', '15m ORB High', orb.orbHigh, orbStyle.color);
      drawIndEndTag('lbl:orb_l', 'ind:orb', 'ORB L', '15m ORB Low', orb.orbLow, orbStyle.color);
    }
  }

  // Bottom Volume Histogram Overlay (TradingView bottom 18%)
  if (ui.showVolume !== false) {
    let maxVol = 1;
    for (let i = startIdx; i < endIdx; i++) {
      maxVol = Math.max(maxVol, rawCandles[i].volume || 0);
    }
    const volMaxH = plotH * 0.18;
    const bw = Math.max(2, Math.min(12, (plotW / totalSlots) * 0.62));
    for (let i = startIdx; i < endIdx; i++) {
      const c = rawCandles[i];
      const vh = ((c.volume || 0) / maxVol) * volMaxH;
      if (vh < 1) continue;
      ctx.fillStyle = c.close >= c.open ? upClr : downClr;
      ctx.globalAlpha = 0.22;
      ctx.fillRect(xOfBar(i) - bw / 2, h - padB - vh, bw, vh);
    }
    ctx.globalAlpha = 1;
  }

  // IV Expansion / Increase Overlay Ribbon (works on BOTH Index/Spot & Option charts)
  const mainIvInfo = computeIvSeries(rawCandles, meta, isOptionChart ? optSpec : null, data);
  ui.lastMainIv = mainIvInfo;
  const mainIvRib = ui.showIv !== false ? drawIvOverlayRibbon(ctx, vp, col, mainIvInfo, scene, cfg, {
    compact: false,
    lineId: 'ind:iv_curve',
    lblId: 'lbl:iv_now',
    title: isOptionChart && optSpec ? `${optSpec.contract} IV (%)` : 'NIFTY ATM IV / VIX (%)',
  }) : null;

  // Smart Money Background Zones
  if (ui.showSmartMoney !== false) {
    drawSmartMoneyZones(ctx, vp, col, sm, ui.smartFilter || 'all', scene, cfg);
  }

  // Option Mode vs Spot Mode Reference Levels (Selectable Lines + Labels!)
  if (isOptionChart && optSpec) {
    drawSelectableHLine('lvl:opt_sl', 'lvl:opt_sl', optSpec.sl, `SL ₹${optSpec.sl.toFixed(1)}`, col.bear, 'dashed', 'right');
    drawSelectableHLine('lvl:opt_t1', 'lvl:opt_t1', optSpec.t1, `TARGET 1 ₹${optSpec.t1.toFixed(1)}`, col.bull, 'dashed', 'right');
    drawSelectableHLine('lvl:opt_t2', 'lvl:opt_t2', optSpec.t2, `TARGET 2 ₹${optSpec.t2.toFixed(1)}`, col.teal, 'dotted', 'right');
  } else {
    if (ui.showCpr) {
      const pivot = (data.pdh + data.pdl + data.prev_close) / 3;
      drawSelectableHLine('lvl:pdh', 'lvl:cpr', data.pdh, `PDH ${Math.round(data.pdh)}`, col.bear, 'dotted', 'left');
      drawSelectableHLine('lvl:pdl', 'lvl:cpr', data.pdl, `PDL ${Math.round(data.pdl)}`, col.bull, 'dotted', 'left');
      drawSelectableHLine('lvl:pivot', 'lvl:cpr', pivot, `Pivot ${Math.round(pivot)}`, col.warn, 'dotted', 'left');
    }
    if (ui.showOiWalls && ev.max_ce_oi_strike) {
      if (ev.max_ce_oi_strike === ev.max_pe_oi_strike) {
        drawSelectableHLine('lvl:oi_pin', 'lvl:oi', ev.max_ce_oi_strike, `Max CE/PE OI Pin ${ev.max_ce_oi_strike}`, col.warn, 'dashed', 'right');
      } else {
        drawSelectableHLine('lvl:ce_oi', 'lvl:oi', ev.max_ce_oi_strike, `Max CE OI ${ev.max_ce_oi_strike}`, col.bear, 'dashed', 'right');
        drawSelectableHLine('lvl:pe_oi', 'lvl:oi', ev.max_pe_oi_strike, `Max PE OI ${ev.max_pe_oi_strike}`, col.bull, 'dashed', 'right');
      }
      if (ev.max_pain && ev.max_pain !== ev.max_ce_oi_strike && ev.max_pain !== ev.max_pe_oi_strike) {
        drawSelectableHLine('lvl:max_pain', 'lvl:oi', ev.max_pain, `Max Pain ${ev.max_pain}`, col.warn, 'dashed', 'right');
      }
      if (ev.gamma_flip_strike && ev.gamma_flip_strike !== ev.max_ce_oi_strike && ev.gamma_flip_strike !== ev.max_pe_oi_strike) {
        drawSelectableHLine('lvl:gex_flip', 'lvl:oi', ev.gamma_flip_strike, `GEX Flip ${ev.gamma_flip_strike}`, col.accent, 'dashed', 'right');
      }
    }
  }

  // Bollinger Bands (BB)
  if (cfg.showBb && !cfg.hiddenItems?.['ind:bb']) {
    const bb = calcBollingerBands(closes, cfg.bbPeriod || 20, cfg.bbStd || 2.0);
    const bbStyle = resolveLineCfg(cfg, 'ind:bb', cfg.bbColor || '#a855f7', 1.35, 'solid');
    const ptsMid = [];
    ctx.save();
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(bb.upper[i]);
      i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    for (let i = endIdx - 1; i >= startIdx; i--) {
      ctx.lineTo(xOfBar(i), yOf(Math.max(0.5, bb.lower[i])));
    }
    ctx.closePath();
    ctx.fillStyle = bbStyle.color;
    ctx.globalAlpha = 0.065;
    ctx.fill();
    ctx.globalAlpha = 0.88;
    ctx.strokeStyle = bbStyle.color;
    ctx.lineWidth = bbStyle.width;
    ctx.setLineDash(bbStyle.dash);
    for (const arr of [bb.upper, bb.lower]) {
      ctx.beginPath();
      for (let i = startIdx; i < endIdx; i++) {
        const x = xOfBar(i), y = yOf(arr[i]);
        i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = Math.max(1, bbStyle.width - 0.3);
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(bb.mid[i]);
      ptsMid.push([x, y]);
      i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
    const bbItem = {
      id: 'ind:bb', styleKey: 'ind:bb', kind: 'line', title: `Bollinger Bands (${cfg.bbPeriod || 20}, ${cfg.bbStd || 2}σ)`,
      text: `BB(${cfg.bbPeriod || 20},${cfg.bbStd || 2}σ) Upper ${formatAxisPrice(bb.upper[endIdx - 1], isOptionChart)} · Mid ${formatAxisPrice(bb.mid[endIdx - 1], isOptionChart)} · Lower ${formatAxisPrice(bb.lower[endIdx - 1], isOptionChart)}`,
      color: bbStyle.color, width: bbStyle.width, dash: bbStyle.dashName, points: ptsMid,
    };
    scene.items.push(bbItem);
    drawIndEndTag('lbl:bb', 'ind:bb', 'BB', bbItem.title, bb.upper[endIdx - 1], bbStyle.color, bbItem);
  }

  // VWAP ±σ
  if (ui.showVwap && !cfg.hiddenItems?.['ind:vwap']) {
    const vwStyle = resolveLineCfg(cfg, 'ind:vwap', cfg.vwapColor || col.accent, 1.8, 'solid');
    const bMult = Number(cfg.vwapBandMult ?? 1.0);
    const ptsVw = [];
    ctx.save();
    if (bMult > 0) {
      ctx.beginPath();
      for (let i = startIdx; i < endIdx; i++) {
        const x = xOfBar(i), y = yOf(vwap[i] + std[i] * bMult);
        i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      for (let i = endIdx - 1; i >= startIdx; i--) {
        ctx.lineTo(xOfBar(i), yOf(Math.max(0.5, vwap[i] - std[i] * bMult)));
      }
      ctx.closePath();
      ctx.fillStyle = vwStyle.color;
      ctx.globalAlpha = 0.08;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = vwStyle.color;
    ctx.lineWidth = vwStyle.width;
    ctx.setLineDash(vwStyle.dash);
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(vwap[i]);
      ptsVw.push([x, y]);
      i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
    const vwItem = {
      id: 'ind:vwap', styleKey: 'ind:vwap', kind: 'line', title: `Session VWAP${bMult > 0 ? ` ±${bMult}σ` : ''}`,
      text: `VWAP ${formatAxisPrice(vwap[endIdx - 1], isOptionChart)}${bMult > 0 ? ` (±${bMult}σ: ${formatAxisPrice(vwap[endIdx - 1] - std[endIdx - 1] * bMult, isOptionChart)}–${formatAxisPrice(vwap[endIdx - 1] + std[endIdx - 1] * bMult, isOptionChart)})` : ''}`,
      color: vwStyle.color, width: vwStyle.width, dash: vwStyle.dashName, points: ptsVw,
    };
    scene.items.push(vwItem);
    drawIndEndTag('lbl:vwap', 'ind:vwap', 'VWAP', vwItem.title, vwap[endIdx - 1], vwStyle.color, vwItem);
  }

  // Triple EMA (customizable periods & colors, each individually selectable!)
  if (ui.showEma) {
    const emaSpecs = [
      { key: 'ind:ema1', lblId: 'lbl:ema1', len: e1Len, arr: ema1, defClr: cfg.ema1Color || col.teal, lw: 1.3 },
      { key: 'ind:ema2', lblId: 'lbl:ema2', len: e2Len, arr: ema2, defClr: cfg.ema2Color || col.warn, lw: 1.3 },
    ];
    if (!isOptionChart) {
      emaSpecs.push({ key: 'ind:ema3', lblId: 'lbl:ema3', len: e3Len, arr: ema3, defClr: cfg.ema3Color || col.muted, lw: 1.15 });
    }
    for (const sp of emaSpecs) {
      if (cfg.hiddenItems?.[sp.key]) continue;
      const eStyle = resolveLineCfg(cfg, sp.key, sp.defClr, sp.lw, 'solid');
      const pts = [];
      ctx.save();
      ctx.strokeStyle = eStyle.color;
      ctx.lineWidth = eStyle.width;
      ctx.setLineDash(eStyle.dash);
      ctx.beginPath();
      for (let i = startIdx; i < endIdx; i++) {
        const x = xOfBar(i), y = yOf(sp.arr[i]);
        pts.push([x, y]);
        i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
      const eItem = {
        id: sp.key, styleKey: sp.key, kind: 'line', title: `EMA (${sp.len})`,
        text: `EMA(${sp.len}) ${formatAxisPrice(sp.arr[endIdx - 1], isOptionChart)}`,
        color: eStyle.color, width: eStyle.width, dash: eStyle.dashName, points: pts,
      };
      scene.items.push(eItem);
      drawIndEndTag(sp.lblId, sp.key, `E${sp.len}`, eItem.title, sp.arr[endIdx - 1], eStyle.color, eItem);
    }
  }

  // SuperTrend (parameterized or engine meta)
  if (!isOptionChart && ui.showSt && !cfg.hiddenItems?.['ind:supertrend']) {
    const useCustomSt = Number(cfg.stPeriod || 10) !== 10 || Math.abs(Number(cfg.stMult || 3.0) - 3.0) > 0.05;
    const stStyle = resolveLineCfg(cfg, 'ind:supertrend', '', 1.85, 'solid');
    const ptsSt = [];
    ctx.save();
    ctx.lineWidth = stStyle.width;
    ctx.setLineDash(stStyle.dash);
    for (let i = startIdx + 1; i < endIdx; i++) {
      const d0 = useCustomSt ? stCustom.dirs[i - 1] : meta[i - 1]?.supertrend_dir;
      const d1 = useCustomSt ? stCustom.dirs[i] : meta[i]?.supertrend_dir;
      const v0 = useCustomSt ? stCustom.st[i - 1] : meta[i - 1]?.supertrend;
      const v1 = useCustomSt ? stCustom.st[i] : meta[i]?.supertrend;
      if (!v0 || !v1 || d0 !== d1) continue;
      ctx.strokeStyle = stStyle.color || (d1 === 1 ? upClr : downClr);
      const x0 = xOfBar(i - 1), y0 = yOf(v0), x1 = xOfBar(i), y1 = yOf(v1);
      ptsSt.push([x1, y1]);
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
    }
    ctx.restore();
    const lastStVal = useCustomSt ? stCustom.st[endIdx - 1] : meta[endIdx - 1]?.supertrend;
    const lastStDir = useCustomSt ? stCustom.dirs[endIdx - 1] : meta[endIdx - 1]?.supertrend_dir;
    const stClr = stStyle.color || (lastStDir === 1 ? upClr : downClr);
    if (ptsSt.length && lastStVal) {
      const stItem = {
        id: 'ind:supertrend', styleKey: 'ind:supertrend', kind: 'line',
        title: `SuperTrend (${cfg.stPeriod || 10}, ${cfg.stMult || 3.0})`,
        text: `SuperTrend (${lastStDir === 1 ? 'BULL' : 'BEAR'}) ${formatAxisPrice(lastStVal, false)}`,
        color: stClr, width: stStyle.width, dash: stStyle.dashName, points: ptsSt,
      };
      scene.items.push(stItem);
      drawIndEndTag('lbl:st', 'ind:supertrend', 'ST', stItem.title, lastStVal, stClr, stItem);
    }
  }

  // Price Series (7 Institutional Styles: Candles, Heikin-Ashi, Hollow, OHLC Bars, Baseline, Area, Step Line)
  const style = ui.chartStyle || 'candles';
  const bodyRatio = Math.max(0.32, Math.min(0.92, (Number(cfg.bodyWidthPct) || 66) / 100));
  const cw = Math.max(2.5, Math.min(16, (plotW / totalSlots) * bodyRatio));

  if (style === 'area' || style === 'stepline') {
    const firstX = xOfBar(startIdx);
    const lastX = xOfBar(endIdx - 1);
    const grad = ctx.createLinearGradient(0, padT, 0, h - padB);
    grad.addColorStop(0, 'rgba(59, 158, 255, 0.30)');
    grad.addColorStop(1, 'rgba(59, 158, 255, 0.02)');
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(displayCandles[i].close);
      if (i === startIdx) ctx.moveTo(x, y);
      else if (style === 'stepline') { ctx.lineTo(x, yOf(displayCandles[i - 1].close)); ctx.lineTo(x, y); }
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(lastX, h - padB);
    ctx.lineTo(firstX, h - padB);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.strokeStyle = col.accent;
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(displayCandles[i].close);
      if (i === startIdx) ctx.moveTo(x, y);
      else if (style === 'stepline') { ctx.lineTo(x, yOf(displayCandles[i - 1].close)); ctx.lineTo(x, y); }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    const lastC = displayCandles[endIdx - 1];
    ctx.fillStyle = col.accent;
    ctx.beginPath();
    ctx.arc(lastX, yOf(lastC.close), 4, 0, Math.PI * 2);
    ctx.fill();
  } else if (style === 'baseline') {
    const baseP = vwap[endIdx - 1] || refOpen;
    const yBase = Math.max(padT + 4, Math.min(h - padB - 4, yOf(baseP)));
    const firstX = xOfBar(startIdx), lastX = xOfBar(endIdx - 1);
    ctx.save();
    ctx.strokeStyle = col.muted; ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, yBase); ctx.lineTo(w - padR, yBase); ctx.stroke();
    ctx.restore();

    for (const [isTop, clr, alpha] of [[true, upClr, 0.24], [false, downClr, 0.24]]) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, isTop ? padT : yBase, plotW, Math.max(1, isTop ? (yBase - padT) : (h - padB - yBase)));
      ctx.clip();
      ctx.beginPath();
      for (let i = startIdx; i < endIdx; i++) {
        const x = xOfBar(i), y = yOf(displayCandles[i].close);
        i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.lineTo(lastX, yBase); ctx.lineTo(firstX, yBase); ctx.closePath();
      ctx.fillStyle = clr; ctx.globalAlpha = alpha; ctx.fill();
      ctx.globalAlpha = 1; ctx.strokeStyle = clr; ctx.lineWidth = 2.0;
      ctx.beginPath();
      for (let i = startIdx; i < endIdx; i++) {
        const x = xOfBar(i), y = yOf(displayCandles[i].close);
        i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }
  } else if (style === 'bars') {
    const tickW = Math.max(2.5, cw * 0.55);
    for (let i = startIdx; i < endIdx; i++) {
      const c = displayCandles[i];
      const x = Math.round(xOfBar(i)) + 0.5;
      const clr = c.close >= c.open ? upClr : downClr;
      const yH = yOf(c.high), yL = yOf(c.low), yO = yOf(c.open), yC = yOf(c.close);
      ctx.strokeStyle = clr;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, yH); ctx.lineTo(x, yL);
      ctx.moveTo(x - tickW, yO); ctx.lineTo(x, yO);
      ctx.moveTo(x, yC); ctx.lineTo(x + tickW, yC);
      ctx.stroke();
    }
  } else {
    for (let i = startIdx; i < endIdx; i++) {
      const c = displayCandles[i];
      const x = xOfBar(i);
      const wx = Math.round(x) + 0.5;
      const up = c.close >= c.open;
      const clr = up ? upClr : downClr;
      const yH = yOf(c.high), yL = yOf(c.low), yO = yOf(c.open), yC = yOf(c.close);
      const bodyTop = Math.min(yO, yC);
      const bodyH = Math.max(1.5, Math.abs(yC - yO));

      ctx.strokeStyle = clr;
      ctx.lineWidth = 1.25;
      if (style === 'hollow' && up) {
        if (cfg.showWicks !== false) {
          ctx.beginPath();
          if (yH < bodyTop) { ctx.moveTo(wx, yH); ctx.lineTo(wx, bodyTop); }
          if (yL > bodyTop + bodyH) { ctx.moveTo(wx, bodyTop + bodyH); ctx.lineTo(wx, yL); }
          ctx.stroke();
        }
        ctx.fillStyle = col.bg;
        ctx.fillRect(x - cw / 2, bodyTop, cw, bodyH);
        ctx.strokeStyle = clr;
        ctx.lineWidth = 1.4;
        ctx.strokeRect(x - cw / 2 + 0.5, bodyTop + 0.5, Math.max(1, cw - 1), Math.max(1, bodyH - 1));
      } else {
        if (cfg.showWicks !== false) {
          ctx.beginPath();
          ctx.moveTo(wx, yH);
          ctx.lineTo(wx, yL);
          ctx.stroke();
        }
        ctx.fillStyle = clr;
        ctx.fillRect(x - cw / 2, bodyTop, cw, bodyH);
        if (cfg.showBorders !== false && cw >= 5) {
          ctx.strokeStyle = clr;
          ctx.lineWidth = 0.9;
          ctx.strokeRect(x - cw / 2 + 0.5, bodyTop + 0.5, Math.max(1, cw - 1), Math.max(1, bodyH - 1));
        }
      }
    }
  }

  // =========================================================================
  // ON-CHART SIGNAL MARKERS WITH CE / PE ITM · ATM · OTM PRICES (SELECTABLE & DRAGGABLE)
  // =========================================================================
  const placedBoxes = mainIvRib && mainIvRib.pillRect ? [mainIvRib.pillRect] : [];
  const boxHits = (bx, by, bw, bh) => placedBoxes.some((p) =>
    bx < p.x + p.w + 4 && bx + bw + 4 > p.x && by < p.y + p.h + 3 && by + bh + 3 > p.y);
  const plotTop = padT + 2;
  const plotBottom = h - padB - 4;
  const cMode = cfg.calloutMode || 'auto';
  const badgeOp = Math.max(0.45, Math.min(1.0, Number(cfg.badgeOpacity) || 0.94));

  const sigStart = ui.showSignals === false ? endIdx : startIdx;
  for (let i = endIdx - 1; i >= sigStart; i--) {
    const m = meta[i];
    if (!m || !m.signal) continue;
    const c = displayCandles[i];
    const rc = rawCandles[i] || c;
    if (!c) continue;
    const sigId = `sig:${ui.chartInstrument || 'spot'}:${rc.date || ''}:${rc.timestamp}`;
    const spotBull = m.signal === 'STRONG BUY' || m.signal === 'BUY';
    const isStrong = m.signal.startsWith('STRONG');

    let line1 = '';
    let line2 = '';
    let short1 = '';
    let placeBelow = true;
    let defBg = upClr;

    if (isOptionChart && optSpec) {
      const isCe = optSpec.option_type === 'CE';
      const alignedBuy = (isCe && spotBull) || (!isCe && !spotBull);
      placeBelow = alignedBuy;
      defBg = alignedBuy ? (isStrong ? upClr : col.teal) : (isStrong ? downClr : '#c47600');
      const monTag = `${optSpec.moneyness} ${optSpec.strike} ${optSpec.option_type}`;
      line1 = alignedBuy
        ? `${isStrong ? 'STRONG BUY' : 'BUY'} ${optSpec.option_type} (${optSpec.moneyness})`
        : `EXIT / SELL ${optSpec.option_type}`;
      line2 = `${monTag} @ ₹${rc.close.toFixed(1)}`;
      short1 = alignedBuy ? `${isStrong ? 'S.BUY' : 'BUY'} ₹${rc.close.toFixed(0)}` : `EXIT ₹${rc.close.toFixed(0)}`;
    } else {
      placeBelow = spotBull;
      defBg = m.signal === 'STRONG BUY' ? upClr : m.signal === 'BUY' ? col.teal : m.signal === 'STRONG SELL' ? downClr : '#c47600';
      const op = m.option_prices;
      const sideLbl = spotBull ? 'CE' : 'PE';
      line1 = `${spotBull ? '▲' : '▼'} ${m.signal} · ${sideLbl}`;
      short1 = `${spotBull ? '▲' : '▼'} ${isStrong ? 'S.' : ''}${spotBull ? 'BUY' : 'SELL'} ${sideLbl}`;
      if (op && op.itm && op.atm && op.otm) {
        line2 = `ITM ${op.itm.strike} ₹${op.itm.ltp.toFixed(0)} | ATM ${op.atm.strike} ₹${op.atm.ltp.toFixed(0)} | OTM ${op.otm.strike} ₹${op.otm.ltp.toFixed(0)}`;
      }
    }

    const lCfg = resolveLabelCfg(cfg, sigId, 'cat:signals', defBg);
    if (lCfg.hidden) continue;

    const x = xOfBar(i);
    ctx.save();
    const anchorY = placeBelow ? yOf(c.low) + 10 : yOf(c.high) - 10;
    const f1 = Math.max(9, Math.round(11 * lCfg.scale));
    const f2 = Math.max(8.5, Math.round(11 * lCfg.scale));
    const effL1 = lCfg.customText || line1;
    const effShort = lCfg.customText || short1 || line1;

    const variants = [];
    if (cMode !== 'compact') {
      ctx.font = `700 ${f1}px sans-serif`;
      const wFull1 = ctx.measureText(effL1).width;
      ctx.font = `600 ${f2}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      const hasL2 = Boolean(!lCfg.customText && line2);
      const wFull2 = hasL2 ? ctx.measureText(line2).width : 0;
      variants.push({ l1: effL1, l2: hasL2 ? line2 : '', bw: Math.max(wFull1, wFull2) + 14, bh: hasL2 ? Math.round(f1 + f2 + 11) : Math.round(f1 + 9) });
    }
    ctx.font = `700 ${f1}px sans-serif`;
    variants.push({ l1: effShort, l2: '', bw: ctx.measureText(effShort).width + 12, bh: Math.round(f1 + 7) });

    let placed = null;
    for (const v of variants) {
      const bx = Math.max(padL + 2, Math.min(w - padR - v.bw - 2, x - v.bw / 2));
      for (let k = 0; k < 6 && !placed; k++) {
        const raw = placeBelow ? anchorY + k * (v.bh + 5) : anchorY - v.bh - k * (v.bh + 5);
        const by = Math.max(plotTop, Math.min(plotBottom - v.bh, raw));
        if (!boxHits(bx, by, v.bw, v.bh)) placed = { ...v, bx, by };
      }
      if (placed) break;
    }

    ctx.fillStyle = lCfg.color;
    ctx.strokeStyle = lCfg.color;
    ctx.lineWidth = 1.25;
    const tipY = placeBelow ? yOf(c.low) + 3 : yOf(c.high) - 3;
    ctx.beginPath();
    if (placeBelow) {
      ctx.moveTo(x, tipY); ctx.lineTo(x - 4, tipY + 6); ctx.lineTo(x + 4, tipY + 6);
    } else {
      ctx.moveTo(x, tipY); ctx.lineTo(x - 4, tipY - 6); ctx.lineTo(x + 4, tipY - 6);
    }
    ctx.closePath();
    ctx.fill();

    if (placed) {
      const { bw, bh, l1, l2 } = placed;
      const bx = Math.max(padL + 1, Math.min(w - padR - bw - 1, placed.bx + lCfg.dx));
      const by = Math.max(plotTop, Math.min(plotBottom - bh, placed.by + lCfg.dy));
      placedBoxes.push({ x: bx, y: by, w: bw, h: bh });
      const joinY = placeBelow ? by : by + bh;
      const legX = Math.max(bx + 4, Math.min(bx + bw - 4, x));
      ctx.globalAlpha = 0.85;
      ctx.beginPath(); ctx.moveTo(x, tipY + (placeBelow ? 6 : -6)); ctx.lineTo(legX, joinY); ctx.stroke();
      ctx.globalAlpha = badgeOp;

      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = `700 ${f1}px sans-serif`;
      ctx.fillText(l1, bx + bw / 2, by + (l2 ? f1 + 2 : bh / 2 + f1 * 0.35));
      if (l2) {
        ctx.font = `600 ${f2}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.fillText(l2, bx + bw / 2, by + f1 + f2 + 5);
      }
      const fullSigTxt = `${l1}${l2 ? ' — ' + l2 : ''} (${rc.timestamp} IST · Spot ${formatAxisPrice(rc.close, isOptionChart)})`;
      scene.items.push({
        id: sigId, kind: 'label', categoryKey: 'cat:signals', title: 'Strategy Signal Label',
        text: fullSigTxt, customText: lCfg.customText, color: lCfg.color, scale: lCfg.rawScale,
        rect: { x: bx, y: by, w: bw, h: bh },
      });
      scene.domLabels.push({ id: sigId, x: bx, y: by, text: `${l1}${l2 ? ' · ' + l2 : ''}`, color: lCfg.color, bg: lCfg.color });
    }
    ctx.restore();
  }

  if (ui.showSmartMoney !== false) {
    drawSmartMoneyCallouts(ctx, vp, col, sm, placedBoxes, boxHits, plotTop, plotBottom, ui.smartFilter || 'all', scene, cfg);
  }
  if (ui.showIv !== false) {
    drawIvSurgeBadges(ctx, vp, mainIvInfo, placedBoxes, boxHits, scene, cfg, {
      compact: false,
      maxBadges: 3,
      idPrefix: isOptionChart ? `iv:${ui.chartInstrument}` : 'iv:spot',
    });
  }

  ctx.restore(); // end main plot clip

  // Flush Selectable End-of-Line Indicator Tags (sorted by Y, de-overlapped against callouts & ref labels)
  if (pendingIndTags.length) {
    const usedIndTagYs = [];
    pendingIndTags.sort((a, b) => a.yRaw - b.yRaw);
    for (const tag of pendingIndTags) {
      const { id, styleKey, shortTxt, fullTitle, priceVal, yRaw, lblCfg, lineItem } = tag;
      const fs = Math.max(8.5, Math.round(9.5 * lblCfg.scale));
      const txt = lblCfg.customText || `${shortTxt} ${isOptionChart ? '₹' + priceVal.toFixed(1) : Math.round(priceVal)}`;
      ctx.save();
      ctx.font = `700 ${fs}px ui-monospace, monospace`;
      const bw = Math.ceil(ctx.measureText(txt).width) + 8;
      const bh = Math.round(fs + 5);
      const anchorX = xOfBar(endIdx - 1) + 6;
      const bx = Math.max(padL + 4, Math.min(w - padR - bw - 2, anchorX + lblCfg.dx));
      let fitBy = null;
      const hasManualMove = Math.abs(lblCfg.dx) > 1 || Math.abs(lblCfg.dy) > 1;
      if (hasManualMove) {
        fitBy = Math.max(padT + 1, Math.min(h - padB - bh - 1, yRaw - bh / 2 + lblCfg.dy));
      } else {
        for (let t = 0; t <= 16; t++) {
          const shift = t === 0 ? 0 : (t % 2 === 1 ? 1 : -1) * (bh + 3) * Math.ceil(t / 2);
          const candCy = Math.max(padT + bh / 2 + 2, Math.min(h - padB - 26 - bh / 2, yRaw + shift));
          const candBy = candCy - bh / 2;
          if (usedIndTagYs.some(uy => Math.abs(uy - candCy) < bh + 2)) continue;
          if (usedRefYs.some(ry => Math.abs((ry - 4) - candCy) < bh)) continue;
          if (boxHits(bx, candBy, bw, bh)) continue;
          fitBy = candBy;
          break;
        }
      }
      if (fitBy === null) { ctx.restore(); continue; }
      usedIndTagYs.push(fitBy + bh / 2);
      placedBoxes.push({ x: bx, y: fitBy, w: bw, h: bh });
      if (!hasManualMove && Math.abs((fitBy + bh / 2) - yRaw) > 4) {
        ctx.strokeStyle = lblCfg.color;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(Math.min(bx - 1, xOfBar(endIdx - 1) + 3), yRaw);
        ctx.lineTo(bx, fitBy + bh / 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.fillStyle = col.surface;
      ctx.globalAlpha = 0.94;
      ctx.beginPath(); ctx.roundRect(bx, fitBy, bw, bh, 3); ctx.fill();
      ctx.strokeStyle = lblCfg.color;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = lblCfg.color;
      ctx.textAlign = 'left';
      ctx.fillText(txt, bx + 4, fitBy + bh - 3.5);
      ctx.restore();

      scene.items.push({
        id, styleKey, kind: 'label', title: fullTitle,
        text: `${fullTitle}: ${formatAxisPrice(priceVal, isOptionChart)}`,
        customText: lblCfg.customText, color: lblCfg.color,
        width: lineItem?.width || 1.5, dash: lineItem?.dash || 'solid', scale: lblCfg.rawScale,
        rect: { x: bx, y: fitBy, w: bw, h: bh },
        points: lineItem?.points,
      });
      scene.domLabels.push({ id, x: bx, y: fitBy, text: txt, color: lblCfg.color });
    }
  }

  // Persistent & Draft TradingView Drawings (per chart instrument)
  const instKey = ui.chartInstrument || 'spot';
  const instDrawings = (ui.drawings && ui.drawings[instKey]) || [];
  drawUserDrawings(ctx, vp, col, instDrawings, ui.draftDrawing, data.timeframe_min, scene, cfg);

  // Quick Shift+Drag Measure Box
  if (ui.measureBox) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();
    drawMeasureOverlay(ctx, vp, col, ui.measureBox, data.timeframe_min);
    ctx.restore();
  }

  // Live Price Line, Dynamic Bull/Bear Right Price Tag & Bar Countdown Timer
  const lastC = rawCandles[rawCandles.length - 1];
  const yNow = yOf(lastC.close);
  if (yNow >= padT && yNow <= h - padB) {
    const liveClr = lastC.close >= lastC.open ? upClr : downClr;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = liveClr;
    ctx.beginPath(); ctx.moveTo(padL, yNow); ctx.lineTo(w - padR, yNow); ctx.stroke();
    ctx.setLineDash([]);

    const pillW = padR - 4;
    ctx.fillStyle = liveClr;
    ctx.beginPath();
    ctx.roundRect(w - padR + 2, yNow - 10, pillW, 19, 3);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    const liveTxt = fmtAxisLbl(lastC.close, false);
    ctx.fillText(liveTxt, w - padR + 6, yNow + 3);

    const mainCd = countdownForTf(data, vp.tfMin);
    if (mainCd) {
      ctx.fillStyle = col.surface;
      ctx.strokeStyle = liveClr;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(w - padR + 2, yNow + 10, pillW, 15, 3);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = col.fg;
      ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(mainCd, w - padR + 2 + pillW / 2, yNow + 21);
    }
    ctx.restore();
    scene.items.push({
      id: 'ind:live_ltp', styleKey: 'ind:live_ltp', kind: 'label', title: 'Live LTP Tag',
      text: `${isOptionChart && optSpec ? optSpec.contract : 'NIFTY 50'} Live LTP: ${formatAxisPrice(lastC.close, isOptionChart)} (${lastC.timestamp} IST)`,
      customText: '', color: liveClr, scale: 1,
      rect: { x: w - padR + 2, y: yNow - 10, w: pillW, h: 35 },
      hline: { x1: padL, x2: w - padR, y: yNow },
    });
  }

  // Hover & Selection Highlights (TradingView Anchor Handles on Lines & Labels!)
  drawSceneSelectionOverlay(ctx, vp, col, scene, ui, 'main');

  // True TradingView Interactive Crosshair
  const mHoverIdx = findBarIdxForHover(rawCandles, ui, vp.tfMin);
  if (mHoverIdx >= startIdx && mHoverIdx < endIdx) {
    let crossX = xOfBar(mHoverIdx);
    const ownMain = ui.hoverX >= padL && ui.hoverX <= w - padR && !ui.twinHoverKey;
    let crossY = (ownMain && ui.hoverY >= padT && ui.hoverY <= h - padB) ? ui.hoverY : yOf(displayCandles[mHoverIdx].close);
    let crossPrice = (ownMain && ui.hoverY >= padT && ui.hoverY <= h - padB) ? vp.priceFromY(ui.hoverY) : displayCandles[mHoverIdx].close;
    let snapped = false;

    if (ui.magnet && ownMain) {
      const snap = vp.snapToOhlc(ui.hoverX, crossY);
      crossX = snap.x;
      crossY = snap.y;
      crossPrice = snap.price;
      snapped = true;
    }

    ctx.save();
    ctx.setLineDash(cfg.crosshairStyle === 'solid' ? [] : cfg.crosshairStyle === 'dotted' ? [2, 2] : [4, 3]);
    ctx.strokeStyle = col.muted;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(crossX) + 0.5, padT);
    ctx.lineTo(Math.round(crossX) + 0.5, h - padB);
    ctx.moveTo(padL, Math.round(crossY) + 0.5);
    ctx.lineTo(w - padR, Math.round(crossY) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);

    if (snapped) {
      ctx.strokeStyle = col.warn;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(crossX, crossY, 4.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    drawRightAxisPill(ctx, vp, crossY, fmtAxisLbl(crossPrice, false), '#2a3140', '#ffffff');

    const hc = rawCandles[mHoverIdx];
    const ts = hc ? `${hc.date ? fmtDateFull(hc.date) + ' · ' : ''}${hc.timestamp} IST` : '';
    if (ts) {
      ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      const tw = ctx.measureText(ts).width + 14;
      const tx = Math.max(padL, Math.min(w - padR - tw, crossX - tw / 2));
      ctx.fillStyle = '#2a3140';
      ctx.beginPath();
      ctx.roundRect(tx, h - padB + 4, tw, 20, 4);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.fillText(ts, tx + tw / 2, h - padB + 18);
    }
    ctx.restore();
  }

  if (typeof document !== 'undefined') {
    syncDomTextLayer(document.getElementById('chartDomTextLayer'), scene, ui, 'main');
  }
  renderPsychCoachBar(ui, sm, mHoverIdx >= 0 ? mHoverIdx : rawCandles.length - 1, rawCandles);
}

function drawSubChart(canvas, data, ui) {
  if (!data || !data.candles || !data.candles.length) return;
  const subTf = getChartTf(data, ui, 'sub');
  const mainTf = getChartTf(data, ui, 'main');
  const { candles: subCandles, meta } = getSpotSeriesForTf(data, subTf);
  if (!meta.length) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, w, h);

  const padL = 10, padR = 78, padT = 12, padB = 14;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const total = meta.length;
  const targetBars = ui.subBars != null ? ui.subBars : (ui.visibleBars || 68);
  const count = Math.min(Math.max(14, Math.round(targetBars)), total);
  if (typeof document !== 'undefined') {
    const lbl = document.getElementById('subBarsLbl');
    if (lbl) lbl.textContent = `${count}b`;
  }
  const panOffset = (ui.subBars == null && subTf === mainTf) ? Math.max(0, Math.min(Math.max(0, total - count), Math.round(ui.panOffset || 0))) : 0;
  const endIdx = Math.max(count, total - panOffset);
  const startIdx = Math.max(0, endIdx - count);
  const len = Math.max(1, endIdx - startIdx);
  const rightPadBars = panOffset === 0 ? 4 : 0;
  const totalSlots = len + rightPadBars;
  const xOf = (j) => padL + ((j + 0.5) / totalSlots) * plotW;

  // Match right axis divider line
  ctx.strokeStyle = col.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(w - padR + 0.5, 0); ctx.lineTo(w - padR + 0.5, h);
  ctx.stroke();

  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';

  if (ui.activeSub === 'score') {
    const yOf = (sc) => padT + ((100 - sc) / 200) * plotH;
    for (const lv of [45, 0, -45]) {
      const y = Math.round(yOf(lv)) + 0.5;
      ctx.strokeStyle = lv === 0 ? col.muted : col.border;
      ctx.setLineDash(lv === 0 ? [] : [4, 4]);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = col.muted;
      ctx.fillText(lv > 0 ? `+${lv}` : `${lv}`, w - padR + 6, y + 4);
    }
    ctx.setLineDash([]);
    const bw = Math.max(3, (plotW / totalSlots) * 0.62);
    const y0 = yOf(0);
    for (let j = 0; j < len; j++) {
      const sc = (meta[startIdx + j] || { score: 0 }).score;
      const y = yOf(sc);
      ctx.fillStyle = sc >= 45 ? col.bull : sc >= 20 ? col.teal : sc <= -45 ? col.bear : sc <= -20 ? col.warn : col.muted;
      ctx.globalAlpha = Math.abs(sc) >= 20 ? 0.88 : 0.35;
      ctx.fillRect(xOf(j) - bw / 2, Math.min(y0, y), bw, Math.max(1.5, Math.abs(y - y0)));
    }
    ctx.globalAlpha = 1;
  } else if (ui.activeSub === 'rsiadx') {
    const yOf = (v) => padT + ((100 - v) / 100) * plotH;
    for (const lv of [70, 50, 30, 18]) {
      const y = Math.round(yOf(lv)) + 0.5;
      ctx.strokeStyle = col.border;
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = col.muted;
      ctx.fillText(String(lv), w - padR + 6, y + 4);
    }
    ctx.setLineDash([]);
    ctx.strokeStyle = col.accent; ctx.lineWidth = 1.7;
    ctx.beginPath();
    for (let j = 0; j < len; j++) {
      const v = (meta[startIdx + j] || { rsi: 50 }).rsi;
      j === 0 ? ctx.moveTo(xOf(j), yOf(v)) : ctx.lineTo(xOf(j), yOf(v));
    }
    ctx.stroke();
    ctx.strokeStyle = col.warn; ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let j = 0; j < len; j++) {
      const v = (meta[startIdx + j] || { adx: 20 }).adx;
      j === 0 ? ctx.moveTo(xOf(j), yOf(v)) : ctx.lineTo(xOf(j), yOf(v));
    }
    ctx.stroke();
  } else if (ui.activeSub === 'iv') {
    const isOpt = Boolean(ui.chartInstrument && ui.chartInstrument !== 'spot' && data.option_charts && data.option_charts[ui.chartInstrument]);
    const optSpec = isOpt ? getOptionSpecForTf(data, ui.chartInstrument, subTf) : null;
    const ivCs = isOpt && optSpec && optSpec.candles && optSpec.candles.length ? optSpec.candles : subCandles;
    const ivInfo = computeIvSeries(ivCs, meta, isOpt ? optSpec : null, data);
    const ivArr = ivInfo.iv || [];
    const d1Arr = ivInfo.d1 || [];
    const ceArr = ivInfo.ceIv || [];
    const peArr = ivInfo.peIv || [];
    let lo = Infinity, hi = -Infinity, maxD = 0.25;
    for (let j = 0; j < len; j++) {
      const idx = startIdx + j;
      if (idx < ivArr.length) {
        lo = Math.min(lo, ivArr[idx]);
        hi = Math.max(hi, ivArr[idx]);
        if (!isOpt && idx < ceArr.length && idx < peArr.length) {
          lo = Math.min(lo, ceArr[idx], peArr[idx]);
          hi = Math.max(hi, ceArr[idx], peArr[idx]);
        }
        maxD = Math.max(maxD, Math.abs(d1Arr[idx] || 0));
      }
    }
    if (!Number.isFinite(lo)) { lo = 12; hi = 18; }
    const padV = Math.max((hi - lo) * 0.16, 0.5);
    const minV = Math.max(4, lo - padV);
    const maxV = hi + padV;
    const yIv = (v) => padT + ((maxV - v) / Math.max(maxV - minV, 0.2)) * plotH;
    const yMid = padT + plotH * 0.54;
    const bw = Math.max(3, (plotW / totalSlots) * 0.56);

    // Subtle grid + right-axis IV % labels
    for (const frac of [0, 0.5, 1]) {
      const lv = maxV - frac * (maxV - minV);
      const y = Math.round(yIv(lv)) + 0.5;
      ctx.strokeStyle = col.border;
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = col.muted;
      ctx.fillText(`${lv.toFixed(1)}%`, w - padR + 6, y + 4);
    }
    ctx.setLineDash([]);

    // Session Open IV baseline
    if (ivInfo.sessOpen >= minV && ivInfo.sessOpen <= maxV) {
      const yBase = Math.round(yIv(ivInfo.sessOpen)) + 0.5;
      ctx.strokeStyle = 'rgba(217, 70, 239, 0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(padL, yBase); ctx.lineTo(w - padR, yBase); ctx.stroke();
      ctx.setLineDash([]);
    }

    // ΔIV Expansion Histogram (UP = Magenta/Amber IV Increase, DOWN = Cyan IV Crush)
    const barScaleH = plotH * 0.38;
    for (let j = 0; j < len; j++) {
      const idx = startIdx + j;
      const d = idx < d1Arr.length ? d1Arr[idx] : 0;
      const bh = Math.max(1.5, (Math.abs(d) / Math.max(maxD, 0.2)) * barScaleH);
      ctx.fillStyle = d >= 0.20 ? '#f59e0b' : d > 0.01 ? '#e879f9' : '#38bdf8';
      ctx.globalAlpha = d > 0.01 ? 0.62 : 0.30;
      ctx.fillRect(xOf(j) - bw / 2, d >= 0 ? yMid - bh : yMid, bw, bh);
    }
    ctx.globalAlpha = 1;

    // On Spot chart, overlay dashed CE IV (green) & PE IV (red) skew curves
    if (!isOpt && ceArr.length === ivArr.length && peArr.length === ivArr.length) {
      const drawSkew = (arr, clr) => {
        ctx.save();
        ctx.strokeStyle = clr; ctx.lineWidth = 1.1; ctx.globalAlpha = 0.65; ctx.setLineDash([3, 2]);
        ctx.beginPath();
        for (let j = 0; j < len; j++) {
          const idx = startIdx + j;
          if (idx >= arr.length) break;
          j === 0 ? ctx.moveTo(xOf(j), yIv(arr[idx])) : ctx.lineTo(xOf(j), yIv(arr[idx]));
        }
        ctx.stroke();
        ctx.restore();
      };
      drawSkew(ceArr, col.bull);
      drawSkew(peArr, col.bear);
    }

    // Primary IV % curve (thick bright magenta/amber on rising segments)
    for (let j = 1; j < len; j++) {
      const idx = startIdx + j;
      if (idx >= ivArr.length) break;
      const rising = ivArr[idx] > ivArr[idx - 1] + 0.01;
      ctx.strokeStyle = rising ? '#e879f9' : col.muted;
      ctx.lineWidth = rising ? 2.1 : 1.3;
      ctx.beginPath();
      ctx.moveTo(xOf(j - 1), yIv(ivArr[idx - 1]));
      ctx.lineTo(xOf(j), yIv(ivArr[idx]));
      ctx.stroke();
    }

    if (typeof document !== 'undefined') {
      const legEl = document.getElementById('subLegend');
      if (legEl && ivArr.length) {
        const sc = ivInfo.liveSessChg || 0;
        const arrow = sc > 0.03 ? '▲' : sc < -0.03 ? '▼' : '•';
        const tag = isOpt && optSpec ? optSpec.contract : 'ATM IV';
        legEl.textContent = `${tag} ${ivInfo.liveIv.toFixed(1)}% (${arrow}${sc >= 0 ? '+' : ''}${sc.toFixed(2)} pts) · ▲ Magenta = IV Increase · ▼ Cyan = IV Crush`;
      }
    }
  } else {
    let maxA = 10;
    for (let j = 0; j < len; j++) maxA = Math.max(maxA, Math.abs((meta[startIdx + j] || { net_oi_l: 0 }).net_oi_l));
    const yOf = (v) => padT + ((maxA - v) / (2 * maxA)) * plotH;
    const y0 = Math.round(yOf(0)) + 0.5;
    ctx.strokeStyle = col.muted;
    ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(w - padR, y0); ctx.stroke();
    ctx.fillStyle = col.muted;
    ctx.fillText(`+${maxA.toFixed(0)}L`, w - padR + 6, padT + 8);
    ctx.fillText(`-${maxA.toFixed(0)}L`, w - padR + 6, h - padB);
    const bw = Math.max(3, (plotW / totalSlots) * 0.62);
    for (let j = 0; j < len; j++) {
      const v = (meta[startIdx + j] || { net_oi_l: 0 }).net_oi_l;
      const y = yOf(v);
      ctx.fillStyle = v >= 0 ? col.bull : col.bear;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(xOf(j) - bw / 2, Math.min(y0, y), bw, Math.max(1.5, Math.abs(y - y0)));
    }
    ctx.globalAlpha = 1;
  }

  const shi = findBarIdxForHover(subCandles, ui, subTf);
  if (shi >= startIdx && shi < endIdx) {
    const hx = Math.round(xOf(shi - startIdx)) + 0.5;
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = col.muted;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(hx, 0);
    ctx.lineTo(hx, h);
    ctx.stroke();
    ctx.restore();
  }
}

function drawOiWallChart(canvas, data, ui = {}) {
  if (!canvas || !data || !data.option_chain || !data.option_chain.length) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const fullChain = data.option_chain;
  const atm = data.evaluation ? data.evaluation.atm_strike : 0;
  let chain = fullChain;
  if (ui && ui.oiVisibleStrikes != null && ui.oiVisibleStrikes < fullChain.length) {
    const keep = Math.max(6, Math.round(ui.oiVisibleStrikes));
    let atmIdx = fullChain.findIndex(r => r.strike === atm);
    if (atmIdx < 0) atmIdx = Math.floor(fullChain.length / 2);
    const sIdx = Math.max(0, Math.min(fullChain.length - keep, atmIdx - Math.floor(keep / 2)));
    chain = fullChain.slice(sIdx, sIdx + keep);
  }
  if (typeof document !== 'undefined') {
    const lbl = document.getElementById('oiZoomLbl');
    if (lbl) {
      lbl.textContent = chain.length < fullChain.length
        ? `${chain.length} Strikes (${chain[0].strike}–${chain[chain.length - 1].strike})`
        : `All ${chain.length} Strikes`;
    }
  }

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, w, h);

  const padL = 16, padR = 16, padT = 22, padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxOi = Math.max(...chain.map(r => Math.max(r.ce_oi, r.pe_oi)), 1);
  const groupW = plotW / chain.length;
  const bw = Math.max(5, Math.min(26, groupW * 0.36));

  ctx.font = '12px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillStyle = col.bear; ctx.fillRect(padL, 7, 10, 10);
  ctx.fillStyle = col.fg; ctx.fillText('Call OI (Resistance)', padL + 14, 16);
  ctx.fillStyle = col.bull; ctx.fillRect(padL + 150, 7, 10, 10);
  ctx.fillStyle = col.fg; ctx.fillText('Put OI (Support)', padL + 164, 16);

  chain.forEach((r, i) => {
    const cx = padL + (i + 0.5) * groupW;
    const ceH = (r.ce_oi / maxOi) * plotH;
    const peH = (r.pe_oi / maxOi) * plotH;
    ctx.fillStyle = col.bear;
    ctx.fillRect(cx - bw - 1, padT + plotH - ceH, bw, ceH);
    ctx.fillStyle = col.bull;
    ctx.fillRect(cx + 1, padT + plotH - peH, bw, peH);

    if (chain.length <= 12 || i % 2 === 0 || r.strike === atm) {
      ctx.fillStyle = r.strike === atm ? col.accent : col.muted;
      ctx.font = `${r.strike === atm ? '700' : '400'} 12px ui-monospace, monospace`;
      ctx.textAlign = 'center';
      ctx.fillText(String(r.strike), cx, h - 7);
    }
  });
}

function drawBacktestEquityChart(canvas, bt, ui = {}) {
  if (!canvas || !bt || !bt.v2_baseline || !bt.v3_upgraded) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const full2 = bt.v2_baseline.equity_curve || [0];
  const full3 = bt.v3_upgraded.equity_curve || [0];
  const full4 = (bt.v4_pro && bt.v4_pro.equity_curve) || null;
  const totalPts = Math.max((full4 || full3).length, 2);
  const frac = Math.max(0.2, Math.min(1.0, Number(ui && ui.btZoomFrac) || 1.0));
  const keepPts = frac >= 0.99 ? totalPts : Math.max(Math.min(3, totalPts), Math.min(totalPts - 1, Math.round(totalPts * frac)));
  const startPt = Math.max(0, totalPts - keepPts);
  const c2 = full2.slice(startPt);
  const c3 = full3.slice(startPt);
  const c4 = full4 ? full4.slice(startPt) : null;
  if (typeof document !== 'undefined') {
    const lbl = document.getElementById('btZoomLbl');
    if (lbl) {
      const shown = (c4 || c3).length;
      lbl.textContent = startPt > 0 ? `Last ${shown} / ${totalPts} Pts (${Math.round(frac * 100)}%)` : `All ${totalPts} Pts (100%)`;
    }
  }

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, w, h);

  const padL = 14, padR = 76, padT = 26, padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const allVals = [...c2, ...c3, ...(c4 || []), 0];
  let minV = Math.min(...allVals), maxV = Math.max(...allVals);
  const span = Math.max(maxV - minV, 1000);
  minV -= span * 0.12;
  maxV += span * 0.12;

  const yOf = (v) => padT + ((maxV - v) / Math.max(maxV - minV, 1)) * plotH;

  ctx.font = '600 12px sans-serif';
  ctx.textAlign = 'left';
  if (c4) {
    ctx.fillStyle = col.bull; ctx.fillRect(padL, 8, 12, 4);
    ctx.fillStyle = col.fg; ctx.fillText('v4.0 Pro Quant (32F + VRP + 35m Stop)', padL + 16, 14);
    ctx.fillStyle = col.warn; ctx.fillRect(padL + 265, 8, 12, 4);
    ctx.fillStyle = col.fg; ctx.fillText('v3.0 Instit. (28F)', padL + 281, 14);
    ctx.fillStyle = col.muted; ctx.fillRect(padL + 395, 8, 12, 4);
    ctx.fillText('v2.0 Baseline', padL + 411, 14);
  } else {
    ctx.fillStyle = col.bull; ctx.fillRect(padL, 8, 12, 4);
    ctx.fillStyle = col.fg; ctx.fillText('v3.0 Institutional (28F)', padL + 16, 14);
    ctx.fillStyle = col.muted; ctx.fillRect(padL + 190, 8, 12, 4);
    ctx.fillText('v2.0 Baseline', padL + 206, 14);
  }

  const y0 = Math.round(yOf(0)) + 0.5;
  if (y0 >= padT && y0 <= h - padB) {
    ctx.strokeStyle = col.border;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(w - padR, y0); ctx.stroke();
    ctx.font = '12px ui-monospace, monospace';
    ctx.fillStyle = col.muted;
    ctx.textAlign = 'left';
    ctx.fillText('₹0', w - padR + 6, y0 + 4);
  }
  ctx.font = '12px ui-monospace, monospace';
  ctx.fillStyle = col.muted;
  ctx.textAlign = 'left';
  ctx.fillText(`₹${Math.round(maxV).toLocaleString('en-IN')}`, w - padR + 6, padT + 6);
  ctx.fillText(`₹${Math.round(minV).toLocaleString('en-IN')}`, w - padR + 6, h - padB);

  const drawCurve = (arr, color, lw, dashed) => {
    const n = Math.max(arr.length - 1, 1);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    if (dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    arr.forEach((v, i) => {
      const x = padL + (i / n) * plotW;
      const y = yOf(v);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  };

  drawCurve(c2, col.muted, 1.5, true);
  drawCurve(c3, c4 ? col.warn : col.bull, 1.9, false);
  if (c4) drawCurve(c4, col.bull, 2.7, false);
}

/* ===========================================================================
 * ATM CALL vs ATM PUT · INTERACTIVE LIVE TWIN PREMIUM CHARTS
 * Full TradingView drag/pan history, Y-axis contract/expand, X-axis zoom, Shift+Drag measure & synced crosshair.
 * =========================================================================== */
const TWIN_BARS_MIN = 12;
const TWIN_BARS_MAX = 150;
const TWIN_BARS_DEFAULT = 42;

function ensureTwinView(ui, key) {
  return twinView(ui || {}, key);
}

function getTwinViewport(canvas, data, ui, key) {
  const legTf = getChartTf(data, ui, key);
  const spec = data && getOptionSpecForTf(data, key, legTf);
  if (!canvas || !canvas.parentElement || !spec || !spec.candles || !spec.candles.length) return null;
  const rect = canvas.parentElement.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return null;
  const w = Math.max(200, Math.floor(rect.width));
  const h = Math.max(100, Math.floor(rect.height));
  const rawCs = spec.candles;
  const dispCs = ui.chartStyle === 'heikin' ? toHeikinAshi(rawCs) : rawCs;
  const total = dispCs.length;
  const legBars = (ui.twinLegBars && ui.twinLegBars[key]) || ui.twinBars || TWIN_BARS_DEFAULT;
  const count = Math.min(total, Math.max(TWIN_BARS_MIN, Math.round(legBars)));
  const tv = ensureTwinView(ui, key);
  const maxPan = Math.max(0, total - count);
  const panOffset = tv.end ? total - twinEndIndex(rawCs, count, tv.end)
      : Math.max(0, Math.min(maxPan, Math.round(tv.panOffset || 0)));
  tv.panOffset = panOffset;
  const endIdx = Math.max(count, total - panOffset);
  const startIdx = Math.max(0, endIdx - count);
  const padL = 6, padR = 64, padT = 22, padB = 20;
  const plotW = Math.max(60, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);
  const rightPadBars = panOffset === 0 ? 3 : 0;
  const totalSlots = Math.max(1, endIdx - startIdx) + rightPadBars;
  let lo = Infinity, hi = -Infinity;
  for (let i = startIdx; i < endIdx; i++) { lo = Math.min(lo, dispCs[i].low); hi = Math.max(hi, dispCs[i].high); }
  const yScale = Math.max(0.25, Math.min(5.0, Number(tv.yScaleMult) || 1.0));
  const yPanPrice = Number(tv.yPanPrice) || 0;
  if (ui.twinShowLevels && panOffset === 0) {
    lo = Math.min(lo, spec.sl);
    hi = Math.max(hi, spec.t1);
  }
  const padP = Math.max((hi - lo) * 0.1, 1.5);
  const baseMin = Math.max(0.05, lo - padP);
  const baseMax = Math.max(baseMin + 2, hi + padP);
  const mid = (baseMin + baseMax) / 2 + yPanPrice;
  const half = ((baseMax - baseMin) / 2) / yScale;
  const minP = Math.max(0.05, mid - half);
  const maxP = Math.max(minP + 1.5, mid + half);
  const xOfBar = (i) => padL + ((i - startIdx + 0.5) / totalSlots) * plotW;
  const yOf = (p) => padT + ((maxP - p) / Math.max(maxP - minP, 1e-6)) * plotH;
  const barFromX = (px) => startIdx + ((px - padL) / Math.max(plotW, 1)) * totalSlots - 0.5;
  const priceFromY = (py) => maxP - ((py - padT) / Math.max(plotH, 1)) * (maxP - minP);
  return {
    key, tfMin: legTf, spec, cs: rawCs, dispCs, w, h, padL, padR, padT, padB, plotW, plotH,
    total, count, panOffset, maxPan, startIdx, endIdx, rightPadBars, totalSlots,
    minP, maxP, yScale, yPanPrice, xOfBar, yOf, barFromX, priceFromY,
  };
}

function drawAtmTwinChart(canvas, data, ui, key) {
  const cfg = ensureChartCfg(ui);
  const scene = ensureScene(ui, key);
  const vp = getTwinViewport(canvas, data, ui, key);
  if (!vp) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const upClr = cfg.upColor || col.bull;
  const downClr = cfg.downColor || col.bear;
  const { spec, cs, dispCs, startIdx, endIdx, padL, padR, padT, padB, plotW, xOfBar, yOf } = vp;
  const isCe = spec.option_type === 'CE';
  const sideClr = isCe ? upClr : downClr;
  const plotBottom = h - padB;
  const meta = vp.tfMin === Number(data.timeframe_min || 5) ? (data.bar_meta || []) : getSpotSeriesForTf(data, vp.tfMin).meta;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg; ctx.fillRect(0, 0, w, h);

  // Subtle interactive right price-axis & bottom time-axis bands
  const dragMode = ui.twinDrag && ui.twinDrag.key === key ? ui.twinDrag.mode : null;
  const hovZone = ui.twinHoverZone && ui.twinHoverZone.key === key ? ui.twinHoverZone.zone : null;
  if (dragMode === 'yscale' || hovZone === 'yaxis') {
    ctx.fillStyle = col.accent; ctx.globalAlpha = dragMode === 'yscale' ? 0.14 : 0.07;
    ctx.fillRect(w - padR, padT, padR, vp.plotH); ctx.globalAlpha = 1;
  }
  if (dragMode === 'xscale' || hovZone === 'xaxis') {
    ctx.fillStyle = col.accent; ctx.globalAlpha = dragMode === 'xscale' ? 0.14 : 0.07;
    ctx.fillRect(padL, plotBottom, plotW, padB); ctx.globalAlpha = 1;
  }
  ctx.strokeStyle = col.border; ctx.lineWidth = 1; ctx.globalAlpha = 0.6;
  ctx.beginPath();
  ctx.moveTo(w - padR + 0.5, padT); ctx.lineTo(w - padR + 0.5, plotBottom);
  ctx.moveTo(padL, plotBottom + 0.5); ctx.lineTo(w - padR, plotBottom + 0.5);
  ctx.stroke(); ctx.globalAlpha = 1;

  ctx.font = '600 10px ui-monospace, monospace'; ctx.textAlign = 'left'; ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g++) {
    const p = vp.minP + ((vp.maxP - vp.minP) * g) / 4;
    const y = Math.round(yOf(p)) + 0.5;
    if (cfg.gridMode !== 'none' && cfg.gridMode !== 'v') {
      ctx.strokeStyle = col.border; ctx.globalAlpha = cfg.gridOpacity ?? 0.45;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    }
    ctx.globalAlpha = 1; ctx.fillStyle = col.muted; ctx.fillText(`₹${p.toFixed(1)}`, w - padR + 5, y + 3);
  }
  const twinBreaks = new Set();
  for (let i = startIdx + 1; i < endIdx; i++) {
    if ((cs[i].date && cs[i - 1].date && cs[i].date !== cs[i - 1].date) || hhmmToMins(cs[i].timestamp) < hhmmToMins(cs[i - 1].timestamp)) {
      twinBreaks.add(i);
      if (cfg.showSessionBreaks !== false) {
        const bx = Math.round(xOfBar(i)) + 0.5;
        ctx.save(); ctx.strokeStyle = col.accent; ctx.globalAlpha = 0.4; ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.moveTo(bx, padT); ctx.lineTo(bx, plotBottom); ctx.stroke(); ctx.restore();
      }
    }
  }
  ctx.textAlign = 'center';
  const tStep = Math.max(1, Math.round(vp.count / 4));
  let prevX = -999;
  for (let i = startIdx; i < endIdx; i++) {
    const isBrk = twinBreaks.has(i);
    const isTick = ((i - startIdx) % tStep === 0) || i === endIdx - 1;
    if (!isBrk && !isTick) continue;
    if (!isBrk && (twinBreaks.has(i + 1) || twinBreaks.has(i + 2))) continue;
    const showD = (i === startIdx || isBrk) && cs[i].date;
    const lbl = showD ? `${fmtDateShort(cs[i].date)} ${cs[i].timestamp}` : cs[i].timestamp;
    ctx.font = showD ? '700 10px ui-monospace, monospace' : '600 10px ui-monospace, monospace';
    const hw = Math.ceil(ctx.measureText(lbl).width / 2) + 3;
    const cx = Math.max(padL + hw, Math.min(w - padR - hw, xOfBar(i)));
    if (cx - prevX < (isBrk ? 48 : 54)) continue;
    ctx.fillStyle = showD ? col.accent : col.muted;
    ctx.fillText(lbl, cx, h - 6);
    prevX = cx;
  }

  const twinSm = ui.showSmartMoney !== false ? analyzeSmartMoneyAndPsych(cs, { isOpt: true }) : null;
  const twinIvInfo = computeIvSeries(cs, meta, spec, data);
  const smFlt = ui.smartFilter || 'all';
  const smShow = (cat) => smFlt === 'all' || smFlt === cat;

  ctx.save();
  ctx.beginPath(); ctx.rect(padL, padT, plotW, vp.plotH); ctx.clip();

  const twinIvRib = (ui.twinShowIv !== false && ui.showIv !== false) ? drawIvOverlayRibbon(ctx, vp, col, twinIvInfo, scene, cfg, {
    compact: true,
    lineId: `twin:${key}:iv_curve`,
    lblId: `twin:${key}:iv_now`,
    title: `${spec.contract} IV (%)`,
  }) : null;

  if (twinSm) {
    const bwHalf = Math.max(2, (plotW / vp.totalSlots) * 0.42);
    if (smShow('consolidation')) {
      for (const z of twinSm.consolidationZones) {
        if (z.endIdx < startIdx || z.startIdx >= endIdx) continue;
        const x1 = Math.max(padL, xOfBar(Math.max(startIdx, z.startIdx)) - bwHalf);
        const x2 = Math.min(w - padR, xOfBar(Math.min(endIdx - 1, z.endIdx)) + bwHalf);
        const yTop = Math.max(padT + 2, yOf(z.high)), yBot = Math.min(plotBottom - 2, yOf(z.low));
        if (x2 - x1 < 8 || yBot - yTop < 4) continue;
        const bdrClr = z.status === 'BREAKOUT_UP' ? upClr : z.status === 'BREAKDOWN_DN' ? downClr : col.warn;
        ctx.save();
        ctx.fillStyle = col.warn; ctx.globalAlpha = 0.085; ctx.fillRect(x1, yTop, x2 - x1, yBot - yTop);
        ctx.strokeStyle = bdrClr; ctx.globalAlpha = 0.72; ctx.lineWidth = 1.15; ctx.setLineDash([4, 3]);
        ctx.strokeRect(Math.round(x1) + 0.5, Math.round(yTop) + 0.5, Math.round(x2 - x1), Math.round(yBot - yTop));
        ctx.setLineDash([]); ctx.globalAlpha = 0.92; ctx.fillStyle = bdrClr; ctx.font = '700 8.5px ui-monospace, monospace'; ctx.textAlign = 'left';
        if (x2 - x1 >= 42) {
          const ly = Math.max(padT + 10, yTop - 3);
          ctx.fillText(z.shortLabel, x1 + 3, ly);
          const zId = `twin:${key}:consol:${z.startIdx}`;
          scene.items.push({ id: zId, kind: 'label', categoryKey: 'cat:consolidation', title: `${spec.contract} Consolidation`, text: `${spec.contract} ${z.label}`, color: bdrClr, scale: 1, rect: { x: x1 + 2, y: ly - 10, w: 54, h: 12 } });
          scene.domLabels.push({ id: zId, x: x1 + 2, y: ly - 10, text: z.shortLabel, color: bdrClr });
        }
        ctx.restore();
      }
    }
    if (smShow('sl_hunt')) {
      for (const ev of twinSm.events) {
        if (ev.category !== 'sl_hunt' || ev.idx < startIdx || ev.idx >= endIdx || ev.sweptLevel == null) continue;
        const x1 = xOfBar(Math.max(startIdx, ev.pivotIdx ?? Math.max(0, ev.idx - 5))), x2 = xOfBar(ev.idx), yS = yOf(ev.sweptLevel);
        ctx.save();
        ctx.strokeStyle = '#a855f7'; ctx.globalAlpha = 0.8; ctx.lineWidth = 1.15; ctx.setLineDash([2, 2]);
        ctx.beginPath(); ctx.moveTo(x1, yS); ctx.lineTo(x2, yS); ctx.stroke(); ctx.setLineDash([]);
        const wy = ev.side === 'bull' ? yOf(dispCs[ev.idx].low) : yOf(dispCs[ev.idx].high);
        ctx.strokeStyle = '#e879f9'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(x2, wy, 4.2, 0, Math.PI * 2); ctx.stroke();
        ctx.restore();
      }
    }
  }

  const style = ui.chartStyle || 'candles';
  const curvePts = [];
  for (let i = startIdx; i < endIdx; i++) curvePts.push([xOfBar(i), yOf(dispCs[i].close)]);
  ctx.beginPath();
  for (let i = startIdx; i < endIdx; i++) {
    const x = xOfBar(i), y = yOf(dispCs[i].close);
    if (i === startIdx) ctx.moveTo(x, y);
    else if (style === 'stepline') { ctx.lineTo(x, yOf(dispCs[i - 1].close)); ctx.lineTo(x, y); }
    else ctx.lineTo(x, y);
  }
  ctx.lineTo(xOfBar(endIdx - 1), plotBottom); ctx.lineTo(xOfBar(startIdx), plotBottom); ctx.closePath();
  const grad = ctx.createLinearGradient(0, padT, 0, plotBottom);
  grad.addColorStop(0, sideClr); grad.addColorStop(1, 'transparent');
  ctx.globalAlpha = (style === 'area' || style === 'stepline' || style === 'baseline') ? 0.22 : 0.08;
  ctx.fillStyle = grad; ctx.fill(); ctx.globalAlpha = 1;

  if (style === 'area' || style === 'stepline' || style === 'baseline') {
    ctx.strokeStyle = sideClr; ctx.lineWidth = 1.9; ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(dispCs[i].close);
      if (i === startIdx) ctx.moveTo(x, y);
      else if (style === 'stepline') { ctx.lineTo(x, yOf(dispCs[i - 1].close)); ctx.lineTo(x, y); }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  } else if (style === 'bars') {
    const bw = Math.max(2, Math.min(12, (plotW / vp.totalSlots) * 0.64));
    const tw = Math.max(2, bw * 0.55);
    for (let i = startIdx; i < endIdx; i++) {
      const c = dispCs[i], x = Math.round(xOfBar(i)) + 0.5, clr = c.close >= c.open ? upClr : downClr;
      ctx.strokeStyle = clr; ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(x, yOf(c.high)); ctx.lineTo(x, yOf(c.low));
      ctx.moveTo(x - tw, yOf(c.open)); ctx.lineTo(x, yOf(c.open));
      ctx.moveTo(x, yOf(c.close)); ctx.lineTo(x + tw, yOf(c.close));
      ctx.stroke();
    }
  } else {
    const bw = Math.max(2, Math.min(12, (plotW / vp.totalSlots) * 0.64));
    for (let i = startIdx; i < endIdx; i++) {
      const c = dispCs[i], x = xOfBar(i), wx = Math.round(x) + 0.5, up = c.close >= c.open, clr = up ? upClr : downClr;
      const yH = yOf(c.high), yL = yOf(c.low), yT = yOf(Math.max(c.open, c.close)), yB = yOf(Math.min(c.open, c.close)), bh = Math.max(1.5, yB - yT);
      ctx.strokeStyle = clr; ctx.lineWidth = 1.15;
      if (style === 'hollow' && up) {
        ctx.beginPath();
        if (yH < yT) { ctx.moveTo(wx, yH); ctx.lineTo(wx, yT); }
        if (yL > yT + bh) { ctx.moveTo(wx, yT + bh); ctx.lineTo(wx, yL); }
        ctx.stroke();
        ctx.fillStyle = col.bg; ctx.fillRect(x - bw / 2, yT, bw, bh);
        ctx.strokeStyle = clr; ctx.lineWidth = 1.25; ctx.strokeRect(x - bw / 2 + 0.5, yT + 0.5, Math.max(1, bw - 1), Math.max(1, bh - 1));
      } else {
        ctx.beginPath(); ctx.moveTo(wx, yH); ctx.lineTo(wx, yL); ctx.stroke();
        ctx.fillStyle = clr; ctx.fillRect(x - bw / 2, yT, bw, bh);
      }
    }
  }

  if (ui.twinShowLevels) {
    ctx.font = '700 10px ui-monospace, monospace'; ctx.textAlign = 'left';
    for (const [p, defClr, lbl, sk] of [[spec.sl, downClr, 'SL', 'lvl:opt_sl'], [spec.t1, upClr, 'T1', 'lvl:opt_t1']]) {
      const lId = `twin:${key}:${lbl.toLowerCase()}`;
      if (cfg.hiddenItems?.[lId] || cfg.hiddenItems?.[sk]) continue;
      const lStyle = resolveLineCfg(cfg, sk, defClr, 1.2, 'dashed');
      const lCfg = resolveLabelCfg(cfg, lId, sk, lStyle.color);
      if (lCfg.hidden) continue;
      const y = Math.round(yOf(p)) + 0.5;
      const txt = lCfg.customText || `${lbl} ₹${Number(p).toFixed(1)}`;
      ctx.save();
      ctx.setLineDash(lStyle.dash);
      ctx.strokeStyle = lCfg.color; ctx.lineWidth = lStyle.width; ctx.globalAlpha = 0.88;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.setLineDash([]); ctx.globalAlpha = 1; ctx.fillStyle = lCfg.color;
      const tw = ctx.measureText(txt).width + 8;
      const lx = Math.max(padL + 2, Math.min(w - padR - tw - 2, padL + 4 + lCfg.dx));
      const ly = Math.max(padT + 10, Math.min(plotBottom - 3, y - 3 + lCfg.dy));
      ctx.fillText(txt, lx, ly);
      ctx.restore();
      scene.items.push({
        id: lId, styleKey: sk, kind: 'label', isRefLine: true, title: `${spec.contract} ${lbl}`,
        text: `${spec.contract} ${txt}`, customText: lCfg.customText, color: lCfg.color, width: lStyle.width, dash: lStyle.dashName, scale: lCfg.rawScale,
        rect: { x: lx, y: ly - 10, w: tw, h: 13 }, hline: { x1: padL, x2: w - padR, y },
      });
      scene.domLabels.push({ id: lId, x: lx, y: ly - 10, text: txt, color: lCfg.color });
    }
  }

  const twinPlaced = twinIvRib && twinIvRib.pillRect ? [twinIvRib.pillRect] : [];
  const twinHit = (bx, by, bw2, bh2) => twinPlaced.some(p => !(bx + bw2 + 3 < p.x || bx - 3 > p.x + p.w || by + bh2 + 2 < p.y || by - 2 > p.y + p.h));
  ctx.font = '700 9px sans-serif'; ctx.textAlign = 'center';
  for (let i = startIdx; i < endIdx; i++) {
    const m = meta[i];
    if (!m || !m.signal) continue;
    const sBull = m.signal.includes('BUY');
    const aligned = isCe ? sBull : !sBull;
    const x = xOfBar(i);
    const tsId = `twin:${key}:sig:${cs[i].timestamp}`;
    const lCfg = resolveLabelCfg(cfg, tsId, 'cat:signals', aligned ? sideClr : col.warn);
    if (lCfg.hidden) continue;
    if (aligned) {
      const y = yOf(cs[i].low) + 4;
      const tag = lCfg.customText || (m.signal.startsWith('STRONG') ? 'S.BUY' : 'BUY');
      ctx.fillStyle = lCfg.color; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 5, y + 8); ctx.lineTo(x + 5, y + 8); ctx.closePath(); ctx.fill();
      const ty = Math.min(plotBottom - 2, y + 18 + lCfg.dy);
      ctx.fillText(tag, x + lCfg.dx, ty);
      const rBox = { x: x - 18 + lCfg.dx, y: ty - 10, w: 36, h: 14 };
      twinPlaced.push(rBox);
      scene.items.push({ id: tsId, kind: 'label', categoryKey: 'cat:signals', title: `${spec.contract} Signal`, text: `${spec.contract} ${tag} @ ₹${cs[i].close.toFixed(1)} (${cs[i].timestamp} IST)`, customText: lCfg.customText, color: lCfg.color, scale: lCfg.rawScale, rect: rBox });
      scene.domLabels.push({ id: tsId, x: rBox.x, y: rBox.y, text: `${tag} ₹${cs[i].close.toFixed(0)}`, color: lCfg.color });
    } else {
      const y = yOf(cs[i].high) - 6;
      const tag = lCfg.customText || 'EXIT';
      ctx.strokeStyle = lCfg.color; ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4); ctx.moveTo(x + 4, y - 4); ctx.lineTo(x - 4, y + 4); ctx.stroke();
      const ty = Math.max(padT + 8, y - 7 + lCfg.dy);
      ctx.lineWidth = 1; ctx.fillStyle = lCfg.color; ctx.fillText(tag, x + lCfg.dx, ty);
      const rBox = { x: x - 16 + lCfg.dx, y: ty - 10, w: 32, h: 14 };
      twinPlaced.push(rBox);
      scene.items.push({ id: tsId, kind: 'label', categoryKey: 'cat:signals', title: `${spec.contract} Exit`, text: `${spec.contract} ${tag} @ ₹${cs[i].close.toFixed(1)} (${cs[i].timestamp} IST)`, customText: lCfg.customText, color: lCfg.color, scale: lCfg.rawScale, rect: rBox });
      scene.domLabels.push({ id: tsId, x: rBox.x, y: rBox.y, text: tag, color: lCfg.color });
    }
  }

  if (twinSm) {
    const visEv = twinSm.events
      .filter(ev => ev.idx >= startIdx && ev.idx < endIdx && smShow(ev.category))
      .sort((a, b) => (a.priority - b.priority) || (b.idx - a.idx))
      .slice(0, smFlt === 'all' ? 5 : 8);
    ctx.font = '700 8.5px ui-monospace, monospace';
    for (const ev of visEv) {
      const c = dispCs[ev.idx], x = xOfBar(ev.idx);
      const smId = `twin:${key}:sm:${ev.kind}:${cs[ev.idx].timestamp}`;
      const lCfg = resolveLabelCfg(cfg, smId, `cat:${ev.category}`, ev.badgeBg);
      if (lCfg.hidden) continue;
      const tag = lCfg.customText || ev.short1;
      const bw2 = Math.ceil(ctx.measureText(tag).width) + 8, bh2 = 13;
      const bx0 = Math.max(padL + 2, Math.min(w - padR - bw2 - 2, x - bw2 / 2));
      const below = ev.side === 'bull';
      const anchorY = below ? yOf(c.low) : yOf(c.high);
      let chosenY = null;
      for (let step = 0; step < 3; step++) {
        const candY = below ? anchorY + 5 + step * 14 : anchorY - bh2 - 5 - step * 14;
        if (candY < padT + 2 || candY + bh2 > plotBottom - 2) continue;
        if (!twinHit(bx0, candY, bw2, bh2)) { chosenY = candY; break; }
      }
      if (chosenY == null) continue;
      const bx = Math.max(padL + 1, Math.min(w - padR - bw2 - 1, bx0 + lCfg.dx));
      const by = Math.max(padT + 1, Math.min(plotBottom - bh2 - 1, chosenY + lCfg.dy));
      twinPlaced.push({ x: bx, y: by, w: bw2, h: bh2 });
      ctx.save();
      ctx.fillStyle = lCfg.color; ctx.globalAlpha = 0.92;
      ctx.beginPath(); ctx.roundRect(bx, by, bw2, bh2, 3); ctx.fill();
      ctx.globalAlpha = 1; ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center';
      ctx.fillText(tag, bx + bw2 / 2, by + 9.5);
      ctx.restore();
      scene.items.push({ id: smId, kind: 'label', categoryKey: `cat:${ev.category}`, title: ev.psychTitle || 'Smart Money', text: `${spec.contract} ${ev.line1} (${cs[ev.idx].timestamp} IST)`, customText: lCfg.customText, color: lCfg.color, scale: lCfg.rawScale, rect: { x: bx, y: by, w: bw2, h: bh2 } });
      scene.domLabels.push({ id: smId, x: bx, y: by, text: tag, color: lCfg.color, bg: lCfg.color });
    }
  }
  if (ui.twinShowIv !== false && ui.showIv !== false) {
    drawIvSurgeBadges(ctx, vp, twinIvInfo, twinPlaced, twinHit, scene, cfg, {
      compact: true,
      maxBadges: 2,
      idPrefix: `twin:${key}:iv`,
    });
  }
  // Shift+Drag Measure Ruler inside Option Chart
  if (ui.twinMeasure && ui.twinMeasure.key === key && ui.twinMeasure.p1 && ui.twinMeasure.p2) {
    const m = ui.twinMeasure;
    const x1 = xOfBar(m.p1.idx), y1 = yOf(m.p1.price);
    const x2 = xOfBar(m.p2.idx), y2 = yOf(m.p2.price);
    const diff = m.p2.price - m.p1.price;
    const pct = (diff / Math.max(m.p1.price, 0.05)) * 100;
    const bars = Math.abs(Math.round(m.p2.idx - m.p1.idx));
    const pnl1L = Math.round(diff * 65);
    const mClr = diff >= 0 ? upClr : downClr;
    const bx = Math.min(x1, x2), by = Math.min(y1, y2), bw = Math.max(2, Math.abs(x2 - x1)), bh = Math.max(2, Math.abs(y2 - y1));
    ctx.save();
    ctx.fillStyle = mClr; ctx.globalAlpha = 0.16; ctx.fillRect(bx, by, bw, bh);
    ctx.globalAlpha = 0.92; ctx.strokeStyle = mClr; ctx.lineWidth = 1.25; ctx.setLineDash([4, 2]);
    ctx.strokeRect(bx, by, bw, bh); ctx.setLineDash([]);
    const lbl1 = `${diff >= 0 ? '+' : ''}₹${diff.toFixed(1)} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)`;
    const lbl2 = `${bars}b · ${bars * vp.tfMin}m · 1L ${pnl1L >= 0 ? '+' : ''}₹${pnl1L.toLocaleString('en-IN')}`;
    ctx.font = '700 9.5px ui-monospace, monospace';
    const tw = Math.max(ctx.measureText(lbl1).width, ctx.measureText(lbl2).width) + 12;
    const th = 27;
    const lx = Math.max(padL + 2, Math.min(w - padR - tw - 2, (x1 + x2) / 2 - tw / 2));
    const ly = Math.max(padT + 2, Math.min(plotBottom - th - 2, by - th - 4 < padT ? by + bh + 4 : by - th - 4));
    ctx.fillStyle = col.surface; ctx.globalAlpha = 0.96;
    ctx.beginPath(); ctx.roundRect(lx, ly, tw, th, 4); ctx.fill();
    ctx.strokeStyle = mClr; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.globalAlpha = 1; ctx.fillStyle = mClr; ctx.textAlign = 'center';
    ctx.fillText(lbl1, lx + tw / 2, ly + 11);
    ctx.fillStyle = col.fg; ctx.font = '600 9px ui-monospace, monospace';
    ctx.fillText(lbl2, lx + tw / 2, ly + 22);
    ctx.restore();
  }
  ctx.restore();

  const view = twinView(ui, key);
  drawTwinAnnotations(ctx, vp, view, col.accent);
  const controls = document.getElementById(key + '-tools');
  controls.querySelector('[data-undo]').disabled = !view.marks.length;
  const last = cs[endIdx - 1];
  const status = (vp.panOffset ? 'History' : 'Live') + ' · ' + cs[startIdx].timestamp + '–' + last.timestamp + ' IST';
  const output = controls.querySelector('output');
  if (output.textContent !== status) output.textContent = status;
  const liveLast = cs[cs.length - 1];
  const lyRaw = yOf(liveLast.close);
  const ly = Math.max(padT + 2, Math.min(plotBottom - 2, lyRaw));
  ctx.save();
  if (lyRaw >= padT && lyRaw <= plotBottom) {
    ctx.setLineDash([3, 3]); ctx.strokeStyle = sideClr;
    ctx.beginPath(); ctx.moveTo(padL, lyRaw); ctx.lineTo(w - padR, lyRaw); ctx.stroke(); ctx.setLineDash([]);
    if (vp.panOffset === 0) {
      ctx.fillStyle = sideClr; ctx.globalAlpha = 0.25; ctx.beginPath(); ctx.arc(xOfBar(endIdx - 1), lyRaw, 6, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(xOfBar(endIdx - 1), lyRaw, 2.8, 0, Math.PI * 2); ctx.fill();
    }
  }
  const pillY = Math.max(padT, Math.min(plotBottom - 19, ly - 10));
  ctx.fillStyle = sideClr;
  ctx.beginPath(); ctx.roundRect(w - padR + 2, pillY, padR - 4, 19, 3); ctx.fill();
  ctx.fillStyle = '#ffffff'; ctx.font = '700 11px ui-monospace, monospace'; ctx.textAlign = 'left';
  ctx.fillText(`₹${liveLast.close.toFixed(1)}`, w - padR + 6, pillY + 13);
  const legCd = countdownForTf(data, vp.tfMin);
  if (vp.panOffset === 0 && legCd && pillY + 34 <= h) {
    ctx.fillStyle = col.surface; ctx.strokeStyle = sideClr;
    ctx.beginPath(); ctx.roundRect(w - padR + 2, pillY + 20, padR - 4, 15, 3); ctx.fill(); ctx.stroke();
    ctx.fillStyle = col.fg; ctx.font = '600 10px ui-monospace, monospace'; ctx.textAlign = 'center';
    ctx.fillText(legCd, w - padR / 2, pillY + 31);
  }
  ctx.restore();
  scene.items.push({ id: `twin:${key}:curve`, styleKey: `twin:${key}:curve`, kind: 'line', title: `${spec.contract} Premium`, text: `${spec.contract} Live LTP ₹${liveLast.close.toFixed(1)} | SL ₹${spec.sl.toFixed(1)} · T1 ₹${spec.t1.toFixed(1)}`, color: sideClr, width: 1.9, dash: 'solid', points: curvePts });

  drawSceneSelectionOverlay(ctx, vp, col, scene, ui, key);

  const hi = findBarIdxForHover(cs, ui, vp.tfMin);
  const hovering = hi >= startIdx && hi < endIdx && !dragMode;
  if (hovering) {
    const x = Math.round(xOfBar(hi)) + 0.5;
    ctx.save();
    ctx.setLineDash([4, 4]); ctx.strokeStyle = col.muted;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, plotBottom); ctx.stroke();
    const ownY = ui.twinHoverKey === key && ui.twinHoverY >= padT && ui.twinHoverY <= plotBottom;
    const cy = ownY ? ui.twinHoverY : yOf(cs[hi].close);
    const cp = ownY ? vp.priceFromY(ui.twinHoverY) : cs[hi].close;
    ctx.beginPath(); ctx.moveTo(padL, cy); ctx.lineTo(w - padR, cy); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = col.fg; ctx.beginPath(); ctx.roundRect(w - padR + 2, cy - 9, padR - 4, 18, 3); ctx.fill();
    ctx.fillStyle = col.bg; ctx.font = '700 10px ui-monospace, monospace'; ctx.textAlign = 'left';
    ctx.fillText(`₹${cp.toFixed(1)}`, w - padR + 6, cy + 4);
    const tl = `${cs[hi].date ? fmtDateShort(cs[hi].date) + ' ' : ''}${cs[hi].timestamp}`;
    const tw = ctx.measureText(tl).width + 10;
    ctx.fillStyle = col.fg; ctx.beginPath(); ctx.roundRect(Math.max(padL, Math.min(w - padR - tw, x - tw / 2)), h - padB + 2, tw, 16, 3); ctx.fill();
    ctx.fillStyle = col.bg; ctx.textAlign = 'center'; ctx.fillText(tl, Math.max(padL + tw / 2, Math.min(w - padR - tw / 2, x)), h - padB + 13);
    ctx.restore();
  }

  const li = hovering ? hi : endIdx - 1;
  const c = cs[li];
  const pc = li > 0 ? cs[li - 1].close : c.open;
  const chg = ((c.close - pc) / Math.max(pc, 0.05)) * 100;
  ctx.save();
  ctx.font = '600 10px ui-monospace, monospace'; ctx.textAlign = 'left';
  let lx = padL + 4;
  const seg = (t, clr) => { if (lx + ctx.measureText(t).width > w - padR - 2) return; ctx.fillStyle = clr; ctx.fillText(t, lx, 14); lx += ctx.measureText(t).width + 6; };
  const modeTag = hovering ? '' : (vp.panOffset > 0 ? ` HIST −${vp.panOffset}b` : ' LIVE');
  seg(`${c.date ? fmtDateShort(c.date) + ' ' : ''}${c.timestamp} (${fmtTf(vp.tfMin)})${modeTag}`, hovering ? col.fg : (vp.panOffset > 0 ? col.accent : sideClr));
  seg(`O ${c.open.toFixed(1)}`, col.muted); seg(`H ${c.high.toFixed(1)}`, col.muted); seg(`L ${c.low.toFixed(1)}`, col.muted);
  seg(`C ${c.close.toFixed(1)}`, col.fg); seg(`${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%`, chg >= 0 ? upClr : downClr);
  const ivBar = twinIvInfo && twinIvInfo.byBar ? twinIvInfo.byBar[li] : null;
  if (ivBar) {
    const sc = ivBar.sessChg || 0;
    const ar = sc > 0.03 ? '▲' : sc < -0.03 ? '▼' : '';
    const ivClr = sc >= 0.05 || ivBar.d1 >= 0.12 ? '#e879f9' : (sc <= -0.05 ? '#38bdf8' : col.muted);
    seg(`IV ${ivBar.iv.toFixed(1)}%${ar ? `(${ar}${sc >= 0 ? '+' : ''}${sc.toFixed(1)})` : ''}`, ivClr);
  }
  if (twinSm && twinSm.byBar[li]) {
    const tb = twinSm.byBar[li];
    if (tb.events && tb.events.length) seg(`[${tb.events[0].short1}]`, tb.events[0].side === 'bull' ? upClr : downClr);
    else if (tb.zone) seg(`[${tb.zone.shortLabel}]`, col.warn);
  }
  ctx.restore();

  if (typeof document !== 'undefined') {
    syncDomTextLayer(document.getElementById(key === 'ce_atm' ? 'atmCeTextLayer' : 'atmPeTextLayer'), scene, ui, key);
    const liveBtn = document.getElementById(key === 'ce_atm' ? 'btnCeJumpLive' : 'btnPeJumpLive');
    if (liveBtn) {
      liveBtn.classList.toggle('hidden', vp.panOffset <= 0);
      if (vp.panOffset > 0) liveBtn.textContent = `● −${vp.panOffset}b · Live »`;
    }
    const autoYBtn = document.getElementById(key === 'ce_atm' ? 'btnCeAutoY' : 'btnPeAutoY');
    if (autoYBtn) {
      const isManY = Math.abs(vp.yScale - 1.0) > 0.02 || Math.abs(vp.yPanPrice) > 0.05;
      autoYBtn.classList.toggle('hidden', !isManY);
      if (isManY) autoYBtn.textContent = `↕ Auto Y (${vp.yScale.toFixed(1)}x)`;
    }
  }
}

/* --- payoff.js --- */
// Expiry intrinsic values and last-price entries. All contract prices are per unit.
const payoffFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
const payoffAxis = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 });
const payoffRs = value => Number.isFinite(value) ? '₹' + payoffFmt.format(value) : 'Unbounded';

function futuresLabel(source) {
  return ({ quoted: 'Fut · quote', simulated: 'Fut · sim', synthetic: 'Fut · parity', estimated: 'Fut · estimate' })[source] || 'Fut · unverified';
}

function makePayoff(market, strategy, strike, qty) {
  if (!Number.isInteger(qty) || qty <= 0) return { error: 'Enter a positive whole number of lots.' };
  if (strategy === 'futureLong' || strategy === 'futureShort') {
    if (!['quoted', 'simulated'].includes(market.source) || !(market.future > 0)) {
      return { error: 'A quoted or simulated futures contract is required for this scenario.' };
    }
    const sign = strategy === 'futureLong' ? 1 : -1;
    return {
      pnl: exit => sign * (exit - market.future) * qty,
      levels: [market.future], breaks: [market.future], debit: null,
      loss: sign > 0 ? market.future * qty : Infinity,
      gain: sign > 0 ? Infinity : market.future * qty,
      legs: (sign > 0 ? 'Long ' : 'Short ') + (market.contract || 'index future') + ' @ ' + payoffRs(market.future),
    };
  }

  const row = market.rows.find(r => r.strike === strike);
  if (!row) return { error: 'This strike is absent from the current chain.' };
  const legs = [];
  const put = strategy === 'put' || strategy === 'bearSpread';
  const spread = strategy === 'bullSpread' || strategy === 'bearSpread';
  const side = put ? 'pe' : 'ce';
  legs.push({ row, side, sign: 1 });
  if (strategy === 'straddle') legs.push({ row, side: 'pe', sign: 1 });
  if (spread) {
    const idx = market.rows.indexOf(row) + (put ? -1 : 1);
    if (!market.rows[idx]) return { error: 'The spread needs a further out-of-the-money strike in the chain.' };
    legs.push({ row: market.rows[idx], side, sign: -1 });
  }
  for (const leg of legs) {
    if (optionPremium(leg.row, leg.side) === null) {
      return { error: 'Missing premium for ' + leg.row.strike + ' ' + leg.side.toUpperCase() + '.' };
    }
  }
  const debit = legs.reduce((sum, l) => sum + l.sign * l.row[l.side + '_ltp'], 0);
  const width = spread ? Math.abs(strike - legs[1].row.strike) : 0;
  if (spread && (debit <= 0 || debit >= width)) return { error: 'Last prices do not give a debit between zero and the spread width.' };
  const pnl = exit => qty * legs.reduce((sum, l) => {
    const intrinsic = Math.max(0, l.side === 'ce' ? exit - l.row.strike : l.row.strike - exit);
    return sum + l.sign * (intrinsic - l.row[l.side + '_ltp']);
  }, 0);
  const breaks = strategy === 'straddle' ? [strike - debit, strike + debit] : [strike + (put ? -debit : debit)];
  const gain = spread ? (width - debit) * qty : put ? Math.max(0, pnl(0)) : Infinity;
  return {
    pnl, levels: legs.map(l => l.row.strike), breaks: breaks.filter(k => k >= 0),
    debit: debit * qty, loss: debit * qty, gain,
    legs: legs.map(l => (l.sign > 0 ? 'Buy ' : 'Sell ') + payoffFmt.format(l.row.strike) + ' ' + l.side.toUpperCase() + ' @ ' + payoffRs(l.row[l.side + '_ltp'])).join('  ·  '),
  };
}

// Use CSS pixel coordinates on both standard and high-density displays.
function payoffCanvas(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return null;
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.font = '12px monospace';
  return { ctx, w, h };
}

function optionPremium(row, side) {
  const price = row[side + '_ltp'];
  return row[side + '_has_price'] !== false && Number.isFinite(price) && price > 0 ? price : null;
}

function drawPremiumCurve(canvas, market, selected, ink) {
  const surface = payoffCanvas(canvas);
  if (!surface || !market.rows.length) return;
  const { ctx, w, h } = surface;
  const rows = market.rows;
  const low = rows[0].strike, high = rows.at(-1).strike;
  const x = strike => high === low ? w / 2 : 50 + (w - 68) * (strike - low) / (high - low);
  const peak = Math.max(1, ...rows.flatMap(r => [optionPremium(r, 'ce'), optionPremium(r, 'pe')]));
  const y = price => h - 23 - (h - 48) * price / peak;

  ctx.fillStyle = ink;
  for (const value of [0, peak / 2, peak]) {
    ctx.fillText(String(Math.round(value)), 3, y(value) + 3);
    ctx.strokeStyle = '#8794a644';
    ctx.beginPath(); ctx.moveTo(45, y(value)); ctx.lineTo(w - 12, y(value)); ctx.stroke();
  }
  ctx.fillText(payoffFmt.format(low), x(low) - 20, h - 4);
  if (high !== low) {
    ctx.textAlign = 'right';
    ctx.fillText(payoffFmt.format(high), w - 4, h - 4);
    ctx.textAlign = 'left';
  }
  for (const [price, color] of [[market.spot, '#90a0b5'], [market.future, '#c38cff']]) {
    if (!(price >= low && price <= high)) continue;
    ctx.strokeStyle = color;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(x(price), 12); ctx.lineTo(x(price), h - 23); ctx.stroke();
  }
  ctx.setLineDash([]);
  for (const [side, color] of [['ce', '#159f83'], ['pe', '#e88243']]) {
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 2;
    let previous = null;
    for (const row of rows) {
      const price = optionPremium(row, side);
      if (price === null) { previous = null; continue; }
      const px = x(row.strike), py = y(price);
      if (previous) {
        ctx.beginPath(); ctx.moveTo(...previous); ctx.lineTo(px, py); ctx.stroke();
      }
      ctx.beginPath(); ctx.arc(px, py, row.strike === selected ? 4.5 : 2, 0, 2 * Math.PI); ctx.fill();
      previous = [px, py];
    }
  }
  ctx.lineWidth = 1;
}

function createPayoffDesk(host, lotSize) {
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host{display:block;margin:12px 0 16px;color:var(--fg,var(--foreground,inherit));font:inherit}
      section{border:1px solid var(--border,#526278);border-radius:10px;padding:14px}
      header,.controls,.stats,.scenario{display:flex;align-items:center;gap:10px 18px;flex-wrap:wrap}
      header{justify-content:space-between}h3{margin:0;font-size:16px}
      label,.metric{display:grid;gap:4px}small,label,.terms{font-size:12px}
      select,button,input{font:inherit;color:inherit}select,button,input[type=number]{padding:5px 8px;border:1px solid var(--border,#536178);border-radius:5px;background:var(--surface-2,var(--card,#172538))}
      button{cursor:pointer}input[type=number]{width:5em}input[type=range]{flex:1;min-width:100px}
      .controls,.stats,.terms{margin-top:10px}.stats{align-items:start}.metric{min-width:80px}
      .metric span,.terms,small{color:var(--fg-muted,var(--muted-foreground,#94a3b8))}.metric strong,output{font-variant-numeric:tabular-nums}
      canvas{display:block;width:100%;height:185px;cursor:crosshair;touch-action:pan-y}
      .scenario{font-size:13px}.error{padding:12px 0}output{font-weight:bold}
      #premiums{height:145px}#premiumRead{display:block;min-height:1.5em}
      .legend{display:flex;gap:12px;flex-wrap:wrap;font-size:12px}.legend b{margin-right:3px}
      .curve{margin:10px 0 16px;border-bottom:1px solid var(--border);padding-bottom:12px}
    </style>
    <section aria-label="Derivatives scenario analysis">
      <header><h3>Derivatives pricing</h3><button type="button" id="hold" aria-pressed="false">Freeze prices</button></header>
      <small id="market"></small>
      <div class="curve"><div class="legend" aria-label="Premium chart legend"><strong>Premium by strike (₹)</strong>
        <span><b style="color:#159f83">●</b>Call</span><span><b style="color:#e88243">●</b>Put</span>
        <span><b style="color:#90a0b5">┊</b>Spot</span><span><b style="color:#c38cff">┊</b>Futures reference</span>
      </div><canvas id="premiums" aria-label="Call and put premiums by strike. Click to select a strike or use the Buy strike selector below."></canvas>
      <output id="premiumRead"></output></div>
      <h3>Strategy payoff</h3><div class="controls">
        <label>Strategy<select id="strategy">
          <option value="call">Long call</option><option value="put">Long put</option><option value="straddle">Long straddle</option>
          <option value="bullSpread">Bull call spread</option><option value="bearSpread">Bear put spread</option>
          <option value="futureLong">Long future</option><option value="futureShort">Short future</option>
        </select></label>
        <label>Buy strike<select id="strike"></select></label>
        <label>Lots<input id="lots" type="number" min="1" max="1000" step="1" value="1"></label>
      </div>
      <p class="terms" id="legs"></p>
      <div id="result"><div class="stats">
        <div class="metric"><span>Premium paid</span><strong id="debit"></strong></div>
        <div class="metric"><span>Breakeven</span><strong id="breaks"></strong></div>
        <div class="metric"><span>Max loss</span><strong id="loss"></strong></div>
        <div class="metric"><span>Max profit</span><strong id="gain"></strong></div>
      </div>
      <canvas id="payoff" aria-label="Scenario profit and loss curve. Use the exit price slider to inspect values."></canvas>
      <div class="scenario"><label for="exit" id="exitLabel">Expiry spot</label><input type="range" id="exit" step="0.05">
        <output id="reading" for="exit"></output><button type="button" id="reset">Recenter</button></div>
      <small>Gross P&amp;L at the selected exit price. Excludes fees, slippage and funding.</small></div>
    </section>`;
  const el = id => root.getElementById(id);
  const canvas = el('payoff');
  const premiums = el('premiums');
  let hoverStrike = null, activeStrike;
  const money = payoffFmt.format;
  let market, latest, identity, frozen = false, strikeList, scenario = null, model, range;
  const futureMode = () => el('strategy').value.startsWith('future');
  function hold(value) {
    frozen = value;
    el('hold').textContent = frozen ? 'Resume prices' : 'Freeze prices';
    el('hold').setAttribute('aria-pressed', String(frozen));
  }
  function render() {
    if (!market) return;
    const { rows, spot, future, source, expiry } = market;
    const strikes = rows.map(r => r.strike);
    const pinned = el('strike').value || 'atm';
    const listKey = strikes.join(',');
    if (listKey !== strikeList) {
      strikeList = listKey;
      el('strike').replaceChildren(new Option('Follow ATM', 'atm'));
      for (const k of strikes) el('strike').add(new Option(money(k), String(k)));
      if (pinned !== 'atm' && !strikes.includes(Number(pinned))) el('strike').add(new Option(money(Number(pinned)) + ' (missing)', pinned));
      el('strike').value = pinned;
    }
    const atm = rows.reduce((best, r) => !best || Math.abs(r.strike - spot) < Math.abs(best.strike - spot) ? r : best, null);
    const strike = pinned === 'atm' ? atm?.strike : Number(pinned);
    activeStrike = strike;
    drawPremiums();
    const lots = el('lots').valueAsNumber;
    el('market').textContent = [expiry, 'Spot ' + money(spot), futuresLabel(source) + ' ' + (future > 0 ? money(future) : '—'),
      'Basis ' + (future > 0 ? money(future - spot) + ' pts' : '—'), frozen ? 'Prices frozen' : 'Latest prices'].filter(Boolean).join('  ·  ');
    el('strike').disabled = futureMode();
    model = makePayoff(market, el('strategy').value, strike, Number.isInteger(lots) && lots <= 1000 ? lotSize * lots : 0);
    el('legs').textContent = model.error || model.legs + '  ·  ' + money(lotSize * lots) + ' units';
    el('result').hidden = Boolean(model.error);
    if (model.error) return;
    el('debit').textContent = model.debit === null ? '—' : payoffRs(model.debit);
    el('breaks').textContent = model.breaks.map(money).join(' / ') || 'None';
    el('loss').textContent = payoffRs(model.loss);
    el('gain').textContent = payoffRs(model.gain);
    el('exitLabel').textContent = futureMode() ? 'Futures exit price' : 'Expiry spot';
    const center = futureMode() ? future : spot;
    const pad = Math.max(center * 0.008, 50);
    range = [Math.max(0, Math.floor((Math.min(center, ...model.levels, ...model.breaks) - pad) / 10) * 10),
      Math.ceil((Math.max(center, ...model.levels, ...model.breaks) + pad) / 10) * 10];
    el('exit').min = range[0]; el('exit').max = range[1];
    el('exit').value = scenario ?? center;
    draw();
  }
  function draw() {
    if (!model || model.error) return;
    const exit = el('exit').valueAsNumber;
    el('reading').textContent = money(exit) + '  →  ' + payoffRs(model.pnl(exit));
    const surface = payoffCanvas(canvas);
    if (!surface) return;
    const { ctx, w, h } = surface;
    const [lo, hi] = range;
    const left = 60, right = w - 16;
    const prices = [lo, ...model.levels, ...model.breaks, hi].sort((a, b) => a - b);
    const outcomes = prices.map(model.pnl);
    const bottom = Math.min(0, ...outcomes), top = Math.max(0, ...outcomes);
    const x = price => left + (right - left) * (price - lo) / (hi - lo);
    const y = pnl => h - 26 - (h - 54) * (pnl - bottom) / (top - bottom || 1);

    function line(x1, y1, x2, y2, color, width = 1) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    function dot(price, pnl, color, radius) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x(price), y(pnl), radius, 0, 2 * Math.PI);
      ctx.fill();
    }

    ctx.fillStyle = getComputedStyle(el('market')).color;
    ctx.fillText('P&L (₹)', 2, 14);
    ctx.fillText(money(lo), left, h - 6);
    ctx.textAlign = 'right';
    ctx.fillText(money(hi), right, h - 6);
    for (const value of [top, bottom]) {
      ctx.fillText(payoffAxis.format(value), left - 6, y(value) + 4);
      line(left, y(value), right, y(value), '#8794a644');
    }
    ctx.textAlign = 'left';
    line(left, y(0), right, y(0), '#8392a7');
    for (let i = 1; i < prices.length; i++) {
      const color = outcomes[i] + outcomes[i - 1] >= 0 ? '#14aa84' : '#e06464';
      line(x(prices[i - 1]), y(outcomes[i - 1]), x(prices[i]), y(outcomes[i]), color, 2.5);
    }
    for (const be of model.breaks) dot(be, 0, '#8594aa', 3);
    line(x(exit), 20, x(exit), h - 23, '#8092a9');
    const pnl = model.pnl(exit);
    dot(exit, pnl, pnl >= 0 ? '#14aa84' : '#e06464', 4);
  }
  canvas.addEventListener('pointermove', inspect);
  canvas.addEventListener('pointerdown', inspect);
  function inspect(e) {
    if (!model || model.error) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - 60) / Math.max(1, rect.width - 76)));
    el('exit').value = range[0] + ratio * (range[1] - range[0]);
    scenario = el('exit').valueAsNumber;
    draw();
  }
  el('exit').addEventListener('input', () => { scenario = el('exit').valueAsNumber; draw(); });
  el('reset').addEventListener('click', () => { scenario = null; render(); });
  for (const id of ['strategy','strike','lots']) el(id).addEventListener('input', render);
  el('hold').addEventListener('click', () => {
    hold(!frozen);
    if (!frozen) market = latest;
    render();
  });
  function drawPremiums() {
    if (!market) return;
    const selected = market.rows.find(r => r.strike === (hoverStrike ?? activeStrike));
    const price = side => selected ? optionPremium(selected, side) : null;
    const call = price('ce'), put = price('pe');
    const show = v => v === null ? '—' : payoffRs(v);
    el('premiumRead').textContent = selected ? money(selected.strike) + ' strike · Call ' + show(call) +
      ' · Put ' + show(put) + ' · Straddle ' + show(call !== null && put !== null ? call + put : null) : 'No strike selected';
    drawPremiumCurve(premiums, market, selected?.strike, getComputedStyle(el('market')).color);
  }
  function strikeAtPointer(event) {
    const rows = market?.rows;
    if (!rows?.length) return null;
    const bounds = premiums.getBoundingClientRect();
    const ratio = (event.clientX - bounds.left - 50) / Math.max(1, bounds.width - 68);
    const target = rows[0].strike + ratio * (rows.at(-1).strike - rows[0].strike);
    return rows.reduce((a, b) => Math.abs(a.strike - target) <= Math.abs(b.strike - target) ? a : b).strike;
  }
  premiums.addEventListener('pointermove', event => { hoverStrike = strikeAtPointer(event); drawPremiums(); });
  premiums.addEventListener('pointerleave', () => { hoverStrike = null; drawPremiums(); });
  premiums.addEventListener('click', event => {
    const strike = strikeAtPointer(event);
    if (strike === null) return;
    el('strike').value = String(strike);
    render();
  });
  new ResizeObserver(draw).observe(canvas);
  new ResizeObserver(drawPremiums).observe(premiums);
  return snapshot => {
    const key = [snapshot.expiry, snapshot.feed, snapshot.source, snapshot.contract].join('|');
    if (key !== identity) {
      identity = key;
      scenario = null;
      hoverStrike = null;
      hold(false);
      el('strike').value = 'atm';
    }
    latest = { ...snapshot, rows: [...snapshot.rows].sort((a, b) => a.strike - b.strike) };
    if (!frozen) { market = latest; render(); }
  };
}

/* --- signal-audit.js --- */
// Keep the native disclosure and its focus intact as snapshots arrive.
function renderSignalAudit(ev, showRisk = false) {
  const panel = document.getElementById('strongAudit');
  const risk = document.getElementById('gatesAuditList');
  const checks = Object.entries(ev.gates || {});
  const ready = checks.length && ev.gate_details && Number.isFinite(ev.strong_threshold);
  panel.hidden = !ready;
  if (!ready) {
    if (showRisk) risk.textContent = 'Waiting for scanner checks.';
    return;
  }
  const failed = checks.filter(([, ok]) => !ok).map(([name]) => name);
  const sign = ev.strong_side === 'PE' ? '≤ −' : '≥ +';
  const title = `Strong ${ev.strong_side} checks`;
  const target = `Score ${sign}${ev.strong_threshold.toFixed(1)}`;
  const count = `${checks.length - failed.length}/${checks.length}`;
  const reason = ev.entry_block_reason || (failed.length
    ? `Pending · ${failed.slice(0, 2).join(' · ')}${failed.length > 2 ? ` +${failed.length - 2}` : ''}`
    : 'All checks passed');
  const plan = ev.threshold_adjustments || {};
  const changes = [['session', 'session'], ['range', 'late entry'], ['flow', '15m flow']]
    .filter(([key]) => plan[key])
    .map(([key, label]) => `${plan[key] > 0 ? '+' : '−'}${Math.abs(plan[key]).toFixed(1)} ${label}`);
  const explanation = ['Base 45.0', ...changes].join(' · ');
  const node = (tag, className, text) => {
    const el = document.createElement(tag);
    el.className = className;
    if (text != null) el.textContent = text;
    return el;
  };
  const summary = panel.querySelector('summary');
  const header = node('span', 'signal-audit-line');
  header.append(node('strong', '', title), node('b', 'mono', count), node('span', 'mono', target));
  const segments = node('span', 'signal-audit-meter');
  segments.setAttribute('aria-hidden', 'true');
  for (const [name, ok] of checks) {
    const segment = node('span', ok ? 'met' : 'pending');
    segment.title = name;
    segments.append(segment);
  }
  summary.replaceChildren(header, segments, node('span', failed.length ? 'pending' : 'met', reason));

  function writeChecks(host, heading) {
    const rows = document.createDocumentFragment();
    if (heading) rows.append(node('strong', '', `${title} · ${count} · ${target}`));
    rows.append(node('div', 'signal-audit-adjustments', explanation));
    for (const [name, ok] of checks) {
      const row = node('div', 'signal-audit-row');
      const status = node('b', ok ? 'met' : 'pending', ok ? 'PASS' : 'HOLD');
      row.append(node('strong', '', name), status, node('span', '', ev.gate_details[name]));
      rows.append(row);
    }
    host.replaceChildren(rows);
  }
  const details = panel.querySelector('.signal-audit-details');
  panel.ontoggle = () => { if (panel.open) writeChecks(details, false); };
  if (panel.open) writeChecks(details, false);
  if (showRisk) writeChecks(risk, true);
}

/* --- customize.js --- */
/**
 * UI Customizer — shared verbatim by web/src/customize.js and docs/index.html (GitHub Pages build).
 *
 * Everything is driven by CSS variables / classes so it works with any renderer:
 *   • Full screen: ⛶ any panel (ATM CE/PE twins, sub-chart, rail cards, tabs…) + per-card maximize, Esc restores
 *   • Enlarge: UI text size, chart text size (canvas font patch), chart line thickness, per-panel zoom
 *   • Contrast: global contrast / brightness / saturation, per-panel contrast, colour themes, 10 colour pickers
 *   • Layout: drag-resize chart heights, chart/rail split, rail left/right/below, page width, twin side-by-side/stacked,
 *             show/hide + reorder panels, sticky header, edit-layout mode with on-page toolbars
 *   • Presets, export / import JSON, reset — persisted in localStorage
 * Charts re-render through the `themechange` window event (both frontends already listen to it).
 */
function initCustomizer(cfg) {
  const d = document, root = d.documentElement;
  const KEY = cfg.storageKey || 'nifty_ui_prefs_v1';
  const q = (s, el) => (s ? (el || d).querySelector(s) : null);
  const qa = (s, el) => Array.from((el || d).querySelectorAll(s));
  const clamp = (v, lo, hi, fb) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb; };
  const VARS = cfg.vars;
  const COLOR_KEYS = [['bg', 'Background'], ['card', 'Panels'], ['surface2', 'Controls'], ['border', 'Borders'], ['fg', 'Text'],
    ['muted', 'Muted text'], ['accent', 'Accent'], ['bull', 'Bull / CE / Buy'], ['bear', 'Bear / PE / Sell'], ['warn', 'Warning']];
  const THEMES = {
    default: { label: 'Default (follows app theme)', c: {} },
    high: { label: 'High contrast dark', c: { bg: '#000000', card: '#0a0d12', surface2: '#161b24', border: '#5d6b82', fg: '#ffffff', muted: '#d2dae6', accent: '#4da3ff', bull: '#00e676', bear: '#ff4545', warn: '#ffc400' } },
    ultra: { label: 'Ultra contrast (pure black / white)', c: { bg: '#000000', card: '#000000', surface2: '#141414', border: '#ffffff', fg: '#ffffff', muted: '#f0f0f0', accent: '#00c2ff', bull: '#00ff66', bear: '#ff2e2e', warn: '#ffee00' } },
    dim: { label: 'Soft dim (low glare)', c: { bg: '#161b22', card: '#1c222b', surface2: '#252c37', border: '#333c4a', fg: '#d7dde5', muted: '#8b96a5', accent: '#5a9cf2', bull: '#3fb27f', bear: '#e0626a', warn: '#d9a03a' } },
    light: { label: 'Light', c: { bg: '#f3f5f8', card: '#ffffff', surface2: '#eaeef3', border: '#c9d1db', fg: '#0d1117', muted: '#4f5b6b', accent: '#0969da', bull: '#118a4a', bear: '#cf222e', warn: '#a15c00' } },
    lightHigh: { label: 'High contrast light', c: { bg: '#ffffff', card: '#ffffff', surface2: '#f0f0f0', border: '#000000', fg: '#000000', muted: '#1f1f1f', accent: '#0040a8', bull: '#006b2c', bear: '#b00012', warn: '#6e4300' } },
    colorblind: { label: 'Colour-blind safe (blue / orange)', c: { bull: '#3d9bff', bear: '#ff9a1f' } },
  };
  const HEIGHTS = {
    main: { label: 'Main chart', target: '#mainChartWrap', anchorParent: true, min: 220, max: 1400, rule: '#chartPanel:not(.tv-fullscreen) #mainChartWrap' },
    sub: { label: 'Sub-chart', target: '#subChartWrap', min: 60, max: 600, rule: '[data-panel="subchart"]:not(.cz-max) #subChartWrap' },
    twin: { label: 'ATM CE / PE charts', target: '#atmTwinGrid .atm-twin-wrap', anchor: '#atmTwinGrid', min: 120, max: 1000, rule: '#atmTwinPanel:not(.cz-max) .atm-twin-wrap' },
  };
  const DEF = {
    v: 1, uiScale: 100, chartFont: 1, chartLine: 1, contrast: 100, brightness: 100, saturate: 100,
    theme: 'default', colors: {}, heights: { main: null, sub: null, twin: null },
    split: 67, railPos: 'right', pageWidth: 'default', twinLayout: 'side', stickyHeader: false,
    nativeFs: true, reduceMotion: false, showHandles: true, hidden: [], panels: {}, order: {},
  };
  const LAYOUT_PRESETS = {
    default: { label: 'Default', p: {} },
    large: { label: 'Large & Clear', p: { uiScale: 120, chartFont: 1.35, chartLine: 1.5, heights: { main: 540, twin: 280 } } },
    contrast: { label: 'High Contrast', p: { theme: 'high', contrast: 112, chartFont: 1.15, chartLine: 1.4 } },
    present: { label: 'Presentation', p: { uiScale: 135, chartFont: 1.6, chartLine: 2, theme: 'ultra', heights: { main: 620, twin: 340 } } },
    focus: { label: 'Chart Focus', p: { railPos: 'below', pageWidth: 'full', heights: { main: 640, sub: 150, twin: 320 } } },
    minimal: { label: 'Minimal', p: { hidden: ['strip', 'subchart', 'tape'] } },
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));

  function sanitize(raw) {
    const s = Object.assign(clone(DEF), raw && typeof raw === 'object' ? raw : {});
    s.uiScale = clamp(s.uiScale, 70, 180, 100);
    s.chartFont = clamp(s.chartFont, 0.7, 2.2, 1);
    s.chartLine = clamp(s.chartLine, 0.6, 3.5, 1);
    s.contrast = clamp(s.contrast, 50, 220, 100);
    s.brightness = clamp(s.brightness, 50, 160, 100);
    s.saturate = clamp(s.saturate, 0, 250, 100);
    s.split = clamp(s.split, 45, 85, 67);
    if (!THEMES[s.theme]) s.theme = 'default';
    if (!['right', 'left', 'below'].includes(s.railPos)) s.railPos = 'right';
    if (!['default', 'wide', 'full'].includes(s.pageWidth)) s.pageWidth = 'default';
    if (!['side', 'stack'].includes(s.twinLayout)) s.twinLayout = 'side';
    const colors = {};
    for (const [k] of COLOR_KEYS) if (s.colors && /^#[0-9a-f]{6}$/i.test(s.colors[k] || '')) colors[k] = s.colors[k];
    s.colors = colors;
    const hs = {};
    for (const k of Object.keys(HEIGHTS)) { const v = s.heights && s.heights[k]; hs[k] = v == null ? null : clamp(v, HEIGHTS[k].min, HEIGHTS[k].max, null); }
    s.heights = hs;
    s.hidden = Array.isArray(s.hidden) ? s.hidden.filter((x) => typeof x === 'string') : [];
    const panels = {};
    if (s.panels && typeof s.panels === 'object') {
      for (const [id, v] of Object.entries(s.panels)) {
        if (!v || typeof v !== 'object') continue;
        const z = clamp(v.zoom, 0.6, 2, 1), c = clamp(v.contrast, 0.5, 2.5, 1);
        if (z !== 1 || c !== 1) panels[id] = { zoom: z, contrast: c };
      }
    }
    s.panels = panels;
    s.order = s.order && typeof s.order === 'object' ? s.order : {};
    for (const b of ['stickyHeader', 'nativeFs', 'reduceMotion', 'showHandles']) s[b] = !!s[b];
    return s;
  }
  function load() { try { return sanitize(JSON.parse(localStorage.getItem(KEY) || 'null')); } catch (_) { return sanitize(null); } }
  let prefs = load();
  let saveTimer = null;
  function save() { clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch (_) {} }, 120); }

  // ---------- colour helpers ----------
  const cvs = d.createElement('canvas').getContext('2d');
  function toHex(c) {
    if (!c) return '#000000';
    cvs.fillStyle = '#000000'; cvs.fillStyle = String(c).trim();
    const v = cvs.fillStyle;
    if (v[0] === '#') return v;
    const m = v.match(/\d+(\.\d+)?/g); if (!m) return '#000000';
    return '#' + m.slice(0, 3).map((x) => Math.round(+x).toString(16).padStart(2, '0')).join('');
  }
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const rgba = (h, a) => `rgba(${rgb(h).join(',')},${a})`;
  function mix(a, b, t) { const A = rgb(a), B = rgb(b); return '#' + A.map((x, i) => Math.round(x + (B[i] - x) * t).toString(16).padStart(2, '0')).join(''); }
  const helpers = { rgba, mix };

  // ---------- canvas text / line scaling (patched once, before charts redraw) ----------
  (function patchCanvas() {
    const P = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
    if (!P || P.__czPatched) return;
    P.__czPatched = true;
    const fd = Object.getOwnPropertyDescriptor(P, 'font'), ld = Object.getOwnPropertyDescriptor(P, 'lineWidth');
    if (fd && fd.set) Object.defineProperty(P, 'font', { configurable: true, enumerable: fd.enumerable, get() { return fd.get.call(this); },
      set(v) { const s = window.__czChartFont || 1; fd.set.call(this, s === 1 || typeof v !== 'string' ? v : v.replace(/(\d*\.?\d+)px/, (m, n) => `${(parseFloat(n) * s).toFixed(1)}px`)); } });
    if (ld && ld.set) Object.defineProperty(P, 'lineWidth', { configurable: true, enumerable: ld.enumerable, get() { return ld.get.call(this); },
      set(v) { const s = window.__czChartLine || 1; ld.set.call(this, s === 1 ? v : Number(v) * s); } });
  })();

  // ---------- panels ----------
  const panelEls = () => qa('[data-panel]');
  const panelById = (id) => q(`[data-panel="${id}"]`);
  const panelLabel = (el) => el.getAttribute('data-panel-label') || el.getAttribute('data-panel');
  const appRoot = q(cfg.appRoot || '#appRoot');
  const rail = q(cfg.rail || '#rightRail');
  const grid = rail ? rail.parentElement : null;

  // Original panel order per group (restored when a preset / reset clears the custom order)
  const ORIG_ORDER = {};
  for (const el of qa('[data-panel-group]')) (ORIG_ORDER[el.getAttribute('data-panel-group')] = ORIG_ORDER[el.getAttribute('data-panel-group')] || []).push(el.getAttribute('data-panel'));

  // Measure natural chart heights (before any override) for slider defaults
  const naturalH = {};
  for (const [k, h] of Object.entries(HEIGHTS)) { const t = q(h.target); naturalH[k] = t ? Math.round(t.offsetHeight) || null : null; }

  // ---------- styles ----------
  const v = (k) => `var(${VARS[k]})`;
  const css = `
:root{--cz-bg:${v('bg')};--cz-card:${v('card')};--cz-surface:${v('surface2')};--cz-border:${v('border')};--cz-fg:${v('fg')};--cz-muted:${v('muted')};--cz-accent:${v('accent')};--cz-bull:${v('bull')};--cz-bear:${v('bear')};--cz-warn:${v('warn')}}
${Object.entries(HEIGHTS).map(([k, h]) => `html.cz-h-${k} ${h.rule}{height:var(--cz-h-${k})!important}`).join('\n')}
html #atmTwinPanel:not(.cz-max) #atmTwinGrid.cz-one-card .atm-twin-wrap{height:max(300px,calc(var(--cz-h-twin-eff,205px) * 1.5))!important}
#atmTwinGrid.cz-twin-stack,#atmTwinGrid.cz-one-card{grid-template-columns:minmax(0,1fr)!important}
#atmTwinGrid.cz-one-card .cz-card-off{display:none!important}
#atmCeCard,#atmPeCard{position:relative}
#atmCeHdr,#atmPeHdr{padding-right:34px!important}
.cz-card-max{position:absolute;top:4px;right:4px;z-index:6;width:26px;height:24px;border-radius:6px;border:1px solid var(--cz-border);background:var(--cz-surface);color:var(--cz-fg);font-size:14px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}
.cz-card-max:hover,.cz-card-max.on{border-color:var(--cz-accent);color:var(--cz-accent)}
[data-cz-max][aria-pressed="true"]{background:var(--cz-accent)!important;border-color:var(--cz-accent)!important;color:#fff!important}
.cz-hidden{display:none!important}
.cz-max{position:fixed!important;inset:10px!important;z-index:960!important;overflow:auto!important;background:var(--cz-card)!important;border:1px solid var(--cz-border)!important;border-radius:12px!important;padding:12px!important;margin:0!important;box-shadow:0 24px 60px rgba(0,0,0,.55)!important;zoom:1!important;max-width:none!important;max-height:none!important}
[data-panel]:has(.cz-max),[data-panel]:has(.tv-fullscreen),#appRoot:has(.cz-max),#appRoot:has(.tv-fullscreen){zoom:1!important;filter:none!important}
.tv-fullscreen{zoom:1!important}
.cz-backdrop{position:fixed;inset:0;z-index:890;background:rgba(0,0,0,.6);backdrop-filter:blur(2px)}
html.cz-has-max,html.cz-has-max body{overflow:hidden!important}
#atmTwinPanel.cz-max{display:flex!important;flex-direction:column;gap:8px}
#atmTwinPanel.cz-max>*{margin:0!important}
#atmTwinPanel.cz-max #atmTwinGrid{flex:1 1 auto;min-height:0;grid-auto-rows:minmax(0,1fr)}
#atmTwinPanel.cz-max .atm-twin-card{display:flex;flex-direction:column;min-height:0}
#atmTwinPanel.cz-max .atm-twin-wrap,[data-panel="subchart"].cz-max #subChartWrap{flex:1 1 auto;height:auto!important;min-height:150px;position:relative}
#atmTwinPanel.cz-max .atm-twin-wrap canvas,[data-panel="subchart"].cz-max #subChartWrap canvas{position:absolute;inset:0}
[data-panel="subchart"].cz-max{display:flex!important;flex-direction:column;gap:8px}
#moneynessStrip.cz-max{align-content:start;font-size:1.2em}
.cz-max .cz-resize{display:none!important}
html.cz-sticky ${cfg.header || 'header'}{position:sticky;top:0;z-index:800;box-shadow:0 8px 24px rgba(0,0,0,.35)}
html.cz-reduce-motion *,html.cz-reduce-motion *::before,html.cz-reduce-motion *::after{transition:none!important;animation:none!important}
@media (min-width:${cfg.splitMinPx || 1280}px){
 html.cz-split main{grid-template-columns:minmax(0,var(--cz-split-l,67fr)) minmax(0,var(--cz-split-r,33fr))!important}
 html.cz-split main>*,html.cz-rail-below main>*,html.cz-no-rail main>*{grid-column:auto!important}
 html.cz-rail-left #rightRail{order:-1}
}
html.cz-rail-below main,html.cz-no-rail main{grid-template-columns:minmax(0,1fr)!important}
html.cz-rail-below #rightRail{display:grid!important;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:10px;align-items:start}
html.cz-rail-below #rightRail>*{margin:0!important}
html.cz-no-rail #rightRail{display:none!important}
html.cz-no-handles .cz-resize{display:none!important}
.cz-resize{height:12px;margin:-5px 0;cursor:ns-resize;display:flex;align-items:center;justify-content:center;touch-action:none;position:relative;z-index:5;user-select:none}
.cz-resize::before{content:'';width:54px;height:4px;border-radius:4px;background:var(--cz-border);opacity:.75;transition:background 120ms,width 120ms,opacity 120ms}
.cz-resize:hover::before,.cz-resize.dragging::before{background:var(--cz-accent);width:90px;opacity:1}
.tv-fullscreen .cz-resize[data-k="main"]{display:none}
html.cz-edit [data-panel]{outline:2px dashed color-mix(in srgb,var(--cz-accent) 65%,transparent);outline-offset:2px}
html.cz-edit [data-panel].cz-ptarget{outline-style:solid;outline-color:var(--cz-accent)}
.cz-ptools{position:fixed;z-index:1050;display:flex;align-items:center;gap:2px;padding:2px 3px;border-radius:8px;border:1px solid var(--cz-accent);background:var(--cz-card);color:var(--cz-fg);font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;box-shadow:0 6px 18px rgba(0,0,0,.4);opacity:.94}
.cz-ptools:hover{opacity:1}
.cz-ptools .lbl{padding:0 5px;color:var(--cz-accent);max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cz-ptools .val{min-width:34px;text-align:center;color:var(--cz-muted)}
.cz-ptools button,.cz-btn{font:inherit;cursor:pointer;border:1px solid var(--cz-border);background:var(--cz-surface);color:var(--cz-fg);border-radius:6px;padding:3px 6px;line-height:1.1}
.cz-ptools button:hover,.cz-btn:hover{border-color:var(--cz-accent);color:var(--cz-accent)}
.cz-editbar{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:1060;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;border-radius:12px;border:1px solid var(--cz-accent);background:var(--cz-card);color:var(--cz-fg);font:600 12px/1.3 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,.45);max-width:calc(100vw - 24px)}
.cz-editbar .cz-btn.primary,.cz-drawer .cz-btn.primary{background:var(--cz-accent);border-color:var(--cz-accent);color:#fff}
.cz-drawer{position:fixed;top:0;right:0;bottom:0;width:min(370px,100vw);z-index:1100;display:flex;flex-direction:column;background:var(--cz-card);color:var(--cz-fg);border-left:1px solid var(--cz-border);box-shadow:-18px 0 44px rgba(0,0,0,.45);font:13px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;transform:translateX(105%);transition:transform 180ms ease;visibility:hidden}
.cz-drawer.open{transform:none;visibility:visible}
.cz-drawer header{position:static!important;box-shadow:none!important;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;border-bottom:1px solid var(--cz-border);background:transparent;border-radius:0}
.cz-drawer header strong{font-size:14px}
.cz-drawer .cz-body{flex:1;overflow-y:auto;padding:4px 14px 18px}
.cz-drawer .cz-body::-webkit-scrollbar{width:6px}.cz-drawer .cz-body::-webkit-scrollbar-thumb{background:var(--cz-border);border-radius:9px}
.cz-drawer details{border-bottom:1px solid var(--cz-border);padding:8px 0}
.cz-drawer summary{cursor:pointer;font-weight:700;font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--cz-muted);padding:4px 0;list-style:none;display:flex;justify-content:space-between}
.cz-drawer summary::after{content:'▾'}.cz-drawer details:not([open]) summary::after{content:'▸'}
.cz-drawer summary::-webkit-details-marker{display:none}
.cz-row{display:grid;grid-template-columns:118px 1fr 54px 22px;align-items:center;gap:6px;margin:7px 0}
.cz-row label,.cz-lbl{font-size:12px;color:var(--cz-fg)}
.cz-row output{font:600 11px ui-monospace,monospace;color:var(--cz-accent);text-align:right}
.cz-row input[type=range]{width:100%;accent-color:var(--cz-accent)}
.cz-x{border:0;background:transparent;color:var(--cz-muted);cursor:pointer;font-size:13px;padding:0}
.cz-x:hover{color:var(--cz-accent)}
.cz-sel{width:100%;padding:5px 6px;border-radius:7px;border:1px solid var(--cz-border);background:var(--cz-bg);color:var(--cz-fg);font:inherit;font-size:12px}
.cz-line{display:grid;grid-template-columns:118px 1fr;align-items:center;gap:6px;margin:7px 0}
.cz-chk{display:flex;align-items:center;gap:7px;margin:6px 0;font-size:12px;cursor:pointer}
.cz-chk input{accent-color:var(--cz-accent)}
.cz-colors{display:grid;grid-template-columns:1fr 1fr;gap:6px 10px;margin:8px 0}
.cz-color{display:flex;align-items:center;gap:6px;font-size:12px}
.cz-color input[type=color]{width:30px;height:24px;padding:0;border:1px solid var(--cz-border);border-radius:6px;background:transparent;cursor:pointer}
.cz-color.set span{color:var(--cz-accent);font-weight:700}
.cz-presets{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin:8px 0 4px}
.cz-presets .cz-btn{padding:6px 4px;font-size:11.5px;font-weight:600}
.cz-panel-row{display:grid;grid-template-columns:22px 1fr 92px 30px;align-items:center;gap:6px;margin:5px 0;font-size:12px}
.cz-panel-row input[type=range]{width:100%;accent-color:var(--cz-accent)}
.cz-panel-row .z{font:600 10.5px ui-monospace,monospace;color:var(--cz-muted);text-align:right}
.cz-actions{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.cz-hint{font-size:11px;color:var(--cz-muted);line-height:1.45;margin:6px 0}
.cz-hint kbd{font:600 10.5px ui-monospace,monospace;border:1px solid var(--cz-border);border-bottom-width:2px;border-radius:4px;padding:0 4px;background:var(--cz-bg)}
.cz-toast{position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:1300;padding:7px 14px;border-radius:9px;border:1px solid var(--cz-accent);background:var(--cz-card);color:var(--cz-fg);font:600 12px system-ui,sans-serif;box-shadow:0 10px 26px rgba(0,0,0,.4);pointer-events:none;transition:opacity 200ms}
.cz-dot{display:inline-block;width:7px;height:7px;border-radius:9px;background:var(--cz-accent);margin-left:5px;vertical-align:middle}
button:focus-visible,select:focus-visible,input:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--cz-accent)!important;outline-offset:2px}
::selection{background:color-mix(in srgb,var(--cz-accent) 40%,transparent)}
@media (prefers-reduced-motion:reduce){.cz-drawer{transition:none}}
`;
  const styleEl = d.createElement('style'); styleEl.id = 'czStyles'; styleEl.textContent = css; d.head.appendChild(styleEl);

  // ---------- toast ----------
  let toastEl = null, toastTimer = null;
  function toast(msg) {
    if (!toastEl) { toastEl = d.createElement('div'); toastEl.className = 'cz-toast'; d.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.style.opacity = '1';
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.style.opacity = '0'; }, 1600);
  }

  // ---------- apply ----------
  let redrawQueued = false;
  function redraw() {
    if (redrawQueued) return; redrawQueued = true;
    requestAnimationFrame(() => { redrawQueued = false; window.dispatchEvent(new Event('themechange')); });
  }
  function applyHeights() {
    for (const k of Object.keys(HEIGHTS)) {
      const val = prefs.heights[k];
      root.classList.toggle(`cz-h-${k}`, val != null);
      if (val != null) root.style.setProperty(`--cz-h-${k}`, `${val}px`); else root.style.removeProperty(`--cz-h-${k}`);
    }
    root.style.setProperty('--cz-h-twin-eff', `${prefs.heights.twin || naturalH.twin || 205}px`);
  }
  function apply() {
    const p = prefs;
    // Enlarge
    if (cfg.uiScaleMode === 'zoom') { if (appRoot) appRoot.style.zoom = p.uiScale === 100 ? '' : String(p.uiScale / 100); }
    else root.style.fontSize = p.uiScale === 100 ? '' : `${(cfg.baseFontPx || 16) * p.uiScale / 100}px`;
    window.__czChartFont = p.chartFont; window.__czChartLine = p.chartLine;
    // Contrast (filter on <html> keeps position:fixed overlays anchored to the viewport)
    const f = [];
    if (p.contrast !== 100) f.push(`contrast(${p.contrast}%)`);
    if (p.brightness !== 100) f.push(`brightness(${p.brightness}%)`);
    if (p.saturate !== 100) f.push(`saturate(${p.saturate}%)`);
    root.style.filter = f.join(' ');
    // Colours
    const c = Object.assign({}, THEMES[p.theme].c, p.colors);
    for (const [k] of COLOR_KEYS) { if (c[k]) root.style.setProperty(VARS[k], c[k]); else root.style.removeProperty(VARS[k]); }
    for (const [cssVar, fn] of (cfg.derived || [])) { const val = fn(c, helpers); if (val) root.style.setProperty(cssVar, val); else root.style.removeProperty(cssVar); }
    root.style.colorScheme = /^light/.test(p.theme) ? 'light' : '';
    // Layout
    applyHeights();
    const hiddenSet = new Set(p.hidden);
    for (const el of panelEls()) {
      const id = el.getAttribute('data-panel');
      el.classList.toggle('cz-hidden', hiddenSet.has(id));
      const pp = p.panels[id];
      el.style.zoom = pp && pp.zoom !== 1 ? String(pp.zoom) : '';
      el.style.filter = pp && pp.contrast !== 1 ? `contrast(${pp.contrast})` : '';
    }
    const railPanels = rail ? qa('[data-panel]', rail) : [];
    const noRail = !rail || (railPanels.length > 0 && railPanels.every((el) => hiddenSet.has(el.getAttribute('data-panel'))));
    root.classList.toggle('cz-no-rail', noRail);
    root.classList.toggle('cz-rail-below', !noRail && p.railPos === 'below');
    root.classList.toggle('cz-rail-left', !noRail && p.railPos === 'left');
    root.classList.toggle('cz-split', !noRail && p.railPos !== 'below' && (p.split !== DEF.split || p.railPos === 'left'));
    root.style.setProperty('--cz-split-l', `${p.split}fr`); root.style.setProperty('--cz-split-r', `${100 - p.split}fr`);
    if (appRoot) appRoot.style.maxWidth = p.pageWidth === 'wide' ? '1920px' : p.pageWidth === 'full' ? 'none' : '';
    const tg = q('#atmTwinGrid'); if (tg) tg.classList.toggle('cz-twin-stack', p.twinLayout === 'stack');
    root.classList.toggle('cz-sticky', p.stickyHeader);
    root.classList.toggle('cz-reduce-motion', p.reduceMotion);
    root.classList.toggle('cz-no-handles', !p.showHandles);
    // Panel order inside groups (e.g. the right rail)
    for (const [group, ids] of Object.entries(Object.assign({}, ORIG_ORDER, p.order))) {
      if (!Array.isArray(ids)) continue;
      for (const id of ids) { const el = panelById(id); if (el && el.getAttribute('data-panel-group') === group) el.parentElement.appendChild(el); }
    }
    const custom = JSON.stringify(sanitize(Object.assign({}, p, { order: {} }))) !== JSON.stringify(sanitize({}));
    const btn = q(cfg.button || '#btnCustomize');
    if (btn) { const dot = btn.querySelector('.cz-dot'); if (custom && !dot) btn.insertAdjacentHTML('beforeend', '<span class="cz-dot" title="Custom display settings active"></span>'); else if (!custom && dot) dot.remove(); }
    redraw();
  }
  function commit() { save(); apply(); syncDrawer(); positionTools(); }

  // ---------- fullscreen / maximize ----------
  let maxId = null, fsOwned = false, twinCard = null, backdrop = null;
  function setNativeFs(on) {
    try {
      if (on && prefs.nativeFs && !d.fullscreenElement && root.requestFullscreen) root.requestFullscreen().then(() => { fsOwned = true; }).catch(() => {});
      else if (!on && fsOwned && d.fullscreenElement && d.exitFullscreen) { fsOwned = false; d.exitFullscreen().catch(() => {}); }
    } catch (_) {}
  }
  function updateMaxButtons() {
    for (const b of qa('[data-cz-max]')) {
      const on = maxId === b.getAttribute('data-cz-max');
      b.textContent = on ? '✕ Exit Full' : '⛶ Full Screen';
      b.setAttribute('aria-pressed', String(on));
    }
  }
  function maximize(id, on, userGesture) {
    const el = panelById(id); if (!el) return;
    const own = el.getAttribute('data-panel-max');
    if (own) { const b = q(own); if (b) b.click(); return; }
    if (on === undefined) on = maxId !== id;
    if (on && maxId && maxId !== id) maximize(maxId, false);
    if (on && el.classList.contains('cz-hidden')) { toast('Panel is hidden — show it first'); return; }
    el.classList.toggle('cz-max', on);
    maxId = on ? id : null;
    root.classList.toggle('cz-has-max', on);
    if (on && !backdrop) { backdrop = d.createElement('div'); backdrop.className = 'cz-backdrop'; backdrop.title = 'Click to exit full screen'; backdrop.addEventListener('click', () => maxId && maximize(maxId, false)); d.body.appendChild(backdrop); }
    if (!on && backdrop) { backdrop.remove(); backdrop = null; }
    if (userGesture) setNativeFs(on);
    else if (!on) setNativeFs(false);
    updateMaxButtons(); positionTools();
    if (on) toast(`${panelLabel(el)} · full screen — Esc to exit`);
    redraw();
  }
  d.addEventListener('fullscreenchange', () => { if (!d.fullscreenElement && fsOwned) { fsOwned = false; if (maxId) maximize(maxId, false); } redraw(); });
  function setTwinCard(k) {
    twinCard = twinCard === k ? null : k;
    const tg = q('#atmTwinGrid'); if (!tg) return;
    tg.classList.toggle('cz-one-card', !!twinCard);
    for (const [ck, sel] of [['ce', '#atmCeCard'], ['pe', '#atmPeCard']]) {
      const card = q(sel); if (!card) continue;
      card.classList.toggle('cz-card-off', !!twinCard && twinCard !== ck);
      const b = card.querySelector('.cz-card-max');
      if (b) { b.classList.toggle('on', twinCard === ck); b.textContent = twinCard === ck ? '⤡' : '⤢'; b.title = twinCard === ck ? 'Restore side-by-side (Esc)' : `Maximize ATM ${ck.toUpperCase()} chart`; }
    }
    redraw();
  }
  for (const [ck, sel] of [['ce', '#atmCeCard'], ['pe', '#atmPeCard']]) {
    const card = q(sel); if (!card) continue;
    const b = d.createElement('button'); b.type = 'button'; b.className = 'cz-card-max'; b.textContent = '⤢';
    b.title = `Maximize ATM ${ck.toUpperCase()} chart`; b.setAttribute('data-cz-card', ck);
    b.addEventListener('click', (e) => { e.stopPropagation(); setTwinCard(ck); });
    card.appendChild(b);
  }
  d.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-cz-max]'); if (b) { e.preventDefault(); maximize(b.getAttribute('data-cz-max'), undefined, true); } });
  updateMaxButtons();
  const pageFullBtn = q(cfg.pageFullButton || '#btnPageFull');
  if (pageFullBtn) pageFullBtn.addEventListener('click', () => {
    try {
      if (d.fullscreenElement) d.exitFullscreen().catch(() => {});
      else if (root.requestFullscreen) root.requestFullscreen().catch(() => toast('Browser blocked full screen'));
    } catch (_) { toast('Full screen not supported here'); }
  });

  // ---------- drag-resize handles ----------
  for (const [k, h] of Object.entries(HEIGHTS)) {
    const target = q(h.target); if (!target) continue;
    const anchor = h.anchor ? q(h.anchor) : h.anchorParent ? target.parentElement : target;
    if (!anchor || !anchor.parentElement) continue;
    const hd = d.createElement('div'); hd.className = 'cz-resize'; hd.setAttribute('data-k', k);
    hd.title = `Drag to resize ${h.label} · double-click to reset`; hd.setAttribute('role', 'separator'); hd.setAttribute('aria-orientation', 'horizontal');
    anchor.insertAdjacentElement('afterend', hd);
    let startY = 0, startH = 0, z = 1;
    hd.addEventListener('pointerdown', (e) => {
      const t = q(h.target); if (!t) return;
      e.preventDefault(); hd.setPointerCapture(e.pointerId); hd.classList.add('dragging');
      startY = e.clientY; startH = t.offsetHeight; z = (t.getBoundingClientRect().height / (t.offsetHeight || 1)) || 1;
    });
    hd.addEventListener('pointermove', (e) => {
      if (!hd.classList.contains('dragging')) return;
      prefs.heights[k] = Math.round(clamp(startH + (e.clientY - startY) / z, h.min, h.max, startH));
      applyHeights(); redraw();
    });
    const end = () => { if (!hd.classList.contains('dragging')) return; hd.classList.remove('dragging'); commit(); };
    hd.addEventListener('pointerup', end); hd.addEventListener('pointercancel', end);
    hd.addEventListener('dblclick', () => { prefs.heights[k] = null; commit(); toast(`${h.label} height reset`); });
  }

  // ---------- edit-layout mode (on-page toolbars in a fixed layer, immune to panel re-renders) ----------
  let editMode = false, toolsLayer = null, editBar = null, toolsTimer = null;
  function panelPrefs(id) { return prefs.panels[id] || { zoom: 1, contrast: 1 }; }
  function setPanelPref(id, key, val) {
    const cur = Object.assign({ zoom: 1, contrast: 1 }, prefs.panels[id]);
    cur[key] = Math.round(val * 100) / 100;
    prefs.panels[id] = cur;
    prefs = sanitize(prefs); commit();
  }
  function hidePanel(id, hide) {
    const s = new Set(prefs.hidden); if (hide) s.add(id); else s.delete(id);
    prefs.hidden = Array.from(s);
    if (hide && maxId === id) maximize(id, false);
    commit();
    if (hide) toast(`${panelLabel(panelById(id))} hidden — restore from ⚙ Customize › Panels`);
  }
  function movePanel(id, dir) {
    const el = panelById(id); if (!el) return;
    const group = el.getAttribute('data-panel-group'); if (!group) return;
    const sibs = qa(`[data-panel-group="${group}"]`, el.parentElement);
    const i = sibs.indexOf(el), j = i + dir; if (j < 0 || j >= sibs.length) return;
    if (dir < 0) el.parentElement.insertBefore(el, sibs[j]); else el.parentElement.insertBefore(sibs[j], el);
    prefs.order[group] = qa(`[data-panel-group="${group}"]`, el.parentElement).map((x) => x.getAttribute('data-panel'));
    commit();
  }
  function buildTools() {
    if (!toolsLayer) { toolsLayer = d.createElement('div'); toolsLayer.id = 'czToolsLayer'; d.body.appendChild(toolsLayer); }
    toolsLayer.innerHTML = '';
    for (const el of panelEls()) {
      const id = el.getAttribute('data-panel'), pp = panelPrefs(id), grp = el.getAttribute('data-panel-group');
      const t = d.createElement('div'); t.className = 'cz-ptools'; t.setAttribute('data-for', id);
      t.innerHTML = `<span class="lbl" title="${panelLabel(el)}">${panelLabel(el)}</span>`
        + `<button data-a="zo" title="Smaller">A−</button><span class="val" title="Panel size">${Math.round(pp.zoom * 100)}%</span><button data-a="zi" title="Enlarge">A+</button>`
        + `<button data-a="co" title="Less contrast">◐−</button><span class="val" title="Panel contrast">${Math.round(pp.contrast * 100)}%</span><button data-a="ci" title="More contrast">◐+</button>`
        + (grp ? '<button data-a="up" title="Move up">↑</button><button data-a="dn" title="Move down">↓</button>' : '')
        + '<button data-a="rs" title="Reset this panel">↺</button><button data-a="mx" title="Full screen (Esc to exit)">⛶</button><button data-a="hd" title="Hide panel">✕</button>';
      t.addEventListener('mouseenter', () => el.classList.add('cz-ptarget'));
      t.addEventListener('mouseleave', () => el.classList.remove('cz-ptarget'));
      t.addEventListener('click', (e) => {
        const a = e.target.closest('button') && e.target.closest('button').getAttribute('data-a'); if (!a) return;
        const cur = panelPrefs(id);
        if (a === 'zi') setPanelPref(id, 'zoom', Math.min(2, cur.zoom + 0.1));
        else if (a === 'zo') setPanelPref(id, 'zoom', Math.max(0.6, cur.zoom - 0.1));
        else if (a === 'ci') setPanelPref(id, 'contrast', Math.min(2.5, cur.contrast + 0.1));
        else if (a === 'co') setPanelPref(id, 'contrast', Math.max(0.5, cur.contrast - 0.1));
        else if (a === 'rs') { delete prefs.panels[id]; commit(); }
        else if (a === 'mx') maximize(id, undefined, true);
        else if (a === 'hd') hidePanel(id, true);
        else if (a === 'up') movePanel(id, -1);
        else if (a === 'dn') movePanel(id, 1);
        buildTools();
      });
      toolsLayer.appendChild(t);
    }
    positionTools();
    if (editBar) { const n = prefs.hidden.length; const b = editBar.querySelector('[data-a="unhide"]'); b.textContent = `Show hidden (${n})`; b.disabled = !n; }
  }
  function positionTools() {
    if (!editMode || !toolsLayer) return;
    const fsEl = q('.tv-fullscreen');
    for (const t of toolsLayer.children) {
      const id = t.getAttribute('data-for'), el = panelById(id);
      const r = el && !el.classList.contains('cz-hidden') ? el.getBoundingClientRect() : null;
      const covered = (maxId && maxId !== id) || (fsEl && !fsEl.contains(el));
      const vh = window.innerHeight;
      if (!r || !r.width || covered || r.bottom < 34 || r.top > vh - 34) { t.style.display = 'none'; continue; }
      t.style.display = 'flex';
      const w = t.offsetWidth;
      t.style.top = `${Math.max(4, Math.min(r.bottom - 30, vh - 30, r.top + 4))}px`;
      t.style.left = `${Math.max(4, Math.min(window.innerWidth - w - 4, r.right - w - 6))}px`;
    }
  }
  function toggleEdit(force) {
    editMode = typeof force === 'boolean' ? force : !editMode;
    root.classList.toggle('cz-edit', editMode);
    if (editMode) {
      buildTools();
      if (!editBar) {
        editBar = d.createElement('div'); editBar.className = 'cz-editbar';
        editBar.innerHTML = '<span>✎ Edit layout — use each panel’s toolbar (A± size · ◐± contrast · ↑↓ order · ⛶ full · ✕ hide) · drag ═ bars to resize</span>'
          + '<button class="cz-btn" data-a="unhide">Show hidden (0)</button><button class="cz-btn" data-a="drawer">⚙ More</button><button class="cz-btn primary" data-a="done">Done (Esc)</button>';
        editBar.addEventListener('click', (e) => {
          const a = e.target.closest('button') && e.target.closest('button').getAttribute('data-a');
          if (a === 'done') toggleEdit(false);
          else if (a === 'unhide') { prefs.hidden = []; commit(); buildTools(); }
          else if (a === 'drawer') toggleDrawer(true);
        });
        d.body.appendChild(editBar);
      }
      editBar.style.display = 'flex';
      buildTools();
      clearInterval(toolsTimer); toolsTimer = setInterval(positionTools, 400);
    } else {
      if (toolsLayer) toolsLayer.innerHTML = '';
      if (editBar) editBar.style.display = 'none';
      clearInterval(toolsTimer);
      qa('.cz-ptarget').forEach((x) => x.classList.remove('cz-ptarget'));
    }
    syncDrawer();
  }
  window.addEventListener('scroll', positionTools, { passive: true, capture: true });
  window.addEventListener('resize', positionTools);

  // ---------- drawer ----------
  const RANGES = [
    ['uiScale', 'UI text size', 70, 180, 5, (x) => `${x}%`, 'size'],
    ['chartFont', 'Chart text size', 0.7, 2.2, 0.05, (x) => `${Math.round(x * 100)}%`, 'size'],
    ['chartLine', 'Chart line width', 0.6, 3.5, 0.1, (x) => `${x.toFixed(1)}×`, 'size'],
    ['contrast', 'Contrast', 50, 220, 5, (x) => `${x}%`, 'contrast'],
    ['brightness', 'Brightness', 50, 160, 5, (x) => `${x}%`, 'contrast'],
    ['saturate', 'Colour saturation', 0, 250, 10, (x) => `${x}%`, 'contrast'],
    ['split', 'Chart width', 45, 85, 1, (x) => `${x}%`, 'layout'],
  ];
  const rangeRow = ([k, label, min, max, step]) => `<div class="cz-row"><label for="cz_${k}">${label}</label><input type="range" id="cz_${k}" data-k="${k}" min="${min}" max="${max}" step="${step}"><output id="cz_${k}_o"></output><button class="cz-x" data-reset="${k}" title="Reset">↺</button></div>`;
  const heightRow = (k) => `<div class="cz-row"><label for="cz_h_${k}">${HEIGHTS[k].label}</label><input type="range" id="cz_h_${k}" data-h="${k}" min="${HEIGHTS[k].min}" max="${Math.min(HEIGHTS[k].max, 1200)}" step="10"><output id="cz_h_${k}_o"></output><button class="cz-x" data-hreset="${k}" title="Reset">↺</button></div>`;
  const sel = (k, label, opts) => `<div class="cz-line"><span class="cz-lbl">${label}</span><select class="cz-sel" data-k="${k}" id="cz_${k}">${opts.map(([val, l]) => `<option value="${val}">${l}</option>`).join('')}</select></div>`;
  const chk = (k, label) => `<label class="cz-chk"><input type="checkbox" data-k="${k}" id="cz_${k}">${label}</label>`;
  const drawer = d.createElement('aside');
  drawer.id = 'customizeDrawer'; drawer.className = 'cz-drawer'; drawer.setAttribute('role', 'dialog'); drawer.setAttribute('aria-label', 'Customize display');
  drawer.innerHTML = `
<header><strong>⚙ Customize Display</strong><span style="display:flex;gap:6px"><button class="cz-btn" data-act="edit" id="czEditBtn" title="Edit panels directly on the page (Alt+E)">✎ Edit layout</button><button class="cz-btn" data-act="close" title="Close (Esc)">✕</button></span></header>
<div class="cz-body">
  <details open><summary>Quick presets</summary>
    <div class="cz-presets">${Object.entries(LAYOUT_PRESETS).map(([k, pr]) => `<button class="cz-btn" data-preset="${k}">${pr.label}</button>`).join('')}</div>
    <div class="cz-hint">Presets are a starting point — tweak anything below. Changes apply live and are saved in this browser.</div>
  </details>
  <details open><summary>Size &amp; readability</summary>${RANGES.filter((r) => r[6] === 'size').map(rangeRow).join('')}
    <div class="cz-hint">Per-panel size: use <b>✎ Edit layout</b> or the Panels section.</div></details>
  <details open><summary>Contrast &amp; colours</summary>
    ${sel('theme', 'Colour theme', Object.entries(THEMES).map(([k, t]) => [k, t.label]))}
    ${RANGES.filter((r) => r[6] === 'contrast').map(rangeRow).join('')}
    <div class="cz-colors">${COLOR_KEYS.map(([k, l]) => `<label class="cz-color" data-ck="${k}"><input type="color" data-color="${k}"><span>${l}</span><button class="cz-x" data-creset="${k}" title="Reset colour">↺</button></label>`).join('')}</div>
    <div class="cz-actions"><button class="cz-btn" data-act="resetColors">Reset colours</button></div>
  </details>
  <details open><summary>Layout &amp; charts</summary>
    ${Object.keys(HEIGHTS).map(heightRow).join('')}
    <div class="cz-hint">Tip: drag the ═ bar under any chart to resize it; double-click the bar to reset.</div>
    ${rangeRow(RANGES.find((r) => r[0] === 'split'))}
    ${sel('railPos', 'Signal rail', [['right', 'Right of chart'], ['left', 'Left of chart'], ['below', 'Below chart (wide chart)']])}
    ${sel('pageWidth', 'Page width', [['default', 'Standard (1640px)'], ['wide', 'Wide (1920px)'], ['full', 'Full window']])}
    ${sel('twinLayout', 'ATM CE / PE', [['side', 'Side by side'], ['stack', 'Stacked (wider charts)']])}
    ${chk('stickyHeader', 'Pin header while scrolling')}
    ${chk('showHandles', 'Show ═ resize bars')}
    ${chk('nativeFs', 'Use browser full screen with ⛶ Full Screen')}
    ${chk('reduceMotion', 'Reduce animations')}
  </details>
  <details open><summary>Panels</summary><div id="czPanelList"></div>
    <div class="cz-actions"><button class="cz-btn" data-act="showAll">Show all</button><button class="cz-btn" data-act="resetPanels">Reset panel sizes</button><button class="cz-btn primary" data-act="edit2">✎ Edit on page</button></div>
  </details>
  <details><summary>Save, share &amp; reset</summary>
    <div class="cz-actions"><button class="cz-btn" data-act="export">⬇ Export settings</button><button class="cz-btn" data-act="import">⬆ Import settings</button><button class="cz-btn" data-act="resetAll" style="color:var(--cz-bear)">Reset everything</button></div>
    <input type="file" accept="application/json,.json" id="czImportFile" hidden>
  </details>
  <div class="cz-hint">Shortcuts: <kbd>Alt</kbd>+<kbd>C</kbd> customize · <kbd>Alt</kbd>+<kbd>E</kbd> edit layout · <kbd>Alt</kbd>+<kbd>F</kbd> ATM CE/PE full screen · <kbd>Esc</kbd> exit / close. ⤢ on each ATM card maximizes that chart.</div>
</div>`;
  d.body.appendChild(drawer);

  function syncDrawer() {
    const p = prefs;
    for (const [k, , , , , fmt] of RANGES) { const el = q(`#cz_${k}`, drawer); if (el) { el.value = p[k]; q(`#cz_${k}_o`, drawer).textContent = fmt(Number(p[k])); } }
    const splitEl = q('#cz_split', drawer); if (splitEl) splitEl.disabled = p.railPos === 'below' || root.classList.contains('cz-no-rail');
    for (const k of Object.keys(HEIGHTS)) {
      const el = q(`#cz_h_${k}`, drawer); if (!el) continue;
      const t = q(HEIGHTS[k].target);
      const cur = p.heights[k] != null ? p.heights[k] : (t && t.offsetHeight) || naturalH[k] || HEIGHTS[k].min;
      el.value = cur; q(`#cz_h_${k}_o`, drawer).textContent = `${Math.round(cur)}px${p.heights[k] == null ? '' : '*'}`;
    }
    for (const el of qa('select[data-k]', drawer)) el.value = p[el.getAttribute('data-k')];
    for (const el of qa('input[type=checkbox][data-k]', drawer)) el.checked = !!p[el.getAttribute('data-k')];
    const cs = getComputedStyle(root);
    for (const el of qa('input[data-color]', drawer)) {
      const k = el.getAttribute('data-color');
      el.value = toHex(p.colors[k] || cs.getPropertyValue(VARS[k]));
      el.parentElement.classList.toggle('set', !!p.colors[k]);
    }
    const list = q('#czPanelList', drawer);
    if (list) list.innerHTML = panelEls().map((el) => {
      const id = el.getAttribute('data-panel'), pp = panelPrefs(id), shown = !p.hidden.includes(id);
      return `<div class="cz-panel-row"><input type="checkbox" data-pshow="${id}" ${shown ? 'checked' : ''} title="Show / hide"><span>${panelLabel(el)}</span>`
        + `<input type="range" min="0.6" max="2" step="0.05" value="${pp.zoom}" data-pzoom="${id}" title="Panel size"><span class="z">${Math.round(pp.zoom * 100)}%</span></div>`;
    }).join('');
    const eb = q('#czEditBtn', drawer); if (eb) eb.classList.toggle('primary', editMode);
  }

  let drawerOpen = false, lastFocus = null;
  function toggleDrawer(force) {
    drawerOpen = typeof force === 'boolean' ? force : !drawerOpen;
    drawer.classList.toggle('open', drawerOpen);
    const btn = q(cfg.button || '#btnCustomize'); if (btn) btn.setAttribute('aria-expanded', String(drawerOpen));
    if (drawerOpen) { lastFocus = d.activeElement; syncDrawer(); setTimeout(() => { const f = q('[data-act="close"]', drawer); if (f) f.focus(); }, 30); }
    else if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (_) {} }
  }
  drawer.addEventListener('input', (e) => {
    const t = e.target;
    if (t.matches('input[type=range][data-k]')) { prefs[t.getAttribute('data-k')] = Number(t.value); commit(); }
    else if (t.matches('input[data-h]')) { prefs.heights[t.getAttribute('data-h')] = Number(t.value); save(); applyHeights(); redraw(); syncDrawer(); }
    else if (t.matches('input[data-color]')) { prefs.colors[t.getAttribute('data-color')] = t.value; save(); apply(); t.parentElement.classList.add('set'); }
    else if (t.matches('input[data-pzoom]')) { const id = t.getAttribute('data-pzoom'); const cur = Object.assign({ zoom: 1, contrast: 1 }, prefs.panels[id]); cur.zoom = Number(t.value); prefs.panels[id] = cur; prefs = sanitize(prefs); save(); apply(); t.nextElementSibling.textContent = `${Math.round(cur.zoom * 100)}%`; if (editMode) buildTools(); }
  });
  drawer.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('select[data-k]')) { const k = t.getAttribute('data-k'); prefs[k] = t.value; if (k === 'theme') prefs.colors = {}; prefs = sanitize(prefs); commit(); }
    else if (t.matches('input[type=checkbox][data-k]')) { prefs[t.getAttribute('data-k')] = t.checked; commit(); }
    else if (t.matches('input[data-pshow]')) { hidePanel(t.getAttribute('data-pshow'), !t.checked); if (editMode) buildTools(); }
    else if (t.matches('#czImportFile')) {
      const f = t.files && t.files[0]; if (!f) return;
      f.text().then((txt) => { prefs = sanitize(JSON.parse(txt)); commit(); toast('Display settings imported'); }).catch(() => toast('Invalid settings file')).finally(() => { t.value = ''; });
    }
  });
  drawer.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const act = b.getAttribute('data-act');
    if (b.hasAttribute('data-preset')) { const pr = LAYOUT_PRESETS[b.getAttribute('data-preset')]; prefs = sanitize(Object.assign(clone(DEF), clone(pr.p), { heights: Object.assign(clone(DEF.heights), clone(pr.p.heights || {})) })); commit(); toast(`Preset: ${pr.label}`); }
    else if (b.hasAttribute('data-reset')) { const k = b.getAttribute('data-reset'); prefs[k] = DEF[k]; commit(); }
    else if (b.hasAttribute('data-hreset')) { prefs.heights[b.getAttribute('data-hreset')] = null; commit(); }
    else if (b.hasAttribute('data-creset')) { e.preventDefault(); delete prefs.colors[b.getAttribute('data-creset')]; commit(); }
    else if (act === 'close') toggleDrawer(false);
    else if (act === 'edit' || act === 'edit2') toggleEdit();
    else if (act === 'resetColors') { prefs.colors = {}; prefs.theme = 'default'; commit(); }
    else if (act === 'showAll') { prefs.hidden = []; commit(); }
    else if (act === 'resetPanels') { prefs.panels = {}; prefs.order = {}; commit(); toast('Panel sizes & order reset'); }
    else if (act === 'export') {
      const blob = new Blob([JSON.stringify(prefs, null, 2)], { type: 'application/json' });
      const a = d.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'nifty-scanner-display.json'; d.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500); toast('Settings exported');
    }
    else if (act === 'import') q('#czImportFile', drawer).click();
    else if (act === 'resetAll') { prefs = sanitize(null); commit(); toast('All display settings reset'); }
  });
  const openBtn = q(cfg.button || '#btnCustomize');
  if (openBtn) { openBtn.setAttribute('aria-controls', 'customizeDrawer'); openBtn.setAttribute('aria-expanded', 'false'); openBtn.addEventListener('click', () => toggleDrawer()); }

  // ---------- keyboard (capture phase so Esc closes overlays before chart shortcuts) ----------
  window.addEventListener('keydown', (e) => {
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      if (e.code === 'KeyC') { stop(); toggleDrawer(); return; }
      if (e.code === 'KeyE') { stop(); toggleEdit(); return; }
      if (e.code === 'KeyF') { stop(); maximize('twins', undefined, true); return; }
    }
    if (e.key !== 'Escape') return;
    if (drawerOpen) { stop(); toggleDrawer(false); }
    else if (maxId) { stop(); maximize(maxId, false); }
    else if (twinCard) { stop(); setTwinCard(twinCard); }
    else if (editMode) { stop(); toggleEdit(false); }
  }, true);

  apply();
  syncDrawer();
  return { open: () => toggleDrawer(true), close: () => toggleDrawer(false), toggleEdit, maximize, setTwinCard, getPrefs: () => clone(prefs), apply };
}

/* --- app.js --- */
const LOT_SIZE = 65;
const renderPayoffDesk = createPayoffDesk(document.getElementById('payoffDesk'), LOT_SIZE);

const BROKER_CRED_SPEC = {
  sim: [],
  nse: [],
  zerodha: [
    { key: 'KITE_API_KEY', label: 'Kite Connect API Key', secret: false },
    { key: 'KITE_ACCESS_TOKEN', label: 'Daily Access Token', secret: true },
  ],
  dhan: [
    { key: 'DHAN_CLIENT_ID', label: 'Dhan Client ID', secret: false },
    { key: 'DHAN_ACCESS_TOKEN', label: 'DhanHQ v2 Access Token', secret: true },
  ],
  upstox: [
    { key: 'UPSTOX_ACCESS_TOKEN', label: 'Upstox OAuth2 Access Token', secret: true },
  ],
  fyers: [
    { key: 'FYERS_APP_ID', label: 'Fyers App ID (e.g. XXXXX-100)', secret: false },
    { key: 'FYERS_ACCESS_TOKEN', label: 'Fyers v3 Access Token', secret: true },
  ],
};

function loadInitialChartCfgWeb() {
  const base = makeDefaultChartCfg();
  try {
    const raw = JSON.parse(localStorage.getItem(CHART_CFG_STORAGE_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      Object.assign(base, raw);
      for (const mk of ['lineStyles', 'labelStyles', 'labelOffsets', 'hiddenItems']) {
        base[mk] = (raw[mk] && typeof raw[mk] === 'object') ? { ...raw[mk] } : {};
      }
    }
  } catch (_) { /* ignore */ }
  return base;
}

function saveChartCfgWeb() {
  try {
    localStorage.setItem(CHART_CFG_STORAGE_KEY, JSON.stringify(ensureChartCfg(ui)));
  } catch (_) { /* ignore */ }
}

const ui = {
  visibleBars: 68,
  subBars: null,
  twinLegBars: { ce_atm: null, pe_atm: null },
  oiVisibleStrikes: null,
  btZoomFrac: 1.0,
  panOffset: 0,
  hoverIdx: -1,
  hoverX: -1,
  hoverY: -1,
  hoverPrice: null,
  isDragging: false,
  isDraggingY: false,
  isShiftMeasure: false,
  dragStartX: 0,
  dragStartY: 0,
  dragStartPan: 0,
  dragStartYScale: 1.0,
  dragStartYPan: 0,
  yScaleMult: 1.0,
  yPanPrice: 0,
  chartInstrument: 'spot',
  chartStyle: 'candles',
  ticketMoneyness: 'itm',
  showVwap: true,
  showEma: true,
  showSt: true,
  showOiWalls: true,
  showCpr: false,
  showVolume: true,
  showSignals: true,
  showSmartMoney: true,
  showIv: true,
  twinShowIv: true,
  lastMainIv: null,
  smartFilter: 'all',
  lastSmartMoney: null,
  activeTool: 'crosshair',
  magnet: false,
  drawings: {},
  draftDrawing: null,
  measureBox: null,
  chartCfg: loadInitialChartCfgWeb(),
  chartScene: {},
  hoveredChartObj: null,
  selectedChartObj: null,
  dragObjState: null,
  pendingLineClick: null,
  emptyClickStart: null,
  isFullscreen: false,
  barCountdownText: '04:00',
  lastBarSeqBase: null,
  lastCandleCount: 0,
  toastTimer: null,
  touchMode: null,
  touchStartDist: 0,
  touchStartBars: 68,
  touchStartX: 0,
  touchStartPan: 0,
  activeSub: 'score',
  activeTab: 'factors',
  activePillar: 'ALL',
  latestData: null,
  sliderBusy: false,
  btData: null,
  btSeed: 2026,
  twinBars: 42,
  hoverKey: null,
  syncTf: true,
  chartTfs: { main: 5, sub: 5, ce_atm: 5, pe_atm: 5 },
  twinHoverKey: null,
  twinHoverY: -1,
  twinShowLevels: true,
  twinView: {
    ce_atm: { panOffset: 0, yScaleMult: 1.0, yPanPrice: 0 },
    pe_atm: { panOffset: 0, yScaleMult: 1.0, yPanPrice: 0 },
  },
  twinSyncPan: false,
  twinDrag: null,
  twinHoverZone: null,
  twinMeasure: null,
  twinTouchStart: null,
  twinLayout: { heightPx: 230, collapsed: false, splitPct: 50, stack: false },
  chartFocus: false,
};

const TWIN_LAYOUT_KEY = 'nifty_twin_layout_v1';
function loadTwinLayoutWeb() {
  try {
    const raw = JSON.parse(localStorage.getItem(TWIN_LAYOUT_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      if (Number.isFinite(Number(raw.heightPx))) ui.twinLayout.heightPx = Math.max(120, Math.min(620, Math.round(Number(raw.heightPx))));
      if (typeof raw.collapsed === 'boolean') ui.twinLayout.collapsed = raw.collapsed;
      if (Number.isFinite(Number(raw.splitPct))) ui.twinLayout.splitPct = Math.max(25, Math.min(75, Math.round(Number(raw.splitPct))));
      if (typeof raw.stack === 'boolean') ui.twinLayout.stack = raw.stack;
      if (typeof raw.syncPan === 'boolean') ui.twinSyncPan = raw.syncPan;
    }
  } catch (_) { /* ignore */ }
}
function saveTwinLayoutWeb() {
  try {
    localStorage.setItem(TWIN_LAYOUT_KEY, JSON.stringify({ ...ui.twinLayout, syncPan: ui.twinSyncPan }));
  } catch (_) { /* ignore */ }
}
loadTwinLayoutWeb();

const TF_PREFS_KEY = 'nifty_tf_prefs_v1';
function loadTfPrefsWeb() {
  try {
    const raw = JSON.parse(localStorage.getItem(TF_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      ui.syncTf = raw.syncTf !== false;
      if (raw.chartTfs && typeof raw.chartTfs === 'object') {
        for (const k of ['main', 'sub', 'ce_atm', 'pe_atm']) {
          if (TF_OPTIONS.includes(Number(raw.chartTfs[k]))) ui.chartTfs[k] = Number(raw.chartTfs[k]);
        }
      }
    }
  } catch (_) { /* ignore */ }
}
function saveTfPrefsWeb(baseTf) {
  try {
    localStorage.setItem(TF_PREFS_KEY, JSON.stringify({ syncTf: ui.syncTf, timeframeMin: baseTf || 5, chartTfs: ui.chartTfs }));
  } catch (_) { /* ignore */ }
}
loadTfPrefsWeb();

function initDynamicExpiriesWeb() {
  const sel = document.getElementById('selExpiry');
  if (!sel) return;
  const ist = new Date(Date.now() + 330 * 60000);
  const todayIso = ist.toISOString().slice(0, 10);
  const dow = ist.getUTCDay();
  let addDays = (2 - dow + 7) % 7;
  if (addDays === 0 && (ist.getUTCHours() > 15 || (ist.getUTCHours() === 15 && ist.getUTCMinutes() >= 30))) addDays = 7;
  const d1 = new Date(ist.getTime() + addDays * 86400000);
  const exp1 = d1.toISOString().slice(0, 10);
  const d2 = new Date(d1.getTime() + 7 * 86400000);
  const exp2 = d2.toISOString().slice(0, 10);
  const lastTue = (yr, mo) => {
    const dt = new Date(Date.UTC(yr, mo + 1, 0));
    while (dt.getUTCDay() !== 2) dt.setUTCDate(dt.getUTCDate() - 1);
    return dt.toISOString().slice(0, 10);
  };
  let exp3 = lastTue(d1.getUTCFullYear(), d1.getUTCMonth());
  if (exp3 <= exp2) exp3 = lastTue(d1.getUTCFullYear(), d1.getUTCMonth() + 1);
  const dteOf = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    const expMs = Date.UTC(y, m - 1, d, 15, 30, 0);
    return Number(Math.max(0.25, (expMs - ist.getTime()) / 86400000).toFixed(2));
  };
  const seen = new Set();
  const list = [[exp1, exp1 === todayIso ? '0DTE Tue' : 'Weekly Tue'], [exp2, 'Next Wk Tue'], [exp3, 'Monthly Tue']]
    .filter(([iso]) => { if (seen.has(iso)) return false; seen.add(iso); return true; });
  const pickIdx = dteOf(list[0][0]) < 0.4 && list.length > 1 ? 1 : 0;
  sel.innerHTML = list.map(([iso, tag], idx) => {
    const dte = dteOf(iso);
    return `<option value="${iso}|${dte}" ${idx === pickIdx ? 'selected' : ''}>${fmtDateFull(iso)} (${tag} · ${dte.toFixed(1)}d)</option>`;
  }).join('');
}
initDynamicExpiriesWeb();

const $ = (id) => document.getElementById(id);
const fmt = (n, d = 2) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtInt = (n) => Math.round(Number(n)).toLocaleString('en-IN');

function showToast(message, kind = 'warn') {
  const el = $('toastBanner');
  if (!el) return;
  el.textContent = String(message || '');
  el.className = `toast-banner mono ${kind === 'ok' ? 'toast-ok' : kind === 'err' ? 'toast-err' : 'toast-warn'}`;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => el.classList.add('hidden'), 4200);
}

function sigColor(sig) {
  if (sig === 'STRONG BUY' || sig === 'BUY' || sig.includes('BUY CE')) return 'var(--bull)';
  if (sig === 'STRONG SELL' || sig === 'SELL' || sig.includes('BUY PE')) return 'var(--bear)';
  return 'var(--fg-muted)';
}

function getActiveChartCandles(data) {
  const mainTf = getChartTf(data, ui, 'main');
  const spotS = getSpotSeriesForTf(data, mainTf);
  if (ui.chartInstrument !== 'spot' && data.option_charts && data.option_charts[ui.chartInstrument]) {
    const spec = getOptionSpecForTf(data, ui.chartInstrument, mainTf);
    return { isOpt: true, tfMin: mainTf, spec, candles: spec ? spec.candles : [], meta: spotS.meta };
  }
  return { isOpt: false, tfMin: mainTf, spec: null, candles: spotS.candles, meta: spotS.meta };
}

function renderMoneynessStrip(data) {
  const lm = data.live_moneyness;
  if (!lm || !lm.ce || !lm.pe) return;

  $('btnChartSpot').classList.toggle('btn-primary', ui.chartInstrument === 'spot');

  const legs = [
    lm.ce.itm, lm.ce.atm, lm.ce.otm,
    lm.pe.itm, lm.pe.atm, lm.pe.otm,
  ];

  $('moneynessStrip').innerHTML = legs.map((leg) => {
    const isSel = ui.chartInstrument === leg.key;
    const isCe = leg.option_type === 'CE';
    if (!quotedLeg(leg)) return `
      <button type="button" data-chart-key="${leg.key}" data-mon="${leg.moneyness.toLowerCase()}" class="mon-card ${isSel ? 'selected' : ''}">
        <strong>${leg.strike} ${leg.option_type} · ${leg.moneyness}</strong>
        <div class="mon-sig muted">Quote unavailable</div>
      </button>`;
    const actCls = leg.active ? (isCe ? 'active-ce' : 'active-pe') : '';
    const sigCls = leg.active ? (isCe ? 'bull' : 'bear') : 'muted';
    const chgCls = leg.chg_pct >= 0 ? 'bull' : 'bear';
    const optStar = leg.optimal ? ' <span style="color:var(--warn)" title="Optimal Gamma/Theta Strike">★</span>' : '';
    const beTxt = leg.breakeven_1h_pts ? ` · BE ${Number(leg.breakeven_1h_pts).toFixed(0)}pt` : '';
    return `
      <button type="button" data-chart-key="${leg.key}" data-mon="${leg.moneyness.toLowerCase()}" class="mon-card ${actCls} ${isSel ? 'selected' : ''}">
        <div class="mon-top">
          <strong>${leg.strike} ${leg.option_type}${optStar}</strong>
          <span class="mon-badge">${leg.moneyness}</span>
        </div>
        <div class="mon-price-row">
          <span class="mon-ltp">₹${Number(leg.ltp).toFixed(1)}</span>
          <span class="${chgCls}">${leg.chg_pct >= 0 ? '+' : ''}${Number(leg.chg_pct).toFixed(1)}%</span>
        </div>
        <div class="mon-sig ${sigCls}">${leg.signal}</div>
        <div class="mon-sub">Δ ${Number(leg.delta).toFixed(2)} · SL ₹${Number(leg.sl).toFixed(0)}${beTxt}</div>
      </button>`;
  }).join('');
}

function renderHeader(data) {
  const ev = data.evaluation || {};
  const chg = data.spot - data.prev_close;
  const chgPct = (chg / Math.max(data.prev_close, 1)) * 100;

  $('hdrSpot').textContent = fmt(data.spot, 2);
  const sc = $('hdrSpotChg');
  sc.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(1)} (${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%)`;
  sc.className = chg >= 0 ? 'bull' : 'bear';

  $('hdrFutLabel').textContent = futuresLabel(data.futures_source);
  $('hdrFutLabel').title = data.futures_contract || '';
  $('hdrFut').textContent = fmt(data.futures, 2);
  $('hdrBasis').textContent = `(${data.fut_basis >= 0 ? '+' : ''}${Number(data.fut_basis).toFixed(1)})`;
  $('hdrVix').textContent = Number(data.india_vix).toFixed(2);
  const vc = $('hdrVixChg');
  vc.textContent = `${data.india_vix_chg_pct >= 0 ? '+' : ''}${Number(data.india_vix_chg_pct).toFixed(2)}%`;
  vc.className = data.india_vix_chg_pct > 1.5 ? 'bear' : 'bull';

  const vrp = Number(ev.vrp_spread || 0);
  const vrpEl = $('hdrVrp');
  vrpEl.textContent = `(VRP ${vrp >= 0 ? '+' : ''}${vrp.toFixed(1)}%)`;
  vrpEl.className = vrp > 5.0 ? 'warn' : vrp <= 0 ? 'bull' : 'muted';

  $('hdrPcr').textContent = `${Number(ev.pcr_total || 0).toFixed(2)} (Δ ${Number(ev.pcr_intraday || 0).toFixed(2)})`;
  $('hdrMaxPain').textContent = fmtInt(ev.max_pain || 0);
  $('hdrGexFlip').textContent = fmtInt(ev.gamma_flip_strike || ev.atm_strike || 0);

  $('hdrHtfLabel').textContent = `${ev.htf_minutes || 3 * (data.timeframe_min || 5)}m HTF`;
  const htfEl = $('hdrHtfBias');
  const htf = ev.htf_bias || 'NEUTRAL';
  htfEl.textContent = htf;
  htfEl.className = `val ${htf === 'BULLISH' ? 'bull' : htf === 'BEARISH' ? 'bear' : 'muted'}`;

  const regMap = {
    EXPIRY_GAMMA: '0DTE GEX',
    HIGH_VIX_EVENT: 'HI-VIX',
    TREND_EXPANSION: 'TREND',
    BALANCED_INTRADAY: 'BALANCED',
  };
  $('hdrMarketRegime').textContent = regMap[ev.market_regime] || 'BALANCED';

  const sesEl = $('hdrSession');
  const ses = String(ev.session_regime || 'MORNING_PRIME').replace(/_/g, ' ');
  sesEl.textContent = ses.replace('MORNING PRIME', 'PRIME AM').replace('AFTERNOON GAMMA PRIME', 'GAMMA PM').replace('MIDDAY THETA TRAP', 'MIDDAY CHOP').replace('CLOSING CUTOFF', 'CUTOFF').replace('OPEN VOLATILITY', 'OPEN WHIP');
  sesEl.className = `val ${ses.includes('PRIME') ? 'bull' : ses.includes('CUTOFF') ? 'bear' : 'warn'}`;

  const bkUp = String(data.broker || 'sim').toUpperCase();
  $('btnBrokerCfg').textContent = `Broker: ${bkUp}`;
  $('btnPlayPause').textContent = data.playing ? 'Pause Live' : 'Resume Live';
  $('liveDot').classList.toggle('paused', !data.playing);
  if ($('hdrStreamBadge')) {
    $('hdrStreamBadge').textContent = !data.playing ? '⏸ PAUSED' : data.broker === 'sim' ? '● LIVE SIM' : `● LIVE · ${bkUp}`;
    $('hdrStreamBadge').style.color = !data.playing ? 'var(--warn)' : data.warning ? 'var(--warn)' : 'var(--bull)';
    $('hdrStreamBadge').style.borderColor = $('hdrStreamBadge').style.color;
  }

  const wb = $('warnBanner');
  if (data.warning) {
    wb.textContent = data.warning;
    wb.classList.remove('hidden');
  } else {
    wb.classList.add('hidden');
  }

  // OHLC legend synced to Spot or selected CE/PE ITM/ATM/OTM chart + Streaming Date
  const active = getActiveChartCandles(data);
  const hIdx = findBarIdxForHover(active.candles, ui, active.tfMin);
  const isHov = hIdx >= 0 && hIdx < active.candles.length;
  const idx = isHov ? hIdx : active.candles.length - 1;
  const c = active.candles[idx];
  const m = (active.meta || data.bar_meta || [])[idx] || {};
  const modeTag = $('chartModeTag');
  const styleBadge = ui.chartStyle === 'heikin' ? ' · HA' : ui.chartStyle === 'hollow' ? ' · Hollow' : ui.chartStyle === 'bars' ? ' · OHLC' : ui.chartStyle === 'baseline' ? ' · Baseline' : ui.chartStyle === 'area' ? ' · Area' : ui.chartStyle === 'stepline' ? ' · Step' : '';
  const tfLbl = fmtTf(active.tfMin);
  if ($('chartStreamDate') && c) {
    const dStr = c.date || data.stream_date || '';
    $('chartStreamDate').textContent = `📅 ${fmtDateFull(dStr)} · ${c.timestamp} IST${isHov ? '' : ' · LIVE'}`;
  }
  if ($('subDateBadge')) {
    const subTf = getChartTf(data, ui, 'sub');
    const subCs = getSpotSeriesForTf(data, subTf).candles;
    const shi = findBarIdxForHover(subCs, ui, subTf);
    const sc = (shi >= 0 && shi < subCs.length) ? subCs[shi] : subCs[subCs.length - 1];
    if (sc) $('subDateBadge').textContent = `${fmtDateFull(sc.date || data.stream_date || '')} · ${sc.timestamp} · ${fmtTf(subTf)}`;
  }

  if (active.isOpt) {
    const s = active.spec;
    $('chartTitle').textContent = `${s.contract} (${s.moneyness}) · ${tfLbl}${styleBadge}`;
    modeTag.textContent = `${s.option_type} ${s.moneyness} MODELLED PREMIUM OHLC`;
    modeTag.className = `status-pill mono ${s.option_type === 'CE' ? 'bull-bg' : 'bear-bg'}`;
    if (c) {
      $('legO').textContent = `₹${Number(c.open).toFixed(1)}`;
      $('legH').textContent = `₹${Number(c.high).toFixed(1)}`;
      $('legL').textContent = `₹${Number(c.low).toFixed(1)}`;
      $('legC').textContent = `₹${Number(c.close).toFixed(1)}`;
      $('legVwapLbl').textContent = 'SL';
      $('legVwap').textContent = `₹${Number(s.sl).toFixed(1)}`;
      $('legVwap').className = 'bear';
      $('legStLbl').textContent = 'T1';
      const stEl = $('legSt');
      stEl.textContent = `₹${Number(s.t1).toFixed(1)}`;
      stEl.className = 'bull';
    }
  } else {
    $('chartTitle').textContent = `NIFTY 50 · ${tfLbl}${styleBadge}`;
    modeTag.textContent = 'SPOT + CE/PE ITM·ATM·OTM SIGNALS';
    modeTag.className = 'status-pill warn-bg mono';
    if (c) {
      $('legO').textContent = fmt(c.open, 1);
      $('legH').textContent = fmt(c.high, 1);
      $('legL').textContent = fmt(c.low, 1);
      $('legC').textContent = fmt(c.close, 1);
      $('legVwapLbl').textContent = 'VWAP';
      $('legVwap').textContent = m.vwap ? fmt(m.vwap, 1) : '--';
      $('legVwap').className = '';
      $('legStLbl').textContent = 'ST';
      const stEl = $('legSt');
      stEl.textContent = m.supertrend ? fmt(m.supertrend, 1) : '--';
      stEl.className = m.supertrend_dir === 1 ? 'bull' : 'bear';
    }
  }
  if ($('legIv') && c) {
    const ivSeries = computeIvSeries(active.candles, active.meta || data.bar_meta || [], active.isOpt ? active.spec : null, data);
    const bIv = ivSeries.byBar[idx];
    if (bIv) {
      const sc = bIv.sessChg || 0;
      const ar = sc > 0.03 ? '▲' : sc < -0.03 ? '▼' : '•';
      if ($('legIvLbl')) $('legIvLbl').textContent = active.isOpt ? 'OPT IV' : 'ATM IV';
      $('legIv').textContent = `${bIv.iv.toFixed(1)}% (${ar}${sc >= 0 ? '+' : ''}${sc.toFixed(2)})`;
      $('legIv').style.color = (sc >= 0.05 || bIv.d1 >= 0.12) ? '#e879f9' : (sc <= -0.05 ? '#38bdf8' : 'var(--fg)');
    }
  }
}

function getSelectedTicketLeg(data) {
  const ev = data.evaluation;
  const lm = data.live_moneyness;
  if (!ev || !lm) return null;

  // If user clicked a specific CE/PE option chart, mirror that contract in the ticket
  if (ui.chartInstrument !== 'spot') {
    const [side, mon] = ui.chartInstrument.split('_');
    if (lm[side] && lm[side][mon]) return lm[side][mon];
  }
  const sig = ev.signal;
  if (sig === 'STRONG BUY' || sig === 'BUY') return lm.ce[ui.ticketMoneyness] || lm.ce.itm;
  if (sig === 'STRONG SELL' || sig === 'SELL') return lm.pe[ui.ticketMoneyness] || lm.pe.itm;
  return null;
}

function quotedLeg(leg) {
  return leg?.has_price !== false && Number.isFinite(leg?.ltp) && leg.ltp > 0;
}

function paperBlock(data) {
  if (data.entry_block_reason) return data.entry_block_reason;
  if (data.paper_book?.risk_guard?.breaker_state === 'LOCKED') return 'Circuit breaker locked';
  const [hh, mm] = (data.candles?.at(-1)?.timestamp || '').split(':').map(Number);
  return hh * 60 + mm >= 15 * 60 + 20 ? 'End of day square-off at 15:20 IST' : '';
}

function renderRightRail(data) {
  const ev = data.evaluation;
  if (!ev) return;

  const sig = ev.signal;
  const badge = $('signalBadge');
  badge.textContent = sig === 'STRONG BUY' ? 'STRONG BUY · CE' : sig === 'BUY' ? 'BUY · CE' : sig === 'STRONG SELL' ? 'STRONG SELL · PE' : sig === 'SELL' ? 'SELL · PE' : 'NEUTRAL / WAIT';
  badge.style.color = sigColor(sig);

  const comp = Number(ev.composite_score || 0);
  const compEl = $('compositeScore');
  compEl.textContent = `${comp >= 0 ? '+' : ''}${comp.toFixed(1)}`;
  compEl.style.color = sigColor(sig);

  const bar = $('compositeBar');
  const hw = Math.min(50, Math.abs(comp) / 2);
  bar.style.left = comp >= 0 ? '50%' : `${50 - hw}%`;
  bar.style.width = `${hw}%`;
  bar.style.background = comp >= 20 ? 'var(--bull)' : comp <= -20 ? 'var(--bear)' : 'var(--warn)';

  $('factorVoteCounts').textContent = `${ev.bullish_count} Bull · ${ev.neutral_count} Neut · ${ev.bearish_count} Bear`;
  if ($('ocConfidenceVal')) {
    const ocC = Number(ev.oc_confidence || 0);
    const ocR = Number(ev.oc_flow_recent || 0);
    $('ocConfidenceVal').textContent = `${ocC.toFixed(1)}%`;
    $('ocConfidenceVal').style.color = ocC >= 65 ? 'var(--bull)' : ocC >= 45 ? 'var(--warn)' : 'var(--bear)';
    const rTxt = `${ocR >= 0 ? '+' : ''}${(ocR * 100).toFixed(0)}`;
    $('ocRecentVal').textContent = ev.oc_flow_available === false ? '—' : ev.oc_flow_reversal ? `REVERSAL ${rTxt}` : rTxt;
    $('ocRecentVal').style.color = ev.oc_flow_reversal ? 'var(--bear)' : ocR > 0.1 ? 'var(--bull)' : ocR < -0.1 ? 'var(--bear)' : '';
  }

  const pillars = ev.pillar_scores || {};
  const pWts = ev.pillar_weights || {};
  $('pillarGrid').innerHTML = ['Technical', 'Open Interest', 'Options & Vol', 'Fundamental'].map((k) => {
    const s = Number(pillars[k] || 0);
    const wt = pWts[k] ? ` (${Math.round(pWts[k])}%)` : '';
    const clr = s >= 15 ? 'var(--bull)' : s <= -15 ? 'var(--bear)' : 'var(--warn)';
    return `
      <div class="pillar-box mono">
        <div class="pillar-top">
          <span class="muted">${k}${wt}</span>
          <strong style="color:${clr}">${s >= 0 ? '+' : ''}${s.toFixed(0)}</strong>
        </div>
        <div class="mini-track">
          <div class="mini-fill" style="width:${Math.min(100, Math.abs(s))}%;background:${clr}"></div>
        </div>
      </div>`;
  }).join('');

  // Trade Ticket synced with ITM / ATM / OTM selector + 4-Regime Playbook
  document.querySelectorAll('.mon-pick-btn').forEach((b) => {
    b.classList.toggle('btn-primary', b.dataset.mon === ui.ticketMoneyness);
  });
  $('ticketMoneynessMeta').textContent = ui.ticketMoneyness === 'itm' ? '1-Strike ITM (High Δ)' : ui.ticketMoneyness === 'atm' ? 'At-The-Money (Liquid)' : '1-Strike OTM (High Gamma)';

  const leg = getSelectedTicketLeg(data);
  const t = ev.trade_ticket;
  const tag = $('ticketActionTag');
  const execBtn = $('btnExecPaper');
  const stratBtn = $('btnExecStrategy');

  const stratEl = $('ticketStrategyMode');
  const hedgeEl = $('ticketSpreadHedge');
  const pbMeta = $('ticketPlaybookMeta');
  stratEl.textContent = `${t.strategy_mode || 'STAND ASIDE'}${t.size_multiplier ? ` · Size ${t.size_multiplier}x` : ''}`;
  if (t.spread_hedge_contract) {
    hedgeEl.textContent = t.spread_net_debit
      ? `Hedge: ${t.spread_hedge_contract} (Net Debit ₹${Number(t.spread_net_debit).toFixed(1)})`
      : t.spread_hedge_contract;
    hedgeEl.classList.remove('hidden');
  } else {
    hedgeEl.classList.add('hidden');
  }
  const metaParts = [];
  if (t.breakevens && t.breakevens !== 'N/A') metaParts.push(`BE: ${t.breakevens}`);
  if (t.pop_est_pct) metaParts.push(`POP: ${Number(t.pop_est_pct).toFixed(0)}%`);
  if (t.vega !== undefined) metaParts.push(`Vega: ${Number(t.vega) >= 0 ? '+' : ''}${Number(t.vega).toFixed(1)}`);
  if (ev.range_exhaustion_pct !== undefined) metaParts.push(`EM Used: ${Number(ev.range_exhaustion_pct).toFixed(0)}%`);
  pbMeta.textContent = metaParts.join(' · ');

  // Multi-leg Playbook 1-Click Deploy Button (Debit Spread or Iron Condor)
  const feedBlock = paperBlock(data);
  const singleBlock = feedBlock || (!quotedLeg(leg) ? 'Quote unavailable' : '');
  if (t.strategy_kind === 'DEBIT_SPREAD' || t.strategy_kind === 'IRON_CONDOR') {
    stratBtn.classList.remove('hidden');
    stratBtn.disabled = Boolean(feedBlock);
    stratBtn.textContent = feedBlock || (t.strategy_kind === 'IRON_CONDOR'
      ? `Paper Deploy 4-Leg Iron Condor (Cr ₹${Number(t.net_credit || t.ltp).toFixed(2)})`
      : `Paper Deploy ${t.option_type} Debit Spread (Net ₹${Number(t.spread_net_debit || t.ltp).toFixed(2)})`);
  } else {
    stratBtn.classList.add('hidden');
  }

  if (leg) {
    const isCe = leg.option_type === 'CE';
    tag.textContent = leg.signal;
    tag.className = `status-pill ${isCe ? 'bull-bg' : 'bear-bg'}`;
    $('ticketContract').textContent = `${leg.contract} (${leg.moneyness})`;
    $('ticketLtp').textContent = `₹${Number(leg.ltp).toFixed(1)}`;
    $('ticketSl').textContent = `₹${Number(leg.sl).toFixed(1)}`;
    $('ticketT1').textContent = `₹${Number(leg.t1).toFixed(1)}`;
    $('ticketT2').textContent = `₹${Number(leg.t2).toFixed(1)}`;
    $('ticketCap').textContent = `₹${fmtInt(leg.cap_per_lot)}`;
    $('ticketRisk').textContent = `₹${fmtInt(leg.risk_per_lot)}`;
    $('ticketGreeks').textContent = `${Number(leg.delta).toFixed(2)} / ${Number(leg.theta).toFixed(0)} / ${Number(leg.iv).toFixed(1)}%`;
    $('ticketNote').textContent = t.note || `${leg.moneyness} ${leg.option_type} selected. T1 books 50% & trails SL to Breakeven; 35m dead-trade Time-Stop.`;

    if (!quotedLeg(leg)) {
      for (const field of ['Ltp', 'Sl', 'T1', 'T2', 'Cap', 'Risk', 'Greeks']) $('ticket' + field).textContent = '—';
      $('ticketNote').textContent = 'A price is required for this strike.';
    }
    execBtn.disabled = Boolean(singleBlock);
    execBtn.className = singleBlock ? 'btn' : `btn ${isCe ? 'btn-bull' : 'btn-bear'}`;
    execBtn.textContent = singleBlock || `Paper Buy ${leg.strike} ${leg.option_type} (${leg.moneyness})`;
  } else {
    tag.textContent = t.action;
    tag.className = 'status-pill warn-bg';
    $('ticketContract').textContent = t.contract;
    $('ticketLtp').textContent = t.strategy_kind === 'IRON_CONDOR' ? `Cr ₹${Number(t.net_credit || t.ltp).toFixed(1)}` : `₹${Number(t.ltp).toFixed(1)}`;
    $('ticketSl').textContent = t.stop_loss_premium ? `₹${Number(t.stop_loss_premium).toFixed(1)}` : '--';
    $('ticketT1').textContent = t.target_1_premium ? `₹${Number(t.target_1_premium).toFixed(1)}` : '--';
    $('ticketT2').textContent = t.target_2_premium ? `₹${Number(t.target_2_premium).toFixed(1)}` : '--';
    $('ticketCap').textContent = t.capital_per_lot ? `₹${fmtInt(t.capital_per_lot)}` : '--';
    $('ticketRisk').textContent = t.max_risk_per_lot ? `₹${fmtInt(t.max_risk_per_lot)}` : '--';
    $('ticketGreeks').textContent = `Θ ${Number(t.theta) >= 0 ? '+' : ''}${Number(t.theta).toFixed(1)} | ${Number(t.iv).toFixed(1)}%`;
    $('ticketNote').textContent = t.note;
    execBtn.disabled = true;
    execBtn.className = 'btn';
    execBtn.textContent = feedBlock || (t.strategy_kind === 'IRON_CONDOR' ? 'Use the condor playbook' : 'Wait for signal');
  }

  // Signal Tape with ITM / ATM / OTM option prices at trigger
  const logs = data.signals_log || [];
  $('sigTapeCount').textContent = `${logs.length} signals`;
  $('signalTape').innerHTML = logs.length
    ? logs.slice(0, 8).map((s) => {
        const match = (data.option_chain || []).find(r => r.strike === s.strike);
        const curLtp = match ? (s.option_type === 'CE' ? match.ce_ltp : match.pe_ltp) : s.entry_ltp;
        const pnl = Math.round((curLtp - s.entry_ltp) * LOT_SIZE);
        const isBuy = s.signal.includes('BUY');
        const op = s.option_prices;
        const priceLine = op
          ? `${op.side} ITM ${op.itm.strike} ₹${op.itm.ltp.toFixed(0)} · ATM ${op.atm.strike} ₹${op.atm.ltp.toFixed(0)} · OTM ${op.otm.strike} ₹${op.otm.ltp.toFixed(0)}`
          : `${s.contract} @ ₹${Number(s.entry_ltp).toFixed(1)}`;
        return `
          <div class="tape-row">
            <div style="min-width:0">
              <div><strong class="${isBuy ? 'bull' : 'bear'}">${s.signal}</strong> <span class="muted">${s.date ? fmtDateShort(s.date) + ' ' : ''}${s.time} · Spot ${fmt(s.spot, 0)}</span></div>
              <div class="muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${priceLine}</div>
            </div>
            <div style="text-align:right;flex-shrink:0">
              <strong class="${pnl >= 0 ? 'bull' : 'bear'}">${pnl >= 0 ? '+' : ''}₹${fmtInt(pnl)}</strong>
              <div class="muted">Score ${s.score >= 0 ? '+' : ''}${Number(s.score).toFixed(0)}</div>
            </div>
          </div>`;
      }).join('')
    : `<div class="muted" style="padding:12px;text-align:center">Monitoring 32 factors for confluence signal...</div>`;
}

function renderActiveTab(data) {
  const ev = data.evaluation;
  if (!ev) return;

  renderSignalAudit(ev, ui.activeTab === 'risk');
  const pb = data.paper_book || { positions: [] };
  $('paperCountTab').textContent = String((pb.positions || []).length);
  renderJournalCountsWeb();

  if (ui.activeTab === 'journal') {
    renderJournalPaneWeb(false);
  }

  if (ui.activeTab === 'factors') {
    const list = ui.activePillar === 'ALL'
      ? ev.factors
      : ev.factors.filter(f => f.pillar === ui.activePillar);
    $('factorsTableBody').innerHTML = list.map((f) => {
      const clr = f.status === 'BULLISH' ? 'var(--bull)' : f.status === 'BEARISH' ? 'var(--bear)' : 'var(--fg-muted)';
      const bw = Math.min(50, Math.abs(f.score) * 50);
      const bl = f.score >= 0 ? 50 : 50 - bw;
      return `
        <tr>
          <td class="muted">${f.id}</td>
          <td style="font-family:var(--font-sans);font-weight:600;white-space:nowrap">${f.name}</td>
          <td class="muted" style="font-family:var(--font-sans);white-space:nowrap">${f.pillar}</td>
          <td style="white-space:nowrap">${f.value_display}</td>
          <td class="muted">${Number(f.weight).toFixed(1)}%</td>
          <td>
            <div class="score-cell">
              <div class="score-mini-track">
                <div class="meter-mid"></div>
                <div class="meter-fill" style="left:${bl}%;width:${bw}%;background:${clr}"></div>
              </div>
              <strong style="color:${clr}">${f.weighted_points >= 0 ? '+' : ''}${Number(f.weighted_points).toFixed(1)}</strong>
            </div>
          </td>
          <td style="color:${clr};font-weight:700">${f.status}</td>
          <td class="muted" style="font-family:var(--font-sans);min-width:210px">${f.rationale}</td>
        </tr>`;
    }).join('');
  }

  if (ui.activeTab === 'chain') {
    renderPayoffDesk({
      rows: data.option_chain || [], spot: data.spot, future: data.futures,
      source: data.futures_source, contract: data.futures_contract, feed: data.broker, expiry: data.expiry_label,
    });
    $('ocPcrTot').textContent = Number(ev.pcr_total).toFixed(2);
    $('ocPcrChg').textContent = Number(ev.pcr_intraday).toFixed(2);
    $('ocStraddle').textContent = `₹${Number(ev.atm_straddle).toFixed(0)} (±${Math.round(ev.expected_move_pts || 0)}pt)`;
    $('ocWalls').textContent = `${ev.max_pe_oi_strike} – ${ev.max_ce_oi_strike}`;
    $('ocGex').textContent = `₹${ev.net_gex_cr >= 0 ? '+' : ''}${Math.round(ev.net_gex_cr)}Cr / ${ev.gamma_flip_strike || ev.atm_strike}`;

    $('optionChainBody').innerHTML = (data.option_chain || []).map((r) => {
      const isAtm = r.strike === ev.atm_strike;
      const tags = [];
      if (isAtm) tags.push('ATM');
      if (r.strike === ev.max_ce_oi_strike) tags.push('RES');
      if (r.strike === ev.max_pe_oi_strike) tags.push('SUP');
      if (r.strike === ev.max_pain) tags.push('MP');
      if (r.strike === ev.gamma_flip_strike) tags.push('FLIP');
      return `
        <tr class="${isAtm ? 'atm-row' : ''}">
          <td>${(r.ce_oi / 1e5).toFixed(1)}</td>
          <td class="${r.ce_chg_oi >= 0 ? 'bear' : 'bull'}">${r.ce_chg_oi >= 0 ? '+' : ''}${(r.ce_chg_oi / 1e5).toFixed(1)}</td>
          <td class="muted">${Number(r.ce_iv).toFixed(1)}</td>
          <td class="muted">${Number(r.ce_delta).toFixed(2)}</td>
          <td><strong>${r.ce_has_price === false ? '—' : Number(r.ce_ltp).toFixed(2)}</strong></td>
          <td class="center">${r.strike}${tags.length ? ` <span style="color:var(--accent)">[${tags.join('·')}]</span>` : ''}</td>
          <td><strong>${r.pe_has_price === false ? '—' : Number(r.pe_ltp).toFixed(2)}</strong></td>
          <td class="muted">${Number(r.pe_delta).toFixed(2)}</td>
          <td class="muted">${Number(r.pe_iv).toFixed(1)}</td>
          <td class="${r.pe_chg_oi >= 0 ? 'bull' : 'bear'}">${r.pe_chg_oi >= 0 ? '+' : ''}${(r.pe_chg_oi / 1e5).toFixed(1)}</td>
          <td>${(r.pe_oi / 1e5).toFixed(1)}</td>
        </tr>`;
    }).join('');
    drawOiWallChart($('oiChart'), data, ui);
  }

  if (ui.activeTab === 'macro') {
    const m = data.macro || {};
    const bnf = Number(m.bank_nifty_chg_pct || 0);
    const bnfEl = $('bnfBadge');
    bnfEl.textContent = `Bank Nifty: ${bnf >= 0 ? '+' : ''}${bnf.toFixed(2)}%`;
    bnfEl.className = `mono ${bnf >= 0 ? 'bull' : 'bear'}`;

    $('heavyweightList').innerHTML = (data.constituents || []).map((c) => {
      const clr = c.chg_pct >= 0 ? 'var(--bull)' : 'var(--bear)';
      const bw = Math.min(50, Math.abs(c.chg_pct) * 18);
      const bl = c.chg_pct >= 0 ? 50 : 50 - bw;
      return `
        <div class="hw-row">
          <div class="hw-sym"><strong>${c.symbol}</strong><span class="muted">${Number(c.weight).toFixed(2)}%</span></div>
          <div class="hw-bar"><div class="meter-mid"></div><div class="meter-fill" style="left:${bl}%;width:${bw}%;background:${clr}"></div></div>
          <div class="hw-val" style="color:${clr}">${c.chg_pct >= 0 ? '+' : ''}${Number(c.chg_pct).toFixed(2)}%</div>
        </div>`;
    }).join('');

    const adv = m.advances || 0, dec = m.declines || 0;
    const advPct = (adv / Math.max(adv + dec, 1)) * 100;
    $('adText').textContent = `${adv} Adv · ${dec} Dec · 1 Unch`;
    $('adAdvBar').style.width = `${advPct}%`;
    $('adDecBar').style.width = `${100 - advPct}%`;

    if (!ui.sliderBusy) {
      $('inFiiCash').value = m.fii_cash_cr; $('valFiiCash').textContent = `${m.fii_cash_cr >= 0 ? '+' : ''}${fmtInt(m.fii_cash_cr)}`;
      $('inDiiCash').value = m.dii_cash_cr; $('valDiiCash').textContent = `${m.dii_cash_cr >= 0 ? '+' : ''}${fmtInt(m.dii_cash_cr)}`;
      $('inFiiLs').value = m.fii_fut_long_pct; $('valFiiLs').textContent = `${Math.round(m.fii_fut_long_pct)}%`;
      $('inUsdInr').value = m.usd_inr; $('valUsdInr').textContent = Number(m.usd_inr).toFixed(2);
      $('inBrent').value = m.brent_crude; $('valBrent').textContent = Number(m.brent_crude).toFixed(1);
      $('inYield').value = m.india_10y_yield; $('valYield').textContent = `${Number(m.india_10y_yield).toFixed(2)}%`;
      $('inPe').value = m.nifty_pe; $('valPe').textContent = Number(m.nifty_pe).toFixed(2);
      $('inRbiStance').value = m.rbi_stance || 'Neutral';
    }
  }

  if (ui.activeTab === 'paper') {
    const setPnl = (id, v) => {
      const el = $(id);
      el.textContent = `${v >= 0 ? '+' : ''}₹${fmtInt(v)}`;
      el.className = `v ${v > 0 ? 'bull' : v < 0 ? 'bear' : ''}`;
    };
    setPnl('ptTotalPnl', pb.total_pnl || 0);
    setPnl('ptOpenPnl', pb.open_pnl || 0);
    setPnl('ptRealPnl', pb.realized_pnl || 0);
    $('ptWinRate').textContent = `${Number(pb.win_rate || 0).toFixed(1)}% (${pb.closed_count || 0})`;

    const pg = pb.portfolio_greeks || {};
    const rg = pb.risk_guard || {};
    const dEl = $('pgDelta');
    const nd = Number(pg.net_delta || 0);
    dEl.textContent = `${nd >= 0 ? '+' : ''}${nd.toFixed(1)}`;
    dEl.className = `v ${nd > 0 ? 'bull' : nd < 0 ? 'bear' : ''}`;
    $('pgGamma').textContent = Number(pg.net_gamma || 0).toFixed(4);
    const thEl = $('pgTheta');
    const thV = Number(pg.daily_theta_rs || 0);
    thEl.textContent = `${thV >= 0 ? '+' : ''}₹${fmtInt(thV)}`;
    thEl.className = `v ${thV >= 0 ? 'bull' : 'bear'}`;
    const vgEl = $('pgVega');
    const vgV = Number(pg.net_vega_rs || 0);
    vgEl.textContent = `${vgV >= 0 ? '+' : ''}₹${fmtInt(vgV)}`;
    vgEl.className = `v ${vgV >= 0 ? 'bull' : 'warn'}`;
    $('pgCap').textContent = `₹${fmtInt(pg.capital_deployed || 0)}`;

    const brEl = $('pgBreaker');
    const st = rg.breaker_state || 'ACTIVE';
    brEl.textContent = st === 'LOCKED' ? 'LOCKED' : st === 'THROTTLED_0.5X' ? '0.5x THROTTLE' : 'ACTIVE';
    brEl.className = `v ${st === 'LOCKED' ? 'bear' : st === 'THROTTLED_0.5X' ? 'warn' : 'bull'}`;
    $('btnResetBreaker').classList.toggle('hidden', st !== 'LOCKED');

    const rows = pb.positions || [];
    $('paperTableBody').innerHTML = rows.length
      ? rows.map((p) => {
          const isCondor = p.strategy_kind === 'IRON_CONDOR';
          const tagHtml = p.t1_hit
            ? ' <span class="bull">[T1·BE]</span>'
            : isCondor
              ? ' <span class="warn">[CONDOR]</span>'
              : ` <span class="muted">[${p.bars_held || 0}/7b]</span>`;
          return `
        <tr>
          <td>${p.id}</td>
          <td class="muted">${p.opened_at}</td>
          <td class="${p.signal.includes('BUY') ? 'bull' : p.signal.includes('SELL') ? 'bear' : 'warn'}"><strong>${p.signal}</strong></td>
          <td><strong>${p.contract}</strong> <span class="muted">(${p.moneyness || 'ATM'})</span></td>
          <td>${p.qty} (${p.lots}L)</td>
          <td>₹${Number(p.entry_ltp).toFixed(1)}</td>
          <td>₹${Number(p.exit_ltp || p.current_ltp).toFixed(1)}</td>
          <td class="muted">₹${Number(p.stop_loss).toFixed(0)} / ₹${Number(p.target_2).toFixed(0)}${tagHtml}</td>
          <td class="${p.pnl >= 0 ? 'bull' : 'bear'}"><strong>${p.pnl >= 0 ? '+' : ''}₹${fmtInt(p.pnl)}</strong></td>
          <td>
            ${p.status === 'OPEN'
              ? `<button data-close-pos="${p.id}" class="btn btn-sm btn-bear">Square Off</button>`
              : `<span class="status-pill ${p.pnl >= 0 ? 'bull-bg' : 'bear-bg'}">${p.status}</span>`}
          </td>
        </tr>`;
        }).join('')
      : `<tr><td colspan="10" class="muted" style="text-align:center;padding:18px">No paper trades yet. Execute any ITM/ATM/OTM CE/PE strike or deploy a Debit Spread / Iron Condor from the Playbook.</td></tr>`;
  }

  if (ui.activeTab === 'risk') {
    renderSizer(data);
  }

  if (ui.activeTab === 'backtest') {
    if (!ui.btData) {
      loadAndRenderBacktest(ui.btSeed);
    } else {
      renderBacktestView(ui.btData);
    }
  }
}

function renderBacktestView(bt) {
  const b = bt.v2_baseline;
  const u = bt.v3_upgraded;
  const p = bt.v4_pro || u;
  const d = bt.delta;
  const d3 = bt.delta_vs_v3 || { net_pnl_gain_rs: 0, drawdown_reduction_rs: 0 };
  $('btKpiStrip').innerHTML = `
    <div class="kpi-card"><div class="k">v4 Pro Win Rate</div><div class="v bull">${p.win_rate_pct}% (${d.win_rate_gain_pct >= 0 ? '+' : ''}${d.win_rate_gain_pct}%)</div></div>
    <div class="kpi-card"><div class="k">v4 Profit Factor</div><div class="v bull">${p.profit_factor} (vs ${u.profit_factor})</div></div>
    <div class="kpi-card"><div class="k">v4 Net P&amp;L (1 Lot)</div><div class="v ${p.net_pnl_rs >= 0 ? 'bull' : 'bear'}">${p.net_pnl_rs >= 0 ? '+' : ''}₹${fmtInt(p.net_pnl_rs)}</div></div>
    <div class="kpi-card"><div class="k">v4 Max Drawdown</div><div class="v bull">₹${fmtInt(p.max_drawdown_rs)} (-₹${fmtInt(d3.drawdown_reduction_rs)})</div></div>
    <div class="kpi-card"><div class="k">Gain vs v2 / v3</div><div class="v" style="color:var(--accent)">+₹${fmtInt(d.net_pnl_gain_rs)} / +₹${fmtInt(d3.net_pnl_gain_rs)}</div></div>`;

  const rows = bt.v4_pro ? [b, u, p] : [b, u];
  $('btTableBody').innerHTML = rows.map((row, idx) => {
    const isTop = idx === rows.length - 1;
    return `
    <tr class="${isTop ? 'atm-row' : ''}">
      <td style="font-family:var(--font-sans);font-weight:700">${row.version}</td>
      <td>${row.total_trades} (${row.wins}W/${row.losses}L)</td>
      <td class="${isTop ? 'bull' : ''}"><strong>${row.win_rate_pct}%</strong></td>
      <td class="${isTop ? 'bull' : ''}"><strong>${row.profit_factor}</strong></td>
      <td class="${row.net_pnl_rs >= 0 ? 'bull' : 'bear'}"><strong>${row.net_pnl_rs >= 0 ? '+' : ''}₹${fmtInt(row.net_pnl_rs)}</strong></td>
      <td>₹${fmtInt(row.expectancy_per_trade_rs)}</td>
      <td class="bull">+₹${fmtInt(row.avg_win_rs)}</td>
      <td class="bear">-₹${fmtInt(row.avg_loss_rs)}</td>
      <td class="${isTop ? 'bull' : 'bear'}">₹${fmtInt(row.max_drawdown_rs)}</td>
      <td>${row.chop_traps_avoided}</td>
    </tr>`;
  }).join('');
  drawBacktestEquityChart($('btChart'), bt, ui);
}

let btInflightPromise = null;
let btInflightSeed = null;
async function loadAndRenderBacktest(seed) {
  if (btInflightPromise && btInflightSeed === seed) {
    await btInflightPromise;
    if (ui.btData && ui.activeTab === 'backtest') renderBacktestView(ui.btData);
    return;
  }
  btInflightSeed = seed;
  btInflightPromise = (async () => {
    try {
      ui.btData = await fetchBacktest(seed, 5);
      if (ui.activeTab === 'backtest') renderBacktestView(ui.btData);
    } catch (_) {
    } finally {
      btInflightPromise = null;
    }
  })();
  await btInflightPromise;
}

function renderSizer(data) {
  const cap = Math.max(25000, Number($('inCapital').value) || 250000);
  const rPct = Math.max(0.5, Number($('inRiskPct').value) || 2.0);
  const maxRisk = cap * (rPct / 100);
  const leg = getSelectedTicketLeg(data);
  if (paperBlock(data) || !quotedLeg(leg) || !(leg.risk_per_lot > 0 && leg.cap_per_lot > 0)) {
    $('sizerOutput').textContent = paperBlock(data) || 'Select a quoted CE or PE for single-leg sizing.';
    return;
  }
  const riskLot = leg.risk_per_lot;
  const capLot = leg.cap_per_lot;
  const lots = Math.max(0, Math.min(Math.floor(maxRisk / riskLot), Math.floor(cap / capLot)));

  $('sizerOutput').innerHTML = `
    <div class="kpi-card"><div class="k">Lots (65 Qty)</div><div class="v" style="color:var(--accent)">${lots}L (${lots * LOT_SIZE})</div></div>
    <div class="kpi-card"><div class="k">Capital Used</div><div class="v">₹${fmtInt(lots * capLot)}</div></div>
    <div class="kpi-card"><div class="k">Risk at stop</div><div class="v bear">₹${fmtInt(lots * riskLot)}</div></div>
    <div class="kpi-card"><div class="k">Target 1 Profit</div><div class="v bull">+₹${fmtInt(lots * (leg.t1 - leg.ltp) * LOT_SIZE)}</div></div>`;
}

function getInstDrawings() {
  const k = ui.chartInstrument || 'spot';
  if (!ui.drawings[k]) ui.drawings[k] = [];
  return ui.drawings[k];
}

function updateToolUi() {
  document.querySelectorAll('.tv-tool-btn[data-tool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tool === ui.activeTool);
  });
  $('btnMagnet').classList.toggle('magnet-on', ui.magnet);
  $('btnJumpLive').classList.toggle('hidden', ui.panOffset <= 0);
  const cfg = ensureChartCfg(ui);
  if ($('btnTextSelectMode')) $('btnTextSelectMode').classList.toggle('active', Boolean(cfg.textSelectMode));

  const isManualY = Math.abs(ui.yScaleMult - 1.0) > 0.02 || Math.abs(ui.yPanPrice) > 0.01;
  $('btnAutoScale').classList.toggle('btn-primary', isManualY);

  const count = getInstDrawings().length;
  const hints = {
    crosshair: 'Click any label or indicator line to select/customize · Drag to pan · Scroll to zoom · Shift+Drag to measure',
    trendline: ui.draftDrawing ? 'Trendline: Click or release second anchor point (Esc to cancel)' : 'Trendline (T): Click or drag between 2 points',
    hline: 'Horizontal S/R Line (H): Click anywhere on chart to mark level',
    fib: ui.draftDrawing ? 'Fibonacci: Click or release swing end point (Esc to cancel)' : 'Fibonacci Retracement (F): Click or drag from swing high to swing low',
    rect: ui.draftDrawing ? 'Price Zone Box: Click or release opposite corner (Esc to cancel)' : 'Price Zone Box (B): Click or drag to mark Supply/Demand rectangle',
    text: 'Text Label (X): Click anywhere on chart to place an editable, draggable callout note',
    measure: ui.draftDrawing ? 'Measure Ruler: Click or release end point to pin measurement' : 'Measure Ruler (M): Click or drag to measure pts, %, bars & 1-Lot ₹ P&L',
    rr_long: 'Long Position R:R Box (R): Click entry price to drop 1:2 Target/SL zone',
    rr_short: 'Short Position R:R Box (S): Click entry price to drop 1:2 Target/SL zone',
  };
  const extras = [];
  if (cfg.textSelectMode) extras.push('SELECTABLE TEXT ON');
  if (ui.magnet) extras.push('MAGNET ON');
  if (cfg.scaleMode && cfg.scaleMode !== 'regular') extras.push(`${cfg.scaleMode.toUpperCase()} SCALE`);
  if (isManualY) extras.push(`Y ${ui.yScaleMult.toFixed(1)}x`);
  if (count > 0) extras.push(`${count} drawing${count > 1 ? 's' : ''}`);
  $('tvToolHint').textContent = extras.length ? `${hints[ui.activeTool] || hints.crosshair} · [${extras.join(' · ')}]` : (hints[ui.activeTool] || hints.crosshair);
  renderChartObjInspectorWeb();
}

function normalizeHexColor(c, fallback = '#3b82f6') {
  if (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c.trim())) return c.trim();
  if (typeof c === 'string' && /^#[0-9a-fA-F]{3}$/.test(c.trim())) {
    const s = c.trim();
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return fallback;
}

function getSelectedSceneItemWeb() {
  if (!ui.selectedChartObj || !ui.chartScene) return null;
  const sc = ui.chartScene[ui.selectedChartObj.chart];
  if (!sc || !Array.isArray(sc.items)) return ui.selectedChartObj;
  return sc.items.find(x => x.id === ui.selectedChartObj.id) || ui.selectedChartObj;
}

function renderChartObjInspectorWeb() {
  const bar = $('chartObjInspector');
  if (!bar) return;
  const item = getSelectedSceneItemWeb();
  if (!item) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  if ($('objInspKindBadge')) {
    $('objInspKindBadge').textContent = item.kind === 'line' ? 'INDICATOR' : item.kind === 'drawing' ? (item.subKind || 'DRAWING').toUpperCase() : (item.isRefLine ? 'LEVEL' : 'LABEL');
  }
  if ($('objInspText')) {
    $('objInspText').textContent = item.text || item.title || item.id;
    $('objInspText').title = item.text || item.title || '';
  }
  const inTxt = $('objInspCustomText');
  if (inTxt) {
    const canText = item.kind === 'label' || item.kind === 'drawing';
    inTxt.classList.toggle('hidden', !canText);
    if (canText && document.activeElement !== inTxt) {
      inTxt.value = item.customText || '';
    }
  }
  if ($('objInspColor')) {
    $('objInspColor').value = normalizeHexColor(item.color, '#3b82f6');
  }
  if ($('objInspSizeVal')) {
    if (item.kind === 'line') {
      $('objInspSizeVal').textContent = `${Number(item.width || 1.6).toFixed(1)}px`;
    } else if (item.kind === 'drawing' && item.subKind !== 'text') {
      $('objInspSizeVal').textContent = `${Number(item.width || 1.6).toFixed(1)}px`;
    } else {
      $('objInspSizeVal').textContent = `${Number(item.scale || 1.0).toFixed(2)}x`;
    }
  }
  if ($('objInspDash')) {
    const hasDash = item.kind === 'line' || item.isRefLine || (item.kind === 'drawing' && item.subKind !== 'text');
    $('objInspDash').classList.toggle('hidden', !hasDash);
    const dName = item.dash || 'solid';
    $('objInspDash').textContent = dName === 'dashed' ? '- - -' : dName === 'dotted' ? '···' : '───';
  }
}

function selectChartObjWeb(chartKey, hit, focusInput = false) {
  if (!hit) {
    ui.selectedChartObj = null;
    renderChartObjInspectorWeb();
    redrawCharts();
    return;
  }
  ui.selectedChartObj = { chart: chartKey, ...hit };
  redrawCharts();
  renderChartObjInspectorWeb();
  if (focusInput && $('objInspCustomText') && !$('objInspCustomText').classList.contains('hidden')) {
    setTimeout(() => { $('objInspCustomText').focus(); $('objInspCustomText').select(); }, 15);
  }
}

const TWIN_IDS = { ce_atm: 'atmCeChart', pe_atm: 'atmPeChart' };

function drawAtmTwins() {
  if (!ui.latestData) return;
  for (const [key, id] of Object.entries(TWIN_IDS)) drawAtmTwinChart($(id), ui.latestData, ui, key);
}

function renderTfControlsWeb(data) {
  const baseTf = Number((data && data.timeframe_min) || 5);
  if (ui.syncTf) ui.chartTfs = { main: baseTf, sub: baseTf, ce_atm: baseTf, pe_atm: baseTf };
  const syncIcon = ui.syncTf ? '🔗' : '⛓';
  if ($('btnSyncTf')) {
    $('btnSyncTf').className = `tf-sync-btn mono ${ui.syncTf ? 'on' : ''}`;
    $('btnSyncTf').textContent = ui.syncTf ? `🔗 Sync TF: ON (${fmtTf(baseTf)})` : '⛓ Sync TF: OFF (MTF)';
  }
  const mkBar = (target, curTf) => TF_OPTIONS.map(tf =>
    `<button type="button" data-tf-target="${target}" data-tf-val="${tf}" class="tf-pill ${curTf === tf ? 'active' : ''}">${fmtTf(tf)}</button>`
  ).join('') + `<button type="button" data-sync-tf-toggle="${target}" class="tf-pill" style="color:${ui.syncTf ? 'var(--accent)' : 'var(--warn)'}" title="Toggle timeframe sync">${syncIcon}</button>`;
  if ($('mainTfGroup')) $('mainTfGroup').innerHTML = mkBar('main', getChartTf(data, ui, 'main'));
  if ($('subTfGroup')) $('subTfGroup').innerHTML = mkBar('sub', getChartTf(data, ui, 'sub'));
  const ceTf = getChartTf(data, ui, 'ce_atm'), peTf = getChartTf(data, ui, 'pe_atm');
  if ($('twinTfGroup')) $('twinTfGroup').innerHTML = mkBar('twins', ceTf === peTf ? ceTf : -1);
}

function renderAtmTwinHeaders(data) {
  const lm = data.live_moneyness;
  if (!lm || !lm.ce || !lm.pe || !$('atmCeHdr')) return;
  const ce = lm.ce.atm, pe = lm.pe.atm;
  if ($('atmTwinDate')) $('atmTwinDate').textContent = `📅 ${fmtDateFull(data.stream_date || '')}`;
  const ceTf = getChartTf(data, ui, 'ce_atm'), peTf = getChartTf(data, ui, 'pe_atm');
  const tfSummary = ceTf === peTf ? fmtTf(ceTf) : `CE ${fmtTf(ceTf)} / PE ${fmtTf(peTf)}`;
  $('atmTwinStrike').textContent = `ATM ${ce.strike} · Exp ${data.expiry_label || ''} · ${tfSummary} · Modelled OHLC`;
  renderTfControlsWeb(data);
  $('atmTwinDot').classList.toggle('paused', data.playing === false);
  $('atmTwinDot').classList.toggle('pulse', data.playing !== false);
  const atmOk = quotedLeg(ce) && quotedLeg(pe);
  const feedBlock = paperBlock(data);
  $('atmStraddle').textContent = atmOk ? `₹${(ce.ltp + pe.ltp).toFixed(1)}` : '—';
  const skew = ce.ltp - pe.ltp;
  $('atmSkew').textContent = `${skew >= 0 ? '+' : ''}₹${skew.toFixed(1)}`;
  $('atmSkew').className = skew >= 0 ? 'bull' : 'bear';
  if ($('atmTwinIv')) {
    const atmIv = (Number(ce.iv || 15) + Number(pe.iv || 15)) / 2;
    const ceSpec = data.option_charts && data.option_charts.ce_atm;
    const peSpec = data.option_charts && data.option_charts.pe_atm;
    const avgSess = ((Number(ceSpec?.iv_sess_chg) || 0) + (Number(peSpec?.iv_sess_chg) || 0)) / 2;
    const ar = avgSess > 0.03 ? '▲' : avgSess < -0.03 ? '▼' : '';
    $('atmTwinIv').textContent = `${atmIv.toFixed(1)}%${ar ? ` ${ar}${avgSess >= 0 ? '+' : ''}${avgSess.toFixed(1)}` : ''}`;
    $('atmTwinIv').style.color = avgSess >= 0.05 ? '#e879f9' : (avgSess <= -0.05 ? '#38bdf8' : 'var(--fg)');
  }
  const mom = (ce.chg_pct || 0) - (pe.chg_pct || 0);
  $('atmMomentum').textContent = mom > 2 ? 'CALLS ▲' : mom < -2 ? 'PUTS ▲' : 'BALANCED';
  $('atmMomentum').className = mom > 2 ? 'bull' : mom < -2 ? 'bear' : 'muted';
  if (!atmOk) {
    $('atmSkew').textContent = '—';
    $('atmMomentum').textContent = '—';
  }
  $('atmTwinBarsLbl').textContent = `${Math.round(ui.twinBars)} bars`;
  for (const [leg, hdrId, cardId] of [[ce, 'atmCeHdr', 'atmCeCard'], [pe, 'atmPeHdr', 'atmPeCard']]) {
    const isCe = leg.option_type === 'CE';
    const side = isCe ? 'bull' : 'bear';
    const available = quotedLeg(leg);
    const legBars = Math.round((ui.twinLegBars && ui.twinLegBars[leg.key]) || ui.twinBars || TWIN_BARS_DEFAULT);
    const cardEl = $(cardId);
    const isCardExp = Boolean($('atmTwinGrid') && $('atmTwinGrid').classList.contains('cz-one-card') && cardEl && !cardEl.classList.contains('cz-card-off'));
    cardEl.classList.toggle('selected', ui.chartInstrument === leg.key);
    const legSpec = data.option_charts && data.option_charts[leg.key];
    const ivSc = Number(legSpec?.iv_sess_chg || 0);
    const ivD1 = Number(legSpec?.iv_chg || 0);
    const ivRising = ivSc >= 0.05 || ivD1 >= 0.12;
    const ivAr = ivSc > 0.03 ? '▲' : ivSc < -0.03 ? '▼' : '';
    const ivBadge = `<span style="color:${ivRising ? '#e879f9' : (ivSc <= -0.05 ? '#38bdf8' : 'inherit')};font-weight:${ivRising ? 700 : 500}" title="Option IV &amp; session ΔIV (${ivD1 >= 0 ? '+' : ''}${ivD1.toFixed(2)} this bar)">IV ${Number(leg.iv).toFixed(1)}%${ivAr ? ` (${ivAr}${ivSc >= 0 ? '+' : ''}${ivSc.toFixed(1)})` : ''}${ivRising && (ivSc >= 0.35 || ivD1 >= 0.18) ? ' ⚡' : ''}</span>`;
    $(hdrId).innerHTML = `
      <strong class="${side}">${leg.contract}${leg.optimal ? ' <span style="color:var(--warn)" title="Optimal strike">★</span>' : ''}</strong>
      ${available ? `<span><strong>₹${Number(leg.ltp).toFixed(1)}</strong> <span class="${leg.chg_pct >= 0 ? 'bull' : 'bear'}">${leg.chg_pct >= 0 ? '+' : ''}${Number(leg.chg_pct).toFixed(1)}%</span></span>
      <div class="row"><span class="muted">Δ${Number(leg.delta).toFixed(2)} · ${ivBadge} · θ${Number(leg.theta).toFixed(1)} · SL ₹${Math.round(leg.sl)} · T1 ₹${Math.round(leg.t1)}</span>
        <strong class="${leg.active ? side : 'muted'}">${leg.signal}</strong></div>` : '<span class="muted">Quote unavailable</span>'}
      <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:4px">
        <span style="display:inline-flex;gap:4px;flex-wrap:wrap">
          <button type="button" data-twin-buy="${leg.key}" ${feedBlock || !available ? 'disabled' : ''} class="twin-btn ${isCe ? 'buy-ce' : 'buy-pe'}" title="Open a 1-click paper trade on this ATM ${leg.option_type}">${feedBlock || !available ? 'Paper entry paused' : `Paper Buy ${leg.option_type} @ ₹${Number(leg.ltp).toFixed(1)}`}</button>
          <button type="button" data-twin-open="${leg.key}" class="twin-btn" title="Load this ATM ${leg.option_type} into the main chart with drawing tools">⤢ Main Chart</button>
          <button type="button" data-twin-expand="${leg.key}" class="twin-btn ${isCardExp ? 'active' : ''}" title="${isCardExp ? 'Contract back to side-by-side CE & PE view' : `Expand ATM ${leg.option_type} chart to full width & taller height`}">${isCardExp ? '⤡ Contract' : '⤢ Expand'}</button>
        </span>
        <span style="display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap">
          <span class="tf-pill-bar" role="group" aria-label="ATM ${leg.option_type} timeframe">${TF_OPTIONS.map(tf => `<button type="button" data-tf-target="${leg.key}" data-tf-val="${tf}" class="tf-pill ${getChartTf(data, ui, leg.key) === tf ? 'active' : ''}">${fmtTf(tf)}</button>`).join('')}</span>
          <span class="chart-ctrl-grp" role="group" aria-label="ATM ${leg.option_type} zoom and refresh">
            <button type="button" data-twin-zoom="${leg.key}:out" class="chart-ctrl-btn" title="Contract candles / zoom out ${leg.option_type} (−)">−</button>
            <span class="muted" style="font-size:10px;padding:0 3px">${legBars}b</span>
            <button type="button" data-twin-zoom="${leg.key}:in" class="chart-ctrl-btn" title="Expand candles / zoom in ${leg.option_type} (+)">+</button>
            <button type="button" data-twin-refresh="${leg.key}" class="chart-ctrl-btn" title="Refresh ${leg.option_type} chart &amp; reset pan/zoom/scale (↻)">↻</button>
          </span>
        </span>
      </div>`;
  }
}

function redrawCharts() {
  if (!ui.latestData) return;
  drawMainChart($('mainChart'), ui.latestData, ui);
  drawSubChart($('subChart'), ui.latestData, ui);
  drawAtmTwins();
  updateToolUi();
}

function setActiveTool(tool) {
  ui.activeTool = tool;
  ui.draftDrawing = null;
  ui.measureBox = null;
  ui.isShiftMeasure = false;
  updateToolUi();
  redrawCharts();
}

function shiftDrawingObj(d, delta) {
  if (!d) return false;
  if (d.p1 && typeof d.p1.idx === 'number') d.p1.idx -= delta;
  if (d.p2 && typeof d.p2.idx === 'number') d.p2.idx -= delta;
  if (typeof d.entryIdx === 'number') d.entryIdx -= delta;
  if (typeof d.endIdx === 'number') d.endIdx -= delta;
  if (d.type === 'hline') return true;
  const maxIdx = Math.max(
    d.p1 ? d.p1.idx : -9999,
    d.p2 ? d.p2.idx : -9999,
    typeof d.endIdx === 'number' ? d.endIdx : -9999,
  );
  return maxIdx > -60;
}

function reconcileBufferShift(data) {
  const newLen = (data.candles || []).length;
  const newBase = typeof data.bar_seq_base === 'number' ? data.bar_seq_base : 0;
  if (ui.lastBarSeqBase !== null) {
    const baseDelta = newBase - ui.lastBarSeqBase;
    if (baseDelta > 0) {
      // Shift every saved drawing across all instruments so annotations stay locked to their candles forever
      for (const k of Object.keys(ui.drawings)) {
        ui.drawings[k] = (ui.drawings[k] || []).filter((d) => shiftDrawingObj(d, baseDelta));
      }
      if (ui.draftDrawing) shiftDrawingObj(ui.draftDrawing, baseDelta);
      if (ui.measureBox) shiftDrawingObj(ui.measureBox, baseDelta);
      if (ui.hoverIdx >= 0) ui.hoverIdx = Math.max(0, ui.hoverIdx - baseDelta);
    }
    const newBarsAdded = (newBase + newLen) - (ui.lastBarSeqBase + ui.lastCandleCount);
    if (ui.panOffset > 0 && newBarsAdded > 0) {
      // Keep historical inspection pinned on the exact bars the user is studying
      const count = Math.min(Math.max(14, Math.round(ui.visibleBars || 68)), newLen);
      ui.panOffset = Math.min(Math.max(0, newLen - count), ui.panOffset + newBarsAdded);
    }
  }
  ui.lastBarSeqBase = newBase;
  ui.lastCandleCount = newLen;
}

function syncControlSelects(data) {
  const ae = document.activeElement;
  if (data.regime && $('selRegime') && ae !== $('selRegime')) $('selRegime').value = data.regime;
  if (data.timeframe_min && $('selTimeframe') && ae !== $('selTimeframe')) $('selTimeframe').value = String(data.timeframe_min);
  if (data.speed_ms && $('selSpeed') && ae !== $('selSpeed')) {
    const match = Array.from($('selSpeed').options).some((o) => o.value === String(data.speed_ms));
    if (match) $('selSpeed').value = String(data.speed_ms);
  }
}

// --- ATM CE & PE Chart Signal Desktop Notifications (shared storage key with Pages build) ---
const ATM_ALERT_PREFS_KEY = 'nifty_atm_alerts_v1';
let atmWebAudioCtx = null;
const atmAlertsWeb = {
  enabled: true,
  sound: true,
  scope: 'all',
  ready: false,
  lastLogSigKey: '',
  activeSide: null,
  sentKeys: new Set(),
  history: [],
};
const escWeb = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function loadAtmAlertPrefsWeb() {
  try {
    const raw = JSON.parse(localStorage.getItem(ATM_ALERT_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      if (typeof raw.enabled === 'boolean') atmAlertsWeb.enabled = raw.enabled;
      if (typeof raw.sound === 'boolean') atmAlertsWeb.sound = raw.sound;
      if (['all', 'pair_markers', 'entry', 'strong'].includes(raw.scope)) atmAlertsWeb.scope = raw.scope;
    }
  } catch (_) { /* ignore */ }
}
function saveAtmAlertPrefsWeb() {
  try {
    localStorage.setItem(ATM_ALERT_PREFS_KEY, JSON.stringify({
      enabled: atmAlertsWeb.enabled,
      sound: atmAlertsWeb.sound,
      scope: atmAlertsWeb.scope,
    }));
  } catch (_) { /* ignore */ }
}
loadAtmAlertPrefsWeb();

function atmPermWeb() {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return window.Notification.permission || 'default';
}
function makeAtmIconWeb(kind) {
  const bg = kind === 'ce' ? '%2323b87a' : kind === 'pe' ? '%23e54858' : '%23f59e0b';
  const glyph = kind === 'ce' ? 'CE%E2%96%B2' : kind === 'pe' ? 'PE%E2%96%BC' : 'EXIT';
  return `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="20" fill="%230f141c"/><rect x="6" y="6" width="84" height="84" rx="16" fill="${bg}" fill-opacity="0.18" stroke="${bg}" stroke-width="4"/><text x="48" y="57" text-anchor="middle" font-family="monospace" font-weight="800" font-size="24" fill="${bg}">${glyph}</text></svg>`;
}
function playAtmChimeWeb(kind) {
  if (!atmAlertsWeb.sound) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!atmWebAudioCtx) atmWebAudioCtx = new Ctx();
    if (atmWebAudioCtx.state === 'suspended') atmWebAudioCtx.resume().catch(() => {});
    const now = atmWebAudioCtx.currentTime;
    const notes = kind === 'ce' ? [587.33, 880.0] : kind === 'pe' ? [523.25, 783.99] : [659.25, 440.0];
    notes.forEach((freq, idx) => {
      const osc = atmWebAudioCtx.createOscillator();
      const gain = atmWebAudioCtx.createGain();
      osc.type = kind === 'exit' ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.09);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.09 + 0.16);
      osc.connect(gain);
      gain.connect(atmWebAudioCtx.destination);
      osc.start(now + idx * 0.09);
      osc.stop(now + idx * 0.09 + 0.17);
    });
  } catch (_) { /* ignore */ }
}
function focusAtmLegWeb(side) {
  const card = $(side === 'PE' ? 'atmPeCard' : 'atmCeCard') || $('atmTwinPanel');
  if (card) {
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    card.classList.remove('atm-alert-flash');
    void card.offsetWidth;
    card.classList.add('atm-alert-flash');
  }
}
function renderAtmAlertUiWeb() {
  const perm = atmPermWeb();
  const armed = atmAlertsWeb.enabled && perm === 'granted';
  const needsPerm = atmAlertsWeb.enabled && perm === 'default';
  for (const id of ['btnAtmAlerts', 'btnTwinAlerts']) {
    const btn = $(id);
    if (!btn) continue;
    btn.classList.toggle('armed', armed);
    btn.classList.toggle('needs-perm', needsPerm);
    if (id === 'btnAtmAlerts') {
      btn.textContent = !atmAlertsWeb.enabled
        ? '🔕 ATM Alerts: OFF'
        : perm === 'granted'
          ? '🔔 ATM Alerts: ON'
          : perm === 'default'
            ? '🔔 Allow ATM Alerts'
            : '🔔 ATM Alerts (In-App)';
    } else {
      btn.textContent = !atmAlertsWeb.enabled ? '🔕 Alerts OFF' : perm === 'granted' ? '🔔 Alerts ON' : '🔔 Allow Alerts';
    }
  }
  if ($('chkAtmAlertsOn')) $('chkAtmAlertsOn').checked = atmAlertsWeb.enabled;
  if ($('chkAtmAlertSound')) $('chkAtmAlertSound').checked = atmAlertsWeb.sound;
  if ($('selAtmAlertScope')) $('selAtmAlertScope').value = atmAlertsWeb.scope;
  const permEl = $('atmPermStatus');
  if (permEl) {
    permEl.textContent = perm === 'granted'
      ? 'OS Desktop Granted ✓'
      : perm === 'default'
        ? 'Needs Permission (Click Allow)'
        : perm === 'denied'
          ? 'Blocked in Browser Settings (In-App Active)'
          : 'Unsupported (In-App Active)';
    permEl.className = `mono ${perm === 'granted' ? 'bull' : perm === 'default' ? 'warn' : 'muted'}`;
  }
  if ($('btnGrantAtmPerm')) $('btnGrantAtmPerm').classList.toggle('hidden', perm !== 'default');
  const histEl = $('atmAlertHistory');
  if (histEl) {
    histEl.innerHTML = atmAlertsWeb.history.length
      ? atmAlertsWeb.history.map((h) => {
          const cls = h.kind === 'ce' ? 'bull' : h.kind === 'pe' ? 'bear' : 'warn';
          return `<div data-atm-hist-side="${h.side || 'CE'}" style="padding:6px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);cursor:pointer">
            <div style="display:flex;justify-content:space-between;gap:6px"><strong class="${cls}">${escWeb(h.title)}</strong><span class="muted">${escWeb(h.via)}</span></div>
            <div class="muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escWeb(h.body)}</div>
          </div>`;
        }).join('')
      : `<div class="muted" style="padding:8px;text-align:center">Waiting for next live ATM CE or ATM PE chart signal…</div>`;
  }
}
function pushAtmBannerWeb(item, via) {
  const stack = $('atmAlertStack');
  if (!stack) return;
  while (stack.children.length >= 3) stack.firstElementChild.remove();
  const perm = atmPermWeb();
  const card = document.createElement('div');
  card.className = `atm-alert-card ${item.kind || 'ce'}`;
  card.dataset.atmSide = item.side || 'CE';
  const cls = item.kind === 'ce' ? 'bull' : item.kind === 'pe' ? 'bear' : 'warn';
  card.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;font-size:12px">
      <strong class="${cls}">${escWeb(item.title)}</strong>
      <button type="button" data-dismiss-atm-card style="background:transparent;border:0;color:var(--fg-muted);cursor:pointer">✕</button>
    </div>
    <div class="muted" style="font-size:11px;margin-top:3px">${escWeb(item.body)}</div>
    <div class="muted" style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:5px;font-size:10px">
      <span>${via === 'OS Desktop' ? '✓ Sent to OS Desktop · Click to view ATM chart' : 'Click to focus ATM chart'}</span>
      ${perm === 'default' ? '<button type="button" data-grant-os-inline class="btn btn-primary btn-sm" style="padding:2px 6px;font-size:10px">Allow OS Popups</button>' : ''}
    </div>`;
  stack.appendChild(card);
  setTimeout(() => { if (card.parentElement) card.remove(); }, 6500);
}
function dispatchAtmAlertWeb(item, force = false) {
  if (!atmAlertsWeb.enabled && !force) return false;
  let via = 'In-App Banner';
  const perm = atmPermWeb();
  const icon = makeAtmIconWeb(item.kind);
  if (perm === 'granted') {
    try {
      const n = new window.Notification(item.title, {
        body: item.body,
        tag: item.tag || `nifty-atm-${Date.now()}`,
        icon,
        badge: icon,
        renotify: true,
        silent: false,
      });
      n.onclick = () => {
        try { window.focus(); } catch (_) {}
        focusAtmLegWeb(item.side || 'CE');
        try { n.close(); } catch (_) {}
      };
      via = 'OS Desktop';
    } catch (_) {
      try {
        if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
          navigator.serviceWorker.getRegistration().then((reg) => {
            if (reg && reg.showNotification) reg.showNotification(item.title, { body: item.body, tag: item.tag, icon });
          });
          via = 'OS Desktop';
        }
      } catch (__) { /* fallback */ }
    }
  }
  playAtmChimeWeb(item.kind);
  pushAtmBannerWeb(item, via);
  atmAlertsWeb.history.unshift({ ...item, via });
  if (atmAlertsWeb.history.length > 12) atmAlertsWeb.history.pop();
  renderAtmAlertUiWeb();
  return via === 'OS Desktop';
}
function checkWebAtmSignals(data) {
  if (!data || !data.evaluation || !data.live_moneyness) return;
  const ev = data.evaluation;
  const mb = data.live_moneyness;
  const ceAtm = mb.ce && mb.ce.atm, peAtm = mb.pe && mb.pe.atm;
  if (!ceAtm || !peAtm) return;
  const logs = data.signals_log || [];
  const s0 = logs[0] || null;
  const s0Key = s0 ? `${s0.date || data.stream_date || ''}|${s0.time}|${s0.signal}` : '';
  if (!atmAlertsWeb.ready) {
    atmAlertsWeb.lastLogSigKey = s0Key;
    if (s0) {
      atmAlertsWeb.activeSide = s0.signal.includes('BUY') ? 'CE' : s0.signal.includes('SELL') ? 'PE' : null;
    }
    atmAlertsWeb.ready = true;
    renderAtmAlertUiWeb();
    return;
  }
  const rememberKey = (k) => {
    if (atmAlertsWeb.sentKeys.has(k)) return false;
    atmAlertsWeb.sentKeys.add(k);
    if (atmAlertsWeb.sentKeys.size > 160) atmAlertsWeb.sentKeys.delete(atmAlertsWeb.sentKeys.values().next().value);
    return true;
  };
  if (s0 && s0Key !== atmAlertsWeb.lastLogSigKey) {
    atmAlertsWeb.lastLogSigKey = s0Key;
    const stampedSig = s0.signal || '';
    const barDate = s0.date || data.stream_date || '';
    const barTime = s0.time || '';
    const spotPx = Number(s0.spot || data.spot || 0);
    if (stampedSig === 'STRONG BUY' || stampedSig === 'BUY' || stampedSig === 'STRONG SELL' || stampedSig === 'SELL') {
      const isBull = stampedSig.includes('BUY');
      const isStrong = stampedSig.startsWith('STRONG');
      const entrySide = isBull ? 'CE' : 'PE';
      const oppSide = isBull ? 'PE' : 'CE';
      const entryLeg = isBull ? ceAtm : peAtm;
      const oppLeg = isBull ? peAtm : ceAtm;

      const fireOppExit = atmAlertsWeb.scope === 'pair_markers' || (atmAlertsWeb.scope === 'all' && atmAlertsWeb.activeSide === oppSide);
      if (fireOppExit && rememberKey(`EXIT|${oppSide}|${barDate}|${barTime}`)) {
        dispatchAtmAlertWeb({
          kind: 'exit',
          side: oppSide,
          tag: `nifty-atm-${oppSide.toLowerCase()}-${barDate}-${barTime}`,
          title: `🟠 EXIT · ATM ${oppLeg.strike} ${oppSide} @ ₹${Number(oppLeg.ltp).toFixed(1)}`,
          body: `Opposite ${isStrong ? 'STRONG BUY' : 'BUY'} ${entrySide} printed on ${barTime} IST | Exit / trail ATM ${oppLeg.strike} ${oppSide} · Spot ${fmt(spotPx, 1)}`,
        });
      }
      if (!(atmAlertsWeb.scope === 'strong' && !isStrong)) {
        const buyLbl = isStrong ? 'STRONG BUY' : 'BUY';
        if (rememberKey(`${buyLbl}|${entrySide}|${barDate}|${barTime}`)) {
          dispatchAtmAlertWeb({
            kind: entrySide.toLowerCase(),
            side: entrySide,
            tag: `nifty-atm-${entrySide.toLowerCase()}-${barDate}-${barTime}`,
            title: `${entrySide === 'CE' ? '🟢' : '🔴'} ${buyLbl} · ATM ${entryLeg.strike} ${entrySide} @ ₹${Number(entryLeg.ltp).toFixed(1)}`,
            body: `SL ₹${Number(entryLeg.sl).toFixed(1)} · T1 ₹${Number(entryLeg.t1).toFixed(1)} · T2 ₹${Number(entryLeg.t2).toFixed(1)} | Δ ${Number(entryLeg.delta).toFixed(2)} · IV ${Number(entryLeg.iv).toFixed(1)}% | Spot ${fmt(spotPx, 1)} · Score ${Number(ev.composite_score) >= 0 ? '+' : ''}${Number(ev.composite_score).toFixed(0)} · OC ${Math.round(Number(ev.oc_confidence || 0))}% (${barTime} IST)`,
          });
        }
      }
      atmAlertsWeb.activeSide = entrySide;
      return;
    }
  }
  const lastBar = (data.candles || [])[data.candles.length - 1];
  if (lastBar && atmAlertsWeb.activeSide && (atmAlertsWeb.scope === 'all' || atmAlertsWeb.scope === 'pair_markers')) {
    const actSide = atmAlertsWeb.activeSide;
    const ocR = Number(ev.oc_flow_recent || 0);
    const flowAgainst = Boolean(ev.oc_flow_reversal && ((actSide === 'CE' && ocR <= -0.40) || (actSide === 'PE' && ocR >= 0.40)));
    const cutoffExit = ev.session_regime === 'CLOSING_CUTOFF';
    if (flowAgainst || cutoffExit) {
      const actLeg = actSide === 'CE' ? ceAtm : peAtm;
      const barDate = lastBar.date || data.stream_date || '';
      const barTime = lastBar.timestamp || '';
      if (rememberKey(`FLOW_EXIT|${actSide}|${barDate}|${barTime}`)) {
        dispatchAtmAlertWeb({
          kind: 'exit',
          side: actSide,
          tag: `nifty-atm-${actSide.toLowerCase()}-exit-${barDate}-${barTime}`,
          title: `🟠 EXIT · ATM ${actLeg.strike} ${actSide} @ ₹${Number(actLeg.ltp).toFixed(1)} (${cutoffExit ? 'Closing cutoff' : '15m OI Reversal'})`,
          body: `${cutoffExit ? 'NSE closing cutoff after 15:05 IST — square off intraday ATM leg' : `15m Near-ATM OI flipped against ${actSide} (${(ocR * 100).toFixed(0)} idx)`} · Spot ${fmt(data.spot || lastBar.close, 1)} (${barTime} IST)`,
        });
      }
      atmAlertsWeb.activeSide = null;
    }
  }
}
async function requestAtmPermWeb(sendSample = false) {
  if (!('Notification' in window)) {
    showToast('Browser Notification API unavailable here — live in-app banner + audio alerts active.', 'warn');
    renderAtmAlertUiWeb();
    if (sendSample) sendTestAtmAlertWeb();
    return 'unsupported';
  }
  let perm = window.Notification.permission;
  if (perm === 'default') {
    try { perm = await window.Notification.requestPermission(); } catch (_) {}
  }
  renderAtmAlertUiWeb();
  if (perm === 'granted') {
    atmAlertsWeb.enabled = true;
    saveAtmAlertPrefsWeb();
    renderAtmAlertUiWeb();
    if (sendSample) sendTestAtmAlertWeb();
    else showToast('🔔 Desktop Notifications enabled for ATM CE & PE chart signals!', 'ok');
  } else if (perm === 'denied') {
    showToast('OS Notifications are blocked in site settings — using In-App + Audio alerts.', 'warn');
    if (sendSample) sendTestAtmAlertWeb();
  }
  return perm;
}
function sendTestAtmAlertWeb() {
  const data = ui.latestData || {};
  const lm = data.live_moneyness || {};
  const ev = data.evaluation || {};
  const ce = (lm.ce && lm.ce.atm) || { strike: 25900, ltp: 196.4, sl: 170.0, t1: 236.0, t2: 262.4, delta: 0.52, iv: 15.1 };
  const pe = (lm.pe && lm.pe.atm) || { strike: 25900, ltp: 181.2, sl: 156.5, t1: 218.2, t2: 242.9, delta: -0.48, iv: 15.8 };
  const preferPe = ev.signal === 'STRONG SELL' || ev.signal === 'SELL';
  const leg = preferPe ? pe : ce;
  const side = preferPe ? 'PE' : 'CE';
  const ts = ((data.candles || []).slice(-1)[0]?.timestamp) || 'LIVE';
  dispatchAtmAlertWeb({
    kind: side.toLowerCase(),
    side,
    tag: `nifty-atm-test-${Date.now()}`,
    title: `${side === 'CE' ? '🟢' : '🔴'} TEST · ATM ${leg.strike} ${side} @ ₹${Number(leg.ltp).toFixed(1)}`,
    body: `SL ₹${Number(leg.sl).toFixed(1)} · T1 ₹${Number(leg.t1).toFixed(1)} · T2 ₹${Number(leg.t2).toFixed(1)} | ATM CE ₹${Number(ce.ltp).toFixed(1)} · PE ₹${Number(pe.ltp).toFixed(1)} | Spot ${fmt(data.spot || 25920, 1)} (${ts} IST)`,
  }, true);
}

// =========================================================================
// PERSISTENT MULTI-DAY SIGNAL JOURNAL & DAILY STRATEGY COACH (WEB + SERVER)
// =========================================================================
const SIGNAL_JOURNAL_KEY_WEB = 'nifty_signal_journal_v1';
const SIGNAL_JOURNAL_CSV_COLS_WEB = [
  'id', 'date', 'time', 'feed', 'broker', 'timeframe_min', 'category', 'chart_signal', 'signal',
  'side', 'strike', 'contract', 'entry_ltp', 'sl', 't1', 't2', 'current_ltp', 'exit_ltp', 'exit_time',
  'status', 'outcome', 'mfe_ltp', 'mae_ltp', 'mfe_r', 'mae_r', 'r_multiple', 'pnl_1lot_rs',
  'spot', 'composite_score', 'tech_score', 'oi_score', 'vol_score', 'fund_score',
  'oc_confidence', 'oc_flow_15m', 'pcr_total', 'pcr_chg', 'india_vix', 'vrp_spread', 'adx', 'rsi',
  'market_regime', 'session_regime', 'itm_strike', 'itm_ltp', 'otm_strike', 'otm_ltp',
  'rec_strategy', 'top_bull_factors', 'top_bear_factors', 'tag', 'note',
];
const JOURNAL_TAGS_WEB = [
  '', 'A+ Setup', 'Clean OI Breakout', 'Short-Covering Squeeze',
  'Choppy IV Crush', 'OI Wall Headwind', 'Late Entry', 'Early Exit',
];
const signalJournalWeb = {
  records: [],
  byId: new Map(),
  filterDate: 'ALL',
  filterFeed: 'all',
  filterType: 'all',
  filterOutcome: 'all',
  pushedLocalOnce: false,
};

function loadJournalWeb() {
  try {
    const raw = JSON.parse(localStorage.getItem(SIGNAL_JOURNAL_KEY_WEB) || 'null');
    const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.signals) ? raw.signals : []);
    const valid = arr.filter(x => x && typeof x === 'object' && x.id && x.date && x.time);
    valid.sort((a, b) => `${b.date}|${b.time}`.localeCompare(`${a.date}|${a.time}`));
    signalJournalWeb.records = valid.slice(0, 1500);
    signalJournalWeb.byId = new Map(signalJournalWeb.records.map(r => [String(r.id), r]));
  } catch (_) {
    signalJournalWeb.records = [];
    signalJournalWeb.byId = new Map();
  }
}
loadJournalWeb();

function saveJournalWeb() {
  try {
    localStorage.setItem(SIGNAL_JOURNAL_KEY_WEB, JSON.stringify({
      version: '4.4',
      signals: signalJournalWeb.records.slice(0, 1500),
    }));
  } catch (_) { /* ignore */ }
}

function mergeJournalSignalsWeb(items) {
  if (!Array.isArray(items) || !items.length) return 0;
  let changed = 0;
  for (const it of items) {
    if (!it || typeof it !== 'object' || !it.id) continue;
    const id = String(it.id);
    const ex = signalJournalWeb.byId.get(id);
    if (ex) {
      const keepTag = ex.tag && !it.tag ? ex.tag : (it.tag || '');
      const keepNote = ex.note && !it.note ? ex.note : (it.note || '');
      const next = { ...it, tag: keepTag, note: keepNote };
      if (ex.status === 'CLOSED' && it.status === 'OPEN') {
        for (const k of ['status', 'outcome', 'current_ltp', 'exit_ltp', 'exit_time', 'mfe_ltp', 'mae_ltp', 'mfe_r', 'mae_r', 'r_multiple', 'pnl_1lot_rs', 'bars_tracked', 't1_hit', 'pre_t1_locked']) {
          if (k in ex) next[k] = ex[k];
        }
      }
      Object.assign(ex, next);
    } else {
      const copy = { ...it };
      signalJournalWeb.records.unshift(copy);
      signalJournalWeb.byId.set(id, copy);
    }
    changed++;
  }
  signalJournalWeb.records.sort((a, b) => `${b.date}|${b.time}`.localeCompare(`${a.date}|${a.time}`));
  if (signalJournalWeb.records.length > 1500) {
    signalJournalWeb.records = signalJournalWeb.records.slice(0, 1500);
    signalJournalWeb.byId = new Map(signalJournalWeb.records.map(r => [String(r.id), r]));
  }
  saveJournalWeb();
  return changed;
}

function syncWebSignalJournal(data) {
  const sj = data && data.signal_journal;
  if (sj && Array.isArray(sj.signals)) {
    mergeJournalSignalsWeb(sj.signals);
  }
  if (!signalJournalWeb.pushedLocalOnce && signalJournalWeb.records.length) {
    signalJournalWeb.pushedLocalOnce = true;
    const annotated = signalJournalWeb.records.filter(r => r.tag || r.note);
    if (annotated.length) {
      fetch('/api/signals', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'upsert', signals: annotated }),
      }).catch(() => {});
    }
  }
  renderJournalCountsWeb();
}

function getFilteredJournalWeb() {
  return signalJournalWeb.records.filter(r => {
    if (signalJournalWeb.filterDate && signalJournalWeb.filterDate !== 'ALL' && r.date !== signalJournalWeb.filterDate) return false;
    if (signalJournalWeb.filterFeed === 'live' && r.feed === 'SIM_SEED') return false;
    if (signalJournalWeb.filterFeed === 'broker' && r.feed !== 'LIVE_BROKER') return false;
    if (signalJournalWeb.filterType === 'entries' && r.category !== 'ENTRY') return false;
    if (signalJournalWeb.filterType === 'exits' && r.category !== 'EXIT') return false;
    if (signalJournalWeb.filterType === 'ce' && r.side !== 'CE') return false;
    if (signalJournalWeb.filterType === 'pe' && r.side !== 'PE') return false;
    if (signalJournalWeb.filterOutcome === 'wins' && !(r.category === 'ENTRY' && r.status === 'CLOSED' && Number(r.pnl_1lot_rs || 0) > 0)) return false;
    if (signalJournalWeb.filterOutcome === 'losses' && !(r.category === 'ENTRY' && r.status === 'CLOSED' && Number(r.pnl_1lot_rs || 0) <= 0)) return false;
    if (signalJournalWeb.filterOutcome === 'open' && r.status !== 'OPEN') return false;
    return true;
  });
}

function computeJournalAnalyticsWeb(records) {
  const entries = records.filter(r => r.category === 'ENTRY');
  const exits = records.filter(r => r.category === 'EXIT');
  const closed = entries.filter(r => r.status === 'CLOSED');
  const openRows = entries.filter(r => r.status === 'OPEN');
  const wins = closed.filter(r => Number(r.pnl_1lot_rs || 0) > 0);
  const losses = closed.filter(r => Number(r.pnl_1lot_rs || 0) <= 0);
  const grossWin = wins.reduce((a, r) => a + Number(r.pnl_1lot_rs || 0), 0);
  const grossLoss = Math.abs(losses.reduce((a, r) => a + Number(r.pnl_1lot_rs || 0), 0));
  const pf = grossLoss > 1 ? Number((grossWin / grossLoss).toFixed(2)) : (grossWin > 0 ? Number((grossWin / 100).toFixed(2)) : 0);
  const winRate = closed.length ? Number(((wins.length / closed.length) * 100).toFixed(1)) : 0;
  const avgR = closed.length ? Number((closed.reduce((a, r) => a + Number(r.r_multiple || 0), 0) / closed.length).toFixed(2)) : 0;
  const realPnl = Number(closed.reduce((a, r) => a + Number(r.pnl_1lot_rs || 0), 0).toFixed(1));
  const openMtm = Number(openRows.reduce((a, r) => a + Number(r.pnl_1lot_rs || 0), 0).toFixed(1));
  const avgMfe = entries.length ? Number((entries.reduce((a, r) => a + Number(r.mfe_r || 0), 0) / entries.length).toFixed(2)) : 0;
  const avgMae = entries.length ? Number((entries.reduce((a, r) => a + Number(r.mae_r || 0), 0) / entries.length).toFixed(2)) : 0;
  const dates = [...new Set(records.map(r => r.date).filter(Boolean))].sort().reverse();

  const bucket = (rows, fn) => {
    const m = {};
    for (const r of rows) (m[String(fn(r) || 'UNKNOWN')] ||= []).push(r);
    const out = {};
    for (const [k, grp] of Object.entries(m)) {
      const cG = grp.filter(x => x.status === 'CLOSED');
      const wG = cG.filter(x => Number(x.pnl_1lot_rs || 0) > 0);
      out[k] = {
        count: grp.length,
        closed: cG.length,
        win_rate: cG.length ? Number(((wG.length / cG.length) * 100).toFixed(1)) : 0,
        pnl_rs: Number(cG.reduce((a, x) => a + Number(x.pnl_1lot_rs || 0), 0).toFixed(1)),
        avg_r: cG.length ? Number((cG.reduce((a, x) => a + Number(x.r_multiple || 0), 0) / cG.length).toFixed(2)) : 0,
      };
    }
    return out;
  };
  const bySide = bucket(entries, r => r.side);
  const byStrength = bucket(entries, r => String(r.signal || '').startsWith('STRONG') ? 'STRONG' : 'MODERATE');
  const bySession = bucket(entries, r => r.session_regime);
  const byRegime = bucket(entries, r => r.market_regime);

  const recs = [];
  if (wins.length && losses.length) {
    const wOc = wins.reduce((a, x) => a + Number(x.oc_confidence || 0), 0) / wins.length;
    const lOc = losses.reduce((a, x) => a + Number(x.oc_confidence || 0), 0) / losses.length;
    const wSc = wins.reduce((a, x) => a + Math.abs(Number(x.composite_score || 0)), 0) / wins.length;
    const lSc = losses.reduce((a, x) => a + Math.abs(Number(x.composite_score || 0)), 0) / losses.length;
    if (wOc - lOc >= 6) {
      recs.push({ title: 'Option-Chain Confidence Filter', metric: `Win OC ${wOc.toFixed(0)}% vs Loss ${lOc.toFixed(0)}%`, detail: `Winners averaged ${wOc.toFixed(0)}% OC Confidence vs ${lOc.toFixed(0)}% on losers. Raising gate to >= ${Math.min(85, Math.round((wOc + lOc) / 2))}% filters weaker setups.`, tone: 'warn' });
    } else {
      recs.push({ title: 'Composite Score Edge', metric: `|Score| Win ${wSc.toFixed(0)} vs Loss ${lSc.toFixed(0)}`, detail: `Winners averaged |Composite| ${wSc.toFixed(1)} vs ${lSc.toFixed(1)} on losers. Favor |Score| >= ${Math.max(25, Math.round(wSc - 4))} for full size.`, tone: 'info' });
    }
  } else if (wins.length) {
    const wOc = wins.reduce((a, x) => a + Number(x.oc_confidence || 0), 0) / wins.length;
    const wOi = wins.reduce((a, x) => a + Math.abs(Number(x.oi_score || 0)), 0) / wins.length;
    recs.push({ title: 'Option-Chain Confluence Optimal', metric: `${winRate.toFixed(0)}% WR · Avg OC ${wOc.toFixed(0)}%`, detail: `Zero losing resolved signals in active sample (avg |OI Pillar| ${wOi.toFixed(0)}). Keep v4.4 OI-wall & 15m velocity thresholds active.`, tone: 'ok' });
  } else {
    recs.push({ title: 'Tracking Live Forward Excursion', metric: `${entries.length} Entries (${openRows.length} Open)`, detail: 'Signals are saved and tracking MFE/MAE live. Step +1 Bar or stream live ticks to unlock Win-vs-Loss threshold tuning.', tone: 'info' });
  }

  const givebacks = losses.filter(x => Number(x.mfe_r || 0) >= 0.55);
  if (givebacks.length) {
    recs.push({ title: 'Pre-T1 Profit Lock Tuning', metric: `${givebacks.length}/${losses.length} Losses >= +0.55R MFE`, detail: `${givebacks.length} losing signal(s) went +0.55R+ green before reversing. Consider tightening Pre-T1 BE lock from +0.85R to +0.65R.`, tone: 'warn' });
  } else {
    const t2Hits = wins.filter(x => x.outcome === 'T2_WIN').length;
    recs.push({ title: 'MFE vs MAE Stop Calibration', metric: `+${avgMfe.toFixed(2)}R MFE / -${avgMae.toFixed(2)}R MAE`, detail: `Favorable excursion leads adverse heat (${t2Hits} full T2 runner(s)). Current ATR-Delta SL & +0.85R BE lock are well-calibrated.`, tone: 'ok' });
  }

  const sessArr = Object.entries(bySession);
  if (sessArr.length) {
    sessArr.sort((a, b) => (b[1].pnl_rs - a[1].pnl_rs) || (b[1].win_rate - a[1].win_rate));
    const best = sessArr[0], worst = sessArr[sessArr.length - 1];
    recs.push({ title: 'Best vs Weakest Session Window', metric: `Best: ${best[0].replace(/_/g, ' ')}`, detail: `Top window: ${best[0]} (${best[1].pnl_rs >= 0 ? '+' : ''}₹${fmtInt(best[1].pnl_rs)}, ${best[1].win_rate}% WR). Weakest: ${worst[0]} (${worst[1].pnl_rs >= 0 ? '+' : ''}₹${fmtInt(worst[1].pnl_rs)}).`, tone: worst[1].pnl_rs >= 0 ? 'ok' : 'warn' });
  }

  const ceS = bySide.CE || { count: 0, win_rate: 0 };
  const peS = bySide.PE || { count: 0, win_rate: 0 };
  const stS = byStrength.STRONG || { count: 0, win_rate: 0, avg_r: 0 };
  const mdS = byStrength.MODERATE || { count: 0, win_rate: 0, avg_r: 0 };
  recs.push({ title: 'CE vs PE & Conviction Tier', metric: `CE ${ceS.win_rate}% (${ceS.count}) · PE ${peS.win_rate}% (${peS.count})`, detail: `STRONG tier: ${stS.win_rate}% WR (${stS.avg_r >= 0 ? '+' : ''}${stS.avg_r}R, n=${stS.count}) vs Moderate: ${mdS.win_rate}% WR (${mdS.avg_r >= 0 ? '+' : ''}${mdS.avg_r}R, n=${mdS.count}).`, tone: 'info' });

  return {
    total_signals: records.length,
    entry_count: entries.length,
    exit_count: exits.length,
    open_count: openRows.length,
    resolved_count: closed.length,
    wins: wins.length,
    losses: losses.length,
    win_rate: winRate,
    profit_factor: pf,
    avg_r: avgR,
    realized_pnl_1lot_rs: realPnl,
    open_mtm_1lot_rs: openMtm,
    net_pnl_1lot_rs: Number((realPnl + openMtm).toFixed(1)),
    avg_mfe_r: avgMfe,
    avg_mae_r: avgMae,
    distinct_days: dates.length,
    by_regime: byRegime,
    recommendations: recs,
  };
}

function renderJournalCountsWeb() {
  const cnt = String(signalJournalWeb.records.length);
  if ($('hdrJournalCount')) $('hdrJournalCount').textContent = cnt;
  if ($('journalCountTab')) $('journalCountTab').textContent = cnt;
}

function renderJournalPaneWeb(forceTable = false) {
  const allDates = [...new Set(signalJournalWeb.records.map(r => r.date).filter(Boolean))].sort().reverse();
  const dateSel = $('selJournalDate');
  if (dateSel) {
    const prevVal = signalJournalWeb.filterDate || 'ALL';
    const counts = {};
    for (const r of signalJournalWeb.records) if (r.date) counts[r.date] = (counts[r.date] || 0) + 1;
    const hash = `${signalJournalWeb.records.length}|${allDates.join(',')}`;
    if (dateSel.dataset.sigHash !== hash) {
      dateSel.innerHTML = [`<option value="ALL">All Saved Dates (${signalJournalWeb.records.length})</option>`]
        .concat(allDates.map(d => `<option value="${d}">${fmtDateShort(d)} · ${d} (${counts[d] || 0})</option>`))
        .join('');
      dateSel.dataset.sigHash = hash;
    }
    dateSel.value = allDates.includes(prevVal) ? prevVal : 'ALL';
    signalJournalWeb.filterDate = dateSel.value;
  }
  if ($('journalStorageBadge')) {
    $('journalStorageBadge').textContent = `● Auto-Saved (Server Disk + Browser · ${signalJournalWeb.records.length})`;
  }

  const filtered = getFilteredJournalWeb();
  const an = computeJournalAnalyticsWeb(filtered);
  if ($('journalKpiStrip')) {
    const netCls = an.net_pnl_1lot_rs > 0 ? 'bull' : an.net_pnl_1lot_rs < 0 ? 'bear' : '';
    $('journalKpiStrip').innerHTML = `
      <div class="kpi-card"><div class="k">Saved Signals</div><div class="v">${an.total_signals}</div><div class="muted" style="font-size:10px">${an.entry_count} Entry · ${an.exit_count} Exit · ${Math.max(1, an.distinct_days)}d</div></div>
      <div class="kpi-card"><div class="k">Auto-Graded Win Rate</div><div class="v ${an.win_rate >= 60 ? 'bull' : ''}">${an.win_rate.toFixed(1)}%</div><div class="muted" style="font-size:10px">${an.wins}W / ${an.losses}L · ${an.open_count} Open</div></div>
      <div class="kpi-card"><div class="k">Profit Factor &amp; Avg R</div><div class="v">PF ${an.profit_factor.toFixed(2)} · ${an.avg_r >= 0 ? '+' : ''}${an.avg_r.toFixed(2)}R</div><div class="muted" style="font-size:10px">Post ₹95/lot friction</div></div>
      <div class="kpi-card"><div class="k">1-Lot Net P&amp;L (65 Qty)</div><div class="v ${netCls}">${an.net_pnl_1lot_rs >= 0 ? '+' : ''}₹${fmtInt(an.net_pnl_1lot_rs)}</div><div class="muted" style="font-size:10px">Real ₹${fmtInt(an.realized_pnl_1lot_rs)} · Open ₹${fmtInt(an.open_mtm_1lot_rs)}</div></div>
      <div class="kpi-card"><div class="k">Avg MFE vs MAE</div><div class="v"><span class="bull">+${an.avg_mfe_r.toFixed(2)}R</span> / <span class="bear">-${an.avg_mae_r.toFixed(2)}R</span></div><div class="muted" style="font-size:10px">Peak Excursion vs Heat</div></div>`;
  }
  if ($('journalAttributionSummary')) {
    $('journalAttributionSummary').textContent = `Evaluated on ${an.entry_count} saved entry signals (${an.resolved_count} closed, ${an.open_count} live tracking)`;
  }
  if ($('journalCoachGrid')) {
    $('journalCoachGrid').innerHTML = an.recommendations.map(rc => `
      <div class="journal-coach-card ${rc.tone || 'info'}">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <strong>${escWeb(rc.title)}</strong>
          <span class="mono" style="font-size:11px;font-weight:700">${escWeb(rc.metric)}</span>
        </div>
        <div class="muted" style="font-size:11px;line-height:1.35">${escWeb(rc.detail)}</div>
      </div>`).join('');
  }
  if ($('journalRegimeStrip')) {
    const pills = Object.entries(an.by_regime).map(([k, v]) => `<span class="journal-regime-pill">${escWeb(k)}: <b>${v.win_rate}%</b> (${v.count}) <b class="${v.pnl_rs >= 0 ? 'bull' : 'bear'}">${v.pnl_rs >= 0 ? '+' : ''}₹${fmtInt(v.pnl_rs)}</b></span>`).join('');
    $('journalRegimeStrip').innerHTML = pills ? `<span class="muted">Regime Attribution:</span> ${pills}` : '';
  }

  const tbody = $('journalTableBody');
  if (!tbody) return;
  const activeEl = document.activeElement;
  if (!forceTable && activeEl && activeEl.closest && activeEl.closest('#journalTableBody')) return;

  tbody.innerHTML = filtered.length ? filtered.slice(0, 250).map(r => {
    const isExit = r.category === 'EXIT';
    const cls = isExit ? '' : (r.side === 'CE' ? 'bull' : 'bear');
    const icon = isExit ? '🟠' : (r.side === 'CE' ? '🟢' : '🔴');
    const pnl = Number(r.pnl_1lot_rs || 0);
    const outCls = isExit ? '' : (r.status === 'OPEN' ? '' : (pnl > 0 ? 'bull' : 'bear'));
    const tagOpts = JOURNAL_TAGS_WEB.map(t => `<option value="${escWeb(t)}" ${r.tag === t ? 'selected' : ''}>${t || 'Tag setup…'}</option>`).join('');
    return `<tr data-jrow-id="${escWeb(r.id)}">
      <td style="white-space:nowrap"><div><strong>${fmtDateShort(r.date)}</strong> · ${escWeb(r.time)}</div><div class="muted" style="font-size:10px">${r.timeframe_min || 5}m · ${escWeb(r.feed === 'LIVE_BROKER' ? String(r.broker || 'LIVE').toUpperCase() : (r.feed === 'SIM_SEED' ? 'SEED' : 'SIM'))}</div></td>
      <td style="white-space:nowrap"><strong class="${cls}">${icon} ${escWeb(r.chart_signal || r.signal)}</strong><div class="muted" style="font-size:10px">Spot ${fmt(r.spot, 1)} · ${escWeb((r.market_regime || '').replace(/_/g, ' '))}</div></td>
      <td style="white-space:nowrap"><div><strong>ATM ${r.strike} ${escWeb(r.side)}</strong> <span class="muted">(Δ${Number(r.delta || 0).toFixed(2)} · IV ${Number(r.iv || 0).toFixed(1)}%)</span></div><div class="muted" style="font-size:10px">ITM ${r.itm_strike} ₹${Math.round(r.itm_ltp || 0)} · OTM ${r.otm_strike} ₹${Math.round(r.otm_ltp || 0)} · ${escWeb(r.rec_strategy || '')}</div></td>
      <td style="white-space:nowrap"><div><strong>₹${Number(r.entry_ltp || 0).toFixed(1)}</strong></div><div class="muted" style="font-size:10px">${isExit ? escWeb(r.signal) : `SL ₹${Number(r.sl || 0).toFixed(0)} · T1 ₹${Number(r.t1 || 0).toFixed(0)} · T2 ₹${Number(r.t2 || 0).toFixed(0)}`}</div></td>
      <td style="white-space:nowrap">${isExit ? `₹${Number(r.entry_ltp || 0).toFixed(1)}` : (r.exit_ltp != null ? `₹${Number(r.exit_ltp).toFixed(1)} (${escWeb(r.exit_time || '')})` : `₹${Number(r.current_ltp || r.entry_ltp || 0).toFixed(1)} (Live)`)}</td>
      <td style="white-space:nowrap">${isExit ? '—' : `<span class="bull">+${Number(r.mfe_r || 0).toFixed(2)}R</span> / <span class="bear">-${Number(r.mae_r || 0).toFixed(2)}R</span>`}</td>
      <td style="white-space:nowrap">${isExit ? '<strong>EXIT LOGGED</strong>' : `<strong class="${outCls}">${escWeb(r.outcome)} · ${Number(r.r_multiple || 0) >= 0 ? '+' : ''}${Number(r.r_multiple || 0).toFixed(2)}R (${pnl >= 0 ? '+' : ''}₹${fmtInt(pnl)})</strong>`}<div class="muted" style="font-size:10px">${isExit ? escWeb(r.session_regime || '') : `${r.bars_tracked || 0}b tracked${r.t1_hit ? ' · T1✓' : r.pre_t1_locked ? ' · BE✓' : ''}`}</div></td>
      <td style="max-width:270px"><div><strong>Sc ${Number(r.composite_score || 0) >= 0 ? '+' : ''}${Number(r.composite_score || 0).toFixed(0)}</strong> · OC ${Math.round(r.oc_confidence || 0)}% · 15m ${Math.round((r.oc_flow_15m || 0) * 100)} | T${Math.round(r.tech_score || 0)} OI${Math.round(r.oi_score || 0)} V${Math.round(r.vol_score || 0)}</div><div class="muted" style="font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--font-sans)" title="${escWeb(r.top_bull_factors || '')}">${escWeb(r.top_bull_factors || '')}</div></td>
      <td><div class="journal-note-stack"><select data-jtag-id="${escWeb(r.id)}">${tagOpts}</select><input data-jnote-id="${escWeb(r.id)}" type="text" value="${escWeb(r.note || '')}" placeholder="Note to improve tomorrow…" /></div></td>
    </tr>`;
  }).join('') : `<tr><td colspan="9" class="muted" style="padding:18px;text-align:center">No signals match the active filters.</td></tr>`;
}

function renderAll(data) {
  reconcileBufferShift(data);
  ui.latestData = data;
  syncWebSignalJournal(data);
  syncControlSelects(data);
  renderMoneynessStrip(data);
  renderAtmTwinHeaders(data);
  if (!ui.isDragging && !ui.isDraggingY && !ui.isShiftMeasure && !ui.dragObjState) {
    drawMainChart($('mainChart'), data, ui);
    drawSubChart($('subChart'), data, ui);
    updateToolUi();
  }
  if (!ui.twinDrag) drawAtmTwins();
  renderHeader(data);
  renderRightRail(data);
  renderActiveTab(data);
  checkWebAtmSignals(data);
}

// --- Broker Modal Helper ---
const OAUTH_FIELDS_SPEC = {
  fyers: [
    { key: 'FYERS_SECRET_ID', label: 'Fyers Secret ID (from myapi.fyers.in)', secret: true },
    { key: 'FYERS_REDIRECT_URI', label: 'Fyers Redirect URI', secret: false, isRedirect: true },
  ],
  upstox: [
    { key: 'UPSTOX_API_KEY', label: 'Upstox API Key (client_id)', secret: false },
    { key: 'UPSTOX_API_SECRET', label: 'Upstox API Secret (client_secret)', secret: true },
    { key: 'UPSTOX_REDIRECT_URI', label: 'Upstox Redirect URI', secret: false, isRedirect: true },
  ],
};

function defaultRedirectUrl() {
  return `${window.location.origin}${window.location.pathname}`;
}

function buildOauthLoginUrl(bk) {
  const rd = ($(bk === 'fyers' ? 'oauth_FYERS_REDIRECT_URI' : 'oauth_UPSTOX_REDIRECT_URI')?.value || defaultRedirectUrl()).trim();
  if (bk === 'fyers') {
    const appId = ($('cred_FYERS_APP_ID')?.value || '').trim();
    if (!appId) throw new Error('Enter your Fyers App ID (e.g. XXXXX-100) above first.');
    const qs = new URLSearchParams({ client_id: appId, redirect_uri: rd, response_type: 'code', state: 'nifty50_fyers' }).toString();
    return `https://api-t1.fyers.in/api/v3/generate-authcode?${qs}`;
  }
  const apiKey = ($('oauth_UPSTOX_API_KEY')?.value || '').trim();
  if (!apiKey) throw new Error('Enter your Upstox API Key (client_id) first.');
  const qs = new URLSearchParams({ response_type: 'code', client_id: apiKey, redirect_uri: rd, state: 'nifty50_upstox' }).toString();
  return `https://api.upstox.com/v2/login/authorization/dialog?${qs}`;
}

function renderBrokerCredInputs() {
  const bk = $('selBrokerModal').value;
  const fields = BROKER_CRED_SPEC[bk] || [];
  $('brokerCredFields').innerHTML = fields.length
    ? fields.map(f => `
      <div class="field-stack">
        <label for="cred_${f.key}">${f.label} (<code>${f.key}</code>)</label>
        <input id="cred_${f.key}" data-cred="${f.key}" type="${f.secret ? 'password' : 'text'}" class="input mono" placeholder="Enter ${f.key} (stored in server RAM only)" />
      </div>`).join('')
    : `<div class="muted">No API credentials required for <strong>${bk.toUpperCase()}</strong> mode.</div>`;

  const oauthBox = $('brokerOauthBox');
  const oauthSpec = OAUTH_FIELDS_SPEC[bk];
  if (oauthBox) {
    if (oauthSpec) {
      oauthBox.classList.remove('hidden');
      $('oauthTitle').textContent = bk === 'fyers'
        ? 'Generate Daily Fyers v3 Access Token (OAuth Login)'
        : 'Generate Daily Upstox v2 Access Token (OAuth Login)';
      $('oauthSubtitle').textContent = bk === 'fyers'
        ? 'Fyers dashboard only shows App ID & Secret ID — open login to get auth_code and exchange for today\'s Access Token.'
        : 'Open Upstox login with your API Key & Secret to generate today\'s Access Token.';
      $('btnOauthOpenLogin').textContent = bk === 'fyers' ? '1. Open Fyers Login' : '1. Open Upstox Login';
      $('oauthCredInputs').innerHTML = oauthSpec.map(f => `
        <div class="field-stack">
          <label for="oauth_${f.key}">${f.label} (<code>${f.key}</code>)</label>
          <input id="oauth_${f.key}" type="${f.secret ? 'password' : 'text'}" class="input mono" value="${f.isRedirect ? defaultRedirectUrl() : ''}" placeholder="Enter ${f.key}" />
        </div>`).join('');
    } else {
      oauthBox.classList.add('hidden');
    }
  }

  const statusMap = (ui.latestData && ui.latestData.brokers) || {};
  $('brokerStatusTable').innerHTML = Object.entries(statusMap)
    .map(([k, v]) => `${k.toUpperCase()}: ${v.configured ? 'Configured' : 'Needs Keys'}`)
    .join(' · ');
}

// --- Chart Mode & Moneyness Click Wiring ---
$('btnChartSpot').addEventListener('click', () => {
  ui.chartInstrument = 'spot';
  ui.yScaleMult = 1.0;
  ui.yPanPrice = 0;
  ui.draftDrawing = null;
  ui.measureBox = null;
  if (ui.latestData) renderAll(ui.latestData);
});

$('moneynessStrip').addEventListener('click', (e) => {
  const card = e.target.closest('[data-chart-key]');
  if (!card) return;
  ui.chartInstrument = card.dataset.chartKey;
  if (card.dataset.mon) ui.ticketMoneyness = card.dataset.mon;
  ui.yScaleMult = 1.0;
  ui.yPanPrice = 0;
  ui.draftDrawing = null;
  ui.measureBox = null;
  if (ui.latestData) renderAll(ui.latestData);
});

document.querySelectorAll('.mon-pick-btn').forEach((b) => {
  b.addEventListener('click', () => {
    ui.ticketMoneyness = b.dataset.mon;
    if (ui.chartInstrument !== 'spot') {
      const side = ui.chartInstrument.split('_')[0];
      ui.chartInstrument = `${side}_${ui.ticketMoneyness}`;
      ui.yScaleMult = 1.0;
      ui.yPanPrice = 0;
      ui.draftDrawing = null;
    }
    if (ui.latestData) renderAll(ui.latestData);
  });
});

// --- TradingView Chart Style, Auto Y, Jump Live, Fullscreen & Drawing Toolbar ---
$('selChartStyle').addEventListener('change', (e) => {
  ui.chartStyle = e.target.value;
  if ($('csChartStyleMirror')) $('csChartStyleMirror').value = ui.chartStyle;
  if (ui.latestData) {
    redrawCharts();
    renderHeader(ui.latestData);
  }
});

$('btnAutoScale').addEventListener('click', () => {
  ui.yScaleMult = 1.0;
  ui.yPanPrice = 0;
  redrawCharts();
});

$('btnJumpLive').addEventListener('click', () => {
  ui.panOffset = 0;
  redrawCharts();
});

function toggleFullscreen(forceState) {
  ui.isFullscreen = typeof forceState === 'boolean' ? forceState : !ui.isFullscreen;
  $('chartPanel').classList.toggle('tv-fullscreen', ui.isFullscreen);
  $('btnFullscreen').textContent = ui.isFullscreen ? '✕ Exit' : '⛶ Expand';
  $('btnFullscreen').classList.toggle('btn-primary', ui.isFullscreen);
  requestAnimationFrame(() => redrawCharts());
}

$('btnFullscreen').addEventListener('click', () => toggleFullscreen());

document.querySelectorAll('.tv-tool-btn[data-tool]').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTool(btn.dataset.tool));
});

$('btnMagnet').addEventListener('click', () => {
  ui.magnet = !ui.magnet;
  updateToolUi();
  redrawCharts();
});

$('btnDrawUndo').addEventListener('click', () => {
  if (ui.draftDrawing) {
    ui.draftDrawing = null;
  } else if (ui.measureBox) {
    ui.measureBox = null;
  } else {
    const arr = getInstDrawings();
    if (arr.length) arr.pop();
  }
  redrawCharts();
});

$('btnDrawClear').addEventListener('click', () => {
  ui.drawings[ui.chartInstrument || 'spot'] = [];
  ui.draftDrawing = null;
  ui.measureBox = null;
  redrawCharts();
});

// --- Engine Controls ---
$('btnPlayPause').addEventListener('click', () => {
  if (!ui.latestData) return;
  postControl({ playing: !ui.latestData.playing }).then(renderAll).catch(() => {});
});
$('btnStepBar').addEventListener('click', () => postControl({ step_bar: true }).then(renderAll).catch(() => {}));
$('selSpeed').addEventListener('change', (e) => postControl({ speed_ms: Number(e.target.value) }).then(renderAll).catch(() => {}));
$('selRegime').addEventListener('change', (e) => postControl({ regime: e.target.value, step_bar: true }).then(renderAll).catch(() => {}));
function setWebChartTimeframe(target, tfVal) {
  const tf = TF_OPTIONS.includes(Number(tfVal)) ? Number(tfVal) : 5;
  if (ui.syncTf || target === 'global') {
    ui.chartTfs = { main: tf, sub: tf, ce_atm: tf, pe_atm: tf };
    ui.panOffset = 0;
    saveTfPrefsWeb(tf);
    postControl({ timeframe_min: tf }).then(renderAll).catch(() => {});
    return;
  }
  if (target === 'main') {
    ui.chartTfs.main = tf;
    ui.panOffset = 0;
    saveTfPrefsWeb(tf);
    postControl({ timeframe_min: tf }).then(renderAll).catch(() => {});
    return;
  }
  if (target === 'sub') ui.chartTfs.sub = tf;
  else if (target === 'twins') { ui.chartTfs.ce_atm = tf; ui.chartTfs.pe_atm = tf; }
  else if (target === 'ce_atm' || target === 'pe_atm') ui.chartTfs[target] = tf;
  saveTfPrefsWeb(ui.latestData ? ui.latestData.timeframe_min : 5);
  if (ui.latestData) renderAll(ui.latestData);
}

function toggleWebTfSync(anchor = 'main') {
  ui.syncTf = !ui.syncTf;
  if (ui.syncTf) {
    const refTf = anchor === 'sub' ? ui.chartTfs.sub : anchor === 'ce_atm' ? ui.chartTfs.ce_atm : anchor === 'pe_atm' ? ui.chartTfs.pe_atm : (ui.chartTfs.main || (ui.latestData && ui.latestData.timeframe_min) || 5);
    ui.chartTfs = { main: refTf, sub: refTf, ce_atm: refTf, pe_atm: refTf };
    ui.panOffset = 0;
    saveTfPrefsWeb(refTf);
    showToast(`🔗 All charts synced to ${fmtTf(refTf)}`, 'ok');
    postControl({ timeframe_min: refTf }).then(renderAll).catch(() => {});
  } else {
    saveTfPrefsWeb(ui.latestData ? ui.latestData.timeframe_min : 5);
    if (ui.latestData) renderAll(ui.latestData);
    showToast('⛓ Independent chart timeframes enabled — pick any TF per chart', 'ok');
  }
}

document.addEventListener('click', (e) => {
  const tfBtn = e.target.closest('[data-tf-target]');
  if (tfBtn) { e.stopPropagation(); setWebChartTimeframe(tfBtn.dataset.tfTarget, Number(tfBtn.dataset.tfVal)); return; }
  const syncBtn = e.target.closest('[data-sync-tf-toggle]');
  if (syncBtn) { e.stopPropagation(); toggleWebTfSync(syncBtn.dataset.syncTfToggle || 'main'); }
});

$('selTimeframe').addEventListener('change', (e) => setWebChartTimeframe('global', Number(e.target.value)));
$('selExpiry').addEventListener('change', (e) => {
  const [iso, dte] = e.target.value.split('|');
  if (ui.chartInstrument !== 'spot') {
    ui.yScaleMult = 1;
    ui.yPanPrice = 0;
  }
  postControl({ expiry_iso: iso, dte_days: Number(dte) }).then(renderAll).catch(() => {});
});
$('btnExportCsv').addEventListener('click', () => { window.location.href = '/api/export/csv'; });

$('btnTheme').addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  $('btnTheme').textContent = next === 'dark' ? 'Light' : 'Dark';
  if (ui.latestData) renderAll(ui.latestData);
});

// Overlays
[
  ['chkVwap', 'showVwap'], ['chkEma', 'showEma'], ['chkSt', 'showSt'],
  ['chkOiWalls', 'showOiWalls'], ['chkCpr', 'showCpr'], ['chkVol', 'showVolume'],
  ['chkSignals', 'showSignals'], ['chkSmartMoney', 'showSmartMoney'], ['chkIvOverlay', 'showIv'],
].forEach(([id, key]) => {
  const el = $(id);
  if (!el) return;
  el.addEventListener('change', (e) => {
    ui[key] = e.target.checked;
    if (key === 'showIv' && $('chkTwinIv')) {
      ui.twinShowIv = e.target.checked;
      $('chkTwinIv').checked = e.target.checked;
    }
    if (ui.latestData) redrawCharts();
  });
});
[
  ['chkBb', 'showBb', 'csShowBb'],
  ['chkVpvr', 'showVpvr', 'csShowVpvr'],
  ['chkOrb', 'showOrb', 'csShowOrb'],
].forEach(([id, cfgKey, modalId]) => {
  const el = $(id);
  if (!el) return;
  el.checked = Boolean(ensureChartCfg(ui)[cfgKey]);
  el.addEventListener('change', (e) => {
    ensureChartCfg(ui)[cfgKey] = e.target.checked;
    if ($(modalId)) $(modalId).checked = e.target.checked;
    saveChartCfgWeb();
    if (ui.latestData) redrawCharts();
  });
});
if ($('smFilterGroup')) {
  $('smFilterGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sm-filter]');
    if (!btn) return;
    ui.smartFilter = btn.dataset.smFilter || 'all';
    if (ui.latestData) redrawCharts();
  });
}

// Zoom & Pan buttons
$('btnZoomIn').addEventListener('click', () => {
  ui.visibleBars = Math.max(16, Math.round(ui.visibleBars * 0.8));
  redrawCharts();
});
$('btnZoomOut').addEventListener('click', () => {
  ui.visibleBars = Math.min(180, Math.round(ui.visibleBars * 1.25));
  redrawCharts();
});
$('btnResetView').addEventListener('click', () => {
  ui.panOffset = 0;
  ui.visibleBars = 68;
  ui.yScaleMult = 1.0;
  ui.yPanPrice = 0;
  redrawCharts();
});

// Sub-chart tabs
document.querySelectorAll('.sub-btn').forEach((b) => {
  b.addEventListener('click', () => {
    ui.activeSub = b.dataset.sub;
    document.querySelectorAll('.sub-btn').forEach(x => x.classList.toggle('btn-primary', x.dataset.sub === ui.activeSub));
    $('subLegend').textContent = ui.activeSub === 'score'
      ? 'Thresholds: ±45 Strong · ±21 Moderate (Regime & Session Adaptive)'
      : ui.activeSub === 'rsiadx'
        ? 'Blue: RSI (14) · Amber: ADX (14) — Trend Filter > 18'
        : ui.activeSub === 'iv'
          ? '▲ Magenta/Amber = IV Increase · ▼ Cyan = IV Crush · Dashed = CE/PE Skew'
          : 'Green: Put Writing · Red: Call Writing (ATM ±3 Strikes)';
    if (ui.latestData) drawSubChart($('subChart'), ui.latestData, ui);
  });
});

// Bottom tabs & pillar filters
function activateWebTab(tabName, scrollToPanel = false) {
  ui.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach(x => x.classList.toggle('active', x.dataset.tab === ui.activeTab));
  ['factors', 'journal', 'chain', 'macro', 'paper', 'risk', 'backtest'].forEach(p => {
    const el = $(`pane-${p}`);
    if (el) el.classList.toggle('hidden', p !== ui.activeTab);
  });
  if (ui.latestData) renderActiveTab(ui.latestData);
  if (tabName === 'journal') renderJournalPaneWeb(true);
  if (scrollToPanel) {
    const sec = document.querySelector('section[data-panel="tabs"]');
    if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}
document.querySelectorAll('.tab-btn').forEach((b) => {
  b.addEventListener('click', () => activateWebTab(b.dataset.tab, false));
});
if ($('btnOpenJournal')) $('btnOpenJournal').addEventListener('click', () => activateWebTab('journal', true));
if ($('btnTapeOpenJournal')) $('btnTapeOpenJournal').addEventListener('click', () => activateWebTab('journal', true));

if ($('selJournalDate')) $('selJournalDate').addEventListener('change', (e) => { signalJournalWeb.filterDate = e.target.value; renderJournalPaneWeb(true); });
if ($('selJournalFeed')) $('selJournalFeed').addEventListener('change', (e) => { signalJournalWeb.filterFeed = e.target.value; renderJournalPaneWeb(true); });
if ($('selJournalType')) $('selJournalType').addEventListener('change', (e) => { signalJournalWeb.filterType = e.target.value; renderJournalPaneWeb(true); });
if ($('selJournalOutcome')) $('selJournalOutcome').addEventListener('change', (e) => { signalJournalWeb.filterOutcome = e.target.value; renderJournalPaneWeb(true); });

function downloadBlobWeb(content, mime, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = filename;
  a.click();
}
if ($('btnJournalCsv')) {
  $('btnJournalCsv').addEventListener('click', () => {
    const rows = getFilteredJournalWeb();
    const header = SIGNAL_JOURNAL_CSV_COLS_WEB.map(c => c.toUpperCase());
    const csvRows = [header].concat(rows.map(r => SIGNAL_JOURNAL_CSV_COLS_WEB.map(c => r[c] ?? '')));
    const csv = csvRows.map(r => r.map(x => `"${String(x).replace(/"/g, '""')}"`).join(',')).join('\n');
    const dTag = signalJournalWeb.filterDate && signalJournalWeb.filterDate !== 'ALL' ? signalJournalWeb.filterDate : 'all';
    downloadBlobWeb(csv, 'text/csv;charset=utf-8', `nifty50_signal_journal_${dTag}.csv`);
    showToast(`Exported ${rows.length} saved signals to CSV`, 'ok');
  });
}
if ($('btnJournalJson')) {
  $('btnJournalJson').addEventListener('click', () => {
    const json = JSON.stringify({
      version: '4.4',
      count: signalJournalWeb.records.length,
      analytics: computeJournalAnalyticsWeb(signalJournalWeb.records),
      signals: signalJournalWeb.records,
    }, null, 2);
    downloadBlobWeb(json, 'application/json', `nifty50_signal_journal_backup.json`);
    showToast(`Backed up ${signalJournalWeb.records.length} signals to JSON`, 'ok');
  });
}
if ($('btnJournalImport') && $('inJournalFile')) {
  $('btnJournalImport').addEventListener('click', () => $('inJournalFile').click());
  $('inJournalFile').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        const arr = Array.isArray(parsed) ? parsed : (parsed.signals || []);
        const merged = mergeJournalSignalsWeb(arr);
        try {
          await fetch('/api/signals', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'upsert', signals: arr }),
          });
        } catch (_) {}
        renderJournalCountsWeb();
        renderJournalPaneWeb(true);
        showToast(`Imported / merged ${merged} signals into Signal Journal`, 'ok');
      } catch (err) {
        showToast(`Invalid Signal Journal JSON: ${err.message || err}`, 'err');
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  });
}
if ($('btnJournalClearSim')) {
  $('btnJournalClearSim').addEventListener('click', async (e) => {
    const clearAll = Boolean(e.shiftKey);
    signalJournalWeb.records = clearAll ? [] : signalJournalWeb.records.filter(r => r.feed === 'LIVE_BROKER');
    signalJournalWeb.byId = new Map(signalJournalWeb.records.map(r => [String(r.id), r]));
    saveJournalWeb();
    try {
      await fetch('/api/signals', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clear', scope: clearAll ? 'all' : 'sim' }),
      });
    } catch (_) {}
    renderJournalCountsWeb();
    renderJournalPaneWeb(true);
    showToast(clearAll ? 'Cleared all saved journal signals.' : 'Cleared simulated signals (Real Broker signals preserved).', 'ok');
  });
}
if ($('journalTableBody')) {
  const pushNoteServer = (rec) => {
    fetch('/api/signals', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'note', id: rec.id, tag: rec.tag || '', note: rec.note || '' }),
    }).catch(() => {});
  };
  $('journalTableBody').addEventListener('change', (e) => {
    const tagSel = e.target.closest('[data-jtag-id]');
    if (tagSel) {
      const rec = signalJournalWeb.byId.get(tagSel.dataset.jtagId);
      if (rec) { rec.tag = tagSel.value; saveJournalWeb(); pushNoteServer(rec); showToast('Saved setup review tag', 'ok'); }
      return;
    }
    const noteIn = e.target.closest('[data-jnote-id]');
    if (noteIn) {
      const rec = signalJournalWeb.byId.get(noteIn.dataset.jnoteId);
      if (rec) { rec.note = noteIn.value.slice(0, 300); saveJournalWeb(); pushNoteServer(rec); showToast('Saved daily review note', 'ok'); }
    }
  });
  $('journalTableBody').addEventListener('input', (e) => {
    const noteIn = e.target.closest('[data-jnote-id]');
    if (noteIn) {
      const rec = signalJournalWeb.byId.get(noteIn.dataset.jnoteId);
      if (rec) { rec.note = noteIn.value.slice(0, 300); saveJournalWeb(); }
    }
  });
}

$('btnRunBacktest').addEventListener('click', () => {
  ui.btSeed += 17;
  loadAndRenderBacktest(ui.btSeed);
});

document.querySelectorAll('.filter-btn').forEach((b) => {
  b.addEventListener('click', () => {
    ui.activePillar = b.dataset.pillar;
    document.querySelectorAll('.filter-btn').forEach(x => x.classList.toggle('active', x.dataset.pillar === ui.activePillar));
    if (ui.latestData) renderActiveTab(ui.latestData);
  });
});

// Paper trade execution & square-off (passes exact CE/PE ITM/ATM/OTM selection)
$('btnExecPaper').addEventListener('click', async () => {
  const lots = Math.max(1, Number($('inExecLots').value) || 1);
  const leg = ui.latestData ? getSelectedTicketLeg(ui.latestData) : null;
  try {
    const res = await openPaperTrade(lots, leg ? leg.option_type : null, leg ? leg.moneyness.toLowerCase() : ui.ticketMoneyness);
    showToast(`Opened ${res.position.contract} (${res.position.lots}L @ ₹${res.position.entry_ltp})`, 'ok');
    const snap = await fetchSnapshot();
    renderAll(snap);
  } catch (err) {
    showToast(err.message || 'Unable to open paper trade', 'err');
  }
});

$('btnExecStrategy').addEventListener('click', async () => {
  const lots = Math.max(1, Number($('inExecLots').value) || 1);
  const ticketSnap = ui.latestData?.evaluation?.trade_ticket || null;
  try {
    const res = await openStrategyTrade(lots, ticketSnap);
    showToast(`Deployed ${res.position.signal}: ${res.position.contract} (${res.position.lots}L)`, 'ok');
    const snap = await fetchSnapshot();
    renderAll(snap);
  } catch (err) {
    showToast(err.message || 'Unable to deploy strategy', 'err');
  }
});

$('btnResetBreaker').addEventListener('click', async () => {
  try {
    await resetCircuitBreaker();
    showToast('Daily Loss Circuit Breaker reset — trading re-enabled.', 'ok');
    const snap = await fetchSnapshot();
    renderAll(snap);
  } catch (err) {
    showToast(err.message || 'Unable to reset breaker', 'err');
  }
});

$('paperTableBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-close-pos]');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    const res = await closePaperTrade(btn.dataset.closePos);
    showToast(`Squared off ${res.position.id} (${res.position.pnl >= 0 ? '+' : ''}₹${fmtInt(res.position.pnl)})`, res.position.pnl >= 0 ? 'ok' : 'warn');
    const snap = await fetchSnapshot();
    renderAll(snap);
  } catch (err) {
    showToast(err.message || 'Position already closed', 'warn');
  }
});

// Macro live overrides -> Python backend
let macroDebounce = null;
function pushMacroPatch() {
  clearTimeout(macroDebounce);
  macroDebounce = setTimeout(() => {
    postControl({
      macro: {
        fii_cash_cr: Number($('inFiiCash').value),
        dii_cash_cr: Number($('inDiiCash').value),
        fii_fut_long_pct: Number($('inFiiLs').value),
        usd_inr: Number($('inUsdInr').value),
        brent_crude: Number($('inBrent').value),
        india_10y_yield: Number($('inYield').value),
        nifty_pe: Number($('inPe').value),
        rbi_stance: $('inRbiStance').value,
      },
    }).then((d) => { ui.sliderBusy = false; renderAll(d); }).catch((err) => { ui.sliderBusy = false; showToast(err.message, 'err'); });
  }, 160);
}

['inFiiCash', 'inDiiCash', 'inFiiLs', 'inUsdInr', 'inBrent', 'inYield', 'inPe', 'inRbiStance'].forEach((id) => {
  $(id).addEventListener('input', () => {
    ui.sliderBusy = true;
    $('valFiiCash').textContent = `${Number($('inFiiCash').value) >= 0 ? '+' : ''}${fmtInt($('inFiiCash').value)}`;
    $('valDiiCash').textContent = `${Number($('inDiiCash').value) >= 0 ? '+' : ''}${fmtInt($('inDiiCash').value)}`;
    $('valFiiLs').textContent = `${$('inFiiLs').value}%`;
    $('valUsdInr').textContent = Number($('inUsdInr').value).toFixed(2);
    $('valBrent').textContent = Number($('inBrent').value).toFixed(1);
    $('valYield').textContent = `${Number($('inYield').value).toFixed(2)}%`;
    $('valPe').textContent = Number($('inPe').value).toFixed(2);
    pushMacroPatch();
  });
});

$('btnResetMacro').addEventListener('click', () => {
  ui.sliderBusy = false;
  postControl({ reset_macro: true }).then(renderAll).catch((err) => showToast(err.message, 'err'));
});

['inCapital', 'inRiskPct'].forEach(id => $(id).addEventListener('input', () => { if (ui.latestData) renderSizer(ui.latestData); }));

// Broker Modal
$('btnBrokerCfg').addEventListener('click', () => {
  if (ui.latestData) $('selBrokerModal').value = ui.latestData.broker || 'sim';
  renderBrokerCredInputs();
  $('brokerModal').classList.remove('hidden');
});
const closeModal = () => $('brokerModal').classList.add('hidden');
$('btnCloseBrokerModal').addEventListener('click', closeModal);
$('btnCancelBroker').addEventListener('click', closeModal);
$('selBrokerModal').addEventListener('change', renderBrokerCredInputs);
$('btnApplyBroker').addEventListener('click', async () => {
  const credentials = {};
  document.querySelectorAll('[data-cred]').forEach((el) => {
    if (el.value.trim()) credentials[el.dataset.cred] = el.value.trim();
  });
  try {
    const payload = await postControl({
      broker: $('selBrokerModal').value,
      enable_ws: $('chkEnableWs').checked,
      credentials,
      step_bar: true,
    });
    renderAll(payload);
    closeModal();
    showToast(`Data source set to ${String(payload.broker || 'sim').toUpperCase()}`, 'ok');
  } catch (err) {
    showToast(err.message || 'Broker connection failed', 'err');
  }
});

if ($('btnOauthOpenLogin')) {
  $('btnOauthOpenLogin').addEventListener('click', () => {
    const bk = $('selBrokerModal').value;
    try {
      const url = buildOauthLoginUrl(bk);
      window.open(url, '_blank', 'noopener');
      $('oauthStatusMsg').textContent = `Opened ${bk.toUpperCase()} login in a new tab. Paste the redirected URL or code in Step 2.`;
    } catch (err) {
      $('oauthStatusMsg').textContent = err.message || String(err);
      showToast(err.message || String(err), 'err');
    }
  });
}
if ($('btnOauthCopyUrl')) {
  $('btnOauthCopyUrl').addEventListener('click', async () => {
    const bk = $('selBrokerModal').value;
    try {
      const url = buildOauthLoginUrl(bk);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        showToast(`Copied ${bk.toUpperCase()} OAuth URL`, 'ok');
      } else {
        window.prompt('Copy OAuth URL:', url);
      }
    } catch (err) {
      showToast(err.message || String(err), 'err');
    }
  });
}
if ($('btnOauthExchange')) {
  $('btnOauthExchange').addEventListener('click', async () => {
    const bk = $('selBrokerModal').value;
    const rawCode = ($('inOauthCode')?.value || '').trim();
    if (!rawCode) {
      showToast('Paste the redirected URL or auth_code from Step 1 first.', 'err');
      return;
    }
    const btn = $('btnOauthExchange');
    btn.disabled = true;
    btn.textContent = 'Generating...';
    try {
      const payload = bk === 'fyers'
        ? { broker: 'fyers', app_id: ($('cred_FYERS_APP_ID')?.value || '').trim(), secret_id: ($('oauth_FYERS_SECRET_ID')?.value || '').trim(), code: rawCode }
        : { broker: 'upstox', api_key: ($('oauth_UPSTOX_API_KEY')?.value || '').trim(), api_secret: ($('oauth_UPSTOX_API_SECRET')?.value || '').trim(), redirect_uri: ($('oauth_UPSTOX_REDIRECT_URI')?.value || defaultRedirectUrl()).trim(), code: rawCode };
      const res = await exchangeOauthCode(payload);
      const tokField = $(bk === 'fyers' ? 'cred_FYERS_ACCESS_TOKEN' : 'cred_UPSTOX_ACCESS_TOKEN');
      if (tokField && res.access_token) tokField.value = res.access_token;
      $('inOauthCode').value = '';
      $('oauthStatusMsg').textContent = `Access Token generated & stored! Click "Apply & Connect" to start ${bk.toUpperCase()} live feed.`;
      showToast(`${bk.toUpperCase()} Access Token generated!`, 'ok');
    } catch (err) {
      $('oauthStatusMsg').textContent = err.message || String(err);
      showToast(err.message || 'OAuth token exchange failed', 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Generate Token';
    }
  });
}

// Auto-capture Fyers (?auth_code=...) or Upstox (?code=...) OAuth callback if Redirect URI points here
(() => {
  try {
    const params = new URLSearchParams(window.location.search);
    const authCode = params.get('auth_code');
    const code = params.get('code');
    const st = params.get('state') || '';
    const isFyers = Boolean(authCode) || st === 'nifty50_fyers';
    const isUpstox = Boolean(code && !authCode && (st === 'nifty50_upstox' || code !== '200'));
    if (!isFyers && !isUpstox) return;
    const captured = isFyers ? (authCode || '') : (code || '');
    if (!captured) return;
    try { window.history.replaceState({}, document.title, window.location.pathname + window.location.hash); } catch (_) {}
    $('selBrokerModal').value = isFyers ? 'fyers' : 'upstox';
    renderBrokerCredInputs();
    if ($('inOauthCode')) $('inOauthCode').value = captured;
    $('brokerModal').classList.remove('hidden');
    if ($('oauthStatusMsg')) $('oauthStatusMsg').textContent = 'Captured OAuth code from redirect! Enter your App Secret and click Generate Token.';
  } catch (_) {}
})();

// =========================================================================
// TRADINGVIEW INTERACTIVE CHART ENGINE (MOUSE, Y-SCALE, DRAWING, TOUCH, KEYS)
// =========================================================================
const mainCanvas = $('mainChart');
const subCanvas = $('subChart');
const tooltip = $('hoverTooltip');

function resolveChartPoint(vp, px, py) {
  if (ui.magnet) return vp.snapToOhlc(px, py);
  const idx = Math.max(0, Math.min(vp.total - 1, Math.round(vp.barFromX(px))));
  const clampedY = Math.max(vp.padT, Math.min(vp.h - vp.padB, py));
  return { idx, price: vp.priceFromY(clampedY), x: vp.xOfBar(idx), y: clampedY };
}

function createRrBox(type, pt, vp, data) {
  const isLong = type === 'rr_long';
  const span = Math.max(vp.maxP - vp.minP, 10);
  let riskStep;
  if (vp.isOptionChart && vp.optSpec) {
    riskStep = Math.max(6, Math.abs(vp.optSpec.ltp - vp.optSpec.sl) || pt.price * 0.14, span * 0.08);
  } else {
    const atr = (data.evaluation && data.evaluation.atr) || (span * 0.10);
    riskStep = Math.max(22, atr * 1.35, span * 0.08);
  }
  const sl = isLong ? Math.max(vp.isOptionChart ? 0.5 : -Infinity, pt.price - riskStep) : pt.price + riskStep;
  const target = isLong ? pt.price + riskStep * 2.0 : Math.max(vp.isOptionChart ? 0.5 : -Infinity, pt.price - riskStep * 2.0);
  return {
    type,
    entryIdx: pt.idx,
    endIdx: pt.idx + 14,
    entry: pt.price,
    sl,
    target,
  };
}

function updateHoverTooltip(vp, data, px, py) {
  if (ui.hoverIdx < 0 || ui.hoverIdx >= vp.total) {
    tooltip.classList.add('hidden');
    return;
  }
  const c = vp.rawCandles[ui.hoverIdx];
  const m = (vp.barMeta || data.bar_meta || [])[ui.hoverIdx] || {};
  const ceS = m.ce_snapshot;
  const peS = m.pe_snapshot;
  const pfx = vp.isOptionChart ? '₹' : '';
  const cursorPrice = vp.priceFromY(Math.max(vp.padT, Math.min(vp.h - vp.padB, py)));

  let sigBadgeHtml = '';
  if (m.signal) {
    if (vp.isOptionChart && vp.optSpec) {
      const spotBull = m.signal === 'STRONG BUY' || m.signal === 'BUY';
      const aligned = (vp.optSpec.option_type === 'CE' && spotBull) || (vp.optSpec.option_type === 'PE' && !spotBull);
      const optLbl = aligned
        ? `${m.signal.startsWith('STRONG') ? 'STRONG BUY' : 'BUY'} ${vp.optSpec.option_type}`
        : `EXIT ${vp.optSpec.option_type}`;
      sigBadgeHtml = `· <strong style="color:${aligned ? 'var(--bull)' : 'var(--bear)'}">${optLbl}</strong>`;
    } else {
      sigBadgeHtml = `· <strong style="color:${sigColor(m.signal)}">${m.signal}</strong>`;
    }
  }

  let smHtml = '';
  if (ui.showSmartMoney !== false && ui.lastSmartMoney && ui.lastSmartMoney.byBar[ui.hoverIdx]) {
    const bSm = ui.lastSmartMoney.byBar[ui.hoverIdx];
    if (bSm.events && bSm.events.length) {
      const ev0 = bSm.events[0];
      smHtml = `<div style="margin-top:4px;padding-top:4px;border-top:1px solid var(--border)"><span style="background:${ev0.badgeBg};color:#fff;padding:1px 5px;border-radius:3px;font-weight:800;font-size:10px">${ev0.line1}${ev0.line2 ? ' · ' + ev0.line2 : ''}</span><div style="color:var(--fg);font-size:10.5px;margin-top:2px;line-height:1.35">🧠 ${ev0.psychNote}</div></div>`;
    } else if (bSm.zone) {
      smHtml = `<div style="margin-top:4px;padding-top:4px;border-top:1px solid var(--border)"><span style="background:rgba(245,166,35,0.22);color:var(--warn);padding:1px 5px;border-radius:3px;font-weight:800;font-size:10px">${bSm.zone.label}</span><div style="color:var(--fg);font-size:10.5px;margin-top:2px;line-height:1.35">🧠 ${bSm.zone.psych}</div></div>`;
    }
  }

  let ivHtml = '';
  const bIv = ui.lastMainIv && ui.lastMainIv.byBar ? ui.lastMainIv.byBar[ui.hoverIdx] : null;
  if (bIv) {
    const sc = bIv.sessChg || 0;
    const d1 = bIv.d1 || 0;
    const rising = d1 >= 0.04 || sc >= 0.05;
    const ivClr = rising ? '#e879f9' : (sc <= -0.05 ? '#38bdf8' : 'var(--fg)');
    const tag = bIv.surging ? ' <span style="background:#d946ef;color:#fff;padding:0 4px;border-radius:3px;font-weight:800;font-size:9.5px">⚡ IV INCREASE</span>' : '';
    const skewTxt = (!vp.isOptionChart && bIv.ceIv && bIv.peIv) ? ` · CE ${bIv.ceIv.toFixed(1)}% / PE ${bIv.peIv.toFixed(1)}%` : '';
    ivHtml = `<div style="color:${ivClr}"><b>${vp.isOptionChart ? 'Option IV' : 'ATM IV'}: ${bIv.iv.toFixed(1)}%</b> (1b ${d1 >= 0 ? '+' : ''}${d1.toFixed(2)} · Sess ${sc >= 0 ? '+' : ''}${sc.toFixed(2)})${skewTxt}${tag}</div>`;
  }

  // Smart auto-flipping: move tooltip to top-right when cursor is on left 45%
  const onLeftHalf = px < vp.padL + vp.plotW * 0.45;
  tooltip.classList.toggle('align-right', onLeftHalf);
  tooltip.classList.remove('hidden');
  tooltip.innerHTML = `
    <div><strong>${c.date ? fmtDateFull(c.date) + ' · ' : ''}${c.timestamp} IST (${fmtTf(vp.tfMin)})</strong> ${sigBadgeHtml} <span class="muted">@ ${pfx}${fmt(cursorPrice, 1)}</span></div>
    ${vp.isOptionChart && vp.optSpec ? `<div style="color:var(--accent);font-weight:700">${vp.optSpec.contract} (${vp.optSpec.moneyness})</div>` : ''}
    <div class="muted">O ${pfx}${fmt(c.open, 1)} · H ${pfx}${fmt(c.high, 1)} · L ${pfx}${fmt(c.low, 1)} · C <b style="color:var(--fg)">${pfx}${fmt(c.close, 1)}</b></div>
    <div class="muted">Score: <b style="color:var(--fg)">${m.score >= 0 ? '+' : ''}${Number(m.score || 0).toFixed(1)}</b> · RSI ${Number(m.rsi || 50).toFixed(1)} · ADX ${Number(m.adx || 20).toFixed(1)} · Vol ${fmtInt(c.volume || 0)}</div>
    ${ivHtml}
    ${ceS ? `<div class="bull">CE: ITM ${ceS.itm.strike} ₹${ceS.itm.ltp.toFixed(0)} · ATM ${ceS.atm.strike} ₹${ceS.atm.ltp.toFixed(0)} · OTM ${ceS.otm.strike} ₹${ceS.otm.ltp.toFixed(0)}</div>` : ''}
    ${peS ? `<div class="bear">PE: ITM ${peS.itm.strike} ₹${peS.itm.ltp.toFixed(0)} · ATM ${peS.atm.strike} ₹${peS.atm.ltp.toFixed(0)} · OTM ${peS.otm.strike} ₹${peS.otm.ltp.toFixed(0)}</div>` : ''}${smHtml}`;
}

function setCanvasCursor(mode) {
  mainCanvas.classList.toggle('cursor-ns', mode === 'ns');
  mainCanvas.classList.toggle('cursor-grab', mode === 'grab');
  mainCanvas.classList.toggle('cursor-grabbing', mode === 'grabbing');
  mainCanvas.classList.toggle('cursor-pointer', mode === 'pointer');
  mainCanvas.classList.toggle('cursor-move', mode === 'move');
}

mainCanvas.addEventListener('mousemove', (e) => {
  const data = ui.latestData;
  if (!data || !data.candles.length) return;
  const vp = getChartViewport(mainCanvas, data, ui);
  if (!vp) return;
  const rect = mainCanvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;

  // 1. Active Y-Axis vertical drag scaling
  if (ui.isDraggingY) {
    const dy = e.clientY - ui.dragStartY;
    ui.yScaleMult = Math.max(0.25, Math.min(4.5, ui.dragStartYScale * Math.exp(-dy / 160)));
    setCanvasCursor('ns');
    redrawCharts();
    return;
  }

  // 1b. Dragging a selected chart text/label OR user drawing!
  if (ui.dragObjState) {
    const st = ui.dragObjState;
    const dx = e.clientX - st.startClientX;
    const dy = e.clientY - st.startClientY;
    if (Math.hypot(dx, dy) > 3) st.moved = true;
    if (st.moved) {
      const cfg = ensureChartCfg(ui);
      if (st.kind === 'label') {
        cfg.labelOffsets[st.hit.id] = { dx: Math.round(st.origOffset.dx + dx), dy: Math.round(st.origOffset.dy + dy) };
      } else if (st.kind === 'drawing' && st.drawingRef && st.origDrawing) {
        const d = st.drawingRef;
        const orig = st.origDrawing;
        const barDelta = (dx / Math.max(vp.plotW, 1)) * vp.totalSlots;
        const priceDelta = vp.priceFromY(st.startPy + dy) - vp.priceFromY(st.startPy);
        if (st.activeHandle === 'p1' && d.p1) {
          d.p1 = resolveChartPoint(vp, Math.max(vp.padL, Math.min(vp.w - vp.padR, px)), py);
        } else if (st.activeHandle === 'p2' && d.p2) {
          d.p2 = resolveChartPoint(vp, Math.max(vp.padL, Math.min(vp.w - vp.padR, px)), py);
        } else if (d.type === 'hline') {
          d.price = orig.price + priceDelta;
        } else if (d.type === 'text' && orig.p1) {
          d.p1 = { ...orig.p1, idx: Math.max(0, Math.min(vp.total - 1, Math.round(orig.p1.idx + barDelta))), price: orig.p1.price + priceDelta };
        } else if (orig.p1 && orig.p2) {
          const bShift = Math.round(barDelta);
          d.p1 = { ...orig.p1, idx: Math.max(0, Math.min(vp.total + 12, orig.p1.idx + bShift)), price: orig.p1.price + priceDelta };
          d.p2 = { ...orig.p2, idx: Math.max(0, Math.min(vp.total + 12, orig.p2.idx + bShift)), price: orig.p2.price + priceDelta };
        } else if (d.type === 'rr_long' || d.type === 'rr_short') {
          const bShift = Math.round(barDelta);
          d.entryIdx = Math.max(0, orig.entryIdx + bShift);
          d.endIdx = Math.max(d.entryIdx + 4, orig.endIdx + bShift);
          d.entry = orig.entry + priceDelta;
          d.sl = orig.sl + priceDelta;
          d.target = orig.target + priceDelta;
        }
      }
      setCanvasCursor('move');
      tooltip.classList.add('hidden');
      redrawCharts();
      renderChartObjInspectorWeb();
      return;
    }
  }

  // 2. Shift+Drag instant Measure Ruler
  if (ui.isShiftMeasure && ui.measureBox) {
    ui.measureBox.p2 = resolveChartPoint(vp, Math.min(px, vp.w - vp.padR), py);
    ui.hoverX = px;
    ui.hoverY = py;
    ui.hoverIdx = ui.measureBox.p2.idx;
    redrawCharts();
    return;
  }

  // 3. Pan drag (horizontal + vertical when Y scale is unlocked)
  if (ui.isDragging) {
    const dx = e.clientX - ui.dragStartX;
    const barPx = Math.max(vp.plotW / vp.totalSlots, 3);
    ui.panOffset = Math.max(0, Math.min(Math.max(0, vp.total - vp.count), Math.round(ui.dragStartPan + dx / barPx)));
    if (Math.abs(ui.yScaleMult - 1.0) > 0.02 || Math.abs(ui.yPanPrice) > 0.01) {
      const dy = e.clientY - ui.dragStartY;
      const pricePerPx = (vp.maxP - vp.minP) / Math.max(vp.plotH, 1);
      ui.yPanPrice = ui.dragStartYPan + dy * pricePerPx;
    }
    setCanvasCursor('grabbing');
    redrawCharts();
    return;
  }

  // 4. Cursor mode feedback (Y-axis zone vs Selectable Label/Line vs Pan vs Drawing Tool)
  if (px >= vp.w - vp.padR) {
    const axisHit = hitTestChartScene(ui.chartScene.main, px, py);
    ui.hoveredChartObj = axisHit ? { chart: 'main', ...axisHit } : null;
    setCanvasCursor(axisHit ? 'pointer' : 'ns');
    tooltip.classList.add('hidden');
    ui.hoverIdx = -1;
    ui.hoverKey = null;
    ui.hoverX = -1;
    ui.hoverY = -1;
    redrawCharts();
    return;
  }

  let sceneHit = null;
  if (ui.activeTool === 'crosshair' && !e.shiftKey && ui.chartScene.main) {
    sceneHit = hitTestChartScene(ui.chartScene.main, px, py);
  }
  ui.hoveredChartObj = sceneHit ? { chart: 'main', ...sceneHit } : null;
  if (sceneHit) {
    const isSelDraggable = ui.selectedChartObj && ui.selectedChartObj.id === sceneHit.id && (sceneHit.kind === 'label' || sceneHit.kind === 'drawing');
    setCanvasCursor(isSelDraggable ? 'move' : 'pointer');
  } else {
    setCanvasCursor(ui.activeTool === 'crosshair' && !e.shiftKey ? 'grab' : 'crosshair');
  }

  // 5. Crosshair & Live Draft Drawing rubber-band preview
  const clampedX = Math.max(vp.padL, Math.min(vp.w - vp.padR, px));
  const clampedY = Math.max(vp.padT, Math.min(vp.h - vp.padB, py));
  const idx = Math.max(vp.startIdx, Math.min(vp.endIdx - 1, Math.round(vp.barFromX(clampedX))));
  const hc = vp.rawCandles[idx];
  ui.hoverIdx = idx;
  ui.hoverKey = hc ? `${hc.date || data.stream_date || ''}|${hc.timestamp}` : null;
  ui.twinHoverKey = null;
  ui.hoverX = clampedX;
  ui.hoverY = clampedY;
  ui.hoverPrice = vp.priceFromY(clampedY);

  if (ui.draftDrawing) {
    ui.draftDrawing.p2 = resolveChartPoint(vp, clampedX, clampedY);
  }

  updateHoverTooltip(vp, data, clampedX, clampedY);
  redrawCharts();
  renderHeader(data);
});

mainCanvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  const data = ui.latestData;
  if (!data || !data.candles.length) return;
  const vp = getChartViewport(mainCanvas, data, ui);
  if (!vp) return;
  const rect = mainCanvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;

  // Y-Axis drag scaling (or selecting Live LTP pill on right axis)
  if (px >= vp.w - vp.padR) {
    const axisHit = hitTestChartScene(ui.chartScene.main, px, py);
    if (axisHit) selectChartObjWeb('main', axisHit, false);
    ui.isDraggingY = true;
    ui.dragStartY = e.clientY;
    ui.dragStartYScale = ui.yScaleMult;
    setCanvasCursor('ns');
    return;
  }

  const pt = resolveChartPoint(vp, px, py);

  // Shift + Drag = instant TradingView Ruler without leaving Crosshair
  if (e.shiftKey) {
    ui.isShiftMeasure = true;
    ui.measureBox = { type: 'measure', p1: pt, p2: pt };
    redrawCharts();
    return;
  }

  if (ui.measureBox && ui.activeTool === 'crosshair') {
    ui.measureBox = null;
  }

  if (ui.activeTool === 'crosshair') {
    const hit = hitTestChartScene(ui.chartScene.main, px, py);
    if (hit && (hit.kind === 'label' || hit.kind === 'drawing')) {
      selectChartObjWeb('main', hit, false);
      const cfg = ensureChartCfg(ui);
      ui.dragObjState = {
        kind: hit.kind,
        hit,
        activeHandle: hit.activeHandle || null,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPx: px,
        startPy: py,
        moved: false,
        origOffset: { ...(cfg.labelOffsets[hit.id] || { dx: 0, dy: 0 }) },
        drawingRef: hit.drawingRef || null,
        origDrawing: hit.drawingRef ? JSON.parse(JSON.stringify(hit.drawingRef)) : null,
      };
      setCanvasCursor('move');
      return;
    }
    ui.pendingLineClick = hit ? { hit, x: e.clientX, y: e.clientY } : null;
    ui.emptyClickStart = !hit ? { x: e.clientX, y: e.clientY } : null;
    ui.isDragging = true;
    ui.dragStartX = e.clientX;
    ui.dragStartY = e.clientY;
    ui.dragStartPan = ui.panOffset;
    ui.dragStartYPan = ui.yPanPrice;
    setCanvasCursor('grabbing');
    return;
  }

  // 1-Click Tools: Text Label, Horizontal S/R Line & Long/Short R:R Boxes
  if (ui.activeTool === 'text') {
    const newId = `drw_txt_${Date.now()}`;
    const pStr = vp.isOptionChart ? `₹${pt.price.toFixed(1)}` : Math.round(pt.price).toLocaleString('en-IN');
    const newObj = { id: newId, type: 'text', p1: pt, text: `📌 Note @ ${pStr}`, color: '#3b82f6', scale: 1.0 };
    getInstDrawings().push(newObj);
    setActiveTool('crosshair');
    const createdHit = (ui.chartScene.main?.items || []).find(x => x.id === newId) || { id: newId, kind: 'drawing', subKind: 'text', text: newObj.text, customText: newObj.text, color: newObj.color, scale: 1.0, drawingRef: newObj };
    selectChartObjWeb('main', createdHit, true);
    return;
  }
  if (ui.activeTool === 'hline') {
    const newId = `drw_hl_${Date.now()}`;
    const newObj = { id: newId, type: 'hline', price: pt.price };
    getInstDrawings().push(newObj);
    setActiveTool('crosshair');
    const createdHit = (ui.chartScene.main?.items || []).find(x => x.id === newId);
    if (createdHit) selectChartObjWeb('main', createdHit, false);
    return;
  }
  if (ui.activeTool === 'rr_long' || ui.activeTool === 'rr_short') {
    const newObj = { id: `drw_rr_${Date.now()}`, ...createRrBox(ui.activeTool, pt, vp, data) };
    getInstDrawings().push(newObj);
    setActiveTool('crosshair');
    return;
  }

  // 2-Point Tools: Trendline, Fibonacci Retracement, Price Zone Box (rect), Persistent Measure Ruler
  if (!ui.draftDrawing) {
    ui.draftDrawing = {
      id: `drw_${ui.activeTool}_${Date.now()}`,
      type: ui.activeTool,
      p1: pt,
      p2: pt,
      _startPx: px,
      _startPy: py,
    };
    updateToolUi();
    redrawCharts();
  } else {
    ui.draftDrawing.p2 = pt;
    const { _startPx, _startPy, ...committed } = ui.draftDrawing;
    getInstDrawings().push(committed);
    ui.draftDrawing = null;
    setActiveTool('crosshair');
    const createdHit = (ui.chartScene.main?.items || []).find(x => x.id === committed.id);
    if (createdHit) selectChartObjWeb('main', createdHit, false);
  }
});

window.addEventListener('mouseup', (e) => {
  let didReleaseDrag = false;
  if (ui.dragObjState) {
    if (ui.dragObjState.moved) saveChartCfgWeb();
    ui.dragObjState = null;
    setCanvasCursor('pointer');
    didReleaseDrag = true;
  }
  if (ui.pendingLineClick) {
    const dist = Math.hypot(e.clientX - ui.pendingLineClick.x, e.clientY - ui.pendingLineClick.y);
    if (dist <= 5) {
      selectChartObjWeb('main', ui.pendingLineClick.hit, false);
    }
    ui.pendingLineClick = null;
  }
  if (ui.emptyClickStart) {
    const dist = Math.hypot(e.clientX - ui.emptyClickStart.x, e.clientY - ui.emptyClickStart.y);
    if (dist <= 4 && ui.selectedChartObj) {
      selectChartObjWeb('main', null, false);
    }
    ui.emptyClickStart = null;
  }
  if (ui.isDraggingY) {
    ui.isDraggingY = false;
    setCanvasCursor('crosshair');
    didReleaseDrag = true;
  }
  if (ui.isDragging) {
    ui.isDragging = false;
    setCanvasCursor(ui.activeTool === 'crosshair' ? 'grab' : 'crosshair');
    didReleaseDrag = true;
  }
  if (ui.isShiftMeasure) {
    ui.isShiftMeasure = false;
    didReleaseDrag = true;
  }
  if (didReleaseDrag) redrawCharts();
  if (ui.draftDrawing && ui.latestData) {
    const rect = mainCanvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const dist = Math.hypot(px - (ui.draftDrawing._startPx || 0), py - (ui.draftDrawing._startPy || 0));
    if (dist > 14) {
      const vp = getChartViewport(mainCanvas, ui.latestData, ui);
      if (vp) {
        ui.draftDrawing.p2 = resolveChartPoint(vp, Math.max(vp.padL, Math.min(vp.w - vp.padR, px)), py);
      }
      const { _startPx, _startPy, ...committed } = ui.draftDrawing;
      getInstDrawings().push(committed);
      ui.draftDrawing = null;
      setActiveTool('crosshair');
      const createdHit = (ui.chartScene.main?.items || []).find(x => x.id === committed.id);
      if (createdHit) selectChartObjWeb('main', createdHit, false);
    }
  }
});

mainCanvas.addEventListener('dblclick', (e) => {
  const vp = ui.latestData ? getChartViewport(mainCanvas, ui.latestData, ui) : null;
  if (!vp) return;
  const rect = mainCanvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;
  if (px < vp.w - vp.padR) {
    const hit = hitTestChartScene(ui.chartScene.main, px, py);
    if (hit) {
      selectChartObjWeb('main', hit, true);
      return;
    }
  }
  if (px >= vp.w - vp.padR || ui.activeTool === 'crosshair') {
    ui.yScaleMult = 1.0;
    ui.yPanPrice = 0;
    redrawCharts();
  }
});

mainCanvas.addEventListener('mouseleave', () => {
  ui.hoverIdx = -1;
  ui.hoverKey = null;
  ui.hoverX = -1;
  ui.hoverY = -1;
  ui.hoveredChartObj = null;
  tooltip.classList.add('hidden');
  setCanvasCursor('crosshair');
  if (ui.latestData) {
    redrawCharts();
    renderHeader(ui.latestData);
  }
});

// Cursor-Anchored TradingView Scroll-Wheel Zoom
mainCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const data = ui.latestData;
  if (!data || !data.candles.length) return;
  const vp = getChartViewport(mainCanvas, data, ui);
  if (!vp) return;

  const rect = mainCanvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const frac = Math.max(0, Math.min(1, (px - vp.padL) / Math.max(vp.plotW, 1)));
  const anchorBar = vp.barFromX(px);

  const step = Math.max(3, Math.round(ui.visibleBars * 0.14));
  const nextBars = Math.max(16, Math.min(Math.max(vp.total, 68), ui.visibleBars + (e.deltaY > 0 ? step : -step)));
  if (nextBars === ui.visibleBars) return;

  const wasAtLiveEdge = ui.panOffset === 0 && frac > 0.82;
  ui.visibleBars = nextBars;
  if (wasAtLiveEdge) {
    ui.panOffset = 0;
  } else {
    const newRightPad = ui.panOffset === 0 ? 4 : 0;
    const newTotalSlots = Math.min(nextBars, vp.total) + newRightPad;
    const newStart = anchorBar + 0.5 - frac * newTotalSlots;
    const newEnd = newStart + Math.min(nextBars, vp.total);
    ui.panOffset = Math.max(0, Math.min(Math.max(0, vp.total - Math.min(nextBars, vp.total)), Math.round(vp.total - newEnd)));
  }
  redrawCharts();
}, { passive: false });

// Sub-Chart Synchronized Hover Crosshair
subCanvas.addEventListener('mousemove', (e) => {
  const data = ui.latestData;
  if (!data || !data.candles.length) return;
  const subTf = getChartTf(data, ui, 'sub'), mainTf = getChartTf(data, ui, 'main');
  const subCs = getSpotSeriesForTf(data, subTf).candles;
  if (!subCs.length) return;
  const rect = subCanvas.getBoundingClientRect();
  const w = Math.max(200, Math.floor(rect.width)), padL = 10, padR = 78;
  const px = e.clientX - rect.left;
  if (px < padL || px > w - padR) return;
  const total = subCs.length, count = Math.min(Math.max(14, Math.round(ui.visibleBars || 68)), total);
  const panOffset = subTf === mainTf ? Math.max(0, Math.min(Math.max(0, total - count), Math.round(ui.panOffset || 0))) : 0;
  const endIdx = Math.max(count, total - panOffset), startIdx = Math.max(0, endIdx - count);
  const totalSlots = Math.max(1, endIdx - startIdx) + (panOffset === 0 ? 4 : 0);
  const sIdx = Math.max(startIdx, Math.min(endIdx - 1, Math.round(startIdx + ((px - padL) / Math.max(w - padL - padR, 1)) * totalSlots - 0.5)));
  const scBar = subCs[sIdx];
  ui.hoverKey = `${scBar.date || data.stream_date || ''}|${scBar.timestamp}`;
  ui.twinHoverKey = 'sub';
  const mvp = getChartViewport(mainCanvas, data, ui);
  const mIdx = mvp ? findBarIdxForHover(mvp.rawCandles, ui, mvp.tfMin) : -1;
  ui.hoverIdx = mIdx;
  ui.hoverX = (mvp && mIdx >= mvp.startIdx && mIdx < mvp.endIdx) ? mvp.xOfBar(mIdx) : -1;
  ui.hoverY = -1;
  redrawCharts();
  renderHeader(data);
});
subCanvas.addEventListener('mouseleave', () => {
  ui.hoverIdx = -1;
  ui.hoverKey = null;
  ui.twinHoverKey = null;
  ui.hoverX = -1;
  ui.hoverY = -1;
  redrawCharts();
  if (ui.latestData) renderHeader(ui.latestData);
});
subCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const cur = ui.subBars != null ? ui.subBars : ui.visibleBars;
  const step = Math.max(3, Math.round(cur * 0.14));
  ui.subBars = Math.max(14, Math.min(180, Math.round(cur + (e.deltaY > 0 ? step : -step))));
  if (ui.latestData) drawSubChart($('subChart'), ui.latestData, ui);
}, { passive: false });
subCanvas.addEventListener('dblclick', (e) => {
  e.preventDefault();
  ui.subBars = null;
  if (ui.latestData) drawSubChart($('subChart'), ui.latestData, ui);
});

// Touch Pan & Two-Finger Pinch-to-Zoom
mainCanvas.addEventListener('touchstart', (e) => {
  if (!ui.latestData) return;
  if (e.touches.length === 1) {
    ui.touchMode = 'pan';
    ui.touchStartX = e.touches[0].clientX;
    ui.touchStartPan = ui.panOffset;
  } else if (e.touches.length === 2) {
    ui.touchMode = 'pinch';
    ui.touchStartDist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    ui.touchStartBars = ui.visibleBars;
  }
}, { passive: true });

mainCanvas.addEventListener('touchmove', (e) => {
  if (!ui.latestData) return;
  const vp = getChartViewport(mainCanvas, ui.latestData, ui);
  if (!vp) return;
  if (ui.touchMode === 'pan' && e.touches.length === 1) {
    e.preventDefault();
    const dx = e.touches[0].clientX - ui.touchStartX;
    const barPx = Math.max(vp.plotW / vp.totalSlots, 3);
    ui.panOffset = Math.max(0, Math.min(Math.max(0, vp.total - vp.count), Math.round(ui.touchStartPan + dx / barPx)));
    redrawCharts();
  } else if (ui.touchMode === 'pinch' && e.touches.length === 2) {
    e.preventDefault();
    const dist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    if (dist > 10 && ui.touchStartDist > 10) {
      const ratio = ui.touchStartDist / dist;
      ui.visibleBars = Math.max(16, Math.min(Math.max(vp.total, 68), Math.round(ui.touchStartBars * ratio)));
      redrawCharts();
    }
  }
}, { passive: false });

mainCanvas.addEventListener('touchend', () => { ui.touchMode = null; });

// TradingView Keyboard Shortcuts
window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (k === 'escape' && !$('brokerModal').classList.contains('hidden')) {
    closeModal();
    return;
  }
  if (k === 'escape' && $('chartSettingsModal') && !$('chartSettingsModal').classList.contains('hidden')) {
    $('chartSettingsModal').classList.add('hidden');
    return;
  }

  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

  if ((e.ctrlKey || e.metaKey) && k === 'c' && ui.selectedChartObj) {
    const domSel = window.getSelection ? String(window.getSelection().toString() || '').trim() : '';
    if (!domSel && $('objInspCopy')) {
      e.preventDefault();
      $('objInspCopy').click();
      return;
    }
  }
  if ((e.ctrlKey || e.metaKey) && k === 'z') {
    e.preventDefault();
    $('btnDrawUndo').click();
    return;
  }
  if (e.altKey && k === 'r') {
    e.preventDefault();
    $('btnAutoScale').click();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if ((k === 'delete' || k === 'backspace') && ui.selectedChartObj && $('objInspHideDel')) {
    e.preventDefault();
    $('objInspHideDel').click();
    return;
  }

  if (k === 'escape') {
    if (ui.draftDrawing || ui.measureBox || ui.twinMeasure) {
      ui.draftDrawing = null;
      ui.measureBox = null;
      ui.twinMeasure = null;
      redrawCharts();
    } else if (ui.selectedChartObj) {
      selectChartObjWeb('main', null, false);
    } else if (ui.activeTool !== 'crosshair') {
      setActiveTool('crosshair');
    } else if (ui.isFullscreen) {
      toggleFullscreen(false);
    }
    setTimeout(() => { if (ui.latestData) renderAtmTwinHeaders(ui.latestData); }, 10);
  } else if (ui.chartFocus && (k === 'arrowleft' || k === 'arrowright')) {
    e.preventDefault();
    const vp = ui.latestData ? getChartViewport($('mainChart'), ui.latestData, ui) : null;
    if (!vp) return;
    const step = Math.max(1, Math.round(ui.visibleBars * 0.12));
    ui.panOffset = Math.max(0, Math.min(Math.max(0, vp.total - vp.count), ui.panOffset + (k === 'arrowleft' ? step : -step)));
    redrawCharts();
  } else if (ui.chartFocus && (k === 'arrowup' || k === 'arrowdown' || k === '+' || k === '=' || k === '-' || k === '_')) {
    e.preventDefault();
    $((k === 'arrowup' || k === '+' || k === '=') ? 'btnZoomIn' : 'btnZoomOut').click();
  } else if (ui.chartFocus && k === 'home') {
    e.preventDefault();
    const vp = ui.latestData ? getChartViewport($('mainChart'), ui.latestData, ui) : null;
    if (vp) { ui.panOffset = Math.max(0, vp.total - vp.count); redrawCharts(); }
  } else if (ui.chartFocus && k === 'end') {
    e.preventDefault();
    ui.panOffset = 0;
    redrawCharts();
  } else if (k === 'v') {
    setActiveTool('crosshair');
  } else if (k === 't') {
    setActiveTool('trendline');
  } else if (k === 'h') {
    setActiveTool('hline');
  } else if (k === 'f') {
    setActiveTool('fib');
  } else if (k === 'b') {
    setActiveTool('rect');
  } else if (k === 'x') {
    setActiveTool('text');
  } else if (k === 'm') {
    setActiveTool('measure');
  } else if (k === 'r') {
    setActiveTool('rr_long');
  } else if (k === 's') {
    setActiveTool('rr_short');
  } else if (k === 'g') {
    $('btnMagnet').click();
  }
});

// Live 1-Second Bar Countdown Clock (TradingView style right-axis pill)
function refreshBarCountdown() {
  const ist = new Date(Date.now() + 330 * 60000);
  const isoToday = ist.toISOString().slice(0, 10);
  const timeStr = ist.toISOString().slice(11, 19);
  const sDate = (ui.latestData && ui.latestData.stream_date) || isoToday;
  if ($('hdrStreamClock')) {
    $('hdrStreamClock').textContent = sDate !== isoToday
      ? `📅 Chart ${fmtDateFull(sDate)} · Clock ${fmtDateShort(isoToday)} ${timeStr} IST`
      : `📅 ${fmtDateDow(sDate)} · ${timeStr} IST`;
  }
  ui.barCountdownText = countdownForTf(ui.latestData, getChartTf(ui.latestData, ui, 'main'));
  if (ui.latestData && !ui.isDragging && !ui.isDraggingY && !ui.dragObjState && !ui.twinDrag) {
    drawMainChart($('mainChart'), ui.latestData, ui);
    drawAtmTwins();
  }
}
refreshBarCountdown();
setInterval(refreshBarCountdown, 1000);

// Responsive Resize
const ro = new ResizeObserver(() => {
  if (!ui.latestData) return;
  drawMainChart($('mainChart'), ui.latestData, ui);
  drawSubChart($('subChart'), ui.latestData, ui);
  drawAtmTwins();
  if (ui.activeTab === 'chain') drawOiWallChart($('oiChart'), ui.latestData, ui);
  if (ui.activeTab === 'backtest' && ui.btData) drawBacktestEquityChart($('btChart'), ui.btData, ui);
});
ro.observe($('mainChartWrap'));
ro.observe($('subChartWrap'));
ro.observe($('atmCeChart').parentElement);
ro.observe($('atmPeChart').parentElement);

// ATM CE/PE Twin Charts: TradingView Drag/Pan, Y-Axis & X-Axis Contract/Expand, Shift+Drag Ruler, Splitter, Height Resize & Collapse
function syncHoverToBar(idx, key, py) {
  const tvp = ui.latestData ? getTwinViewport($(TWIN_IDS[key]), ui.latestData, ui, key) : null;
  const tc = tvp && tvp.cs[idx];
  ui.hoverKey = tc ? `${tc.date || (ui.latestData && ui.latestData.stream_date) || ''}|${tc.timestamp}` : null;
  ui.twinHoverKey = key;
  ui.twinHoverY = py;
  const mvp = ui.latestData ? getChartViewport($('mainChart'), ui.latestData, ui) : null;
  const mIdx = mvp ? findBarIdxForHover(mvp.rawCandles, ui, mvp.tfMin) : -1;
  ui.hoverIdx = mIdx;
  if (mvp && mIdx >= mvp.startIdx && mIdx < mvp.endIdx) { ui.hoverX = mvp.xOfBar(mIdx); ui.hoverY = -1; } else { ui.hoverX = -1; ui.hoverY = -1; }
  if ($('hoverTooltip')) $('hoverTooltip').classList.add('hidden');
  redrawCharts();
  if (ui.latestData) renderHeader(ui.latestData);
}
function clearTwinHover() {
  ui.hoverIdx = -1; ui.hoverKey = null; ui.hoverX = -1; ui.hoverY = -1; ui.twinHoverKey = null; ui.twinHoverY = -1;
  redrawCharts();
  if (ui.latestData) renderHeader(ui.latestData);
}
function getTwinBarsForLegWeb(key) {
  return (ui.twinLegBars && ui.twinLegBars[key]) || ui.twinBars || TWIN_BARS_DEFAULT;
}
function setTwinBars(n) {
  ui.twinBars = Math.max(TWIN_BARS_MIN, Math.min(TWIN_BARS_MAX, Math.round(n)));
  ui.twinLegBars = { ce_atm: null, pe_atm: null };
  if ($('atmTwinBarsLbl')) $('atmTwinBarsLbl').textContent = `${ui.twinBars} bars`;
  if (ui.latestData) renderAtmTwinHeaders(ui.latestData);
  drawAtmTwins();
}
function setTwinLegBarsWeb(key, n) {
  if (!ui.twinLegBars) ui.twinLegBars = { ce_atm: null, pe_atm: null };
  ui.twinLegBars[key] = Math.max(TWIN_BARS_MIN, Math.min(TWIN_BARS_MAX, Math.round(n)));
  if (ui.latestData) {
    renderAtmTwinHeaders(ui.latestData);
    drawAtmTwinChart($(TWIN_IDS[key]), ui.latestData, ui, key);
  }
}

function resetTwinViewWeb(key, opts = {}) {
  const keys = key === 'twins' ? ['ce_atm', 'pe_atm'] : [key];
  for (const k of keys) {
    const tv = ensureTwinView(ui, k);
    if (opts.pan !== false) { tv.panOffset = 0; tv.end = null; }
    if (opts.y !== false) { tv.yScaleMult = 1.0; tv.yPanPrice = 0; }
    if (opts.bars && ui.twinLegBars) ui.twinLegBars[k] = null;
  }
  if (opts.bars && key === 'twins') {
    ui.twinBars = TWIN_BARS_DEFAULT;
    if ($('atmTwinBarsLbl')) $('atmTwinBarsLbl').textContent = `${ui.twinBars} bars`;
  }
  if (opts.measure !== false) ui.twinMeasure = null;
  if (ui.latestData) renderAtmTwinHeaders(ui.latestData);
  drawAtmTwins();
}
function applyTwinLayoutWeb(syncCss = true) {
  const panel = $('atmTwinPanel');
  const grid = $('atmTwinGrid');
  const tl = ui.twinLayout;
  const hPx = Math.max(120, Math.min(620, Math.round(tl.heightPx || 230)));
  tl.heightPx = hPx;
  const sp = Math.max(25, Math.min(75, Math.round(tl.splitPct || 50)));
  tl.splitPct = sp;
  if (panel) {
    panel.style.setProperty('--twin-h', `${hPx}px`);
    panel.classList.toggle('twin-collapsed', Boolean(tl.collapsed));
  }
  if (syncCss) {
    document.documentElement.style.setProperty('--cz-h-twin', `${hPx}px`);
    document.documentElement.style.setProperty('--cz-h-twin-eff', `${hPx}px`);
    document.documentElement.classList.add('cz-h-twin');
  }
  if (grid) {
    grid.style.setProperty('--twin-left', `${sp}fr`);
    grid.style.setProperty('--twin-right', `${100 - sp}fr`);
    grid.classList.toggle('twin-stacked', Boolean(tl.stack));
  }
  if ($('twinHeightLbl')) $('twinHeightLbl').textContent = `${hPx}px`;
  if ($('btnTwinStack')) {
    $('btnTwinStack').textContent = tl.stack ? '☰ Stacked' : '◫ Split';
    $('btnTwinStack').classList.toggle('twin-sync-btn', Boolean(tl.stack));
    $('btnTwinStack').classList.toggle('on', Boolean(tl.stack));
  }
  if ($('btnTwinCollapse')) {
    $('btnTwinCollapse').textContent = tl.collapsed ? '▸ Expand' : '▾ Hide';
    $('btnTwinCollapse').setAttribute('aria-expanded', String(!tl.collapsed));
  }
  if ($('btnTwinSyncPan')) {
    $('btnTwinSyncPan').classList.toggle('on', Boolean(ui.twinSyncPan));
    $('btnTwinSyncPan').textContent = ui.twinSyncPan ? '🔗 Sync Drag' : '⛓ Free Drag';
  }
  requestAnimationFrame(() => drawAtmTwins());
}
function toggleTwinCardExpandWeb(key) {
  const cardId = key === 'ce_atm' ? 'atmCeCard' : 'atmPeCard';
  const sibId = key === 'ce_atm' ? 'atmPeCard' : 'atmCeCard';
  const card = $(cardId);
  const czBtn = card && card.querySelector('.cz-card-max');
  if (czBtn) {
    czBtn.click();
  } else if ($('atmTwinGrid') && card) {
    const on = !$('atmTwinGrid').classList.contains('cz-one-card') || card.classList.contains('cz-card-off');
    $('atmTwinGrid').classList.toggle('cz-one-card', on);
    card.classList.remove('cz-card-off');
    if ($(sibId)) $(sibId).classList.toggle('cz-card-off', on);
  }
  if (ui.latestData) renderAtmTwinHeaders(ui.latestData);
  requestAnimationFrame(() => drawAtmTwins());
}
function animateChartRefreshWeb(btnEl, wrapEl) {
  if (btnEl) {
    btnEl.classList.remove('chart-refresh-spin');
    void btnEl.offsetWidth;
    btnEl.classList.add('chart-refresh-spin');
    setTimeout(() => btnEl.classList.remove('chart-refresh-spin'), 520);
  }
  if (wrapEl) {
    wrapEl.classList.remove('chart-refresh-flash');
    void wrapEl.offsetWidth;
    wrapEl.classList.add('chart-refresh-flash');
    setTimeout(() => wrapEl.classList.remove('chart-refresh-flash'), 650);
  }
}
async function refreshChartTargetWeb(target, btnEl) {
  ui.hoverIdx = -1; ui.hoverKey = null; ui.hoverX = -1; ui.hoverY = -1; ui.twinHoverKey = null;
  if ($('hoverTooltip')) $('hoverTooltip').classList.add('hidden');
  if (target === 'main') {
    ui.panOffset = 0; ui.yScaleMult = 1.0; ui.yPanPrice = 0; ui.draftDrawing = null; ui.measureBox = null;
    animateChartRefreshWeb(btnEl, $('mainChartWrap'));
    redrawCharts();
    try { renderAll(await fetchSnapshot()); } catch (_) {}
    showToast('↻ Main Chart refreshed & synced to live edge', 'ok');
  } else if (target === 'sub') {
    ui.subBars = null;
    animateChartRefreshWeb(btnEl, $('subChartWrap'));
    if (ui.latestData) drawSubChart($('subChart'), ui.latestData, ui);
    try { renderAll(await fetchSnapshot()); } catch (_) {}
    showToast('↻ Sub-Chart refreshed & synced', 'ok');
  } else if (target === 'twins') {
    resetTwinViewWeb('twins', { pan: true, y: true, bars: true, measure: true });
    animateChartRefreshWeb(btnEl, $('atmTwinGrid'));
    try { renderAll(await fetchSnapshot()); } catch (_) {}
    showToast('↻ ATM Call & Put Twin Charts refreshed & reset to Live Edge', 'ok');
  } else if (target === 'ce_atm' || target === 'pe_atm') {
    resetTwinViewWeb(target, { pan: true, y: true, bars: true, measure: true });
    animateChartRefreshWeb(btnEl, $(target === 'ce_atm' ? 'atmCeCard' : 'atmPeCard'));
    try { renderAll(await fetchSnapshot()); } catch (_) {}
    showToast(`↻ ATM ${target === 'ce_atm' ? 'CE' : 'PE'} Chart refreshed & snapped to Live Edge`, 'ok');
  } else if (target === 'oi') {
    ui.oiVisibleStrikes = null;
    animateChartRefreshWeb(btnEl, $('oiChartWrap'));
    if (ui.latestData) drawOiWallChart($('oiChart'), ui.latestData, ui);
    try { renderAll(await fetchSnapshot()); } catch (_) {}
    showToast('↻ Option Chain OI Chart refreshed', 'ok');
  } else if (target === 'bt') {
    ui.btZoomFrac = 1.0;
    animateChartRefreshWeb(btnEl, $('btChartWrap'));
    if (ui.btData) drawBacktestEquityChart($('btChart'), ui.btData, ui);
    await loadAndRenderBacktest(ui.btSeed);
    showToast('↻ Backtest Equity Chart refreshed', 'ok');
  }
}
function openInMainChart(key) {
  ui.chartInstrument = key;
  ui.ticketMoneyness = key.split('_')[1];
  ui.yScaleMult = 1; ui.yPanPrice = 0; ui.panOffset = 0; ui.draftDrawing = null; ui.measureBox = null;
  if (ui.latestData) renderAll(ui.latestData);
  $('mainChartWrap').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
Object.entries(TWIN_IDS).forEach(([key, id]) => {
  const canvas = $(id);
  const viewport = () => ui.latestData && getTwinViewport(canvas, ui.latestData, ui, key);
  const redraw = () => { if (ui.latestData) drawAtmTwins(); };
  const hitAt = p => ui.chartScene?.[key] && hitTestChartScene(ui.chartScene[key], p.x, p.y);
  bindTwinNavigation({
    ui, key, canvas, viewport, redraw, hitAt, controls: $(key + '-tools'),
    minBars: TWIN_BARS_MIN, maxBars: TWIN_BARS_MAX,
    setBars: n => ui.twinSyncPan ? setTwinBars(n) : setTwinLegBarsWeb(key, n),
    resetBars: () => ui.twinSyncPan ? setTwinBars(TWIN_BARS_DEFAULT) : setTwinLegBarsWeb(key, ui.twinBars),
    chartConfig: () => ensureChartCfg(ui), saveConfig: saveChartCfgWeb,
    inspect(p) {
      const vp = viewport();
      if (!vp) return;
      const onAxis = p.x >= vp.w - vp.padR;
      ui.twinHoverZone = onAxis ? { key, zone: 'yaxis' } : p.y >= vp.h - vp.padB ? { key, zone: 'xaxis' } : null;
      const hit = hitAt(p);
      ui.hoveredChartObj = hit ? { chart: key, ...hit } : null;
      if (onAxis) canvas.style.cursor = 'ns-resize';
      else if (p.y >= vp.h - vp.padB) canvas.style.cursor = 'ew-resize';
      else if ($(key + '-tools').querySelector('select').value === 'stretch') canvas.style.cursor = 'move';
      else canvas.style.cursor = hit ? 'pointer' : 'crosshair';
      if (onAxis || p.x < vp.padL) { clearTwinHover(); return; }
      const i = Math.max(vp.startIdx, Math.min(vp.endIdx - 1, Math.round(vp.barFromX(p.x))));
      syncHoverToBar(i, key, p.y);
    },
    clearHover() { ui.hoveredChartObj = null; clearTwinHover(); },
    select(p) {
      const hit = hitAt(p);
      if (hit || ui.selectedChartObj?.chart === key) selectChartObjWeb(key, hit, false);
    },
  });
});

$('atmTwinGrid').addEventListener('click', async (e) => {
  if (e.target.closest('.cz-card-max')) {
    setTimeout(() => { if (ui.latestData) renderAtmTwinHeaders(ui.latestData); }, 0);
    return;
  }
  const liveBtn = e.target.closest('[data-twin-live]');
  if (liveBtn) {
    e.stopPropagation();
    const k = liveBtn.dataset.twinLive;
    resetTwinViewWeb(ui.twinSyncPan ? 'twins' : k, { pan: true, y: false, bars: false, measure: false });
    return;
  }
  const autoYBtn = e.target.closest('[data-twin-autoy]');
  if (autoYBtn) {
    e.stopPropagation();
    resetTwinViewWeb(autoYBtn.dataset.twinAutoy, { pan: false, y: true, bars: false, measure: false });
    return;
  }
  const expBtn = e.target.closest('[data-twin-expand]');
  if (expBtn) {
    e.stopPropagation();
    toggleTwinCardExpandWeb(expBtn.dataset.twinExpand);
    return;
  }
  const zBtn = e.target.closest('[data-twin-zoom]');
  if (zBtn) {
    e.stopPropagation();
    const [k, dir] = zBtn.dataset.twinZoom.split(':');
    const cur = getTwinBarsForLegWeb(k);
    setTwinLegBarsWeb(k, dir === 'in' ? cur * 0.8 : cur * 1.25);
    return;
  }
  const rBtn = e.target.closest('[data-twin-refresh]');
  if (rBtn) {
    e.stopPropagation();
    refreshChartTargetWeb(rBtn.dataset.twinRefresh, rBtn);
    return;
  }
  const buy = e.target.closest('[data-twin-buy]');
  if (buy) {
    const optType = buy.dataset.twinBuy.startsWith('ce') ? 'CE' : 'PE';
    const lots = Math.max(1, Number($('inExecLots').value) || 1);
    try {
      const res = await openPaperTrade(lots, optType, 'atm');
      showToast(`Opened ${res.position.contract} (${res.position.lots}L @ ₹${res.position.entry_ltp})`, 'ok');
      renderAll(await fetchSnapshot());
    } catch (err) {
      showToast(err.message || 'Unable to open paper trade', 'err');
    }
    return;
  }
  const op = e.target.closest('[data-twin-open]');
  if (op) openInMainChart(op.dataset.twinOpen);
});

// Container Expand / Contract, Sync-Drag, Stack, Collapse, Center Splitter & Bottom Height Resize Bar
if ($('btnTwinSyncPan')) {
  $('btnTwinSyncPan').addEventListener('click', () => {
    ui.twinSyncPan = !ui.twinSyncPan;
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(false);
    showToast(ui.twinSyncPan ? '🔗 Synced CE & PE chart drag/zoom ON' : '⛓ Independent CE & PE chart drag/zoom ON', 'ok');
  });
}
if ($('btnTwinContract')) {
  $('btnTwinContract').addEventListener('click', () => {
    ui.twinLayout.collapsed = false;
    ui.twinLayout.heightPx = Math.max(120, (ui.twinLayout.heightPx || 230) - 60);
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(true);
  });
}
if ($('btnTwinExpand')) {
  $('btnTwinExpand').addEventListener('click', () => {
    ui.twinLayout.collapsed = false;
    ui.twinLayout.heightPx = Math.min(620, (ui.twinLayout.heightPx || 230) + 60);
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(true);
  });
}
if ($('twinHeightLbl')) {
  const presets = [150, 230, 350, 480];
  $('twinHeightLbl').addEventListener('click', () => {
    ui.twinLayout.collapsed = false;
    const cur = ui.twinLayout.heightPx || 230;
    const next = presets.find((p) => p > cur + 15) || presets[0];
    ui.twinLayout.heightPx = next;
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(true);
  });
}
if ($('btnTwinStack')) {
  $('btnTwinStack').addEventListener('click', () => {
    ui.twinLayout.collapsed = false;
    ui.twinLayout.stack = !ui.twinLayout.stack;
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(false);
  });
}
if ($('btnTwinCollapse')) {
  $('btnTwinCollapse').addEventListener('click', () => {
    ui.twinLayout.collapsed = !ui.twinLayout.collapsed;
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(false);
  });
}

// Center CE vs PE draggable split divider
if ($('atmTwinSplitter')) {
  const spEl = $('atmTwinSplitter');
  let spDragging = false;
  spEl.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    spDragging = true;
    spEl.setPointerCapture(e.pointerId);
    spEl.classList.add('dragging');
  });
  spEl.addEventListener('pointermove', (e) => {
    if (!spDragging || !$('atmTwinGrid')) return;
    const gr = $('atmTwinGrid').getBoundingClientRect();
    const pct = ((e.clientX - gr.left) / Math.max(gr.width, 1)) * 100;
    ui.twinLayout.splitPct = Math.max(25, Math.min(75, Math.round(pct)));
    applyTwinLayoutWeb(false);
  });
  const endSp = () => {
    if (!spDragging) return;
    spDragging = false;
    spEl.classList.remove('dragging');
    saveTwinLayoutWeb();
  };
  spEl.addEventListener('pointerup', endSp);
  spEl.addEventListener('pointercancel', endSp);
  spEl.addEventListener('dblclick', () => {
    ui.twinLayout.splitPct = 50;
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(false);
    showToast('◫ Reset ATM CE / PE width split to 50 / 50', 'ok');
  });
}

// Bottom draggable height resize bar (Expand / Contract option charts height smoothly)
if ($('atmTwinResizeBar')) {
  const rb = $('atmTwinResizeBar');
  let rbDrag = null;
  rb.addEventListener('pointerdown', (e) => {
    const wrap = $('atmCeChart') && $('atmCeChart').parentElement;
    if (!wrap) return;
    e.preventDefault();
    rb.setPointerCapture(e.pointerId);
    rb.classList.add('dragging');
    if ($('atmTwinPanel')) $('atmTwinPanel').classList.add('twin-resizing');
    rbDrag = { startY: e.clientY, startH: Math.round(wrap.getBoundingClientRect().height || ui.twinLayout.heightPx || 230) };
  });
  rb.addEventListener('pointermove', (e) => {
    if (!rbDrag) return;
    ui.twinLayout.heightPx = Math.max(120, Math.min(620, Math.round(rbDrag.startH + (e.clientY - rbDrag.startY))));
    applyTwinLayoutWeb(true);
  });
  const endRb = () => {
    if (!rbDrag) return;
    rbDrag = null;
    rb.classList.remove('dragging');
    if ($('atmTwinPanel')) $('atmTwinPanel').classList.remove('twin-resizing');
    saveTwinLayoutWeb();
  };
  rb.addEventListener('pointerup', endRb);
  rb.addEventListener('pointercancel', endRb);
  rb.addEventListener('dblclick', () => {
    ui.twinLayout.heightPx = 230;
    saveTwinLayoutWeb();
    applyTwinLayoutWeb(true);
    showToast('↕ Option charts height reset to 230px', 'ok');
  });
}

$('btnTwinZoomIn').addEventListener('click', () => setTwinBars(ui.twinBars * 0.8));
$('btnTwinZoomOut').addEventListener('click', () => setTwinBars(ui.twinBars * 1.25));
if ($('btnTwinRefresh')) $('btnTwinRefresh').addEventListener('click', (e) => refreshChartTargetWeb('twins', e.currentTarget));
if ($('btnRefreshMain')) $('btnRefreshMain').addEventListener('click', (e) => refreshChartTargetWeb('main', e.currentTarget));
$('chkTwinLevels').addEventListener('change', (e) => { ui.twinShowLevels = e.target.checked; drawAtmTwins(); });
if ($('chkTwinIv')) $('chkTwinIv').addEventListener('change', (e) => { ui.twinShowIv = e.target.checked; drawAtmTwins(); });
$('chartPanel').addEventListener('mouseenter', () => { ui.chartFocus = true; });
$('chartPanel').addEventListener('mouseleave', () => { ui.chartFocus = false; });
applyTwinLayoutWeb(false);

function setSubBarsWeb(n) {
  ui.subBars = Math.max(14, Math.min(180, Math.round(n)));
  if (ui.latestData) drawSubChart($('subChart'), ui.latestData, ui);
}
if ($('btnSubZoomIn')) $('btnSubZoomIn').addEventListener('click', () => setSubBarsWeb((ui.subBars != null ? ui.subBars : ui.visibleBars) * 0.8));
if ($('btnSubZoomOut')) $('btnSubZoomOut').addEventListener('click', () => setSubBarsWeb((ui.subBars != null ? ui.subBars : ui.visibleBars) * 1.25));
if ($('btnSubRefresh')) $('btnSubRefresh').addEventListener('click', (e) => refreshChartTargetWeb('sub', e.currentTarget));

function stepOiZoomWeb(dir) {
  const total = Math.max(6, (ui.latestData && ui.latestData.option_chain && ui.latestData.option_chain.length) || 21);
  const cur = ui.oiVisibleStrikes != null ? ui.oiVisibleStrikes : total;
  const next = dir === 'in' ? Math.max(6, cur - 4) : Math.min(total, cur + 4);
  ui.oiVisibleStrikes = next >= total ? null : next;
  if (ui.latestData) drawOiWallChart($('oiChart'), ui.latestData, ui);
}
if ($('btnOiZoomIn')) $('btnOiZoomIn').addEventListener('click', () => stepOiZoomWeb('in'));
if ($('btnOiZoomOut')) $('btnOiZoomOut').addEventListener('click', () => stepOiZoomWeb('out'));
if ($('btnOiRefresh')) $('btnOiRefresh').addEventListener('click', (e) => refreshChartTargetWeb('oi', e.currentTarget));
if ($('oiChart')) {
  $('oiChart').addEventListener('wheel', (e) => { e.preventDefault(); stepOiZoomWeb(e.deltaY < 0 ? 'in' : 'out'); }, { passive: false });
  $('oiChart').addEventListener('dblclick', () => { ui.oiVisibleStrikes = null; if (ui.latestData) drawOiWallChart($('oiChart'), ui.latestData, ui); });
}

async function stepBtZoomWeb(dir) {
  const cur = ui.btZoomFrac || 1.0;
  ui.btZoomFrac = dir === 'in' ? Math.max(0.2, +(cur * 0.8).toFixed(3)) : Math.min(1.0, +(cur * 1.25).toFixed(3));
  if (!ui.btData) await loadAndRenderBacktest(ui.btSeed);
  else drawBacktestEquityChart($('btChart'), ui.btData, ui);
}
if ($('btnBtZoomIn')) $('btnBtZoomIn').addEventListener('click', () => stepBtZoomWeb('in'));
if ($('btnBtZoomOut')) $('btnBtZoomOut').addEventListener('click', () => stepBtZoomWeb('out'));
if ($('btnBtRefresh')) $('btnBtRefresh').addEventListener('click', (e) => refreshChartTargetWeb('bt', e.currentTarget));
if ($('btChart')) {
  $('btChart').addEventListener('wheel', (e) => { e.preventDefault(); stepBtZoomWeb(e.deltaY < 0 ? 'in' : 'out'); }, { passive: false });
  $('btChart').addEventListener('dblclick', () => { ui.btZoomFrac = 1.0; if (ui.btData) drawBacktestEquityChart($('btChart'), ui.btData, ui); });
}

// Display customizer: full screen panels, enlarge, contrast, colours, layout & edit mode (shared with the Pages build)
window.addEventListener('themechange', () => {
  if (!ui.latestData) return;
  redrawCharts();
  if (ui.activeTab === 'chain') drawOiWallChart($('oiChart'), ui.latestData, ui);
  if (ui.activeTab === 'backtest' && ui.btData) drawBacktestEquityChart($('btChart'), ui.btData, ui);
});
initCustomizer({
  storageKey: 'nifty_ui_prefs_v1',
  uiScaleMode: 'zoom',
  vars: { bg: '--bg', card: '--surface', surface2: '--surface-2', border: '--border', fg: '--fg', muted: '--fg-muted', accent: '--accent', bull: '--bull', bear: '--bear', warn: '--warn' },
  derived: [
    ['--surface-hover', (c, h) => (c.surface2 && c.fg ? h.mix(c.surface2, c.fg, 0.07) : null)],
    ['--border-strong', (c, h) => (c.border && c.fg ? h.mix(c.border, c.fg, 0.18) : null)],
    ['--fg-subtle', (c) => c.muted || null],
    ['--accent-fg', (c) => (c.accent ? '#ffffff' : null)],
    ['--bull-soft', (c, h) => (c.bull ? h.rgba(c.bull, 0.14) : null)],
    ['--bear-soft', (c, h) => (c.bear ? h.rgba(c.bear, 0.14) : null)],
    ['--warn-soft', (c, h) => (c.warn ? h.rgba(c.warn, 0.14) : null)],
  ],
});

// Boot via SSE + Initial Snapshot
function openAtmAlertModalWeb() {
  if (atmAlertsWeb.enabled && atmPermWeb() === 'default') requestAtmPermWeb(false);
  renderAtmAlertUiWeb();
  if ($('atmAlertModal')) $('atmAlertModal').classList.remove('hidden');
}
function closeAtmAlertModalWeb() {
  if ($('atmAlertModal')) $('atmAlertModal').classList.add('hidden');
}
if ($('btnAtmAlerts')) $('btnAtmAlerts').addEventListener('click', openAtmAlertModalWeb);
if ($('btnTwinAlerts')) $('btnTwinAlerts').addEventListener('click', openAtmAlertModalWeb);
if ($('btnCloseAtmAlerts')) $('btnCloseAtmAlerts').addEventListener('click', closeAtmAlertModalWeb);
if ($('btnDoneAtmAlerts')) $('btnDoneAtmAlerts').addEventListener('click', closeAtmAlertModalWeb);
if ($('atmAlertModal')) $('atmAlertModal').addEventListener('click', (e) => { if (e.target === $('atmAlertModal')) closeAtmAlertModalWeb(); });
if ($('chkAtmAlertsOn')) $('chkAtmAlertsOn').addEventListener('change', (e) => {
  atmAlertsWeb.enabled = e.target.checked;
  saveAtmAlertPrefsWeb();
  if (atmAlertsWeb.enabled && atmPermWeb() === 'default') requestAtmPermWeb(false);
  else renderAtmAlertUiWeb();
});
if ($('btnGrantAtmPerm')) $('btnGrantAtmPerm').addEventListener('click', () => requestAtmPermWeb(true));
if ($('selAtmAlertScope')) $('selAtmAlertScope').addEventListener('change', (e) => {
  atmAlertsWeb.scope = e.target.value;
  saveAtmAlertPrefsWeb();
  renderAtmAlertUiWeb();
});
if ($('chkAtmAlertSound')) $('chkAtmAlertSound').addEventListener('change', (e) => {
  atmAlertsWeb.sound = e.target.checked;
  saveAtmAlertPrefsWeb();
  if (atmAlertsWeb.sound) playAtmChimeWeb('ce');
});
if ($('btnTestAtmAlert')) $('btnTestAtmAlert').addEventListener('click', async () => {
  if (atmPermWeb() === 'default') await requestAtmPermWeb(true);
  else sendTestAtmAlertWeb();
});
if ($('btnClearAtmAlertHist')) $('btnClearAtmAlertHist').addEventListener('click', () => {
  atmAlertsWeb.history = [];
  renderAtmAlertUiWeb();
});
if ($('atmAlertHistory')) $('atmAlertHistory').addEventListener('click', (e) => {
  const row = e.target.closest('[data-atm-hist-side]');
  if (!row) return;
  closeAtmAlertModalWeb();
  focusAtmLegWeb(row.dataset.atmHistSide);
});
if ($('atmAlertStack')) $('atmAlertStack').addEventListener('click', (e) => {
  if (e.target.closest('[data-dismiss-atm-card]')) {
    const c = e.target.closest('.atm-alert-card');
    if (c) c.remove();
    return;
  }
  if (e.target.closest('[data-grant-os-inline]')) {
    e.stopPropagation();
    requestAtmPermWeb(true);
    return;
  }
  const card = e.target.closest('.atm-alert-card');
  if (card) {
    focusAtmLegWeb(card.dataset.atmSide || 'CE');
    card.remove();
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('atmAlertModal') && !$('atmAlertModal').classList.contains('hidden')) {
    closeAtmAlertModalWeb();
  }
});
renderAtmAlertUiWeb();

// --- Selectable Chart Objects Inspector, Live Selectable DOM Text Layer, PNG Snapshot & Chart Studio ---
function cycleDashName(cur) {
  return cur === 'solid' ? 'dashed' : cur === 'dashed' ? 'dotted' : 'solid';
}

if ($('objInspCopy')) {
  $('objInspCopy').addEventListener('click', async () => {
    const item = getSelectedSceneItemWeb();
    const txt = (item && (item.text || item.title)) || ($('objInspText') && $('objInspText').textContent) || '';
    if (!txt) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(txt);
      } else {
        const ta = document.createElement('textarea');
        ta.value = txt;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast(`📋 Copied: ${txt.slice(0, 64)}${txt.length > 64 ? '…' : ''}`, 'ok');
    } catch (_) {
      showToast('Clipboard copy blocked — highlight text in inspector & press Ctrl+C', 'warn');
    }
  });
}

if ($('objInspCustomText')) {
  $('objInspCustomText').addEventListener('input', (e) => {
    const item = getSelectedSceneItemWeb();
    if (!item) return;
    const val = e.target.value;
    const cfg = ensureChartCfg(ui);
    if (item.kind === 'drawing' && item.drawingRef) {
      item.drawingRef.text = val;
    } else {
      cfg.labelStyles[item.id] = { ...(cfg.labelStyles[item.id] || {}), customText: val };
      saveChartCfgWeb();
    }
    redrawCharts();
    renderChartObjInspectorWeb();
  });
}

if ($('objInspColor')) {
  $('objInspColor').addEventListener('input', (e) => {
    const item = getSelectedSceneItemWeb();
    if (!item) return;
    const val = e.target.value;
    const cfg = ensureChartCfg(ui);
    if (item.kind === 'drawing' && item.drawingRef) {
      item.drawingRef.color = val;
    } else if (item.kind === 'line') {
      const sKey = item.styleKey || item.id;
      cfg.lineStyles[sKey] = { ...(cfg.lineStyles[sKey] || {}), color: val };
      saveChartCfgWeb();
    } else {
      cfg.labelStyles[item.id] = { ...(cfg.labelStyles[item.id] || {}), color: val };
      if (item.isRefLine && item.styleKey) {
        cfg.lineStyles[item.styleKey] = { ...(cfg.lineStyles[item.styleKey] || {}), color: val };
      }
      saveChartCfgWeb();
    }
    redrawCharts();
    renderChartObjInspectorWeb();
  });
}

function stepSelectedObjSizeWeb(dir) {
  const item = getSelectedSceneItemWeb();
  if (!item) return;
  const cfg = ensureChartCfg(ui);
  if (item.kind === 'drawing' && item.drawingRef) {
    if (item.subKind === 'text') {
      const cur = Number(item.drawingRef.scale || 1.0);
      item.drawingRef.scale = Math.max(0.65, Math.min(2.0, Number((cur + dir * 0.1).toFixed(2))));
    } else {
      const cur = Number(item.drawingRef.width || item.width || 1.6);
      item.drawingRef.width = Math.max(0.8, Math.min(5.0, Number((cur + dir * 0.4).toFixed(1))));
    }
  } else if (item.kind === 'line') {
    const sKey = item.styleKey || item.id;
    const cur = Number(cfg.lineStyles[sKey]?.width || item.width || 1.6);
    cfg.lineStyles[sKey] = { ...(cfg.lineStyles[sKey] || {}), width: Math.max(0.8, Math.min(5.0, Number((cur + dir * 0.4).toFixed(1)))) };
    saveChartCfgWeb();
  } else {
    const cur = Number(cfg.labelStyles[item.id]?.scale || item.scale || 1.0);
    cfg.labelStyles[item.id] = { ...(cfg.labelStyles[item.id] || {}), scale: Math.max(0.65, Math.min(1.85, Number((cur + dir * 0.1).toFixed(2)))) };
    saveChartCfgWeb();
  }
  redrawCharts();
  renderChartObjInspectorWeb();
}
if ($('objInspSizeDown')) $('objInspSizeDown').addEventListener('click', () => stepSelectedObjSizeWeb(-1));
if ($('objInspSizeUp')) $('objInspSizeUp').addEventListener('click', () => stepSelectedObjSizeWeb(1));

if ($('objInspDash')) {
  $('objInspDash').addEventListener('click', () => {
    const item = getSelectedSceneItemWeb();
    if (!item) return;
    const cfg = ensureChartCfg(ui);
    const next = cycleDashName(item.dash || 'solid');
    if (item.kind === 'drawing' && item.drawingRef) {
      item.drawingRef.dash = next;
    } else {
      const sKey = item.styleKey || item.id;
      cfg.lineStyles[sKey] = { ...(cfg.lineStyles[sKey] || {}), dash: next };
      saveChartCfgWeb();
    }
    redrawCharts();
    renderChartObjInspectorWeb();
  });
}

if ($('objInspReset')) {
  $('objInspReset').addEventListener('click', () => {
    const item = getSelectedSceneItemWeb();
    if (!item) return;
    const cfg = ensureChartCfg(ui);
    if (item.kind === 'drawing' && item.drawingRef) {
      delete item.drawingRef.color;
      delete item.drawingRef.width;
      delete item.drawingRef.dash;
      delete item.drawingRef.scale;
      if (item.subKind !== 'text') delete item.drawingRef.text;
    } else {
      delete cfg.labelOffsets[item.id];
      delete cfg.labelStyles[item.id];
      if (item.styleKey) delete cfg.lineStyles[item.styleKey];
      delete cfg.lineStyles[item.id];
      saveChartCfgWeb();
    }
    redrawCharts();
    renderChartObjInspectorWeb();
    showToast('↺ Reset chart object style & position', 'ok');
  });
}

if ($('objInspHideDel')) {
  $('objInspHideDel').addEventListener('click', () => {
    const item = getSelectedSceneItemWeb();
    if (!item) return;
    const cfg = ensureChartCfg(ui);
    if (item.kind === 'drawing' && item.drawingRef) {
      const arr = getInstDrawings();
      const idx = arr.indexOf(item.drawingRef);
      if (idx >= 0) arr.splice(idx, 1);
      else {
        const byId = arr.findIndex(x => x.id === item.id);
        if (byId >= 0) arr.splice(byId, 1);
      }
      selectChartObjWeb('main', null, false);
      showToast('🗑 Deleted drawing object', 'ok');
    } else {
      cfg.hiddenItems[item.id] = true;
      saveChartCfgWeb();
      selectChartObjWeb(item.chart || 'main', null, false);
      showToast('🙈 Hidden element (restore anytime via ⚙ Studio → Labels & Text)', 'ok');
    }
  });
}

if ($('objInspClose')) {
  $('objInspClose').addEventListener('click', () => selectChartObjWeb('main', null, false));
}

['chartDomTextLayer', 'atmCeTextLayer', 'atmPeTextLayer'].forEach((layerId) => {
  const layer = $(layerId);
  if (!layer) return;
  layer.addEventListener('click', (e) => {
    const selTxt = window.getSelection ? String(window.getSelection().toString() || '').trim() : '';
    if (selTxt) return; // User highlighted text with cursor — preserve native text selection!
    const chip = e.target.closest('[data-scene-id]');
    if (!chip) return;
    const cKey = chip.dataset.sceneChart || 'main';
    const sId = chip.dataset.sceneId;
    const hit = (ui.chartScene?.[cKey]?.items || []).find(x => x.id === sId);
    if (hit) selectChartObjWeb(cKey, hit, false);
  });
});

function setTextSelectModeWeb(on) {
  const cfg = ensureChartCfg(ui);
  cfg.textSelectMode = Boolean(on);
  if ($('csTextSelectMode')) $('csTextSelectMode').checked = cfg.textSelectMode;
  saveChartCfgWeb();
  redrawCharts();
  drawAtmTwins();
  updateToolUi();
  showToast(cfg.textSelectMode
    ? '𝗜 Selectable Text Layer ON — drag cursor over any chart label to highlight & copy, or click to customize'
    : '𝗜 Selectable Text Layer OFF — click any chart label or indicator line directly on canvas to select/drag', 'ok');
}
if ($('btnTextSelectMode')) {
  $('btnTextSelectMode').addEventListener('click', () => setTextSelectModeWeb(!ensureChartCfg(ui).textSelectMode));
}

function downloadChartSnapshotWeb() {
  const cv = $('mainChart');
  if (!cv) return;
  try {
    const url = cv.toDataURL('image/png');
    const a = document.createElement('a');
    const inst = (ui.chartInstrument || 'nifty50_spot').replace(/[^a-z0-9_-]/gi, '_');
    const dStr = (ui.latestData && ui.latestData.stream_date) || new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `${inst}_${fmtTf(getChartTf(ui.latestData, ui, 'main'))}_${dStr}.png`;
    a.click();
    showToast('📸 Downloaded High-DPI Chart PNG snapshot', 'ok');
  } catch (err) {
    showToast(`Snapshot failed: ${err.message || err}`, 'err');
  }
}
if ($('btnChartSnap')) $('btnChartSnap').addEventListener('click', downloadChartSnapshotWeb);
if ($('btnSnapFromModal')) $('btnSnapFromModal').addEventListener('click', downloadChartSnapshotWeb);

function syncChartSettingsModalUiWeb() {
  const cfg = ensureChartCfg(ui);
  const col = getComputedStyle(document.documentElement);
  const defBull = normalizeHexColor((col.getPropertyValue('--bull') || '').trim(), '#24ba74');
  const defBear = normalizeHexColor((col.getPropertyValue('--bear') || '').trim(), '#e83e49');
  const defAcc = normalizeHexColor((col.getPropertyValue('--accent') || '').trim(), '#3b9eff');
  if ($('csScaleMode')) $('csScaleMode').value = cfg.scaleMode || 'regular';
  if ($('csChartStyleMirror')) $('csChartStyleMirror').value = ui.chartStyle || 'candles';
  if ($('csUpColor')) $('csUpColor').value = normalizeHexColor(cfg.upColor, defBull);
  if ($('csDownColor')) $('csDownColor').value = normalizeHexColor(cfg.downColor, defBear);
  if ($('csBodyWidth')) { $('csBodyWidth').value = cfg.bodyWidthPct ?? 66; if ($('valCsBodyW')) $('valCsBodyW').textContent = `${cfg.bodyWidthPct ?? 66}%`; }
  if ($('csRightMargin')) { $('csRightMargin').value = cfg.rightMarginBars ?? 4; if ($('valCsRightM')) $('valCsRightM').textContent = `${cfg.rightMarginBars ?? 4} bars`; }
  if ($('csShowWicks')) $('csShowWicks').checked = cfg.showWicks !== false;
  if ($('csShowBorders')) $('csShowBorders').checked = cfg.showBorders !== false;

  if ($('csVwapBand')) $('csVwapBand').value = String(cfg.vwapBandMult ?? 1);
  if ($('csVwapColor')) $('csVwapColor').value = normalizeHexColor(cfg.vwapColor, defAcc);
  if ($('csEma1P')) $('csEma1P').value = cfg.ema1Period || 9;
  if ($('csEma2P')) $('csEma2P').value = cfg.ema2Period || 21;
  if ($('csEma3P')) $('csEma3P').value = cfg.ema3Period || 50;
  if ($('csEma1Color')) $('csEma1Color').value = normalizeHexColor(cfg.ema1Color, '#14b8a6');
  if ($('csEma2Color')) $('csEma2Color').value = normalizeHexColor(cfg.ema2Color, '#f59e0b');
  if ($('csEma3Color')) $('csEma3Color').value = normalizeHexColor(cfg.ema3Color, '#94a3b8');
  if ($('csStPeriod')) $('csStPeriod').value = cfg.stPeriod || 10;
  if ($('csStMult')) $('csStMult').value = cfg.stMult || 3.0;
  if ($('csShowBb')) $('csShowBb').checked = Boolean(cfg.showBb);
  if ($('csBbPeriod')) $('csBbPeriod').value = cfg.bbPeriod || 20;
  if ($('csBbStd')) $('csBbStd').value = cfg.bbStd || 2.0;
  if ($('csBbColor')) $('csBbColor').value = normalizeHexColor(cfg.bbColor, '#a855f7');
  if ($('csShowVpvr')) $('csShowVpvr').checked = Boolean(cfg.showVpvr);
  if ($('csVpvrBins')) $('csVpvrBins').value = cfg.vpvrBins || 18;
  if ($('csVpvrWidth')) $('csVpvrWidth').value = cfg.vpvrWidthPct || 18;
  if ($('csPocColor')) $('csPocColor').value = normalizeHexColor(cfg.pocColor, '#eab308');
  if ($('csShowOrb')) $('csShowOrb').checked = Boolean(cfg.showOrb);
  if ($('csOrbColor')) $('csOrbColor').value = normalizeHexColor(cfg.orbColor, '#06b6d4');

  if ($('csTextSelectMode')) $('csTextSelectMode').checked = Boolean(cfg.textSelectMode);
  if ($('csShowIndTags')) $('csShowIndTags').checked = cfg.showIndTags !== false;
  const fsPct = Math.round((cfg.fontScale || 1) * 100);
  if ($('csFontScale')) { $('csFontScale').value = fsPct; if ($('valCsFontScale')) $('valCsFontScale').textContent = `${fsPct}%`; }
  const bOp = Math.round((cfg.badgeOpacity ?? 0.94) * 100);
  if ($('csBadgeOpacity')) { $('csBadgeOpacity').value = bOp; if ($('valCsBadgeOp')) $('valCsBadgeOp').textContent = `${bOp}%`; }
  if ($('csCalloutMode')) $('csCalloutMode').value = cfg.calloutMode || 'auto';

  if ($('csGridMode')) $('csGridMode').value = cfg.gridMode || 'both';
  if ($('csCrosshairStyle')) $('csCrosshairStyle').value = cfg.crosshairStyle || 'dashed';
  const gOp = Math.round((cfg.gridOpacity ?? 0.45) * 100);
  if ($('csGridOpacity')) { $('csGridOpacity').value = gOp; if ($('valCsGridOp')) $('valCsGridOp').textContent = `${gOp}%`; }
  const wmOp = Math.round((cfg.watermarkOpacity ?? 0.055) * 100);
  if ($('csWatermarkOpacity')) { $('csWatermarkOpacity').value = wmOp; if ($('valCsWmOp')) $('valCsWmOp').textContent = `${wmOp}%`; }
  if ($('csShowWatermark')) $('csShowWatermark').checked = cfg.showWatermark !== false;
  if ($('csShowSessBreaks')) $('csShowSessBreaks').checked = cfg.showSessionBreaks !== false;

  if ($('chkBb')) $('chkBb').checked = Boolean(cfg.showBb);
  if ($('chkVpvr')) $('chkVpvr').checked = Boolean(cfg.showVpvr);
  if ($('chkOrb')) $('chkOrb').checked = Boolean(cfg.showOrb);
}

function openChartSettingsModalWeb() {
  syncChartSettingsModalUiWeb();
  if ($('chartSettingsModal')) $('chartSettingsModal').classList.remove('hidden');
}
function closeChartSettingsModalWeb() {
  if ($('chartSettingsModal')) $('chartSettingsModal').classList.add('hidden');
}
if ($('btnChartSettings')) $('btnChartSettings').addEventListener('click', openChartSettingsModalWeb);
if ($('btnCloseChartSettings')) $('btnCloseChartSettings').addEventListener('click', closeChartSettingsModalWeb);
if ($('btnDoneChartSettings')) $('btnDoneChartSettings').addEventListener('click', closeChartSettingsModalWeb);
if ($('chartSettingsModal')) $('chartSettingsModal').addEventListener('click', (e) => { if (e.target === $('chartSettingsModal')) closeChartSettingsModalWeb(); });

document.querySelectorAll('[data-cs-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const t = btn.dataset.csTab;
    document.querySelectorAll('[data-cs-tab]').forEach(x => x.classList.toggle('active', x.dataset.csTab === t));
    ['candles', 'indicators', 'labels', 'canvas'].forEach(p => {
      const el = $(`csPane-${p}`);
      if (el) el.classList.toggle('hidden', p !== t);
    });
  });
});

function applyCfgPatchWeb(mutator) {
  const cfg = ensureChartCfg(ui);
  mutator(cfg);
  saveChartCfgWeb();
  if ($('chkBb')) $('chkBb').checked = Boolean(cfg.showBb);
  if ($('chkVpvr')) $('chkVpvr').checked = Boolean(cfg.showVpvr);
  if ($('chkOrb')) $('chkOrb').checked = Boolean(cfg.showOrb);
  redrawCharts();
  drawAtmTwins();
  updateToolUi();
}

if ($('csScaleMode')) $('csScaleMode').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.scaleMode = e.target.value; }));
if ($('csChartStyleMirror')) $('csChartStyleMirror').addEventListener('change', (e) => {
  ui.chartStyle = e.target.value;
  if ($('selChartStyle')) $('selChartStyle').value = ui.chartStyle;
  redrawCharts();
  if (ui.latestData) renderHeader(ui.latestData);
});
if ($('csUpColor')) $('csUpColor').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.upColor = e.target.value; }));
if ($('csDownColor')) $('csDownColor').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.downColor = e.target.value; }));
if ($('btnCsResetColors')) $('btnCsResetColors').addEventListener('click', () => {
  applyCfgPatchWeb(c => { c.upColor = ''; c.downColor = ''; });
  syncChartSettingsModalUiWeb();
});
if ($('csBodyWidth')) $('csBodyWidth').addEventListener('input', (e) => {
  const v = Number(e.target.value) || 66;
  if ($('valCsBodyW')) $('valCsBodyW').textContent = `${v}%`;
  applyCfgPatchWeb(c => { c.bodyWidthPct = v; });
});
if ($('csRightMargin')) $('csRightMargin').addEventListener('input', (e) => {
  const v = Number(e.target.value) || 4;
  if ($('valCsRightM')) $('valCsRightM').textContent = `${v} bars`;
  applyCfgPatchWeb(c => { c.rightMarginBars = v; });
});
if ($('csShowWicks')) $('csShowWicks').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showWicks = e.target.checked; }));
if ($('csShowBorders')) $('csShowBorders').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showBorders = e.target.checked; }));

if ($('csVwapBand')) $('csVwapBand').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.vwapBandMult = Number(e.target.value); }));
if ($('csVwapColor')) $('csVwapColor').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.vwapColor = e.target.value; delete c.lineStyles['ind:vwap']; }));
if ($('csEma1P')) $('csEma1P').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.ema1Period = Math.max(2, Math.min(200, Number(e.target.value) || 9)); }));
if ($('csEma2P')) $('csEma2P').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.ema2Period = Math.max(2, Math.min(200, Number(e.target.value) || 21)); }));
if ($('csEma3P')) $('csEma3P').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.ema3Period = Math.max(3, Math.min(250, Number(e.target.value) || 50)); }));
if ($('csEma1Color')) $('csEma1Color').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.ema1Color = e.target.value; delete c.lineStyles['ind:ema1']; }));
if ($('csEma2Color')) $('csEma2Color').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.ema2Color = e.target.value; delete c.lineStyles['ind:ema2']; }));
if ($('csEma3Color')) $('csEma3Color').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.ema3Color = e.target.value; delete c.lineStyles['ind:ema3']; }));
if ($('csStPeriod')) $('csStPeriod').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.stPeriod = Math.max(2, Math.min(50, Number(e.target.value) || 10)); }));
if ($('csStMult')) $('csStMult').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.stMult = Math.max(0.5, Math.min(8, Number(e.target.value) || 3)); }));
if ($('csShowBb')) $('csShowBb').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showBb = e.target.checked; }));
if ($('csBbPeriod')) $('csBbPeriod').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.bbPeriod = Math.max(5, Math.min(100, Number(e.target.value) || 20)); }));
if ($('csBbStd')) $('csBbStd').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.bbStd = Math.max(0.5, Math.min(4, Number(e.target.value) || 2)); }));
if ($('csBbColor')) $('csBbColor').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.bbColor = e.target.value; delete c.lineStyles['ind:bb']; }));
if ($('csShowVpvr')) $('csShowVpvr').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showVpvr = e.target.checked; }));
if ($('csVpvrBins')) $('csVpvrBins').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.vpvrBins = Math.max(6, Math.min(40, Number(e.target.value) || 18)); }));
if ($('csVpvrWidth')) $('csVpvrWidth').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.vpvrWidthPct = Math.max(8, Math.min(35, Number(e.target.value) || 18)); }));
if ($('csPocColor')) $('csPocColor').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.pocColor = e.target.value; delete c.lineStyles['ind:poc']; }));
if ($('csShowOrb')) $('csShowOrb').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showOrb = e.target.checked; }));
if ($('csOrbColor')) $('csOrbColor').addEventListener('input', (e) => applyCfgPatchWeb(c => { c.orbColor = e.target.value; delete c.lineStyles['ind:orb']; }));

if ($('csTextSelectMode')) $('csTextSelectMode').addEventListener('change', (e) => setTextSelectModeWeb(e.target.checked));
if ($('csShowIndTags')) $('csShowIndTags').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showIndTags = e.target.checked; }));
if ($('csFontScale')) $('csFontScale').addEventListener('input', (e) => {
  const v = Number(e.target.value) || 100;
  if ($('valCsFontScale')) $('valCsFontScale').textContent = `${v}%`;
  applyCfgPatchWeb(c => { c.fontScale = v / 100; });
});
if ($('csBadgeOpacity')) $('csBadgeOpacity').addEventListener('input', (e) => {
  const v = Number(e.target.value) || 94;
  if ($('valCsBadgeOp')) $('valCsBadgeOp').textContent = `${v}%`;
  applyCfgPatchWeb(c => { c.badgeOpacity = v / 100; });
});
if ($('csCalloutMode')) $('csCalloutMode').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.calloutMode = e.target.value; }));
if ($('btnCsRestoreHidden')) $('btnCsRestoreHidden').addEventListener('click', () => {
  applyCfgPatchWeb(c => { c.hiddenItems = {}; c.labelOffsets = {}; c.labelStyles = {}; c.lineStyles = {}; });
  showToast('↺ Restored all moved, customized & hidden chart labels/lines', 'ok');
});

if ($('csGridMode')) $('csGridMode').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.gridMode = e.target.value; }));
if ($('csCrosshairStyle')) $('csCrosshairStyle').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.crosshairStyle = e.target.value; }));
if ($('csGridOpacity')) $('csGridOpacity').addEventListener('input', (e) => {
  const v = Number(e.target.value) || 45;
  if ($('valCsGridOp')) $('valCsGridOp').textContent = `${v}%`;
  applyCfgPatchWeb(c => { c.gridOpacity = v / 100; });
});
if ($('csWatermarkOpacity')) $('csWatermarkOpacity').addEventListener('input', (e) => {
  const v = Number(e.target.value) || 6;
  if ($('valCsWmOp')) $('valCsWmOp').textContent = `${v}%`;
  applyCfgPatchWeb(c => { c.watermarkOpacity = v / 100; });
});
if ($('csShowWatermark')) $('csShowWatermark').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showWatermark = e.target.checked; }));
if ($('csShowSessBreaks')) $('csShowSessBreaks').addEventListener('change', (e) => applyCfgPatchWeb(c => { c.showSessionBreaks = e.target.checked; }));

if ($('btnResetChartCfg')) $('btnResetChartCfg').addEventListener('click', () => {
  ui.chartCfg = makeDefaultChartCfg();
  saveChartCfgWeb();
  syncChartSettingsModalUiWeb();
  selectChartObjWeb('main', null, false);
  redrawCharts();
  drawAtmTwins();
  updateToolUi();
  showToast('↺ Reset all chart & indicator settings to defaults', 'ok');
});
syncChartSettingsModalUiWeb();

fetchSnapshot().then(renderAll).catch(() => {});
connectLiveStream(
  (data) => renderAll(data),
  (status) => {
    const el = $('streamStatus');
    el.textContent = status === 'live' ? 'SSE Live Feed: Connected' : status === 'reconnecting' ? 'SSE Stream: Reconnecting...' : 'SSE Stream: Connecting...';
    $('liveDot').classList.toggle('offline', status === 'reconnecting');
  }
);
})();
