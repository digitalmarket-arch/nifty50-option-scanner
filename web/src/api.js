/**
 * API & Real-Time SSE Client for the Nifty 50 24-Factor Option Scanner Backend.
 */

export async function fetchSnapshot() {
  const resp = await fetch('/api/snapshot', { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

export async function fetchBacktest(seed = 2026, sessions = 5) {
  const resp = await fetch(`/api/backtest?seed=${seed}&sessions=${sessions}`, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

export async function postControl(patch) {
  const resp = await fetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

export async function exchangeOauthCode(payload) {
  const resp = await fetch('/api/oauth/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

export async function openPaperTrade(lots, optionType = null, moneyness = null) {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'open', lots, option_type: optionType, moneyness }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

export async function openStrategyTrade(lots, ticket = null) {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'open_strategy', lots, ticket }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

export async function resetCircuitBreaker() {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'reset_breaker' }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

export async function closePaperTrade(id) {
  const resp = await fetch('/api/paper-trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'close', id }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

export function connectLiveStream(onMessage, onStatus) {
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
