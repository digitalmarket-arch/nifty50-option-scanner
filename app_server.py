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
    solve_implied_volatility,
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
    nearest_atm_strike,
    OptionStrikeRow,
    black_scholes_greeks,
    black_scholes_vega,
    classify_nse_session,
    compute_adx,
    compute_rsi,
    compute_supertrend,
    compute_vwap_bands,
    evaluate_scanner,
    has_quote,
    score_strike_efficiency,
    session_start_index,
)

BASE_DIR = Path(__file__).resolve().parent
DIST_DIR = BASE_DIR / "dist"

SESSION_MINUTES = 375            # NSE cash session 09:15 - 15:30 IST
SIM_SEED_END_MINS = 14 * 60      # Fresh boot lands at 14:00 IST (AFTERNOON_GAMMA_PRIME, active BUY CE signal)
SIM_BASE_SPOT = 25920.0          # Long-run anchor the overnight gap gently reverts to
SIM_SOFT_RANGE_PCT = 1.6         # Trend drift fades to zero ±1.6% away from previous close
MAX_BUFFER_BARS = 150
EOD_SQUARE_OFF_MINS = 15 * 60 + 20  # Intraday paper longs/spreads auto square-off at 15:20 IST
LIVE_SNAPSHOT_MAX_AGE_SEC = 60  # Feed normally refreshes every 0.25–5 seconds.
CLOSING_CUTOFF_REASON = "NSE closing cutoff. No new entries after 15:05 IST."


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
    broker: str = ""
    expiry_iso: str = ""


DEFAULT_JOURNAL_PATH = BASE_DIR / "data" / "signal_journal.json"
MAX_JOURNAL_RECORDS = 1500
JOURNAL_FRICTION_RS = 95.0

SIGNAL_JOURNAL_CSV_COLS = [
    "id", "date", "time", "feed", "broker", "timeframe_min", "category", "chart_signal", "signal",
    "side", "strike", "contract", "entry_ltp", "sl", "t1", "t2", "current_ltp", "exit_ltp", "exit_time",
    "status", "outcome", "mfe_ltp", "mae_ltp", "mfe_r", "mae_r", "r_multiple", "pnl_1lot_rs",
    "spot", "composite_score", "tech_score", "oi_score", "vol_score", "fund_score",
    "oc_confidence", "oc_flow_15m", "pcr_total", "pcr_chg", "india_vix", "vrp_spread", "adx", "rsi",
    "market_regime", "session_regime", "itm_strike", "itm_ltp", "otm_strike", "otm_ltp",
    "rec_strategy", "top_bull_factors", "top_bear_factors", "tag", "note",
]


def compute_signal_journal_analytics(records: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Compute daily strategy review KPIs, regime/session attribution & tuning recommendations from saved signals."""
    entries = [r for r in records if r.get("category") == "ENTRY"]
    exits = [r for r in records if r.get("category") == "EXIT"]
    closed = [r for r in entries if r.get("status") == "CLOSED"]
    open_rows = [r for r in entries if r.get("status") == "OPEN"]
    wins = [r for r in closed if float(r.get("pnl_1lot_rs") or 0.0) > 0]
    losses = [r for r in closed if float(r.get("pnl_1lot_rs") or 0.0) <= 0]

    gross_win = sum(float(r.get("pnl_1lot_rs") or 0.0) for r in wins)
    gross_loss = abs(sum(float(r.get("pnl_1lot_rs") or 0.0) for r in losses))
    pf = round(gross_win / gross_loss, 2) if gross_loss > 1.0 else (round(gross_win / 100.0, 2) if gross_win > 0 else 0.0)
    win_rate = round((len(wins) / len(closed)) * 100.0, 1) if closed else 0.0
    avg_r = round(sum(float(r.get("r_multiple") or 0.0) for r in closed) / len(closed), 2) if closed else 0.0
    realized_pnl = round(sum(float(r.get("pnl_1lot_rs") or 0.0) for r in closed), 1)
    open_mtm = round(sum(float(r.get("pnl_1lot_rs") or 0.0) for r in open_rows), 1)
    avg_mfe_r = round(sum(float(r.get("mfe_r") or 0.0) for r in entries) / len(entries), 2) if entries else 0.0
    avg_mae_r = round(sum(float(r.get("mae_r") or 0.0) for r in entries) / len(entries), 2) if entries else 0.0
    dates = sorted({str(r.get("date") or "") for r in records if r.get("date")}, reverse=True)

    def _bucket_stats(rows: List[Dict[str, Any]], key_fn: Any) -> Dict[str, Dict[str, Any]]:
        buckets: Dict[str, List[Dict[str, Any]]] = {}
        for row in rows:
            k = str(key_fn(row) or "UNKNOWN")
            buckets.setdefault(k, []).append(row)
        out: Dict[str, Dict[str, Any]] = {}
        for k, grp in buckets.items():
            c_grp = [x for x in grp if x.get("status") == "CLOSED"]
            w_grp = [x for x in c_grp if float(x.get("pnl_1lot_rs") or 0.0) > 0]
            out[k] = {
                "count": len(grp),
                "closed": len(c_grp),
                "win_rate": round((len(w_grp) / len(c_grp)) * 100.0, 1) if c_grp else 0.0,
                "pnl_rs": round(sum(float(x.get("pnl_1lot_rs") or 0.0) for x in c_grp), 1),
                "avg_r": round(sum(float(x.get("r_multiple") or 0.0) for x in c_grp) / len(c_grp), 2) if c_grp else 0.0,
            }
        return out

    by_side = _bucket_stats(entries, lambda r: r.get("side"))
    by_strength = _bucket_stats(entries, lambda r: "STRONG" if str(r.get("signal", "")).startswith("STRONG") else "MODERATE")
    by_session = _bucket_stats(entries, lambda r: r.get("session_regime"))
    by_regime = _bucket_stats(entries, lambda r: r.get("market_regime"))

    recs: List[Dict[str, str]] = []
    # 1. Option-Chain & Pillar Threshold Diagnostic
    if wins and losses:
        w_oc = sum(float(x.get("oc_confidence") or 0.0) for x in wins) / len(wins)
        l_oc = sum(float(x.get("oc_confidence") or 0.0) for x in losses) / len(losses)
        w_sc = sum(abs(float(x.get("composite_score") or 0.0)) for x in wins) / len(wins)
        l_sc = sum(abs(float(x.get("composite_score") or 0.0)) for x in losses) / len(losses)
        if w_oc - l_oc >= 6.0:
            recs.append({
                "title": "Option-Chain Confidence Filter",
                "metric": f"Win OC {w_oc:.0f}% vs Loss {l_oc:.0f}%",
                "detail": f"Winners averaged {w_oc:.0f}% OC Confidence vs {l_oc:.0f}% on losers. Tightening entry gate to >= {min(85, int(round((w_oc + l_oc) / 2)))}% cuts weaker setups.",
                "tone": "warn",
            })
        else:
            recs.append({
                "title": "Composite Score Edge",
                "metric": f"|Score| Win {w_sc:.0f} vs Loss {l_sc:.0f}",
                "detail": f"Winning signals carried avg |Composite| {w_sc:.1f} vs {l_sc:.1f} on losers. Prioritize |Score| >= {max(25, int(round(w_sc - 4)))} for full-size lots.",
                "tone": "info",
            })
    elif wins:
        w_oc = sum(float(x.get("oc_confidence") or 0.0) for x in wins) / len(wins)
        w_oi = sum(abs(float(x.get("oi_score") or 0.0)) for x in wins) / len(wins)
        recs.append({
            "title": "Option-Chain Confluence Optimal",
            "metric": f"{win_rate:.0f}% WR · Avg OC {w_oc:.0f}%",
            "detail": f"Zero losing resolved signals in current sample (avg |OI Pillar| {w_oi:.0f}). Keep v4.4 OI-wall & velocity gates unchanged.",
            "tone": "ok",
        })
    else:
        recs.append({
            "title": "Collecting Resolved Sample",
            "metric": f"{len(entries)} Entries ({len(open_rows)} Open)",
            "detail": "Let open signals hit T1/T2/SL or run more bars to unlock winner-vs-loser factor threshold comparisons.",
            "tone": "info",
        })

    # 2. Excursion (MFE / MAE) Stop & Profit-Lock Calibration
    givebacks = [x for x in losses if float(x.get("mfe_r") or 0.0) >= 0.55]
    if givebacks:
        recs.append({
            "title": "Pre-T1 Profit Lock Tuning",
            "metric": f"{len(givebacks)}/{len(losses)} Losses >= +0.55R MFE",
            "detail": f"{len(givebacks)} losing signal(s) went +0.55R+ green before reversing. Consider lowering Pre-T1 BE lock from +0.85R to +0.65R.",
            "tone": "warn",
        })
    else:
        t2_hits = sum(1 for x in wins if x.get("outcome") == "T2_WIN")
        recs.append({
            "title": "MFE vs MAE Excursion Profile",
            "metric": f"+{avg_mfe_r:.2f}R MFE / -{avg_mae_r:.2f}R MAE",
            "detail": f"Favorable excursion outweighs drawdown ({t2_hits} full T2 runner(s) captured). Current ATR-Delta stop & +0.85R BE lock are well-calibrated.",
            "tone": "ok",
        })

    # 3. Intraday Time Window & Regime Edge
    if by_session:
        best_sess = max(by_session.items(), key=lambda kv: (kv[1]["pnl_rs"], kv[1]["win_rate"]))
        worst_sess = min(by_session.items(), key=lambda kv: (kv[1]["pnl_rs"], kv[1]["win_rate"]))
        recs.append({
            "title": "Best vs Weakest Session Window",
            "metric": f"Best: {best_sess[0].replace('_', ' ')}",
            "detail": f"Top window: {best_sess[0]} (₹{best_sess[1]['pnl_rs']:+.0f}, {best_sess[1]['win_rate']:.0f}% WR). Weakest: {worst_sess[0]} (₹{worst_sess[1]['pnl_rs']:+.0f}).",
            "tone": "ok" if worst_sess[1]["pnl_rs"] >= 0 else "warn",
        })

    # 4. Direction & Strength Attribution (STRONG vs BUY, CE vs PE)
    ce_st = by_side.get("CE", {"count": 0, "win_rate": 0.0, "pnl_rs": 0.0})
    pe_st = by_side.get("PE", {"count": 0, "win_rate": 0.0, "pnl_rs": 0.0})
    st_strong = by_strength.get("STRONG", {"count": 0, "win_rate": 0.0, "avg_r": 0.0})
    st_mod = by_strength.get("MODERATE", {"count": 0, "win_rate": 0.0, "avg_r": 0.0})
    recs.append({
        "title": "CE vs PE & Conviction Tier",
        "metric": f"CE {ce_st['win_rate']:.0f}% ({ce_st['count']}) · PE {pe_st['win_rate']:.0f}% ({pe_st['count']})",
        "detail": f"STRONG tier: {st_strong['win_rate']:.0f}% WR ({st_strong['avg_r']:+.2f}R, n={st_strong['count']}) vs Moderate: {st_mod['win_rate']:.0f}% WR ({st_mod['avg_r']:+.2f}R, n={st_mod['count']}).",
        "tone": "info",
    })

    return {
        "total_signals": len(records),
        "entry_count": len(entries),
        "exit_count": len(exits),
        "open_count": len(open_rows),
        "resolved_count": len(closed),
        "wins": len(wins),
        "losses": len(losses),
        "win_rate": win_rate,
        "profit_factor": pf,
        "avg_r": avg_r,
        "realized_pnl_1lot_rs": realized_pnl,
        "open_mtm_1lot_rs": open_mtm,
        "net_pnl_1lot_rs": round(realized_pnl + open_mtm, 1),
        "avg_mfe_r": avg_mfe_r,
        "avg_mae_r": avg_mae_r,
        "distinct_days": len(dates),
        "dates": dates,
        "by_side": by_side,
        "by_strength": by_strength,
        "by_session": by_session,
        "by_regime": by_regime,
        "recommendations": recs,
    }


def format_signal_journal_csv(records: List[Dict[str, Any]]) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([c.upper() for c in SIGNAL_JOURNAL_CSV_COLS])
    for r in records:
        w.writerow([r.get(c, "") for c in SIGNAL_JOURNAL_CSV_COLS])
    return buf.getvalue()


class LiveScannerEngine:
    """Thread-safe real-time 32-factor Nifty 50 v4.0 engine with CE/PE ITM/ATM/OTM charts, Portfolio Greeks & Paper Desk."""

    def __init__(
        self,
        broker: str = "sim",
        regime: str = "adaptive",
        expiry_iso: str = "2026-12-08",
        timeframe_min: int = 5,
        journal_path: Optional[Path] = None,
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
        # Charts can show the last available prices while a new live feed connects.
        # Keep their provenance separate from the user's requested contract.
        self._quote_broker = "sim"
        self._quote_expiry_iso = expiry_iso
        self._live_snapshot_at: Optional[datetime] = None
        self.entry_block_reason = self._waiting_for_feed() if broker != "sim" else ""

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
        self.futures_source = "simulated"
        self.futures_contract = ""
        self.futures_quote = None
        self.spot_quote = None
        self.fut_basis = 16.3
        self.futures_oi = 1_48_50_000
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
        self._chain_hist: Dict[int, List[OptionStrikeRow]] = {}
        self._chain_context = None
        self.signals_log: List[Dict[str, Any]] = []
        self.positions: List[PaperPosition] = []
        self._pos_seq = 1
        self.latest_eval: Dict[str, Any] = {}
        self.adapter: Optional[BaseBrokerAdapter] = (
            get_broker_adapter(broker, expiry_iso, timeframe_min) if broker in BROKER_REGISTRY else None
        )
        self._enable_ws = False

        env_jp = os.environ.get("NIFTY_SIGNAL_JOURNAL_PATH", "").strip()
        self.journal_path: Path = Path(journal_path) if journal_path is not None else (Path(env_jp) if env_jp else DEFAULT_JOURNAL_PATH)
        self.signal_journal: List[Dict[str, Any]] = []
        self._journal_by_id: Dict[str, Dict[str, Any]] = {}
        self._is_seeding = False
        self._journal_active_side: Optional[str] = None
        self._journal_active_entry_id: str = ""
        self._journal_dirty = False
        self._load_signal_journal()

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
        self.futures_source = "simulated"
        self.futures_contract = ""
        self.futures_quote = None
        self.spot_quote = None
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
        atm = nearest_atm_strike(spot)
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
        atm = nearest_atm_strike(spot)
        exp_code = format_expiry_label(self._quote_expiry_iso).upper().replace(" ", "")
        is_bull = signal in ("STRONG BUY", "BUY")
        is_bear = signal in ("STRONG SELL", "SELL")
        t_years = max(self.dte_days, 0.15) / 365.0

        def make_leg(opt_type: str, moneyness: str, strike: int) -> Dict[str, Any]:
            row = self._row_by_strike(strike)
            quoted = row.strike == strike and has_quote(row, opt_type.lower())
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

            if not quoted:
                ltp = prev = 0.0
                leg_sig = "WAIT"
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
                "strike": strike,
                "contract": f"NIFTY {exp_code} {strike} {opt_type}",
                "has_price": quoted,
                "ltp": round(ltp, 2),
                "prev_ltp": round(prev, 2),
                "chg_pct": round(chg_pct, 2),
                "delta": round(delta, 2),
                "gamma": round(gamma, 6),
                "theta": round(theta, 1),
                "vega": vega,
                "iv": round(iv, 2),
                "oi": oi,
                "chg_oi": chg_oi,
                "sl": sl,
                "t1": t1,
                "t2": t2,
                "cap_per_lot": round(ltp * NIFTY_LOT_SIZE, 0),
                "risk_per_lot": round(r * NIFTY_LOT_SIZE, 0),
                "signal": leg_sig,
                "active": quoted and (is_bull if opt_type == "CE" else is_bear),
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
        for side in (ce, pe):
            available = [leg for leg in side.values() if leg["has_price"]]
            if available:
                max(available, key=lambda leg: leg["efficiency_score"])["optimal"] = True
        return {"atm_strike": atm, "ce": ce, "pe": pe}

    def _derive_iv_path(
        self,
        candles: List[Candle],
        target_iv: float,
        opt_type: Optional[str] = None,
        base_series: Optional[List[Optional[float]]] = None,
    ) -> List[float]:
        """Compute a smooth, realistic intraday IV% path anchored strictly to target_iv on the live bar."""
        n = len(candles)
        if n == 0:
            return []
        tgt = max(6.0, min(95.0, float(target_iv or self.vix or 15.0)))
        if n == 1:
            return [round(tgt, 2)]

        # Compute rolling average range and volume so expansion bars lift IV organically
        ranges = [(c.high - c.low) / max(c.close, 1.0) for c in candles]
        vols = [max(1.0, float(c.volume or 0.0)) for c in candles]
        avg_rng = sum(ranges) / n or 0.0025
        avg_vol = sum(vols) / n or 1.0

        raw_vals: List[float] = []
        ema_imp = 0.0
        for i, c in enumerate(candles):
            base_v = base_series[i] if (base_series and i < len(base_series) and base_series[i] is not None) else None
            rel_rng = ranges[i] / max(avg_rng, 1e-5)
            rel_vol = vols[i] / max(avg_vol, 1.0)
            bar_ret = (c.close - c.open) / max(c.open, 1.0)
            # Range + volume expansion impulse (positive during breakouts, panic drops & vol expansions)
            rng_imp = max(-0.55, min(1.85, (rel_rng - 0.92) * 0.58 + (rel_vol - 1.0) * 0.24))
            # Leverage / skew effect: red bars lift PE & ATM IV harder; strong green bars lift CE IV call-skew
            if opt_type == "CE":
                skew_imp = max(-0.35, min(0.95, bar_ret * 145.0)) if bar_ret > 0 else max(-0.4, bar_ret * 55.0)
            elif opt_type == "PE":
                skew_imp = max(-0.35, min(1.25, -bar_ret * 180.0))
            else:
                skew_imp = max(-0.30, min(1.05, -bar_ret * 120.0 + abs(bar_ret) * 48.0))
            impulse = rng_imp + skew_imp
            ema_imp = impulse if i == 0 else (ema_imp * 0.62 + impulse * 0.38)
            if base_v is not None:
                raw_vals.append(float(base_v) + ema_imp * 0.42)
            else:
                raw_vals.append(tgt + ema_imp * 0.95)

        # Anchor final bar strictly to live observed IV without distorting bar-to-bar changes
        shift = tgt - raw_vals[-1]
        return [round(max(6.0, min(95.0, v + shift)), 2) for v in raw_vals]

    def _build_option_candle_series(self, moneyness_bundle: Dict[str, Any]) -> Dict[str, Any]:
        """Derive synchronized, gap-free live OHLC premium candle histories with per-bar IV for all 6 CE/PE ITM/ATM/OTM strikes."""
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
        last_spot = self.candles[-1].close if self.candles else 25893.25
        meta_ce_iv = [m.get("ce_iv") for m in self.bar_meta] if len(self.bar_meta) == len(self.candles) else None
        meta_pe_iv = [m.get("pe_iv") for m in self.bar_meta] if len(self.bar_meta) == len(self.candles) else None
        for leg in legs:
            k = leg["strike"]
            opt_type = leg["option_type"]
            target_ltp = max(0.05, float(leg["ltp"]))
            leg_iv_live = round(leg["iv"] if leg["has_price"] else self.vix + (0.4 if opt_type == "PE" else 0.0), 2)
            vol0 = max(leg_iv_live / 100.0, 0.04)
            # Detect whether live market LTP reflects futures basis vs spot so historical bars align with live LTP
            p_spot = black_scholes_greeks(last_spot, k, t_years, vol0, option_type=opt_type)[0]
            p_fut = black_scholes_greeks(last_spot + self.fut_basis, k, t_years, vol0, option_type=opt_type)[0]
            u_shift = self.fut_basis if abs(p_fut - target_ltp) + 0.5 < abs(p_spot - target_ltp) else 0.0
            eff_iv = solve_implied_volatility(target_ltp, max(1.0, last_spot + u_shift), k, t_years, opt_type)
            eff_vol = max(eff_iv / 100.0, 0.04)
            p_last = black_scholes_greeks(max(1.0, last_spot + u_shift), k, t_years, eff_vol, option_type=opt_type)[0]
            rem_adj = target_ltp - p_last

            base_side_iv = meta_ce_iv if opt_type == "CE" else meta_pe_iv
            iv_path = self._derive_iv_path(self.candles, leg_iv_live, opt_type=opt_type, base_series=base_side_iv)

            opt_candles: List[Dict[str, Any]] = []
            prev_date = ""
            prev_mins = -1
            sess_open_iv = iv_path[0] if iv_path else leg_iv_live
            for idx, c in enumerate(self.candles):
                c_date = c.date or self._session_date
                cur_mins = self._hhmm_to_mins(c.timestamp)
                same_session = bool(opt_candles) and (not prev_date or c_date == prev_date) and (prev_mins < 0 or cur_mins >= prev_mins)
                if not same_session:
                    sess_open_iv = iv_path[idx] if idx < len(iv_path) else leg_iv_live
                u_o = max(1.0, c.open + u_shift)
                u_c = max(1.0, c.close + u_shift)
                u_h = max(1.0, c.high + u_shift)
                u_l = max(1.0, c.low + u_shift)
                p_o = max(0.05, black_scholes_greeks(u_o, k, t_years, eff_vol, option_type=opt_type)[0] + rem_adj)
                p_c = max(0.05, black_scholes_greeks(u_c, k, t_years, eff_vol, option_type=opt_type)[0] + rem_adj)
                if opt_type == "CE":
                    p_h = max(0.05, black_scholes_greeks(u_h, k, t_years, eff_vol, option_type="CE")[0] + rem_adj)
                    p_l = max(0.05, black_scholes_greeks(u_l, k, t_years, eff_vol, option_type="CE")[0] + rem_adj)
                else:
                    p_h = max(0.05, black_scholes_greeks(u_l, k, t_years, eff_vol, option_type="PE")[0] + rem_adj)
                    p_l = max(0.05, black_scholes_greeks(u_h, k, t_years, eff_vol, option_type="PE")[0] + rem_adj)
                o_px = opt_candles[-1]["close"] if same_session else round(p_o, 2)
                c_px = round(target_ltp, 2) if idx == len(self.candles) - 1 else round(p_c, 2)
                h_px = round(max(o_px, c_px, p_h), 2)
                l_px = round(max(0.05, min(o_px, c_px, p_l)), 2)
                cur_iv = iv_path[idx] if idx < len(iv_path) else leg_iv_live
                prev_iv = iv_path[idx - 1] if (same_session and idx > 0) else cur_iv
                opt_candles.append({
                    "date": c_date,
                    "timestamp": c.timestamp,
                    "open": o_px,
                    "high": h_px,
                    "low": l_px,
                    "close": c_px,
                    "volume": round(c.volume * (0.45 if leg["moneyness"] == "ATM" else 0.28), 0),
                    "iv": cur_iv,
                    "iv_chg": round(cur_iv - prev_iv, 2),
                    "iv_sess_chg": round(cur_iv - sess_open_iv, 2),
                })
                prev_date = c_date
                if cur_mins >= 0:
                    prev_mins = cur_mins
            last_oc = opt_candles[-1] if opt_candles else {"iv": leg_iv_live, "iv_chg": 0.0, "iv_sess_chg": 0.0}
            charts[leg["key"]] = {
                "strike": k,
                "option_type": opt_type,
                "moneyness": leg["moneyness"],
                "contract": leg["contract"],
                "ltp": leg["ltp"],
                "has_price": leg["has_price"],
                "iv": leg_iv_live,
                "iv_chg": last_oc["iv_chg"],
                "iv_sess_chg": last_oc["iv_sess_chg"],
                "sl": leg["sl"],
                "t1": leg["t1"],
                "t2": leg["t2"],
                "candles": opt_candles,
            }
        return charts

    def _rebuild_bar_meta_series(self, old_sig_by_key: Optional[Dict[str, Dict[str, Any]]] = None) -> None:
        """Recompute real intraday VWAP, SuperTrend, RSI, ADX, ATM/CE/PE IV & composite score curve across self.candles."""
        if not self.candles:
            self.bar_meta = []
            return
        sig_map = dict(old_sig_by_key or {})
        for s in self.signals_log:
            s_date = str(s.get("date") or self._session_date)
            s_mins = self._hhmm_to_mins(str(s.get("time") or "09:15"))
            open_m = 9 * 60 + 15
            tf = max(1, int(self.timeframe_min))
            b_m = open_m + ((s_mins - open_m) // tf) * tf if s_mins >= open_m else (s_mins // tf) * tf
            bts = f"{(b_m // 60) % 24:02d}:{b_m % 60:02d}"
            bkey = f"{s_date}|{bts}"
            if bkey not in sig_map:
                sig_map[bkey] = {
                    "signal": s.get("signal"),
                    "score": s.get("score", 0.0),
                    "option_prices": s.get("option_prices"),
                }

        vwaps, _, _ = compute_vwap_bands(self.candles)
        st_vals, st_dirs = compute_supertrend(self.candles, 10, 3.0)
        closes = [c.close for c in self.candles]
        rsis = compute_rsi(closes, 14)

        # Anchor live ATM CE & PE IV from active option chain (fallback to India VIX)
        spot_now = self.spot_quote if self.spot_quote is not None else self.candles[-1].close
        atm_strike = nearest_atm_strike(spot_now)
        atm_row = next((row for row in self.option_chain if row.strike == atm_strike), None)
        live_ce_iv = float(atm_row.ce_iv) if has_quote(atm_row, "ce") else float(self.vix)
        live_pe_iv = float(atm_row.pe_iv) if has_quote(atm_row, "pe") else float(self.vix + 0.4)
        live_atm_iv = round((live_ce_iv + live_pe_iv) / 2.0, 2)
        atm_iv_path = self._derive_iv_path(self.candles, live_atm_iv)
        ce_iv_path = self._derive_iv_path(self.candles, live_ce_iv, opt_type="CE")
        pe_iv_path = self._derive_iv_path(self.candles, live_pe_iv, opt_type="PE")
        # Preserve closed bars by timestamp. Reusing a stamped forming bar as an
        # input would change the IV delta on an otherwise identical refresh.
        for idx, c in enumerate(self.candles[:-1]):
            prior = sig_map.get(f"{c.date or self._session_date}|{c.timestamp}", {})
            if prior.get("atm_iv") is not None:
                atm_iv_path[idx] = prior["atm_iv"]
                ce_iv_path[idx] = prior["ce_iv"]
                pe_iv_path[idx] = prior["pe_iv"]

        new_meta: List[Dict[str, Any]] = []
        sess_start_idx = session_start_index(self.candles)
        sess_open_iv = atm_iv_path[sess_start_idx] if sess_start_idx < len(atm_iv_path) else live_atm_iv
        prev_d = ""
        for idx, c in enumerate(self.candles):
            c_date = c.date or self._session_date
            if idx == 0 or (prev_d and c_date != prev_d):
                sess_open_iv = atm_iv_path[idx]
            prev_d = c_date
            c_key = f"{c_date}|{c.timestamp}"
            prev_m = sig_map.get(c_key)
            vw = round(vwaps[idx], 2) if idx < len(vwaps) else c.close
            st_v = round(st_vals[idx], 2) if idx < len(st_vals) else c.close
            st_d = int(st_dirs[idx]) if idx < len(st_dirs) else 1
            rsi_v = round(rsis[idx], 1) if idx < len(rsis) else 50.0
            adx_v = round(compute_adx(self.candles[max(0, idx - 30) : idx + 1], 14)[0], 1) if idx >= 15 else 20.0
            if prev_m and prev_m.get("score"):
                sc = round(float(prev_m["score"]), 1)
            else:
                raw_sc = ((rsi_v - 50.0) * 1.35 + (14.0 if c.close >= vw else -14.0) + (16.0 if st_d == 1 else -16.0)) * (1.15 if adx_v >= 20.0 else 0.75)
                sc = round(max(-95.0, min(95.0, raw_sc)), 1)
            cur_atm_iv = atm_iv_path[idx]
            prev_atm_iv = atm_iv_path[idx - 1] if idx > 0 and (self.candles[idx - 1].date or self._session_date) == c_date else cur_atm_iv
            new_meta.append({
                "vwap": vw,
                "supertrend": st_v,
                "supertrend_dir": st_d,
                "score": sc,
                "rsi": rsi_v,
                "adx": adx_v,
                "net_oi_l": round(float(prev_m.get("net_oi_l", sc * 0.42)), 2) if prev_m else round(sc * 0.42, 2),
                "atm_iv": cur_atm_iv,
                "ce_iv": ce_iv_path[idx],
                "pe_iv": pe_iv_path[idx],
                "india_vix": round(float(self.vix + (cur_atm_iv - live_atm_iv) * 0.85), 2),
                "iv_chg": round(cur_atm_iv - prev_atm_iv, 2),
                "iv_sess_chg": round(cur_atm_iv - sess_open_iv, 2),
                "signal": prev_m.get("signal") if prev_m else None,
                "option_prices": prev_m.get("option_prices") if prev_m else None,
                "ce_snapshot": prev_m.get("ce_snapshot") if prev_m else None,
                "pe_snapshot": prev_m.get("pe_snapshot") if prev_m else None,
            })
        self.bar_meta = new_meta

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

    def _prev_chain_for_velocity(self, lookback_bars: Optional[int] = None) -> Optional[List[OptionStrikeRow]]:
        """Match the same trading session's observed chain exactly 15 clock minutes earlier."""
        if self.entry_block_reason or not self.candles or not self.option_chain:
            return None
        if self.broker != "sim":
            if self._live_snapshot_at is None:
                return None
            # Live chains can update many times inside one 30- or 60-minute candle.
            date = self._live_snapshot_at.date().isoformat()
            minute = self._live_snapshot_at.hour * 60 + self._live_snapshot_at.minute
        else:
            date = self.candles[-1].date or self._session_date
            minute = self._hhmm_to_mins(self.candles[-1].timestamp)
        context = (self.broker, self.expiry_iso, self.timeframe_min, date)
        if context != self._chain_context:
            self._chain_hist.clear()
            self._chain_context = context
        self._chain_hist.setdefault(minute, self.option_chain)
        while len(self._chain_hist) > 36:
            self._chain_hist.pop(next(iter(self._chain_hist)))
        minutes_back = 15 if lookback_bars is None else lookback_bars * self.timeframe_min
        return self._chain_hist.get(minute - minutes_back)

    # ------------------------------------------------------------------
    # Persistent Multi-Day Signal Journal & Auto-Outcome Coach
    # ------------------------------------------------------------------

    def _load_signal_journal(self) -> None:
        try:
            if self.journal_path.is_file():
                raw = json.loads(self.journal_path.read_text(encoding="utf-8"))
                items = raw.get("signals", raw) if isinstance(raw, dict) else raw
                if isinstance(items, list):
                    valid = [x for x in items if isinstance(x, dict) and x.get("id")]
                    valid.sort(key=lambda r: (str(r.get("date") or ""), str(r.get("time") or "")), reverse=True)
                    self.signal_journal = valid[:MAX_JOURNAL_RECORDS]
                    self._journal_by_id = {str(r["id"]): r for r in self.signal_journal}
        except Exception:
            self.signal_journal = []
            self._journal_by_id = {}

    def _flush_signal_journal(self, force: bool = False) -> None:
        if not self._journal_dirty and not force:
            return
        try:
            self.journal_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.journal_path.with_suffix(".json.tmp")
            payload = {
                "version": "4.4",
                "updated_at": datetime.now(IST).strftime("%Y-%m-%d %H:%M:%S IST"),
                "count": len(self.signal_journal),
                "signals": self.signal_journal[:MAX_JOURNAL_RECORDS],
            }
            tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp_path.replace(self.journal_path)
            self._journal_dirty = False
        except Exception:
            pass

    def _upsert_journal_record(self, rec: Dict[str, Any]) -> Dict[str, Any]:
        rec_id = str(rec["id"])
        existing = self._journal_by_id.get(rec_id)
        if existing is not None:
            # Preserve trader's custom review tag, note & already-resolved CLOSED outcome across re-seeds
            if existing.get("tag") and not rec.get("tag"):
                rec["tag"] = existing["tag"]
            if existing.get("note") and not rec.get("note"):
                rec["note"] = existing["note"]
            if existing.get("status") == "CLOSED" and rec.get("status") == "OPEN":
                for k in ("status", "outcome", "current_ltp", "exit_ltp", "exit_time", "mfe_ltp", "mae_ltp", "mfe_r", "mae_r", "r_multiple", "pnl_1lot_rs", "bars_tracked", "t1_hit", "pre_t1_locked"):
                    if k in existing:
                        rec[k] = existing[k]
            existing.update(rec)
            self._journal_dirty = True
            return existing
        self.signal_journal.insert(0, rec)
        self._journal_by_id[rec_id] = rec
        if len(self.signal_journal) > MAX_JOURNAL_RECORDS:
            dropped = self.signal_journal.pop()
            self._journal_by_id.pop(str(dropped.get("id", "")), None)
        self._journal_dirty = True
        return rec

    @staticmethod
    def _hhmm_to_mins(hhmm: str) -> int:
        try:
            p = str(hhmm).split(":")
            return int(p[0]) * 60 + int(p[1])
        except Exception:
            return 0

    def _current_feed_tag(self) -> str:
        if self._is_seeding:
            return "SIM_SEED"
        if self.broker != "sim" and self.warning is None:
            return "LIVE_BROKER"
        return "SIM_LIVE"

    def _update_journal_outcomes(self, cur_date: str, cur_time: str, ev: Any, stamped: Optional[str], is_new_bar: bool) -> None:
        cur_mins = self._hhmm_to_mins(cur_time)
        feed_now = self._current_feed_tag()
        allowed_feeds = {"SIM_SEED", "SIM_LIVE"} if feed_now.startswith("SIM") else {"LIVE_BROKER"}
        for rec in self.signal_journal:
            if rec.get("category") != "ENTRY" or rec.get("status") != "OPEN":
                continue
            if rec.get("date") != cur_date or rec.get("feed") not in allowed_feeds:
                continue
            if rec.get("broker", self.broker) != self.broker or rec.get("expiry_iso", self.expiry_iso) != self.expiry_iso:
                continue
            if self.broker != "sim" and not rec.get("expiry_iso"):
                # Legacy records carry no verifiable contract date.
                continue
            r_mins = self._hhmm_to_mins(str(rec.get("time") or ""))
            if cur_mins < r_mins or (is_new_bar and cur_mins == r_mins):
                continue

            side = str(rec.get("side") or "CE")
            strike = int(rec.get("strike") or 0)
            entry = float(rec.get("entry_ltp") or 0.0)
            if entry <= 0 or strike <= 0:
                continue
            ltp = self._lookup_ltp(strike, side, 0.0)
            if not ltp:
                continue
            sl_orig = float(rec.get("sl") or max(1.0, entry * 0.85))
            t1 = float(rec.get("t1") or (entry + 25.0))
            t2 = float(rec.get("t2") or (entry + 50.0))
            risk = max(entry - sl_orig, 8.0)

            mfe = max(float(rec.get("mfe_ltp") or entry), ltp)
            mae = min(float(rec.get("mae_ltp") or entry), ltp)
            rec["current_ltp"] = round(ltp, 2)
            rec["mfe_ltp"] = round(mfe, 2)
            rec["mae_ltp"] = round(mae, 2)
            rec["mfe_r"] = round(max(0.0, (mfe - entry) / risk), 2)
            rec["mae_r"] = round(max(0.0, (entry - mae) / risk), 2)
            if is_new_bar and cur_mins > r_mins:
                rec["bars_tracked"] = int(rec.get("bars_tracked") or 0) + 1
                self._journal_dirty = True

            if not rec.get("t1_hit") and not rec.get("pre_t1_locked") and ltp >= entry + risk * 0.85:
                rec["pre_t1_locked"] = True
            if not rec.get("t1_hit") and ltp >= t1:
                rec["t1_hit"] = True

            if rec.get("t1_hit"):
                ratchet = 0.45 * risk if mfe >= entry + 2.2 * risk else 0.60 * risk
                eff_sl = max(entry + 2.0, mfe - ratchet)
            elif rec.get("pre_t1_locked"):
                eff_sl = entry + 2.0
            else:
                eff_sl = sl_orig

            close_reason: Optional[str] = None
            exit_px = ltp
            if ltp >= t2:
                close_reason = "T2_WIN"
                exit_px = t2
            elif ltp <= eff_sl and cur_mins > r_mins:
                exit_px = eff_sl
                close_reason = "T1_WIN" if rec.get("t1_hit") else ("BE_LOCK" if rec.get("pre_t1_locked") else "SL_LOSS")
            elif stamped in ("STRONG BUY", "BUY", "STRONG SELL", "SELL") and cur_mins > r_mins:
                opp = (side == "CE" and "SELL" in stamped) or (side == "PE" and "BUY" in stamped)
                if opp:
                    close_reason = "T1_WIN" if rec.get("t1_hit") else ("OPP_WIN" if ltp > entry else "OPP_LOSS")
            elif (
                not rec.get("t1_hit")
                and not rec.get("pre_t1_locked")
                and cur_mins > r_mins
                and ev.oc_flow_reversal
                and ((side == "CE" and ev.oc_flow_recent <= -0.40) or (side == "PE" and ev.oc_flow_recent >= 0.40))
                and ltp <= entry + risk * 0.35
            ):
                close_reason = "FLOW_EXIT"
            elif not rec.get("t1_hit") and not rec.get("pre_t1_locked") and int(rec.get("bars_tracked") or 0) >= 7 and ltp < entry + risk * 0.20:
                close_reason = "TIME_STOP"
            elif cur_mins >= EOD_SQUARE_OFF_MINS and cur_mins > r_mins:
                close_reason = "T1_WIN" if rec.get("t1_hit") else ("EOD_WIN" if ltp > entry else "EOD_EXIT")

            pts = (0.5 * (t1 - entry) + 0.5 * (exit_px - entry)) if rec.get("t1_hit") else (exit_px - entry)
            rec["r_multiple"] = round(pts / risk, 2)
            rec["pnl_1lot_rs"] = round(pts * NIFTY_LOT_SIZE - JOURNAL_FRICTION_RS, 1)
            if close_reason:
                rec["status"] = "CLOSED"
                rec["outcome"] = close_reason
                rec["exit_ltp"] = round(exit_px, 2)
                rec["exit_time"] = cur_time
                self._journal_dirty = True

    def _record_journal_signals(self, bar_idx: int, ev: Any, moneyness_now: Dict[str, Any], stamped: Optional[str], is_new_bar: bool) -> None:
        if not self.candles or bar_idx < 0 or bar_idx >= len(self.candles):
            return
        bar_c = self.candles[bar_idx]
        cur_date = bar_c.date or self._session_date
        cur_time = bar_c.timestamp
        spot = bar_c.close
        feed = self._current_feed_tag()

        # 1. Advance outcome tracking on open signals before recording new bar's signal
        self._update_journal_outcomes(cur_date, cur_time, ev, stamped, is_new_bar)

        bull_f = sorted([f for f in ev.factors if f.weighted_points > 0.25], key=lambda x: x.weighted_points, reverse=True)[:3]
        bear_f = sorted([f for f in ev.factors if f.weighted_points < -0.25], key=lambda x: x.weighted_points)[:3]
        top_bull_str = " · ".join(f"{f.name} (+{f.weighted_points:.1f})" for f in bull_f) or "None"
        top_bear_str = " · ".join(f"{f.name} ({f.weighted_points:.1f})" for f in bear_f) or "None"
        pillars = ev.pillar_scores or {}

        def _make_base(cat: str, chart_sig: str, raw_sig: str, side: str, leg_bundle: Dict[str, Any]) -> Dict[str, Any]:
            atm_leg = leg_bundle["atm"]
            itm_leg = leg_bundle["itm"]
            otm_leg = leg_bundle["otm"]
            rec_id = f"{cur_date}|{cur_time}|{feed}|{cat}|{side}|{atm_leg['strike']}|{raw_sig}"
            if self.broker != "sim":
                rec_id += f"|{self.broker}|{self.expiry_iso}"
            return {
                "id": rec_id,
                "date": cur_date,
                "time": cur_time,
                "saved_at": datetime.now(IST).strftime("%Y-%m-%d %H:%M:%S"),
                "timeframe_min": self.timeframe_min,
                "broker": self.broker,
                "expiry_iso": self.expiry_iso,
                "feed": feed,
                "category": cat,
                "signal": raw_sig,
                "chart_signal": chart_sig,
                "side": side,
                "strike": atm_leg["strike"],
                "contract": atm_leg["contract"],
                "entry_ltp": atm_leg["ltp"],
                "sl": atm_leg["sl"],
                "t1": atm_leg["t1"],
                "t2": atm_leg["t2"],
                "delta": atm_leg["delta"],
                "iv": atm_leg["iv"],
                "itm_strike": itm_leg["strike"],
                "itm_ltp": itm_leg["ltp"],
                "otm_strike": otm_leg["strike"],
                "otm_ltp": otm_leg["ltp"],
                "rec_strategy": ev.trade_ticket.strategy_kind,
                "rec_contract": ev.trade_ticket.contract,
                "spot": spot,
                "vwap": ev.vwap,
                "atr": ev.atr,
                "composite_score": ev.composite_score,
                "tech_score": round(float(pillars.get("Technical", 0.0)), 1),
                "oi_score": round(float(pillars.get("Open Interest", 0.0)), 1),
                "vol_score": round(float(pillars.get("Options & Vol", 0.0)), 1),
                "fund_score": round(float(pillars.get("Fundamental", 0.0)), 1),
                "oc_confidence": round(float(ev.oc_confidence), 1),
                "oc_flow_15m": round(float(ev.oc_flow_recent), 2) if ev.oc_flow_available else None,
                "pcr_total": round(float(ev.pcr_total), 2),
                "pcr_chg": round(float(ev.pcr_intraday), 2),
                "india_vix": round(float(self.vix), 2),
                "vrp_spread": round(float(ev.vrp_spread), 2),
                "adx": round(float(ev.adx), 1),
                "rsi": round(float(ev.rsi), 1),
                "max_ce_wall": ev.max_ce_oi_strike,
                "max_pe_wall": ev.max_pe_oi_strike,
                "gex_flip": ev.gamma_flip_strike,
                "market_regime": ev.market_regime,
                "session_regime": ev.session_regime,
                "top_bull_factors": top_bull_str if side == "CE" else top_bear_str,
                "top_bear_factors": top_bear_str if side == "CE" else top_bull_str,
                "tag": "",
                "note": "",
            }

        if stamped in ("STRONG BUY", "BUY", "STRONG SELL", "SELL"):
            is_bull = "BUY" in stamped
            is_strong = stamped.startswith("STRONG")
            entry_side = "CE" if is_bull else "PE"
            opp_side = "PE" if is_bull else "CE"

            if self._journal_active_side == opp_side:
                opp_bundle = moneyness_now[opp_side.lower()]
                exit_rec = _make_base("EXIT", f"EXIT {opp_side}", "OPPOSITE_SIGNAL", opp_side, opp_bundle)
                exit_rec.update({
                    "status": "LOGGED",
                    "outcome": "EXIT_SIGNAL",
                    "current_ltp": opp_bundle["atm"]["ltp"],
                    "exit_ltp": opp_bundle["atm"]["ltp"],
                    "exit_time": cur_time,
                    "mfe_ltp": opp_bundle["atm"]["ltp"],
                    "mae_ltp": opp_bundle["atm"]["ltp"],
                    "mfe_r": 0.0,
                    "mae_r": 0.0,
                    "r_multiple": 0.0,
                    "pnl_1lot_rs": 0.0,
                    "bars_tracked": 0,
                    "t1_hit": False,
                    "pre_t1_locked": False,
                    "linked_entry_id": self._journal_active_entry_id,
                })
                self._upsert_journal_record(exit_rec)

            en_bundle = moneyness_now[entry_side.lower()]
            chart_lbl = f"{'STRONG BUY' if is_strong else 'BUY'} {entry_side}"
            en_rec = _make_base("ENTRY", chart_lbl, stamped, entry_side, en_bundle)
            en_ltp = en_bundle["atm"]["ltp"]
            en_rec.update({
                "status": "OPEN",
                "outcome": "OPEN",
                "current_ltp": en_ltp,
                "exit_ltp": None,
                "exit_time": "",
                "mfe_ltp": en_ltp,
                "mae_ltp": en_ltp,
                "mfe_r": 0.0,
                "mae_r": 0.0,
                "r_multiple": 0.0,
                "pnl_1lot_rs": round(-JOURNAL_FRICTION_RS, 1),
                "bars_tracked": 0,
                "t1_hit": False,
                "pre_t1_locked": False,
                "linked_entry_id": "",
            })
            saved_en = self._upsert_journal_record(en_rec)
            self._journal_active_side = entry_side
            self._journal_active_entry_id = str(saved_en["id"])
            return

        if self._journal_active_side in ("CE", "PE") and bar_idx >= 18:
            act_side = self._journal_active_side
            flow_against = ev.oc_flow_reversal and (
                (act_side == "CE" and ev.oc_flow_recent <= -0.40) or (act_side == "PE" and ev.oc_flow_recent >= 0.40)
            )
            cutoff_exit = ev.session_regime == "CLOSING_CUTOFF" or self.entry_block_reason == CLOSING_CUTOFF_REASON
            if flow_against or cutoff_exit:
                act_bundle = moneyness_now[act_side.lower()]
                if not act_bundle["atm"]["has_price"]:
                    return
                reason_code = "CLOSING_CUTOFF" if cutoff_exit else "OI_FLOW_REVERSAL"
                exit_rec = _make_base("EXIT", f"EXIT {act_side}", reason_code, act_side, act_bundle)
                exit_rec.update({
                    "status": "LOGGED",
                    "outcome": "EXIT_SIGNAL",
                    "current_ltp": act_bundle["atm"]["ltp"],
                    "exit_ltp": act_bundle["atm"]["ltp"],
                    "exit_time": cur_time,
                    "mfe_ltp": act_bundle["atm"]["ltp"],
                    "mae_ltp": act_bundle["atm"]["ltp"],
                    "mfe_r": 0.0,
                    "mae_r": 0.0,
                    "r_multiple": 0.0,
                    "pnl_1lot_rs": 0.0,
                    "bars_tracked": 0,
                    "t1_hit": False,
                    "pre_t1_locked": False,
                    "linked_entry_id": self._journal_active_entry_id,
                })
                self._upsert_journal_record(exit_rec)
                self._journal_active_side = None
                self._journal_active_entry_id = ""

    def filter_signal_journal(
        self,
        date_filter: str = "",
        feed_filter: str = "all",
        type_filter: str = "all",
        outcome_filter: str = "all",
        limit: int = 500,
    ) -> List[Dict[str, Any]]:
        with self.lock:
            out: List[Dict[str, Any]] = []
            for r in self.signal_journal:
                if date_filter and date_filter != "ALL" and str(r.get("date") or "") != date_filter:
                    continue
                if feed_filter == "live" and r.get("feed") == "SIM_SEED":
                    continue
                if feed_filter == "broker" and r.get("feed") != "LIVE_BROKER":
                    continue
                if type_filter == "entries" and r.get("category") != "ENTRY":
                    continue
                if type_filter == "exits" and r.get("category") != "EXIT":
                    continue
                if type_filter == "ce" and r.get("side") != "CE":
                    continue
                if type_filter == "pe" and r.get("side") != "PE":
                    continue
                if outcome_filter == "wins" and not (r.get("category") == "ENTRY" and r.get("status") == "CLOSED" and float(r.get("pnl_1lot_rs") or 0.0) > 0):
                    continue
                if outcome_filter == "losses" and not (r.get("category") == "ENTRY" and r.get("status") == "CLOSED" and float(r.get("pnl_1lot_rs") or 0.0) <= 0):
                    continue
                if outcome_filter == "open" and r.get("status") != "OPEN":
                    continue
                out.append(dict(r))
                if len(out) >= limit:
                    break
            return out

    def get_signal_journal_payload(
        self,
        date_filter: str = "",
        feed_filter: str = "all",
        type_filter: str = "all",
        outcome_filter: str = "all",
        limit: int = 300,
    ) -> Dict[str, Any]:
        with self.lock:
            filtered = self.filter_signal_journal(date_filter, feed_filter, type_filter, outcome_filter, limit=MAX_JOURNAL_RECORDS)
            all_dates = sorted({str(r.get("date") or "") for r in self.signal_journal if r.get("date")}, reverse=True)
            analytics = compute_signal_journal_analytics(filtered)
            analytics["all_dates"] = all_dates
            return {
                "total_saved": len(self.signal_journal),
                "filtered_count": len(filtered),
                "dates": all_dates,
                "analytics": analytics,
                "signals": filtered[:limit],
            }

    def mutate_signal_journal(self, body: Dict[str, Any]) -> Dict[str, Any]:
        action = str(body.get("action") or "").lower().strip()
        with self.lock:
            if action == "note":
                sig_id = str(body.get("id") or "")
                rec = self._journal_by_id.get(sig_id)
                if rec is None:
                    raise ValueError(f"Signal '{sig_id}' not found in journal")
                if "tag" in body:
                    rec["tag"] = str(body.get("tag") or "")[:60]
                if "note" in body:
                    rec["note"] = str(body.get("note") or "")[:300]
                self._journal_dirty = True
                self._flush_signal_journal(force=True)
                return {"status": "ok", "updated": dict(rec), **self.get_signal_journal_payload(limit=200)}

            if action == "upsert":
                incoming = body.get("signals")
                if not isinstance(incoming, list):
                    raise ValueError("'signals' must be a JSON list")
                added = 0
                for item in incoming[:MAX_JOURNAL_RECORDS]:
                    if isinstance(item, dict) and item.get("id") and item.get("date") and item.get("time"):
                        self._upsert_journal_record(dict(item))
                        added += 1
                self.signal_journal.sort(key=lambda r: (str(r.get("date") or ""), str(r.get("time") or "")), reverse=True)
                self.signal_journal = self.signal_journal[:MAX_JOURNAL_RECORDS]
                self._journal_by_id = {str(r["id"]): r for r in self.signal_journal}
                self._flush_signal_journal(force=True)
                return {"status": "ok", "upserted": added, **self.get_signal_journal_payload(limit=200)}

            if action == "clear":
                scope = str(body.get("scope") or "sim").lower()
                if scope == "all":
                    self.signal_journal = []
                    self._journal_by_id = {}
                else:
                    self.signal_journal = [r for r in self.signal_journal if r.get("feed") == "LIVE_BROKER"]
                    self._journal_by_id = {str(r["id"]): r for r in self.signal_journal}
                self._journal_dirty = True
                self._flush_signal_journal(force=True)
                return {"status": "ok", "cleared": scope, **self.get_signal_journal_payload(limit=200)}

            raise ValueError("action must be 'note', 'upsert', or 'clear'")

    def _evaluate_and_stamp(self, bar_idx: int, is_new_bar: bool = True) -> None:
        spot = self.spot_quote if self.spot_quote is not None else self.candles[-1].close
        vix_chg = ((self.vix - self.vix_prev) / self.vix_prev) * 100.0
        prev_chain = self._prev_chain_for_velocity()
        snap = MarketSnapshot(
            candles=self.candles,
            spot=spot,
            prev_close=self.prev_close,
            pdh=self.pdh,
            pdl=self.pdl,
            pdc=self.pdc,
            futures_price=self.futures_quote if self.futures_quote is not None else round(spot + self.fut_basis, 2),
            futures_source=self.futures_source,
            futures_contract=self.futures_contract,
            futures_oi=self.futures_oi,
            futures_oi_chg_pct=self.fut_oi_chg_pct,
            india_vix=self.vix,
            india_vix_chg_pct=round(vix_chg, 2),
            iv_percentile=self.ivp,
            dte_days=self.dte_days,
            expiry_label=format_expiry_label(self._quote_expiry_iso),
            straddle_vwap=round(self._straddle_vwap, 2),
            oi_shift_score=self.oi_shift_vel,
            option_chain=self.option_chain,
            fundamentals=self._current_fundamentals(),
            option_chain_prev=prev_chain,
            timeframe_min=self.timeframe_min,
            entry_block_reason=self.entry_block_reason,
        )
        ev = evaluate_scanner(snap)
        ev_dict = ev.to_dict()
        moneyness_now = self._snapshot_moneyness_bundle(spot, ev.signal, ev.atr)

        stamped: Optional[str] = None
        stamped_opt_prices: Optional[Dict[str, Any]] = None

        if not self.entry_block_reason and bar_idx >= 18 and ev.signal != "NEUTRAL":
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
        ce_atm, pe_atm = moneyness_now["ce"]["atm"], moneyness_now["pe"]["atm"]
        ce_iv_now = round(ce_atm["iv"] if ce_atm["has_price"] else self.vix, 2)
        pe_iv_now = round(pe_atm["iv"] if pe_atm["has_price"] else self.vix + 0.4, 2)
        atm_iv_now = round((ce_iv_now + pe_iv_now) / 2.0, 2)
        cur_date = self.candles[bar_idx].date or self._session_date
        prev_bar_meta = self.bar_meta[bar_idx - 1] if (bar_idx > 0 and bar_idx - 1 < len(self.bar_meta) and (self.candles[bar_idx - 1].date or self._session_date) == cur_date) else None
        prev_atm_iv = float(prev_bar_meta.get("atm_iv", atm_iv_now)) if prev_bar_meta else atm_iv_now
        sess_idx = session_start_index(self.candles[: bar_idx + 1])
        if sess_idx < len(self.bar_meta) and self.bar_meta[sess_idx].get("atm_iv") is not None:
            sess_open_iv = float(self.bar_meta[sess_idx]["atm_iv"])
        else:
            sess_open_iv = atm_iv_now
        meta = {
            "vwap": ev.vwap,
            "supertrend": ev.supertrend,
            "supertrend_dir": ev.supertrend_dir,
            "score": ev.composite_score,
            "rsi": ev.rsi,
            "adx": ev.adx,
            "net_oi_l": round(near_oi, 2),
            "atm_iv": atm_iv_now,
            "ce_iv": ce_iv_now,
            "pe_iv": pe_iv_now,
            "india_vix": round(float(self.vix), 2),
            "iv_chg": round(atm_iv_now - prev_atm_iv, 2),
            "iv_sess_chg": round(atm_iv_now - sess_open_iv, 2),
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
        # Fresh closing-window prices may still mark and square off existing positions.
        if not self.entry_block_reason or self._live_snapshot_at is not None:
            self._record_journal_signals(bar_idx, ev, moneyness_now, stamped, is_new_bar)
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
            self._journal_active_side = None
            self._journal_active_entry_id = ""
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
            self._is_seeding = True
            try:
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
                    atm_r = self._row_by_strike(nearest_atm_strike(c))
                    straddle = atm_r.ce_ltp + atm_r.pe_ltp
                    self._straddle_vwap = straddle if i == 0 else (self._straddle_vwap * 0.96 + straddle * 0.04)
                    self._evaluate_and_stamp(i, is_new_bar=True)
            finally:
                self._is_seeding = False
                self._flush_signal_journal()

    # ------------------------------------------------------------------
    # Real-Time Tick Advancement & Broker Ingestion
    # ------------------------------------------------------------------

    def _waiting_for_feed(self) -> str:
        return f"Waiting for {self.broker.upper()} quotes for {self.expiry_iso}. Displayed prices are for reference only."

    def _block_live_feed(self, reason: str) -> None:
        """Freeze the last chart, invalidate signals and leave open positions untouched."""
        self.warning = self.entry_block_reason = reason
        self._live_snapshot_at = None
        self._chain_hist.clear()
        self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)

    def _check_live_age(self) -> bool:
        """Invalidate aged quotes even if the user has paused the stream."""
        if self._live_snapshot_at is None:
            return False
        now = datetime.now(IST)
        age = (now - self._live_snapshot_at).total_seconds()
        if not 0 <= age <= LIVE_SNAPSHOT_MAX_AGE_SEC:
            self._block_live_feed(f"{self.broker.upper()} quotes are stale. Waiting for a fresh snapshot.")
        elif not self.entry_block_reason and classify_nse_session(now.strftime("%H:%M"))[2]:
            self.entry_block_reason = CLOSING_CUTOFF_REASON
            self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)
        else:
            return False
        return True

    def _validate_live_snapshot(self, snap: MarketSnapshot, now: datetime) -> str:
        """Reject invalid prices and return a display-only reason for untradeable sessions."""
        if not snap or not snap.option_chain or not snap.candles:
            raise ValueError("Missing candles or option chain")
        if snap.expiry_label not in (self.expiry_iso, format_expiry_label(self.expiry_iso)):
            raise ValueError(f"Expiry mismatch: received {snap.expiry_label}, requested {self.expiry_iso}")
        if datetime.strptime(self.expiry_iso, "%Y-%m-%d").date() < now.date():
            raise ValueError(f"Selected expiry {self.expiry_iso} has expired")
        if snap.futures_source == "simulated":
            raise ValueError("Received simulated prices on a live feed")
        if not all(math.isfinite(p) and p > 0 for p in (snap.spot, snap.futures_price, snap.india_vix)):
            raise ValueError("Missing or invalid spot, futures or volatility quote")
        if not all(math.isfinite(price) for r in snap.option_chain for price in (r.ce_ltp, r.pe_ltp)):
            raise ValueError("Invalid option price")
        if snap.entry_block_reason:
            return snap.entry_block_reason
        minute = now.hour * 60 + now.minute
        if now.weekday() >= 5 or not 9 * 60 + 15 <= minute < 15 * 60 + 30:
            return "NSE is outside regular trading hours. Displaying the last available prices."
        # Check the vendor bar before merging the spot tick. Otherwise a prior session's
        # history could appear current just because we appended today's forming candle.
        last = snap.candles[-1]
        bucket = self._hhmm_to_mins(nse_bucket_hhmm(now, self.timeframe_min))
        last_minute = self._hhmm_to_mins(last.timestamp)
        if last.date != now.date().isoformat() or not bucket - self.timeframe_min <= last_minute <= minute:
            return "Broker candle history is stale or undated. Waiting for a current session bar."
        return ""

    def step(self, force_new_bar: bool = False) -> Dict[str, Any]:
        with self.lock:
            self.warning = None
            if self.broker != "sim":
                try:
                    if self.broker == "nse":
                        raw = fetch_nse_option_chain_live(timeout=4.0)
                        live_snap = parse_nse_public_snapshot(raw, self.expiry_iso) if raw else None
                    elif self.adapter is not None:
                        live_snap = self.adapter.fetch_market_snapshot(self._current_fundamentals() if self.macro_locked else None)
                    else:
                        raise ValueError("No broker adapter configured")
                    if live_snap is None:
                        raise ValueError("No market snapshot for the selected expiry")
                    self._ingest_live_snapshot(live_snap)
                except Exception as exc:
                    self._block_live_feed(f"{self.broker.upper()} live feed unavailable ({exc}). Displayed prices are for reference only.")
                self._flush_signal_journal()
                payload = self.get_payload()
                self._broadcast(payload)
                return payload

            rt = self._regime_targets(self.regime, self._bar_counter)
            self._apply_regime_macro(rt)

            if force_new_bar:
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
                atm_r = self._row_by_strike(nearest_atm_strike(c))
                self._straddle_vwap = self._straddle_vwap * 0.96 + (atm_r.ce_ltp + atm_r.pe_ltp) * 0.04
                self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=True)
            elif self._tick_in_bar >= 5:
                # Advance base 1m stream by exactly 1 minute and resample cleanly into self.candles
                self._tick_in_bar = 0
                prev_len = len(self.candles)
                prev_last_key = f"{self.candles[-1].date}|{self.candles[-1].timestamp}" if self.candles else ""
                prev_1m = self._base_1m[-1] if self._base_1m else self.candles[-1]
                next_mins = self._hhmm_to_mins(prev_1m.timestamp) + 1
                if next_mins >= 15 * 60 + 30:
                    o = self._roll_session()
                    next_mins = 9 * 60 + 15
                else:
                    o = prev_1m.close
                scale_1m = 1.0 / math.sqrt(5.0)
                drift = self._bounded_drift(o, rt["drift"]) / 5.0
                c = round(o + drift + self._rng.uniform(-rt["vol"] * 0.45 * scale_1m, rt["vol"] * 0.45 * scale_1m), 2)
                h = round(max(o, c) + self._rng.uniform(1.0, max(1.8, rt["vol"] * 0.35 * scale_1m)), 2)
                l = round(min(o, c) - self._rng.uniform(1.0, max(1.8, rt["vol"] * 0.35 * scale_1m)), 2)
                v = round((125_000 + self._rng.uniform(0, 165_000) * (1 + abs(rt["bias"]) * 0.65)) / 5.0, 0)
                ts_1m = f"{(next_mins // 60) % 24:02d}:{next_mins % 60:02d}"
                self._base_1m.append(Candle(ts_1m, o, h, l, c, v, date=self._session_date))
                if len(self._base_1m) > 900:
                    self._base_1m = self._base_1m[-900:]
                self._day_high = max(self._day_high, h)
                self._day_low = min(self._day_low, l)

                resampled = self._resample_candles(self._base_1m, self.timeframe_min)[-MAX_BUFFER_BARS:]
                new_last_key = f"{resampled[-1].date}|{resampled[-1].timestamp}" if resampled else ""
                is_new = new_last_key != prev_last_key
                dropped = 1 if (is_new and prev_len >= MAX_BUFFER_BARS) else 0
                self.candles = resampled
                if is_new:
                    self._bar_counter += 1
                if dropped:
                    if self.bar_meta:
                        self.bar_meta.pop(0)
                    self._seq_base += 1
                    self._last_signal_bar = max(-20, self._last_signal_bar - 1)
                    for s in self.signals_log:
                        s["bar_idx"] -= 1
                expected_meta = len(self.candles) - (1 if is_new else 0)
                if len(self.bar_meta) != expected_meta:
                    old_sig = {
                        f"{self.candles[i].date or ''}|{self.candles[i].timestamp}": self.bar_meta[i]
                        for i in range(min(len(self.candles), len(self.bar_meta)))
                        if self.bar_meta[i].get("signal")
                    }
                    self._rebuild_bar_meta_series(old_sig)
                self.option_chain = self._build_chain(c, rt["bias"], rt["chop"])
                atm_r = self._row_by_strike(nearest_atm_strike(c))
                self._straddle_vwap = self._straddle_vwap * 0.96 + (atm_r.ce_ltp + atm_r.pe_ltp) * 0.04
                self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=is_new)
            else:
                self._tick_in_bar += 1
                b1 = self._base_1m[-1] if self._base_1m else self.candles[-1]
                drift = self._bounded_drift(b1.close, rt["drift"])
                # Properly scaled 1-second intra-minute micro-tick (1 / sqrt(25) = 0.20 of 5m vol)
                micro = drift * 0.04 + self._rng.uniform(-rt["vol"] * 0.09, rt["vol"] * 0.09)
                next_c = round(b1.close + micro, 2)
                vol_add = round(self._rng.uniform(3_000, 6_500), 0)
                b1.close = next_c
                b1.high = round(max(b1.high, next_c), 2)
                b1.low = round(min(b1.low, next_c), 2)
                b1.volume = round(b1.volume + vol_add, 0)
                if self._base_1m and self.candles:
                    cur = self.candles[-1]
                    cur_tail = self._resample_candles(self._base_1m[-max(2, self.timeframe_min + 2):], self.timeframe_min)
                    if cur_tail and f"{cur_tail[-1].date}|{cur_tail[-1].timestamp}" == f"{cur.date}|{cur.timestamp}":
                        cur.open = cur_tail[-1].open
                        cur.high = cur_tail[-1].high
                        cur.low = cur_tail[-1].low
                        cur.close = cur_tail[-1].close
                        cur.volume = cur_tail[-1].volume
                    else:
                        cur.close = next_c
                        cur.high = round(max(cur.high, next_c), 2)
                        cur.low = round(min(cur.low, next_c), 2)
                        cur.volume = round(cur.volume + vol_add, 0)
                self._day_high = max(self._day_high, self.candles[-1].high)
                self._day_low = min(self._day_low, self.candles[-1].low)
                self.option_chain = self._build_chain(next_c, rt["bias"], rt["chop"])
                self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)

            self._flush_signal_journal()
            payload = self.get_payload()
        self._broadcast(payload)
        return payload

    def _ingest_live_snapshot(self, snap: MarketSnapshot) -> None:
        now_ist = datetime.now(IST)
        previous_live = self._live_snapshot_at is not None
        if self.broker != "sim":
            self.entry_block_reason = self._validate_live_snapshot(snap, now_ist)
            self._live_snapshot_at = None if self.entry_block_reason else now_ist
            if self.entry_block_reason:
                self._chain_hist.clear()
            elif classify_nse_session(now_ist.strftime("%H:%M"))[2]:
                self.entry_block_reason = CLOSING_CUTOFF_REASON
        self._quote_broker = self.broker
        self._quote_expiry_iso = self.expiry_iso
        today_iso = now_ist.strftime("%Y-%m-%d")
        new_candles = [
            Candle(c.timestamp, c.open, c.high, c.low, c.close, c.volume, date=c.date or today_iso)
            for c in snap.candles[-MAX_BUFFER_BARS:]
        ]
        # Merge real-time spot tick into the forming NSE intraday bar so live broker charts stream intra-bar
        is_mkt_open = now_ist.weekday() < 5 and (9 * 60 + 15) <= (now_ist.hour * 60 + now_ist.minute) < (15 * 60 + 30)
        if is_mkt_open and self._live_snapshot_at and snap.spot > 0 and new_candles:
            cur_bucket = nse_bucket_hhmm(now_ist, self.timeframe_min)
            last_c = new_candles[-1]
            prev_live = self.candles[-1] if previous_live and self.candles else None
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
        # Preserve IV for all bars from a continuous feed, including bars without signals.
        prev_last_key = f"{self.candles[-1].date}|{self.candles[-1].timestamp}" if self.candles else ""
        old_sig_by_key = {
            f"{self.candles[i].date or ''}|{self.candles[i].timestamp}": self.bar_meta[i]
            for i in range(min(len(self.candles), len(self.bar_meta)))
            if previous_live or self.bar_meta[i].get("signal")
        }
        dropped = 0
        if self.candles and new_candles:
            prev_first_key = f"{self.candles[0].date or ''}|{self.candles[0].timestamp}"
            new_first_key = f"{new_candles[0].date or ''}|{new_candles[0].timestamp}"
            prev_len = len(self.candles)
            for j in range(min(prev_len, len(new_candles))):
                if new_first_key == f"{self.candles[j].date or ''}|{self.candles[j].timestamp}":
                    dropped = j
                    break
            else:
                dropped = prev_len if new_first_key != prev_first_key else 0
        if dropped:
            self._seq_base += dropped
            self._last_signal_bar = max(-20, self._last_signal_bar - dropped)
            for s in self.signals_log:
                s["bar_idx"] -= dropped
        self.candles = new_candles
        new_last_key = f"{self.candles[-1].date}|{self.candles[-1].timestamp}" if self.candles else ""
        is_new_live_bar = bool(new_last_key and new_last_key != prev_last_key)
        if is_new_live_bar:
            self._bar_counter += 1
        self.option_chain = snap.option_chain
        self.prev_close = snap.prev_close
        self._session_anchor = snap.prev_close
        self.pdh = snap.pdh
        self.pdl = snap.pdl
        self.pdc = snap.pdc
        self.vix = snap.india_vix
        self.vix_prev = self.vix / max(0.01, 1 + snap.india_vix_chg_pct / 100)
        self.ivp = snap.iv_percentile
        self.oi_shift_vel = snap.oi_shift_score
        if not self.macro_locked:
            fund = snap.fundamentals
            self.constituents = fund.constituents
            self.macro.update({k: getattr(fund, k) for k in self.macro if hasattr(fund, k)})
            self.macro["usd_inr_base"] = max(fund.usd_inr, 0.01) / max(1 + fund.usd_inr_chg_pct / 100, 0.01)
            self.macro["brent_base"] = max(fund.brent_crude, 0.01) / max(1 + fund.brent_chg_pct / 100, 0.01)
        self.futures_source = snap.futures_source
        self.futures_contract = snap.futures_contract
        self.futures_quote = snap.futures_price
        self.spot_quote = snap.spot
        self.futures_oi = snap.futures_oi
        self.fut_oi_chg_pct = snap.futures_oi_chg_pct
        self.fut_basis = round(snap.futures_price - snap.spot, 2)
        self.dte_days = snap.dte_days
        self._straddle_vwap = snap.straddle_vwap
        self._rebuild_bar_meta_series(old_sig_by_key)
        if self.candles:
            self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=is_new_live_bar)

    # ------------------------------------------------------------------
    # Paper Trading Desk (ITM / ATM / OTM CE & PE, 65 Qty / Lot)
    # ------------------------------------------------------------------

    def _lookup_ltp(self, strike: int, opt_type: str, fallback: float) -> float:
        for r in self.option_chain:
            if r.strike == strike and opt_type in ("CE", "PE") and has_quote(r, opt_type.lower()):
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
        if self._live_snapshot_at:
            now_t = self._live_snapshot_at.strftime("%H:%M")
        last_bar = getattr(self, "_last_marked_bar", -1)
        new_bar = last_bar != self._bar_counter
        self._last_marked_bar = self._bar_counter

        for pos in self.positions:
            if pos.status != "OPEN":
                continue
            if pos.broker and (pos.broker != self.broker or pos.expiry_iso != self.expiry_iso):
                continue
            if self.broker != "sim":
                legs = pos.legs or [{"strike": pos.strike, "option_type": pos.option_type}]
                if any(not self._lookup_ltp(int(leg["strike"]), leg["option_type"], 0.0) for leg in legs):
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
                elif self._is_eod_square_off(now_t):
                    pos.status = "EOD_SQUARE_OFF"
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
            self._check_live_age()
            if self.entry_block_reason:
                raise ValueError(self.entry_block_reason)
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
            if not leg["has_price"]:
                raise ValueError(f"Missing price for {leg['strike']} {chosen_type}.")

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
            pos.broker, pos.expiry_iso = self.broker, self.expiry_iso
            self._pos_seq += 1
            self.positions.insert(0, pos)
            payload = self.get_payload()
        self._broadcast(payload)
        return pos

    def open_strategy_trade(self, lots: int = 1, ticket_override: Optional[Dict[str, Any]] = None) -> PaperPosition:
        """Execute the active v4.4 multi-leg strategy playbook (Debit Spread, Iron Condor, or Naked Long)."""
        with self.lock:
            self._check_live_age()
            if self.entry_block_reason:
                raise ValueError(self.entry_block_reason)
            if self.breaker_locked:
                raise ValueError(f"Daily Loss Circuit Breaker LOCKED (<= ₹{self.daily_loss_limit_rs:,.0f}). Reset breaker to continue.")
            if self.candles and self._is_eod_square_off(self.candles[-1].timestamp):
                raise ValueError("Past 15:20 IST intraday square-off — no new strategy positions until the next session opens.")
            ticket = self.latest_eval.get("trade_ticket", {})
            if str(ticket.get("strategy_kind", "NONE")) == "NONE" and isinstance(ticket_override, dict) and str(ticket_override.get("strategy_kind", "NONE")) != "NONE":
                ticket = ticket_override
            kind = str(ticket.get("strategy_kind", "NONE"))
            legs = list(ticket.get("legs") or [])
            if kind == "NONE" or (kind in ("DEBIT_SPREAD", "IRON_CONDOR") and not legs):
                raise ValueError("No active strategy playbook right now (Closing Cutoff or Stand-Aside). Wait for confluence.")
            if self.broker != "sim" and kind in ("DEBIT_SPREAD", "IRON_CONDOR"):
                # A client-provided ticket may predate a refresh or expiry switch.
                legs = [dict(leg, ltp=self._lookup_ltp(int(leg["strike"]), leg["option_type"], 0.0)) for leg in legs]
                if any(leg["ltp"] <= 0 for leg in legs):
                    raise ValueError("Missing live price for one or more strategy legs.")
                debit = round(sum((1 if leg["side"] == "BUY" else -1) * leg["ltp"] for leg in legs), 2)
                if kind == "DEBIT_SPREAD":
                    if len(legs) != 2 or not 0 < debit < abs(legs[0]["strike"] - legs[1]["strike"]):
                        raise ValueError("Invalid debit spread prices.")
                    ticket = dict(ticket, spread_net_debit=debit)
                else:
                    if len(legs) != 4 or debit >= 0:
                        raise ValueError("Invalid iron condor prices.")
                    ticket = dict(ticket, net_credit=-debit)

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

            pos.broker, pos.expiry_iso = self.broker, self.expiry_iso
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
                        rem_qty = (pos.qty * 0.5) if (pos.t1_hit and pos.strategy_kind != "DEBIT_SPREAD") else pos.qty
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
            if "credentials" in body and isinstance(body["credentials"], dict):
                for k, v in body["credentials"].items():
                    if k in ("KITE_API_KEY", "KITE_ACCESS_TOKEN", "DHAN_CLIENT_ID", "DHAN_ACCESS_TOKEN", "UPSTOX_ACCESS_TOKEN", "FYERS_APP_ID", "FYERS_ACCESS_TOKEN"):
                        if str(v).strip():
                            os.environ[k] = str(v).strip()
            self._check_live_age()
            broker = str(body.get("broker", self.broker)).lower()
            if broker not in ("sim", "nse") and broker not in BROKER_REGISTRY:
                broker = self.broker
            expiry = str(body.get("expiry_iso", self.expiry_iso))
            timeframe = max(1, min(60, int(body.get("timeframe_min", self.timeframe_min))))
            new_source = broker != self.broker
            new_contract = new_source or expiry != self.expiry_iso
            new_timeframe = timeframe != self.timeframe_min
            reconnect = broker in BROKER_REGISTRY and (
                self.adapter is None or "credentials" in body or "enable_ws" in body
            )
            self.broker, self.expiry_iso, self.timeframe_min = broker, expiry, timeframe
            if new_contract or new_timeframe or reconnect:
                self._chain_hist.clear()
                self._live_snapshot_at = None
                self.warning = None
                self.entry_block_reason = "" if broker == "sim" else self._waiting_for_feed()
                self._journal_active_side = None
                self._journal_active_entry_id = ""
                self._last_signal_bar = -20
                self._last_signal_type = "NEUTRAL"
                if new_contract:
                    self.signals_log.clear()
                    self._rebuild_bar_meta_series()
                if self.adapter:
                    self.adapter.stop_websocket()
                    self.adapter = None
                if broker in BROKER_REGISTRY:
                    # A new adapter also resets the expiry-specific straddle and OI caches.
                    self.adapter = get_broker_adapter(broker, expiry, timeframe)
                    self._enable_ws = bool(body.get("enable_ws", False if new_source else self._enable_ws))
                    if self._enable_ws and self.adapter.is_configured():
                        self.adapter.start_websocket()
                if broker != "sim":
                    self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)
                    if new_timeframe and not new_source:
                        body = dict(body, step_bar=True)

            if broker == "sim" and (new_source or "expiry_iso" in body):
                self._quote_broker = broker
                self._quote_expiry_iso = expiry
                self.dte_days = float(body.get("dte_days", compute_dte_days(expiry)))
                rt_exp = self._regime_targets(self.regime, self._bar_counter)
                if new_source:
                    self._apply_regime_macro(rt_exp)
                self.option_chain = self._build_chain(self.candles[-1].close, rt_exp["bias"], rt_exp["chop"])
                if not new_timeframe:
                    self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)
            if broker == "sim" and new_timeframe and self._base_1m:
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
                    self._rebuild_bar_meta_series(old_sig_by_key)
                    self._last_signal_bar = -20
                    self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)
            if "macro" in body and isinstance(body["macro"], dict):
                self.macro_locked = True
                for k in ("fii_cash_cr", "dii_cash_cr", "fii_fut_long_pct", "usd_inr", "brent_crude", "india_10y_yield", "nifty_pe", "rbi_stance"):
                    if k in body["macro"]:
                        self.macro[k] = str(body["macro"][k]) if k == "rbi_stance" else float(body["macro"][k])
                if self.candles:
                    self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)
            if body.get("reset_macro"):
                self.macro_locked = False
                self.macro.update({
                    "fii_cash_cr": 6305.0, "dii_cash_cr": -2306.0, "fii_fut_long_pct": 54.0,
                    "usd_inr": 92.74, "brent_crude": 92.38, "india_10y_yield": 7.31,
                    "nifty_pe": 21.30, "rbi_stance": "Neutral",
                })
                if self.candles:
                    self._evaluate_and_stamp(len(self.candles) - 1, is_new_bar=False)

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
            self._check_live_age()
            spot = self.spot_quote if self.spot_quote is not None else self.candles[-1].close
            vix_chg = ((self.vix - self.vix_prev) / self.vix_prev) * 100.0
            open_pos = [p for p in self.positions if p.status == "OPEN"]
            open_pnl = sum(p.pnl for p in open_pos)
            realized_pnl = sum(p.pnl for p in self.positions if p.status != "OPEN")
            closed = [p for p in self.positions if p.status != "OPEN"]
            wins = sum(1 for p in closed if p.pnl > 0)

            # Live Portfolio Greeks Aggregation across all open positions (DEBIT_SPREAD retains 100% size post-T1)
            def _eff_qty(p: PaperPosition) -> float:
                return (p.qty * 0.5) if (p.t1_hit and p.strategy_kind != "DEBIT_SPREAD") else float(p.qty)

            net_delta = sum(p.delta_per_unit * _eff_qty(p) for p in open_pos)
            net_gamma = sum(p.gamma_per_unit * _eff_qty(p) for p in open_pos)
            daily_theta_rs = sum(p.theta_per_unit * _eff_qty(p) for p in open_pos)
            net_vega_rs = sum(p.vega_per_unit * _eff_qty(p) for p in open_pos)
            cap_deployed = sum(
                (55_000.0 * p.lots) if p.strategy_kind == "IRON_CONDOR" else (p.entry_ltp * _eff_qty(p))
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
                "expiry_label": format_expiry_label(self._quote_expiry_iso),
                "quote_expiry_iso": self._quote_expiry_iso,
                "quote_broker": self._quote_broker,
                "live_snapshot_at": self._live_snapshot_at.strftime("%Y-%m-%d %H:%M:%S") if self._live_snapshot_at else None,
                "entry_block_reason": self.entry_block_reason,
                "dte_days": self.dte_days,
                "timeframe_min": self.timeframe_min,
                "warning": self.warning,
                "spot": spot,
                "prev_close": self.prev_close,
                "pdh": self.pdh,
                "pdl": self.pdl,
                "futures": self.futures_quote if self.futures_quote is not None else round(spot + self.fut_basis, 2),
                "futures_source": self.futures_source,
                "futures_contract": self.futures_contract,
                "fut_basis": self.fut_basis,
                "fut_oi_chg_pct": self.fut_oi_chg_pct,
                "india_vix": self.vix,
                "india_vix_chg_pct": round(vix_chg, 2),
                "iv_percentile": self.ivp,
                "oi_shift_score": self.oi_shift_vel,
                "futures_oi": self.futures_oi,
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
                "signal_journal": self.get_signal_journal_payload(limit=200),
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
            self._check_live_age()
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
            for r in self.signal_journal[:500]:
                w.writerow([
                    "SAVED_SIGNAL",
                    r.get("contract", ""),
                    f"{r.get('date', '')} {r.get('time', '')} {r.get('chart_signal', '')}",
                    r.get("outcome", ""),
                    r.get("strike", ""),
                    r.get("entry_ltp", ""),
                    r.get("exit_ltp") if r.get("exit_ltp") is not None else r.get("current_ltp", ""),
                    r.get("pnl_1lot_rs", 0.0),
                    f"Score {r.get('composite_score', 0)} | OC {r.get('oc_confidence', 0)}% | MFE +{r.get('mfe_r', 0)}R / MAE -{r.get('mae_r', 0)}R | {r.get('tag', '')} {r.get('note', '')}".strip(),
                ])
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
                try:
                    if self.playing:
                        self.step(force_new_bar=False)
                    elif self._live_snapshot_at:
                        with self.lock:
                            if self._check_live_age():
                                self._broadcast(self.get_payload())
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

        if path == "/api/signals":
            qs = parse_qs(parsed_url.query)
            date_f = qs.get("date", [""])[0]
            feed_f = qs.get("feed", ["all"])[0]
            type_f = qs.get("type", ["all"])[0]
            out_f = qs.get("outcome", ["all"])[0]
            try:
                lim = max(1, min(MAX_JOURNAL_RECORDS, int(qs.get("limit", ["500"])[0])))
            except ValueError:
                self._send_json({"error": "limit must be an integer"}, status=400)
                return
            self._send_json(self.engine.get_signal_journal_payload(date_f, feed_f, type_f, out_f, limit=lim))
            return

        if path == "/api/signals/csv":
            qs = parse_qs(parsed_url.query)
            date_f = qs.get("date", [""])[0]
            feed_f = qs.get("feed", ["all"])[0]
            type_f = qs.get("type", ["all"])[0]
            out_f = qs.get("outcome", ["all"])[0]
            rows = self.engine.filter_signal_journal(date_f, feed_f, type_f, out_f, limit=MAX_JOURNAL_RECORDS)
            csv_txt = format_signal_journal_csv(rows)
            fname = f"nifty50_signal_journal_{date_f or 'all'}.csv"
            self._send_bytes(
                csv_txt.encode("utf-8"),
                "text/csv; charset=utf-8",
                extra_headers={"Content-Disposition": f'attachment; filename="{fname}"'},
            )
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

        if path == "/api/signals":
            try:
                res = self.engine.mutate_signal_journal(body)
                self._send_json(res)
            except (ValueError, KeyError, TypeError) as exc:
                self._send_json({"error": str(exc)}, status=400)
            except Exception as exc:  # pragma: no cover - defensive
                self._send_json({"error": f"Internal error: {exc}"}, status=500)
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
                    pos = self.engine.open_strategy_trade(
                        lots=int(body.get("lots", 1)),
                        ticket_override=body.get("ticket") if isinstance(body.get("ticket"), dict) else None,
                    )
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
