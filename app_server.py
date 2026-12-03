"""Production Full-Stack Server for the Nifty 50 32-Factor Pro Quant Option Scanner.

Serves:
  - GET  /                  Compiled production web app (dist/index.html + assets)
  - GET  /api/snapshot      Full 24-factor state, Spot + CE/PE ITM/ATM/OTM charts, 13-strike chain, signals & paper book
  - GET  /api/stream        Real-time Server-Sent Events (SSE) live tick stream
  - GET  /api/brokers       Supported Indian broker adapter status
  - POST /api/control       Live engine controls (broker, regime, expiry, TF, play/pause, macro, creds)
  - POST /api/paper-trade   Open / square-off paper CE/PE ITM/ATM/OTM positions (65 qty per lot)
  - GET  /api/export/csv    Download 24-factor matrix & paper trade log as CSV
  - GET  /health            Health check
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import mimetypes
import os
import queue
import random
import sys
import threading
import time
import traceback
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Set
from urllib.parse import parse_qs, urlparse

from backtest_engine import run_ab_backtest
from broker_adapters import (
    BROKER_REGISTRY,
    IST,
    nse_bucket_hhmm,
    BaseBrokerAdapter,
    broker_status_summary,
    compute_dte_days,
    exchange_fyers_auth_code,
    exchange_upstox_auth_code,
    format_expiry_label,
    get_broker_adapter,
    next_tuesday_expiry_iso,
)
from nse_live_server import (
    TOP10_WEIGHTS,
    fetch_nse_option_chain_live,
    load_dotenv,
    parse_nse_public_snapshot,
)
from scoring_engine import (
    Candle,
    ConstituentTick,
    FundamentalMacroState,
    MarketSnapshot,
    NIFTY_LOT_SIZE,
    NIFTY_STRIKE_STEP,
    OptionStrikeRow,
    black_scholes_greeks,
    black_scholes_vega,
    evaluate_scanner,
    score_strike_efficiency,
)

BASE_DIR = Path(__file__).resolve().parent
DIST_DIR = BASE_DIR / "dist"

SESSION_MINUTES = 375            # NSE cash session 09:15 - 15:30 IST
SIM_SEED_END_MINS = 14 * 60      # Fresh boot lands at 14:00 IST (AFTERNOON_GAMMA_PRIME, active BUY CE signal)
SIM_BASE_SPOT = 25920.0          # Long-run anchor the overnight gap gently reverts to
SIM_SOFT_RANGE_PCT = 1.6         # Trend drift fades to zero ±1.6% away from previous close
MAX_BUFFER_BARS = 150
EOD_SQUARE_OFF_MINS = 15 * 60 + 20  # Intraday paper longs/spreads auto square-off at 15:20 IST


@dataclass
class PaperPosition:
    id: str
    opened_at: str
    signal: str
    contract: str
    strike: int
    option_type: str  # CE, PE, or IC
    moneyness: str    # ITM, ATM, OTM, SPREAD, CONDOR
    lots: int
    qty: int
    entry_ltp: float
    current_ltp: float
    stop_loss: float
    target_1: float
    target_2: float
    status: str = "OPEN"  # OPEN, CLOSED_MANUAL, HIT_SL, HIT_TRAIL_BE, HIT_T2, HIT_TIME_STOP, HIT_CONDOR_TP, EOD_SQUARE_OFF
    exit_ltp: Optional[float] = None
    closed_at: Optional[str] = None
    pnl: float = 0.0
    t1_hit: bool = False
    realized_partial_pnl: float = 0.0
    initial_risk_pts: float = 15.0
    strategy_kind: str = "NAKED_LONG"  # NAKED_LONG | DEBIT_SPREAD | IRON_CONDOR
    bars_held: int = 0
    legs: List[Dict[str, Any]] = field(default_factory=list)
    delta_per_unit: float = 0.0
    gamma_per_unit: float = 0.0
    theta_per_unit: float = 0.0
    vega_per_unit: float = 0.0


class LiveScannerEngine:
    """Thread-safe real-time 32-factor Nifty 50 v4.0 engine with CE/PE ITM/ATM/OTM charts, Portfolio Greeks & Paper Desk."""

    def __init__(
        self,
        broker: str = "sim",
        regime: str = "adaptive",
        expiry_iso: str = "2026-12-08",
        timeframe_min: int = 5,
    ) -> None:
        self.lock = threading.RLock()
        self.broker = broker
        self.regime = regime
        self.expiry_iso = expiry_iso
        self.dte_days = 5.0
        self.timeframe_min = timeframe_min
        self.daily_loss_limit_rs = -6250.0
        self.breaker_locked = False
        self.playing = True
        self.tick_interval_sec = 0.85
        self.warning: Optional[str] = None

        self._rng = random.Random(20261201)
        self._sub_rng = random.Random(20261202)
        self._session_date = self._latest_trading_day_iso()
        self._base_1m: List[Candle] = []
        self._tick_in_bar = 0
        self._bar_counter = 0
        self._last_signal_bar = -20
        self._last_signal_type = "NEUTRAL"
        self._straddle_vwap = 325.0

        self.prev_close = 25920.0
        self.pdh = 26085.0
        self.pdl = 25775.0
        self.pdc = 25920.0
        self._session_anchor = self.prev_close
        self._day_high = self.prev_close
        self._day_low = self.prev_close
        self._day_pnl_anchor = 0.0
        self._seq_base = 0  # absolute sequence id of candles[0] (monotonic across buffer trims)
        self._latest_moneyness: Dict[str, Any] = {}
        self._loop_errors = 0
        self.vix = 15.75
        self.vix_prev = 16.16
        self.ivp = 44.0
        self.fut_basis = 16.3
        self.fut_oi_chg_pct = 1.2
        self.oi_shift_vel = 0.15

        self.macro_locked = False
        self.macro = {
            "fii_cash_cr": 6305.0,
            "dii_cash_cr": -2306.0,
            "fii_fut_long_pct": 54.0,
            "bank_nifty_chg_pct": -0.42,
            "advances": 22,
            "declines": 27,
            "usd_inr": 92.74,
            "usd_inr_base": 92.38,
            "brent_crude": 92.38,
            "brent_base": 90.44,
            "india_10y_yield": 7.31,
            "gift_nifty_gap_pct": 0.15,
            "nifty_pe": 21.30,
            "nifty_pe_median": 20.86,
            "nifty_pb": 3.21,
            "rbi_repo_rate": 5.50,
            "rbi_stance": "Neutral",
        }
        self.constituents: List[ConstituentTick] = [
            ConstituentTick(sym, w, round(self._rng.uniform(-0.8, 0.5), 2))
            for sym, w in TOP10_WEIGHTS
        ]

        self.candles: List[Candle] = []
        self.bar_meta: List[Dict[str, Any]] = []
        self.option_chain: List[OptionStrikeRow] = []
        # Bar-open option chain per candle timestamp (rolling) -> feeds ~15-min fresh OI velocity to the engine
        self._chain_hist: Dict[str, List[OptionStrikeRow]] = {}
        self.signals_log: List[Dict[str, Any]] = []
        self.positions: List[PaperPosition] = []
        self._pos_seq = 1
        self.latest_eval: Dict[str, Any] = {}
        self.adapter: Optional[BaseBrokerAdapter] = None

        self._subscribers: Set[queue.Queue] = set()
        self._sub_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None

        self._seed_session()

    # ------------------------------------------------------------------
    # Regime & Market Synthesis
    # ------------------------------------------------------------------

    @staticmethod
    def _latest_trading_day_iso(ref: Optional[datetime] = None) -> str:
        d = (ref or datetime.now(IST)).date()
        while d.weekday() >= 5:
            d -= timedelta(days=1)
        return d.strftime("%Y-%m-%d")

    @staticmethod
    def _next_trading_day_iso(iso_str: str) -> str:
        try:
            d = datetime.strptime(iso_str, "%Y-%m-%d").date() + timedelta(days=1)
        except Exception:
            d = datetime.now(IST).date()
        while d.weekday() >= 5:
            d += timedelta(days=1)
        return d.strftime("%Y-%m-%d")

    @staticmethod
    def _subdivide_to_1m(bar: Candle, tf_min: int, rng: random.Random) -> List[Candle]:
        n = max(1, int(tf_min))
        if n == 1:
            return [Candle(bar.timestamp, bar.open, bar.high, bar.low, bar.close, bar.volume, date=bar.date)]
        try:
            hh, mm = (int(x) for x in bar.timestamp.split(":")[:2])
            start_m = hh * 60 + mm
        except Exception:
            start_m = 9 * 60 + 15
        hi_slot = rng.randrange(n)
        lo_slot = (hi_slot + 1 + rng.randrange(max(1, n - 1))) % n
        out: List[Candle] = []
        prev_c = bar.open
        vol_each = round(bar.volume / n, 0)
        for k in range(n):
            m_now = start_m + k
            ts = f"{(m_now // 60) % 24:02d}:{m_now % 60:02d}"
            o = prev_c
            if k == n - 1:
                c = bar.close
            else:
                frac = (k + 1) / n
                mid = bar.open + (bar.close - bar.open) * frac
                jitter = (bar.high - bar.low) * 0.14 * rng.uniform(-1.0, 1.0)
                c = round(min(bar.high, max(bar.low, mid + jitter)), 2)
            h = bar.high if k == hi_slot else round(min(bar.high, max(o, c) + (bar.high - max(o, c)) * rng.uniform(0.05, 0.35)), 2)
            l = bar.low if k == lo_slot else round(max(bar.low, min(o, c) - (min(o, c) - bar.low) * rng.uniform(0.05, 0.35)), 2)
            out.append(Candle(ts, round(o, 2), max(h, o, c), min(l, o, c), round(c, 2), vol_each, date=bar.date))
            prev_c = c
        out[-1].close = bar.close
        out[hi_slot].high = max(out[hi_slot].high, bar.high)
        out[lo_slot].low = min(out[lo_slot].low, bar.low)
        return out

    @staticmethod
    def _resample_candles(src_1m: List[Candle], tf_min: int) -> List[Candle]:
        tf = max(1, int(tf_min))
        if tf == 1 or not src_1m:
            return [Candle(c.timestamp, c.open, c.high, c.low, c.close, c.volume, date=c.date) for c in src_1m]
        out: List[Candle] = []
        cur_key: Optional[str] = None
        for c in src_1m:
            try:
                hh, mm = (int(x) for x in c.timestamp.split(":")[:2])
                mins = hh * 60 + mm
            except Exception:
                mins = 9 * 60 + 15
            open_m = 9 * 60 + 15
            b_m = open_m + ((mins - open_m) // tf) * tf if mins >= open_m else (mins // tf) * tf
            bts = f"{(b_m // 60) % 24:02d}:{b_m % 60:02d}"
            bkey = f"{c.date or ''}|{bts}"
            if out and cur_key == bkey:
                last = out[-1]
                last.high = round(max(last.high, c.high), 2)
                last.low = round(min(last.low, c.low), 2)
                last.close = c.close
                last.volume = round(last.volume + c.volume, 0)
            else:
                cur_key = bkey
                out.append(Candle(bts, c.open, c.high, c.low, c.close, c.volume, date=c.date))
        return out

    def _bars_per_session(self) -> int:
        return max(1, SESSION_MINUTES // max(1, self.timeframe_min))

    def _format_time(self, idx: int) -> str:
        offset = (idx % self._bars_per_session()) * self.timeframe_min
        tot = 9 * 60 + 15 + offset
        return f"{tot // 60:02d}:{tot % 60:02d}"

    def _bounded_drift(self, price: float, drift: float) -> float:
        """Mean-revert the synthetic drift so intraday spot stays inside a realistic NSE day range.

        Without this the trending regimes compound 10+ pts/bar forever (spot ran +20% with
        RSI/ADX pinned at 100). The drift fades as spot approaches ±SIM_SOFT_RANGE_PCT from the
        session anchor (previous close) and a gentle pull back toward it is always applied.
        """
        anchor = self._session_anchor or price
        dev_pct = (price - anchor) / max(anchor, 1.0) * 100.0
        if drift * dev_pct > 0:
            drift *= max(0.0, 1.0 - abs(dev_pct) / SIM_SOFT_RANGE_PCT)
        return drift - dev_pct * 1.6

    def _roll_session(self) -> float:
        """Close the simulated trading day and open the next one. Returns the gap-adjusted open."""
        last_close = self.candles[-1].close
        self.prev_close = round(last_close, 2)
        self.pdc = self.prev_close
        self.pdh = round(self._day_high, 2)
        self.pdl = round(self._day_low, 2)
        self.vix_prev = self.vix
        self._last_signal_type = "NEUTRAL"
        # Daily circuit breaker & P&L baseline reset at the new session open
        self._day_pnl_anchor = sum(p.pnl for p in self.positions)
        self.breaker_locked = False
        gap = -(last_close - SIM_BASE_SPOT) * 0.30 + self._rng.uniform(-35.0, 35.0)
        new_open = round(last_close + gap, 2)
        self._session_anchor = self.prev_close
        self._day_high = new_open
        self._day_low = new_open
        self._session_date = self._next_trading_day_iso(self._session_date)
        return new_open

    def _regime_targets(self, regime: str, step: int) -> Dict[str, float]:
        if regime == "bull_breakout":
            return dict(drift=4.8, vol=12.5, bias=0.88, chop=0.10, vix=14.3, basis=31.0, fut_oi=4.6, fii=4900, dii=1650, ls=65, bnf=1.48, adv=41)
        if regime == "bear_distribution":
            return dict(drift=-5.0, vol=13.5, bias=-0.90, chop=0.10, vix=19.2, basis=-12.0, fut_oi=5.2, fii=-5350, dii=820, ls=30, bnf=-1.65, adv=10)
        if regime == "theta_chop":
            return dict(drift=math.sin(step * 0.65) * 4.0, vol=6.0, bias=0.0, chop=0.88, vix=13.7, basis=11.0, fut_oi=0.1, fii=280, dii=-250, ls=50, bnf=0.04, adv=24)
        if regime == "rbi_vol_spike":
            w = 1.0 if math.sin(step * 0.18) >= 0 else -1.0
            return dict(drift=w * 6.2, vol=19.0, bias=w * 0.82, chop=0.05, vix=21.4, basis=w * 28.0, fut_oi=6.1, fii=w * 4200, dii=900, ls=50 + w * 14, bnf=w * 1.9, adv=39 if w > 0 else 12)

        phase = step % 64
        if phase < 18:
            return dict(drift=3.9, vol=11.5, bias=0.78, chop=0.12, vix=14.9, basis=26.0, fut_oi=3.4, fii=4400, dii=1100, ls=61, bnf=1.15, adv=38)
        if phase < 30:
            return dict(drift=math.sin(step * 0.7) * 3.5, vol=6.5, bias=0.05, chop=0.72, vix=14.5, basis=14.0, fut_oi=0.4, fii=900, dii=-400, ls=51, bnf=0.10, adv=25)
        if phase < 50:
            return dict(drift=-4.2, vol=13.0, bias=-0.82, chop=0.12, vix=17.8, basis=-6.0, fut_oi=4.2, fii=-4100, dii=650, ls=34, bnf=-1.35, adv=13)
        return dict(drift=3.5, vol=11.0, bias=0.68, chop=0.14, vix=15.5, basis=22.0, fut_oi=2.8, fii=3800, dii=850, ls=59, bnf=0.98, adv=36)

    def _apply_regime_macro(self, rt: Dict[str, float]) -> None:
        self.vix = round(self.vix + (rt["vix"] - self.vix) * 0.14 + self._rng.uniform(-0.04, 0.04), 2)
        self.fut_basis = round(self.fut_basis + (rt["basis"] - self.fut_basis) * 0.18, 1)
        self.fut_oi_chg_pct = round(self.fut_oi_chg_pct + (rt["fut_oi"] - self.fut_oi_chg_pct) * 0.18, 2)
        self.oi_shift_vel = round(self.oi_shift_vel + (rt["bias"] - self.oi_shift_vel) * 0.22, 2)
        if not self.macro_locked:
            self.macro["fii_cash_cr"] = round(self.macro["fii_cash_cr"] + (rt["fii"] - self.macro["fii_cash_cr"]) * 0.16, 0)
            self.macro["dii_cash_cr"] = round(self.macro["dii_cash_cr"] + (rt["dii"] - self.macro["dii_cash_cr"]) * 0.16, 0)
            self.macro["fii_fut_long_pct"] = round(self.macro["fii_fut_long_pct"] + (rt["ls"] - self.macro["fii_fut_long_pct"]) * 0.16, 1)
            self.macro["bank_nifty_chg_pct"] = round(self.macro["bank_nifty_chg_pct"] + (rt["bnf"] - self.macro["bank_nifty_chg_pct"]) * 0.2, 2)
            self.macro["advances"] = int(round(self.macro["advances"] + (rt["adv"] - self.macro["advances"]) * 0.2))
            self.macro["declines"] = max(0, 49 - self.macro["advances"])
        for c in self.constituents:
            tgt = rt["bnf"] * self._rng.uniform(0.72, 1.25) + self._rng.uniform(-0.22, 0.22)
            c.chg_pct = round(c.chg_pct + (tgt - c.chg_pct) * 0.22, 2)

    def _build_chain(self, spot: float, bias: float, chop: float) -> List[OptionStrikeRow]:
        atm = int(round(spot / NIFTY_STRIKE_STEP) * NIFTY_STRIKE_STEP)
        t_years = max(self.dte_days, 0.15) / 365.0
        rows: List[OptionStrikeRow] = []
        for off in range(-6, 7):
            k = atm + off * NIFTY_STRIKE_STEP
            dist = (k - spot) / 100.0
            skew_tilt = 1.35 if chop > 0.6 else (1.45 - bias * 1.45)
            ce_iv = max(9.0, self.vix - 0.35 * dist + (0.7 * bias if bias > 0.3 else 0.0))
            pe_iv = max(9.5, self.vix + 0.45 * (-dist) + skew_tilt * 0.42)
            ce_ltp, ce_d, ce_g, ce_th = black_scholes_greeks(spot, k, t_years, ce_iv / 100.0, option_type="CE")
            pe_ltp, pe_d, pe_g, pe_th = black_scholes_greeks(spot, k, t_years, pe_iv / 100.0, option_type="PE")

            r_boost = 1.48 if k % 100 == 0 else 1.0
            decay = math.exp(-abs(off) * 0.16)
            base_ce = (42_00_000 if k >= atm else 16_50_000) * r_boost * decay
            base_pe = (42_00_000 if k <= atm else 16_50_000) * r_boost * decay
            ce_scale = max(0.65, min(1.55, 1.0 - bias * 0.34))
            pe_scale = max(0.65, min(1.55, 1.0 + bias * 0.34))

            ce_oi = int(base_ce * (1.15 if chop > 0.6 else ce_scale))
            pe_oi = int(base_pe * (1.14 if chop > 0.6 else pe_scale))
            if chop > 0.6:
                ce_chg = int(ce_oi * 0.14)
                pe_chg = int(pe_oi * 0.14)
                ce_prev, pe_prev = ce_ltp * 1.08, pe_ltp * 1.08
                ce_bid, ce_ask, pe_bid, pe_ask = 5500, 5600, 5500, 5600
            else:
                ce_chg = int(ce_oi * (-bias * 0.28 + (0.08 if k > atm else -0.04)))
                pe_chg = int(pe_oi * (bias * 0.28 + (0.08 if k < atm else -0.04)))
                ce_ret = max(-0.28, min(0.32, bias * 0.26))
                pe_ret = max(-0.28, min(0.32, -bias * 0.26))
                ce_prev = ce_ltp / (1.0 + ce_ret)
                pe_prev = pe_ltp / (1.0 + pe_ret)
                ce_bid, ce_ask = int(5800 + bias * 3000), int(5800 - bias * 2200)
                pe_bid, pe_ask = int(5800 - bias * 3000), int(5800 + bias * 2200)

            rows.append(OptionStrikeRow(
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
        return rows

    def _row_by_strike(self, strike: int) -> OptionStrikeRow:
        return min(self.option_chain, key=lambda r: abs(r.strike - strike))

    def _snapshot_moneyness_bundle(self, spot: float, signal: str, atr: float) -> Dict[str, Any]:
        """Compute live CE & PE ITM, ATM, OTM prices, Greeks, SL/T1/T2, efficiency & OPTIMAL tag."""
        atm = int(round(spot / NIFTY_STRIKE_STEP) * NIFTY_STRIKE_STEP)
        exp_code = format_expiry_label(self.expiry_iso).upper().replace(" ", "")
        is_bull = signal in ("STRONG BUY", "BUY")
        is_bear = signal in ("STRONG SELL", "SELL")
        t_years = max(self.dte_days, 0.15) / 365.0

        def make_leg(opt_type: str, moneyness: str, strike: int) -> Dict[str, Any]:
            row = self._row_by_strike(strike)
            if opt_type == "CE":
                ltp, prev, delta, gamma, theta, iv, oi, chg_oi, bid_q, ask_q = (
                    row.ce_ltp, row.ce_prev_ltp, row.ce_delta, row.ce_gamma, row.ce_theta,
                    row.ce_iv, row.ce_oi, row.ce_chg_oi, row.ce_bid_qty, row.ce_ask_qty,
                )
                leg_sig = "STRONG BUY CE" if signal == "STRONG BUY" else "BUY CE" if signal == "BUY" else "AVOID / EXIT CE" if is_bear else "WAIT"
            else:
                ltp, prev, delta, gamma, theta, iv, oi, chg_oi, bid_q, ask_q = (
                    row.pe_ltp, row.pe_prev_ltp, row.pe_delta, row.pe_gamma, row.pe_theta,
                    row.pe_iv, row.pe_oi, row.pe_chg_oi, row.pe_bid_qty, row.pe_ask_qty,
                )
                leg_sig = "STRONG BUY PE" if signal == "STRONG SELL" else "BUY PE" if signal == "SELL" else "AVOID / EXIT PE" if is_bull else "WAIT"

            chg_pct = ((ltp - prev) / max(prev, 0.5)) * 100.0
            risk_pts = max(12.0, abs(delta) * max(atr, 15.0) * 1.55)
            sl = round(max(ltp * 0.72, min(ltp * 0.88, ltp - risk_pts)), 1)
            r = max(ltp - sl, 8.0)
            t1 = round(ltp + r * 1.5, 1)
            t2 = round(ltp + r * 2.5, 1)
            eff = score_strike_efficiency(ltp, delta, gamma, theta, bid_q, ask_q, max(atr, 15.0), self.dte_days, moneyness)
            vega = black_scholes_vega(spot, row.strike, t_years, iv / 100.0)
            return {
                "key": f"{opt_type.lower()}_{moneyness.lower()}",
                "option_type": opt_type,
                "moneyness": moneyness,
                "strike": row.strike,
                "contract": f"NIFTY {exp_code} {row.strike} {opt_type}",
                "ltp": round(ltp, 2),
                "prev_ltp": round(prev, 2),
                "chg_pct": round(chg_pct, 2),
                "delta": round(delta, 2),
                "gamma": round(gamma, 6),
                "theta": round(theta, 1),
                "vega": vega,
                "iv": round(iv, 1),
                "oi": oi,
                "chg_oi": chg_oi,
                "sl": sl,
                "t1": t1,
                "t2": t2,
                "cap_per_lot": round(ltp * NIFTY_LOT_SIZE, 0),
                "risk_per_lot": round(r * NIFTY_LOT_SIZE, 0),
                "signal": leg_sig,
                "active": (opt_type == "CE" and is_bull) or (opt_type == "PE" and is_bear),
                "efficiency_score": eff["efficiency_score"],
                "convexity_ratio": eff["convexity_ratio"],
                "breakeven_1h_pts": eff["breakeven_1h_pts"],
                "optimal": False,
            }

        ce = {
            "itm": make_leg("CE", "ITM", atm - NIFTY_STRIKE_STEP),
            "atm": make_leg("CE", "ATM", atm),
            "otm": make_leg("CE", "OTM", atm + NIFTY_STRIKE_STEP),
        }
        pe = {
            "itm": make_leg("PE", "ITM", atm + NIFTY_STRIKE_STEP),
            "atm": make_leg("PE", "ATM", atm),
            "otm": make_leg("PE", "OTM", atm - NIFTY_STRIKE_STEP),
        }
        # Tag mathematically optimal strike on CE and PE
        best_ce = max(ce.keys(), key=lambda m: ce[m]["efficiency_score"])
        best_pe = max(pe.keys(), key=lambda m: pe[m]["efficiency_score"])
        ce[best_ce]["optimal"] = True
        pe[best_pe]["optimal"] = True
        return {"atm_strike": atm, "ce": ce, "pe": pe}

    def _build_option_candle_series(self, moneyness_bundle: Dict[str, Any]) -> Dict[str, Any]:
        """Derive synchronized live OHLC premium candle histories for all 6 CE/PE ITM/ATM/OTM strikes."""
        t_years = max(self.dte_days, 0.15) / 365.0
        charts: Dict[str, Any] = {}
        legs = [
            moneyness_bundle["ce"]["itm"],
            moneyness_bundle["ce"]["atm"],
            moneyness_bundle["ce"]["otm"],
            moneyness_bundle["pe"]["itm"],
            moneyness_bundle["pe"]["atm"],
            moneyness_bundle["pe"]["otm"],
        ]
        for leg in legs:
            k = leg["strike"]
            opt_type = leg["option_type"]
            vol = max(leg["iv"] / 100.0, 0.08)
            opt_candles: List[Dict[str, Any]] = []
            for c in self.candles:
                p_o = black_scholes_greeks(c.open, k, t_years, vol, option_type=opt_type)[0]
                p_c = black_scholes_greeks(c.close, k, t_years, vol, option_type=opt_type)[0]
                if opt_type == "CE":
                    p_h = black_scholes_greeks(c.high, k, t_years, vol, option_type="CE")[0]
                    p_l = black_scholes_greeks(c.low, k, t_years, vol, option_type="CE")[0]
                else:
                    p_h = black_scholes_greeks(c.low, k, t_years, vol, option_type="PE")[0]
                    p_l = black_scholes_greeks(c.high, k, t_years, vol, option_type="PE")[0]
                opt_candles.append({
                    "date": c.date or self._session_date,
                    "timestamp": c.timestamp,
                    "open": round(p_o, 2),
                    "high": round(max(p_o, p_c, p_h), 2),
                    "low": round(min(p_o, p_c, p_l), 2),
                    "close": round(p_c, 2),
                    "volume": round(c.volume * (0.45 if leg["moneyness"] == "ATM" else 0.28), 0),
                })
            # Anchor final bar close directly to live chain LTP
            if opt_candles:
                opt_candles[-1]["close"] = leg["ltp"]
                opt_candles[-1]["high"] = round(max(opt_candles[-1]["high"], leg["ltp"]), 2)
                opt_candles[-1]["low"] = round(min(opt_candles[-1]["low"], leg["ltp"]), 2)
            charts[leg["key"]] = {
                "strike": k,
                "option_type": opt_type,
                "moneyness": leg["moneyness"],
                "contract": leg["contract"],
                "ltp": leg["ltp"],
                "sl": leg["sl"],
                "t1": leg["t1"],
                "t2": leg["t2"],
                "candles": opt_candles,
            }
        return charts

    def _current_fundamentals(self) -> FundamentalMacroState:
        m = self.macro
        usd_chg = ((m["usd_inr"] - m["usd_inr_base"]) / m["usd_inr_base"]) * 100.0
        brent_chg = ((m["brent_crude"] - m["brent_base"]) / m["brent_base"]) * 100.0
        return FundamentalMacroState(
            fii_cash_cr=float(m["fii_cash_cr"]),
            dii_cash_cr=float(m["dii_cash_cr"]),
            fii_fut_long_pct=float(m["fii_fut_long_pct"]),
            bank_nifty_chg_pct=float(m["bank_nifty_chg_pct"]),
            advances=int(m["advances"]),
            declines=int(m["declines"]),
            usd_inr=float(m["usd_inr"]),
            usd_inr_chg_pct=round(usd_chg, 2),
            brent_crude=float(m["brent_crude"]),
            brent_chg_pct=round(brent_chg, 2),
            india_10y_yield=float(m["india_10y_yield"]),
            gift_nifty_gap_pct=float(m["gift_nifty_gap_pct"]),
            nifty_pe=float(m["nifty_pe"]),
            nifty_pe_median=float(m["nifty_pe_median"]),
            nifty_pb=float(m["nifty_pb"]),
            rbi_repo_rate=float(m["rbi_repo_rate"]),
            rbi_stance=str(m["rbi_stance"]),  # type: ignore[arg-type]
            constituents=[ConstituentTick(c.symbol, c.weight, c.chg_pct) for c in self.constituents],
        )

    def _prev_chain_for_velocity(self, lookback_bars: int = 3) -> Optional[List[OptionStrikeRow]]:
        """Store the bar-open chain per candle and return the chain from ~15 min (3 x 5m bars) earlier."""
        if not self.candles or not self.option_chain:
            return None
        cur_ts = self.candles[-1].timestamp
        if cur_ts not in self._chain_hist:
            self._chain_hist[cur_ts] = self.option_chain
            while len(self._chain_hist) > 12:
                self._chain_hist.pop(next(iter(self._chain_hist)))
        if len(self.candles) <= lookback_bars:
            return None
        return self._chain_hist.get(self.candles[-1 - lookback_bars].timestamp)

    def _evaluate_and_stamp(self, bar_idx: int) -> None:
        spot = self.candles[-1].close
        vix_chg = ((self.vix - self.vix_prev) / self.vix_prev) * 100.0
        prev_chain = self._prev_chain_for_velocity()
        snap = MarketSnapshot(
            candles=self.candles,
            spot=spot,
            prev_close=self.prev_close,
            pdh=self.pdh,
            pdl=self.pdl,
            pdc=self.pdc,
            futures_price=round(spot + self.fut_basis, 2),
            futures_oi=1_48_50_000,
            futures_oi_chg_pct=self.fut_oi_chg_pct,
            india_vix=self.vix,
            india_vix_chg_pct=round(vix_chg, 2),
            iv_percentile=self.ivp,
            dte_days=self.dte_days,
            expiry_label=format_expiry_label(self.expiry_iso),
            straddle_vwap=round(self._straddle_vwap, 2),
            oi_shift_score=self.oi_shift_vel,
            option_chain=self.option_chain,
            fundamentals=self._current_fundamentals(),
            option_chain_prev=prev_chain,
        )
        ev = evaluate_scanner(snap)
        ev_dict = ev.to_dict()
        moneyness_now = self._snapshot_moneyness_bundle(spot, ev.signal, ev.atr)

        stamped: Optional[str] = None
        stamped_opt_prices: Optional[Dict[str, Any]] = None

        if bar_idx >= 18 and ev.signal != "NEUTRAL":
            cooldown_ok = (bar_idx - self._last_signal_bar) >= 5
            is_upgrade = ev.signal != self._last_signal_type and ev.signal.startswith("STRONG")
            if (ev.signal != self._last_signal_type and cooldown_ok) or is_upgrade:
                self._last_signal_bar = bar_idx
                self._last_signal_type = ev.signal
                stamped = ev.signal
                side = "ce" if ev.signal in ("STRONG BUY", "BUY") else "pe"
                legs = moneyness_now[side]
                stamped_opt_prices = {
                    "side": side.upper(),
                    "itm": {"strike": legs["itm"]["strike"], "ltp": legs["itm"]["ltp"], "delta": legs["itm"]["delta"]},
                    "atm": {"strike": legs["atm"]["strike"], "ltp": legs["atm"]["ltp"], "delta": legs["atm"]["delta"]},
                    "otm": {"strike": legs["otm"]["strike"], "ltp": legs["otm"]["ltp"], "delta": legs["otm"]["delta"]},
                }
                self.signals_log.insert(0, {
                    "bar_idx": bar_idx,
                    "date": self.candles[bar_idx].date or self._session_date,
                    "time": self.candles[bar_idx].timestamp,
                    "signal": ev.signal,
                    "spot": spot,
                    "score": ev.composite_score,
                    "contract": ev.trade_ticket.contract,
                    "option_type": ev.trade_ticket.option_type,
                    "strike": ev.trade_ticket.strike,
                    "entry_ltp": ev.trade_ticket.ltp,
                    "option_prices": stamped_opt_prices,
                })
                if len(self.signals_log) > 35:
                    self.signals_log.pop()

        atm = ev.atm_strike
        near_oi = sum(r.pe_chg_oi - r.ce_chg_oi for r in self.option_chain if abs(r.strike - atm) <= 150) / 1e5
        meta = {
            "vwap": ev.vwap,
            "supertrend": ev.supertrend,
            "supertrend_dir": ev.supertrend_dir,
            "score": ev.composite_score,
            "rsi": ev.rsi,
            "adx": ev.adx,
            "net_oi_l": round(near_oi, 2),
            "signal": stamped,
            "option_prices": stamped_opt_prices,
            "ce_snapshot": {
                "itm": {"strike": moneyness_now["ce"]["itm"]["strike"], "ltp": moneyness_now["ce"]["itm"]["ltp"]},
                "atm": {"strike": moneyness_now["ce"]["atm"]["strike"], "ltp": moneyness_now["ce"]["atm"]["ltp"]},
                "otm": {"strike": moneyness_now["ce"]["otm"]["strike"], "ltp": moneyness_now["ce"]["otm"]["ltp"]},
            },
            "pe_snapshot": {
                "itm": {"strike": moneyness_now["pe"]["itm"]["strike"], "ltp": moneyness_now["pe"]["itm"]["ltp"]},
                "atm": {"strike": moneyness_now["pe"]["atm"]["strike"], "ltp": moneyness_now["pe"]["atm"]["ltp"]},
                "otm": {"strike": moneyness_now["pe"]["otm"]["strike"], "ltp": moneyness_now["pe"]["otm"]["ltp"]},
            },
        }
        if bar_idx < len(self.bar_meta):
            prev = self.bar_meta[bar_idx]
            if prev.get("signal"):
                meta["signal"] = prev["signal"]
                meta["option_prices"] = prev.get("option_prices")
            self.bar_meta[bar_idx] = meta
        else:
            self.bar_meta.append(meta)

        self.latest_eval = ev_dict
        self._latest_moneyness = moneyness_now
        self._mark_paper_positions()

    def _seed_session(self) -> None:
        with self.lock:
            self.candles = []
            self._base_1m = []
            self._session_date = self._latest_trading_day_iso()
            self.bar_meta = []
            self.signals_log = []
            self._chain_hist = {}
            self._last_signal_bar = -20
            self._last_signal_type = "NEUTRAL"
            self._bar_counter = 0
            self._seq_base = 0
            self._session_anchor = self.prev_close

            # Fresh boot must land inside an active trading window (13:30 IST AFTERNOON_GAMMA_PRIME).
            # Previously 68 bars were seeded which ended at 14:50 and drifted into the 15:10+ CLOSING_CUTOFF
            # within seconds -> every CE/PE card showed WAIT and Paper Buy was blocked out of the box.
            seed_bars = max(20, (SIM_SEED_END_MINS - (9 * 60 + 15)) // max(1, self.timeframe_min) + 1)
            seed_bars = min(seed_bars, self._bars_per_session())
            price = 25885.0
            self._day_high = price
            self._day_low = price
            for i in range(seed_bars):
                rt = self._regime_targets("adaptive", i)
                self._apply_regime_macro(rt)
                o = price
                drift = self._bounded_drift(o, rt["drift"])
                c = round(o + drift + self._rng.uniform(-rt["vol"] * 0.45, rt["vol"] * 0.45), 2)
                h = round(max(o, c) + self._rng.uniform(2.0, rt["vol"] * 0.55), 2)
                l = round(min(o, c) - self._rng.uniform(2.0, rt["vol"] * 0.55), 2)
                v = round(135_000 + self._rng.uniform(0, 145_000) * (1 + abs(rt["bias"]) * 0.6), 0)
                bar = Candle(self._format_time(i), o, h, l, c, v, date=self._session_date)
                self.candles.append(bar)
                self._base_1m.extend(self._subdivide_to_1m(bar, self.timeframe_min, self._sub_rng))
                self._day_high = max(self._day_high, h)
                self._day_low = min(self._day_low, l)
                price = c
                self._bar_counter = i + 1

                self.option_chain = self._build_chain(c, rt["bias"], rt["chop"])
                atm_r = self.option_chain[6]
                straddle = atm_r.ce_ltp + atm_r.pe_ltp
                self._straddle_vwap = straddle if i == 0 else (self._straddle_vwap * 0.96 + straddle * 0.04)
                self._evaluate_and_stamp(i)

    # ------------------------------------------------------------------
    # Real-Time Tick Advancement & Broker Ingestion
    # ------------------------------------------------------------------

    def step(self, force_new_bar: bool = False) -> Dict[str, Any]:
        with self.lock:
            self.warning = None
            if self.broker in BROKER_REGISTRY and self.adapter is not None:
                try:
                    live_snap = self.adapter.fetch_market_snapshot(self._current_fundamentals())
                    self._ingest_live_snapshot(live_snap)
                    payload = self.get_payload()
                    self._broadcast(payload)
                    return payload
                except Exception as exc:
                    self.warning = f"{self.broker.upper()} live feed unavailable ({exc}); running calibrated engine."
            elif self.broker == "nse":
                raw = fetch_nse_option_chain_live(timeout=4.0)
                if raw:
                    live_snap = parse_nse_public_snapshot(raw, self.expiry_iso)
                    if live_snap:
                        self._ingest_live_snapshot(live_snap)
                        payload = self.get_payload()
                        self._broadcast(payload)
                        return payload
                self.warning = "NSE public API rate-limited/outside market hours; running calibrated engine."

            rt = self._regime_targets(self.regime, self._bar_counter)
            self._apply_regime_macro(rt)

            if force_new_bar or self._tick_in_bar >= 5:
                self._tick_in_bar = 0
                prev = self.candles[-1]
                new_session = self._bar_counter % self._bars_per_session() == 0
                o = self._roll_session() if new_session else prev.close
                drift = self._bounded_drift(o, rt["drift"])
                c = round(o + drift + self._rng.uniform(-rt["vol"] * 0.45, rt["vol"] * 0.45), 2)
                h = round(max(o, c) + self._rng.uniform(2.0, rt["vol"] * 0.55), 2)
                l = round(min(o, c) - self._rng.uniform(2.0, rt["vol"] * 0.55), 2)
                v = round(125_000 + self._rng.uniform(0, 165_000) * (1 + abs(rt["bias"]) * 0.65), 0)
                bar = Candle(self._format_time(self._bar_counter), o, h, l, c, v, date=self._session_date)
                self.candles.append(bar)
                self._base_1m.extend(self._subdivide_to_1m(bar, self.timeframe_min, self._sub_rng))
                if len(self._base_1m) > 900:
                    self._base_1m = self._base_1m[-900:]
                self._day_high = max(self._day_high, h)
                self._day_low = min(self._day_low, l)
                self._bar_counter += 1
                while len(self.candles) > MAX_BUFFER_BARS:
                    self.candles.pop(0)
                    if self.bar_meta:
                        self.bar_meta.pop(0)
                    self._seq_base += 1
                    self._last_signal_bar = max(-20, self._last_signal_bar - 1)
                    for s in self.signals_log:
                        s["bar_idx"] -= 1
                self.option_chain = self._build_chain(c, rt["bias"], rt["chop"])
                atm_r = self.option_chain[6]
                self._straddle_vwap = self._straddle_vwap * 0.96 + (atm_r.ce_ltp + atm_r.pe_ltp) * 0.04
                self._evaluate_and_stamp(len(self.candles) - 1)
            else:
                self._tick_in_bar += 1
                cur = self.candles[-1]
                drift = self._bounded_drift(cur.close, rt["drift"])
                micro = drift * 0.26 + self._rng.uniform(-rt["vol"] * 0.22, rt["vol"] * 0.22)
                cur.close = round(cur.close + micro, 2)
                cur.high = round(max(cur.high, cur.close), 2)
                cur.low = round(min(cur.low, cur.close), 2)
                self._day_high = max(self._day_high, cur.high)
                self._day_low = min(self._day_low, cur.low)
                vol_add = self._rng.uniform(14_000, 28_000)
                cur.volume = round(cur.volume + vol_add, 0)
                if self._base_1m:
                    b1 = self._base_1m[-1]
                    b1.close = cur.close
                    b1.high = round(max(b1.high, cur.close), 2)
                    b1.low = round(min(b1.low, cur.close), 2)
                    b1.volume = round(b1.volume + vol_add, 0)
                self.option_chain = self._build_chain(cur.close, rt["bias"], rt["chop"])
                self._evaluate_and_stamp(len(self.candles) - 1)

            payload = self.get_payload()
        self._broadcast(payload)
        return payload

    def _ingest_live_snapshot(self, snap: MarketSnapshot) -> None:
        now_ist = datetime.now(IST)
        today_iso = now_ist.strftime("%Y-%m-%d")
        new_candles = [
            Candle(c.timestamp, c.open, c.high, c.low, c.close, c.volume, date=c.date or today_iso)
            for c in snap.candles[-MAX_BUFFER_BARS:]
        ]
        # Merge real-time spot tick into the forming NSE intraday bar so live broker charts stream intra-bar
        is_mkt_open = now_ist.weekday() < 5 and (9 * 60 + 15) <= (now_ist.hour * 60 + now_ist.minute) < (15 * 60 + 30)
        if is_mkt_open and snap.spot > 0 and new_candles:
            cur_bucket = nse_bucket_hhmm(now_ist, self.timeframe_min)
            last_c = new_candles[-1]
            prev_live = self.candles[-1] if self.candles else None
            if last_c.date == today_iso and last_c.timestamp == cur_bucket:
                hi = max(last_c.high, snap.spot, prev_live.high if (prev_live and prev_live.date == today_iso and prev_live.timestamp == cur_bucket) else snap.spot)
                lo = min(last_c.low, snap.spot, prev_live.low if (prev_live and prev_live.date == today_iso and prev_live.timestamp == cur_bucket) else snap.spot)
                last_c.close = round(snap.spot, 2)
                last_c.high = round(hi, 2)
                last_c.low = round(lo, 2)
            elif (last_c.date or "") < today_iso or (last_c.date == today_iso and last_c.timestamp < cur_bucket):
                if prev_live and prev_live.date == today_iso and prev_live.timestamp == cur_bucket:
                    new_candles.append(Candle(cur_bucket, prev_live.open, round(max(prev_live.high, snap.spot), 2), round(min(prev_live.low, snap.spot), 2), round(snap.spot, 2), prev_live.volume + 5000.0, date=today_iso))
                else:
                    o_px = last_c.close if last_c.date == today_iso else (snap.prev_close or snap.spot)
                    new_candles.append(Candle(cur_bucket, round(o_px, 2), round(max(o_px, snap.spot), 2), round(min(o_px, snap.spot), 2), round(snap.spot, 2), 45_000.0, date=today_iso))
                new_candles = new_candles[-MAX_BUFFER_BARS:]
        if new_candles:
            self._session_date = new_candles[-1].date or today_iso
            self._base_1m = []
            for c in new_candles:
                self._base_1m.extend(self._subdivide_to_1m(c, self.timeframe_min, self._sub_rng))
            self._base_1m = self._base_1m[-900:]
        # Keep bar_meta (signals/score history) aligned when the broker's rolling window slides forward
        dropped = 0
        if self.candles and new_candles:
            prev_first_ts = self.candles[0].timestamp
            prev_len = len(self.candles)
            for j in range(min(prev_len, len(new_candles))):
                if new_candles[0].timestamp == self.candles[j].timestamp:
                    dropped = j
                    break
            else:
                dropped = prev_len if new_candles[0].timestamp != prev_first_ts else 0
        if dropped:
            self.bar_meta = self.bar_meta[dropped:]
            self._seq_base += dropped
            self._last_signal_bar = max(-20, self._last_signal_bar - dropped)
            for s in self.signals_log:
                s["bar_idx"] -= dropped
        self.candles = new_candles
        self.option_chain = snap.option_chain
        self.prev_close = snap.prev_close
        self._session_anchor = snap.prev_close
        self.pdh = snap.pdh
        self.pdl = snap.pdl
        self.vix = snap.india_vix
        self.fut_basis = round(snap.futures_price - snap.spot, 1)
        self.dte_days = snap.dte_days
        self._straddle_vwap = snap.straddle_vwap
        while len(self.bar_meta) < len(self.candles):
            self.bar_meta.append({"vwap": snap.spot, "supertrend": snap.spot, "supertrend_dir": 1, "score": 0.0, "rsi": 50.0, "adx": 20.0, "net_oi_l": 0.0, "signal": None, "option_prices": None})
        if len(self.bar_meta) > len(self.candles):
            self.bar_meta = self.bar_meta[-len(self.candles):]
        self._evaluate_and_stamp(len(self.candles) - 1)

    # ------------------------------------------------------------------
    # Paper Trading Desk (ITM / ATM / OTM CE & PE, 65 Qty / Lot)
    # ------------------------------------------------------------------

    def _lookup_ltp(self, strike: int, opt_type: str, fallback: float) -> float:
        for r in self.option_chain:
            if r.strike == strike:
                return r.ce_ltp if opt_type == "CE" else r.pe_ltp
        return fallback

    def _lookup_greeks(self, strike: int, opt_type: str) -> tuple[float, float, float, float]:
        spot = self.candles[-1].close if self.candles else 25893.25
        t_years = max(self.dte_days, 0.15) / 365.0
        row = self._row_by_strike(strike)
        if opt_type == "CE":
            v = black_scholes_vega(spot, row.strike, t_years, row.ce_iv / 100.0)
            return row.ce_delta, row.ce_gamma, row.ce_theta, v
        v = black_scholes_vega(spot, row.strike, t_years, row.pe_iv / 100.0)
        return row.pe_delta, row.pe_gamma, row.pe_theta, v

    def _consecutive_losses(self) -> int:
        cnt = 0
        for p in self.positions:
            if p.status == "OPEN":
                continue
            if p.pnl <= 0:
                cnt += 1
            else:
                break
        return cnt

    def _mark_paper_positions(self) -> None:
        now_t = self.candles[-1].timestamp if self.candles else "09:15"
        last_bar = getattr(self, "_last_marked_bar", -1)
        new_bar = last_bar != self._bar_counter
        self._last_marked_bar = self._bar_counter

        for pos in self.positions:
            if pos.status != "OPEN":
                continue
            if new_bar:
                pos.bars_held += 1

            # Aggregate live Greeks & MTM across single-leg or multi-leg structure
            if pos.strategy_kind == "IRON_CONDOR" and pos.legs:
                buyback = 0.0
                d_u = g_u = th_u = v_u = 0.0
                for lg in pos.legs:
                    sgn = 1.0 if lg["side"] == "BUY" else -1.0
                    cur_p = self._lookup_ltp(int(lg["strike"]), str(lg["option_type"]), float(lg["ltp"]))
                    buyback += -sgn * cur_p  # cost to buy back short minus long
                    ld, lgm, lth, lv = self._lookup_greeks(int(lg["strike"]), str(lg["option_type"]))
                    d_u += sgn * ld
                    g_u += sgn * lgm
                    th_u += sgn * lth
                    v_u += sgn * lv
                pos.current_ltp = round(max(0.5, buyback), 2)
                pos.delta_per_unit, pos.gamma_per_unit, pos.theta_per_unit, pos.vega_per_unit = round(d_u, 3), round(g_u, 6), round(th_u, 2), round(v_u, 2)
                pos.pnl = round((pos.entry_ltp - pos.current_ltp) * pos.qty, 2)
                if pos.target_1 > 0 and pos.current_ltp <= pos.target_1:
                    pos.status = "HIT_CONDOR_TP"
                    pos.exit_ltp = pos.current_ltp
                    pos.closed_at = now_t
                elif pos.stop_loss > 0 and pos.current_ltp >= pos.stop_loss:
                    pos.status = "HIT_SL"
                    pos.exit_ltp = pos.current_ltp
                    pos.closed_at = now_t
                continue

            if pos.strategy_kind == "DEBIT_SPREAD" and len(pos.legs) == 2:
                l0, l1 = pos.legs[0], pos.legs[1]
                p0 = self._lookup_ltp(int(l0["strike"]), str(l0["option_type"]), float(l0["ltp"]))
                p1 = self._lookup_ltp(int(l1["strike"]), str(l1["option_type"]), float(l1["ltp"]))
                ltp = max(0.5, p0 - p1)
                d0, g0, th0, v0 = self._lookup_greeks(int(l0["strike"]), str(l0["option_type"]))
                d1, g1, th1, v1 = self._lookup_greeks(int(l1["strike"]), str(l1["option_type"]))
                pos.delta_per_unit = round(d0 - d1, 3)
                pos.gamma_per_unit = round(g0 - g1, 6)
                pos.theta_per_unit = round(th0 - th1, 2)
                pos.vega_per_unit = round(v0 - v1, 2)
            else:
                ltp = self._lookup_ltp(pos.strike, pos.option_type, pos.current_ltp)
                d0, g0, th0, v0 = self._lookup_greeks(pos.strike, pos.option_type)
                pos.delta_per_unit, pos.gamma_per_unit, pos.theta_per_unit, pos.vega_per_unit = round(d0, 3), round(g0, 6), round(th0, 2), round(v0, 2)

            pos.current_ltp = round(ltp, 2)

            # v4.4 Auto Risk Management: Lock 50% at Target 1, pre-T1 +0.8R breakeven lock & Gamma ratchet
            ev_now = self.latest_eval or {}
            ev_sig = str(ev_now.get("signal", "NEUTRAL"))
            oc_rev = bool(ev_now.get("oc_flow_reversal", False))
            oc_rec = float(ev_now.get("oc_flow_recent", 0.0) or 0.0)
            if pos.strategy_kind == "DEBIT_SPREAD":
                if pos.target_1 > 0 and pos.current_ltp >= pos.target_1:
                    pos.t1_hit = True
                    t_m = 0.42 if pos.current_ltp >= pos.entry_ltp + pos.initial_risk_pts * 2.0 else 0.55
                    pos.stop_loss = round(max(pos.stop_loss, pos.entry_ltp + 2.5, pos.current_ltp - pos.initial_risk_pts * t_m), 2)
                elif pos.current_ltp >= pos.entry_ltp + pos.initial_risk_pts * 0.75:
                    pos.stop_loss = round(max(pos.stop_loss, pos.entry_ltp + 2.0), 2)
            elif not pos.t1_hit and pos.target_1 > 0 and pos.current_ltp >= pos.target_1:
                pos.t1_hit = True
                pos.realized_partial_pnl = round((pos.current_ltp - pos.entry_ltp) * (pos.qty * 0.5), 2)
                pos.stop_loss = round(max(pos.stop_loss, pos.entry_ltp + 2.0), 2)
            elif not pos.t1_hit and pos.current_ltp >= pos.entry_ltp + pos.initial_risk_pts * 0.85:
                pos.stop_loss = round(max(pos.stop_loss, pos.entry_ltp + 2.0), 2)
            elif pos.t1_hit:
                t_mult = 0.45 if pos.current_ltp >= pos.entry_ltp + pos.initial_risk_pts * 2.2 else 0.60
                trail_lvl = round(pos.current_ltp - pos.initial_risk_pts * t_mult, 2)
                pos.stop_loss = round(max(pos.stop_loss, trail_lvl), 2)

            rem_qty = (pos.qty * 0.5) if (pos.t1_hit and pos.strategy_kind != "DEBIT_SPREAD") else pos.qty
            pos.pnl = round(pos.realized_partial_pnl + (pos.current_ltp - pos.entry_ltp) * rem_qty, 2)

            flipped_sig = (pos.option_type == "CE" and ev_sig in ("SELL", "STRONG SELL")) or (
                pos.option_type == "PE" and ev_sig in ("BUY", "STRONG BUY")
            )
            oc_against = (
                not pos.t1_hit
                and pos.bars_held >= 4
                and pos.current_ltp <= pos.entry_ltp + pos.initial_risk_pts * 0.35
                and oc_rev
                and ((pos.option_type == "CE" and oc_rec <= -0.40) or (pos.option_type == "PE" and oc_rec >= 0.40))
            )
            if pos.stop_loss > 0 and pos.current_ltp <= pos.stop_loss:
                pos.status = "HIT_TRAIL_BE" if (pos.t1_hit or pos.stop_loss >= pos.entry_ltp) else "HIT_SL"
                pos.exit_ltp = pos.current_ltp
                pos.closed_at = now_t
            elif pos.target_2 > 0 and pos.current_ltp >= pos.target_2:
                pos.status = "HIT_T2"
                pos.exit_ltp = pos.current_ltp
                pos.closed_at = now_t
            elif pos.bars_held >= 2 and (flipped_sig or oc_against):
                pos.status = "OC_FLOW_EXIT" if oc_against else "SIGNAL_FLIP_EXIT"
                pos.exit_ltp = pos.current_ltp
                pos.closed_at = now_t
            elif not pos.t1_hit and pos.bars_held >= 7 and pos.current_ltp <= pos.entry_ltp + 1.0:
                pos.status = "HIT_TIME_STOP"
                pos.exit_ltp = pos.current_ltp
                pos.closed_at = now_t
            elif self._is_eod_square_off(now_t):
                pos.status = "EOD_SQUARE_OFF"
                pos.exit_ltp = pos.current_ltp
                pos.closed_at = now_t

        # Auto-trip Daily Max Loss Circuit Breaker (today's P&L only, baseline resets each session)
        day_pnl = sum(p.pnl for p in self.positions) - self._day_pnl_anchor
        if day_pnl <= self.daily_loss_limit_rs:
            self.breaker_locked = True

    @staticmethod
    def _is_eod_square_off(ts: str) -> bool:
        try:
            hh, mm = map(int, str(ts).split(":")[:2])
        except Exception:
            return False
        return hh * 60 + mm >= EOD_SQUARE_OFF_MINS

    def open_paper_trade(
        self,
        lots: int = 1,
        option_type: Optional[str] = None,
        moneyness: Optional[str] = None,
    ) -> PaperPosition:
        with self.lock:
            if self.breaker_locked:
                raise ValueError(f"Daily Loss Circuit Breaker LOCKED (<= ₹{self.daily_loss_limit_rs:,.0f}). Click 'Reset Breaker' to unlock.")
            if self.candles and self._is_eod_square_off(self.candles[-1].timestamp):
                raise ValueError("Past 15:20 IST intraday square-off — no new paper positions until the next session opens.")
            sig = str(self.latest_eval.get("signal", "NEUTRAL"))
            ticket = self.latest_eval.get("trade_ticket", {})
            chosen_type = str(option_type or ticket.get("option_type") or "NONE").upper()
            if chosen_type not in ("CE", "PE"):
                raise ValueError("Cannot open naked directional trade while signal is NEUTRAL / CHOP. Select a CE/PE strike or deploy the Iron Condor Playbook.")

            mon = (moneyness or ("itm" if sig.startswith("STRONG") else "atm")).lower()
            if mon not in ("itm", "atm", "otm"):
                mon = "atm"
            leg = self._latest_moneyness[chosen_type.lower()][mon]

            lots = max(1, min(50, int(lots)))
            qty = lots * NIFTY_LOT_SIZE
            entry_p = float(leg["ltp"])
            sl_p = float(leg["sl"])
            pos = PaperPosition(
                id=f"PT-{self._pos_seq:03d}",
                opened_at=self.candles[-1].timestamp,
                signal=sig if sig != "NEUTRAL" else f"MANUAL {chosen_type}",
                contract=str(leg["contract"]),
                strike=int(leg["strike"]),
                option_type=chosen_type,
                moneyness=mon.upper(),
                lots=lots,
                qty=qty,
                entry_ltp=entry_p,
                current_ltp=entry_p,
                stop_loss=sl_p,
                target_1=float(leg["t1"]),
                target_2=float(leg["t2"]),
                status="OPEN",
                pnl=0.0,
                initial_risk_pts=max(entry_p - sl_p, 10.0),
                strategy_kind="NAKED_LONG",
                delta_per_unit=float(leg.get("delta", 0.0)),
                gamma_per_unit=float(leg.get("gamma", 0.0)),
                theta_per_unit=float(leg.get("theta", 0.0)),
                vega_per_unit=float(leg.get("vega", 0.0)),
            )
            self._pos_seq += 1
            self.positions.insert(0, pos)
            payload = self.get_payload()
        self._broadcast(payload)
        return pos

    def open_strategy_trade(self, lots: int = 1) -> PaperPosition:
        """Execute the active v4.0 multi-leg strategy playbook (Debit Spread, Iron Condor, or Naked Long)."""
        with self.lock:
            if self.breaker_locked:
                raise ValueError(f"Daily Loss Circuit Breaker LOCKED (<= ₹{self.daily_loss_limit_rs:,.0f}). Reset breaker to continue.")
            ticket = self.latest_eval.get("trade_ticket", {})
            kind = str(ticket.get("strategy_kind", "NONE"))
            legs = list(ticket.get("legs") or [])
            if kind == "NONE" or not legs:
                raise ValueError("No active strategy playbook right now (Closing Cutoff or Stand-Aside). Wait for confluence.")

            lots = max(1, min(50, int(lots)))
            qty = lots * NIFTY_LOT_SIZE
            sig = str(self.latest_eval.get("signal", "NEUTRAL"))

            if kind == "IRON_CONDOR":
                entry_cr = float(ticket.get("net_credit") or ticket.get("ltp") or 20.0)
                pos = PaperPosition(
                    id=f"PT-{self._pos_seq:03d}",
                    opened_at=self.candles[-1].timestamp,
                    signal="IRON CONDOR",
                    contract=str(ticket["contract"]),
                    strike=int(ticket["strike"]),
                    option_type="IC",
                    moneyness="CONDOR",
                    lots=lots,
                    qty=qty,
                    entry_ltp=entry_cr,
                    current_ltp=entry_cr,
                    stop_loss=round(entry_cr * 1.65, 2),
                    target_1=round(entry_cr * 0.50, 2),
                    target_2=round(entry_cr * 0.25, 2),
                    status="OPEN",
                    pnl=0.0,
                    initial_risk_pts=round(entry_cr * 0.65, 2),
                    strategy_kind="IRON_CONDOR",
                    legs=legs,
                    delta_per_unit=float(ticket.get("delta", 0.0)),
                    theta_per_unit=float(ticket.get("theta", 0.0)),
                    vega_per_unit=float(ticket.get("vega", 0.0)),
                )
            elif kind == "DEBIT_SPREAD" and len(legs) == 2:
                debit = float(ticket.get("spread_net_debit") or ticket.get("ltp") or 50.0)
                risk_pts = max(12.0, round(debit * 0.28, 2))
                pos = PaperPosition(
                    id=f"PT-{self._pos_seq:03d}",
                    opened_at=self.candles[-1].timestamp,
                    signal=f"{sig} SPREAD",
                    contract=f"{legs[0]['strike']}/{legs[1]['strike']} {ticket['option_type']} SPREAD",
                    strike=int(legs[0]["strike"]),
                    option_type=str(ticket["option_type"]),
                    moneyness="SPREAD",
                    lots=lots,
                    qty=qty,
                    entry_ltp=debit,
                    current_ltp=debit,
                    stop_loss=round(max(2.0, debit - risk_pts), 2),
                    target_1=round(debit + risk_pts * 1.4, 2),
                    target_2=round(debit + risk_pts * 2.3, 2),
                    status="OPEN",
                    pnl=0.0,
                    initial_risk_pts=risk_pts,
                    strategy_kind="DEBIT_SPREAD",
                    legs=legs,
                    delta_per_unit=float(ticket.get("delta", 0.0)),
                    theta_per_unit=float(ticket.get("theta", 0.0)),
                    vega_per_unit=float(ticket.get("vega", 0.0)),
                )
            else:
                return self.open_paper_trade(lots=lots, option_type=ticket.get("option_type"), moneyness="itm" if sig.startswith("STRONG") else "atm")

            self._pos_seq += 1
            self.positions.insert(0, pos)
            self._mark_paper_positions()
            payload = self.get_payload()
        self._broadcast(payload)
        return pos

    def reset_circuit_breaker(self) -> Dict[str, Any]:
        with self.lock:
            self.breaker_locked = False
            payload = self.get_payload()
        self._broadcast(payload)
        return payload

    def close_paper_trade(self, pos_id: str) -> PaperPosition:
        with self.lock:
            for pos in self.positions:
                if pos.id == pos_id and pos.status == "OPEN":
                    pos.status = "CLOSED_MANUAL"
                    pos.exit_ltp = pos.current_ltp
                    pos.closed_at = self.candles[-1].timestamp
                    if pos.strategy_kind == "IRON_CONDOR":
                        pos.pnl = round((pos.entry_ltp - pos.exit_ltp) * pos.qty, 2)
                    else:
                        rem_qty = (pos.qty * 0.5) if pos.t1_hit else pos.qty
                        pos.pnl = round(pos.realized_partial_pnl + (pos.exit_ltp - pos.entry_ltp) * rem_qty, 2)
                    payload = self.get_payload()
                    self._broadcast(payload)
                    return pos
            raise KeyError(f"Open position '{pos_id}' not found")

    # ------------------------------------------------------------------
    # Control Plane (POST /api/control)
    # ------------------------------------------------------------------

    def apply_control(self, body: Dict[str, Any]) -> Dict[str, Any]:
        with self.lock:
            if "playing" in body:
                self.playing = bool(body["playing"])
            if "speed_ms" in body:
                self.tick_interval_sec = max(0.25, min(5.0, float(body["speed_ms"]) / 1000.0))
            if "regime" in body and body["regime"] in ("adaptive", "bull_breakout", "bear_distribution", "theta_chop", "rbi_vol_spike"):
                self.regime = body["regime"]
                self.macro_locked = False
            if "expiry_iso" in body:
                self.expiry_iso = str(body["expiry_iso"])
                self.dte_days = float(body.get("dte_days", compute_dte_days(self.expiry_iso)))
                if self.adapter:
                    self.adapter.config.expiry_iso = self.expiry_iso
            if "timeframe_min" in body:
                self.timeframe_min = max(1, min(60, int(body["timeframe_min"])))
                if self.adapter is not None:
                    self.adapter.config.timeframe_min = self.timeframe_min
                    self.adapter.aggregator.timeframe_min = self.timeframe_min
                    self.adapter.aggregator.seed([])
                    body = dict(body, step_bar=True)
                elif self._base_1m:
                    resampled = self._resample_candles(self._base_1m, self.timeframe_min)[-MAX_BUFFER_BARS:]
                    if resampled:
                        old_sig_by_key = {
                            f"{self.candles[i].date or ''}|{self.candles[i].timestamp}": self.bar_meta[i]
                            for i in range(min(len(self.candles), len(self.bar_meta)))
                            if self.bar_meta[i].get("signal")
                        }
                        self.candles = resampled
                        try:
                            lhh, lmm = (int(x) for x in self.candles[-1].timestamp.split(":")[:2])
                            self._bar_counter = max(0, (lhh * 60 + lmm - (9 * 60 + 15)) // self.timeframe_min) + 1
                        except Exception:
                            self._bar_counter = len(self.candles)
                        self.bar_meta = []
                        for idx, c in enumerate(self.candles):
                            prev_m = old_sig_by_key.get(f"{c.date or ''}|{c.timestamp}")
                            self.bar_meta.append({
                                "vwap": c.close, "supertrend": c.close, "supertrend_dir": 1,
                                "score": prev_m["score"] if prev_m else 0.0, "rsi": 50.0, "adx": 20.0, "net_oi_l": 0.0,
                                "signal": prev_m["signal"] if prev_m else None,
                                "option_prices": prev_m.get("option_prices") if prev_m else None,
                            })
                        self._last_signal_bar = -20
                        self._evaluate_and_stamp(len(self.candles) - 1)
            if "credentials" in body and isinstance(body["credentials"], dict):
                for k, v in body["credentials"].items():
                    if k in ("KITE_API_KEY", "KITE_ACCESS_TOKEN", "DHAN_CLIENT_ID", "DHAN_ACCESS_TOKEN", "UPSTOX_ACCESS_TOKEN", "FYERS_APP_ID", "FYERS_ACCESS_TOKEN"):
                        if str(v).strip():
                            os.environ[k] = str(v).strip()
            if "broker" in body:
                bk = str(body["broker"]).lower()
                if bk in ("sim", "nse") or bk in BROKER_REGISTRY:
                    if self.adapter:
                        self.adapter.stop_websocket()
                        self.adapter = None
                    self.broker = bk
                    if bk in BROKER_REGISTRY:
                        self.adapter = get_broker_adapter(bk, self.expiry_iso, self.timeframe_min)
                        if body.get("enable_ws") and self.adapter.is_configured():
                            self.adapter.start_websocket()
            if "macro" in body and isinstance(body["macro"], dict):
                self.macro_locked = True
                for k in ("fii_cash_cr", "dii_cash_cr", "fii_fut_long_pct", "usd_inr", "brent_crude", "india_10y_yield", "nifty_pe", "rbi_stance"):
                    if k in body["macro"]:
                        self.macro[k] = str(body["macro"][k]) if k == "rbi_stance" else float(body["macro"][k])
                self._evaluate_and_stamp(len(self.candles) - 1)
            if body.get("reset_macro"):
                self.macro_locked = False
                self.macro.update({
                    "fii_cash_cr": 6305.0, "dii_cash_cr": -2306.0, "fii_fut_long_pct": 54.0,
                    "usd_inr": 92.74, "brent_crude": 92.38, "india_10y_yield": 7.31,
                    "nifty_pe": 21.30, "rbi_stance": "Neutral",
                })
                self._evaluate_and_stamp(len(self.candles) - 1)

            if body.get("step_bar"):
                return self.step(force_new_bar=True)

            payload = self.get_payload()
        self._broadcast(payload)
        return payload

    # ------------------------------------------------------------------
    # Payload Serialization, CSV Export & SSE Pub/Sub
    # ------------------------------------------------------------------

    def get_payload(self) -> Dict[str, Any]:
        with self.lock:
            spot = self.candles[-1].close if self.candles else 25893.25
            vix_chg = ((self.vix - self.vix_prev) / self.vix_prev) * 100.0
            open_pos = [p for p in self.positions if p.status == "OPEN"]
            open_pnl = sum(p.pnl for p in open_pos)
            realized_pnl = sum(p.pnl for p in self.positions if p.status != "OPEN")
            closed = [p for p in self.positions if p.status != "OPEN"]
            wins = sum(1 for p in closed if p.pnl > 0)

            # Live Portfolio Greeks Aggregation across all open positions
            net_delta = sum(p.delta_per_unit * (p.qty * 0.5 if p.t1_hit else p.qty) for p in open_pos)
            net_gamma = sum(p.gamma_per_unit * (p.qty * 0.5 if p.t1_hit else p.qty) for p in open_pos)
            daily_theta_rs = sum(p.theta_per_unit * (p.qty * 0.5 if p.t1_hit else p.qty) for p in open_pos)
            net_vega_rs = sum(p.vega_per_unit * (p.qty * 0.5 if p.t1_hit else p.qty) for p in open_pos)
            cap_deployed = sum(
                (55_000.0 * p.lots) if p.strategy_kind == "IRON_CONDOR" else (p.entry_ltp * (p.qty * 0.5 if p.t1_hit else p.qty))
                for p in open_pos
            )
            consec_losses = self._consecutive_losses()
            breaker_state = "LOCKED" if self.breaker_locked else ("THROTTLED_0.5X" if consec_losses >= 2 else "ACTIVE")

            option_charts = self._build_option_candle_series(self._latest_moneyness)
            now_ist = datetime.now(IST)
            stream_date = (self.candles[-1].date if self.candles and self.candles[-1].date else self._session_date)
            return {
                "timestamp": now_ist.strftime("%H:%M:%S"),
                "ist_now": now_ist.strftime("%Y-%m-%d %H:%M:%S"),
                "stream_date": stream_date,
                "broker": self.broker,
                "regime": self.regime,
                "playing": self.playing,
                "speed_ms": int(self.tick_interval_sec * 1000),
                "expiry_iso": self.expiry_iso,
                "expiry_label": format_expiry_label(self.expiry_iso),
                "dte_days": self.dte_days,
                "timeframe_min": self.timeframe_min,
                "warning": self.warning,
                "spot": spot,
                "prev_close": self.prev_close,
                "pdh": self.pdh,
                "pdl": self.pdl,
                "futures": round(spot + self.fut_basis, 2),
                "fut_basis": self.fut_basis,
                "fut_oi_chg_pct": self.fut_oi_chg_pct,
                "india_vix": self.vix,
                "india_vix_chg_pct": round(vix_chg, 2),
                "bar_seq_base": self._seq_base,
                "candles": [asdict(c) for c in self.candles],
                "base_candles_1m": [
                    [c.date or stream_date, c.timestamp, c.open, c.high, c.low, c.close, c.volume]
                    for c in self._base_1m[-750:]
                ],
                "bar_meta": list(self.bar_meta),
                "live_moneyness": self._latest_moneyness,
                "option_charts": option_charts,
                "option_chain": [asdict(r) for r in self.option_chain],
                "constituents": [asdict(c) for c in self.constituents],
                "macro": dict(self.macro),
                "signals_log": list(self.signals_log[:18]),
                "paper_book": {
                    "open_pnl": round(open_pnl, 2),
                    "realized_pnl": round(realized_pnl, 2),
                    "total_pnl": round(open_pnl + realized_pnl, 2),
                    "win_rate": round((wins / len(closed)) * 100.0, 1) if closed else 0.0,
                    "closed_count": len(closed),
                    "portfolio_greeks": {
                        "net_delta": round(net_delta, 1),
                        "net_gamma": round(net_gamma, 4),
                        "daily_theta_rs": round(daily_theta_rs, 0),
                        "net_vega_rs": round(net_vega_rs, 0),
                        "capital_deployed": round(cap_deployed, 0),
                    },
                    "risk_guard": {
                        "daily_loss_limit_rs": self.daily_loss_limit_rs,
                        "day_pnl": round(open_pnl + realized_pnl - self._day_pnl_anchor, 2),
                        "consecutive_losses": consec_losses,
                        "breaker_state": breaker_state,
                        "size_throttle": 0.0 if self.breaker_locked else (0.5 if consec_losses >= 2 else 1.0),
                    },
                    "positions": [asdict(p) for p in self.positions[:20]],
                },
                "brokers": broker_status_summary(),
                "evaluation": self.latest_eval,
            }

    def export_csv(self) -> str:
        with self.lock:
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(["SECTION", "ID/CONTRACT", "NAME/TYPE", "PILLAR/STATUS", "WEIGHT/QTY", "SCORE/ENTRY", "LIVE_VALUE/EXIT", "BIAS/PNL", "RATIONALE"])
            for f in self.latest_eval.get("factors", []):
                w.writerow(["FACTOR", f["id"], f["name"], f["pillar"], f["weight"], round(f["weighted_points"], 2), f["value_display"], f["status"], f["rationale"]])
            for side in ("ce", "pe"):
                for mon in ("itm", "atm", "otm"):
                    leg = self._latest_moneyness[side][mon]
                    w.writerow(["OPTION_SIGNAL", leg["contract"], f"{side.upper()} {mon.upper()}", leg["signal"], leg["strike"], leg["ltp"], f"SL {leg['sl']} / T2 {leg['t2']}", f"Delta {leg['delta']}", f"IV {leg['iv']}%"])
            for p in self.positions:
                w.writerow(["PAPER_TRADE", p.id, p.contract, p.status, p.qty, p.entry_ltp, p.exit_ltp or p.current_ltp, p.pnl, f"{p.signal} {p.moneyness} ({p.opened_at})"])
            return buf.getvalue()

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=10)
        with self._sub_lock:
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self._sub_lock:
            self._subscribers.discard(q)

    def _broadcast(self, payload: Dict[str, Any]) -> None:
        raw = json.dumps(payload)
        with self._sub_lock:
            dead = []
            for q in self._subscribers:
                try:
                    if q.full():
                        q.get_nowait()
                    q.put_nowait(raw)
                except Exception:
                    dead.append(q)
            for q in dead:
                self._subscribers.discard(q)

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()

        def _loop() -> None:
            while not self._stop_event.is_set():
                time.sleep(self.tick_interval_sec)
                if self.playing:
                    try:
                        self.step(force_new_bar=False)
                    except Exception:
                        # Surface engine faults instead of silently freezing the live feed (rate-limited)
                        self._loop_errors += 1
                        if self._loop_errors <= 5 or self._loop_errors % 100 == 0:
                            traceback.print_exc(file=sys.stderr)

        self._thread = threading.Thread(target=_loop, name="nifty50-engine", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self.adapter:
            self.adapter.stop_websocket()


class FullStackHandler(BaseHTTPRequestHandler):
    engine: LiveScannerEngine

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def _send_bytes(self, body: bytes, content_type: str, status: int = 200, extra_headers: Optional[Dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, obj: Any, status: int = 200) -> None:
        self._send_bytes(json.dumps(obj).encode("utf-8"), "application/json; charset=utf-8", status)

    def _read_json(self) -> Dict[str, Any]:
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header") from exc
        if length < 0 or length > 1_000_000:
            raise ValueError("Request body too large")
        raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
        body = json.loads(raw or "{}")
        if not isinstance(body, dict):
            raise ValueError("JSON body must be an object")
        return body

    def do_OPTIONS(self) -> None:
        self._send_json({})

    def do_GET(self) -> None:
        parsed_url = urlparse(self.path)
        path = parsed_url.path

        if path == "/health":
            self._send_json({"status": "ok", "version": "4.2", "factors": 32, "broker": self.engine.broker, "dist_ready": (DIST_DIR / "index.html").exists()})
            return

        if path == "/api/snapshot":
            self._send_json(self.engine.get_payload())
            return

        if path == "/api/backtest":
            qs = parse_qs(parsed_url.query)
            try:
                seed = int(qs.get("seed", ["2026"])[0])
                sessions = max(1, min(10, int(qs.get("sessions", ["5"])[0])))
            except ValueError:
                self._send_json({"error": "seed and sessions must be integers"}, status=400)
                return
            try:
                self._send_json(run_ab_backtest(sessions=sessions, seed=seed))
            except Exception as exc:  # pragma: no cover - defensive
                self._send_json({"error": f"Backtest failed: {exc}"}, status=500)
            return

        if path == "/api/brokers":
            self._send_json({"active_broker": self.engine.broker, "expiry_iso": self.engine.expiry_iso, "brokers": broker_status_summary()})
            return

        if path == "/api/export/csv":
            csv_txt = self.engine.export_csv()
            self._send_bytes(
                csv_txt.encode("utf-8"),
                "text/csv; charset=utf-8",
                extra_headers={"Content-Disposition": 'attachment; filename="nifty50_32factor_v4_report.csv"'},
            )
            return

        if path == "/api/stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.end_headers()
            q = self.engine.subscribe()
            try:
                init_msg = f"data: {json.dumps(self.engine.get_payload())}\n\n".encode("utf-8")
                self.wfile.write(init_msg)
                self.wfile.flush()
                while True:
                    try:
                        data_str = q.get(timeout=15.0)
                        self.wfile.write(f"data: {data_str}\n\n".encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                self.engine.unsubscribe(q)
            return

        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (DIST_DIR / rel).resolve()
        if not str(target).startswith(str(DIST_DIR.resolve())) or not target.is_file():
            target = DIST_DIR / "index.html"
        if not target.is_file():
            self._send_json({"error": "Frontend build missing. Run `npm run build` first."}, status=503)
            return
        mime, _ = mimetypes.guess_type(str(target))
        self._send_bytes(target.read_bytes(), mime or "application/octet-stream")

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json({"error": f"Invalid JSON: {exc}"}, status=400)
            return

        if path == "/api/control":
            try:
                payload = self.engine.apply_control(body)
                self._send_json(payload)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/oauth/exchange":
            bk = str(body.get("broker", "")).lower().strip()
            try:
                if bk == "fyers":
                    result = exchange_fyers_auth_code(
                        app_id=str(body.get("app_id", "")),
                        secret_id=str(body.get("secret_id", "")),
                        auth_code_or_url=str(body.get("code") or body.get("auth_code") or ""),
                    )
                elif bk == "upstox":
                    result = exchange_upstox_auth_code(
                        api_key=str(body.get("api_key", "")),
                        api_secret=str(body.get("api_secret", "")),
                        redirect_uri=str(body.get("redirect_uri", "")),
                        code_or_url=str(body.get("code") or body.get("auth_code") or ""),
                    )
                else:
                    self._send_json({"error": "broker must be 'fyers' or 'upstox'"}, status=400)
                    return
                self._send_json({"status": "ok", **result, "brokers": broker_status_summary()})
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=400)
            return

        if path == "/api/paper-trade":
            action = str(body.get("action", "open")).lower()
            try:
                if action == "open":
                    pos = self.engine.open_paper_trade(
                        lots=int(body.get("lots", 1)),
                        option_type=body.get("option_type"),
                        moneyness=body.get("moneyness"),
                    )
                    self._send_json({"position": asdict(pos), "paper_book": self.engine.get_payload()["paper_book"]})
                elif action == "open_strategy":
                    pos = self.engine.open_strategy_trade(lots=int(body.get("lots", 1)))
                    self._send_json({"position": asdict(pos), "paper_book": self.engine.get_payload()["paper_book"]})
                elif action == "reset_breaker":
                    payload = self.engine.reset_circuit_breaker()
                    self._send_json({"paper_book": payload["paper_book"]})
                elif action == "close":
                    pos = self.engine.close_paper_trade(str(body.get("id", "")))
                    self._send_json({"position": asdict(pos), "paper_book": self.engine.get_payload()["paper_book"]})
                else:
                    self._send_json({"error": "action must be 'open', 'open_strategy', 'reset_breaker', or 'close'"}, status=400)
            except (ValueError, KeyError, TypeError) as exc:
                msg = exc.args[0] if isinstance(exc, KeyError) and exc.args else str(exc)
                self._send_json({"error": str(msg)}, status=400)
            except Exception as exc:  # pragma: no cover - defensive: never drop the connection without a reply
                self._send_json({"error": f"Internal error: {exc}"}, status=500)
            return

        self._send_json({"error": "Unknown POST endpoint"}, status=404)


def run_server(host: str = "0.0.0.0", port: int = 8850, broker: str = "sim", regime: str = "adaptive") -> None:
    load_dotenv()
    engine = LiveScannerEngine(broker=broker, regime=regime, expiry_iso=next_tuesday_expiry_iso())
    engine.start()
    FullStackHandler.engine = engine
    server = ThreadingHTTPServer((host, port), FullStackHandler)
    print(f"[Nifty50 Full-Stack Scanner] Serving production build on http://{host}:{port} (broker={broker}, regime={regime})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        engine.stop()
        server.server_close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Nifty 50 32-Factor Pro Quant Option Scanner Full-Stack App")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8850")))
    parser.add_argument("--broker", choices=["sim", "nse", "zerodha", "dhan", "upstox", "fyers"], default="sim")
    parser.add_argument("--regime", choices=["adaptive", "bull_breakout", "bear_distribution", "theta_chop", "rbi_vol_spike"], default="adaptive")
    args = parser.parse_args()
    run_server(args.host, args.port, args.broker, args.regime)


if __name__ == "__main__":
    main()
