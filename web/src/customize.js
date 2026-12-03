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
export function initCustomizer(cfg) {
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
