"""Live NSE & Multi-Broker (Zerodha/Dhan/Upstox/Fyers) Option Scanner Server.

Usage:
    # 1. Calibrated simulator (works anytime, zero credentials needed)
    python3 nse_live_server.py --once --regime bull_breakout
    python3 nse_live_server.py --serve --port 8765 --broker sim

    # 2. Live broker feed (REST + optional WebSocket tick streaming)
    python3 nse_live_server.py --serve --port 8765 --broker zerodha --ws --expiry 2026-12-08
    python3 nse_live_server.py --serve --port 8765 --broker dhan    --ws --expiry 2026-12-08
    python3 nse_live_server.py --serve --port 8765 --broker upstox  --ws --expiry 2026-12-08
    python3 nse_live_server.py --serve --port 8765 --broker fyers   --ws --expiry 2026-12-08

    # 3. Direct NSE public Option Chain (no broker keys, rate-limited by NSE)
    python3 nse_live_server.py --serve --port 8765 --broker nse --fallback-sim
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import time
import urllib.request
from dataclasses import asdict
from datetime import datetime
from http.cookiejar import CookieJar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, List, Optional

from broker_adapters import (
    BROKER_REGISTRY,
    IST,
    BaseBrokerAdapter,
    BrokerAuthError,
    broker_status_summary,
    compute_dte_days,
    format_expiry_label,
    get_broker_adapter,
    next_tuesday_expiry_iso,
    solve_implied_volatility,
)
from scoring_engine import (
    Candle,
    ConstituentTick,
    FundamentalMacroState,
    MarketSnapshot,
    NIFTY_STRIKE_STEP,
    nearest_atm_strike,
    OptionStrikeRow,
    black_scholes_greeks,
    evaluate_scanner,
)

# Real Dec 2026 NSE Nifty 50 Top 10 Heavyweights (~53.04% of Index Weight)
TOP10_WEIGHTS: List[tuple[str, float]] = [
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


def load_dotenv(path: Optional[Path] = None) -> None:
    """Load simple KEY=VALUE lines from local .env without external dependencies."""
    env_file = path or (Path(__file__).resolve().parent / ".env")
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def build_synthetic_snapshot(
    regime: str = "adaptive",
    seed: Optional[int] = None,
    bars: int = 80,
) -> MarketSnapshot:
    """Build a realistic, self-consistent Nifty 50 MarketSnapshot for any regime.

    Supported regimes: 'adaptive', 'bull_breakout', 'bear_distribution', 'theta_chop'
    """
    rng = random.Random(seed if seed is not None else int(time.time()))

    prev_close = 25920.0
    pdh = 26080.0
    pdl = 25780.0
    pdc = 25920.0

    candles: List[Candle] = []
    price = prev_close
    for i in range(bars):
        if regime == "bull_breakout":
            drift = 4.6 if i > bars * 0.45 else 1.2
            vol_amp = 14.0
        elif regime == "bear_distribution":
            drift = -4.8 if i > bars * 0.45 else -1.1
            vol_amp = 15.0
        elif regime == "theta_chop":
            drift = math.sin(i * 0.55) * 4.5
            vol_amp = 7.0
        else:
            drift = math.sin(i * 0.14) * 3.8 + rng.uniform(-2.0, 2.2)
            vol_amp = 11.5

        o = price
        step = drift + rng.uniform(-vol_amp * 0.45, vol_amp * 0.45)
        c = o + step
        h = max(o, c) + rng.uniform(2.0, vol_amp * 0.55)
        l = min(o, c) - rng.uniform(2.0, vol_amp * 0.55)
        vol = rng.uniform(110_000, 220_000)
        if i >= bars - 5 and regime in ("bull_breakout", "bear_distribution"):
            vol *= 1.85
        offset = (i * 5) % 375
        hh = (9 * 60 + 15 + offset) // 60
        mm = (9 * 60 + 15 + offset) % 60
        candles.append(Candle(f"{hh:02d}:{mm:02d}", round(o, 2), round(h, 2), round(l, 2), round(c, 2), round(vol, 0)))
        price = c

    spot = candles[-1].close
    atm = nearest_atm_strike(spot)
    dte_days = 5.0
    t_years = dte_days / 365.0

    if regime == "bull_breakout":
        vix, vix_chg, ivp = 14.40, -3.2, 34.0
        fut_basis, fut_oi_chg = 32.5, 4.8
        oi_shift = 0.82
        fii_cash, dii_cash, fii_ls = 4850.0, 1620.0, 64.0
        bn_chg, adv, dec = 1.45, 41, 9
        usd_inr, usd_chg, brent, brent_chg, y10, gift_gap = 92.35, -0.35, 89.20, -1.6, 7.18, 0.55
        rbi_stance = "Dovish"
        skew_tilt = -0.9
        straddle_mult = 1.07
    elif regime == "bear_distribution":
        vix, vix_chg, ivp = 18.85, 6.4, 68.0
        fut_basis, fut_oi_chg = -14.0, 5.4
        oi_shift = -0.84
        fii_cash, dii_cash, fii_ls = -5420.0, 950.0, 31.0
        bn_chg, adv, dec = -1.62, 10, 40
        usd_inr, usd_chg, brent, brent_chg, y10, gift_gap = 93.42, 0.62, 94.80, 2.9, 7.42, -0.65
        rbi_stance = "Hawkish"
        skew_tilt = 2.9
        straddle_mult = 1.09
    elif regime == "theta_chop":
        vix, vix_chg, ivp = 13.80, -4.1, 28.0
        fut_basis, fut_oi_chg = 12.0, 0.1
        oi_shift = 0.02
        fii_cash, dii_cash, fii_ls = 310.0, -280.0, 50.0
        bn_chg, adv, dec = 0.04, 24, 26
        usd_inr, usd_chg, brent, brent_chg, y10, gift_gap = 92.75, 0.02, 92.10, 0.1, 7.30, 0.02
        rbi_stance = "Neutral"
        skew_tilt = 1.35
        straddle_mult = 0.91
    else:
        vix, vix_chg, ivp = 15.75, -2.49, 44.0
        fut_basis, fut_oi_chg = 16.3, 1.2
        oi_shift = 0.18 if spot >= prev_close else -0.22
        fii_cash, dii_cash, fii_ls = 6305.0, -2306.0, 53.5
        bn_chg, adv, dec = -0.42, 22, 27
        usd_inr, usd_chg, brent, brent_chg, y10, gift_gap = 92.74, 0.39, 92.38, 2.15, 7.31, 0.15
        rbi_stance = "Neutral"
        skew_tilt = 1.45
        straddle_mult = 1.01

    chain: List[OptionStrikeRow] = []
    for offset in range(-6, 7):
        k = atm + offset * NIFTY_STRIKE_STEP
        dist = (k - spot) / 100.0
        ce_iv = max(9.0, vix - 0.35 * dist + (0.9 if regime == "bull_breakout" else 0.0))
        pe_iv = max(9.5, vix + 0.45 * (-dist) + skew_tilt * 0.4)

        ce_ltp, ce_d, ce_g, ce_th = black_scholes_greeks(spot, k, t_years, ce_iv / 100.0, option_type="CE")
        pe_ltp, pe_d, pe_g, pe_th = black_scholes_greeks(spot, k, t_years, pe_iv / 100.0, option_type="PE")

        round_boost = 1.45 if k % 100 == 0 else 1.0
        base_ce_oi = int((42_00_000 if k >= atm else 16_00_000) * round_boost * math.exp(-abs(offset) * 0.16))
        base_pe_oi = int((42_00_000 if k <= atm else 16_00_000) * round_boost * math.exp(-abs(offset) * 0.16))

        if regime == "bull_breakout":
            ce_oi = int(base_ce_oi * 0.80)
            pe_oi = int(base_pe_oi * 1.48)
            ce_chg = -int(ce_oi * 0.18) if k <= atm + 100 else int(ce_oi * 0.04)
            pe_chg = int(pe_oi * 0.32) if k <= atm + 50 else int(pe_oi * 0.10)
            ce_prev = ce_ltp / 1.24
            pe_prev = pe_ltp / 0.78
            ce_bid, ce_ask = 8800, 4200
            pe_bid, pe_ask = 3900, 7400
        elif regime == "bear_distribution":
            ce_oi = int(base_ce_oi * 1.52)
            pe_oi = int(base_pe_oi * 0.78)
            ce_chg = int(ce_oi * 0.34) if k >= atm - 50 else int(ce_oi * 0.08)
            pe_chg = -int(pe_oi * 0.20) if k >= atm - 100 else int(pe_oi * 0.03)
            ce_prev = ce_ltp / 0.76
            pe_prev = pe_ltp / 1.28
            ce_bid, ce_ask = 3600, 8200
            pe_bid, pe_ask = 9100, 4100
        elif regime == "theta_chop":
            ce_oi = int(base_ce_oi * 1.15)
            pe_oi = int(base_pe_oi * 1.14)
            ce_chg = int(ce_oi * 0.14)
            pe_chg = int(pe_oi * 0.14)
            ce_prev = ce_ltp * 1.09
            pe_prev = pe_ltp * 1.09
            ce_bid, ce_ask = 5400, 5600
            pe_bid, pe_ask = 5500, 5600
        else:
            ce_oi = base_ce_oi
            pe_oi = int(base_pe_oi * 1.04)
            ce_chg = int(ce_oi * rng.uniform(-0.08, 0.18))
            pe_chg = int(pe_oi * rng.uniform(-0.08, 0.20))
            ce_prev = ce_ltp * rng.uniform(0.92, 1.08)
            pe_prev = pe_ltp * rng.uniform(0.92, 1.08)
            ce_bid, ce_ask = rng.randint(4500, 7200), rng.randint(4500, 7200)
            pe_bid, pe_ask = rng.randint(4500, 7200), rng.randint(4500, 7200)

        chain.append(OptionStrikeRow(
            strike=k,
            ce_oi=ce_oi, ce_chg_oi=ce_chg, ce_iv=round(ce_iv, 2),
            ce_ltp=round(ce_ltp, 2), ce_prev_ltp=round(ce_prev, 2),
            ce_bid_qty=ce_bid, ce_ask_qty=ce_ask,
            ce_delta=round(ce_d, 3), ce_gamma=round(ce_g, 6), ce_theta=round(ce_th, 2),
            pe_oi=pe_oi, pe_chg_oi=pe_chg, pe_iv=round(pe_iv, 2),
            pe_ltp=round(pe_ltp, 2), pe_prev_ltp=round(pe_prev, 2),
            pe_bid_qty=pe_bid, pe_ask_qty=pe_ask,
            pe_delta=round(pe_d, 3), pe_gamma=round(pe_g, 6), pe_theta=round(pe_th, 2),
        ))

    atm_row = min(chain, key=lambda r: abs(r.strike - atm))
    straddle_now = atm_row.ce_ltp + atm_row.pe_ltp
    straddle_vwap = straddle_now / straddle_mult

    constituents: List[ConstituentTick] = []
    for sym, w in TOP10_WEIGHTS:
        if regime == "bull_breakout":
            chg = round(rng.uniform(0.65, 2.25), 2)
        elif regime == "bear_distribution":
            chg = round(rng.uniform(-2.35, -0.55), 2)
        elif regime == "theta_chop":
            chg = round(rng.uniform(-0.35, 0.35), 2)
        else:
            chg = round(rng.uniform(-1.25, 1.15), 2)
        constituents.append(ConstituentTick(sym, w, chg))

    fundamentals = FundamentalMacroState(
        fii_cash_cr=fii_cash,
        dii_cash_cr=dii_cash,
        fii_fut_long_pct=fii_ls,
        bank_nifty_chg_pct=bn_chg,
        advances=adv,
        declines=dec,
        usd_inr=usd_inr,
        usd_inr_chg_pct=usd_chg,
        brent_crude=brent,
        brent_chg_pct=brent_chg,
        india_10y_yield=y10,
        gift_nifty_gap_pct=gift_gap,
        nifty_pe=21.30,
        nifty_pe_median=20.86,
        nifty_pb=3.21,
        rbi_repo_rate=5.50,
        rbi_stance=rbi_stance,  # type: ignore[arg-type]
        constituents=constituents,
    )

    return MarketSnapshot(
        candles=candles,
        spot=round(spot, 2),
        prev_close=prev_close,
        pdh=pdh,
        pdl=pdl,
        pdc=pdc,
        futures_price=round(spot + fut_basis, 2),
        futures_source="simulated",
        futures_oi=1_48_50_000,
        futures_oi_chg_pct=fut_oi_chg,
        india_vix=vix,
        india_vix_chg_pct=vix_chg,
        iv_percentile=ivp,
        dte_days=dte_days,
        expiry_label="08 Dec 2026",
        straddle_vwap=round(straddle_vwap, 2),
        oi_shift_score=oi_shift,
        option_chain=chain,
        fundamentals=fundamentals,
    )


def fetch_nse_option_chain_live(timeout: float = 8.0) -> Optional[dict]:
    """Fetch live NIFTY option chain JSON from NSE India public endpoint."""
    import gzip

    cj = CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    headers = {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://www.nseindia.com/option-chain",
    }
    try:
        req_home = urllib.request.Request("https://www.nseindia.com/option-chain", headers=headers)
        opener.open(req_home, timeout=timeout).read()
        req_api = urllib.request.Request(
            "https://www.nseindia.com/api/option-chain-indices?symbol=NIFTY", headers=headers
        )
        with opener.open(req_api, timeout=timeout) as resp:
            raw_bytes = resp.read()
            if resp.headers.get("Content-Encoding", "").lower() == "gzip" or raw_bytes[:2] == b"\x1f\x8b":
                raw_bytes = gzip.decompress(raw_bytes)
        return json.loads(raw_bytes.decode("utf-8"))
    except Exception:
        return None


def parse_nse_public_snapshot(raw_nse: dict, expiry_iso: str) -> Optional[MarketSnapshot]:
    """Convert raw NSE `/api/option-chain-indices?symbol=NIFTY` JSON into MarketSnapshot."""
    records = raw_nse.get("records", {})
    spot = float(records.get("underlyingValue", 0.0) or 0.0)
    if spot <= 0:
        return None
    atm = nearest_atm_strike(spot)
    dte = compute_dte_days(expiry_iso)
    t_years = dte / 365.0

    # NSE's filtered view can point to a different week than the requested contract.
    target = datetime.strptime(expiry_iso, "%Y-%m-%d").strftime("%d-%b-%Y")
    exp_dates = records.get("expiryDates") or []
    data_rows = []
    for rows in (records.get("data") or [], raw_nse.get("filtered", {}).get("data") or []):
        data_rows = [row for row in rows if row.get("expiryDate") in (target, expiry_iso)]
        if not data_rows and (not exp_dates or exp_dates == [target]):
            data_rows = [row for row in rows if not row.get("expiryDate")]
        if data_rows:
            break

    chain_by_strike: Dict[int, OptionStrikeRow] = {}
    for item in data_rows:
        k = int(round(float(item.get("strikePrice", 0))))
        if abs(k - atm) > 6 * NIFTY_STRIKE_STEP or k in chain_by_strike:
            continue
        ce = item.get("CE", {}) or {}
        pe = item.get("PE", {}) or {}
        ce_ltp = float(ce.get("lastPrice", 0.05) or 0.05)
        pe_ltp = float(pe.get("lastPrice", 0.05) or 0.05)
        ce_iv = float(ce.get("impliedVolatility", 0.0) or 0.0) or solve_implied_volatility(ce_ltp, spot, k, t_years, "CE")
        pe_iv = float(pe.get("impliedVolatility", 0.0) or 0.0) or solve_implied_volatility(pe_ltp, spot, k, t_years, "PE")
        _, ce_d, ce_g, ce_th = black_scholes_greeks(spot, k, t_years, ce_iv / 100.0, option_type="CE")
        _, pe_d, pe_g, pe_th = black_scholes_greeks(spot, k, t_years, pe_iv / 100.0, option_type="PE")
        chain_by_strike[k] = OptionStrikeRow(
            ce_has_price=float(ce.get("lastPrice") or 0) > 0,
            pe_has_price=float(pe.get("lastPrice") or 0) > 0,
            strike=k,
            ce_oi=int((ce.get("openInterest", 0) or 0) * 65),
            ce_chg_oi=int((ce.get("changeinOpenInterest", 0) or 0) * 65),
            ce_iv=round(ce_iv, 2),
            ce_ltp=round(ce_ltp, 2),
            ce_prev_ltp=round(max(0.05, ce_ltp - float(ce.get("change", 0.0) or 0.0)), 2),
            ce_bid_qty=int(ce.get("bidQty", 1) or 1),
            ce_ask_qty=int(ce.get("askQty", 1) or 1),
            ce_delta=round(ce_d, 3), ce_gamma=round(ce_g, 6), ce_theta=round(ce_th, 2),
            pe_oi=int((pe.get("openInterest", 0) or 0) * 65),
            pe_chg_oi=int((pe.get("changeinOpenInterest", 0) or 0) * 65),
            pe_iv=round(pe_iv, 2),
            pe_ltp=round(pe_ltp, 2),
            pe_prev_ltp=round(max(0.05, pe_ltp - float(pe.get("change", 0.0) or 0.0)), 2),
            pe_bid_qty=int(pe.get("bidQty", 1) or 1),
            pe_ask_qty=int(pe.get("askQty", 1) or 1),
            pe_delta=round(pe_d, 3), pe_gamma=round(pe_g, 6), pe_theta=round(pe_th, 2),
        )
    chain: List[OptionStrikeRow] = sorted(chain_by_strike.values(), key=lambda r: r.strike)
    if not chain:
        return None

    # Anchor synthetic fallback candles to live NSE spot with a deterministic daily seed so history never teleports
    now_ist = datetime.now(IST)
    daily_seed = int(now_ist.strftime("%Y%m%d"))
    sim_base = build_synthetic_snapshot("adaptive", seed=daily_seed, bars=40)
    delta_px = spot - sim_base.candles[-1].close
    anchored_candles = [
        Candle(
            c.timestamp,
            round(c.open + delta_px, 2),
            round(c.high + delta_px, 2),
            round(c.low + delta_px, 2),
            round(c.close + delta_px, 2),
            c.volume,
            date=now_ist.strftime("%Y-%m-%d"),
        )
        for c in sim_base.candles
    ]
    prev_cl = round(sim_base.prev_close + delta_px, 2)
    atm_r = min(chain, key=lambda r: abs(r.strike - atm))
    return MarketSnapshot(
        candles=anchored_candles,
        spot=round(spot, 2),
        prev_close=prev_cl,
        pdh=round(max(spot + 50, sim_base.pdh + delta_px), 2),
        pdl=round(min(spot - 50, sim_base.pdl + delta_px), 2),
        pdc=prev_cl,
        futures_price=round(spot + 15.0, 2),
        futures_source="estimated",
        entry_block_reason="NSE public prices are for display only. Candle history is simulated.",
        futures_oi=sim_base.futures_oi,
        futures_oi_chg_pct=0.0,
        india_vix=round(atm_r.ce_iv, 2),
        india_vix_chg_pct=0.0,
        iv_percentile=45.0,
        dte_days=dte,
        expiry_label=format_expiry_label(expiry_iso),
        straddle_vwap=round(atm_r.ce_ltp + atm_r.pe_ltp, 2),
        oi_shift_score=0.0,
        option_chain=chain,
        fundamentals=sim_base.fundamentals,
    )


class ScannerService:
    """Coordinates active data source (Broker WS/REST, NSE public, or Simulator)."""

    def __init__(
        self,
        broker: str = "sim",
        regime: str = "adaptive",
        expiry_iso: Optional[str] = None,
        timeframe_min: int = 5,
        enable_ws: bool = False,
        fallback_sim: bool = True,
    ) -> None:
        self.broker = broker.lower()
        self.regime = regime
        self.expiry_iso = expiry_iso or next_tuesday_expiry_iso()
        self.timeframe_min = timeframe_min
        self.fallback_sim = fallback_sim
        self.adapter: Optional[BaseBrokerAdapter] = None

        if self.broker in BROKER_REGISTRY:
            self.adapter = get_broker_adapter(self.broker, self.expiry_iso, timeframe_min)
            if enable_ws:
                try:
                    self.adapter.start_websocket()
                except BrokerAuthError:
                    if not fallback_sim:
                        raise

    def build_api_payload(self) -> Dict[str, object]:
        source = self.broker
        warning: Optional[str] = None
        snap: Optional[MarketSnapshot] = None

        if self.adapter is not None:
            try:
                snap = self.adapter.fetch_market_snapshot()
            except Exception as exc:
                if not self.fallback_sim:
                    raise
                warning = f"{self.broker} live fetch unavailable ({exc}); serving simulator fallback."
                source = f"{self.broker}_fallback_sim"
        elif self.broker == "nse":
            raw = fetch_nse_option_chain_live()
            if raw:
                snap = parse_nse_public_snapshot(raw, self.expiry_iso)
            if snap is None:
                if not self.fallback_sim:
                    raise RuntimeError("NSE public option-chain endpoint unavailable.")
                warning = "NSE public API unavailable/rate-limited; serving simulator fallback."
                source = "nse_fallback_sim"

        if snap is None:
            snap = build_synthetic_snapshot(regime=self.regime)
            if self.broker != "sim":
                snap.entry_block_reason = "Live prices are unavailable. Simulator fallback is for display only."

        evaluation = evaluate_scanner(snap)
        return {
            "source": source,
            "broker": self.broker,
            "regime": self.regime,
            "warning": warning,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "spot": snap.spot,
            "prev_close": snap.prev_close,
            "pdh": snap.pdh,
            "pdl": snap.pdl,
            "futures": snap.futures_price,
            "futures_source": snap.futures_source,
            "futures_contract": snap.futures_contract,
            "futures_oi_chg_pct": snap.futures_oi_chg_pct,
            "india_vix": snap.india_vix,
            "india_vix_chg_pct": snap.india_vix_chg_pct,
            "expiry": snap.expiry_label,
            "dte_days": snap.dte_days,
            "candles": [asdict(c) for c in snap.candles],
            "option_chain": [asdict(r) for r in snap.option_chain],
            "fundamentals": asdict(snap.fundamentals),
            "entry_block_reason": snap.entry_block_reason,
            "evaluation": evaluation.to_dict(),
        }


class ScannerHTTPHandler(BaseHTTPRequestHandler):
    service: ScannerService

    def _send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self._send_json({}, status=200)

    def do_GET(self) -> None:
        if self.path.startswith("/api/snapshot"):
            try:
                self._send_json(self.service.build_api_payload())
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=502)
        elif self.path.startswith("/api/brokers"):
            self._send_json({
                "active_broker": self.service.broker,
                "expiry": self.service.expiry_iso,
                "brokers": broker_status_summary(),
            })
        elif self.path.startswith("/health"):
            self._send_json({"status": "ok", "version": "4.2", "factors": 32, "broker": self.service.broker})
        else:
            self._send_json({"error": "Not found. Use /api/snapshot, /api/brokers, or /health"}, status=404)


def main() -> None:
    load_dotenv()
    parser = argparse.ArgumentParser(description="Nifty 50 v4.2 32-Factor Institutional Option Scanner (Multi-Broker + NSE)")
    parser.add_argument("--once", action="store_true", help="Run one evaluation and print summary")
    parser.add_argument("--serve", action="store_true", help="Run local HTTP JSON bridge")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8850")))
    parser.add_argument(
        "--broker",
        choices=["sim", "nse", "zerodha", "dhan", "upstox", "fyers"],
        default="sim",
        help="Live data adapter (default: sim)",
    )
    parser.add_argument(
        "--regime",
        choices=["adaptive", "bull_breakout", "bear_distribution", "theta_chop"],
        default="adaptive",
        help="Simulator regime when --broker sim or fallback triggers",
    )
    parser.add_argument("--expiry", default=next_tuesday_expiry_iso(), help="Expiry date YYYY-MM-DD (Tuesday)")
    parser.add_argument("--timeframe", type=int, default=5, help="Candle timeframe in minutes (1/3/5/15)")
    parser.add_argument("--ws", action="store_true", help="Start broker WebSocket live tick thread")
    parser.add_argument("--fallback-sim", action="store_true", default=True, help="Fallback to simulator if broker unreachable")
    parser.add_argument("--strict", action="store_true", help="Disable simulator fallback; raise on broker auth/network errors")
    args = parser.parse_args()

    service = ScannerService(
        broker=args.broker,
        regime=args.regime,
        expiry_iso=args.expiry,
        timeframe_min=args.timeframe,
        enable_ws=args.ws,
        fallback_sim=not args.strict,
    )

    if args.serve:
        ScannerHTTPHandler.service = service
        server = ThreadingHTTPServer(("127.0.0.1", args.port), ScannerHTTPHandler)
        print(f"[Nifty50 Scanner] Broker={args.broker} | Expiry={args.expiry} | WS={args.ws}")
        print(f"[Nifty50 Scanner] Serving 32-factor API on http://127.0.0.1:{args.port}/api/snapshot")
        server.serve_forever()
    else:
        payload = service.build_api_payload()
        ev = payload["evaluation"]
        ticket = ev["trade_ticket"]
        print(f"=== NIFTY 50 32-FACTOR SCANNER (SOURCE: {str(payload['source']).upper()}) ===")
        if payload.get("warning"):
            print(f"[NOTE] {payload['warning']}")
        print(f"Spot: {payload['spot']:,.2f} | Fut: {payload['futures']:,.2f} | VIX: {payload['india_vix']:.2f}")
        print(f"SIGNAL: {ev['signal']} | Score: {ev['composite_score']:+.2f}/100")
        print(f"Pillars: {ev['pillar_scores']}")
        print(f"Factors: {ev['bullish_count']} Bull / {ev['neutral_count']} Neut / {ev['bearish_count']} Bear")
        print(f"OI: PCR {ev['pcr_total']:.2f} (ΔOI {ev['pcr_intraday']:.2f}) | Max Pain {ev['max_pain']} | Walls S:{ev['max_pe_oi_strike']} / R:{ev['max_ce_oi_strike']}")
        print(f"Ticket: {ticket['action']} -> {ticket['contract']} @ ₹{ticket['ltp']} | SL ₹{ticket['stop_loss_premium']} | T1 ₹{ticket['target_1_premium']} | T2 ₹{ticket['target_2_premium']}")


if __name__ == "__main__":
    main()
