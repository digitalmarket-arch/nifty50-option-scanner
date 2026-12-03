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
  let lastLblX = -999;
  for (let i = startIdx; i < endIdx; i++) {
    const isBrk = dateBreaks.has(i);
    const isTick = ((i - startIdx) % stepT === 0);
    if (!isBrk && !isTick) continue;
    const x = Math.round(xOfBar(i)) + 0.5;
    if (!isBrk && x - lastLblX < 58) continue;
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
    ctx.fillText(lbl, cxClamp, h - 10);
    lastLblX = cxClamp;
  }

  // Indicators computed on real rawCandles so VWAP/EMA stay accurate even in Heikin-Ashi mode
  const closes = rawCandles.map(c => c.close);
  const ema9 = emaSeries(closes, 9);
  const ema21 = emaSeries(closes, 21);
  const ema50 = emaSeries(closes, 50);
  const { vwap, std } = vwapStdSeries(rawCandles, isOptionChart ? 4 : 12);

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
  const count = Math.min(Math.max(14, Math.round(ui.visibleBars || 68)), total);
  const panOffset = subTf === mainTf ? Math.max(0, Math.min(Math.max(0, total - count), Math.round(ui.panOffset || 0))) : 0;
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

export function drawOiWallChart(canvas, data) {
  if (!data || !data.option_chain || !data.option_chain.length) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const chain = data.option_chain;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, w, h);

  const padL = 16, padR = 16, padT = 22, padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxOi = Math.max(...chain.map(r => Math.max(r.ce_oi, r.pe_oi)), 1);
  const groupW = plotW / chain.length;
  const bw = Math.max(5, Math.min(18, groupW * 0.36));

  ctx.font = '12px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillStyle = col.bear; ctx.fillRect(padL, 7, 10, 10);
  ctx.fillStyle = col.fg; ctx.fillText('Call OI (Resistance)', padL + 14, 16);
  ctx.fillStyle = col.bull; ctx.fillRect(padL + 150, 7, 10, 10);
  ctx.fillStyle = col.fg; ctx.fillText('Put OI (Support)', padL + 164, 16);

  const atm = data.evaluation ? data.evaluation.atm_strike : 0;
  chain.forEach((r, i) => {
    const cx = padL + (i + 0.5) * groupW;
    const ceH = (r.ce_oi / maxOi) * plotH;
    const peH = (r.pe_oi / maxOi) * plotH;
    ctx.fillStyle = col.bear;
    ctx.fillRect(cx - bw - 1, padT + plotH - ceH, bw, ceH);
    ctx.fillStyle = col.bull;
    ctx.fillRect(cx + 1, padT + plotH - peH, bw, peH);

    if (i % 2 === 0 || r.strike === atm) {
      ctx.fillStyle = r.strike === atm ? col.accent : col.muted;
      ctx.font = `${r.strike === atm ? '700' : '400'} 12px ui-monospace, monospace`;
      ctx.textAlign = 'center';
      ctx.fillText(String(r.strike), cx, h - 7);
    }
  });
}

export function drawBacktestEquityChart(canvas, bt) {
  if (!bt || !bt.v2_baseline || !bt.v3_upgraded) return;
  const { ctx, w, h } = prepCanvas(canvas);
  const col = readColors();
  const c2 = bt.v2_baseline.equity_curve || [0];
  const c3 = bt.v3_upgraded.equity_curve || [0];
  const c4 = (bt.v4_pro && bt.v4_pro.equity_curve) || null;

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
  ctx.strokeStyle = col.border;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(w - padR, y0); ctx.stroke();
  ctx.font = '12px ui-monospace, monospace';
  ctx.fillStyle = col.muted;
  ctx.textAlign = 'left';
  ctx.fillText(`₹${Math.round(maxV).toLocaleString('en-IN')}`, w - padR + 6, padT + 6);
  ctx.fillText('₹0', w - padR + 6, y0 + 4);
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
  const count = Math.min(total, Math.max(TWIN_BARS_MIN, Math.round(ui.twinBars || TWIN_BARS_DEFAULT)));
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
    const showD = (i === startIdx || isBrk) && cs[i].date;
    const lbl = showD ? `${fmtDateShort(cs[i].date)} ${cs[i].timestamp}` : cs[i].timestamp;
    ctx.font = showD ? '700 10px ui-monospace, monospace' : '600 10px ui-monospace, monospace';
    const hw = Math.ceil(ctx.measureText(lbl).width / 2) + 3;
    const cx = Math.max(padL + hw, Math.min(w - padR - hw, xOfBar(i)));
    if (!isBrk && cx - prevX < 54) continue;
    ctx.fillStyle = showD ? col.accent : col.muted;
    ctx.fillText(lbl, cx, h - 6);
    prevX = cx;
  }

  ctx.save();
  ctx.beginPath(); ctx.rect(padL, padT, plotW, vp.plotH); ctx.clip();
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
    } else {
      const y = yOf(cs[i].high) - 6;
      ctx.strokeStyle = col.warn; ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4); ctx.moveTo(x + 4, y - 4); ctx.lineTo(x - 4, y + 4); ctx.stroke();
      ctx.lineWidth = 1; ctx.fillStyle = col.warn; ctx.fillText('EXIT', x, Math.max(padT + 8, y - 7));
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
  const seg = (t, clr) => { ctx.fillStyle = clr; ctx.fillText(t, lx, 14); lx += ctx.measureText(t).width + 6; };
  seg(`${c.date ? fmtDateShort(c.date) + ' ' : ''}${c.timestamp} (${fmtTf(vp.tfMin)})${hovering ? '' : ' LIVE'}`, hovering ? col.fg : sideClr);
  seg(`O ${c.open.toFixed(1)}`, col.muted); seg(`H ${c.high.toFixed(1)}`, col.muted); seg(`L ${c.low.toFixed(1)}`, col.muted);
  seg(`C ${c.close.toFixed(1)}`, col.fg); seg(`${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%`, chg >= 0 ? col.bull : col.bear);
  ctx.restore();
}
