// Expiry intrinsic values and last-price entries. All contract prices are per unit.
const payoffFmt = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
const payoffAxis = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 });
const payoffRs = value => Number.isFinite(value) ? '₹' + payoffFmt.format(value) : 'Unbounded';

export function futuresLabel(source) {
  return ({ quoted: 'Fut · quote', simulated: 'Fut · sim', synthetic: 'Fut · parity', estimated: 'Fut · estimate' })[source] || 'Fut · unverified';
}

export function makePayoff(market, strategy, strike, qty) {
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

export function createPayoffDesk(host, lotSize) {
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
