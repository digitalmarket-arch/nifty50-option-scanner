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

function calcSupertrendSimple(candles, mult = 3.0) {
  const st = [], dirs = [];
  let prevUpper = 0, prevLower = 0, dir = 1, atr = 25;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i], pc = i > 0 ? candles[i - 1].close : c.open;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    atr = i === 0 ? Math.max(tr, 8) : (atr * 9 + tr) / 10;
    const hl2 = (c.high + c.low) / 2;
    let up = hl2 + mult * atr, dn = hl2 - mult * atr;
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
  const meta = candles.map((c, i) => {
    const sg = sigByBucket[`${c.date || sDate}|${c.timestamp}`];
    const r = rsiArr[i] || 50, sdir = stObj.dirs[i] || 1, vw = vwap[i] || c.close;
    const sc = sg ? sg.score : (i === candles.length - 1 && Number.isFinite(ev.composite_score) ? ev.composite_score : Math.max(-95, Math.min(95, (r - 50) * 1.4 + (c.close >= vw ? 14 : -14) + (sdir === 1 ? 15 : -15))));
    return {
      vwap: vw, supertrend: stObj.st[i] || c.close, supertrend_dir: sdir,
      score: Number(sc.toFixed(1)), rsi: r, adx: 20 + Math.min(35, Math.abs(r - 50) * 0.9),
      net_oi_l: Number((sc * 0.4).toFixed(1)), signal: sg ? sg.signal : null, option_prices: sg ? sg.option_prices : null,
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
  const vol0 = Math.max(Number(leg.iv || 15) / 100, 0.04);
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

  const cs = [];
  let prevDate = '', prevMins = -1;
  for (let idx = 0; idx < spotCs.length; idx++) {
    const c = spotCs[idx];
    const cDate = c.date || sDate;
    const curMins = hhmmToMins(c.timestamp);
    const sameSess = cs.length > 0 && (!prevDate || cDate === prevDate) && (prevMins < 0 || curMins >= prevMins);
    const uO = Math.max(1, c.open + uShift), uC = Math.max(1, c.close + uShift);
    const uH = Math.max(1, c.high + uShift), uL = Math.max(1, c.low + uShift);
    const po = Math.max(0.05, bsPriceJs(uO, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const pc = Math.max(0.05, bsPriceJs(uC, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const ph = Math.max(0.05, bsPriceJs(baseSpec.option_type === 'CE' ? uH : uL, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const pl = Math.max(0.05, bsPriceJs(baseSpec.option_type === 'CE' ? uL : uH, baseSpec.strike, tY, effVol, baseSpec.option_type) + remAdj);
    const o = sameSess ? cs[cs.length - 1].close : Number(po.toFixed(2));
    const cl = idx === spotCs.length - 1 ? Number(targetLtp.toFixed(2)) : Number(pc.toFixed(2));
    cs.push({
      date: cDate,
      timestamp: c.timestamp,
      open: o,
      high: Number(Math.max(o, cl, ph).toFixed(2)),
      low: Number(Math.max(0.05, Math.min(o, cl, pl)).toFixed(2)),
      close: cl,
      volume: Math.round((c.volume || 0) * (baseSpec.moneyness === 'ATM' ? 0.45 : 0.28)),
    });
    prevDate = cDate;
    if (curMins >= 0) prevMins = curMins;
  }
  return { ...baseSpec, candles: cs };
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
  const padR = 78;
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
  const rightPadBars = panOffset === 0 ? 4 : 0;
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
  const minP = isOptionChart ? Math.max(0.5, mid - halfSpan) : (mid - halfSpan);
  const maxP = Math.max(minP + (isOptionChart ? 2 : 10), mid + halfSpan);

  const xOfBar = (absIdx) => padL + ((absIdx - startIdx + 0.5) / totalSlots) * plotW;
  const yOf = (price) => padT + ((maxP - price) / Math.max(maxP - minP, 1e-6)) * plotH;
  const barFromX = (px) => startIdx + ((px - padL) / Math.max(plotW, 1)) * totalSlots - 0.5;
  const priceFromY = (py) => maxP - ((py - padT) / Math.max(plotH, 1)) * (maxP - minP);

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
    minP, maxP, baseMin, baseMax, tfMin: mainTf, barMeta: meta,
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
  const baseClr = isUp ? col.accent : col.bear;

  ctx.save();
  ctx.fillStyle = baseClr;
  ctx.globalAlpha = 0.17;
  ctx.fillRect(rx, ry, rw, rh);
  ctx.globalAlpha = 0.9;
  ctx.strokeStyle = baseClr;
  ctx.lineWidth = 1.4;
  ctx.strokeRect(rx, ry, rw, rh);

  // Center cross arrows
  const midX = rx + rw / 2;
  const midY = ry + rh / 2;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(rx, midY); ctx.lineTo(rx + rw, midY);
  ctx.moveTo(midX, ry); ctx.lineTo(midX, ry + rh);
  ctx.stroke();
  ctx.setLineDash([]);

  // Floating info card
  const pfx = vp.isOptionChart ? '₹' : '';
  const l1 = `${diff >= 0 ? '+' : ''}${pfx}${diff.toFixed(1)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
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
}

function drawUserDrawings(ctx, vp, col, drawings, draft, tfMin) {
  const all = [...(drawings || [])];
  if (draft) all.push(draft);
  if (!all.length) return;

  const axisTags = [];

  ctx.save();
  ctx.beginPath();
  ctx.rect(vp.padL, vp.padT, vp.plotW, vp.plotH);
  ctx.clip();

  for (const d of all) {
    if (d.type === 'hline') {
      const y = vp.yOf(d.price);
      ctx.save();
      ctx.strokeStyle = col.warn;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(vp.padL, y);
      ctx.lineTo(vp.w - vp.padR, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = col.warn;
      ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`S/R ${formatAxisPrice(d.price, vp.isOptionChart)}`, vp.padL + 8, y - 5);
      ctx.restore();
      axisTags.push({ y, text: formatAxisPrice(d.price, vp.isOptionChart), bg: '#c47600', fg: '#ffffff' });
    } else if (d.type === 'trendline') {
      const x1 = vp.xOfBar(d.p1.idx);
      const y1 = vp.yOf(d.p1.price);
      const x2 = vp.xOfBar(d.p2.idx);
      const y2 = vp.yOf(d.p2.price);
      ctx.save();
      ctx.strokeStyle = col.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      for (const [px, py] of [[x1, y1], [x2, y2]]) {
        ctx.fillStyle = col.surface;
        ctx.strokeStyle = col.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(px, py, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      const diff = d.p2.price - d.p1.price;
      const pct = (diff / Math.max(Math.abs(d.p1.price), 0.1)) * 100;
      const lbl = `${diff >= 0 ? '+' : ''}${vp.isOptionChart ? '₹' : ''}${diff.toFixed(1)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
      ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      const lw = ctx.measureText(lbl).width + 12;
      const lx = Math.max(vp.padL + 4, Math.min(vp.w - vp.padR - lw - 4, x2 + 8));
      const ly = Math.max(vp.padT + 16, Math.min(vp.h - vp.padB - 8, y2 - 8));
      ctx.fillStyle = col.surface;
      ctx.strokeStyle = col.accent;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(lx, ly - 14, lw, 18, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = col.fg;
      ctx.textAlign = 'left';
      ctx.fillText(lbl, lx + 6, ly - 1);
      ctx.restore();
    } else if (d.type === 'fib') {
      const x1 = vp.xOfBar(d.p1.idx);
      const x2 = vp.xOfBar(d.p2.idx);
      const lx = Math.min(x1, x2);
      const rx = Math.max(x1, x2, lx + 70);
      const p1 = d.p1.price;
      const p2 = d.p2.price;
      const span = p2 - p1;

      const levels = [
        { r: 0, clr: col.muted },
        { r: 0.236, clr: col.bear },
        { r: 0.382, clr: col.warn },
        { r: 0.5, clr: col.bull },
        { r: 0.618, clr: col.teal },
        { r: 0.786, clr: col.accent },
        { r: 1.0, clr: col.muted },
      ];

      ctx.save();
      // Golden Pocket highlight (0.5 - 0.618)
      const y50 = vp.yOf(p2 - span * 0.5);
      const y618 = vp.yOf(p2 - span * 0.618);
      ctx.fillStyle = col.warn;
      ctx.globalAlpha = 0.14;
      ctx.fillRect(lx, Math.min(y50, y618), rx - lx, Math.abs(y618 - y50));

      // Secondary zone tint (0.382 - 0.5)
      const y382 = vp.yOf(p2 - span * 0.382);
      ctx.fillStyle = col.bull;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(lx, Math.min(y382, y50), rx - lx, Math.abs(y50 - y382));
      ctx.globalAlpha = 1;

      // Diagonal swing connector
      ctx.strokeStyle = col.muted;
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x1, vp.yOf(p1));
      ctx.lineTo(x2, vp.yOf(p2));
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      for (const lv of levels) {
        const pr = p2 - span * lv.r;
        const y = vp.yOf(pr);
        ctx.strokeStyle = lv.clr;
        ctx.lineWidth = (lv.r === 0.5 || lv.r === 0.618) ? 1.6 : 1.1;
        ctx.beginPath();
        ctx.moveTo(lx, y);
        ctx.lineTo(rx, y);
        ctx.stroke();

        ctx.fillStyle = lv.clr;
        ctx.textAlign = 'left';
        const tag = lv.r === 0.618 ? `0.618★ (${formatAxisPrice(pr, vp.isOptionChart)})` : `${lv.r.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} (${formatAxisPrice(pr, vp.isOptionChart)})`;
        ctx.fillText(tag, lx + 4, y - 3);
      }
      ctx.restore();
    } else if (d.type === 'measure') {
      drawMeasureOverlay(ctx, vp, col, d, tfMin);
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
      // Profit zone
      ctx.fillStyle = col.bull;
      ctx.globalAlpha = 0.18;
      ctx.fillRect(x1, Math.min(yEnt, yTgt), bw, Math.abs(yTgt - yEnt));
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = col.bull;
      ctx.lineWidth = 1.4;
      ctx.strokeRect(x1, Math.min(yEnt, yTgt), bw, Math.abs(yTgt - yEnt));

      // Loss zone
      ctx.fillStyle = col.bear;
      ctx.globalAlpha = 0.18;
      ctx.fillRect(x1, Math.min(yEnt, ySl), bw, Math.abs(ySl - yEnt));
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = col.bear;
      ctx.lineWidth = 1.4;
      ctx.strokeRect(x1, Math.min(yEnt, ySl), bw, Math.abs(ySl - yEnt));

      // Entry midline
      ctx.strokeStyle = col.fg;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x1, yEnt);
      ctx.lineTo(x2, yEnt);
      ctx.stroke();

      // Badges
      ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.fillStyle = col.bull;
      ctx.fillText(`TGT ${formatAxisPrice(d.target, vp.isOptionChart)} (+₹${rewRs.toLocaleString('en-IN')}/L)`, x1 + 6, isLong ? Math.min(yTgt, yEnt) + 14 : Math.max(yTgt, yEnt) - 5);

      ctx.fillStyle = col.bear;
      ctx.fillText(`SL ${formatAxisPrice(d.sl, vp.isOptionChart)} (-₹${rskRs.toLocaleString('en-IN')}/L)`, x1 + 6, isLong ? Math.max(ySl, yEnt) - 5 : Math.min(ySl, yEnt) + 14);

      const midLbl = `${isLong ? 'LONG' : 'SHORT'} R:R 1:${rr.toFixed(1)}`;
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
    }
  }

  ctx.restore();

  for (const t of axisTags) {
    // Only tag levels that are actually inside the visible price range (no misleading edge-clamped pills)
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

function drawSmartMoneyZones(ctx, vp, col, sm, filter) {
  if (!sm) return;
  const { padL, padR, w, startIdx, endIdx, xOfBar, yOf, isOptionChart } = vp;
  const barHalf = Math.max(3, (vp.plotW / vp.totalSlots) * 0.42);
  const pFmt = (v) => isOptionChart ? `₹${Number(v).toFixed(1)}` : Math.round(v).toLocaleString('en-IN');

  if (filter === 'all' || filter === 'bulk') {
    const visObs = sm.orderBlocks.filter(ob => ob.endIdx >= startIdx && ob.startIdx < endIdx && !ob.mitigated).slice(-3);
    for (const ob of visObs) {
      const x1 = xOfBar(Math.max(startIdx, ob.startIdx)) - barHalf;
      const x2 = ob.endIdx >= endIdx - 1 ? (w - padR - 2) : (xOfBar(Math.min(endIdx - 1, ob.endIdx)) + barHalf);
      if (x2 <= x1 + 6) continue;
      const yT = yOf(ob.top), yB = yOf(ob.bot);
      const boxH = Math.max(3, yB - yT);
      const clr = ob.kind === 'DEMAND' ? col.bull : col.bear;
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
      ctx.globalAlpha = 0.85;
      ctx.font = '700 9.5px ui-monospace, monospace';
      ctx.fillStyle = clr;
      ctx.textAlign = 'right';
      ctx.fillText(ob.kind === 'DEMAND' ? `🐋 DEMAND ${pFmt(ob.bot)}–${pFmt(ob.top)}` : `🐋 SUPPLY ${pFmt(ob.bot)}–${pFmt(ob.top)}`, x2 - 4, ob.kind === 'DEMAND' ? yB - 3 : yT + 10);
      ctx.restore();
    }
  }

  if (filter === 'all' || filter === 'traps') {
    const visFvgs = sm.fvgs.filter(g => g.endIdx >= startIdx && g.startIdx < endIdx).slice(-2);
    for (const g of visFvgs) {
      const x1 = xOfBar(Math.max(startIdx, g.startIdx));
      const x2 = w - padR - 2;
      if (x2 <= x1 + 8) continue;
      const yT = yOf(g.top), yB = yOf(g.bot);
      ctx.save();
      ctx.fillStyle = '#06b6d4';
      ctx.globalAlpha = 0.08;
      ctx.fillRect(x1, yT, x2 - x1, Math.max(2, yB - yT));
      ctx.globalAlpha = 0.65;
      ctx.fillStyle = '#06b6d4';
      ctx.font = '700 9px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(g.kind === 'BULL_FVG' ? '⚡ BULL FVG' : '⚡ BEAR FVG', x2 - 4, (yT + yB) / 2 + 3);
      ctx.restore();
    }
  }

  if (filter === 'all' || filter === 'consolidation') {
    for (const z of sm.consolidationZones) {
      if (z.endIdx < startIdx || z.startIdx >= endIdx) continue;
      const x1 = Math.max(padL + 1, xOfBar(Math.max(startIdx, z.startIdx)) - barHalf);
      const x2 = Math.min(w - padR - 2, xOfBar(Math.min(endIdx - 1, z.endIdx)) + barHalf);
      if (x2 <= x1 + 8) continue;
      const yT = yOf(z.high), yB = yOf(z.low);
      const bdrClr = z.status === 'BREAKOUT_UP' ? col.bull : z.status === 'BREAKDOWN_DN' ? col.bear : '#f59e0b';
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
      ctx.font = '700 9.5px ui-monospace, monospace';
      const txt = (x2 - x1) > 205 ? z.label : z.shortLabel;
      const fullTw = ctx.measureText(txt).width + 10;
      if (w - padR - 4 - x1 >= fullTw) {
        const hy = Math.max(vp.padT + 2, yT - 15);
        ctx.globalAlpha = 0.94;
        ctx.fillStyle = col.surface;
        ctx.beginPath(); ctx.roundRect(x1, hy, fullTw, 14, 3); ctx.fill();
        ctx.strokeStyle = bdrClr; ctx.lineWidth = 1; ctx.stroke();
        ctx.fillStyle = bdrClr;
        ctx.textAlign = 'left';
        ctx.fillText(txt, x1 + 5, hy + 10);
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

function drawSmartMoneyCallouts(ctx, vp, col, sm, placedBoxes, boxHits, plotTop, plotBottom, filter) {
  if (!sm || !sm.events.length) return;
  const { padL, padR, w, startIdx, endIdx, displayCandles, xOfBar, yOf } = vp;
  const visEvents = sm.events
    .filter(ev => ev.idx >= startIdx && ev.idx < endIdx && (filter === 'all' || ev.category === filter))
    .sort((a, b) => (a.priority - b.priority) || (b.idx - a.idx))
    .slice(0, filter === 'all' ? 10 : 14);

  for (const ev of visEvents) {
    const c = displayCandles[ev.idx];
    if (!c) continue;
    const x = xOfBar(ev.idx);
    const below = ev.side === 'bull';
    const anchorY = below ? yOf(c.low) + 9 : yOf(c.high) - 9;

    ctx.save();
    const variants = [];
    ctx.font = '700 10px sans-serif';
    const w1 = ctx.measureText(ev.line1).width;
    ctx.font = '600 9.5px ui-monospace, monospace';
    const w2 = ev.line2 ? ctx.measureText(ev.line2).width : 0;
    if (filter !== 'all' || ev.priority <= 2) {
      variants.push({ t1: ev.line1, t2: ev.line2, bw: Math.max(w1, w2) + 12, bh: ev.line2 ? 27 : 17 });
    }
    ctx.font = '700 10px sans-serif';
    variants.push({ t1: ev.short1, t2: '', bw: ctx.measureText(ev.short1).width + 10, bh: 16 });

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
      placedBoxes.push({ x: fit.bx, y: fit.by, w: fit.bw, h: fit.bh });
      const tipY = below ? yOf(c.low) + 3 : yOf(c.high) - 3;
      const joinY = below ? fit.by : fit.by + fit.bh;
      const legX = Math.max(fit.bx + 4, Math.min(fit.bx + fit.bw - 4, x));
      ctx.strokeStyle = ev.badgeBg;
      ctx.lineWidth = 1.1;
      ctx.globalAlpha = 0.82;
      ctx.beginPath(); ctx.moveTo(x, tipY); ctx.lineTo(legX, joinY); ctx.stroke();
      ctx.globalAlpha = 0.93;
      ctx.fillStyle = ev.badgeBg;
      ctx.beginPath(); ctx.roundRect(fit.bx, fit.by, fit.bw, fit.bh, 4); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = '700 10px sans-serif';
      ctx.fillText(fit.t1, fit.bx + fit.bw / 2, fit.by + (fit.t2 ? 11 : fit.bh / 2 + 3.5));
      if (fit.t2) {
        ctx.fillStyle = 'rgba(255,255,255,0.88)';
        ctx.font = '600 9.5px ui-monospace, monospace';
        ctx.fillText(fit.t2, fit.bx + fit.bw / 2, fit.by + 22.5);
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
  const vp = getChartViewport(canvas, data, ui);
  if (!vp) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const {
    padL, padR, padT, padB, plotW, plotH,
    startIdx, endIdx, minP, maxP, totalSlots,
    isOptionChart, optSpec, rawCandles, displayCandles, meta,
    xOfBar, yOf,
  } = vp;
  const ev = data.evaluation || {};

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle right Y-axis & bottom time-axis separator chrome (TradingView style)
  ctx.strokeStyle = col.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(w - padR + 0.5, 0); ctx.lineTo(w - padR + 0.5, h);
  ctx.moveTo(0, h - padB + 0.5); ctx.lineTo(w, h - padB + 0.5);
  ctx.stroke();

  // Horizontal Price Grid & Right Price Axis Labels
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = col.muted;
  ctx.textAlign = 'left';
  for (let g = 0; g <= 5; g++) {
    const p = minP + (g / 5) * (maxP - minP);
    const y = Math.round(yOf(p)) + 0.5;
    ctx.strokeStyle = col.border;
    ctx.globalAlpha = 0.55;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillText(formatGridPrice(p, isOptionChart), w - padR + 6, y + 4);
  }

  // Session Date Break Lines + Bottom Date & Time Axis
  const visibleCount = endIdx - startIdx;
  const stepT = Math.max(1, Math.floor(visibleCount / 6));
  const dateBreaks = new Set();
  for (let i = startIdx + 1; i < endIdx; i++) {
    const curD = rawCandles[i].date, prevD = rawCandles[i - 1].date;
    if ((curD && prevD && curD !== prevD) || hhmmToMins(rawCandles[i].timestamp) < hhmmToMins(rawCandles[i - 1].timestamp)) {
      dateBreaks.add(i);
      const bx = Math.round(xOfBar(i)) + 0.5;
      ctx.save(); ctx.strokeStyle = col.accent; ctx.globalAlpha = 0.42; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(bx, padT); ctx.lineTo(bx, h - padB); ctx.stroke(); ctx.restore();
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
    if (!isBrk) {
      ctx.strokeStyle = col.border; ctx.globalAlpha = 0.35;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke(); ctx.globalAlpha = 1;
    }
    const showDate = (i === startIdx || isBrk) && rawCandles[i].date;
    const lbl = showDate ? `${fmtDateShort(rawCandles[i].date)} ${rawCandles[i].timestamp}` : rawCandles[i].timestamp;
    ctx.font = showDate ? '700 11px ui-monospace, SFMono-Regular, Menlo, monospace' : '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = showDate ? col.accent : col.muted;
    const hw = Math.ceil(ctx.measureText(lbl).width / 2) + 3;
    const cxClamp = Math.max(padL + hw, Math.min(w - padR - hw, x));
    if (cxClamp - hw < lastRightX + 8) continue;
    ctx.fillText(lbl, cxClamp, h - 10);
    lastRightX = cxClamp + hw;
  }

  // Indicators computed on real rawCandles so VWAP/EMA stay accurate even in Heikin-Ashi mode
  const closes = rawCandles.map(c => c.close);
  const ema9 = emaSeries(closes, 9);
  const ema21 = emaSeries(closes, 21);
  const ema50 = emaSeries(closes, 50);
  const { vwap, std } = vwapStdSeries(rawCandles, isOptionChart ? 4 : 12);
  const sm = analyzeSmartMoneyAndPsych(rawCandles, { isOpt: isOptionChart });
  ui.lastSmartMoney = sm;

  // Clip main plot area for overlays & price series
  ctx.save();
  ctx.beginPath();
  ctx.rect(padL, padT, plotW, plotH);
  ctx.clip();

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
      ctx.fillStyle = c.close >= c.open ? col.bull : col.bear;
      ctx.globalAlpha = 0.22;
      ctx.fillRect(xOfBar(i) - bw / 2, h - padB - vh, bw, vh);
    }
    ctx.globalAlpha = 1;
  }

  // Smart Money Background Zones (Consolidation Boxes, Demand/Supply Order Blocks, Swept Stops & FVGs)
  if (ui.showSmartMoney !== false) {
    drawSmartMoneyZones(ctx, vp, col, sm, ui.smartFilter || 'all');
  }

  // Option Mode: Horizontal SL / Target 1 / Target 2 Lines
  if (isOptionChart && optSpec) {
    const drawOptLvl = (price, label, color) => {
      if (price < minP || price > maxP) return;
      const y = yOf(price);
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = '600 11px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${label} ₹${price.toFixed(1)}`, w - padR - 6, y - 4);
      ctx.restore();
    };
    drawOptLvl(optSpec.sl, 'SL', col.bear);
    drawOptLvl(optSpec.t1, 'TARGET 1', col.bull);
    drawOptLvl(optSpec.t2, 'TARGET 2', col.teal);
  } else {
    // Spot Mode: CPR / PDH / PDL
    if (ui.showCpr) {
      const pivot = (data.pdh + data.pdl + data.prev_close) / 3;
      const drawRef = (price, label, color) => {
        if (price < minP || price > maxP) return;
        const y = yOf(price);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = color;
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(label, padL + 6, y - 4);
        ctx.restore();
      };
      drawRef(data.pdh, `PDH ${Math.round(data.pdh)}`, col.bear);
      drawRef(data.pdl, `PDL ${Math.round(data.pdl)}`, col.bull);
      drawRef(pivot, `Pivot ${Math.round(pivot)}`, col.warn);
    }

    // Spot Mode: OI Walls, Max Pain & Zero-Gamma Flip (collision-free labels)
    if (ui.showOiWalls && ev.max_ce_oi_strike) {
      const usedWallYs = [];
      const drawWall = (price, label, color) => {
        if (price < minP || price > maxP) return;
        const y = yOf(price);
        let textY = y - 4;
        for (let tries = 0; tries < 4; tries++) {
          if (!usedWallYs.some((uy) => Math.abs(uy - textY) < 13)) break;
          textY += 13;
        }
        usedWallYs.push(textY);
        ctx.save();
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '600 11px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(label, w - padR - 6, textY);
        ctx.restore();
      };
      if (ev.max_ce_oi_strike === ev.max_pe_oi_strike) {
        drawWall(ev.max_ce_oi_strike, `Max CE/PE OI Pin ${ev.max_ce_oi_strike}`, col.warn);
      } else {
        drawWall(ev.max_ce_oi_strike, `Max CE OI ${ev.max_ce_oi_strike}`, col.bear);
        drawWall(ev.max_pe_oi_strike, `Max PE OI ${ev.max_pe_oi_strike}`, col.bull);
      }
      if (ev.max_pain && ev.max_pain !== ev.max_ce_oi_strike && ev.max_pain !== ev.max_pe_oi_strike) {
        drawWall(ev.max_pain, `Max Pain ${ev.max_pain}`, col.warn);
      }
      if (ev.gamma_flip_strike && ev.gamma_flip_strike !== ev.max_ce_oi_strike && ev.gamma_flip_strike !== ev.max_pe_oi_strike) {
        drawWall(ev.gamma_flip_strike, `GEX Flip ${ev.gamma_flip_strike}`, col.accent);
      }
    }
  }

  // VWAP ±1σ
  if (ui.showVwap) {
    ctx.save();
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(vwap[i] + std[i]);
      i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    for (let i = endIdx - 1; i >= startIdx; i--) {
      ctx.lineTo(xOfBar(i), yOf(Math.max(0.5, vwap[i] - std[i])));
    }
    ctx.closePath();
    ctx.fillStyle = col.accent;
    ctx.globalAlpha = 0.08;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = col.accent;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(vwap[i]);
      i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // EMA 9 / 21 / 50
  if (ui.showEma) {
    const drawCurve = (arr, color, lw) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.beginPath();
      for (let i = startIdx; i < endIdx; i++) {
        const x = xOfBar(i), y = yOf(arr[i]);
        i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
    };
    drawCurve(ema9, col.teal, 1.25);
    drawCurve(ema21, col.warn, 1.25);
    if (!isOptionChart) drawCurve(ema50, col.muted, 1.1);
  }

  // SuperTrend (Spot Mode)
  if (!isOptionChart && ui.showSt) {
    ctx.lineWidth = 1.85;
    for (let i = startIdx + 1; i < endIdx; i++) {
      const m0 = meta[i - 1], m1 = meta[i];
      if (!m0 || !m1 || m0.supertrend_dir !== m1.supertrend_dir) continue;
      ctx.strokeStyle = m1.supertrend_dir === 1 ? col.bull : col.bear;
      ctx.beginPath();
      ctx.moveTo(xOfBar(i - 1), yOf(m0.supertrend));
      ctx.lineTo(xOfBar(i), yOf(m1.supertrend));
      ctx.stroke();
    }
  }

  // Price Series (4 TradingView Styles: Candles / Heikin-Ashi / Hollow / Area)
  const style = ui.chartStyle || 'candles';
  const cw = Math.max(3, Math.min(14, (plotW / totalSlots) * 0.66));

  if (style === 'area') {
    const firstX = xOfBar(startIdx);
    const lastX = xOfBar(endIdx - 1);
    const grad = ctx.createLinearGradient(0, padT, 0, h - padB);
    grad.addColorStop(0, 'rgba(59, 158, 255, 0.34)');
    grad.addColorStop(1, 'rgba(59, 158, 255, 0.02)');
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(displayCandles[i].close);
      i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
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
      i === startIdx ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Live terminal dot
    const lastC = displayCandles[endIdx - 1];
    ctx.fillStyle = col.accent;
    ctx.beginPath();
    ctx.arc(lastX, yOf(lastC.close), 4, 0, Math.PI * 2);
    ctx.fill();
  } else {
    for (let i = startIdx; i < endIdx; i++) {
      const c = displayCandles[i];
      const x = xOfBar(i);
      const wx = Math.round(x) + 0.5;
      const up = c.close >= c.open;
      const clr = up ? col.bull : col.bear;
      const yH = yOf(c.high), yL = yOf(c.low), yO = yOf(c.open), yC = yOf(c.close);
      const bodyTop = Math.min(yO, yC);
      const bodyH = Math.max(1.5, Math.abs(yC - yO));

      ctx.strokeStyle = clr;
      ctx.lineWidth = 1.25;
      if (style === 'hollow' && up) {
        ctx.beginPath();
        if (yH < bodyTop) { ctx.moveTo(wx, yH); ctx.lineTo(wx, bodyTop); }
        if (yL > bodyTop + bodyH) { ctx.moveTo(wx, bodyTop + bodyH); ctx.lineTo(wx, yL); }
        ctx.stroke();
        ctx.fillStyle = col.bg;
        ctx.fillRect(x - cw / 2, bodyTop, cw, bodyH);
        ctx.strokeStyle = clr;
        ctx.lineWidth = 1.4;
        ctx.strokeRect(x - cw / 2 + 0.5, bodyTop + 0.5, Math.max(1, cw - 1), Math.max(1, bodyH - 1));
      } else {
        ctx.beginPath();
        ctx.moveTo(wx, yH);
        ctx.lineTo(wx, yL);
        ctx.stroke();
        ctx.fillStyle = clr;
        ctx.fillRect(x - cw / 2, bodyTop, cw, bodyH);
      }
    }
  }

  // =========================================================================
  // ON-CHART SIGNAL MARKERS WITH CE / PE ITM · ATM · OTM PRICES (HIGH PRIORITY)
  // =========================================================================
  const placedBoxes = [];
  const boxHits = (bx, by, bw, bh) => placedBoxes.some((p) =>
    bx < p.x + p.w + 4 && bx + bw + 4 > p.x && by < p.y + p.h + 3 && by + bh + 3 > p.y);
  const plotTop = padT + 2;
  const plotBottom = h - padB - 4;

  // Newest signals first so the live-edge callout always gets the closest, full-detail slot
  const sigStart = ui.showSignals === false ? endIdx : startIdx;
  for (let i = endIdx - 1; i >= sigStart; i--) {
    const m = meta[i];
    if (!m || !m.signal) continue;
    const c = displayCandles[i];
    if (!c) continue;
    const x = xOfBar(i);
    const spotBull = m.signal === 'STRONG BUY' || m.signal === 'BUY';
    const isStrong = m.signal.startsWith('STRONG');

    let line1 = '';
    let line2 = '';
    let short1 = '';
    let placeBelow = true;
    let badgeBg = col.bull;

    if (isOptionChart && optSpec) {
      const isCe = optSpec.option_type === 'CE';
      const alignedBuy = (isCe && spotBull) || (!isCe && !spotBull);
      placeBelow = alignedBuy;
      badgeBg = alignedBuy ? (isStrong ? col.bull : col.teal) : (isStrong ? col.bear : '#c47600');
      const monTag = `${optSpec.moneyness} ${optSpec.strike} ${optSpec.option_type}`;
      line1 = alignedBuy
        ? `${isStrong ? 'STRONG BUY' : 'BUY'} ${optSpec.option_type} (${optSpec.moneyness})`
        : `EXIT / SELL ${optSpec.option_type}`;
      line2 = `${monTag} @ ₹${rawCandles[i].close.toFixed(1)}`;
      short1 = alignedBuy ? `${isStrong ? 'S.BUY' : 'BUY'} ₹${rawCandles[i].close.toFixed(0)}` : `EXIT ₹${rawCandles[i].close.toFixed(0)}`;
    } else {
      placeBelow = spotBull;
      badgeBg = m.signal === 'STRONG BUY' ? col.bull : m.signal === 'BUY' ? col.teal : m.signal === 'STRONG SELL' ? col.bear : '#c47600';
      const op = m.option_prices;
      const sideLbl = spotBull ? 'CE' : 'PE';
      line1 = `${spotBull ? '▲' : '▼'} ${m.signal} · ${sideLbl}`;
      short1 = `${spotBull ? '▲' : '▼'} ${isStrong ? 'S.' : ''}${spotBull ? 'BUY' : 'SELL'} ${sideLbl}`;
      if (op && op.itm && op.atm && op.otm) {
        line2 = `ITM ${op.itm.strike} ₹${op.itm.ltp.toFixed(0)} | ATM ${op.atm.strike} ₹${op.atm.ltp.toFixed(0)} | OTM ${op.otm.strike} ₹${op.otm.ltp.toFixed(0)}`;
      }
    }

    ctx.save();
    const anchorY = placeBelow ? yOf(c.low) + 10 : yOf(c.high) - 10;

    // Try full 2-line box, then compact 1-line chip; each across up to 6 stacked slots away from the candle.
    const variants = [];
    ctx.font = '700 11px sans-serif';
    const wFull1 = ctx.measureText(line1).width;
    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    const wFull2 = line2 ? ctx.measureText(line2).width : 0;
    variants.push({ l1: line1, l2: line2, bw: Math.max(wFull1, wFull2) + 14, bh: line2 ? 33 : 20 });
    ctx.font = '700 11px sans-serif';
    variants.push({ l1: short1 || line1, l2: '', bw: ctx.measureText(short1 || line1).width + 12, bh: 18 });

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

    ctx.fillStyle = badgeBg;
    ctx.strokeStyle = badgeBg;
    ctx.lineWidth = 1.25;
    const tipY = placeBelow ? yOf(c.low) + 3 : yOf(c.high) - 3;
    // Direction arrow on the candle (always drawn, even when no label slot is free)
    ctx.beginPath();
    if (placeBelow) {
      ctx.moveTo(x, tipY); ctx.lineTo(x - 4, tipY + 6); ctx.lineTo(x + 4, tipY + 6);
    } else {
      ctx.moveTo(x, tipY); ctx.lineTo(x - 4, tipY - 6); ctx.lineTo(x + 4, tipY - 6);
    }
    ctx.closePath();
    ctx.fill();

    if (placed) {
      const { bx, by, bw, bh, l1, l2 } = placed;
      placedBoxes.push({ x: bx, y: by, w: bw, h: bh });
      const joinY = placeBelow ? by : by + bh;
      const legX = Math.max(bx + 4, Math.min(bx + bw - 4, x));
      ctx.globalAlpha = 0.85;
      ctx.beginPath(); ctx.moveTo(x, tipY + (placeBelow ? 6 : -6)); ctx.lineTo(legX, joinY); ctx.stroke();
      ctx.globalAlpha = 1;

      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = '700 11px sans-serif';
      ctx.fillText(l1, bx + bw / 2, by + (l2 ? 13 : bh / 2 + 4));
      if (l2) {
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(l2, bx + bw / 2, by + 27);
      }
    }
    ctx.restore();
  }

  if (ui.showSmartMoney !== false) {
    drawSmartMoneyCallouts(ctx, vp, col, sm, placedBoxes, boxHits, plotTop, plotBottom, ui.smartFilter || 'all');
  }

  ctx.restore(); // end main plot clip

  // Persistent & Draft TradingView Drawings (per chart instrument)
  const instKey = ui.chartInstrument || 'spot';
  const instDrawings = (ui.drawings && ui.drawings[instKey]) || [];
  drawUserDrawings(ctx, vp, col, instDrawings, ui.draftDrawing, data.timeframe_min);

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
    const liveClr = lastC.close >= lastC.open ? col.bull : col.bear;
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
    ctx.fillText(formatAxisPrice(lastC.close, isOptionChart), w - padR + 6, yNow + 3);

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
  }

  // True TradingView Interactive Crosshair (Timestamp-Synced + Date & IST Time Pill)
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
    ctx.setLineDash([4, 3]);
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

    // Cursor Price Pill on Right Price Axis (high-contrast TradingView charcoal pill in both Dark & Light modes)
    drawRightAxisPill(ctx, vp, crossY, formatAxisPrice(crossPrice, isOptionChart), '#2a3140', '#ffffff');

    // Cursor IST Time Pill on Bottom Time Axis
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
 * ATM CALL vs ATM PUT · ALWAYS-LIVE TWIN PREMIUM CHARTS
 * Always pinned to the live edge (independent of main-chart pan); crosshair synced via ui.hoverIdx.
 * =========================================================================== */
export const TWIN_BARS_MIN = 12;
export const TWIN_BARS_MAX = 150;
export const TWIN_BARS_DEFAULT = 42;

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
  const startIdx = total - count;
  const endIdx = total;
  const padL = 6, padR = 64, padT = 22, padB = 20;
  const plotW = Math.max(60, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);
  const totalSlots = count + 3;
  let lo = Infinity, hi = -Infinity;
  for (let i = startIdx; i < endIdx; i++) { lo = Math.min(lo, dispCs[i].low); hi = Math.max(hi, dispCs[i].high); }
  if (ui.twinShowLevels) { lo = Math.min(lo, spec.sl); hi = Math.max(hi, spec.t1); }
  const padP = Math.max((hi - lo) * 0.1, 1.5);
  const minP = Math.max(0.05, lo - padP);
  const maxP = Math.max(minP + 2, hi + padP);
  const xOfBar = (i) => padL + ((i - startIdx + 0.5) / totalSlots) * plotW;
  const yOf = (p) => padT + ((maxP - p) / Math.max(maxP - minP, 1e-6)) * plotH;
  const barFromX = (px) => startIdx + ((px - padL) / Math.max(plotW, 1)) * totalSlots - 0.5;
  const priceFromY = (py) => maxP - ((py - padT) / Math.max(plotH, 1)) * (maxP - minP);
  return { key, tfMin: legTf, spec, cs: rawCs, dispCs, w, h, padL, padR, padT, padB, plotW, plotH, total, count, startIdx, endIdx, totalSlots, minP, maxP, xOfBar, yOf, barFromX, priceFromY };
}

export function drawAtmTwinChart(canvas, data, ui, key) {
  const vp = getTwinViewport(canvas, data, ui, key);
  if (!vp) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const { spec, cs, dispCs, startIdx, endIdx, padL, padR, padT, padB, plotW, xOfBar, yOf } = vp;
  const isCe = spec.option_type === 'CE';
  const sideClr = isCe ? col.bull : col.bear;
  const plotBottom = h - padB;
  const meta = vp.tfMin === Number(data.timeframe_min || 5) ? (data.bar_meta || []) : getSpotSeriesForTf(data, vp.tfMin).meta;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg; ctx.fillRect(0, 0, w, h);

  ctx.font = '600 10px ui-monospace, monospace'; ctx.textAlign = 'left'; ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g++) {
    const p = vp.minP + ((vp.maxP - vp.minP) * g) / 4;
    const y = Math.round(yOf(p)) + 0.5;
    ctx.strokeStyle = col.border; ctx.globalAlpha = 0.45;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.globalAlpha = 1; ctx.fillStyle = col.muted; ctx.fillText(`₹${p.toFixed(1)}`, w - padR + 5, y + 3);
  }
  const twinBreaks = new Set();
  for (let i = startIdx + 1; i < endIdx; i++) {
    if ((cs[i].date && cs[i - 1].date && cs[i].date !== cs[i - 1].date) || hhmmToMins(cs[i].timestamp) < hhmmToMins(cs[i - 1].timestamp)) {
      twinBreaks.add(i);
      const bx = Math.round(xOfBar(i)) + 0.5;
      ctx.save(); ctx.strokeStyle = col.accent; ctx.globalAlpha = 0.4; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(bx, padT); ctx.lineTo(bx, plotBottom); ctx.stroke(); ctx.restore();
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
  const smFlt = ui.smartFilter || 'all';
  const smShow = (cat) => smFlt === 'all' || smFlt === cat;

  ctx.save();
  ctx.beginPath(); ctx.rect(padL, padT, plotW, vp.plotH); ctx.clip();

  if (twinSm) {
    const bwHalf = Math.max(2, (plotW / vp.totalSlots) * 0.42);
    if (smShow('consolidation')) {
      for (const z of twinSm.consolidationZones) {
        if (z.endIdx < startIdx || z.startIdx >= endIdx) continue;
        const x1 = Math.max(padL, xOfBar(Math.max(startIdx, z.startIdx)) - bwHalf);
        const x2 = Math.min(w - padR, xOfBar(Math.min(endIdx - 1, z.endIdx)) + bwHalf);
        const yTop = Math.max(padT + 2, yOf(z.high)), yBot = Math.min(plotBottom - 2, yOf(z.low));
        if (x2 - x1 < 8 || yBot - yTop < 4) continue;
        const bdrClr = z.status === 'BREAKOUT_UP' ? col.bull : z.status === 'BREAKDOWN_DN' ? col.bear : col.warn;
        ctx.save();
        ctx.fillStyle = col.warn; ctx.globalAlpha = 0.085; ctx.fillRect(x1, yTop, x2 - x1, yBot - yTop);
        ctx.strokeStyle = bdrClr; ctx.globalAlpha = 0.72; ctx.lineWidth = 1.15; ctx.setLineDash([4, 3]);
        ctx.strokeRect(Math.round(x1) + 0.5, Math.round(yTop) + 0.5, Math.round(x2 - x1), Math.round(yBot - yTop));
        ctx.setLineDash([]); ctx.globalAlpha = 0.92; ctx.fillStyle = bdrClr; ctx.font = '700 8.5px ui-monospace, monospace'; ctx.textAlign = 'left';
        if (x2 - x1 >= 42) ctx.fillText(z.shortLabel, x1 + 3, Math.max(padT + 10, yTop - 3));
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
  ctx.beginPath();
  for (let i = startIdx; i < endIdx; i++) {
    const x = xOfBar(i), y = yOf(dispCs[i].close);
    if (i === startIdx) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.lineTo(xOfBar(endIdx - 1), plotBottom); ctx.lineTo(xOfBar(startIdx), plotBottom); ctx.closePath();
  const grad = ctx.createLinearGradient(0, padT, 0, plotBottom);
  grad.addColorStop(0, sideClr); grad.addColorStop(1, 'transparent');
  ctx.globalAlpha = style === 'area' ? 0.24 : 0.08; ctx.fillStyle = grad; ctx.fill(); ctx.globalAlpha = 1;

  if (style === 'area') {
    ctx.strokeStyle = sideClr; ctx.lineWidth = 1.9; ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const x = xOfBar(i), y = yOf(dispCs[i].close);
      if (i === startIdx) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  } else {
    const bw = Math.max(2, Math.min(12, (plotW / vp.totalSlots) * 0.64));
    for (let i = startIdx; i < endIdx; i++) {
      const c = dispCs[i], x = xOfBar(i), wx = Math.round(x) + 0.5, up = c.close >= c.open, clr = up ? col.bull : col.bear;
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
    ctx.setLineDash([4, 3]); ctx.font = '700 10px ui-monospace, monospace'; ctx.textAlign = 'left';
    for (const [p, clr, lbl] of [[spec.sl, col.bear, 'SL'], [spec.t1, col.bull, 'T1']]) {
      const y = Math.round(yOf(p)) + 0.5;
      ctx.strokeStyle = clr; ctx.globalAlpha = 0.85;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.globalAlpha = 1; ctx.fillStyle = clr; ctx.fillText(`${lbl} ₹${Number(p).toFixed(1)}`, padL + 4, y - 3);
    }
    ctx.setLineDash([]);
  }

  const twinPlaced = [];
  const twinHit = (bx, by, bw2, bh2) => twinPlaced.some(p => !(bx + bw2 + 3 < p.x || bx - 3 > p.x + p.w || by + bh2 + 2 < p.y || by - 2 > p.y + p.h));
  ctx.font = '700 9px sans-serif'; ctx.textAlign = 'center';
  for (let i = startIdx; i < endIdx; i++) {
    const m = meta[i];
    if (!m || !m.signal) continue;
    const sBull = m.signal.includes('BUY');
    const aligned = isCe ? sBull : !sBull;
    const x = xOfBar(i);
    if (aligned) {
      const y = yOf(cs[i].low) + 4;
      ctx.fillStyle = sideClr; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 5, y + 8); ctx.lineTo(x + 5, y + 8); ctx.closePath(); ctx.fill();
      ctx.fillText(m.signal.startsWith('STRONG') ? 'S.BUY' : 'BUY', x, Math.min(plotBottom - 2, y + 18));
      twinPlaced.push({ x: x - 18, y: y, w: 36, h: 20 });
    } else {
      const y = yOf(cs[i].high) - 6;
      ctx.strokeStyle = col.warn; ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4); ctx.moveTo(x + 4, y - 4); ctx.lineTo(x - 4, y + 4); ctx.stroke();
      ctx.lineWidth = 1; ctx.fillStyle = col.warn; ctx.fillText('EXIT', x, Math.max(padT + 8, y - 7));
      twinPlaced.push({ x: x - 16, y: Math.max(padT, y - 16), w: 32, h: 20 });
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
      const tag = ev.short1;
      const bw2 = Math.ceil(ctx.measureText(tag).width) + 8, bh2 = 13;
      const bx = Math.max(padL + 2, Math.min(w - padR - bw2 - 2, x - bw2 / 2));
      const below = ev.side === 'bull';
      const anchorY = below ? yOf(c.low) : yOf(c.high);
      let chosenY = null;
      for (let step = 0; step < 3; step++) {
        const candY = below ? anchorY + 5 + step * 14 : anchorY - bh2 - 5 - step * 14;
        if (candY < padT + 2 || candY + bh2 > plotBottom - 2) continue;
        if (!twinHit(bx, candY, bw2, bh2)) { chosenY = candY; break; }
      }
      if (chosenY == null) continue;
      twinPlaced.push({ x: bx, y: chosenY, w: bw2, h: bh2 });
      ctx.save();
      ctx.fillStyle = ev.badgeBg; ctx.globalAlpha = 0.92;
      ctx.beginPath(); ctx.roundRect(bx, chosenY, bw2, bh2, 3); ctx.fill();
      ctx.globalAlpha = 1; ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center';
      ctx.fillText(tag, bx + bw2 / 2, chosenY + 9.5);
      ctx.restore();
    }
  }
  ctx.restore();

  const last = cs[endIdx - 1], ly = yOf(last.close);
  ctx.save();
  ctx.setLineDash([3, 3]); ctx.strokeStyle = sideClr;
  ctx.beginPath(); ctx.moveTo(padL, ly); ctx.lineTo(w - padR, ly); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = sideClr; ctx.globalAlpha = 0.25; ctx.beginPath(); ctx.arc(xOfBar(endIdx - 1), ly, 6, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(xOfBar(endIdx - 1), ly, 2.8, 0, Math.PI * 2); ctx.fill();
  const pillY = Math.max(padT, Math.min(plotBottom - 19, ly - 10));
  ctx.beginPath(); ctx.roundRect(w - padR + 2, pillY, padR - 4, 19, 3); ctx.fill();
  ctx.fillStyle = '#ffffff'; ctx.font = '700 11px ui-monospace, monospace'; ctx.textAlign = 'left';
  ctx.fillText(`₹${last.close.toFixed(1)}`, w - padR + 6, pillY + 13);
  const legCd = countdownForTf(data, vp.tfMin);
  if (legCd && pillY + 34 <= h) {
    ctx.fillStyle = col.surface; ctx.strokeStyle = sideClr;
    ctx.beginPath(); ctx.roundRect(w - padR + 2, pillY + 20, padR - 4, 15, 3); ctx.fill(); ctx.stroke();
    ctx.fillStyle = col.fg; ctx.font = '600 10px ui-monospace, monospace'; ctx.textAlign = 'center';
    ctx.fillText(legCd, w - padR / 2, pillY + 31);
  }
  ctx.restore();

  const hi = findBarIdxForHover(cs, ui, vp.tfMin);
  const hovering = hi >= startIdx && hi < endIdx;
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
  seg(`${c.date ? fmtDateShort(c.date) + ' ' : ''}${c.timestamp} (${fmtTf(vp.tfMin)})${hovering ? '' : ' LIVE'}`, hovering ? col.fg : sideClr);
  seg(`O ${c.open.toFixed(1)}`, col.muted); seg(`H ${c.high.toFixed(1)}`, col.muted); seg(`L ${c.low.toFixed(1)}`, col.muted);
  seg(`C ${c.close.toFixed(1)}`, col.fg); seg(`${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%`, chg >= 0 ? col.bull : col.bear);
  if (twinSm && twinSm.byBar[li]) {
    const tb = twinSm.byBar[li];
    if (tb.events && tb.events.length) seg(`[${tb.events[0].short1}]`, tb.events[0].side === 'bull' ? col.bull : col.bear);
    else if (tb.zone) seg(`[${tb.zone.shortLabel}]`, col.warn);
  }
  ctx.restore();
}
