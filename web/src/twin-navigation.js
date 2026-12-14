// A null end time follows the feed. A historical view stays on its candle as the buffer rolls.
const twinStamp = candle => (candle.date || '') + '|' + candle.timestamp;
function twinBound(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

export function twinView(ui, key) {
  ui.twinView ??= {};
  const view = ui.twinView[key] ??= { panOffset: 0, yScaleMult: 1, yPanPrice: 0 };
  if (!view.annotations) {
    Object.assign(view, { end: null, marks: [], annotations: new Map(), draft: null, contract: '' });
  }
  return view;
}

export function twinEndIndex(candles, count, end) {
  if (!end) return candles.length;
  const next = candles.findIndex(c => twinStamp(c) > end);
  return Math.max(count, next < 0 ? candles.length : next);
}

export function drawTwinAnnotations(ctx, vp, view, color) {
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

export function bindTwinNavigation({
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
