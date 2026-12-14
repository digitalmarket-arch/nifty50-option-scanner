import { twinView, twinEndIndex, drawTwinAnnotations } from './twin-navigation.js';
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

export const TF_OPTIONS = [1, 3, 5, 15, 30, 60];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function fmtTf(tf) {
  const n = Number(tf) || 5;
  return n === 60 ? '1h' : `${n}m`;
}

export function fmtDateShort(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return String(iso || '');
  return `${m[3]} ${MONTHS_SHORT[Number(m[2]) - 1] || 'Dec'}`;
}

export function fmtDateFull(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return String(iso || '');
  return `${m[3]} ${MONTHS_SHORT[Number(m[2]) - 1] || 'Dec'} ${m[1]}`;
}

export function fmtDateDow(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return String(iso || '');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return `${DOW_SHORT[d.getUTCDay()]}, ${fmtDateFull(iso)}`;
}

export function hhmmToMins(ts) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(ts || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
}

export function nseBucketHHMM(mins, tfMin) {
  const tf = Math.max(1, Number(tfMin) || 5);
  const openM = 9 * 60 + 15;
  const b = mins >= openM ? openM + Math.floor((mins - openM) / tf) * tf : Math.floor(Math.max(0, mins) / tf) * tf;
  return `${String(Math.floor(b / 60) % 24).padStart(2, '0')}:${String(b % 60).padStart(2, '0')}`;
}

export function getChartTf(data, ui, target) {
  const baseTf = Number((data && data.timeframe_min) || 5);
  if (!ui || ui.syncTf !== false) return baseTf;
  return Number(ui.chartTfs && ui.chartTfs[target]) || baseTf;
}

export function countdownForTf(data, tfMin) {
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

export const CHART_CFG_STORAGE_KEY = 'nifty_chart_cfg_v1';

export function makeDefaultChartCfg() {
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

export function ensureChartCfg(ui) {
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

export function calcBollingerBands(closes, period = 20, mult = 2.0) {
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

export function calcVolumeProfile(candles, startIdx, endIdx, bins = 18) {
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

export function calcSessionOrb(candles) {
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

export function hitTestChartScene(scene, px, py) {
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

export function syncDomTextLayer(layerEl, scene, ui, chartKey = 'main') {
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

export function getSpotSeriesForTf(data, tfMin) {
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

export function computeIvSeries(candles, meta, optSpec = null, data = null) {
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

export function getOptionSpecForTf(data, key, tfMin) {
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

export function findBarIdxForHover(candles, ui, tfMin) {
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

export function toHeikinAshi(candles) {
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
export function getChartViewport(canvas, data, ui) {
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
export function analyzeSmartMoneyAndPsych(candles, opts = {}) {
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

export function drawMainChart(canvas, data, ui) {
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

export function drawSubChart(canvas, data, ui) {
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

export function drawOiWallChart(canvas, data, ui = {}) {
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

export function drawBacktestEquityChart(canvas, bt, ui = {}) {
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
export const TWIN_BARS_MIN = 12;
export const TWIN_BARS_MAX = 150;
export const TWIN_BARS_DEFAULT = 42;

export function ensureTwinView(ui, key) {
  return twinView(ui || {}, key);
}

export function getTwinViewport(canvas, data, ui, key) {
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

export function drawAtmTwinChart(canvas, data, ui, key) {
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
