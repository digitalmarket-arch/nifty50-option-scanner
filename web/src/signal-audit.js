// Keep the native disclosure and its focus intact as snapshots arrive.
export function renderSignalAudit(ev, showRisk = false) {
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
