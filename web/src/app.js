import {
  closePaperTrade,
  connectLiveStream,
  exchangeOauthCode,
  fetchBacktest,
  fetchSnapshot,
  openPaperTrade,
  openStrategyTrade,
  postControl,
  resetCircuitBreaker,
} from './api.js';
import {
  CHART_CFG_STORAGE_KEY,
  TF_OPTIONS,
  TWIN_BARS_DEFAULT,
  TWIN_BARS_MAX,
  TWIN_BARS_MIN,
  computeIvSeries,
  countdownForTf,
  drawAtmTwinChart,
  drawBacktestEquityChart,
  drawMainChart,
  drawOiWallChart,
  drawSubChart,
  ensureChartCfg,
  ensureTwinView,
  findBarIdxForHover,
  fmtDateDow,
  fmtDateFull,
  fmtDateShort,
  fmtTf,
  getChartTf,
  getChartViewport,
  getOptionSpecForTf,
  getSpotSeriesForTf,
  getTwinViewport,
  hitTestChartScene,
  makeDefaultChartCfg,
} from './chart.js';
import { initCustomizer } from './customize.js';

const LOT_SIZE = 65;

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
  twinSyncPan: true,
  twinDrag: null,
  twinHoverZone: null,
  twinMeasure: null,
  twinTouchStart: null,
  twinLayout: { heightPx: 230, collapsed: false, splitPct: 50, stack: false },
  chartFocus: false,
  twinPinchDist: 0,
  twinPinchBars: 42,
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
    modeTag.textContent = `${s.option_type} ${s.moneyness} LIVE PREMIUM CHART`;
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
    $('ocConfidenceVal').textContent = `${ocC.toFixed(0)}%`;
    $('ocConfidenceVal').style.color = ocC >= 65 ? 'var(--bull)' : ocC >= 45 ? 'var(--warn)' : 'var(--bear)';
    const rTxt = `${ocR >= 0 ? '+' : ''}${(ocR * 100).toFixed(0)}`;
    $('ocRecentVal').textContent = ev.oc_flow_reversal ? `REVERSAL ${rTxt}` : rTxt;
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
  const breakerLocked = Boolean(data.paper_book && data.paper_book.risk_guard && data.paper_book.risk_guard.breaker_state === 'LOCKED');
  const lastTs = data.candles && data.candles.length ? data.candles[data.candles.length - 1].timestamp : '10:00';
  const [lHh, lMm] = String(lastTs || '10:00').split(':').map(Number);
  const isEodCut = Number.isFinite(lHh) && Number.isFinite(lMm) && (lHh * 60 + lMm >= 15 * 60 + 20);
  const blockTrade = breakerLocked || isEodCut;
  if (t.strategy_kind === 'DEBIT_SPREAD' || t.strategy_kind === 'IRON_CONDOR') {
    stratBtn.classList.remove('hidden');
    stratBtn.disabled = blockTrade;
    stratBtn.textContent = breakerLocked
      ? 'Circuit Breaker Locked (Reset in Paper Desk)'
      : isEodCut
        ? 'EOD Square-Off Active (15:20 IST)'
        : t.strategy_kind === 'IRON_CONDOR'
          ? `Paper Deploy 4-Leg Iron Condor (Cr ₹${Number(t.net_credit || t.ltp).toFixed(1)})`
          : `Paper Deploy ${t.option_type} Debit Spread (Net ₹${Number(t.spread_net_debit || t.ltp).toFixed(1)})`;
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

    execBtn.disabled = blockTrade;
    execBtn.className = blockTrade ? 'btn' : `btn ${isCe ? 'btn-bull' : 'btn-bear'}`;
    execBtn.textContent = breakerLocked ? 'Circuit Breaker Locked' : isEodCut ? 'EOD Square-Off (15:20 IST)' : `Paper Buy ${leg.strike} ${leg.option_type} (${leg.moneyness})`;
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
    execBtn.textContent = isEodCut ? 'EOD Square-Off (15:20 IST)' : (t.strategy_kind === 'IRON_CONDOR' ? 'No Naked Buy (Use Condor ↓)' : 'Wait for Signal (Chop)');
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
          <td><strong>${Number(r.ce_ltp).toFixed(1)}</strong></td>
          <td class="center">${r.strike}${tags.length ? ` <span style="color:var(--accent)">[${tags.join('·')}]</span>` : ''}</td>
          <td><strong>${Number(r.pe_ltp).toFixed(1)}</strong></td>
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
    const gates = ev.gates || {};
    $('gatesAuditList').innerHTML = Object.entries(gates).map(([label, pass]) => `
      <div class="gate-row">
        <div><span class="gate-dot" style="background:${pass ? 'var(--bull)' : 'var(--bear)'}"></span><strong>${label}</strong></div>
        <span class="mono ${pass ? 'bull' : 'bear'}" style="font-weight:700">${pass ? 'PASS' : 'HOLD'}</span>
      </div>`).join('');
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
  const riskLot = (leg && leg.risk_per_lot > 0) ? leg.risk_per_lot : 1850;
  const capLot = (leg && leg.cap_per_lot > 0) ? leg.cap_per_lot : 14800;
  const lots = Math.max(0, Math.min(Math.floor(maxRisk / riskLot), Math.floor(cap / capLot)));

  $('sizerOutput').innerHTML = `
    <div class="kpi-card"><div class="k">Lots (65 Qty)</div><div class="v" style="color:var(--accent)">${lots}L (${lots * LOT_SIZE})</div></div>
    <div class="kpi-card"><div class="k">Capital Used</div><div class="v">₹${fmtInt(lots * capLot)}</div></div>
    <div class="kpi-card"><div class="k">Max Trade Risk</div><div class="v bear">₹${fmtInt(lots * riskLot)}</div></div>
    <div class="kpi-card"><div class="k">Target 1 Profit</div><div class="v bull">+₹${fmtInt(lots * riskLot * 1.5)}</div></div>`;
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
  $('atmTwinStrike').textContent = `ATM ${ce.strike} · Exp ${data.expiry_label || ''} · ${tfSummary}`;
  renderTfControlsWeb(data);
  $('atmTwinDot').classList.toggle('paused', data.playing === false);
  $('atmTwinDot').classList.toggle('pulse', data.playing !== false);
  $('atmStraddle').textContent = `₹${(ce.ltp + pe.ltp).toFixed(1)}`;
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
  $('atmTwinBarsLbl').textContent = `${Math.round(ui.twinBars)} bars`;
  for (const [leg, hdrId, cardId] of [[ce, 'atmCeHdr', 'atmCeCard'], [pe, 'atmPeHdr', 'atmPeCard']]) {
    const isCe = leg.option_type === 'CE';
    const side = isCe ? 'bull' : 'bear';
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
      <span><strong>₹${Number(leg.ltp).toFixed(1)}</strong> <span class="${leg.chg_pct >= 0 ? 'bull' : 'bear'}">${leg.chg_pct >= 0 ? '+' : ''}${Number(leg.chg_pct).toFixed(1)}%</span></span>
      <div class="row"><span class="muted">Δ${Number(leg.delta).toFixed(2)} · ${ivBadge} · θ${Number(leg.theta).toFixed(1)} · SL ₹${Math.round(leg.sl)} · T1 ₹${Math.round(leg.t1)}</span>
        <strong class="${leg.active ? side : 'muted'}">${leg.signal}</strong></div>
      <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:4px">
        <span style="display:inline-flex;gap:4px;flex-wrap:wrap">
          <button type="button" data-twin-buy="${leg.key}" class="twin-btn ${isCe ? 'buy-ce' : 'buy-pe'}" title="Open a 1-click paper trade on this ATM ${leg.option_type}">Paper Buy ${leg.option_type} @ ₹${Number(leg.ltp).toFixed(1)}</button>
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
          title: `🟠 EXIT · ATM ${actLeg.strike} ${actSide} @ ₹${Number(actLeg.ltp).toFixed(1)} (${cutoffExit ? '15:10 Cutoff' : '15m OI Reversal'})`,
          body: `${cutoffExit ? 'NSE 15:10 IST closing cutoff — square off intraday ATM leg' : `15m Near-ATM OI flipped against ${actSide} (${(ocR * 100).toFixed(0)} idx)`} · Spot ${fmt(data.spot || lastBar.close, 1)} (${barTime} IST)`,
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
function setTwinCursorWeb(cv, mode) {
  if (!cv) return;
  ['cursor-grab', 'cursor-grabbing', 'cursor-ns', 'cursor-ew', 'cursor-pointer', 'cursor-move', 'cursor-crosshair'].forEach((c) => {
    cv.classList.toggle(c, c === `cursor-${mode}`);
  });
}
function resetTwinViewWeb(key, opts = {}) {
  const keys = key === 'twins' ? ['ce_atm', 'pe_atm'] : [key];
  for (const k of keys) {
    const tv = ensureTwinView(ui, k);
    if (opts.pan !== false) tv.panOffset = 0;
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
  const cv = $(id);
  if (!cv) return;
  const siblingKey = key === 'ce_atm' ? 'pe_atm' : 'ce_atm';
  const barAt = (clientX) => {
    const vp = ui.latestData ? getTwinViewport(cv, ui.latestData, ui, key) : null;
    if (!vp) return null;
    const px = clientX - cv.getBoundingClientRect().left;
    if (px < vp.padL || px > vp.w - vp.padR) return null;
    return Math.max(vp.startIdx, Math.min(vp.endIdx - 1, Math.round(vp.barFromX(px))));
  };

  cv.addEventListener('mousemove', (e) => {
    if (ui.twinDrag) return;
    const vp = ui.latestData ? getTwinViewport(cv, ui.latestData, ui, key) : null;
    if (!vp) return;
    const r = cv.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;

    // Right Price Axis zone (drag up/down to expand/contract Y scale)
    if (px >= vp.w - vp.padR && py < vp.h - vp.padB) {
      ui.twinHoverZone = { key, zone: 'yaxis' };
      ui.hoveredChartObj = null;
      setTwinCursorWeb(cv, 'ns');
      if (ui.twinHoverKey === key) clearTwinHover();
      else drawAtmTwinChart(cv, ui.latestData, ui, key);
      return;
    }
    // Bottom Time Axis zone (drag left/right to contract/expand X bar scale)
    if (py >= vp.h - vp.padB && px < vp.w - vp.padR) {
      ui.twinHoverZone = { key, zone: 'xaxis' };
      ui.hoveredChartObj = null;
      setTwinCursorWeb(cv, 'ew');
      if (ui.twinHoverKey === key) clearTwinHover();
      else drawAtmTwinChart(cv, ui.latestData, ui, key);
      return;
    }

    const prevZone = ui.twinHoverZone && ui.twinHoverZone.key === key ? ui.twinHoverZone.zone : null;
    ui.twinHoverZone = null;
    const tHit = !e.shiftKey && ui.chartScene && ui.chartScene[key] ? hitTestChartScene(ui.chartScene[key], px, py) : null;
    ui.hoveredChartObj = tHit ? { chart: key, ...tHit } : null;
    if (e.shiftKey) setTwinCursorWeb(cv, 'crosshair');
    else if (tHit) {
      const isSelDrag = ui.selectedChartObj && ui.selectedChartObj.chart === key && ui.selectedChartObj.id === tHit.id && tHit.kind === 'label';
      setTwinCursorWeb(cv, isSelDrag ? 'move' : 'pointer');
    } else {
      setTwinCursorWeb(cv, 'grab');
    }
    const idx = barAt(e.clientX);
    if (idx === null) {
      if (ui.twinHoverKey === key) clearTwinHover();
      else if (tHit || prevZone) drawAtmTwinChart(cv, ui.latestData, ui, key);
      return;
    }
    syncHoverToBar(idx, key, py);
  });

  cv.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !ui.latestData) return;
    const vp = getTwinViewport(cv, ui.latestData, ui, key);
    if (!vp) return;
    const r = cv.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const tv = ensureTwinView(ui, key);
    const sibTv = ensureTwinView(ui, siblingKey);

    // 1. Right Price Axis drag -> Expand / Contract vertical price scale
    if (px >= vp.w - vp.padR && py < vp.h - vp.padB) {
      e.preventDefault();
      ui.twinDrag = { key, mode: 'yscale', startX: e.clientX, startY: e.clientY, startYScale: tv.yScaleMult || 1.0, moved: false };
      setTwinCursorWeb(cv, 'ns');
      drawAtmTwinChart(cv, ui.latestData, ui, key);
      return;
    }
    // 2. Bottom Time Axis drag -> Expand / Contract horizontal bar scale
    if (py >= vp.h - vp.padB && px < vp.w - vp.padR) {
      e.preventDefault();
      ui.twinDrag = { key, mode: 'xscale', startX: e.clientX, startY: e.clientY, startBars: getTwinBarsForLegWeb(key), moved: false };
      setTwinCursorWeb(cv, 'ew');
      drawAtmTwinChart(cv, ui.latestData, ui, key);
      return;
    }
    // 3. Shift + Drag -> Measure Ruler (Δ₹, %, bars, 1-Lot ₹ P&L)
    if (e.shiftKey) {
      e.preventDefault();
      const idx = Math.max(0, Math.min(vp.total - 1, Math.round(vp.barFromX(px))));
      const pt = { idx, price: vp.priceFromY(Math.max(vp.padT, Math.min(vp.h - vp.padB, py))) };
      ui.twinMeasure = { key, p1: pt, p2: pt };
      ui.twinDrag = { key, mode: 'measure', startX: e.clientX, startY: e.clientY, moved: true };
      setTwinCursorWeb(cv, 'crosshair');
      drawAtmTwinChart(cv, ui.latestData, ui, key);
      return;
    }
    if (ui.twinMeasure && ui.twinMeasure.key === key) ui.twinMeasure = null;

    // 4. Drag an ALREADY-SELECTED label inside ATM option chart (click selects first, matching Main Chart UX)
    const hit = ui.chartScene && ui.chartScene[key] ? hitTestChartScene(ui.chartScene[key], px, py) : null;
    if (hit && hit.kind === 'label' && ui.selectedChartObj && ui.selectedChartObj.chart === key && ui.selectedChartObj.id === hit.id) {
      e.preventDefault();
      const cfg = ensureChartCfg(ui);
      ui.twinDrag = {
        key, mode: 'label', hit, startX: e.clientX, startY: e.clientY, moved: false,
        origOffset: { ...(cfg.labelOffsets[hit.id] || { dx: 0, dy: 0 }) },
      };
      setTwinCursorWeb(cv, 'move');
      return;
    }

    // 5. Drag chart body -> Horizontal pan history (+ 2D vertical pan when Y is manually scaled)
    e.preventDefault();
    ui.twinDrag = {
      key, mode: 'pan', pendingHit: hit, startX: e.clientX, startY: e.clientY,
      startPan: tv.panOffset || 0, sibStartPan: sibTv.panOffset || 0,
      startYPan: tv.yPanPrice || 0, moved: false,
    };
    setTwinCursorWeb(cv, 'grabbing');
  });

  cv.addEventListener('mouseleave', () => {
    if (ui.twinDrag) return;
    ui.hoveredChartObj = null;
    if (ui.twinHoverZone && ui.twinHoverZone.key === key) ui.twinHoverZone = null;
    setTwinCursorWeb(cv, 'grab');
    clearTwinHover();
  });

  // Cursor-Anchored Scroll-Wheel Zoom (Expand / Contract horizontal candles)
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!ui.latestData) return;
    const vp = getTwinViewport(cv, ui.latestData, ui, key);
    if (!vp) return;
    const px = e.clientX - cv.getBoundingClientRect().left;
    const frac = Math.max(0, Math.min(1, (px - vp.padL) / Math.max(vp.plotW, 1)));
    const anchor = vp.barFromX(px);
    const curB = getTwinBarsForLegWeb(key);
    const step = Math.max(2, Math.round(curB * 0.14));
    const nextB = Math.max(TWIN_BARS_MIN, Math.min(Math.max(vp.total, TWIN_BARS_MAX), curB + (e.deltaY > 0 ? step : -step)));
    if (nextB === curB) return;

    const tv = ensureTwinView(ui, key);
    const liveEdge = tv.panOffset === 0 && frac > 0.80;
    const nextCount = Math.min(nextB, vp.total);
    let nextPan = 0;
    if (!liveEdge) {
      const slots = nextCount + (tv.panOffset === 0 ? 3 : 0);
      const nEnd = (anchor + 0.5 - frac * slots) + nextCount;
      nextPan = Math.max(0, Math.min(Math.max(0, vp.total - nextCount), Math.round(vp.total - nEnd)));
    }
    tv.panOffset = nextPan;
    if (ui.twinSyncPan) {
      ensureTwinView(ui, siblingKey).panOffset = nextPan;
      setTwinBars(nextB);
    } else {
      setTwinLegBarsWeb(key, nextB);
    }
  }, { passive: false });

  cv.addEventListener('dblclick', (e) => {
    e.preventDefault();
    const vp = ui.latestData ? getTwinViewport(cv, ui.latestData, ui, key) : null;
    if (!vp) return;
    const r = cv.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    if (px >= vp.w - vp.padR && py < vp.h - vp.padB) {
      resetTwinViewWeb(key, { pan: false, y: true, bars: false, measure: false });
      showToast(`↕ ATM ${key === 'ce_atm' ? 'CE' : 'PE'} Auto Y scale restored`, 'ok');
    } else if (py >= vp.h - vp.padB && px < vp.w - vp.padR) {
      if (ui.twinSyncPan) setTwinBars(TWIN_BARS_DEFAULT);
      else setTwinLegBarsWeb(key, TWIN_BARS_DEFAULT);
    } else {
      resetTwinViewWeb(ui.twinSyncPan ? 'twins' : key, { pan: true, y: true, bars: true, measure: true });
      showToast(`↺ ATM ${ui.twinSyncPan ? 'CE & PE' : (key === 'ce_atm' ? 'CE' : 'PE')} view reset to Live Edge`, 'ok');
    }
  });

  cv.addEventListener('touchstart', (e) => {
    const vp = ui.latestData ? getTwinViewport(cv, ui.latestData, ui, key) : null;
    if (!vp) return;
    if (e.touches.length === 1) {
      const t = e.touches[0], r = cv.getBoundingClientRect();
      const px = t.clientX - r.left;
      const tv = ensureTwinView(ui, key);
      const sibTv = ensureTwinView(ui, siblingKey);
      ui.twinTouchStart = {
        key, mode: px >= vp.w - vp.padR ? 'yscale' : 'pan',
        x: t.clientX, y: t.clientY,
        pan: tv.panOffset || 0, sibPan: sibTv.panOffset || 0, yScale: tv.yScaleMult || 1.0,
      };
    } else if (e.touches.length === 2) {
      ui.twinTouchStart = null;
      ui.twinPinchDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      ui.twinPinchBars = getTwinBarsForLegWeb(key);
    }
  }, { passive: true });
  cv.addEventListener('touchmove', (e) => {
    const vp = ui.latestData ? getTwinViewport(cv, ui.latestData, ui, key) : null;
    if (!vp) return;
    if (e.touches.length === 1 && ui.twinTouchStart && ui.twinTouchStart.key === key) {
      e.preventDefault();
      const t = e.touches[0], st = ui.twinTouchStart;
      const tv = ensureTwinView(ui, key);
      if (st.mode === 'yscale') {
        tv.yScaleMult = Math.max(0.25, Math.min(5.0, st.yScale * Math.exp(-(t.clientY - st.y) / 110)));
        drawAtmTwinChart(cv, ui.latestData, ui, key);
      } else {
        const barPx = Math.max(vp.plotW / vp.totalSlots, 3);
        const deltaB = Math.round((t.clientX - st.x) / barPx);
        tv.panOffset = Math.max(0, Math.min(vp.maxPan, st.pan + deltaB));
        if (ui.twinSyncPan) {
          ensureTwinView(ui, siblingKey).panOffset = Math.max(0, st.sibPan + deltaB);
          drawAtmTwins();
        } else {
          drawAtmTwinChart(cv, ui.latestData, ui, key);
        }
      }
    } else if (e.touches.length === 2 && ui.twinPinchDist > 10) {
      e.preventDefault();
      const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      if (d > 10) {
        const nextB = ui.twinPinchBars * (ui.twinPinchDist / d);
        if (ui.twinSyncPan) setTwinBars(nextB); else setTwinLegBarsWeb(key, nextB);
      }
    }
  }, { passive: false });
  cv.addEventListener('touchend', () => { ui.twinPinchDist = 0; ui.twinTouchStart = null; clearTwinHover(); });
});

// Global window mousemove / mouseup for smooth 60fps ATM option chart dragging even outside canvas bounds
window.addEventListener('mousemove', (e) => {
  if (!ui.twinDrag || !ui.latestData) return;
  const st = ui.twinDrag;
  const cv = $(TWIN_IDS[st.key]);
  const vp = cv ? getTwinViewport(cv, ui.latestData, ui, st.key) : null;
  if (!vp) return;
  const dx = e.clientX - st.startX, dy = e.clientY - st.startY;
  if (Math.hypot(dx, dy) > 3) st.moved = true;
  const tv = ensureTwinView(ui, st.key);
  const sibKey = st.key === 'ce_atm' ? 'pe_atm' : 'ce_atm';

  if (st.mode === 'yscale') {
    tv.yScaleMult = Math.max(0.25, Math.min(5.0, st.startYScale * Math.exp(-dy / 110)));
    setTwinCursorWeb(cv, 'ns');
    drawAtmTwinChart(cv, ui.latestData, ui, st.key);
    return;
  }
  if (st.mode === 'xscale') {
    const nextB = Math.max(TWIN_BARS_MIN, Math.min(TWIN_BARS_MAX, Math.round(st.startBars * Math.exp(-dx / 150))));
    setTwinCursorWeb(cv, 'ew');
    if (ui.twinSyncPan) setTwinBars(nextB);
    else setTwinLegBarsWeb(st.key, nextB);
    return;
  }
  if (st.mode === 'measure' && ui.twinMeasure) {
    const r = cv.getBoundingClientRect();
    const px = Math.max(vp.padL, Math.min(vp.w - vp.padR, e.clientX - r.left));
    const py = Math.max(vp.padT, Math.min(vp.h - vp.padB, e.clientY - r.top));
    ui.twinMeasure.p2 = { idx: Math.max(0, Math.min(vp.total - 1, Math.round(vp.barFromX(px)))), price: vp.priceFromY(py) };
    drawAtmTwinChart(cv, ui.latestData, ui, st.key);
    return;
  }
  if (st.mode === 'label' && st.moved) {
    const cfg = ensureChartCfg(ui);
    cfg.labelOffsets[st.hit.id] = { dx: Math.round(st.origOffset.dx + dx), dy: Math.round(st.origOffset.dy + dy) };
    setTwinCursorWeb(cv, 'move');
    drawAtmTwinChart(cv, ui.latestData, ui, st.key);
    return;
  }
  if (st.mode === 'pan' && st.moved) {
    const barPx = Math.max(vp.plotW / vp.totalSlots, 3);
    const deltaBars = Math.round(dx / barPx);
    tv.panOffset = Math.max(0, Math.min(vp.maxPan, st.startPan + deltaBars));
    if (Math.abs(tv.yScaleMult - 1.0) > 0.02 || Math.abs(tv.yPanPrice) > 0.05) {
      const pricePerPx = (vp.maxP - vp.minP) / Math.max(vp.plotH, 1);
      tv.yPanPrice = st.startYPan + dy * pricePerPx;
    }
    setTwinCursorWeb(cv, 'grabbing');
    if (ui.twinSyncPan) {
      ensureTwinView(ui, sibKey).panOffset = Math.max(0, st.sibStartPan + deltaBars);
      drawAtmTwins();
    } else {
      drawAtmTwinChart(cv, ui.latestData, ui, st.key);
    }
  }
});

window.addEventListener('mouseup', () => {
  if (!ui.twinDrag) return;
  const st = ui.twinDrag;
  const cv = $(TWIN_IDS[st.key]);
  ui.twinDrag = null;
  if (st.mode === 'label' && st.moved) {
    saveChartCfgWeb();
  } else if (st.mode === 'pan' && !st.moved) {
    if (st.pendingHit) selectChartObjWeb(st.key, st.pendingHit, false);
    else if (ui.selectedChartObj && ui.selectedChartObj.chart === st.key) selectChartObjWeb(st.key, null, false);
  }
  setTwinCursorWeb(cv, 'grab');
  drawAtmTwins();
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
