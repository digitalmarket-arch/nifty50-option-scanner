"""Live Indian Broker REST & WebSocket Adapters for Nifty 50 Option Scanner.

Supports all 4 major Indian F&O broker APIs with a unified interface:
  1. Zerodha Kite Connect v3 (`zerodha`) — REST Quotes/Instruments + KiteTicker WS
  2. DhanHQ v2               (`dhan`)    — REST Option Chain w/ Greeks + DhanFeed WS
  3. Upstox API v2 / v3      (`upstox`)  — REST Option Chain w/ Greeks + MarketDataStreamerV3 WS
  4. Fyers API v3            (`fyers`)   — REST options-chain-v3 + FyersDataSocket WS

Design principles:
  - Attaches standard desktop browser `User-Agent` headers to every REST request
    (using `requests` when installed, else Python stdlib `urllib.request` with gzip
    support) so broker WAF/Cloudflare layers never block requests.
  - Uses official broker SDKs (`fyers_apiv3` for REST `FyersModel` + `FyersDataSocket` WS,
    `upstox_client` for REST `OptionsApi`/`MarketQuoteApi`/`HistoryV3Api` + `MarketDataStreamerV3` WS,
    plus `kiteconnect` and `dhanhq` for WS) automatically when installed, with graceful
    browser-header HTTPS polling fallback.
  - Includes Newton-Raphson Implied Volatility solver + Black-Scholes Greeks fallback
    whenever a broker tick omits IV or Greeks.
"""

from __future__ import annotations

import csv
import gzip
import hashlib
import io
import json
import math
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

from scoring_engine import (
    Candle,
    ConstituentTick,
    FundamentalMacroState,
    MarketSnapshot,
    NIFTY_STRIKE_STEP,
    nearest_atm_strike,
    OptionStrikeRow,
    RISK_FREE_RATE,
    black_scholes_greeks,
)

IST = timezone(timedelta(hours=5, minutes=30))

TOP10_NSE_SYMBOLS: List[Tuple[str, float]] = [
    ("HDFCBANK", 9.95),
    ("ICICIBANK", 9.39),
    ("RELIANCE", 7.30),
    ("BHARTIARTL", 5.63),
    ("LT", 4.25),
    ("INFY", 3.92),
    ("SBIN", 3.73),
    ("AXISBANK", 3.28),
    ("KOTAKBANK", 3.19),
    ("BAJFINANCE", 2.40),
]


# ---------------------------------------------------------------------------
# Implied Volatility Solver & Live WebSocket Candle Aggregator
# ---------------------------------------------------------------------------

def solve_implied_volatility(
    market_price: float,
    spot: float,
    strike: float,
    t_years: float,
    option_type: str = "CE",
    r: float = RISK_FREE_RATE,
) -> float:
    """Solve annualized Implied Volatility (percentage, e.g., 15.8) via Newton-Raphson."""
    if spot <= 0 or strike <= 0:
        return 15.0
    intrinsic = max(0.0, (spot - strike) if option_type == "CE" else (strike - spot))
    if market_price <= intrinsic + 0.25 or t_years <= 1e-5:
        return 15.0

    sigma = 0.16
    sq_t = math.sqrt(max(t_years, 1e-5))
    for _ in range(30):
        price, _, _, _ = black_scholes_greeks(spot, strike, t_years, sigma, r=r, option_type=option_type)  # type: ignore[arg-type]
        diff = price - market_price
        if abs(diff) < 1e-3:
            break
        d1 = (math.log(spot / strike) + (r + 0.5 * sigma * sigma) * t_years) / (sigma * sq_t)
        vega = spot * (math.exp(-0.5 * d1 * d1) / math.sqrt(2.0 * math.pi)) * sq_t
        if vega < 1e-6:
            break
        sigma = max(0.04, min(1.50, sigma - diff / vega))
    return round(sigma * 100.0, 2)


def compute_dte_days(expiry_iso: str) -> float:
    """Compute fractional trading days remaining until 15:30 IST on expiry date."""
    try:
        exp_dt = datetime.strptime(expiry_iso, "%Y-%m-%d").replace(hour=15, minute=30, tzinfo=IST)
        now_dt = datetime.now(IST)
        diff_days = (exp_dt - now_dt).total_seconds() / 86400.0
        return max(0.15, round(diff_days, 2))
    except Exception:
        return 5.0


def format_expiry_label(expiry_iso: str) -> str:
    try:
        return datetime.strptime(expiry_iso, "%Y-%m-%d").strftime("%d %b %Y")
    except Exception:
        return expiry_iso


def next_tuesday_expiry_iso(ref: Optional[datetime] = None) -> str:
    """Return upcoming NSE Nifty 50 weekly Tuesday expiry in YYYY-MM-DD."""
    now = ref or datetime.now(IST)
    days_ahead = (1 - now.weekday()) % 7  # Tuesday = 1
    if days_ahead == 0 and now.hour >= 16:
        days_ahead = 7
    return (now + timedelta(days=days_ahead)).strftime("%Y-%m-%d")


def nse_bucket_hhmm(dt: datetime, timeframe_min: int) -> str:
    """Align intraday candle buckets to NSE 09:15 IST market open (e.g. 1h -> 09:15, 10:15, ...)."""
    tf = max(1, int(timeframe_min))
    mins = dt.hour * 60 + dt.minute
    open_mins = 9 * 60 + 15
    if mins >= open_mins:
        b = open_mins + ((mins - open_mins) // tf) * tf
    else:
        b = (mins // tf) * tf
    return f"{(b // 60) % 24:02d}:{b % 60:02d}"


class LiveCandleAggregator:
    """Thread-safe WebSocket tick -> OHLCV candle aggregator (NSE 09:15-aligned)."""

    def __init__(self, timeframe_min: int = 5, max_bars: int = 120) -> None:
        self.timeframe_min = max(1, timeframe_min)
        self.max_bars = max_bars
        self._lock = threading.Lock()
        self._candles: List[Candle] = []
        self._current_bucket: Optional[str] = None

    def seed(self, candles: List[Candle]) -> None:
        with self._lock:
            self._candles = list(candles[-self.max_bars :])
            if self._candles:
                last = self._candles[-1]
                self._current_bucket = f"{last.date or ''}|{last.timestamp}"
            else:
                self._current_bucket = None

    def on_tick(self, ltp: float, volume_delta: float = 0.0, ts: Optional[datetime] = None) -> None:
        if ltp <= 0:
            return
        now = ts or datetime.now(IST)
        date_str = now.strftime("%Y-%m-%d")
        label = nse_bucket_hhmm(now, self.timeframe_min)
        bkey = f"{date_str}|{label}"
        with self._lock:
            if self._candles and self._current_bucket == bkey:
                c = self._candles[-1]
                c.high = max(c.high, ltp)
                c.low = min(c.low, ltp)
                c.close = ltp
                c.volume += max(volume_delta, 100.0)
                if not c.date:
                    c.date = date_str
            else:
                self._current_bucket = bkey
                self._candles.append(Candle(label, ltp, ltp, ltp, ltp, max(volume_delta, 1000.0), date=date_str))
                if len(self._candles) > self.max_bars:
                    self._candles.pop(0)

    def snapshot(self) -> List[Candle]:
        with self._lock:
            return [Candle(c.timestamp, c.open, c.high, c.low, c.close, c.volume, date=c.date) for c in self._candles]


@dataclass
class BrokerConfig:
    broker: str
    expiry_iso: str = field(default_factory=next_tuesday_expiry_iso)
    timeframe_min: int = 5
    timeout_sec: float = 10.0


class BrokerAuthError(RuntimeError):
    """Raised when required broker credentials are missing or rejected."""


BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)


def _browser_headers(extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """Build HTTP headers with a standard desktop browser User-Agent so broker WAFs/Cloudflare accept requests."""
    merged: Dict[str, str] = {
        "User-Agent": BROWSER_USER_AGENT,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate",
        "Connection": "keep-alive",
    }
    if extra:
        merged.update(extra)
    return merged


def _http_json(
    url: str,
    headers: Dict[str, str],
    method: str = "GET",
    payload: Optional[dict] = None,
    timeout: float = 10.0,
) -> dict:
    """Perform an HTTPS JSON request using `requests` if installed (better TLS/WAF compatibility),
    falling back to `urllib` with standard browser User-Agent headers and gzip support.
    """
    req_headers = _browser_headers(headers)
    if payload is not None and "Content-Type" not in req_headers:
        req_headers["Content-Type"] = "application/json"

    try:
        import requests  # type: ignore
    except ImportError:
        requests = None

    if requests is not None:
        resp = requests.request(
            method=method.upper(),
            url=url,
            headers=req_headers,
            json=payload if payload is not None else None,
            timeout=timeout,
        )
        if resp.status_code >= 400:
            snippet = (resp.text or "").strip()[:240]
            raise RuntimeError(f"HTTP {resp.status_code} from {urllib.parse.urlparse(url).netloc}: {snippet or resp.reason}")
        return resp.json()

    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_bytes = resp.read()
            if resp.headers.get("Content-Encoding", "").lower() == "gzip" or raw_bytes[:2] == b"\x1f\x8b":
                raw_bytes = gzip.decompress(raw_bytes)
            return json.loads(raw_bytes.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        err_bytes = exc.read() if exc.fp else b""
        if err_bytes[:2] == b"\x1f\x8b":
            try:
                err_bytes = gzip.decompress(err_bytes)
            except Exception:
                pass
        snippet = err_bytes.decode("utf-8", errors="replace").strip()[:240]
        raise RuntimeError(f"HTTP {exc.code} from {urllib.parse.urlparse(url).netloc}: {snippet or exc.reason}") from exc


# ---------------------------------------------------------------------------
# Base Broker Adapter Interface
# ---------------------------------------------------------------------------

class BaseBrokerAdapter(ABC):
    name: str = "base"
    env_vars: Tuple[str, ...] = ()

    def __init__(self, config: BrokerConfig) -> None:
        self.config = config
        self.aggregator = LiveCandleAggregator(timeframe_min=config.timeframe_min)
        self._ws_thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._live_ticks: Dict[str, Dict[str, Any]] = {}
        self._tick_lock = threading.Lock()
        self._straddle_vwap: Optional[float] = None
        self._prev_net_near_oi: Optional[float] = None

    @classmethod
    def is_configured(cls) -> bool:
        return all(bool(os.environ.get(v, "").strip()) for v in cls.env_vars)

    def require_credentials(self) -> None:
        missing = [v for v in self.env_vars if not os.environ.get(v, "").strip()]
        if missing:
            raise BrokerAuthError(
                f"{self.name} adapter requires environment variables: {', '.join(missing)}. "
                f"See .env.example for setup."
            )

    def _update_tick(self, key: str, tick: Dict[str, Any]) -> None:
        with self._tick_lock:
            self._live_ticks[key] = tick

    def get_tick(self, key: str) -> Optional[Dict[str, Any]]:
        with self._tick_lock:
            return self._live_ticks.get(key)

    def start_websocket(self) -> bool:
        """Start background WebSocket live tick feed if broker SDK is installed."""
        self.require_credentials()
        if self._ws_thread and self._ws_thread.is_alive():
            return True
        self._stop_event.clear()
        self._ws_thread = threading.Thread(target=self._run_ws_loop, name=f"{self.name}-ws", daemon=True)
        self._ws_thread.start()
        return True

    def stop_websocket(self) -> None:
        self._stop_event.set()

    def _run_ws_loop(self) -> None:
        """Override in subclasses to connect official broker WebSocket streams."""
        return

    @abstractmethod
    def fetch_market_snapshot(self, macro_overrides: Optional[FundamentalMacroState] = None) -> MarketSnapshot:
        """Fetch live spot, futures, VIX, intraday candles & option chain."""

    def _default_fundamentals(
        self,
        constituents: Optional[List[ConstituentTick]] = None,
        bank_nifty_chg: float = 0.0,
    ) -> FundamentalMacroState:
        """Construct FundamentalMacroState from env / NSE EOD cache + live constituents."""
        cons = constituents or [ConstituentTick(sym, w, 0.0) for sym, w in TOP10_NSE_SYMBOLS]
        adv = sum(1 for c in cons if c.chg_pct > 0) * 5
        dec = max(0, 50 - adv)
        return FundamentalMacroState(
            fii_cash_cr=float(os.environ.get("FII_CASH_CR", "6305")),
            dii_cash_cr=float(os.environ.get("DII_CASH_CR", "-2306")),
            fii_fut_long_pct=float(os.environ.get("FII_FUT_LONG_PCT", "54.0")),
            bank_nifty_chg_pct=round(bank_nifty_chg, 2),
            advances=adv,
            declines=dec,
            usd_inr=float(os.environ.get("USD_INR", "92.74")),
            usd_inr_chg_pct=float(os.environ.get("USD_INR_CHG_PCT", "0.39")),
            brent_crude=float(os.environ.get("BRENT_CRUDE", "92.38")),
            brent_chg_pct=float(os.environ.get("BRENT_CHG_PCT", "2.15")),
            india_10y_yield=float(os.environ.get("INDIA_10Y_YIELD", "7.31")),
            gift_nifty_gap_pct=float(os.environ.get("GIFT_NIFTY_GAP_PCT", "0.15")),
            nifty_pe=float(os.environ.get("NIFTY_PE", "21.30")),
            nifty_pe_median=20.86,
            nifty_pb=3.21,
            rbi_repo_rate=5.50,
            rbi_stance=os.environ.get("RBI_STANCE", "Neutral"),  # type: ignore[arg-type]
            constituents=cons,
        )

    def _finalize_snapshot(
        self,
        spot: float,
        prev_close: float,
        pdh: float,
        pdl: float,
        fut_price: Optional[float],
        fut_oi: int,
        fut_oi_chg_pct: float,
        india_vix: float,
        india_vix_chg_pct: float,
        candles: List[Candle],
        chain: List[OptionStrikeRow],
        fundamentals: FundamentalMacroState,
        futures_contract: str = "",
        quote_expiry: str = "",
    ) -> MarketSnapshot:
        quote_expiry = quote_expiry or self.config.expiry_iso
        if not candles:
            now_lbl = datetime.now(IST).strftime("%H:%M")
            candles = [Candle(now_lbl, prev_close, max(prev_close, spot), min(prev_close, spot), spot, 150_000, date=datetime.now(IST).strftime('%Y-%m-%d'))]

        atm = nearest_atm_strike(spot)
        atm_row = min(chain, key=lambda r: abs(r.strike - atm))
        straddle = atm_row.ce_ltp + atm_row.pe_ltp
        if self._straddle_vwap is None:
            self._straddle_vwap = straddle
        else:
            self._straddle_vwap = self._straddle_vwap * 0.94 + straddle * 0.06

        futures_source = "quoted"
        if fut_price is None or not math.isfinite(fut_price) or fut_price <= 0:
            fut_price = spot + 15.0
            futures_source = "estimated"
            synthetic = atm_row.strike + atm_row.ce_ltp - atm_row.pe_ltp
            if atm_row.ce_has_price and atm_row.pe_has_price and abs(synthetic - spot) <= 180.0:
                fut_price = synthetic
                futures_source = "synthetic"
            futures_contract = ""

        near_rows = [r for r in chain if abs(r.strike - atm) <= 200] or chain
        net_near = sum(r.pe_chg_oi - r.ce_chg_oi for r in near_rows)
        denom_near = max(sum(abs(r.pe_chg_oi) + abs(r.ce_chg_oi) for r in near_rows), 1)
        level_shift = max(-1.0, min(1.0, (net_near / denom_near) * 1.4))
        if self._prev_net_near_oi is None:
            oi_shift = level_shift
        else:
            vel_shift = max(-1.0, min(1.0, (net_near - self._prev_net_near_oi) / 800_000.0))
            oi_shift = max(-1.0, min(1.0, 0.70 * level_shift + 0.30 * vel_shift))
        self._prev_net_near_oi = float(net_near)

        return MarketSnapshot(
            candles=candles,
            spot=round(spot, 2),
            prev_close=round(prev_close, 2),
            pdh=round(pdh, 2),
            pdl=round(pdl, 2),
            pdc=round(prev_close, 2),
            futures_price=round(fut_price, 2),
            futures_source=futures_source,
            futures_contract=futures_contract,
            futures_oi=fut_oi,
            futures_oi_chg_pct=round(fut_oi_chg_pct, 2),
            india_vix=round(india_vix, 2),
            india_vix_chg_pct=round(india_vix_chg_pct, 2),
            iv_percentile=round(max(5.0, min(95.0, ((india_vix - 9.0) / 18.0) * 100.0)), 1),
            dte_days=compute_dte_days(quote_expiry),
            expiry_label=format_expiry_label(quote_expiry),
            entry_block_reason=(
                f"Received {quote_expiry} quotes for selected expiry {self.config.expiry_iso}. Select the quoted expiry."
                if quote_expiry != self.config.expiry_iso else ""
            ),
            straddle_vwap=round(self._straddle_vwap, 2),
            oi_shift_score=round(oi_shift, 2),
            option_chain=sorted(chain, key=lambda r: r.strike),
            fundamentals=fundamentals,
        )


# ---------------------------------------------------------------------------
# 1. ZERODHA KITE CONNECT v3 ADAPTER
# ---------------------------------------------------------------------------

class ZerodhaKiteAdapter(BaseBrokerAdapter):
    """Zerodha Kite Connect v3 REST + KiteTicker WebSocket adapter.

    Env Vars:
      KITE_API_KEY       — Kite Connect App API Key
      KITE_ACCESS_TOKEN  — Daily generated Kite access token
    """

    name = "zerodha"
    env_vars = ("KITE_API_KEY", "KITE_ACCESS_TOKEN")
    BASE_URL = "https://api.kite.trade"

    NIFTY_TOKEN = 256265
    BANKNIFTY_TOKEN = 260105
    INDIAVIX_TOKEN = 264969

    def __init__(self, config: BrokerConfig) -> None:
        super().__init__(config)
        self._nfo_cache: Optional[List[Dict[str, str]]] = None

    def _headers(self) -> Dict[str, str]:
        return {
            "X-Kite-Version": "3",
            "Authorization": f"token {os.environ['KITE_API_KEY']}:{os.environ['KITE_ACCESS_TOKEN']}",
        }

    def _load_nfo_instruments(self) -> List[Dict[str, str]]:
        if self._nfo_cache is not None:
            return self._nfo_cache
        req = urllib.request.Request(f"{self.BASE_URL}/instruments/NFO", headers=_browser_headers(self._headers()))
        with urllib.request.urlopen(req, timeout=self.config.timeout_sec) as resp:
            raw_bytes = resp.read()
            if resp.headers.get("Content-Encoding", "").lower() == "gzip" or raw_bytes[:2] == b"\x1f\x8b":
                raw_bytes = gzip.decompress(raw_bytes)
            text = raw_bytes.decode("utf-8")
        rows = [r for r in csv.DictReader(io.StringIO(text)) if r.get("name") == "NIFTY"]
        self._nfo_cache = rows
        return rows

    @staticmethod
    def parse_zerodha_quotes(
        quotes: Dict[str, Any],
        strike_symbol_map: Dict[int, Tuple[str, str]],
        spot: float,
        dte_days: float,
    ) -> List[OptionStrikeRow]:
        """Normalize Kite `/quote` response map into 13-strike OptionStrikeRow list."""
        t_years = dte_days / 365.0
        rows: List[OptionStrikeRow] = []
        for strike, (ce_key, pe_key) in sorted(strike_symbol_map.items()):
            ce = quotes.get(ce_key, {})
            pe = quotes.get(pe_key, {})
            ce_ltp = float(ce.get("last_price", 0.05) or 0.05)
            pe_ltp = float(pe.get("last_price", 0.05) or 0.05)
            ce_prev = float((ce.get("ohlc") or {}).get("close", ce_ltp) or ce_ltp)
            pe_prev = float((pe.get("ohlc") or {}).get("close", pe_ltp) or pe_ltp)

            ce_iv = solve_implied_volatility(ce_ltp, spot, strike, t_years, "CE")
            pe_iv = solve_implied_volatility(pe_ltp, spot, strike, t_years, "PE")
            _, ce_d, ce_g, ce_th = black_scholes_greeks(spot, strike, t_years, ce_iv / 100.0, option_type="CE")
            _, pe_d, pe_g, pe_th = black_scholes_greeks(spot, strike, t_years, pe_iv / 100.0, option_type="PE")

            ce_oi = int(ce.get("oi", 0) or 0)
            pe_oi = int(pe.get("oi", 0) or 0)
            ce_day_low_oi = int(ce.get("oi_day_low", ce_oi) or ce_oi)
            pe_day_low_oi = int(pe.get("oi_day_low", pe_oi) or pe_oi)

            rows.append(OptionStrikeRow(
                ce_has_price=float(ce.get("last_price") or 0) > 0,
                pe_has_price=float(pe.get("last_price") or 0) > 0,
                strike=strike,
                ce_oi=ce_oi,
                ce_chg_oi=ce_oi - ce_day_low_oi,
                ce_iv=ce_iv,
                ce_ltp=round(ce_ltp, 2),
                ce_prev_ltp=round(ce_prev, 2),
                ce_bid_qty=int(ce.get("buy_quantity", 1) or 1),
                ce_ask_qty=int(ce.get("sell_quantity", 1) or 1),
                ce_delta=round(ce_d, 3),
                ce_gamma=round(ce_g, 6),
                ce_theta=round(ce_th, 2),
                pe_oi=pe_oi,
                pe_chg_oi=pe_oi - pe_day_low_oi,
                pe_iv=pe_iv,
                pe_ltp=round(pe_ltp, 2),
                pe_prev_ltp=round(pe_prev, 2),
                pe_bid_qty=int(pe.get("buy_quantity", 1) or 1),
                pe_ask_qty=int(pe.get("sell_quantity", 1) or 1),
                pe_delta=round(pe_d, 3),
                pe_gamma=round(pe_g, 6),
                pe_theta=round(pe_th, 2),
            ))
        return rows

    def _run_ws_loop(self) -> None:
        try:
            from kiteconnect import KiteTicker  # type: ignore
        except ImportError:
            return
        kws = KiteTicker(os.environ["KITE_API_KEY"], os.environ["KITE_ACCESS_TOKEN"])
        tokens = [self.NIFTY_TOKEN, self.BANKNIFTY_TOKEN, self.INDIAVIX_TOKEN]

        def on_ticks(ws: Any, ticks: List[dict]) -> None:
            for t in ticks:
                tok = t.get("instrument_token")
                ltp = float(t.get("last_price", 0.0) or 0.0)
                self._update_tick(str(tok), t)
                if tok == self.NIFTY_TOKEN and ltp > 0:
                    self.aggregator.on_tick(ltp, float(t.get("volume_traded", 0) or 0))
            if self._stop_event.is_set():
                ws.close()

        def on_connect(ws: Any, _: Any) -> None:
            ws.subscribe(tokens)
            ws.set_mode(ws.MODE_FULL, tokens)

        kws.on_ticks = on_ticks
        kws.on_connect = on_connect
        kws.connect(threaded=False)

    def fetch_market_snapshot(self, macro_overrides: Optional[FundamentalMacroState] = None) -> MarketSnapshot:
        self.require_credentials()
        base_syms = ["NSE:NIFTY 50", "NSE:INDIA VIX", "NSE:NIFTY BANK"] + [f"NSE:{s}" for s, _ in TOP10_NSE_SYMBOLS]
        q_str = "&".join(f"i={urllib.parse.quote(s)}" for s in base_syms)
        base_resp = _http_json(f"{self.BASE_URL}/quote?{q_str}", self._headers(), timeout=self.config.timeout_sec)
        data = base_resp.get("data", {})

        nifty_q = data.get("NSE:NIFTY 50", {})
        vix_q = data.get("NSE:INDIA VIX", {})
        bnf_q = data.get("NSE:NIFTY BANK", {})
        spot = float(nifty_q.get("last_price", 25893.25))
        ohlc = nifty_q.get("ohlc", {})
        prev_close = float(ohlc.get("close", spot))
        pdh = float(ohlc.get("high", spot + 80))
        pdl = float(ohlc.get("low", spot - 80))

        vix = float(vix_q.get("last_price", 15.75))
        vix_prev = float((vix_q.get("ohlc") or {}).get("close", vix) or vix)
        vix_chg = ((vix - vix_prev) / max(vix_prev, 1.0)) * 100.0

        bnf_ltp = float(bnf_q.get("last_price", 63000.0))
        bnf_prev = float((bnf_q.get("ohlc") or {}).get("close", bnf_ltp) or bnf_ltp)
        bnf_chg = ((bnf_ltp - bnf_prev) / max(bnf_prev, 1.0)) * 100.0

        constituents: List[ConstituentTick] = []
        for sym, w in TOP10_NSE_SYMBOLS:
            cq = data.get(f"NSE:{sym}", {})
            cltp = float(cq.get("last_price", 0.0) or 0.0)
            cprev = float((cq.get("ohlc") or {}).get("close", cltp) or cltp or 1.0)
            constituents.append(ConstituentTick(sym, w, round(((cltp - cprev) / cprev) * 100.0, 2)))

        # Resolve active near-month future & ATM +/- 6 option strikes
        atm = nearest_atm_strike(spot)
        nfo_rows = self._load_nfo_instruments()
        futs = sorted([r for r in nfo_rows if r.get("instrument_type") == "FUT"], key=lambda r: r.get("expiry", ""))
        fut_sym = f"NFO:{futs[0]['tradingsymbol']}" if futs else ""

        strike_map: Dict[int, Tuple[str, str]] = {}
        opt_syms: List[str] = [fut_sym] if fut_sym else []
        for off in range(-6, 7):
            k = atm + off * NIFTY_STRIKE_STEP
            ce_r = next((r for r in nfo_rows if r.get("expiry") == self.config.expiry_iso and float(r.get("strike", 0)) == k and r.get("instrument_type") == "CE"), None)
            pe_r = next((r for r in nfo_rows if r.get("expiry") == self.config.expiry_iso and float(r.get("strike", 0)) == k and r.get("instrument_type") == "PE"), None)
            if ce_r and pe_r:
                ck, pk = f"NFO:{ce_r['tradingsymbol']}", f"NFO:{pe_r['tradingsymbol']}"
                strike_map[k] = (ck, pk)
                opt_syms.extend([ck, pk])

        opt_q = "&".join(f"i={urllib.parse.quote(s)}" for s in opt_syms)
        opt_resp = _http_json(f"{self.BASE_URL}/quote?{opt_q}", self._headers(), timeout=self.config.timeout_sec).get("data", {})
        fut_q = opt_resp.get(fut_sym, {}) if fut_sym else {}
        fut_price = float(fut_q.get("last_price") or 0)
        fut_oi = int(fut_q.get("oi", 1_45_00_000) or 1_45_00_000)

        dte = compute_dte_days(self.config.expiry_iso)
        chain = self.parse_zerodha_quotes(opt_resp, strike_map, spot, dte)
        self.aggregator.on_tick(spot)
        fundamentals = macro_overrides or self._default_fundamentals(constituents, bnf_chg)
        return self._finalize_snapshot(spot, prev_close, pdh, pdl, fut_price, fut_oi, 0.0, vix, vix_chg, self.aggregator.snapshot(), chain, fundamentals, fut_sym)


# ---------------------------------------------------------------------------
# 2. DHANHQ v2 ADAPTER
# ---------------------------------------------------------------------------

class DhanHQAdapter(BaseBrokerAdapter):
    """DhanHQ v2 REST Option Chain (with pre-computed Greeks) + Live Market Feed WS.

    Env Vars:
      DHAN_CLIENT_ID     — Dhan Client ID
      DHAN_ACCESS_TOKEN  — DhanHQ v2 Access Token
    """

    name = "dhan"
    env_vars = ("DHAN_CLIENT_ID", "DHAN_ACCESS_TOKEN")
    BASE_URL = "https://api.dhan.co/v2"
    NIFTY_SCRIP_ID = 13  # NSE NIFTY 50 Index Security ID on IDX_I

    def _headers(self) -> Dict[str, str]:
        return {
            "access-token": os.environ["DHAN_ACCESS_TOKEN"],
            "client-id": os.environ["DHAN_CLIENT_ID"],
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

    @staticmethod
    def parse_dhan_option_chain(payload: Dict[str, Any], dte_days: float) -> Tuple[float, List[OptionStrikeRow]]:
        """Parse DhanHQ `/v2/optionchain` response (includes live Greeks & OI)."""
        data = payload.get("data", payload)
        spot = float(data.get("last_price", 25893.25) or 25893.25)
        oc = data.get("oc", {})
        atm = nearest_atm_strike(spot)
        t_years = dte_days / 365.0
        rows: List[OptionStrikeRow] = []

        for strike_str, legs in oc.items():
            k = int(round(float(strike_str)))
            if abs(k - atm) > 6 * NIFTY_STRIKE_STEP:
                continue
            ce = legs.get("ce", {}) or {}
            pe = legs.get("pe", {}) or {}
            ce_g = ce.get("greeks", {}) or {}
            pe_g = pe.get("greeks", {}) or {}

            ce_ltp = float(ce.get("last_price", 0.05) or 0.05)
            pe_ltp = float(pe.get("last_price", 0.05) or 0.05)
            ce_iv = float(ce.get("implied_volatility", 0.0) or 0.0) or solve_implied_volatility(ce_ltp, spot, k, t_years, "CE")
            pe_iv = float(pe.get("implied_volatility", 0.0) or 0.0) or solve_implied_volatility(pe_ltp, spot, k, t_years, "PE")

            # Use Dhan pre-computed Greeks if non-zero, otherwise BS fallback
            _, bs_cd, bs_cg, bs_cth = black_scholes_greeks(spot, k, t_years, ce_iv / 100.0, option_type="CE")
            _, bs_pd, bs_pg, bs_pth = black_scholes_greeks(spot, k, t_years, pe_iv / 100.0, option_type="PE")

            ce_oi = int(ce.get("oi", 0) or 0)
            ce_prev_oi = int(ce.get("previous_oi", ce_oi) or ce_oi)
            pe_oi = int(pe.get("oi", 0) or 0)
            pe_prev_oi = int(pe.get("previous_oi", pe_oi) or pe_oi)

            rows.append(OptionStrikeRow(
                ce_has_price=float(ce.get("last_price") or 0) > 0,
                pe_has_price=float(pe.get("last_price") or 0) > 0,
                strike=k,
                ce_oi=ce_oi,
                ce_chg_oi=ce_oi - ce_prev_oi,
                ce_iv=round(ce_iv, 2),
                ce_ltp=round(ce_ltp, 2),
                ce_prev_ltp=round(float(ce.get("previous_close_price", ce_ltp) or ce_ltp), 2),
                ce_bid_qty=int(ce.get("top_bid_quantity", 1) or 1),
                ce_ask_qty=int(ce.get("top_ask_quantity", 1) or 1),
                ce_delta=round(float(ce_g.get("delta") or bs_cd), 3),
                ce_gamma=round(float(ce_g.get("gamma") or bs_cg), 6),
                ce_theta=round(float(ce_g.get("theta") or bs_cth), 2),
                pe_oi=pe_oi,
                pe_chg_oi=pe_oi - pe_prev_oi,
                pe_iv=round(pe_iv, 2),
                pe_ltp=round(pe_ltp, 2),
                pe_prev_ltp=round(float(pe.get("previous_close_price", pe_ltp) or pe_ltp), 2),
                pe_bid_qty=int(pe.get("top_bid_quantity", 1) or 1),
                pe_ask_qty=int(pe.get("top_ask_quantity", 1) or 1),
                pe_delta=round(float(pe_g.get("delta") or bs_pd), 3),
                pe_gamma=round(float(pe_g.get("gamma") or bs_pg), 6),
                pe_theta=round(float(pe_g.get("theta") or bs_pth), 2),
            ))
        return spot, sorted(rows, key=lambda r: r.strike)

    def _run_ws_loop(self) -> None:
        try:
            from dhanhq import marketfeed  # type: ignore
        except ImportError:
            return
        instruments = [(marketfeed.IDX, str(self.NIFTY_SCRIP_ID), marketfeed.Full)]
        feed = marketfeed.DhanFeed(os.environ["DHAN_CLIENT_ID"], os.environ["DHAN_ACCESS_TOKEN"], instruments, version="v2")
        while not self._stop_event.is_set():
            feed.run_forever()
            packet = feed.get_data()
            if isinstance(packet, dict) and packet.get("LTP"):
                ltp = float(packet["LTP"])
                self._update_tick("NIFTY", packet)
                self.aggregator.on_tick(ltp, float(packet.get("volume", 0) or 0))

    def fetch_market_snapshot(self, macro_overrides: Optional[FundamentalMacroState] = None) -> MarketSnapshot:
        self.require_credentials()
        oc_payload = _http_json(
            f"{self.BASE_URL}/optionchain",
            self._headers(),
            method="POST",
            payload={"UnderlyingScrip": self.NIFTY_SCRIP_ID, "UnderlyingSeg": "IDX_I", "Expiry": self.config.expiry_iso},
            timeout=self.config.timeout_sec,
        )
        dte = compute_dte_days(self.config.expiry_iso)
        spot, chain = self.parse_dhan_option_chain(oc_payload, dte)

        # Fetch intraday candles for NIFTY IDX_I
        today_str = datetime.now(IST).strftime("%Y-%m-%d")
        candles = self.aggregator.snapshot()
        try:
            hist = _http_json(
                f"{self.BASE_URL}/charts/intraday",
                self._headers(),
                method="POST",
                payload={
                    "securityId": str(self.NIFTY_SCRIP_ID),
                    "exchangeSegment": "IDX_I",
                    "instrument": "INDEX",
                    "interval": str(self.config.timeframe_min),
                    "fromDate": f"{today_str} 09:15:00",
                    "toDate": f"{today_str} 15:30:00",
                },
                timeout=self.config.timeout_sec,
            )
            opens, highs, lows, closes, vols, ts_list = (
                hist.get("open", []), hist.get("high", []), hist.get("low", []),
                hist.get("close", []), hist.get("volume", []), hist.get("timestamp", []),
            )
            parsed = [
                Candle(datetime.fromtimestamp(t, IST).strftime("%H:%M"), float(o), float(h), float(l), float(c), float(v or 120000), date=datetime.fromtimestamp(t, IST).strftime("%Y-%m-%d"))
                for o, h, l, c, v, t in zip(opens, highs, lows, closes, vols, ts_list)
            ]
            if parsed:
                self.aggregator.seed(parsed)
                candles = parsed
        except Exception:
            self.aggregator.on_tick(spot)
            candles = self.aggregator.snapshot()

        prev_close = candles[0].open if candles else spot
        pdh = max((c.high for c in candles), default=spot + 80)
        pdl = min((c.low for c in candles), default=spot - 80)
        atm_iv = chain[len(chain) // 2].ce_iv if chain else 15.75
        fundamentals = macro_overrides or self._default_fundamentals()
        return self._finalize_snapshot(spot, prev_close, pdh, pdl, None, 1_48_00_000, 0.0, atm_iv, 0.0, candles, chain, fundamentals)


# ---------------------------------------------------------------------------
# 3. UPSTOX API v2 / v3 ADAPTER
# ---------------------------------------------------------------------------

class UpstoxAdapter(BaseBrokerAdapter):
    """Upstox v2/v3 Option Chain (with Greeks) + Official `upstox-python-sdk` REST & MarketDataStreamerV3 WS.

    Automatically uses the official `upstox_client` SDK (`OptionsApi`, `MarketQuoteApi`,
    `HistoryV3Api`) when installed (`pip install upstox-python-sdk`), and falls back to
    HTTPS with desktop browser `User-Agent` headers (`requests` if installed, else `urllib`)
    so Cloudflare/WAF layers never block requests.

    Env Vars:
      UPSTOX_ACCESS_TOKEN — OAuth2 access token (raw JWT or `Bearer <JWT>` — both accepted)
    """

    name = "upstox"
    env_vars = ("UPSTOX_ACCESS_TOKEN",)
    BASE_URL = "https://api.upstox.com"
    NIFTY_KEY = "NSE_INDEX|Nifty 50"
    VIX_KEY = "NSE_INDEX|India VIX"
    BNF_KEY = "NSE_INDEX|Nifty Bank"

    def __init__(self, config: BrokerConfig) -> None:
        super().__init__(config)
        self._sdk_module: Any = None
        self._sdk_api_client: Any = None
        self._sdk_token_key: Optional[str] = None

    @staticmethod
    def _clean_token() -> str:
        """Return raw Upstox OAuth2 token, stripping any accidental leading 'Bearer ' prefix."""
        tok = os.environ.get("UPSTOX_ACCESS_TOKEN", "").strip()
        if tok.lower().startswith("bearer "):
            tok = tok[7:].strip()
        return tok

    @classmethod
    def is_configured(cls) -> bool:
        return bool(cls._clean_token())

    def require_credentials(self) -> None:
        if not self._clean_token():
            raise BrokerAuthError(
                f"{self.name} adapter requires environment variables: UPSTOX_ACCESS_TOKEN. "
                f"See .env.example for setup."
            )

    def _headers(self) -> Dict[str, str]:
        return _browser_headers({
            "Authorization": f"Bearer {self._clean_token()}",
            "Accept": "application/json",
        })

    def _get_sdk(self) -> Tuple[Optional[Any], Optional[Any]]:
        """Return (upstox_client_module, configured ApiClient) when `upstox-python-sdk` is installed."""
        tok = self._clean_token()
        if self._sdk_module is not None and self._sdk_api_client is not None and self._sdk_token_key == tok:
            return self._sdk_module, self._sdk_api_client
        try:
            import upstox_client  # type: ignore
        except ImportError:
            return None, None
        try:
            cfg = upstox_client.Configuration()
            cfg.access_token = tok
            api_client = upstox_client.ApiClient(cfg)
            # Ensure even SDK requests present a standard desktop browser User-Agent
            try:
                api_client.user_agent = BROWSER_USER_AGENT
            except Exception:
                pass
            self._sdk_module = upstox_client
            self._sdk_api_client = api_client
            self._sdk_token_key = tok
            return upstox_client, api_client
        except Exception:
            return None, None

    @classmethod
    def _sdk_to_dict(cls, obj: Any) -> Any:
        """Convert upstox_client OpenAPI model objects recursively into plain Python dicts/lists."""
        if obj is None or isinstance(obj, (str, int, float, bool)):
            return obj
        if hasattr(obj, "to_dict") and callable(obj.to_dict):
            return cls._sdk_to_dict(obj.to_dict())
        if isinstance(obj, dict):
            return {k: cls._sdk_to_dict(v) for k, v in obj.items()}
        if isinstance(obj, (list, tuple)):
            return [cls._sdk_to_dict(v) for v in obj]
        return obj

    @staticmethod
    def _check_upstox_error(payload: Any, label: str) -> Dict[str, Any]:
        if not isinstance(payload, dict):
            raise RuntimeError(f"Upstox {label} returned unexpected payload: {type(payload).__name__}")
        if str(payload.get("status", "")).lower() == "error":
            errors = payload.get("errors") or []
            if isinstance(errors, list) and errors:
                first = errors[0] if isinstance(errors[0], dict) else {"message": str(errors[0])}
                code = str(first.get("errorCode") or first.get("error_code") or "")
                msg = str(first.get("message") or str(errors))
            else:
                code = str(payload.get("errorCode") or "")
                msg = str(payload.get("message") or payload)
            if code in ("UDAPI100050", "401", "403") or "token" in msg.lower() or "auth" in msg.lower() or "unauthor" in msg.lower():
                raise BrokerAuthError(f"Upstox {label} auth error ({code or '401'}): {msg}")
            raise RuntimeError(f"Upstox {label} error ({code}): {msg}")
        return payload

    @classmethod
    def _raise_sdk_exception(cls, exc: Exception, label: str) -> None:
        """Translate upstox_client ApiException (or HTTP errors) into BrokerAuthError / RuntimeError."""
        status = getattr(exc, "status", None)
        body = getattr(exc, "body", "") or ""
        if isinstance(body, bytes):
            body = body.decode("utf-8", errors="replace")
        if body:
            try:
                parsed = json.loads(body)
                cls._check_upstox_error(parsed, label)
            except (BrokerAuthError, RuntimeError):
                raise
            except Exception:
                pass
        msg = f"{body or exc}".strip()[:240]
        if status in (401, 403) or "UDAPI100050" in msg or "invalid token" in msg.lower() or "unauthorized" in msg.lower():
            raise BrokerAuthError(f"Upstox {label} auth error (HTTP {status or '401'}): {msg}") from exc
        raise RuntimeError(f"Upstox {label} error (HTTP {status or 'err'}): {msg}") from exc

    @staticmethod
    def parse_upstox_option_chain(payload: Dict[str, Any], dte_days: float) -> Tuple[float, List[OptionStrikeRow]]:
        """Parse Upstox `/v2/option/chain` response into 13-strike OptionStrikeRow list."""
        items = payload.get("data", [])
        if not items:
            return 25893.25, []
        spot = float(items[0].get("underlying_spot_price", 25893.25) or 25893.25)
        atm = nearest_atm_strike(spot)
        t_years = dte_days / 365.0
        rows: List[OptionStrikeRow] = []

        for item in items:
            k = int(round(float(item.get("strike_price", 0))))
            if abs(k - atm) > 6 * NIFTY_STRIKE_STEP:
                continue
            ce_obj = item.get("call_options", {}) or {}
            pe_obj = item.get("put_options", {}) or {}
            cm = ce_obj.get("market_data", {}) or {}
            cg = ce_obj.get("option_greeks", {}) or {}
            pm = pe_obj.get("market_data", {}) or {}
            pg = pe_obj.get("option_greeks", {}) or {}

            ce_ltp = float(cm.get("ltp", 0.05) or 0.05)
            pe_ltp = float(pm.get("ltp", 0.05) or 0.05)
            ce_iv = float(cg.get("iv", 0.0) or 0.0) or solve_implied_volatility(ce_ltp, spot, k, t_years, "CE")
            pe_iv = float(pg.get("iv", 0.0) or 0.0) or solve_implied_volatility(pe_ltp, spot, k, t_years, "PE")

            _, bs_cd, bs_cg, bs_cth = black_scholes_greeks(spot, k, t_years, ce_iv / 100.0, option_type="CE")
            _, bs_pd, bs_pg, bs_pth = black_scholes_greeks(spot, k, t_years, pe_iv / 100.0, option_type="PE")

            ce_oi = int(cm.get("oi", 0) or 0)
            ce_prev_oi = int(cm.get("prev_oi", ce_oi) or ce_oi)
            pe_oi = int(pm.get("oi", 0) or 0)
            pe_prev_oi = int(pm.get("prev_oi", pe_oi) or pe_oi)

            rows.append(OptionStrikeRow(
                ce_has_price=float(cm.get("ltp") or 0) > 0,
                pe_has_price=float(pm.get("ltp") or 0) > 0,
                strike=k,
                ce_oi=ce_oi,
                ce_chg_oi=ce_oi - ce_prev_oi,
                ce_iv=round(ce_iv, 2),
                ce_ltp=round(ce_ltp, 2),
                ce_prev_ltp=round(float(cm.get("close_price", ce_ltp) or ce_ltp), 2),
                ce_bid_qty=int(cm.get("bid_qty", 1) or 1),
                ce_ask_qty=int(cm.get("ask_qty", 1) or 1),
                ce_delta=round(float(cg.get("delta") or bs_cd), 3),
                ce_gamma=round(float(cg.get("gamma") or bs_cg), 6),
                ce_theta=round(float(cg.get("theta") or bs_cth), 2),
                pe_oi=pe_oi,
                pe_chg_oi=pe_oi - pe_prev_oi,
                pe_iv=round(pe_iv, 2),
                pe_ltp=round(pe_ltp, 2),
                pe_prev_ltp=round(float(pm.get("close_price", pe_ltp) or pe_ltp), 2),
                pe_bid_qty=int(pm.get("bid_qty", 1) or 1),
                pe_ask_qty=int(pm.get("ask_qty", 1) or 1),
                pe_delta=round(float(pg.get("delta") or bs_pd), 3),
                pe_gamma=round(float(pg.get("gamma") or bs_pg), 6),
                pe_theta=round(float(pg.get("theta") or bs_pth), 2),
            ))
        return spot, sorted(rows, key=lambda r: r.strike)

    def _run_ws_loop(self) -> None:
        try:
            import upstox_client  # type: ignore
        except ImportError:
            return
        cfg = upstox_client.Configuration()
        cfg.access_token = self._clean_token()
        streamer = upstox_client.MarketDataStreamerV3(
            upstox_client.ApiClient(cfg),
            [self.NIFTY_KEY, self.VIX_KEY, self.BNF_KEY],
            "full",
        )

        def on_message(msg: dict) -> None:
            feeds = msg.get("feeds", {}) if isinstance(msg, dict) else {}
            if self.NIFTY_KEY in feeds:
                ff = feeds[self.NIFTY_KEY].get("fullFeed", {}).get("indexFF", {}).get("ltpc", {})
                ltp = float(ff.get("ltp", 0.0) or 0.0)
                if ltp > 0:
                    self._update_tick(self.NIFTY_KEY, ff)
                    self.aggregator.on_tick(ltp)
            if self._stop_event.is_set():
                streamer.disconnect()

        streamer.on("message", on_message)
        streamer.connect()

    def _fetch_option_chain_raw(
        self,
        sdk_mod: Optional[Any],
        api_client: Optional[Any],
        expiry_param: str,
    ) -> Dict[str, Any]:
        if sdk_mod is not None and api_client is not None and hasattr(sdk_mod, "OptionsApi"):
            try:
                opt_api = sdk_mod.OptionsApi(api_client)
                resp = opt_api.get_put_call_option_chain(self.NIFTY_KEY, expiry_param)
                return self._check_upstox_error(self._sdk_to_dict(resp), "optionchain")
            except (BrokerAuthError, RuntimeError):
                raise
            except Exception as exc:
                self._raise_sdk_exception(exc, "optionchain")
        qs = urllib.parse.urlencode({"instrument_key": self.NIFTY_KEY, "expiry_date": expiry_param})
        payload = _http_json(f"{self.BASE_URL}/v2/option/chain?{qs}", self._headers(), timeout=self.config.timeout_sec)
        return self._check_upstox_error(payload, "optionchain")

    def _discover_nearest_expiry(self, sdk_mod: Optional[Any], api_client: Optional[Any]) -> Optional[str]:
        """Discover the nearest active NIFTY option expiry directly from Upstox option contracts."""
        try:
            if sdk_mod is not None and api_client is not None and hasattr(sdk_mod, "OptionsApi"):
                raw = self._sdk_to_dict(sdk_mod.OptionsApi(api_client).get_option_contracts(self.NIFTY_KEY))
            else:
                qs = urllib.parse.urlencode({"instrument_key": self.NIFTY_KEY})
                raw = _http_json(f"{self.BASE_URL}/v2/option/contract?{qs}", self._headers(), timeout=self.config.timeout_sec)
            items = raw.get("data", []) if isinstance(raw, dict) else []
            today_str = datetime.now(IST).strftime("%Y-%m-%d")
            expiries = sorted({str(it.get("expiry", "")).strip() for it in items if isinstance(it, dict) and it.get("expiry")})
            upcoming = [e for e in expiries if e >= today_str]
            return upcoming[0] if upcoming else (expiries[0] if expiries else None)
        except Exception:
            return None

    def _fetch_candles_raw(
        self,
        sdk_mod: Optional[Any],
        api_client: Optional[Any],
    ) -> List[Any]:
        """Fetch intraday candles via Upstox V3 API (supporting 1/3/5/15/30m natively),
        automatically falling back to 5-day V3 Historical Candles (for pre-open/after-hours/weekends)
        and legacy V2 Intraday if needed.
        """
        tf = max(1, min(300, int(self.config.timeframe_min)))
        now_ist = datetime.now(IST)
        today_str = now_ist.strftime("%Y-%m-%d")
        from_str = (now_ist - timedelta(days=5)).strftime("%Y-%m-%d")
        key_enc = urllib.parse.quote(self.NIFTY_KEY, safe="")

        # 1. Preferred: Upstox Candle Data V3 (Intraday -> fallback 5-day Historical)
        if sdk_mod is not None and api_client is not None and hasattr(sdk_mod, "HistoryV3Api"):
            hist_v3 = sdk_mod.HistoryV3Api(api_client)
            try:
                resp = self._sdk_to_dict(hist_v3.get_intra_day_candle_data(self.NIFTY_KEY, "minutes", str(tf)))
                raw_c = (resp.get("data") or {}).get("candles") or []
                if raw_c:
                    return raw_c
            except Exception:
                pass
            try:
                resp = self._sdk_to_dict(hist_v3.get_historical_candle_data1(self.NIFTY_KEY, "minutes", str(tf), today_str, from_str))
                raw_c = (resp.get("data") or {}).get("candles") or []
                if raw_c:
                    return raw_c
            except Exception:
                pass
        else:
            try:
                resp = _http_json(
                    f"{self.BASE_URL}/v3/historical-candle/intraday/{key_enc}/minutes/{tf}",
                    self._headers(),
                    timeout=self.config.timeout_sec,
                )
                raw_c = (resp.get("data") or {}).get("candles") or []
                if raw_c:
                    return raw_c
            except Exception:
                pass
            try:
                resp = _http_json(
                    f"{self.BASE_URL}/v3/historical-candle/{key_enc}/minutes/{tf}/{today_str}/{from_str}",
                    self._headers(),
                    timeout=self.config.timeout_sec,
                )
                raw_c = (resp.get("data") or {}).get("candles") or []
                if raw_c:
                    return raw_c
            except Exception:
                pass

        # 2. Legacy V2 fallback (older SDKs / accounts)
        interval_v2 = f"{tf}minute" if tf in (1, 30) else "1minute"
        if sdk_mod is not None and api_client is not None and hasattr(sdk_mod, "HistoryApi"):
            try:
                hist_v2 = sdk_mod.HistoryApi(api_client)
                resp = self._sdk_to_dict(hist_v2.get_intra_day_candle_data(self.NIFTY_KEY, interval_v2, "2.0"))
                return (resp.get("data") or {}).get("candles") or []
            except Exception:
                return []
        try:
            resp = _http_json(
                f"{self.BASE_URL}/v2/historical-candle/intraday/{key_enc}/{interval_v2}",
                self._headers(),
                timeout=self.config.timeout_sec,
            )
            return (resp.get("data") or {}).get("candles") or []
        except Exception:
            return []

    def fetch_market_snapshot(self, macro_overrides: Optional[FundamentalMacroState] = None) -> MarketSnapshot:
        self.require_credentials()
        sdk_mod, api_client = self._get_sdk()

        # 1. Option Chain (prefers official upstox_client SDK, else browser-header HTTPS)
        # Auto-recovers if the configured expiry date is a holiday/inactive via 'current_week' & contract discovery.
        queried_expiry = self.config.expiry_iso
        oc_payload = self._fetch_option_chain_raw(sdk_mod, api_client, self.config.expiry_iso)
        if not (oc_payload.get("data") or []):
            try:
                alt = self._fetch_option_chain_raw(sdk_mod, api_client, "current_week")
                if alt.get("data"):
                    oc_payload = alt
                    queried_expiry = ""
            except BrokerAuthError:
                raise
            except Exception:
                pass
        if not (oc_payload.get("data") or []):
            discovered = self._discover_nearest_expiry(sdk_mod, api_client)
            if discovered and discovered != self.config.expiry_iso:
                queried_expiry = discovered
                oc_payload = self._fetch_option_chain_raw(sdk_mod, api_client, discovered)

        items = oc_payload.get("data") or []
        expiries = {str(row["expiry"])[:10] for row in items if row.get("expiry")}
        if len(expiries) > 1:
            raise RuntimeError("Upstox returned mixed option expiries.")
        resolved_expiry = next(iter(expiries), queried_expiry)
        if not resolved_expiry:
            raise RuntimeError("Cannot verify expiry of Upstox current-week quotes.")
        dte = compute_dte_days(resolved_expiry)
        spot, chain = self.parse_upstox_option_chain(oc_payload, dte)
        if not chain:
            raise RuntimeError(f"Upstox option chain returned empty strikes for expiry {self.config.expiry_iso}.")

        # 2. Nifty 50, India VIX & Bank Nifty quotes
        q_data: Dict[str, Any] = {}
        symbols_csv = f"{self.NIFTY_KEY},{self.VIX_KEY},{self.BNF_KEY}"
        try:
            if sdk_mod is not None and api_client is not None and hasattr(sdk_mod, "MarketQuoteApi"):
                q_resp = self._sdk_to_dict(sdk_mod.MarketQuoteApi(api_client).get_full_market_quote(symbols_csv, "2.0"))
            else:
                q_keys = urllib.parse.quote(symbols_csv)
                q_resp = _http_json(f"{self.BASE_URL}/v2/market-quote/quotes?instrument_key={q_keys}", self._headers(), timeout=self.config.timeout_sec)
            if isinstance(q_resp, dict) and str(q_resp.get("status", "")).lower() != "error":
                q_data = q_resp.get("data") or {}
        except Exception:
            q_data = {}

        nifty_q = q_data.get("NSE_INDEX:Nifty 50") or q_data.get(self.NIFTY_KEY) or {}
        vix_q = q_data.get("NSE_INDEX:India VIX") or q_data.get(self.VIX_KEY) or {}
        bnf_q = q_data.get("NSE_INDEX:Nifty Bank") or q_data.get(self.BNF_KEY) or {}

        if spot <= 0 or not items[0].get("underlying_spot_price"):
            q_spot = float(nifty_q.get("last_price", 0.0) or 0.0)
            if q_spot > 0:
                spot = q_spot

        vix = float(vix_q.get("last_price", 15.75) or 15.75)
        vix_prev = float((vix_q.get("ohlc") or {}).get("close", vix) or vix)
        vix_chg = ((vix - vix_prev) / max(vix_prev, 1.0)) * 100.0
        bnf_ltp = float(bnf_q.get("last_price", 63000.0) or 63000.0)
        bnf_prev = float((bnf_q.get("ohlc") or {}).get("close", bnf_ltp) or bnf_ltp)
        bnf_chg = ((bnf_ltp - bnf_prev) / max(bnf_prev, 1.0)) * 100.0

        # 3. Intraday / Recent Historical Candles (V3 native timeframe + after-hours fallback)
        candles = self.aggregator.snapshot()
        try:
            raw_c = self._fetch_candles_raw(sdk_mod, api_client)
            # Upstox returns newest-first; sort chronologically by timestamp string
            if len(raw_c) >= 2 and str(raw_c[0][0]) > str(raw_c[-1][0]):
                raw_c = list(reversed(raw_c))
            parsed = [
                Candle(str(r[0])[11:16], float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5] or 120000), date=str(r[0])[:10] if len(str(r[0])) >= 10 else datetime.now(IST).strftime("%Y-%m-%d"))
                for r in raw_c[-120:]
            ]
            if parsed:
                self.aggregator.seed(parsed)
                candles = parsed
        except Exception:
            self.aggregator.on_tick(spot)
            candles = self.aggregator.snapshot()

        if not candles:
            self.aggregator.on_tick(spot)
            candles = self.aggregator.snapshot()

        prev_close = float((nifty_q.get("ohlc") or {}).get("close", 0.0) or 0.0) or (candles[0].open if candles else spot)
        pdh = max((c.high for c in candles), default=spot + 80)
        pdl = min((c.low for c in candles), default=spot - 80)
        fundamentals = macro_overrides or self._default_fundamentals(bank_nifty_chg=bnf_chg)
        return self._finalize_snapshot(spot, prev_close, pdh, pdl, None, 1_48_00_000, 0.0, vix, vix_chg, candles, chain, fundamentals, quote_expiry=resolved_expiry)


# ---------------------------------------------------------------------------
# 4. FYERS API v3 ADAPTER
# ---------------------------------------------------------------------------

class FyersAdapter(BaseBrokerAdapter):
    """Fyers API v3 Option Chain (`/data/options-chain-v3`) + Official `fyers-apiv3` SDK + FyersDataSocket WS.

    Automatically uses the official `fyers_apiv3.fyersModel.FyersModel` SDK when installed
    (`pip install fyers-apiv3`), and falls back to HTTPS with desktop browser `User-Agent`
    headers (`requests` if installed, else `urllib`) so Cloudflare/WAF never blocks requests.

    Env Vars:
      FYERS_APP_ID        — Fyers App ID (e.g. XXXXXXXX-100)
      FYERS_ACCESS_TOKEN  — Fyers v3 Access Token (raw JWT or APP_ID:JWT — both accepted)
    """

    name = "fyers"
    env_vars = ("FYERS_APP_ID", "FYERS_ACCESS_TOKEN")
    BASE_URL = "https://api-t1.fyers.in/data"
    NIFTY_SYM = "NSE:NIFTY50-INDEX"
    BNF_SYM = "NSE:NIFTYBANK-INDEX"
    VIX_SYM = "NSE:INDIAVIX-INDEX"

    def __init__(self, config: BrokerConfig) -> None:
        super().__init__(config)
        self._sdk_client: Any = None
        self._sdk_token_key: Optional[str] = None

    @staticmethod
    def _clean_credentials() -> Tuple[str, str, str]:
        """Return (app_id, raw_jwt_token, full_auth_token) handling both bare JWT and APP_ID:JWT formats."""
        app_id = os.environ.get("FYERS_APP_ID", "").strip()
        raw = os.environ.get("FYERS_ACCESS_TOKEN", "").strip()
        if raw.startswith(f"{app_id}:") and app_id:
            raw = raw[len(app_id) + 1 :].strip()
        elif ":" in raw and not app_id:
            parts = raw.split(":", 1)
            app_id, raw = parts[0].strip(), parts[1].strip()
        return app_id, raw, f"{app_id}:{raw}"

    @classmethod
    def is_configured(cls) -> bool:
        app_id, raw, _ = cls._clean_credentials()
        return bool(app_id and raw)

    def require_credentials(self) -> None:
        app_id, raw, _ = self._clean_credentials()
        if not app_id or not raw:
            missing = []
            if not app_id:
                missing.append("FYERS_APP_ID")
            if not raw:
                missing.append("FYERS_ACCESS_TOKEN")
            raise BrokerAuthError(
                f"{self.name} adapter requires environment variables: {', '.join(missing)}. "
                f"See .env.example for setup."
            )

    def _headers(self) -> Dict[str, str]:
        _, _, auth_tok = self._clean_credentials()
        return _browser_headers({"Authorization": auth_tok})

    def _get_sdk_client(self) -> Optional[Any]:
        """Instantiate official `fyers_apiv3.fyersModel.FyersModel` if `fyers-apiv3` is installed."""
        app_id, raw_token, auth_tok = self._clean_credentials()
        if self._sdk_client is not None and self._sdk_token_key == auth_tok:
            return self._sdk_client
        try:
            from fyers_apiv3 import fyersModel  # type: ignore
        except ImportError:
            return None
        try:
            self._sdk_client = fyersModel.FyersModel(
                client_id=app_id,
                token=raw_token,
                is_async=False,
                log_path="",
            )
            self._sdk_token_key = auth_tok
            return self._sdk_client
        except Exception:
            return None

    @staticmethod
    def _check_fyers_error(payload: Any, label: str) -> Dict[str, Any]:
        if not isinstance(payload, dict):
            raise RuntimeError(f"Fyers {label} returned unexpected payload: {type(payload).__name__}")
        if str(payload.get("s", "")).lower() == "error":
            code = payload.get("code", "")
            msg = payload.get("message") or str(payload)
            if str(code) in ("-16", "-17", "-8", "401", "403") or "auth" in msg.lower() or "token" in msg.lower():
                raise BrokerAuthError(f"Fyers {label} auth error ({code}): {msg}")
            raise RuntimeError(f"Fyers {label} error ({code}): {msg}")
        return payload

    @staticmethod
    def parse_fyers_option_chain(
        payload: Dict[str, Any], dte_days: float
    ) -> Tuple[float, float, float, List[OptionStrikeRow]]:
        """Parse Fyers `/data/options-chain-v3` payload into (spot, vix, vix_chg_pct, chain)."""
        data = payload.get("data", payload)
        vix_data = data.get("indiavixData", {}) or {}
        vix = float(vix_data.get("ltp", 15.75) or 15.75)
        vix_chg = float(vix_data.get("ltpchp", 0.0) or 0.0)

        raw_chain = data.get("optionsChain", [])
        spot = 25893.25
        by_strike: Dict[int, Dict[str, dict]] = {}
        for item in raw_chain:
            opt_type = item.get("option_type", "")
            if opt_type == "" or item.get("strike_price", -1) == -1:
                spot = float(item.get("ltp", spot) or spot)
                continue
            k = int(round(float(item.get("strike_price", 0))))
            by_strike.setdefault(k, {})[opt_type] = item

        t_years = dte_days / 365.0
        rows: List[OptionStrikeRow] = []
        for k, legs in sorted(by_strike.items()):
            ce = legs.get("CE", {})
            pe = legs.get("PE", {})
            ce_ltp = float(ce.get("ltp", 0.05) or 0.05)
            pe_ltp = float(pe.get("ltp", 0.05) or 0.05)
            ce_prev = max(0.05, ce_ltp - float(ce.get("ltpch", 0.0) or 0.0))
            pe_prev = max(0.05, pe_ltp - float(pe.get("ltpch", 0.0) or 0.0))

            ce_iv = solve_implied_volatility(ce_ltp, spot, k, t_years, "CE")
            pe_iv = solve_implied_volatility(pe_ltp, spot, k, t_years, "PE")
            _, ce_d, ce_g, ce_th = black_scholes_greeks(spot, k, t_years, ce_iv / 100.0, option_type="CE")
            _, pe_d, pe_g, pe_th = black_scholes_greeks(spot, k, t_years, pe_iv / 100.0, option_type="PE")

            rows.append(OptionStrikeRow(
                ce_has_price=float(ce.get("ltp") or 0) > 0,
                pe_has_price=float(pe.get("ltp") or 0) > 0,
                strike=k,
                ce_oi=int(ce.get("oi", 0) or 0),
                ce_chg_oi=int(ce.get("oich", 0) or 0),
                ce_iv=ce_iv,
                ce_ltp=round(ce_ltp, 2),
                ce_prev_ltp=round(ce_prev, 2),
                ce_bid_qty=int(ce.get("bidQty", ce.get("volume", 100)) or 100),
                ce_ask_qty=int(ce.get("askQty", ce.get("volume", 100)) or 100),
                ce_delta=round(ce_d, 3),
                ce_gamma=round(ce_g, 6),
                ce_theta=round(ce_th, 2),
                pe_oi=int(pe.get("oi", 0) or 0),
                pe_chg_oi=int(pe.get("oich", 0) or 0),
                pe_iv=pe_iv,
                pe_ltp=round(pe_ltp, 2),
                pe_prev_ltp=round(pe_prev, 2),
                pe_bid_qty=int(pe.get("bidQty", pe.get("volume", 100)) or 100),
                pe_ask_qty=int(pe.get("askQty", pe.get("volume", 100)) or 100),
                pe_delta=round(pe_d, 3),
                pe_gamma=round(pe_g, 6),
                pe_theta=round(pe_th, 2),
            ))
        return spot, vix, vix_chg, rows

    def _run_ws_loop(self) -> None:
        try:
            from fyers_apiv3.FyersWebsocket import data_ws  # type: ignore
        except ImportError:
            return
        _, _, token = self._clean_credentials()

        def on_msg(msg: dict) -> None:
            sym = msg.get("symbol")
            ltp = float(msg.get("ltp", 0.0) or 0.0)
            if sym and ltp > 0:
                self._update_tick(sym, msg)
                if sym == self.NIFTY_SYM:
                    self.aggregator.on_tick(ltp, float(msg.get("vol_traded_today", 0) or 0))

        def on_open() -> None:
            fyers_ws.subscribe(symbols=[self.NIFTY_SYM, self.BNF_SYM, self.VIX_SYM], data_type="SymbolUpdate")
            fyers_ws.keep_running()

        fyers_ws = data_ws.FyersDataSocket(access_token=token, litemode=False, reconnect=True, on_message=on_msg, on_connect=on_open)
        fyers_ws.connect()

    def fetch_market_snapshot(self, macro_overrides: Optional[FundamentalMacroState] = None) -> MarketSnapshot:
        self.require_credentials()
        sdk = self._get_sdk_client()

        # 1. Option Chain (prefers official fyers-apiv3 SDK, else HTTPS with browser User-Agent)
        if sdk is not None and hasattr(sdk, "optionchain"):
            oc_payload = sdk.optionchain(data={"symbol": self.NIFTY_SYM, "strikecount": 6, "timestamp": ""})
        else:
            qs = urllib.parse.urlencode({"symbol": self.NIFTY_SYM, "strikecount": "6"})
            oc_payload = _http_json(f"{self.BASE_URL}/options-chain-v3?{qs}", self._headers(), timeout=self.config.timeout_sec)
        self._check_fyers_error(oc_payload, "optionchain")

        dte = compute_dte_days(self.config.expiry_iso)
        spot, vix, vix_chg, chain = self.parse_fyers_option_chain(oc_payload, dte)
        if not chain:
            raise RuntimeError("Fyers optionchain returned empty strikes (check expiry / market session).")

        # 2. Bank Nifty + Top 10 Heavyweight quotes
        q_syms = ",".join([self.BNF_SYM] + [f"NSE:{s}-EQ" for s, _ in TOP10_NSE_SYMBOLS])
        q_map: Dict[str, dict] = {}
        try:
            if sdk is not None and hasattr(sdk, "quotes"):
                q_resp = sdk.quotes(data={"symbols": q_syms})
            else:
                q_resp = _http_json(f"{self.BASE_URL}/quotes?symbols={urllib.parse.quote(q_syms)}", self._headers(), timeout=self.config.timeout_sec)
            if isinstance(q_resp, dict) and str(q_resp.get("s", "")).lower() != "error":
                q_map = {item.get("n"): item.get("v", {}) for item in q_resp.get("d", [])}
        except Exception:
            q_map = {}

        bnf_chg = float((q_map.get(self.BNF_SYM) or {}).get("chp", 0.0) or 0.0)
        constituents = [
            ConstituentTick(sym, w, round(float((q_map.get(f"NSE:{sym}-EQ") or {}).get("chp", 0.0) or 0.0), 2))
            for sym, w in TOP10_NSE_SYMBOLS
        ]

        # 3. Intraday candles (4-day lookback guarantees populated bars at 09:15 open & after-hours)
        now_ist = datetime.now(IST)
        today_str = now_ist.strftime("%Y-%m-%d")
        from_str = (now_ist - timedelta(days=7)).strftime("%Y-%m-%d")
        candles = self.aggregator.snapshot()
        try:
            hist_params = {
                "symbol": self.NIFTY_SYM,
                "resolution": str(self.config.timeframe_min),
                "date_format": "1",
                "range_from": from_str,
                "range_to": today_str,
            }
            if sdk is not None and hasattr(sdk, "history"):
                hist = sdk.history(data=hist_params)
            else:
                h_qs = urllib.parse.urlencode(hist_params)
                hist = _http_json(f"{self.BASE_URL}/history?{h_qs}", self._headers(), timeout=self.config.timeout_sec)
            parsed = [
                Candle(datetime.fromtimestamp(int(r[0]), IST).strftime("%H:%M"), float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5] or 120000), date=datetime.fromtimestamp(int(r[0]), IST).strftime("%Y-%m-%d"))
                for r in (hist.get("candles", []) if isinstance(hist, dict) else [])
            ][-120:]
            if parsed:
                self.aggregator.seed(parsed)
                candles = parsed
        except Exception:
            self.aggregator.on_tick(spot)
            candles = self.aggregator.snapshot()

        prev_close = candles[0].open if candles else spot
        pdh = max((c.high for c in candles), default=spot + 80)
        pdl = min((c.low for c in candles), default=spot - 80)
        fundamentals = macro_overrides or self._default_fundamentals(constituents, bnf_chg)
        return self._finalize_snapshot(spot, prev_close, pdh, pdl, None, 1_48_00_000, 0.0, vix, vix_chg, candles, chain, fundamentals)


# ---------------------------------------------------------------------------
# Broker Adapter Factory & Status Registry
# ---------------------------------------------------------------------------

BROKER_REGISTRY: Dict[str, type[BaseBrokerAdapter]] = {
    "zerodha": ZerodhaKiteAdapter,
    "dhan": DhanHQAdapter,
    "upstox": UpstoxAdapter,
    "fyers": FyersAdapter,
}


def get_broker_adapter(broker: str, expiry_iso: Optional[str] = None, timeframe_min: int = 5) -> BaseBrokerAdapter:
    key = broker.lower().strip()
    if key not in BROKER_REGISTRY:
        raise ValueError(f"Unsupported broker '{broker}'. Choose one of: {', '.join(BROKER_REGISTRY)}")
    cfg = BrokerConfig(broker=key, expiry_iso=expiry_iso or next_tuesday_expiry_iso(), timeframe_min=timeframe_min)
    return BROKER_REGISTRY[key](cfg)


def broker_status_summary() -> Dict[str, Dict[str, Any]]:
    """Return configuration status and required env vars for all supported brokers."""
    out: Dict[str, Dict[str, Any]] = {}
    for key, cls in BROKER_REGISTRY.items():
        out[key] = {
            "configured": cls.is_configured(),
            "env_vars": list(cls.env_vars),
            "ws_supported": True,
        }
    return out


# ---------------------------------------------------------------------------
# OAuth 2.0 Token Exchange Helpers (Fyers API v3 & Upstox API v2)
# ---------------------------------------------------------------------------

def _http_form_json(
    url: str,
    form_data: Dict[str, str],
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 10.0,
) -> dict:
    """Perform an HTTPS application/x-www-form-urlencoded POST returning JSON with browser headers."""
    req_headers = _browser_headers(headers)
    req_headers["Content-Type"] = "application/x-www-form-urlencoded"
    req_headers["Accept"] = "application/json"

    try:
        import requests  # type: ignore
    except ImportError:
        requests = None

    if requests is not None:
        resp = requests.post(url, data=form_data, headers=req_headers, timeout=timeout)
        if resp.status_code >= 400:
            snippet = (resp.text or "").strip()[:240]
            raise RuntimeError(f"HTTP {resp.status_code} from {urllib.parse.urlparse(url).netloc}: {snippet or resp.reason}")
        return resp.json()

    encoded = urllib.parse.urlencode(form_data).encode("utf-8")
    req = urllib.request.Request(url, data=encoded, headers=req_headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_bytes = resp.read()
            if resp.headers.get("Content-Encoding", "").lower() == "gzip" or raw_bytes[:2] == b"\x1f\x8b":
                raw_bytes = gzip.decompress(raw_bytes)
            return json.loads(raw_bytes.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        err_bytes = exc.read() if exc.fp else b""
        if err_bytes[:2] == b"\x1f\x8b":
            try:
                err_bytes = gzip.decompress(err_bytes)
            except Exception:
                pass
        snippet = err_bytes.decode("utf-8", errors="replace").strip()[:240]
        raise RuntimeError(f"HTTP {exc.code} from {urllib.parse.urlparse(url).netloc}: {snippet or exc.reason}") from exc


def extract_oauth_code(raw_value: str, param_names: Tuple[str, ...] = ("auth_code", "code")) -> str:
    """Extract an OAuth authorization code from either a full redirected callback URL or raw code string."""
    text = str(raw_value or "").strip()
    if not text:
        return ""
    if "://" in text or "?" in text or "&" in text or "=" in text:
        parsed = urllib.parse.urlparse(text)
        qs_str = parsed.query if parsed.query else (text.split("?", 1)[-1] if "?" in text else text)
        params = urllib.parse.parse_qs(qs_str, keep_blank_values=False)
        for name in param_names:
            vals = params.get(name)
            if vals and vals[0].strip():
                return vals[0].strip()
    return text


def build_fyers_auth_url(app_id: str, redirect_uri: str, state: str = "nifty50_fyers") -> str:
    """Build Fyers API v3 OAuth login URL (`generate-authcode`)."""
    qs = urllib.parse.urlencode({
        "client_id": app_id.strip(),
        "redirect_uri": redirect_uri.strip(),
        "response_type": "code",
        "state": state,
    })
    return f"https://api-t1.fyers.in/api/v3/generate-authcode?{qs}"


def exchange_fyers_auth_code(
    app_id: str,
    secret_id: str,
    auth_code_or_url: str,
    timeout: float = 10.0,
) -> Dict[str, Any]:
    """Exchange a Fyers v3 `auth_code` (or redirected URL) for a daily `access_token` via `validate-authcode`."""
    clean_app = app_id.strip()
    clean_secret = secret_id.strip()
    code = extract_oauth_code(auth_code_or_url, ("auth_code", "code"))
    if not clean_app or not clean_secret:
        raise BrokerAuthError("Both FYERS_APP_ID and FYERS_SECRET_ID are required to exchange an auth_code.")
    if not code:
        raise BrokerAuthError("Provide the Fyers auth_code or the full redirected URL.")

    app_id_hash = hashlib.sha256(f"{clean_app}:{clean_secret}".encode("utf-8")).hexdigest()
    resp = _http_json(
        "https://api-t1.fyers.in/api/v3/validate-authcode",
        headers={"Accept": "application/json"},
        method="POST",
        payload={
            "grant_type": "authorization_code",
            "appIdHash": app_id_hash,
            "code": code,
        },
        timeout=timeout,
    )
    if str(resp.get("s", "")).lower() == "error" or not resp.get("access_token"):
        msg = resp.get("message") or str(resp)
        raise BrokerAuthError(f"Fyers validate-authcode failed: {msg}")
    token = str(resp["access_token"]).strip()
    os.environ["FYERS_APP_ID"] = clean_app
    os.environ["FYERS_ACCESS_TOKEN"] = token
    return {
        "broker": "fyers",
        "app_id": clean_app,
        "access_token": token,
        "refresh_token": str(resp.get("refresh_token", "") or ""),
    }


def build_upstox_auth_url(api_key: str, redirect_uri: str, state: str = "nifty50_upstox") -> str:
    """Build Upstox API v2 OAuth login dialog URL."""
    qs = urllib.parse.urlencode({
        "response_type": "code",
        "client_id": api_key.strip(),
        "redirect_uri": redirect_uri.strip(),
        "state": state,
    })
    return f"https://api.upstox.com/v2/login/authorization/dialog?{qs}"


def exchange_upstox_auth_code(
    api_key: str,
    api_secret: str,
    redirect_uri: str,
    code_or_url: str,
    timeout: float = 10.0,
) -> Dict[str, Any]:
    """Exchange an Upstox v2 OAuth `code` (or redirected URL) for a daily `access_token`."""
    clean_key = api_key.strip()
    clean_secret = api_secret.strip()
    clean_uri = redirect_uri.strip()
    code = extract_oauth_code(code_or_url, ("code", "auth_code"))
    if not clean_key or not clean_secret or not clean_uri:
        raise BrokerAuthError("UPSTOX_API_KEY, UPSTOX_API_SECRET, and UPSTOX_REDIRECT_URI are required.")
    if not code:
        raise BrokerAuthError("Provide the Upstox authorization code or the full redirected URL.")

    resp = _http_form_json(
        "https://api.upstox.com/v2/login/authorization/token",
        form_data={
            "code": code,
            "client_id": clean_key,
            "client_secret": clean_secret,
            "redirect_uri": clean_uri,
            "grant_type": "authorization_code",
        },
        timeout=timeout,
    )
    if str(resp.get("status", "")).lower() == "error" or not resp.get("access_token"):
        errs = resp.get("errors") or []
        msg = (errs[0].get("message") if errs and isinstance(errs[0], dict) else None) or resp.get("message") or str(resp)
        raise BrokerAuthError(f"Upstox token exchange failed: {msg}")
    token = str(resp["access_token"]).strip()
    os.environ["UPSTOX_ACCESS_TOKEN"] = token
    return {
        "broker": "upstox",
        "access_token": token,
    }

