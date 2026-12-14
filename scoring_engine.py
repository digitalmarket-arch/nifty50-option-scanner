"""Institutional 32-Factor Nifty 50 Index Options Scanner & Greeks Engine (v4.0).

Upgrades v3.0 (28 factors) with 4 quantitative prop-desk volatility & microstructure factors:
  - Factor 29: IV vs Realized Volatility (VRP Edge — Parkinson/Close-to-Close RV)
  - Factor 30: Zero-Gamma Flip Level & Expected Move Exhaustion Filter
  - Factor 31: Option-implied basis and gap to quoted futures
  - Factor 32: Gamma-Theta Convexity Efficiency & 1-Hour Breakeven Velocity

Also introduces:
  - Regime-Adaptive Dynamic Pillar Weighting (Expiry Gamma / High-VIX Event / Trend Expansion / Balanced)
  - 9-Gate Institutional Confluence Filter (Range Exhaustion + Volatility Edge gates)
  - 4-Regime Full-Spectrum Strategy Playbook:
      1) Naked ITM/ATM Long CE/PE (Trending + Cheap/Fair IV)
      2) Bull Call / Bear Put Debit Vertical Spread (Trending + Rich IV / High VRP)
      3) Bull Put / Bear Call Credit Spread alternative (Defended OI Wall + High VRP)
      4) Defined-Risk 4-Leg Iron Condor (Rangebound Positive-GEX Chop + Rich VRP)
  - Dynamic ITM/ATM/OTM Strike Efficiency Optimizer (Convexity / 1h Breakeven Velocity)
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field, replace
from typing import Dict, List, Literal, Optional, Tuple

NIFTY_LOT_SIZE = 65  # NSE Nifty 50 F&O lot size (Dec 2026 series)
NIFTY_STRIKE_STEP = 50
RISK_FREE_RATE = 0.066  # India 364-day T-Bill proxy (~6.6%)

SignalType = Literal["STRONG BUY", "BUY", "NEUTRAL", "SELL", "STRONG SELL"]


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------

@dataclass
class Candle:
    timestamp: str
    open: float
    high: float
    low: float
    close: float
    volume: float
    date: Optional[str] = None


@dataclass
class OptionStrikeRow:
    strike: int
    ce_oi: int
    ce_chg_oi: int
    ce_iv: float
    ce_ltp: float
    ce_prev_ltp: float
    ce_bid_qty: int
    ce_ask_qty: int
    ce_delta: float
    ce_gamma: float
    ce_theta: float
    pe_oi: int
    pe_chg_oi: int
    pe_iv: float
    pe_ltp: float
    pe_prev_ltp: float
    pe_bid_qty: int
    pe_ask_qty: int
    pe_delta: float
    pe_gamma: float
    pe_theta: float
    ce_has_price: bool = True
    pe_has_price: bool = True


@dataclass
class ConstituentTick:
    symbol: str
    weight: float
    chg_pct: float


@dataclass
class FundamentalMacroState:
    fii_cash_cr: float
    dii_cash_cr: float
    fii_fut_long_pct: float
    bank_nifty_chg_pct: float
    advances: int
    declines: int
    usd_inr: float
    usd_inr_chg_pct: float
    brent_crude: float
    brent_chg_pct: float
    india_10y_yield: float
    gift_nifty_gap_pct: float
    nifty_pe: float
    nifty_pe_median: float
    nifty_pb: float
    rbi_repo_rate: float
    rbi_stance: Literal["Dovish", "Neutral", "Hawkish"] = "Neutral"
    constituents: List[ConstituentTick] = field(default_factory=list)


@dataclass
class MarketSnapshot:
    candles: List[Candle]
    spot: float
    prev_close: float
    pdh: float
    pdl: float
    pdc: float
    futures_price: float
    futures_oi: int
    futures_oi_chg_pct: float
    india_vix: float
    india_vix_chg_pct: float
    iv_percentile: float
    dte_days: float
    expiry_label: str
    straddle_vwap: float
    oi_shift_score: float
    option_chain: List[OptionStrikeRow]
    fundamentals: FundamentalMacroState
    timeframe_min: int = 5
    # Optional option chain captured ~15 min (3 x 5m bars) earlier. When supplied, the engine measures
    # FRESH OI velocity (what writers are doing *now*) instead of relying only on cumulative ΔOI since 09:15.
    option_chain_prev: Optional[List[OptionStrikeRow]] = None
    futures_source: str = "unknown"
    futures_contract: str = ""
    entry_block_reason: str = ""


@dataclass
class FactorResult:
    id: int
    name: str
    pillar: Literal["Technical", "Open Interest", "Options & Vol", "Fundamental"]
    weight: float
    score: float
    weighted_points: float
    value_display: str
    benchmark: str
    status: Literal["BULLISH", "BEARISH", "NEUTRAL"]
    rationale: str


@dataclass
class StrategyLeg:
    side: Literal["BUY", "SELL"]
    strike: int
    option_type: Literal["CE", "PE"]
    ltp: float
    delta: float
    theta: float
    iv: float
    contract: str


@dataclass
class TradeTicket:
    action: str
    contract: str
    strike: int
    option_type: Literal["CE", "PE", "NONE"]
    ltp: float
    entry_zone: str
    stop_loss_premium: float
    stop_loss_spot: float
    target_1_premium: float
    target_2_premium: float
    risk_reward: str
    lot_size: int
    capital_per_lot: float
    max_risk_per_lot: float
    delta: float
    theta: float
    iv: float
    note: str
    strategy_mode: str = "STAND ASIDE"
    strategy_kind: str = "NONE"  # NAKED_LONG | DEBIT_SPREAD | CREDIT_SPREAD | IRON_CONDOR | NONE
    spread_hedge_contract: Optional[str] = None
    spread_net_debit: Optional[float] = None
    net_credit: Optional[float] = None
    max_profit_per_lot: Optional[float] = None
    breakevens: str = "N/A"
    pop_est_pct: Optional[float] = None
    vega: float = 0.0
    size_multiplier: float = 0.0
    time_stop_bars: int = 6
    t1_trail_rule: str = "Book 50% at T1, SL -> BE (+₹2), 30m Time-Stop if <+0.5R"
    legs: List[StrategyLeg] = field(default_factory=list)


@dataclass
class ScannerOutput:
    signal: SignalType
    composite_score: float
    pillar_scores: Dict[str, float]
    bullish_count: int
    bearish_count: int
    neutral_count: int
    gates: Dict[str, bool]
    pcr_total: float
    pcr_intraday: float
    max_pain: int
    max_ce_oi_strike: int
    max_pe_oi_strike: int
    net_gex_cr: float
    atm_strike: int
    atm_straddle: float
    vwap: float
    supertrend: float
    supertrend_dir: int
    rsi: float
    adx: float
    atr: float
    htf_bias: str
    session_regime: str
    iv_crush_trap: bool
    option_vwap_ok: bool  # Legacy API key. Premium is compared with previous LTP.
    factors: List[FactorResult]
    trade_ticket: TradeTicket
    market_regime: str = "BALANCED_INTRADAY"
    pillar_weights: Dict[str, float] = field(default_factory=dict)
    realized_vol: float = 14.0
    vrp_spread: float = 1.5
    gamma_flip_strike: int = 25900
    expected_move_pts: float = 200.0
    range_exhaustion_pct: float = 35.0
    synthetic_basis: float = 0.0
    parity_arb_spread: float = 0.0
    convexity_ratio: float = 1.8
    breakeven_1h_pts: float = 12.0
    oc_confidence: float = 0.0
    oc_flow_bias: float = 0.0
    oc_flow_recent: float = 0.0
    oc_flow_reversal: bool = False
    oc_flow_intensity_pct: float = 0.0
    oc_data_quality: float = 1.0
    htf_minutes: int = 15
    oc_flow_available: bool = False
    strong_threshold: float = 45.0
    strong_side: str = "CE"
    threshold_adjustments: Dict[str, float] = field(default_factory=dict)
    gate_details: Dict[str, str] = field(default_factory=dict)
    entry_block_reason: str = ""

    def to_dict(self) -> dict:
        return asdict(self)


# ---------------------------------------------------------------------------
# Black-Scholes Pricing & Greeks
# ---------------------------------------------------------------------------

def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _norm_pdf(x: float) -> float:
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def black_scholes_greeks(
    spot: float,
    strike: float,
    t_years: float,
    sigma: float,
    r: float = RISK_FREE_RATE,
    option_type: Literal["CE", "PE"] = "CE",
) -> Tuple[float, float, float, float]:
    """Return (price, delta, gamma, daily_theta) using Black-Scholes."""
    t = max(t_years, 1e-4)
    vol = max(sigma, 0.04)
    sqrt_t = math.sqrt(t)
    d1 = (math.log(spot / strike) + (r + 0.5 * vol * vol) * t) / (vol * sqrt_t)
    d2 = d1 - vol * sqrt_t
    pdf_d1 = _norm_pdf(d1)
    disc = math.exp(-r * t)

    if option_type == "CE":
        price = spot * _norm_cdf(d1) - strike * disc * _norm_cdf(d2)
        delta = _norm_cdf(d1)
        theta_annual = -(spot * pdf_d1 * vol) / (2.0 * sqrt_t) - r * strike * disc * _norm_cdf(d2)
    else:
        price = strike * disc * _norm_cdf(-d2) - spot * _norm_cdf(-d1)
        delta = _norm_cdf(d1) - 1.0
        theta_annual = -(spot * pdf_d1 * vol) / (2.0 * sqrt_t) + r * strike * disc * _norm_cdf(-d2)

    gamma = pdf_d1 / (spot * vol * sqrt_t)
    daily_theta = theta_annual / 365.0
    return max(price, 0.05), delta, gamma, daily_theta


def black_scholes_vega(
    spot: float,
    strike: float,
    t_years: float,
    sigma: float,
    r: float = RISK_FREE_RATE,
) -> float:
    """Return Black-Scholes Vega (₹ change per +1.0% IV move)."""
    t = max(t_years, 1e-4)
    vol = max(sigma, 0.04)
    sqrt_t = math.sqrt(t)
    d1 = (math.log(max(spot, 1.0) / max(strike, 1.0)) + (r + 0.5 * vol * vol) * t) / (vol * sqrt_t)
    return round((spot * _norm_pdf(d1) * sqrt_t) / 100.0, 2)


# ---------------------------------------------------------------------------
# Technical, Multi-Timeframe, Liquidity Sweep & Session Helpers
# ---------------------------------------------------------------------------

def clamp(val: float, lo: float = -1.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, val))


def ema_series(values: List[float], period: int) -> List[float]:
    if not values:
        return []
    k = 2.0 / (period + 1.0)
    out = [values[0]]
    for v in values[1:]:
        out.append(v * k + out[-1] * (1.0 - k))
    return out


def _hhmm_to_mins(ts: str) -> int:
    try:
        hh, mm = map(int, str(ts).split(":")[:2])
        return hh * 60 + mm
    except Exception:
        return -1


def session_start_index(candles: List[Candle]) -> int:
    """Index of the first candle of the latest NSE session.

    A new session is detected whenever the calendar date changes or the HH:MM
    timestamp jumps backwards (e.g. 15:25 -> 09:15) so multi-day rolling buffers
    never mix sessions.
    """
    start = 0
    prev = -1
    prev_date = ""
    for i, c in enumerate(candles):
        cur = _hhmm_to_mins(c.timestamp)
        c_date = str(getattr(c, "date", "") or "")
        if (prev_date and c_date and c_date != prev_date) or (prev >= 0 and cur >= 0 and cur < prev):
            start = i
        if cur >= 0:
            prev = cur
        if c_date:
            prev_date = c_date
    return start


def compute_vwap_bands(candles: List[Candle]) -> Tuple[List[float], float, float]:
    if not candles:
        return [], 0.0, 12.0
    cum_pv = 0.0
    cum_v = 0.0
    cum_pv2 = 0.0
    vwaps: List[float] = []
    std = 1.0
    prev_mins = -1
    prev_date = ""
    for c in candles:
        cur_mins = _hhmm_to_mins(c.timestamp)
        c_date = str(getattr(c, "date", "") or "")
        if (prev_date and c_date and c_date != prev_date) or (prev_mins >= 0 and 0 <= cur_mins < prev_mins):
            # New trading session -> anchored intraday VWAP resets at 09:15 IST
            cum_pv = cum_v = cum_pv2 = 0.0
        if cur_mins >= 0:
            prev_mins = cur_mins
        if c_date:
            prev_date = c_date
        tp = (c.high + c.low + c.close) / 3.0
        vol = max(c.volume, 1.0)
        cum_pv += tp * vol
        cum_v += vol
        cum_pv2 += tp * tp * vol
        v = cum_pv / cum_v
        vwaps.append(v)
        var = max((cum_pv2 / cum_v) - v * v, 1e-4)
        std = math.sqrt(var)
    return vwaps, vwaps[-1], max(std, 12.0)


def compute_atr(candles: List[Candle], period: int = 14) -> List[float]:
    trs: List[float] = []
    for i, c in enumerate(candles):
        if i == 0:
            trs.append(c.high - c.low)
        else:
            pc = candles[i - 1].close
            trs.append(max(c.high - c.low, abs(c.high - pc), abs(c.low - pc)))
    atrs: List[float] = []
    for i, tr in enumerate(trs):
        if i == 0:
            atrs.append(tr)
        elif i < period:
            atrs.append((atrs[-1] * i + tr) / (i + 1))
        else:
            atrs.append((atrs[-1] * (period - 1) + tr) / period)
    return atrs


def compute_supertrend(
    candles: List[Candle], period: int = 10, multiplier: float = 3.0
) -> Tuple[List[float], List[int]]:
    atrs = compute_atr(candles, period)
    upper_band: List[float] = []
    lower_band: List[float] = []
    st: List[float] = []
    direction: List[int] = []

    for i, c in enumerate(candles):
        hl2 = (c.high + c.low) / 2.0
        basic_u = hl2 + multiplier * atrs[i]
        basic_l = hl2 - multiplier * atrs[i]
        if i == 0:
            upper_band.append(basic_u)
            lower_band.append(basic_l)
            st.append(basic_l)
            direction.append(1)
            continue

        prev_u, prev_l, prev_c = upper_band[i - 1], lower_band[i - 1], candles[i - 1].close
        final_u = basic_u if (basic_u < prev_u or prev_c > prev_u) else prev_u
        final_l = basic_l if (basic_l > prev_l or prev_c < prev_l) else prev_l
        upper_band.append(final_u)
        lower_band.append(final_l)

        if direction[i - 1] == 1:
            if c.close < final_l:
                direction.append(-1)
                st.append(final_u)
            else:
                direction.append(1)
                st.append(final_l)
        else:
            if c.close > final_u:
                direction.append(1)
                st.append(final_l)
            else:
                direction.append(-1)
                st.append(final_u)
    return st, direction


def compute_rsi(closes: List[float], period: int = 14) -> List[float]:
    if len(closes) < 2:
        return [50.0] * len(closes)
    gains = [0.0]
    losses = [0.0]
    for i in range(1, len(closes)):
        diff = closes[i] - closes[i - 1]
        gains.append(max(diff, 0.0))
        losses.append(max(-diff, 0.0))

    avg_g = sum(gains[1 : period + 1]) / max(min(len(gains) - 1, period), 1)
    avg_l = sum(losses[1 : period + 1]) / max(min(len(losses) - 1, period), 1)
    rsis = [50.0] * len(closes)
    for i in range(1, len(closes)):
        if i <= period:
            g = sum(gains[1 : i + 1]) / i
            l = sum(losses[1 : i + 1]) / i
        else:
            avg_g = (avg_g * (period - 1) + gains[i]) / period
            avg_l = (avg_l * (period - 1) + losses[i]) / period
            g, l = avg_g, avg_l
        rsis[i] = 100.0 if l == 0 else 100.0 - (100.0 / (1.0 + g / l))
    return rsis


def compute_adx(candles: List[Candle], period: int = 14) -> Tuple[float, float, float]:
    if len(candles) < period + 2:
        return 20.0, 20.0, 20.0
    trs, plus_dms, minus_dms = [], [], []
    for i in range(1, len(candles)):
        h, l = candles[i].high, candles[i].low
        ph, pl, pc = candles[i - 1].high, candles[i - 1].low, candles[i - 1].close
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
        up, dn = h - ph, pl - l
        plus_dms.append(up if (up > dn and up > 0) else 0.0)
        minus_dms.append(dn if (dn > up and dn > 0) else 0.0)

    tr_s, p_s, m_s = sum(trs[:period]), sum(plus_dms[:period]), sum(minus_dms[:period])
    dxs: List[float] = []
    di_p = di_m = 20.0
    for i in range(period, len(trs)):
        tr_s = tr_s - (tr_s / period) + trs[i]
        p_s = p_s - (p_s / period) + plus_dms[i]
        m_s = m_s - (m_s / period) + minus_dms[i]
        di_p = 100.0 * p_s / max(tr_s, 1e-6)
        di_m = 100.0 * m_s / max(tr_s, 1e-6)
        dxs.append(100.0 * abs(di_p - di_m) / max(di_p + di_m, 1e-6))

    adx = sum(dxs[-period:]) / max(len(dxs[-period:]), 1) if dxs else 20.0
    return adx, di_p, di_m


def resample_htf_candles(candles: List[Candle], group_size: int = 3) -> List[Candle]:
    """Resample intraday candles (e.g., 5m -> 15m via group_size=3) for HTF confirmation."""
    if len(candles) <= group_size:
        return list(candles)
    htf: List[Candle] = []
    for i in range(0, len(candles), group_size):
        chunk = candles[i : i + group_size]
        htf.append(Candle(
            timestamp=chunk[0].timestamp,
            open=chunk[0].open,
            high=max(c.high for c in chunk),
            low=min(c.low for c in chunk),
            close=chunk[-1].close,
            volume=sum(c.volume for c in chunk),
        ))
    return htf


def classify_nse_session(timestamp_hhmm: str) -> Tuple[str, float, bool]:
    """Classify NSE IST timestamp into session liquidity regime.

    Returns (regime_name, threshold_penalty_pts, block_new_entries).
    """
    try:
        hh, mm = map(int, timestamp_hhmm.split(":")[:2])
        mins = hh * 60 + mm
    except Exception:
        return "MORNING_PRIME", 0.0, False

    if mins < 9 * 60 + 25:
        return "OPEN_VOLATILITY", 10.0, False  # Opening 10m IV crush & whip caution
    if mins <= 11 * 60 + 25:
        return "MORNING_PRIME", 0.0, False    # Highest institutional ORB follow-through
    if mins <= 13 * 60 + 15:
        return "MIDDAY_THETA_TRAP", 7.0, False  # Lunch-hour straddle decay trap -> stricter bar
    if mins <= 15 * 60 + 5:
        return "AFTERNOON_GAMMA_PRIME", 0.0, False  # Europe open + expiry short-covering window
    return "CLOSING_CUTOFF", 20.0, True       # After 15:05 IST: block fresh option buys


def detect_liquidity_sweep(candles: List[Candle], pdh: float, pdl: float) -> Tuple[float, str]:
    """Detect institutional stop-hunt / wick-rejection liquidity sweeps on recent 3 bars."""
    if len(candles) < 8:
        return 0.0, "Insufficient bars for sweep analysis."
    recent = candles[-3:]
    prior_lo = min(c.low for c in candles[-15:-3]) if len(candles) >= 15 else min(c.low for c in candles[:-3])
    prior_hi = max(c.high for c in candles[-15:-3]) if len(candles) >= 15 else max(c.high for c in candles[:-3])

    best_score = 0.0
    note = "Clean price action; no active stop-hunt sweep."
    for c in recent:
        rng = max(c.high - c.low, 1.0)
        lower_wick = (min(c.open, c.close) - c.low) / rng
        upper_wick = (c.high - max(c.open, c.close)) / rng

        if (c.low < min(prior_lo, pdl) + 12) and c.close > min(prior_lo, pdl) and lower_wick >= 0.52:
            best_score = max(best_score, 0.85)
            note = "Bullish liquidity sweep below swing/PDL low with strong lower-wick absorption."
        elif (c.high > max(prior_hi, pdh) - 12) and c.close < max(prior_hi, pdh) and upper_wick >= 0.52:
            best_score = min(best_score, -0.85)
            note = "Bearish liquidity sweep above swing/PDH high with upper-wick rejection."
        elif lower_wick >= 0.62 and c.close > c.open:
            best_score = max(best_score, 0.45)
            note = "Demand pin-bar rejection absorbing intraday sellers."
        elif upper_wick >= 0.62 and c.close < c.open:
            best_score = min(best_score, -0.45)
            note = "Supply pin-bar rejection trapping late call buyers."
    return clamp(best_score), note


def compute_max_pain(chain: List[OptionStrikeRow]) -> int:
    best_strike = chain[len(chain) // 2].strike
    min_payout = float("inf")
    for candidate in chain:
        k = candidate.strike
        payout = 0.0
        for row in chain:
            if k > row.strike:
                payout += (k - row.strike) * row.ce_oi
            elif k < row.strike:
                payout += (row.strike - k) * row.pe_oi
        if payout < min_payout:
            min_payout = payout
            best_strike = k
    return best_strike


def compute_realized_volatility(candles: List[Candle], timeframe_min: int = 5) -> float:
    """Compute annualized intraday Realized Volatility (%) via Andersen-Bollerslev RMS + Parkinson H-L.

    Zero-mean realized variance avoids erasing trend drift over short intraday windows,
    and scales 6.25h NSE session variance to 24h VIX parity (1.35x factor).
    """
    if len(candles) < 6:
        return 14.0
    window = candles[-min(20, len(candles)) :]
    bars_per_year = (375.0 / max(timeframe_min, 1)) * 252.0
    nse_overnight_parity = 1.22

    # Zero-mean Realized Variance (Andersen-Bollerslev intraday standard)
    sq_rets: List[float] = []
    for i in range(1, len(window)):
        if window[i - 1].close > 0 and window[i].close > 0:
            r = math.log(window[i].close / window[i - 1].close)
            sq_rets.append(r * r)
    if sq_rets:
        rv_var = sum(sq_rets) / len(sq_rets)
        rms_vol = math.sqrt(max(rv_var, 1e-10) * bars_per_year) * 100.0 * nse_overnight_parity
    else:
        rms_vol = 14.0

    # Parkinson High-Low range volatility (captures intrabar chop & expansion)
    pk_terms = [
        (math.log(max(c.high, c.low + 1e-4) / max(c.low, 1.0))) ** 2
        for c in window
        if c.low > 0
    ]
    pk_var = (sum(pk_terms) / max(len(pk_terms), 1)) / (4.0 * math.log(2.0))
    pk_vol = math.sqrt(max(pk_var, 1e-10) * bars_per_year) * 100.0 * nse_overnight_parity

    blended = 0.45 * rms_vol + 0.55 * pk_vol
    return round(max(6.0, min(48.0, blended)), 2)


def compute_gamma_flip_strike(chain: List[OptionStrikeRow], spot: float) -> int:
    """Locate the Zero-Gamma / Gamma-Flip strike where net dealer GEX changes sign."""
    if not chain:
        return nearest_atm_strike(spot)
    ordered = sorted(chain, key=lambda r: r.strike)
    cum_gex = 0.0
    prev_cum: Optional[float] = None
    prev_k = ordered[0].strike
    best_abs = float("inf")
    best_k = ordered[len(ordered) // 2].strike

    for row in ordered:
        strike_gex = (row.ce_oi * row.ce_gamma - row.pe_oi * row.pe_gamma) * spot * spot * 0.01 / 1e7
        cum_gex += strike_gex
        if prev_cum is not None and (
            (prev_cum <= 0.0 <= cum_gex) or (prev_cum >= 0.0 >= cum_gex)
        ):
            denom = abs(cum_gex - prev_cum)
            frac = abs(prev_cum) / max(denom, 1e-6)
            interp = prev_k + frac * (row.strike - prev_k)
            return int(round(interp / 25.0) * 25)
        if abs(cum_gex) < best_abs:
            best_abs = abs(cum_gex)
            best_k = row.strike
        prev_cum = cum_gex
        prev_k = row.strike
    return best_k


def classify_market_regime(
    dte_days: float,
    vix: float,
    iv_percentile: float,
    adx: float,
    htf_score: float,
) -> Tuple[str, Dict[str, float]]:
    """Classify live NSE regime and return Option-Chain-First dynamic pillar weights summing to 100.0%."""
    if dte_days <= 1.2:
        return "EXPIRY_GAMMA", {
            "Technical": 24.0,
            "Open Interest": 42.0,
            "Options & Vol": 28.0,
            "Fundamental": 6.0,
        }
    if vix >= 19.0 or iv_percentile >= 70.0:
        return "HIGH_VIX_EVENT", {
            "Technical": 24.0,
            "Open Interest": 34.0,
            "Options & Vol": 32.0,
            "Fundamental": 10.0,
        }
    if adx >= 24.0 and abs(htf_score) >= 0.45:
        return "TREND_EXPANSION", {
            "Technical": 30.0,
            "Open Interest": 36.0,
            "Options & Vol": 26.0,
            "Fundamental": 8.0,
        }
    return "BALANCED_INTRADAY", {
        "Technical": 27.0,
        "Open Interest": 38.0,
        "Options & Vol": 26.0,
        "Fundamental": 9.0,
    }


def score_strike_efficiency(
    ltp: float,
    delta: float,
    gamma: float,
    theta: float,
    bid_qty: int,
    ask_qty: int,
    atr_now: float,
    dte_days: float,
    moneyness: str,
) -> Dict[str, float]:
    """Rank ITM / ATM / OTM strike efficiency by Gamma-Theta convexity & 1h breakeven velocity."""
    abs_d = max(abs(delta), 0.12)
    hourly_theta = abs(theta) / 6.25
    expected_1h_spot = max(25.0, atr_now * 2.2)
    expected_1h_gain = abs_d * expected_1h_spot + 0.5 * max(gamma, 0.0) * (expected_1h_spot ** 2)
    convexity_ratio = expected_1h_gain / max(hourly_theta, 0.4)
    breakeven_1h_pts = hourly_theta / abs_d
    theta_burn_pct = (abs(theta) / max(ltp, 1.0)) * 100.0
    liq_ratio = min(1.0, (bid_qty + ask_qty) / 9000.0)

    # Sweet-spot delta bell curve centered at 0.58 (ITM/ATM convexity without deep illiquidity)
    delta_fit = max(0.0, 1.0 - abs(abs_d - 0.58) * 1.9)
    dte_penalty = 24.0 if (dte_days <= 1.5 and moneyness.upper() == "OTM") else 0.0
    efficiency = (
        34.0 * delta_fit
        + 30.0 * min(1.0, convexity_ratio / 5.5)
        + 22.0 * max(0.0, 1.0 - theta_burn_pct / 22.0)
        + 14.0 * liq_ratio
        - dte_penalty
    )
    return {
        "efficiency_score": round(max(1.0, min(99.0, efficiency)), 1),
        "convexity_ratio": round(convexity_ratio, 2),
        "breakeven_1h_pts": round(breakeven_1h_pts, 1),
        "theta_burn_pct": round(theta_burn_pct, 1),
    }


# ---------------------------------------------------------------------------
# 32-Factor Institutional Scanner Evaluation Engine (v4.0)
# ---------------------------------------------------------------------------

def _status_from_score(score: float) -> Literal["BULLISH", "BEARISH", "NEUTRAL"]:
    if score >= 0.20:
        return "BULLISH"
    if score <= -0.20:
        return "BEARISH"
    return "NEUTRAL"


# ---------------------------------------------------------------------------
# Option Chain Flow Helpers (v4.3)
# ---------------------------------------------------------------------------

OC_NEAR_BAND_PTS = 200          # ATM ± 4 strikes for near-money flow
OC_FULL_CONVICTION_CHURN = 0.05  # |ΔOI| >= 5% of near-ATM OI => full-conviction flow
OC_FLOOR_CONVICTION = 0.35       # thin/early-session flows keep 35% of their score
OC_RECENT_FULL_CHURN = 0.015     # 1.5% fresh OI churn in ~15 min => full-conviction velocity
OC_REVERSAL_THRESHOLD = 0.40     # fresh velocity >= 0.40 against the cumulative flow => reversal


def oi_flow_conviction(rows: List[OptionStrikeRow]) -> Tuple[float, float]:
    """Return (conviction_multiplier, churn_ratio) from |ΔOI| relative to standing OI.

    A 70:30 Put/Call ΔOI ratio built on 0.5% churn (09:20 IST / illiquid feed) is noise, while the same ratio on
    25% churn is institutional positioning. Ratio-only factors could not tell the two apart.
    """
    churn = sum(abs(r.ce_chg_oi) + abs(r.pe_chg_oi) for r in rows)
    base = sum(max(r.ce_oi, 0) + max(r.pe_oi, 0) for r in rows)
    if base <= 0:
        return OC_FLOOR_CONVICTION, 0.0
    ratio = churn / base
    conv = OC_FLOOR_CONVICTION + (1.0 - OC_FLOOR_CONVICTION) * min(1.0, ratio / OC_FULL_CONVICTION_CHURN)
    return conv, ratio


def recent_oi_velocity(
    chain: List[OptionStrikeRow],
    prev_chain: Optional[List[OptionStrikeRow]],
    spot: float,
    atm_strike: int,
) -> Tuple[float, float, bool]:
    """Delta- & proximity-weighted FRESH OI flow between the previous chain snapshot and now.

    Returns (velocity_score in [-1, 1], churn_ratio, available). Positive = fresh Put writing / Call covering.
    """
    if not prev_chain:
        return 0.0, 0.0, False
    prev_map = {r.strike: r for r in prev_chain}
    num = den = churn = base = 0.0
    matched = 0
    for r in chain:
        if abs(r.strike - atm_strike) > OC_NEAR_BAND_PTS:
            continue
        p = prev_map.get(r.strike)
        if p is None:
            continue
        matched += 1
        prox = math.exp(-abs(r.strike - spot) / 160.0)
        d_ce = r.ce_oi - p.ce_oi
        d_pe = r.pe_oi - p.pe_oi
        w_ce = max(abs(r.ce_delta), 0.15) * prox
        w_pe = max(abs(r.pe_delta), 0.15) * prox
        num += d_pe * w_pe - d_ce * w_ce
        den += abs(d_pe) * w_pe + abs(d_ce) * w_ce
        churn += abs(d_ce) + abs(d_pe)
        base += max(r.ce_oi, 0) + max(r.pe_oi, 0)
    if matched < 3 or den <= 0 or base <= 0:
        return 0.0, 0.0, matched >= 3 and base > 0
    ratio = churn / base
    conv = min(1.0, ratio / OC_RECENT_FULL_CHURN)
    return clamp((num / den) * 1.5) * conv, ratio, True


def writer_centric_quadrant(chg_oi: int, ltp: float, prev_ltp: float, spot_move: float, is_call: bool) -> float:
    """Classify a strike's (ΔOI, ΔLTP) into an institutional quadrant WITHOUT echoing spot direction.

    Raw price/OI quadrants are a disguised spot echo: on any up-day every Call quadrant (long buildup / short
    covering) AND every Put quadrant (short buildup / long unwinding) reads bullish. Nifty OI is writer-dominated,
    so the OI sign decides polarity; premium is only used to detect *buyer-led* exceptions where the premium moves
    AGAINST what spot implies (genuine demand / forced exits).
    """
    if chg_oi == 0:
        return 0.0
    dp = ltp - prev_ltp
    thr = max(0.5, 0.02 * max(prev_ltp, 0.05))
    # Spot direction that should LIFT this option's premium (+ for Calls on up-moves, + for Puts on down-moves)
    favorable = spot_move if is_call else -spot_move
    if chg_oi > 0:
        if dp > thr and favorable < -10.0:
            q = 0.70     # Buyer-led LONG BUILDUP: premium bid up despite adverse spot
        elif dp < -thr:
            q = -1.0     # Writing confirmed: premium suppressed while OI added
        else:
            q = -0.60    # OI added with premium drifting with spot: writer-likely, buyer-ambiguous
    else:
        if dp < -thr and favorable > 10.0:
            q = -0.60    # LONG UNWINDING: premium dumped despite favourable spot
        elif dp > thr:
            q = 1.0      # SHORT COVERING confirmed: writers buying back
        else:
            q = 0.60     # OI shed quietly: covering-likely
    # q is the option's OWN flow (+ = demand/covering, − = writing/dumping). Call flow maps to market direction
    # as-is; Put flow inverts (Put writing = bullish floor, Put demand/covering = bearish).
    return q if is_call else -q


def nearest_atm_strike(spot: float) -> int:
    """Use the higher strike at an exact midpoint, matching the chart's Math.round."""
    return math.floor(spot / NIFTY_STRIKE_STEP + 0.5) * NIFTY_STRIKE_STEP


def has_quote(row: Optional[OptionStrikeRow], side: str) -> bool:
    """Brokers may use a minimum tick as a placeholder for an absent last price."""
    if row is None or not getattr(row, side + "_has_price"):
        return False
    price = getattr(row, side + "_ltp")
    return isinstance(price, (int, float)) and math.isfinite(price) and price > 0


def option_chain_data_quality(rows: List[OptionStrikeRow]) -> float:
    """Fraction of near-ATM strikes carrying usable ΔOI and ΔLTP data (0..1)."""
    if not rows:
        return 0.0
    priced = [r for r in rows if has_quote(r, "ce") and has_quote(r, "pe")]
    oi_ok = sum(1 for r in priced if r.ce_chg_oi != 0 or r.pe_chg_oi != 0)
    px_ok = sum(1 for r in priced if abs(r.ce_ltp - r.ce_prev_ltp) > 0.01 or abs(r.pe_ltp - r.pe_prev_ltp) > 0.01)
    return 0.5 * (oi_ok / len(rows)) + 0.5 * (px_ok / len(rows))


def evaluate_scanner(
    snapshot: MarketSnapshot,
    strict_v3_gates: bool = True,
    strategy_version: Optional[Literal["v2", "v3", "v4"]] = None,
) -> ScannerOutput:
    ver: Literal["v2", "v3", "v4"] = strategy_version or ("v4" if strict_v3_gates else "v2")
    use_v3_plus = ver in ("v3", "v4")
    use_v4 = ver == "v4"

    candles = snapshot.candles
    closes = [c.close for c in candles]
    vols = [c.volume for c in candles]
    spot = snapshot.spot
    chain = snapshot.option_chain
    if not chain:
        raise ValueError("An option chain is required to evaluate the scanner.")
    # Keep indicator arithmetic finite without treating patched values as quotes.
    for side in ("ce", "pe"):
        chain = [
            row if has_quote(row, side) else replace(row, **{side + "_ltp": 0.0, side + "_has_price": False})
            for row in chain
        ]
    by_strike = {row.strike: row for row in chain}
    entry_block_reason = snapshot.entry_block_reason
    fund = snapshot.fundamentals

    factors: List[FactorResult] = []
    session_start_idx = session_start_index(candles)

    # Shared technical series
    vwaps, vwap_now, vwap_std = compute_vwap_bands(candles)
    ema9 = ema_series(closes, 9)
    ema21 = ema_series(closes, 21)
    ema50 = ema_series(closes, 50)
    ema200 = ema_series(closes, min(200, len(closes)))
    st_vals, st_dirs = compute_supertrend(candles, 10, 3.0)
    rsis = compute_rsi(closes, 14)
    atrs = compute_atr(candles, 14)
    adx, di_plus, di_minus = compute_adx(candles, 14)

    ema12 = ema_series(closes, 12)
    ema26 = ema_series(closes, 26)
    macd_line = [a - b for a, b in zip(ema12, ema26)]
    macd_sig = ema_series(macd_line, 9)
    macd_hist = [m - s for m, s in zip(macd_line, macd_sig)]

    # =========================================================================
    # PILLAR 1: TECHNICAL & MULTI-TIMEFRAME STRUCTURE (10 Factors — 32.0%)
    # =========================================================================

    # 1. VWAP & Std-Dev Bands (4.0%)
    vwap_z = (spot - vwap_now) / max(vwap_std, 1.0)
    vwap_slope = vwap_now - vwaps[max(0, len(vwaps) - 6)]
    if vwap_z > 2.2:
        f1_score = 0.45
        f1_note = "Extended > +2σ above VWAP; trail stops for mean-reversion."
    elif vwap_z < -2.2:
        f1_score = -0.45
        f1_note = "Extended < -2σ below VWAP; oversold snapback risk."
    else:
        f1_score = clamp((vwap_z / 1.4) + (0.25 if vwap_slope > 0 else -0.25))
        f1_note = (
            "Price holding above rising session VWAP (institutional accumulation)."
            if f1_score > 0.2
            else "Price below falling VWAP (institutional supply dominance)."
            if f1_score < -0.2
            else "Price oscillating around VWAP equilibrium."
        )
    factors.append(FactorResult(
        1, "VWAP & ±2σ Bands", "Technical", 4.0, f1_score, f1_score * 4.0,
        f"{spot - vwap_now:+.1f} pts ({vwap_z:+.2f}σ)", f"VWAP {vwap_now:,.1f}",
        _status_from_score(f1_score), f1_note,
    ))

    # 2. EMA Ribbon Alignment 9/21/50/200 (4.0%)
    e9, e21, e50, e200 = ema9[-1], ema21[-1], ema50[-1], ema200[-1]
    f2_score = clamp(
        (0.30 if spot > e9 else -0.30)
        + (0.30 if e9 > e21 else -0.30)
        + (0.25 if e21 > e50 else -0.25)
        + (0.15 if e50 > e200 else -0.15)
    )
    factors.append(FactorResult(
        2, "EMA Ribbon (9/21/50/200)", "Technical", 4.0, f2_score, f2_score * 4.0,
        f"9:{e9:,.0f} / 21:{e21:,.0f} / 50:{e50:,.0f}", "Full Stack",
        _status_from_score(f2_score),
        "Bullish EMA fan expanding upward." if f2_score >= 0.5
        else "Bearish EMA fan stacked downward." if f2_score <= -0.5
        else "Mixed/compressed EMA ribbon.",
    ))

    # 3. SuperTrend (10, 3) Trend Regime (3.0%)
    st_dir, st_val = st_dirs[-1], st_vals[-1]
    dist_atr = (spot - st_val) / max(atrs[-1], 1.0)
    f3_score = clamp(st_dir * min(1.0, 0.55 + abs(dist_atr) * 0.15))
    factors.append(FactorResult(
        3, "SuperTrend (10, 3)", "Technical", 3.0, f3_score, f3_score * 3.0,
        f"{'BULL' if st_dir == 1 else 'BEAR'} @ {st_val:,.1f}", "ATR(10) x 3.0",
        _status_from_score(f3_score),
        f"Spot {spot - st_val:+.1f} pts vs trailing SuperTrend stop.",
    ))

    # 4. RSI (14) Regime & Divergence (3.0%)
    rsi_now = rsis[-1]
    div_adj = 0.0
    if len(closes) >= 12:
        p_chg = closes[-1] - closes[-10]
        r_chg = rsis[-1] - rsis[-10]
        if p_chg < -20 and r_chg > 3.5 and rsi_now < 45:
            div_adj = 0.35
        elif p_chg > 20 and r_chg < -3.5 and rsi_now > 55:
            div_adj = -0.35
    if 55 <= rsi_now <= 74:
        f4_base = 0.85
    elif rsi_now > 74:
        f4_base = 0.45
    elif 50 <= rsi_now < 55:
        f4_base = 0.35
    elif 26 <= rsi_now <= 45:
        f4_base = -0.85
    elif rsi_now < 26:
        f4_base = -0.45
    elif 45 < rsi_now < 50:
        f4_base = -0.35
    else:
        f4_base = 0.0
    f4_score = clamp(f4_base + div_adj)
    factors.append(FactorResult(
        4, "RSI (14) & Divergence", "Technical", 3.0, f4_score, f4_score * 3.0,
        f"{rsi_now:.1f}" + (" (Div)" if div_adj != 0 else ""), "Bull >55 / Bear <45",
        _status_from_score(f4_score),
        "Strong bullish momentum zone." if f4_score > 0.3
        else "Bearish momentum dominance." if f4_score < -0.3
        else "Neutral RSI range / divergence watch.",
    ))

    # 5. MACD (12, 26, 9) Impulse & Histogram Slope (2.5%)
    h_now = macd_hist[-1]
    h_prev = macd_hist[-2] if len(macd_hist) >= 2 else 0.0
    h_slope = h_now - h_prev
    f5_score = clamp((h_now / max(atrs[-1] * 0.25, 1.0)) * 0.65 + (0.35 if h_slope > 0 else -0.35))
    factors.append(FactorResult(
        5, "MACD (12,26,9) Impulse", "Technical", 2.5, f5_score, f5_score * 2.5,
        f"Hist {h_now:+.2f} ({'↑' if h_slope >= 0 else '↓'})", "Zero & Slope",
        _status_from_score(f5_score),
        "Positive MACD histogram accelerating." if f5_score > 0.2
        else "Negative MACD impulse expanding." if f5_score < -0.2
        else "MACD momentum flattening.",
    ))

    # 6. ADX (14) + DI+/DI- Trend Filter (3.5%)
    di_diff = di_plus - di_minus
    if adx < 16:
        f6_score = clamp(di_diff / 60.0) * 0.25
        f6_note = f"ADX {adx:.1f} < 18: Sideways chop zone — option buyers beware."
    else:
        strength = min(1.0, (adx - 14.0) / 22.0)
        f6_score = clamp((di_diff / 18.0) * strength)
        f6_note = f"Trending regime (ADX {adx:.1f}); {'DI+ leads' if di_diff > 0 else 'DI- leads'}."
    factors.append(FactorResult(
        6, "ADX (14) & DI+/DI-", "Technical", 3.5, f6_score, f6_score * 3.5,
        f"ADX {adx:.1f} (+{di_plus:.0f}/-{di_minus:.0f})", "Trend > 18",
        _status_from_score(f6_score), f6_note,
    ))

    # 7. CPR & PDH/PDL Breakout Structure (2.5%)
    pivot = (snapshot.pdh + snapshot.pdl + snapshot.pdc) / 3.0
    bc = (snapshot.pdh + snapshot.pdl) / 2.0
    tc = (pivot - bc) + pivot
    cpr_hi, cpr_lo = max(tc, bc), min(tc, bc)
    if spot > snapshot.pdh:
        f7_score, f7_note = 1.0, f"Breakout above PDH ({snapshot.pdh:,.0f})."
    elif spot < snapshot.pdl:
        f7_score, f7_note = -1.0, f"Breakdown below PDL ({snapshot.pdl:,.0f})."
    elif spot > cpr_hi:
        f7_score, f7_note = 0.60, f"Trading above CPR ({cpr_hi:,.0f}) toward PDH."
    elif spot < cpr_lo:
        f7_score, f7_note = -0.60, f"Trading below CPR ({cpr_lo:,.0f}) toward PDL."
    else:
        f7_score, f7_note = 0.0, "Inside Central Pivot Range (CPR) — balance/chop zone."
    factors.append(FactorResult(
        7, "CPR & PDH/PDL Pivots", "Technical", 2.5, f7_score, f7_score * 2.5,
        f"P:{pivot:,.0f} | PDH:{snapshot.pdh:,.0f}", f"PDL:{snapshot.pdl:,.0f}",
        _status_from_score(f7_score), f7_note,
    ))

    # 8. 15m ORB Breakout & Volume Surge (2.5%)
    orb_bars = candles[session_start_idx: session_start_idx + 3] or candles[-1:]
    orb_hi = max(c.high for c in orb_bars)
    orb_lo = min(c.low for c in orb_bars)
    avg_vol = sum(vols[-20:]) / max(len(vols[-20:]), 1)
    vol_ratio = vols[-1] / max(avg_vol, 1.0)
    vol_mult = min(1.3, 0.75 + 0.35 * vol_ratio)
    if spot > orb_hi:
        f8_score, f8_note = clamp(0.75 * vol_mult), f"Above ORB High ({orb_hi:,.0f}) on {vol_ratio:.2f}x vol."
    elif spot < orb_lo:
        f8_score, f8_note = clamp(-0.75 * vol_mult), f"Below ORB Low ({orb_lo:,.0f}) on {vol_ratio:.2f}x vol."
    else:
        f8_score, f8_note = 0.0, f"Inside Opening Range ({orb_lo:,.0f}–{orb_hi:,.0f}); Vol {vol_ratio:.2f}x."
    factors.append(FactorResult(
        8, "ORB Breakout & Vol Surge", "Technical", 2.5, f8_score, f8_score * 2.5,
        f"Vol {vol_ratio:.2f}x | ORB {orb_hi:,.0f}/{orb_lo:,.0f}", "Breakout + >1.3x Vol",
        _status_from_score(f8_score), f8_note,
    ))

    # 9. Trend and structure over three chart bars.
    htf_minutes = snapshot.timeframe_min * (3 if len(candles) > 3 else 1)
    htf_candles = resample_htf_candles(candles, group_size=3)
    htf_closes = [c.close for c in htf_candles]
    htf_e9 = ema_series(htf_closes, 9)[-1]
    htf_e21 = ema_series(htf_closes, 21)[-1]
    _, htf_st_dirs = compute_supertrend(htf_candles, min(7, max(2, len(htf_candles) - 1)), 2.5)
    htf_st_dir = htf_st_dirs[-1]
    htf_struct = 0.0
    if len(htf_candles) >= 4:
        hh_hl = htf_candles[-1].high >= htf_candles[-3].high and htf_candles[-1].low >= htf_candles[-3].low
        lh_ll = htf_candles[-1].high <= htf_candles[-3].high and htf_candles[-1].low <= htf_candles[-3].low
        htf_struct = 0.25 if hh_hl else (-0.25 if lh_ll else 0.0)
    f9_score = clamp((0.40 if htf_e9 > htf_e21 else -0.40) + 0.35 * htf_st_dir + htf_struct)
    htf_bias = "BULLISH" if f9_score >= 0.25 else ("BEARISH" if f9_score <= -0.25 else "NEUTRAL")
    factors.append(FactorResult(
        9, f"HTF ({htf_minutes}m) Trend Alignment", "Technical", 4.0, f9_score, f9_score * 4.0,
        f"{htf_minutes}m {htf_bias} (E9:{htf_e9:,.0f}/E21:{htf_e21:,.0f})", "HTF Gate Filter",
        _status_from_score(f9_score),
        f"{htf_minutes}m structure is {htf_bias.lower()} — filters counter-trend traps.",
    ))

    # 10. NEW — Institutional Liquidity Sweep & Wick Rejection (3.0%)
    f10_score, f10_note = detect_liquidity_sweep(candles, snapshot.pdh, snapshot.pdl)
    factors.append(FactorResult(
        10, "Liquidity Sweep & Rejection", "Technical", 3.0, f10_score, f10_score * 3.0,
        "BULL SWEEP" if f10_score > 0.2 else ("BEAR SWEEP" if f10_score < -0.2 else "NO SWEEP"),
        "Stop-Hunt Trap",
        _status_from_score(f10_score), f10_note,
    ))

    # =========================================================================
    # PILLAR 2: OPTION CHAIN OPEN INTEREST & INSTITUTIONAL BUILDUP (7 Factors)
    # =========================================================================

    total_ce_oi = sum(r.ce_oi for r in chain)
    total_pe_oi = sum(r.pe_oi for r in chain)
    pcr_total = total_pe_oi / max(total_ce_oi, 1)

    total_ce_chg = sum(r.ce_chg_oi for r in chain)
    total_pe_chg = sum(r.pe_chg_oi for r in chain)
    if total_ce_chg > 0 and total_pe_chg > 0:
        pcr_intraday = total_pe_chg / max(total_ce_chg, 1)
    elif total_pe_chg > 0 and total_ce_chg <= 0:
        pcr_intraday = 2.0
    elif total_ce_chg > 0 and total_pe_chg <= 0:
        pcr_intraday = 0.35
    elif total_pe_chg > total_ce_chg:
        pcr_intraday = 1.45
    elif total_ce_chg > total_pe_chg:
        pcr_intraday = 0.60
    else:
        pcr_intraday = 1.0

    # Continuous signed intraday ΔOI flow (no contrarian inversion on strong unwinding!)
    intra_oi_flow = (total_pe_chg - total_ce_chg) / max(abs(total_pe_chg) + abs(total_ce_chg), 1)
    if total_pe_chg > 0 and total_ce_chg < 0:
        # Put writing + Call unwinding = strongest bullish short-covering flow
        intra_pcr_score = clamp(intra_oi_flow * 1.35 + 0.25)
    elif total_ce_chg > 0 and total_pe_chg < 0:
        # Call writing + Put unwinding = strongest bearish breakdown flow
        intra_pcr_score = clamp(intra_oi_flow * 1.35 - 0.25)
    else:
        intra_pcr_score = clamp(intra_oi_flow * 1.55)
    tot_pcr_score = clamp((pcr_total - 0.98) / 0.42)
    chain_conv, chain_churn = oi_flow_conviction(chain)

    # 11. PCR Total OI & Intraday ΔOI (6.5% base — 72% conviction-scaled intraday ΔOI flow, 28% total OI)
    f11_score = clamp(0.28 * tot_pcr_score + 0.72 * intra_pcr_score * chain_conv)
    factors.append(FactorResult(
        11, "PCR (Total OI & ΔOI)", "Open Interest", 6.5, f11_score, f11_score * 6.5,
        f"Tot {pcr_total:.2f} | ΔOI {pcr_intraday:.2f}", "ΔOI Flow Priority",
        _status_from_score(f11_score),
        "Put writing + Call unwinding dominating intraday chain." if f11_score > 0.35
        else "Call writing + Put unwinding capping rallies." if f11_score < -0.35
        else "Put writers edging ahead." if f11_score > 0.15
        else "Call writers edging ahead." if f11_score < -0.15
        else "Balanced Call/Put OI positioning.",
    ))

    # 12. Delta-Weighted Near-ATM ΔOI Differential (6.5% base)
    atm_strike = nearest_atm_strike(spot)
    exact_atm = by_strike.get(atm_strike)
    atm_ok = has_quote(exact_atm, "ce") and has_quote(exact_atm, "pe")
    if use_v4 and not atm_ok and not entry_block_reason:
        entry_block_reason = f"Missing ATM quote. Both {atm_strike} CE and PE prices are required."
    # Include gaps in the denominator. A single quoted strike is not a complete chain.
    near_grid = [by_strike.get(atm_strike + i * NIFTY_STRIKE_STEP) for i in range(-4, 5)]
    near_rows = [row for row in near_grid if row is not None] or chain
    priced_pairs = sum(has_quote(row, "ce") and has_quote(row, "pe") for row in near_grid)
    near_pe_chg = sum(r.pe_chg_oi for r in near_rows)
    near_ce_chg = sum(r.ce_chg_oi for r in near_rows)
    net_near_oi = near_pe_chg - near_ce_chg
    w_near_pe = sum(r.pe_chg_oi * max(abs(r.pe_delta), 0.15) for r in near_rows)
    w_near_ce = sum(r.ce_chg_oi * max(abs(r.ce_delta), 0.15) for r in near_rows)
    w_near_denom = max(
        sum(abs(r.pe_chg_oi) * max(abs(r.pe_delta), 0.15) + abs(r.ce_chg_oi) * max(abs(r.ce_delta), 0.15) for r in near_rows),
        1.0,
    )
    f12_raw = clamp(((w_near_pe - w_near_ce) / w_near_denom) * 1.65)
    near_conv, near_churn = oi_flow_conviction(near_rows)
    f12_score = clamp(f12_raw * near_conv)
    # Fresh OI velocity (last ~15 min) — used as a reversal veto & confidence input, not double-counted in score
    oc_recent, oc_recent_churn, oc_recent_avail = recent_oi_velocity(
        chain, snapshot.option_chain_prev, spot, atm_strike,
    )
    factors.append(FactorResult(
        12, "Near-ATM ΔOI Differential", "Open Interest", 6.5, f12_score, f12_score * 6.5,
        f"Net {net_near_oi / 1e5:+.2f}L (PE−CE)" + (f" | 15m {oc_recent * 100:+.0f}" if oc_recent_avail else ""),
        f"Delta-Wt ATM ±4 | Churn {near_churn * 100:.1f}%",
        _status_from_score(f12_score),
        "Delta-weighted Put writing near ATM building institutional floor." if f12_score > 0.2
        else "Delta-weighted Call writing near ATM creating supply wall." if f12_score < -0.2
        else "Straddle writing equilibrium around ATM.",
    ))

    # 13. OI Support/Resistance Walls & Wall-Defense Asymmetry (6.0% base)
    ce_wall_candidates = [r for r in chain if r.strike >= atm_strike - 50] or chain
    pe_wall_candidates = [r for r in chain if r.strike <= atm_strike + 50] or chain
    max_ce_row = max(ce_wall_candidates, key=lambda r: r.ce_oi)
    max_pe_row = max(pe_wall_candidates, key=lambda r: r.pe_oi)
    if spot >= max_ce_row.strike - 45 and max_ce_row.ce_chg_oi < 0:
        f13_score, f13_note = 1.0, f"SHORT-COVERING SQUEEZE! Call OI unwinding at {max_ce_row.strike} resistance wall."
    elif spot <= max_pe_row.strike + 45 and max_pe_row.pe_chg_oi < 0:
        f13_score, f13_note = -1.0, f"PUT-FLOOR BREAKDOWN! Put OI unwinding at {max_pe_row.strike} support wall."
    elif spot >= max_ce_row.strike - 45 and max_ce_row.ce_chg_oi > 0:
        f13_score, f13_note = -0.70, f"Spot stalling into defended Call resistance wall {max_ce_row.strike} (+{max_ce_row.ce_chg_oi / 1e5:.1f}L)."
    elif spot <= max_pe_row.strike + 45 and max_pe_row.pe_chg_oi > 0:
        f13_score, f13_note = 0.70, f"Spot holding defended Put support floor {max_pe_row.strike} (+{max_pe_row.pe_chg_oi / 1e5:.1f}L)."
    else:
        wall_flow = (max_pe_row.pe_chg_oi - max_ce_row.ce_chg_oi) / max(
            abs(max_pe_row.pe_chg_oi) + abs(max_ce_row.ce_chg_oi), 1
        )
        f13_score = clamp(wall_flow * 0.85)
        f13_note = f"Inside OI corridor {max_pe_row.strike} (Sup) – {max_ce_row.strike} (Res); wall flow {wall_flow:+.2f}."
    # Wall unwinding/defense on negligible churn is noise, not a squeeze trigger
    f13_score = clamp(f13_score * near_conv)
    factors.append(FactorResult(
        13, "OI Walls & Squeeze Trigger", "Open Interest", 6.0, f13_score, f13_score * 6.0,
        f"S:{max_pe_row.strike} | R:{max_ce_row.strike}", "Wall Defense/Unwind",
        _status_from_score(f13_score), f13_note,
    ))

    # 14. Nifty Futures Price-OI Buildup & Basis (3.5% base)
    day_chg = spot - snapshot.prev_close
    basis = snapshot.futures_price - spot
    fut_oi_chg = snapshot.futures_oi_chg_pct
    if day_chg > 15 and fut_oi_chg > 0.5:
        buildup, f14_base = "Long Buildup", 0.85
    elif day_chg > 15 and fut_oi_chg < -0.5:
        buildup, f14_base = "Short Covering", 0.60
    elif day_chg < -15 and fut_oi_chg > 0.5:
        buildup, f14_base = "Short Buildup", -0.85
    elif day_chg < -15 and fut_oi_chg < -0.5:
        buildup, f14_base = "Long Unwinding", -0.60
    else:
        buildup, f14_base = "Neutral Roll", clamp(day_chg / 95.0) * 0.5
    independent_futures = not use_v4 or snapshot.futures_source in ("simulated", "quoted")
    f14_score = clamp(f14_base + (0.15 if basis > 25 else (-0.15 if basis < -5 else 0.0)))
    if not independent_futures:
        f14_score = 0.0
    factors.append(FactorResult(
        14, "Futures OI Buildup & Basis", "Open Interest", 3.5, f14_score, f14_score * 3.5,
        f"{buildup} | Basis {basis:+.1f}" if independent_futures else "No futures quote",
        f"Fut ΔOI {fut_oi_chg:+.1f}%" if independent_futures else "Unscored",
        _status_from_score(f14_score), f"Futures at {basis:+.1f} pts to spot ({buildup})."
        if independent_futures else "An implied or estimated price cannot confirm futures activity.",
    ))

    # 15. Max Pain Gravity & Expiry Pinning (2.5% base — active mainly near expiry & low ADX)
    max_pain = compute_max_pain(chain)
    mp_diff = max_pain - spot
    if snapshot.dte_days <= 1.2 and adx < 22.0:
        expiry_weight = 1.0
    elif snapshot.dte_days <= 2.0 and adx < 24.0:
        expiry_weight = 0.45
    else:
        expiry_weight = 0.20
    f15_score = clamp((mp_diff / 140.0) * expiry_weight)
    factors.append(FactorResult(
        15, "Max Pain Gravity", "Open Interest", 2.5, f15_score, f15_score * 2.5,
        f"{max_pain:,} ({mp_diff:+.0f} pts)", f"DTE {snapshot.dte_days:.1f}d",
        _status_from_score(f15_score),
        f"Spot {'below' if mp_diff > 0 else 'above'} Max Pain {max_pain:,} (pin weight {int(expiry_weight * 100)}%).",
    ))

    # 16. Writer-Centric 4-Quadrant Option Chain Buildup & OI Migration (5.5% base)
    # OI sign sets polarity (Nifty OI is writer-dominated); premium only flags buyer-led exceptions that move
    # AGAINST spot. Raw (ΔOI, ΔLTP) quadrants read 100% bullish on any up-day, i.e. they merely echoed spot.
    quad_num = 0.0
    quad_den = 0.0
    quad_rows = [r for r in chain if abs(r.strike - atm_strike) <= 250] or chain
    for r in quad_rows:
        prox = math.exp(-abs(r.strike - spot) / 160.0)
        if r.ce_chg_oi != 0:
            w_ce = prox * abs(r.ce_chg_oi)
            quad_num += writer_centric_quadrant(r.ce_chg_oi, r.ce_ltp, r.ce_prev_ltp, day_chg, True) * w_ce
            quad_den += w_ce
        if r.pe_chg_oi != 0:
            w_pe = prox * abs(r.pe_chg_oi)
            quad_num += writer_centric_quadrant(r.pe_chg_oi, r.pe_ltp, r.pe_prev_ltp, day_chg, False) * w_pe
            quad_den += w_pe
    oc_quad_score = clamp(quad_num / max(quad_den, 1.0)) * near_conv if quad_den > 0 else 0.0
    if abs(snapshot.oi_shift_score) > 0.01:
        f16_score = clamp(0.75 * oc_quad_score + 0.25 * clamp(snapshot.oi_shift_score))
    else:
        f16_score = oc_quad_score
    factors.append(FactorResult(
        16, "Option Chain 4Q Buildup & Shift", "Open Interest", 5.5, f16_score, f16_score * 5.5,
        f"{f16_score * 100:+.0f} idx (4Q {oc_quad_score * 100:+.0f})", "Writer-Centric ΔOI×ΔLTP",
        _status_from_score(f16_score),
        "Put writing + Call short-covering dominating near-ATM chain." if f16_score > 0.25
        else "Call writing + Put unwinding dominating near-ATM chain." if f16_score < -0.25
        else "Mixed / two-sided option chain buildup.",
    ))

    # =========================================================================
    # PILLAR 3: CALL/PUT OPTION PRICING, VOL, GREEKS & TIMING (10 Factors)
    # =========================================================================

    atm_row = exact_atm or min(chain, key=lambda r: abs(r.strike - atm_strike))
    atm_straddle = atm_row.ce_ltp + atm_row.pe_ltp if atm_ok else 0.0
    vix = snapshot.india_vix
    vix_chg = snapshot.india_vix_chg_pct
    spot_dir = 1.0 if spot >= vwap_now else -1.0
    atr_now = max(atrs[-1], 15.0)
    t_years = max(snapshot.dte_days, 0.15) / 365.0
    atm_iv = (atm_row.ce_iv + atm_row.pe_iv) / 2.0

    # Pre-compute pure option-chain directional factors (#20, #22, #31) so regime/vol multipliers
    # anchor to REAL Option Chain flow instead of double-counting Spot VWAP 6 times!
    # 20. Multi-Strike CE vs PE Premium Momentum & Depth (4.0% base)
    itm_ce_row = min(chain, key=lambda r: abs(r.strike - (atm_strike - NIFTY_STRIKE_STEP)))
    itm_pe_row = min(chain, key=lambda r: abs(r.strike - (atm_strike + NIFTY_STRIKE_STEP)))
    if use_v4:
        if itm_ce_row.strike != atm_strike - NIFTY_STRIKE_STEP or not has_quote(itm_ce_row, "ce"):
            itm_ce_row = atm_row
        if itm_pe_row.strike != atm_strike + NIFTY_STRIKE_STEP or not has_quote(itm_pe_row, "pe"):
            itm_pe_row = atm_row
    ce_ret = 0.65 * ((atm_row.ce_ltp - atm_row.ce_prev_ltp) / max(atm_row.ce_prev_ltp, 1.0)) + 0.35 * (
        (itm_ce_row.ce_ltp - itm_ce_row.ce_prev_ltp) / max(itm_ce_row.ce_prev_ltp, 1.0)
    )
    pe_ret = 0.65 * ((atm_row.pe_ltp - atm_row.pe_prev_ltp) / max(atm_row.pe_prev_ltp, 1.0)) + 0.35 * (
        (itm_pe_row.pe_ltp - itm_pe_row.pe_prev_ltp) / max(itm_pe_row.pe_prev_ltp, 1.0)
    )
    ce_obi = (atm_row.ce_bid_qty - atm_row.ce_ask_qty) / max(atm_row.ce_bid_qty + atm_row.ce_ask_qty, 1)
    pe_obi = (atm_row.pe_bid_qty - atm_row.pe_ask_qty) / max(atm_row.pe_bid_qty + atm_row.pe_ask_qty, 1)
    prem_mom = clamp((ce_ret - pe_ret) * 4.2)
    obi_adj = clamp((ce_obi - pe_obi) * 0.25)
    # Depth imbalance confirms momentum but never flips sign against a strong CE/PE premium move
    f20_score = clamp(prem_mom + (obi_adj if (prem_mom * obi_adj >= 0 or abs(prem_mom) < 0.25) else 0.0))

    # 31. Option-implied basis and gap to quoted futures (3.5% base)
    synthetic_spot = atm_strike + atm_row.ce_ltp - atm_row.pe_ltp
    synthetic_basis = round(synthetic_spot - spot, 1)
    fair_carry = spot * (math.exp(RISK_FREE_RATE * t_years) - 1.0)
    excess_synth = synthetic_basis - fair_carry
    parity_arb_spread = round(synthetic_spot - snapshot.futures_price, 1)
    futures_gap = (parity_arb_spread / 18.0) * 0.40 if independent_futures else 0.0
    f31_score = clamp((excess_synth / 22.0) * 0.60 + futures_gap) if atm_ok else 0.0

    # 22. Delta-Adjusted Option Alpha & IV-Crush Trap Detector (4.5% base)
    straddle_chg_pct = ((atm_straddle - snapshot.straddle_vwap) / max(snapshot.straddle_vwap, 1.0)) * 100.0
    ce_actual_chg = atm_row.ce_ltp - atm_row.ce_prev_ltp
    pe_actual_chg = atm_row.pe_ltp - atm_row.pe_prev_ltp
    spot_ref_move = spot - snapshot.prev_close
    ce_expected = atm_row.ce_delta * spot_ref_move * 0.35
    pe_expected = atm_row.pe_delta * spot_ref_move * 0.35
    ce_alpha = ce_actual_chg - ce_expected
    pe_alpha = pe_actual_chg - pe_expected
    both_bleeding = (ce_actual_chg < -4.0 and pe_actual_chg < -4.0 and straddle_chg_pct < -3.0)
    iv_crush_trap = both_bleeding or (spot_dir > 0 and ce_actual_chg < -4.0 and straddle_chg_pct < -3.0) or (
        spot_dir < 0 and pe_actual_chg < -4.0 and straddle_chg_pct < -3.0
    )
    if iv_crush_trap:
        f22_score = 0.0
        f22_note = "IV-CRUSH TRAP! Option premiums bleeding despite spot move — avoid naked buying."
    else:
        f22_score = clamp((ce_alpha - pe_alpha) / max(atm_straddle * 0.12, 12.0))
        f22_note = (
            f"Positive CE premium alpha ({ce_alpha:+.1f}₹) — genuine Call buying demand."
            if f22_score > 0.2
            else f"Positive PE premium alpha ({pe_alpha:+.1f}₹) — genuine Put buying demand."
            if f22_score < -0.2
            else "Option premiums tracking fair Black-Scholes Delta."
        )

    # Pure Option-Chain Directional Consensus (drives Options & Vol regime/convexity polarity!)
    oc_flow_bias = (
        0.20 * f11_score
        + 0.24 * f12_score
        + 0.14 * f13_score
        + 0.18 * f16_score
        + 0.12 * f20_score
        + 0.06 * f22_score
        + 0.06 * f31_score
    )
    if not use_v4:
        opt_eff_dir = spot_dir
    elif abs(oc_flow_bias) < 0.12:
        opt_eff_dir = 0.0
    elif oc_flow_bias * spot_dir > 0:
        opt_eff_dir = 1.0 if oc_flow_bias > 0 else -1.0
    elif abs(oc_flow_bias) >= 0.35:
        opt_eff_dir = 0.45 if oc_flow_bias > 0 else -0.45
    else:
        opt_eff_dir = 0.0

    # Option Chain Confidence (0–100) — how trustworthy is the option chain read right now?
    oc_dir = 1.0 if oc_flow_bias > 0.05 else (-1.0 if oc_flow_bias < -0.05 else 0.0)
    oc_core = (f11_score, f12_score, f13_score, f16_score, f20_score)
    oc_agreement = (sum(1 for s in oc_core if s * oc_dir > 0.10) / len(oc_core)) if oc_dir != 0 else 0.0
    oc_strength = min(1.0, abs(oc_flow_bias) / 0.45)
    oc_data_quality = option_chain_data_quality(near_rows) if atm_ok else 0.0
    if use_v4:
        oc_data_quality *= len(near_rows) / len(near_grid)
    if oc_recent_avail:
        recent_term = 1.0 if oc_recent * oc_dir > 0.10 else (0.0 if oc_recent * oc_dir < -0.10 else 0.5)
    else:
        recent_term = 0.5
    oc_confidence = round(100.0 * oc_data_quality * (
        0.35 * oc_agreement + 0.30 * oc_strength + 0.20 * near_conv + 0.15 * recent_term
    ), 1)
    # Fresh writers turning against the cumulative (since 09:15) option chain picture = flow reversal
    oc_flow_reversal = bool(
        oc_recent_avail and abs(oc_recent) >= OC_REVERSAL_THRESHOLD and oc_recent * oc_flow_bias < 0
    )

    # 17. India VIX Regime & Price-VIX Divergence (3.0% base)
    if day_chg > 0 and vix_chg <= 0.5:
        f17_score, f17_note = 0.70, "Spot rising with stable/cooling VIX — durable bull trend."
    elif day_chg < 0 and vix_chg > 2.5:
        f17_score, f17_note = -0.90, "Falling spot + spiking VIX — high-velocity PE acceleration."
    elif day_chg < 0 and vix_chg < -1.5:
        f17_score, f17_note = -0.25, "Spot down while VIX falls — muted fear, watch PE Vega crush."
    elif day_chg > 0 and vix_chg > 3.0:
        f17_score, f17_note = 0.25, "Spot & VIX both surging — event volatility / short squeeze."
    else:
        f17_score, f17_note = clamp(-vix_chg / 5.0), f"India VIX at {vix:.2f} ({vix_chg:+.2f}%)."
    factors.append(FactorResult(
        17, "India VIX & Divergence", "Options & Vol", 3.0, f17_score, f17_score * 3.0,
        f"VIX {vix:.2f} ({vix_chg:+.2f}%)", "Normal 12–18",
        _status_from_score(f17_score), f17_note,
    ))

    # 18. 25Δ IV Skew & IV Percentile (3.5% base)
    otm_pe = next((r for r in chain if r.strike == atm_strike - 150), chain[0])
    otm_ce = next((r for r in chain if r.strike == atm_strike + 150), chain[-1])
    iv_skew = otm_pe.pe_iv - otm_ce.ce_iv
    if iv_skew > 2.6:
        f18_score, f18_note = -0.75, f"Steep Put skew (+{iv_skew:.2f}%); institutional downside hedging."
    elif iv_skew < 0.3:
        f18_score, f18_note = 0.75, f"Flat/inverted Call skew ({iv_skew:+.2f}%); upside Call chasing."
    else:
        f18_score = clamp((1.3 - iv_skew) / 1.5)
        f18_note = f"Balanced IV skew ({iv_skew:+.2f}%), IVP {snapshot.iv_percentile:.0f}%."
    factors.append(FactorResult(
        18, "25Δ IV Skew & IV Percentile", "Options & Vol", 3.5, f18_score, f18_score * 3.5,
        f"Skew {iv_skew:+.2f}% | IVP {snapshot.iv_percentile:.0f}%", "Normal +1 to +2%",
        _status_from_score(f18_score), f18_note,
    ))

    # 19. ATM Straddle Expansion / Theta Crush (3.5% base — polarity anchored to Option Chain consensus)
    if straddle_chg_pct > 2.5:
        f19_score = clamp(opt_eff_dir * min(1.0, straddle_chg_pct / 6.0))
        f19_note = (
            f"Straddle expanding ({straddle_chg_pct:+.1f}% vs VWAP) — confirms option-chain breakout."
            if abs(opt_eff_dir) > 0
            else f"Straddle expanding ({straddle_chg_pct:+.1f}%), awaiting Spot/Option-Chain alignment."
        )
    elif straddle_chg_pct < -4.0:
        f19_score = 0.0
        f19_note = f"Straddle melting ({straddle_chg_pct:+.1f}%) — option sellers pinning range."
    else:
        f19_score = clamp(opt_eff_dir * 0.25)
        f19_note = f"ATM Straddle ₹{atm_straddle:.1f} vs VWAP ₹{snapshot.straddle_vwap:.1f}."
    factors.append(FactorResult(
        19, "ATM Straddle Expansion/Decay", "Options & Vol", 3.5, f19_score, f19_score * 3.5,
        f"₹{atm_straddle:.1f} ({straddle_chg_pct:+.1f}%)", "Expansion > +2.5%",
        _status_from_score(f19_score), f19_note,
    ))

    factors.append(FactorResult(
        20, "CE vs PE Premium & Depth", "Options & Vol", 4.0, f20_score, f20_score * 4.0,
        f"CE {ce_ret * 100:+.1f}% | PE {pe_ret * 100:+.1f}%", "ATM+ITM LTP",
        _status_from_score(f20_score),
        "Call premiums outperforming Puts with bid absorption." if f20_score > 0.2
        else "Put premiums surging over Calls on aggressive demand." if f20_score < -0.2
        else "Symmetric option premium action.",
    ))

    # 21. Net Dealer Gamma Exposure (GEX) & Theta Filter (3.0% base)
    net_gex_raw = sum((r.ce_oi * r.ce_gamma - r.pe_oi * r.pe_gamma) for r in chain) * spot * spot * 0.01
    net_gex_cr = net_gex_raw / 1e7
    if net_gex_cr < -120:
        f21_score, f21_note = clamp(opt_eff_dir * 0.85), f"Negative GEX (₹{net_gex_cr:,.0f} Cr): Dealer hedging amplifies trend."
    elif net_gex_cr > 150:
        f21_score, f21_note = 0.0, f"Positive GEX (+₹{net_gex_cr:,.0f} Cr): Dealer pinning suppresses breakouts."
    else:
        f21_score, f21_note = clamp(opt_eff_dir * 0.45), f"Neutral GEX (₹{net_gex_cr:+,.0f} Cr); ATM Θ ₹{atm_row.ce_theta:.1f}/d."
    factors.append(FactorResult(
        21, "Net Gamma Exposure (GEX)", "Options & Vol", 3.0, f21_score, f21_score * 3.0,
        f"₹{net_gex_cr:+,.0f} Cr | Θ {atm_row.ce_theta:.1f}", "Neg GEX = Expansion",
        _status_from_score(f21_score), f21_note,
    ))

    factors.append(FactorResult(
        22, "Option Alpha & IV-Crush Trap", "Options & Vol", 4.5, f22_score, f22_score * 4.5,
        "TRAP ALERT" if iv_crush_trap else f"CE {ce_alpha:+.1f} / PE {pe_alpha:+.1f}", "No IV Crush",
        _status_from_score(f22_score), f22_note,
    ))

    # 23. ATM premium vs reference & NSE session timing Regime (3.5% base)
    last_ts = candles[-1].timestamp if candles else "10:15"
    session_regime, session_penalty, session_cutoff = classify_nse_session(last_ts)
    premium_direction = opt_eff_dir if abs(opt_eff_dir) > 0 else (1.0 if oc_flow_bias >= 0 else -1.0)
    ce_premium_ok = atm_ok and atm_row.ce_prev_ltp > 0 and atm_row.ce_ltp >= atm_row.ce_prev_ltp * 0.985
    pe_premium_ok = atm_ok and atm_row.pe_prev_ltp > 0 and atm_row.pe_ltp >= atm_row.pe_prev_ltp * 0.985
    active_premium_ok = ce_premium_ok if premium_direction > 0 else pe_premium_ok
    if session_cutoff:
        f23_score = 0.0
        f23_note = f"{last_ts} IST CLOSING CUTOFF — avoid fresh intraday option entries."
    elif not active_premium_ok or abs(opt_eff_dir) == 0:
        f23_score = 0.0
        f23_note = (
            "ATM premium below 98.5% of its reference price or quote missing."
            if not active_premium_ok
            else f"Spot vs Option-Chain divergence in {session_regime.replace('_', ' ').title()}; wait for alignment."
        )
    else:
        sess_mult = 0.55 if session_regime in ("MIDDAY_THETA_TRAP", "OPEN_VOLATILITY") else 0.90
        f23_score = clamp(opt_eff_dir * sess_mult)
        f23_note = f"ATM premium holds at least 98.5% of its reference price in {session_regime.replace('_', ' ').title()} ({last_ts} IST)."
    factors.append(FactorResult(
        23, "ATM premium vs reference & session", "Options & Vol", 3.5, f23_score, f23_score * 3.5,
        f"{session_regime.split('_')[0]} | {'HOLDING' if active_premium_ok else 'WEAK / N/A'}",
        f"{last_ts} IST",
        _status_from_score(f23_score), f23_note,
    ))

    # =========================================================================
    # PILLAR 4: FUNDAMENTAL, INSTITUTIONAL FLOW & MACRO BREADTH (5 Factors)
    # =========================================================================

    # 24. FII / DII Cash & FII Index Futures Long-Short % (4.5%)
    net_inst = fund.fii_cash_cr + 0.65 * fund.dii_cash_cr
    f24_score = clamp(0.55 * clamp(net_inst / 4000.0) + 0.45 * clamp((fund.fii_fut_long_pct - 50.0) / 20.0))
    factors.append(FactorResult(
        24, "FII/DII Flows & FII Fut L/S", "Fundamental", 4.5, f24_score, f24_score * 4.5,
        f"FII {fund.fii_cash_cr:+,.0f}Cr | L/S {fund.fii_fut_long_pct:.0f}%", "L/S >52% Bull",
        _status_from_score(f24_score),
        f"DII {fund.dii_cash_cr:+,.0f}Cr; net institutional bias {'risk-on' if f24_score > 0.15 else 'distributive' if f24_score < -0.15 else 'mixed'}.",
    ))

    # 25. Top-10 Heavyweights & Bank Nifty Confluence (4.0%)
    w_sum = sum(c.weight * c.chg_pct for c in fund.constituents)
    w_tot = max(sum(c.weight for c in fund.constituents), 1.0)
    top10_avg = w_sum / w_tot
    f25_score = clamp(0.60 * clamp(top10_avg / 1.1) + 0.40 * clamp(fund.bank_nifty_chg_pct / 1.2))
    factors.append(FactorResult(
        25, "Heavyweights & Bank Nifty", "Fundamental", 4.0, f25_score, f25_score * 4.0,
        f"Top10 {top10_avg:+.2f}% | BNF {fund.bank_nifty_chg_pct:+.2f}%", "53% Nifty Wt",
        _status_from_score(f25_score),
        "HDFC/ICICI/RIL & Bank Nifty confirming thrust." if f25_score > 0.2
        else "Heavyweight financials dragging Nifty lower." if f25_score < -0.2
        else "Mixed heavyweight rotation.",
    ))

    # 26. Nifty 50 Advance/Decline Breadth (2.5%)
    ad_ratio = (fund.advances - fund.declines) / max(fund.advances + fund.declines, 1)
    f26_score = clamp(ad_ratio * 1.4)
    factors.append(FactorResult(
        26, "Nifty 50 Market Breadth (A/D)", "Fundamental", 2.5, f26_score, f26_score * 2.5,
        f"{fund.advances} Adv / {fund.declines} Dec", ">32 Adv Broad",
        _status_from_score(f26_score),
        "Broad constituent rally." if f26_score > 0.25 else "Widespread selling." if f26_score < -0.25 else "Split breadth.",
    ))

    # 27. Macro Cross-Assets (USD/INR, Brent, 10Y G-Sec, GIFT Nifty) (2.5%)
    f27_score = clamp(
        0.30 * clamp(-fund.usd_inr_chg_pct / 0.8)
        + 0.30 * clamp(-fund.brent_chg_pct / 2.8)
        + 0.25 * clamp(fund.gift_nifty_gap_pct / 0.8)
        + 0.15 * clamp((7.0 - fund.india_10y_yield) / 0.7)
    )
    factors.append(FactorResult(
        27, "Macro (USD/INR, Brent, 10Y)", "Fundamental", 2.5, f27_score, f27_score * 2.5,
        f"₹{fund.usd_inr:.2f} | Brent ${fund.brent_crude:.1f}", f"10Y {fund.india_10y_yield:.2f}%",
        _status_from_score(f27_score),
        "Macro tailwinds." if f27_score > 0.2 else "Elevated Brent/USD-INR/yield headwinds." if f27_score < -0.2 else "Balanced macro.",
    ))

    # 28. Valuation & RBI Policy Stance (2.5%)
    pe_prem = ((fund.nifty_pe - fund.nifty_pe_median) / max(fund.nifty_pe_median, 1.0)) * 100.0
    ey = 100.0 / max(fund.nifty_pe, 1.0)
    stance_adj = 0.35 if fund.rbi_stance == "Dovish" else (-0.35 if fund.rbi_stance == "Hawkish" else 0.0)
    f28_score = clamp((-pe_prem / 12.0) + ((ey - fund.india_10y_yield + 2.5) / 1.5) * 0.4 + stance_adj)
    factors.append(FactorResult(
        28, "Valuation (P/E) & RBI Stance", "Fundamental", 2.5, f28_score, f28_score * 2.5,
        f"P/E {fund.nifty_pe:.1f} | Repo {fund.rbi_repo_rate:.2f}%", f"Med {fund.nifty_pe_median:.1f}",
        _status_from_score(f28_score),
        f"Earnings yield {ey:.2f}% vs 10Y {fund.india_10y_yield:.2f}% ({fund.rbi_stance} RBI).",
    ))

    # =========================================================================
    # v4.0 QUANTITATIVE VOLATILITY, GEX FLIP & MICROSTRUCTURE FACTORS (#29-#32)
    # =========================================================================

    # 29. IV vs Realized Volatility (VRP Edge & Squeeze Expansion) (3.0% base)
    realized_vol = compute_realized_volatility(candles, snapshot.timeframe_min)
    vrp_spread = round(atm_iv - realized_vol, 2)
    vol_squeeze_breakout = (vix < 17.0) and (vrp_spread > 2.0) and (straddle_chg_pct >= 0.5)
    if vrp_spread <= -1.0:
        f29_score = clamp(opt_eff_dir * 0.90)
        f29_note = f"Cheap IV ({atm_iv:.1f}% < RV {realized_vol:.1f}%): strong buyer convexity edge."
    elif vol_squeeze_breakout:
        f29_score = clamp(opt_eff_dir * 0.70)
        f29_note = f"Vol-Compression Breakout (VIX {vix:.1f}%, RV {realized_vol:.1f}% expanding): prime Gamma launch."
    elif vrp_spread <= 4.5 and vix < 18.0:
        f29_score = clamp(opt_eff_dir * 0.45)
        f29_note = f"Fair VRP ({vrp_spread:+.1f}%): IV aligned with intraday realized volatility."
    else:
        f29_score = 0.0
        f29_note = f"Rich VRP (+{vrp_spread:.1f}%, IV {atm_iv:.1f}% vs RV {realized_vol:.1f}%): favor Debit Spread or Iron Condor."
    factors.append(FactorResult(
        29, "IV vs Realized Vol (VRP Edge)", "Options & Vol", 3.0, f29_score, f29_score * 3.0,
        f"IV {atm_iv:.1f}% | RV {realized_vol:.1f}% ({vrp_spread:+.1f}%)", "Buyer <+4.5% / Squeeze",
        _status_from_score(f29_score), f29_note,
    ))

    # 30. Zero-Gamma Flip Level & Expected Move Exhaustion (3.0% base)
    gamma_flip_strike = compute_gamma_flip_strike(chain, spot)
    expected_move_pts = round(max(85.0, atm_straddle * 0.85), 1)
    day_open = candles[session_start_idx].open if candles else spot
    intraday_move = spot - day_open
    range_exhaustion_pct = round((abs(intraday_move) / max(expected_move_pts, 1.0)) * 100.0, 1)
    chasing_exhausted = (range_exhaustion_pct >= 96.0) and (
        (intraday_move > 0 and spot_dir > 0) or (intraday_move < 0 and spot_dir < 0)
    )
    gex_flip_dist = spot - gamma_flip_strike
    if chasing_exhausted:
        f30_score = clamp(-spot_dir * 0.35)
        f30_note = f"Range {range_exhaustion_pct:.0f}% of ±{expected_move_pts:.0f}pt expected move consumed — late-chase exhaustion risk."
    elif gex_flip_dist < -25 and opt_eff_dir < 0:
        f30_score = -0.85
        f30_note = f"Below Zero-Gamma Flip ({gamma_flip_strike:,}) with {100.0 - range_exhaustion_pct:.0f}% room — dealer hedging accelerates downside."
    elif gex_flip_dist > 25 and opt_eff_dir > 0 and range_exhaustion_pct < 78.0:
        f30_score = 0.75
        f30_note = f"Above Gamma Flip ({gamma_flip_strike:,}) with {range_exhaustion_pct:.0f}% range used — clean trend runway."
    else:
        f30_score = clamp(opt_eff_dir * (0.45 if range_exhaustion_pct < 75.0 else 0.15))
        f30_note = f"Gamma Flip {gamma_flip_strike:,} ({gex_flip_dist:+.0f}pts) | Range used {range_exhaustion_pct:.0f}%."
    factors.append(FactorResult(
        30, "Gamma Flip & Range Exhaustion", "Options & Vol", 3.0, f30_score, f30_score * 3.0,
        f"Flip {gamma_flip_strike:,} | {range_exhaustion_pct:.0f}% EM", "<95% Exp Move",
        _status_from_score(f30_score), f30_note,
    ))

    factors.append(FactorResult(
        31, "Option-implied basis", "Open Interest", 3.5, f31_score, f31_score * 3.5,
        f"Basis {synthetic_basis:+.1f}" if atm_ok else "No ATM pair", "Strike + CE − PE",
        _status_from_score(f31_score),
        "ATM quotes incomplete." if not atm_ok else
        f"Gap to futures {parity_arb_spread:+.1f} pts. Contract expiries may differ." if independent_futures
        else "Uses the option-implied price against carry only.",
    ))

    # 32. Gamma-Theta Convexity Efficiency & 1-Hour Breakeven Velocity (3.0% base)
    conv_side_bull = premium_direction >= 0
    active_ltp = atm_row.ce_ltp if conv_side_bull else atm_row.pe_ltp
    active_delta = atm_row.ce_delta if conv_side_bull else atm_row.pe_delta
    active_gamma = atm_row.ce_gamma if conv_side_bull else atm_row.pe_gamma
    active_theta = atm_row.ce_theta if conv_side_bull else atm_row.pe_theta
    active_bid = atm_row.ce_bid_qty if conv_side_bull else atm_row.pe_bid_qty
    active_ask = atm_row.ce_ask_qty if conv_side_bull else atm_row.pe_ask_qty
    conv_stats = score_strike_efficiency(
        active_ltp, active_delta, active_gamma, active_theta,
        active_bid, active_ask, atr_now, snapshot.dte_days, "ATM",
    )
    convexity_ratio = conv_stats["convexity_ratio"]
    breakeven_1h_pts = conv_stats["breakeven_1h_pts"]
    if convexity_ratio >= 2.6:
        f32_score = clamp(opt_eff_dir * 0.85)
        f32_note = f"Strong Γ/Θ convexity ({convexity_ratio:.2f}x); only {breakeven_1h_pts:.1f}pt/h needed to beat Theta."
    elif convexity_ratio < 1.25:
        f32_score = 0.0
        f32_note = f"Poor convexity ({convexity_ratio:.2f}x): Theta demands {breakeven_1h_pts:.1f}pt/h — sellers favored."
    else:
        f32_score = clamp(opt_eff_dir * 0.40)
        f32_note = f"Balanced convexity ({convexity_ratio:.2f}x) | 1h Breakeven {breakeven_1h_pts:.1f} pts."
    factors.append(FactorResult(
        32, "Gamma-Theta Convexity & 1h BE", "Options & Vol", 3.0, f32_score, f32_score * 3.0,
        f"Γ/Θ {convexity_ratio:.2f}x | BE {breakeven_1h_pts:.1f}pt/h", "Ratio > 2.0x",
        _status_from_score(f32_score), f32_note,
    ))

    # =========================================================================
    # VERSION-SELECTIVE FACTOR ACTIVATION & REGIME-ADAPTIVE WEIGHTING
    # =========================================================================

    if ver == "v2":
        active_factors = [f for f in factors if f.id not in (9, 10, 22, 23, 29, 30, 31, 32)]
        market_regime = "STATIC_V2"
        target_pillar_weights = {
            "Technical": 32.0,
            "Open Interest": 30.0,
            "Options & Vol": 20.0,
            "Fundamental": 18.0,
        }
    elif ver == "v3":
        active_factors = [f for f in factors if f.id <= 28]
        market_regime = "STATIC_V3"
        target_pillar_weights = {
            "Technical": 32.0,
            "Open Interest": 28.0,
            "Options & Vol": 24.0,
            "Fundamental": 16.0,
        }
    else:
        active_factors = factors
        market_regime, target_pillar_weights = classify_market_regime(
            snapshot.dte_days, vix, snapshot.iv_percentile, adx, f9_score,
        )

    # Normalize factor weights proportionally inside each pillar so total == 100.00%
    for pillar in ("Technical", "Open Interest", "Options & Vol", "Fundamental"):
        pf = [f for f in active_factors if f.pillar == pillar]
        base_sum = max(sum(f.weight for f in pf), 1e-6)
        tgt_w = target_pillar_weights[pillar]
        for f in pf:
            f.weight = round(f.weight * (tgt_w / base_sum), 4)
            f.weighted_points = round(f.score * f.weight, 4)

    # Absorb any tiny floating-point rounding drift into Factor 1 so sum == 100.0000
    w_drift = round(100.0 - sum(f.weight for f in active_factors), 4)
    if active_factors and abs(w_drift) > 0:
        active_factors[0].weight = round(active_factors[0].weight + w_drift, 4)
        active_factors[0].weighted_points = round(active_factors[0].score * active_factors[0].weight, 4)

    # =========================================================================
    # COMPOSITE SCORING & OPTION-CHAIN-FIRST 9-GATE CONFLUENCE FILTER
    # =========================================================================

    total_weight = sum(f.weight for f in active_factors)  # 100.0
    composite = sum(f.weighted_points for f in active_factors) * (100.0 / max(total_weight, 1.0))

    pillar_scores: Dict[str, float] = {}
    for pillar in ("Technical", "Open Interest", "Options & Vol", "Fundamental"):
        pf = [f for f in active_factors if f.pillar == pillar]
        pw = sum(f.weight for f in pf)
        pillar_scores[pillar] = sum(f.weighted_points for f in pf) * (100.0 / max(pw, 1.0))

    bullish_count = sum(1 for f in active_factors if f.status == "BULLISH")
    bearish_count = sum(1 for f in active_factors if f.status == "BEARISH")
    neutral_count = len(active_factors) - bullish_count - bearish_count

    tech_sc = pillar_scores["Technical"]
    oi_sc = pillar_scores["Open Interest"]
    opt_sc = pillar_scores["Options & Vol"]
    fund_sc = pillar_scores["Fundamental"]

    oi_wt = target_pillar_weights["Open Interest"]
    opt_wt = target_pillar_weights["Options & Vol"]
    oc_pillar_sc = (oi_sc * oi_wt + opt_sc * opt_wt) / max(oi_wt + opt_wt, 1.0)

    bull_pillars = sum(1 for s in (tech_sc, oi_sc, opt_sc, fund_sc) if s >= 12.0)
    bear_pillars = sum(1 for s in (tech_sc, oi_sc, opt_sc, fund_sc) if s <= -12.0)

    trend_ok = adx >= 18.0 or abs(f13_score) >= 0.9
    straddle_not_dead = straddle_chg_pct > -5.0
    no_tech_oi_conflict = (
        not ((tech_sc > 15.0 and oi_sc < -10.0) or (tech_sc < -15.0 and oi_sc > 10.0))
        if use_v4
        else not ((tech_sc > 25.0 and oi_sc < -25.0) or (tech_sc < -25.0 and oi_sc > 25.0))
    )
    htf_bull_ok = htf_bias != "BEARISH"
    htf_bear_ok = htf_bias != "BULLISH"
    htf_aligned = htf_bull_ok if composite >= 0 else htf_bear_ok
    # Option-Chain Directional Confirmation (Mandatory on v4 for BOTH Strong and Moderate signals!)
    # v4.4: blocks buying right into an actively defended OI wall, enforces Gamma/Theta convexity edge,
    # requires multi-pillar + technical alignment on moderate signals, and adapts to 15m OI velocity.
    wall_headwind_bull = (
        use_v4
        and (0.0 <= max_ce_row.strike - spot <= 35.0)
        and (max_ce_row.ce_chg_oi >= max(1_00_000, int(max_ce_row.ce_oi * 0.04)))
    )
    wall_headwind_bear = (
        use_v4
        and (0.0 <= spot - max_pe_row.strike <= 35.0)
        and (max_pe_row.pe_chg_oi >= max(1_00_000, int(max_pe_row.pe_oi * 0.04)))
    )
    # The audit evaluates the direction of the composite, including for moderate or waiting setups.
    is_call = composite >= 0
    side = "ce" if is_call else "pe"
    direction = 1 if is_call else -1
    pillars = bull_pillars if is_call else bear_pillars
    agreeing = bullish_count if is_call else bearish_count
    wall = wall_headwind_bull if is_call else wall_headwind_bear
    adverse_flow = oc_recent_avail and oc_recent * direction <= -OC_REVERSAL_THRESHOLD
    premium_ok = ce_premium_ok if is_call else pe_premium_ok
    chain_ok = oc_pillar_sc * direction >= 14 and oc_confidence >= 45 and oc_dir == direction
    oc_aligned = oi_sc * direction >= 12 and chain_ok and premium_ok and not wall and not adverse_flow
    expensive_vol = vrp_spread > 10.5 and adx < 19.5 and straddle_chg_pct < 0.0
    vol_edge_ok = convexity_ratio >= 1.20 and not expensive_vol
    min_strong_factors = 18 if use_v4 else (16 if ver == "v3" else 13)

    # Session-adaptive, exhaustion-adaptive & fresh 15m OI velocity-adaptive entry thresholds
    exhaust_pen = 6.0 if (use_v4 and chasing_exhausted) else 0.0
    if use_v4 and oc_recent_avail and oc_dir == direction:
        vel_adj = (
            -2.5 if (oc_recent * oc_dir >= 0.30 and oc_confidence >= 70.0)
            else (3.5 if oc_recent * oc_dir <= -0.15 else 0.0)
        )
    else:
        vel_adj = 0.0
    threshold_adjustments = {
        "session": session_penalty if use_v3_plus else 0.0, "range": exhaust_pen, "flow": vel_adj,
    }
    strong_thresh = 45.0 + sum(threshold_adjustments.values())
    mod_thresh = 21.0 + (session_penalty * 0.7 if use_v3_plus else 0.0) + (exhaust_pen * 0.6) + (vel_adj * 0.8)

    extreme_exhaustion_block = use_v4 and chasing_exhausted and range_exhaustion_pct >= 115.0
    min_oi = 22 if use_v4 else 15
    # One decision table drives the signal and the two audit views.
    gates = {
        "Feed & session": not entry_block_reason and not (use_v3_plus and session_cutoff),
        "Composite score": abs(composite) >= strong_thresh,
        "Technical & OI": direction * tech_sc >= 18 and direction * oi_sc >= min_oi,
        "Factor agreement": pillars >= 3 and agreeing >= min_strong_factors,
        "Trend & higher timeframe": trend_ok and (htf_aligned or not use_v3_plus),
        "Option chain": not use_v4 or (chain_ok and near_conv >= 0.60),
        "OI walls & fresh flow": not use_v4 or not (wall or adverse_flow),
        "Premium & volatility": (not use_v4 or (premium_ok and vol_edge_ok)) and (not use_v3_plus or not iv_crush_trap),
        "Entry range": not extreme_exhaustion_block,
    }
    comparator = "≥" if is_call else "≤"
    flow_text = f"15m OI {oc_recent:+.2f}" if oc_recent_avail else "15m OI unavailable"
    premium = getattr(atm_row, side + "_ltp")
    reference = getattr(atm_row, side + "_prev_ltp")
    premium_text = f"₹{premium:.2f} · need ₹{reference * 0.985:.2f}" if atm_ok and reference > 0 else "Price unavailable"
    gate_details = {
        "Feed & session": entry_block_reason or f"{last_ts} IST · {session_regime.replace('_', ' ').lower()}",
        "Composite score": f"{composite:+.2f} · need {comparator} {direction * strong_thresh:+.1f}",
        "Technical & OI": f"Technical {tech_sc:+.1f} (need {comparator} {direction * 18:+}) · OI {oi_sc:+.1f} (need {comparator} {direction * min_oi:+})",
        "Factor agreement": f"{pillars}/4 pillars · {agreeing} factors · need 3 pillars and {min_strong_factors} factors",
        "Trend & higher timeframe": f"ADX {adx:.1f} (need 18) or squeeze {abs(f13_score):.2f} (need 0.90) · {htf_minutes}m {htf_bias.lower()}"
                            + (" opposes entry" if use_v3_plus and not htf_aligned else ""),
        "Option chain": (f"{priced_pairs}/9 pairs · confidence {oc_confidence:.1f}% (need 45%) · conviction {near_conv:.1%} (need 60%) · "
                         f"chain {oc_pillar_sc:+.1f} (need {comparator} {direction * 14:+}) · bias {oc_flow_bias:+.2f}"
                         + (" misaligned" if oc_dir != direction else "")),
        "OI walls & fresh flow": ("Defended wall within 35 pts" if wall else "Clear of active wall")
                                 + f" · {flow_text}" + (" opposes entry" if adverse_flow else ""),
        "Premium & volatility": f"{side.upper()} {premium_text} (98.5% of reference) · convexity {convexity_ratio:.2f} (need 1.20)"
                                + (" · IV crush" if iv_crush_trap else "") + (" · expensive volatility" if expensive_vol else ""),
        "Entry range": f"{range_exhaustion_pct:.1f}% of expected move · "
                       + ("chase blocked at 115%" if extreme_exhaustion_block else "late entry penalty" if chasing_exhausted else "no chase penalty"),
    }
    if not use_v4:
        for key in ("Option chain", "OI walls & fresh flow", "Entry range"):
            gate_details[key] = "Not required in this version"
        gate_details["Premium & volatility"] = "IV crush" if iv_crush_trap and use_v3_plus else "Clear"
    mod_bull_v4_ok = (
        not use_v4
        or (
            (tech_sc >= 5.0 or (tech_sc >= -2.0 and oi_sc >= 45.0 and oc_confidence >= 75.0))
            and bull_pillars >= 2
            and near_conv >= 0.40
            and vol_edge_ok
            and (htf_bull_ok or (oi_sc >= 38.0 and oc_confidence >= 75.0))
        )
    )
    mod_bear_v4_ok = (
        not use_v4
        or (
            (tech_sc <= -5.0 or (tech_sc <= 2.0 and oi_sc <= -45.0 and oc_confidence >= 75.0))
            and bear_pillars >= 2
            and near_conv >= 0.40
            and vol_edge_ok
            and (htf_bear_ok or (oi_sc <= -38.0 and oc_confidence >= 75.0))
        )
    )

    if not gates["Feed & session"]:
        signal: SignalType = "NEUTRAL"
    elif all(gates.values()):
        signal = "STRONG BUY" if is_call else "STRONG SELL"
    elif (
        abs(composite) >= mod_thresh and no_tech_oi_conflict and straddle_not_dead
        and (trend_ok or not use_v4) and (oc_aligned or not use_v4)
        and (mod_bull_v4_ok if is_call else mod_bear_v4_ok)
        and (not iv_crush_trap or not use_v3_plus) and not extreme_exhaustion_block
    ):
        signal = "BUY" if is_call else "SELL"
    else:
        signal = "NEUTRAL"

    # =========================================================================
    # 4-REGIME FULL-SPECTRUM STRATEGY PLAYBOOK & TRADE TICKET (Lot Size = 65)
    # =========================================================================

    # Asymmetric Indian F&O Vega Logic:
    # - Upside rallies in elevated IV crush Vega -> hedge Calls into a 200pt Bull Call Spread (VIX >= 18.5 / IVP >= 68)
    # - Low-VIX squeeze breakouts keep full Naked ITM Gamma convexity
    # - Downside selloffs EXPAND VIX -> keep Naked ITM Put convexity while VIX < 21.5; switch to 250pt Bear Put Spread in panic IV!
    bull_high_iv = (snapshot.iv_percentile >= 68.0 or vix >= 18.5) or (
        use_v4 and vix >= 17.8 and vrp_spread >= 9.0 and straddle_chg_pct <= 0.5
    )
    bear_panic_iv = snapshot.iv_percentile >= 78.0 or vix >= 21.5
    zero_dte_guard = snapshot.dte_days <= 1.0
    counter_htf = (signal == "BUY" and htf_bias == "BEARISH") or (signal == "SELL" and htf_bias == "BULLISH")
    exp_upper = snapshot.expiry_label.upper()

    if signal != "NEUTRAL":
        def efficiency(row: OptionStrikeRow, moneyness: str) -> float:
            return score_strike_efficiency(
                getattr(row, side + "_ltp"), getattr(row, side + "_delta"), getattr(row, side + "_gamma"),
                getattr(row, side + "_theta"), getattr(row, side + "_bid_qty"), getattr(row, side + "_ask_qty"),
                atr_now, snapshot.dte_days, moneyness,
            )["efficiency_score"]

        itm_strike = atm_strike - direction * NIFTY_STRIKE_STEP
        itm_row = itm_ce_row if is_call else itm_pe_row
        strong = signal.startswith("STRONG")
        if use_v4:
            pick_itm = zero_dte_guard or (itm_row.strike == itm_strike and
                       efficiency(itm_row, "ITM") >= efficiency(atm_row, "ATM") + (-2 if strong else 4))
        else:
            pick_itm = zero_dte_guard or strong
        target_strike = itm_strike if pick_itm else atm_strike
        opt_row = by_strike.get(target_strike, atm_row)
        spread = bull_high_iv if is_call else bear_panic_iv
        width = 200 if is_call else 250
        hedge_strike = target_strike + direction * width
        hedge_row = by_strike.get(hedge_strike) if spread else None
        if use_v4:
            if not has_quote(by_strike.get(target_strike), side):
                entry_block_reason = f"Missing price for {target_strike} {side.upper()}."
            elif spread and not has_quote(hedge_row, side):
                entry_block_reason = f"Missing hedge price for {hedge_strike} {side.upper()}."
            elif spread:
                debit = round(getattr(opt_row, side + "_ltp") - getattr(hedge_row, side + "_ltp"), 2)
                if not 0 < debit < width:
                    entry_block_reason = f"Invalid spread price. Debit ₹{debit:.2f} must be above zero and below ₹{width}."
            if entry_block_reason:
                signal = "NEUTRAL"
                gates["Feed & session"] = False
                gate_details["Feed & session"] = entry_block_reason
        elif spread and hedge_row is None:
            hedge_row = min(chain, key=lambda r: abs(r.strike - hedge_strike))


    if signal in ("STRONG BUY", "BUY"):
        ltp = opt_row.ce_ltp
        long_vega = black_scholes_vega(spot, opt_row.strike, t_years, opt_row.ce_iv / 100.0)
        sl_spot = round(spot - (1.25 * atr_now if signal == "STRONG BUY" else 1.0 * atr_now), 1)
        atr_prem_risk = max(16.0, abs(opt_row.ce_delta) * atr_now * 1.6)
        sl_prem = round(max(ltp * 0.72, min(ltp * 0.88, ltp - atr_prem_risk)), 1)
        risk_pts = max(ltp - sl_prem, 10.0)
        t1 = round(ltp + risk_pts * 1.5, 1)
        t2 = round(ltp + risk_pts * 2.5, 1)

        long_leg = StrategyLeg(
            side="BUY", strike=opt_row.strike, option_type="CE",
            ltp=round(ltp, 2), delta=round(opt_row.ce_delta, 2),
            theta=round(opt_row.ce_theta, 1), iv=round(opt_row.ce_iv, 1),
            contract=f"NIFTY {exp_upper} {opt_row.strike} CE",
        )
        legs: List[StrategyLeg] = [long_leg]
        hedge_contract: Optional[str] = None
        net_debit: Optional[float] = None
        max_profit_lot: Optional[float] = None
        strategy_kind = "NAKED_LONG"
        net_delta = round(opt_row.ce_delta, 2)
        net_theta = round(opt_row.ce_theta, 1)
        net_vega = long_vega
        breakevens = f"Spot > {opt_row.strike + ltp:,.0f}"
        cap_lot = round(ltp * NIFTY_LOT_SIZE, 0)
        max_risk_lot = round(risk_pts * NIFTY_LOT_SIZE, 0)
        pop_est = round(max(28.0, min(78.0, abs(opt_row.ce_delta) * 100.0 - 4.0)), 1)

        if bull_high_iv:
            strategy_kind = "DEBIT_SPREAD"
            strategy_mode = "BULL CALL DEBIT SPREAD (IV-CRUSH HEDGE)"
            assert hedge_row is not None
            short_vega = black_scholes_vega(spot, hedge_row.strike, t_years, hedge_row.ce_iv / 100.0)
            hedge_contract = f"SELL NIFTY {exp_upper} {hedge_row.strike} CE @ ₹{hedge_row.ce_ltp:.1f}"
            net_debit = round(ltp - hedge_row.ce_ltp, 2) if use_v4 else round(max(12.0, ltp - hedge_row.ce_ltp), 1)
            width = max(hedge_row.strike - opt_row.strike, 100)
            max_profit_lot = round((width - net_debit) * NIFTY_LOT_SIZE, 0)
            cap_lot = round(net_debit * NIFTY_LOT_SIZE, 0)
            max_risk_lot = cap_lot
            net_delta = round(opt_row.ce_delta - hedge_row.ce_delta, 2)
            net_theta = round(opt_row.ce_theta - hedge_row.ce_theta, 1)
            net_vega = round(long_vega - short_vega, 2)
            breakevens = f"Spot > {opt_row.strike + net_debit:,.0f}"
            pop_est = round(max(36.0, min(76.0, abs(opt_row.ce_delta) * 100.0 + 3.0)), 1)
            legs.append(StrategyLeg(
                side="SELL", strike=hedge_row.strike, option_type="CE",
                ltp=round(hedge_row.ce_ltp, 2), delta=round(-hedge_row.ce_delta, 2),
                theta=round(-hedge_row.ce_theta, 1), iv=round(hedge_row.ce_iv, 1),
                contract=f"NIFTY {exp_upper} {hedge_row.strike} CE",
            ))
            note = (
                f"Rally in Rich IV (VIX {vix:.1f} / VRP {vrp_spread:+.1f}%): 200pt Bull Call Spread cuts Vega to {net_vega:+.1f} "
                f"& saves ₹{(hedge_row.ce_ltp * NIFTY_LOT_SIZE):,.0f}/lot against upside IV crush."
            )
        elif zero_dte_guard:
            strategy_mode = "0DTE ITM MOMENTUM BUY (THETA GUARD)"
            note = "0DTE Expiry Guard: strictly trade ITM Call, book 50% at T1, enforce 35m dead-trade Time-Stop."
        elif counter_htf or chasing_exhausted:
            strategy_mode = "COUNTER-HTF / LATE-RANGE SCALP (0.5x)"
            note = (
                f"Caution ({'Counter-15m HTF' if counter_htf else f'Range {range_exhaustion_pct:.0f}% used'}): "
                "cap size at 0.5x and trail aggressively."
            )
        else:
            strategy_mode = "NAKED ITM CALL BUY (CONVEXITY EDGE)" if signal == "STRONG BUY" else "ATM CALL SCALP"
            note = (
                f"IV−RV {vrp_spread:+.1f}% & Γ/Θ {convexity_ratio:.2f}x favor Call convexity. "
                "Book 50% at T1, SL → BE (+₹2), 35m Time-Stop."
            )

        size_mult = 1.0 if (signal == "STRONG BUY" and not counter_htf and not chasing_exhausted) else 0.5
        ticket = TradeTicket(
            action="BUY CALL SPREAD" if strategy_kind == "DEBIT_SPREAD" else ("BUY CALL (CE)" if signal == "STRONG BUY" else "BUY CALL (SCALP)"),
            contract=long_leg.contract,
            strike=opt_row.strike,
            option_type="CE",
            ltp=round(ltp, 2),
            entry_zone=f"₹{ltp - 3:.1f} – ₹{ltp + 3:.1f}",
            stop_loss_premium=sl_prem,
            stop_loss_spot=sl_spot,
            target_1_premium=t1,
            target_2_premium=t2,
            risk_reward="1 : 2.5" if signal == "STRONG BUY" else "1 : 1.8",
            lot_size=NIFTY_LOT_SIZE,
            capital_per_lot=cap_lot,
            max_risk_per_lot=max_risk_lot,
            delta=net_delta,
            theta=net_theta,
            iv=round(opt_row.ce_iv, 1),
            note=note,
            strategy_mode=strategy_mode,
            strategy_kind=strategy_kind,
            spread_hedge_contract=hedge_contract,
            spread_net_debit=net_debit,
            max_profit_per_lot=max_profit_lot,
            breakevens=breakevens,
            pop_est_pct=pop_est,
            vega=net_vega,
            size_multiplier=size_mult,
            legs=legs,
        )
    elif signal in ("STRONG SELL", "SELL"):
        ltp = opt_row.pe_ltp
        long_vega = black_scholes_vega(spot, opt_row.strike, t_years, opt_row.pe_iv / 100.0)
        sl_spot = round(spot + (1.25 * atr_now if signal == "STRONG SELL" else 1.0 * atr_now), 1)
        atr_prem_risk = max(16.0, abs(opt_row.pe_delta) * atr_now * 1.6)
        sl_prem = round(max(ltp * 0.72, min(ltp * 0.88, ltp - atr_prem_risk)), 1)
        risk_pts = max(ltp - sl_prem, 10.0)
        t1 = round(ltp + risk_pts * 1.5, 1)
        t2 = round(ltp + risk_pts * 2.5, 1)

        long_leg = StrategyLeg(
            side="BUY", strike=opt_row.strike, option_type="PE",
            ltp=round(ltp, 2), delta=round(opt_row.pe_delta, 2),
            theta=round(opt_row.pe_theta, 1), iv=round(opt_row.pe_iv, 1),
            contract=f"NIFTY {exp_upper} {opt_row.strike} PE",
        )
        legs = [long_leg]
        hedge_contract = None
        net_debit = None
        max_profit_lot = None
        strategy_kind = "NAKED_LONG"
        net_delta = round(opt_row.pe_delta, 2)
        net_theta = round(opt_row.pe_theta, 1)
        net_vega = long_vega
        breakevens = f"Spot < {opt_row.strike - ltp:,.0f}"
        cap_lot = round(ltp * NIFTY_LOT_SIZE, 0)
        max_risk_lot = round(risk_pts * NIFTY_LOT_SIZE, 0)
        pop_est = round(max(28.0, min(78.0, abs(opt_row.pe_delta) * 100.0 - 4.0)), 1)

        if bear_panic_iv:
            strategy_kind = "DEBIT_SPREAD"
            strategy_mode = "BEAR PUT DEBIT SPREAD (PANIC IV HEDGE)"
            assert hedge_row is not None
            short_vega = black_scholes_vega(spot, hedge_row.strike, t_years, hedge_row.pe_iv / 100.0)
            hedge_contract = f"SELL NIFTY {exp_upper} {hedge_row.strike} PE @ ₹{hedge_row.pe_ltp:.1f}"
            net_debit = round(ltp - hedge_row.pe_ltp, 2) if use_v4 else round(max(12.0, ltp - hedge_row.pe_ltp), 1)
            width = max(opt_row.strike - hedge_row.strike, 100)
            max_profit_lot = round((width - net_debit) * NIFTY_LOT_SIZE, 0)
            cap_lot = round(net_debit * NIFTY_LOT_SIZE, 0)
            max_risk_lot = cap_lot
            net_delta = round(opt_row.pe_delta - hedge_row.pe_delta, 2)
            net_theta = round(opt_row.pe_theta - hedge_row.pe_theta, 1)
            net_vega = round(long_vega - short_vega, 2)
            breakevens = f"Spot < {opt_row.strike - net_debit:,.0f}"
            pop_est = round(max(36.0, min(76.0, abs(opt_row.pe_delta) * 100.0 + 3.0)), 1)
            legs.append(StrategyLeg(
                side="SELL", strike=hedge_row.strike, option_type="PE",
                ltp=round(hedge_row.pe_ltp, 2), delta=round(-hedge_row.pe_delta, 2),
                theta=round(-hedge_row.pe_theta, 1), iv=round(hedge_row.pe_iv, 1),
                contract=f"NIFTY {exp_upper} {hedge_row.strike} PE",
            ))
            note = (
                f"Panic IV (VIX {vix:.1f} / IVP {snapshot.iv_percentile:.0f}%): 250pt Bear Put Spread neutralizes snapback Vega crush "
                f"& cuts outlay to ₹{cap_lot:,.0f}/lot."
            )
        elif zero_dte_guard:
            strategy_mode = "0DTE ITM PUT MOMENTUM (THETA GUARD)"
            note = "0DTE Expiry Guard: strictly trade ITM Put, book 50% at T1, enforce 35m Time-Stop."
        elif counter_htf or chasing_exhausted:
            strategy_mode = "COUNTER-HTF / LATE-RANGE PUT SCALP (0.5x)"
            note = (
                f"Caution ({'Counter-15m HTF' if counter_htf else f'Range {range_exhaustion_pct:.0f}% used'}): "
                "half size only & quick VWAP profit-booking."
            )
        else:
            strategy_mode = "NAKED ITM PUT BUY (DELTA + VEGA EXPANSION)" if signal == "STRONG SELL" else "ATM PUT SCALP"
            note = (
                f"Selloff with VIX expansion ({vix:.1f}) — Naked ITM Put captures Delta + Vega tailwind. "
                "Book 50% at T1, SL → BE (+₹2), 35m Time-Stop."
            )

        size_mult = 1.0 if (signal == "STRONG SELL" and not counter_htf and not chasing_exhausted) else 0.5
        ticket = TradeTicket(
            action="BUY PUT SPREAD" if strategy_kind == "DEBIT_SPREAD" else ("BUY PUT (PE)" if signal == "STRONG SELL" else "BUY PUT (SCALP)"),
            contract=long_leg.contract,
            strike=opt_row.strike,
            option_type="PE",
            ltp=round(ltp, 2),
            entry_zone=f"₹{ltp - 3:.1f} – ₹{ltp + 3:.1f}",
            stop_loss_premium=sl_prem,
            stop_loss_spot=sl_spot,
            target_1_premium=t1,
            target_2_premium=t2,
            risk_reward="1 : 2.5" if signal == "STRONG SELL" else "1 : 1.8",
            lot_size=NIFTY_LOT_SIZE,
            capital_per_lot=cap_lot,
            max_risk_per_lot=max_risk_lot,
            delta=net_delta,
            theta=net_theta,
            iv=round(opt_row.pe_iv, 1),
            note=note,
            strategy_mode=strategy_mode,
            strategy_kind=strategy_kind,
            spread_hedge_contract=hedge_contract,
            spread_net_debit=net_debit,
            max_profit_per_lot=max_profit_lot,
            breakevens=breakevens,
            pop_est_pct=pop_est,
            vega=net_vega,
            size_multiplier=size_mult,
            legs=legs,
        )
    else:
        # NON-DIRECTIONAL / CHOP REGIME: Protect directional buyers, AND generate Defined-Risk Iron Condor when positive-GEX chop!
        condor_ok = (
            use_v4 and not entry_block_reason and not session_cutoff and not oc_flow_reversal
            and abs(composite) < strong_thresh and not extreme_exhaustion_block and len(chain) >= 9
            and (adx < 21.0 or straddle_chg_pct < -2.0 or vrp_spread > 2.5)
        )
        if condor_ok:
            sp_k = min(max_pe_row.strike, atm_strike - 100)
            sc_k = max(max_ce_row.strike, atm_strike + 100)
            sp_row = min(chain, key=lambda r: abs(r.strike - sp_k))
            sc_row = min(chain, key=lambda r: abs(r.strike - sc_k))
            lp_row = min(chain, key=lambda r: abs(r.strike - (sp_row.strike - 150)))
            lc_row = min(chain, key=lambda r: abs(r.strike - (sc_row.strike + 150)))

            # Ensure wings sit strictly outside short strikes
            ordered_c = sorted(chain, key=lambda r: r.strike)
            if lp_row.strike >= sp_row.strike:
                lp_row = ordered_c[0]
            if lc_row.strike <= sc_row.strike:
                lc_row = ordered_c[-1]

            pe_credit = sp_row.pe_ltp - lp_row.pe_ltp
            ce_credit = sc_row.ce_ltp - lc_row.ce_ltp
            net_cr = round(pe_credit + ce_credit, 2)
            pe_width = sp_row.strike - lp_row.strike
            ce_width = lc_row.strike - sc_row.strike
            wing_w = max(pe_width, ce_width)
            condor_ok = (
                has_quote(sp_row, "pe") and has_quote(lp_row, "pe") and has_quote(sc_row, "ce") and has_quote(lc_row, "ce")
                and sp_row.strike < spot < sc_row.strike and 0 < pe_credit < pe_width and 0 < ce_credit < ce_width
                and 0 < net_cr < min(pe_width, ce_width)
            )

        if condor_ok:
            max_prof_lot = round(net_cr * NIFTY_LOT_SIZE, 0)
            max_loss_lot = round((wing_w - net_cr) * NIFTY_LOT_SIZE, 0)
            low_be = round(sp_row.strike - net_cr, 0)
            hi_be = round(sc_row.strike + net_cr, 0)

            # Black-Scholes Probability of Profit (expiring inside [low_be, hi_be])
            sigma_atm = max(atm_iv / 100.0, 0.06)
            sqrt_t = math.sqrt(t_years)
            d2_lo = (math.log(spot / max(low_be, 1.0)) + (RISK_FREE_RATE - 0.5 * sigma_atm ** 2) * t_years) / (sigma_atm * sqrt_t)
            d2_hi = (math.log(spot / max(hi_be, 1.0)) + (RISK_FREE_RATE - 0.5 * sigma_atm ** 2) * t_years) / (sigma_atm * sqrt_t)
            pop_condor = round(max(42.0, min(88.0, (_norm_cdf(d2_lo) - _norm_cdf(d2_hi)) * 100.0)), 1)

            c_net_delta = round((-sp_row.pe_delta + lp_row.pe_delta) + (-sc_row.ce_delta + lc_row.ce_delta), 2)
            c_net_theta = round((-sp_row.pe_theta + lp_row.pe_theta) + (-sc_row.ce_theta + lc_row.ce_theta), 1)
            c_net_vega = round(
                (-black_scholes_vega(spot, sp_row.strike, t_years, sp_row.pe_iv / 100.0)
                 + black_scholes_vega(spot, lp_row.strike, t_years, lp_row.pe_iv / 100.0))
                + (-black_scholes_vega(spot, sc_row.strike, t_years, sc_row.ce_iv / 100.0)
                   + black_scholes_vega(spot, lc_row.strike, t_years, lc_row.ce_iv / 100.0)),
                2,
            )
            condor_legs = [
                StrategyLeg("SELL", sp_row.strike, "PE", round(sp_row.pe_ltp, 2), round(-sp_row.pe_delta, 2), round(-sp_row.pe_theta, 1), round(sp_row.pe_iv, 1), f"NIFTY {exp_upper} {sp_row.strike} PE"),
                StrategyLeg("BUY", lp_row.strike, "PE", round(lp_row.pe_ltp, 2), round(lp_row.pe_delta, 2), round(lp_row.pe_theta, 1), round(lp_row.pe_iv, 1), f"NIFTY {exp_upper} {lp_row.strike} PE"),
                StrategyLeg("SELL", sc_row.strike, "CE", round(sc_row.ce_ltp, 2), round(-sc_row.ce_delta, 2), round(-sc_row.ce_theta, 1), round(sc_row.ce_iv, 1), f"NIFTY {exp_upper} {sc_row.strike} CE"),
                StrategyLeg("BUY", lc_row.strike, "CE", round(lc_row.ce_ltp, 2), round(lc_row.ce_delta, 2), round(lc_row.ce_theta, 1), round(lc_row.ce_iv, 1), f"NIFTY {exp_upper} {lc_row.strike} CE"),
            ]
            ticket = TradeTicket(
                action="NO DIRECTIONAL BUY · IRON CONDOR",
                contract=f"IC {lp_row.strike}/{sp_row.strike}PE · {sc_row.strike}/{lc_row.strike}CE",
                strike=atm_strike,
                option_type="NONE",
                ltp=net_cr,
                entry_zone=f"Net Credit ₹{net_cr:.1f}",
                stop_loss_premium=round(net_cr * 1.65, 1),
                stop_loss_spot=0.0,
                target_1_premium=round(net_cr * 0.50, 1),
                target_2_premium=round(net_cr * 0.25, 1),
                risk_reward=f"POP {pop_condor:.0f}%",
                lot_size=NIFTY_LOT_SIZE,
                capital_per_lot=round(max(55_000.0, max_loss_lot * 3.2), 0),
                max_risk_per_lot=max_loss_lot,
                delta=c_net_delta,
                theta=c_net_theta,
                iv=round(atm_iv, 1),
                note=(
                    f"Rangebound Theta Regime (ADX {adx:.1f} / VRP {vrp_spread:+.1f}%): avoid naked buying; "
                    f"harvest +₹{max_prof_lot:,.0f}/lot credit via defined-risk Iron Condor ({low_be:,.0f}–{hi_be:,.0f})."
                ),
                strategy_mode="IRON CONDOR (INCOME / CHOP REGIME)",
                strategy_kind="IRON_CONDOR",
                spread_hedge_contract=f"Wings: BUY {lp_row.strike}PE & {lc_row.strike}CE | Cr ₹{net_cr:.1f}",
                net_credit=net_cr,
                max_profit_per_lot=max_prof_lot,
                breakevens=f"{low_be:,.0f} – {hi_be:,.0f}",
                pop_est_pct=pop_condor,
                vega=c_net_vega,
                size_multiplier=0.5,
                t1_trail_rule="Book Iron Condor at 50% credit decay or exit if Spot breaches short strike",
                legs=condor_legs,
            )
        else:
            reason = entry_block_reason or (
                "NSE Closing Cutoff (after 15:05 IST) — no fresh intraday option entries."
                if session_cutoff
                else "IV-Crush Premium Trap active — options bleeding despite spot ticks."
                if iv_crush_trap
                else f"Expected Move {range_exhaustion_pct:.0f}% exhausted — avoid chasing extremes."
                if extreme_exhaustion_block
                else "Fresh 15m open interest opposes the setup. Wait for alignment."
                if adverse_flow or oc_flow_reversal
                else "Wait for directional agreement or a valid range setup."
            )
            ticket = TradeTicket(
                action="WAIT / NO OPTION BUY",
                contract=f"ATM STRADDLE {atm_strike} (₹{atm_straddle:.1f})" if atm_ok else "ATM quotes unavailable",
                strike=atm_strike,
                option_type="NONE",
                ltp=round(atm_straddle, 2),
                entry_zone="Stand Aside",
                stop_loss_premium=0.0,
                stop_loss_spot=0.0,
                target_1_premium=0.0,
                target_2_premium=0.0,
                risk_reward="N/A",
                lot_size=NIFTY_LOT_SIZE,
                capital_per_lot=0.0,
                max_risk_per_lot=0.0,
                delta=0.0,
                theta=round(atm_row.ce_theta + atm_row.pe_theta, 1),
                iv=round(atm_iv, 1),
                note=reason,
                strategy_mode="SELLER REGIME / STAND ASIDE",
                strategy_kind="NONE",
                size_multiplier=0.0,
            )

    return ScannerOutput(
        signal=signal,
        composite_score=round(composite, 2),
        pillar_scores={k: round(v, 2) for k, v in pillar_scores.items()},
        bullish_count=bullish_count,
        bearish_count=bearish_count,
        neutral_count=neutral_count,
        gates=gates,
        gate_details=gate_details,
        strong_side=side.upper(),
        strong_threshold=strong_thresh,
        threshold_adjustments=threshold_adjustments,
        entry_block_reason=entry_block_reason,
        oc_flow_available=oc_recent_avail,
        pcr_total=round(pcr_total, 2),
        pcr_intraday=round(pcr_intraday, 2),
        max_pain=max_pain,
        max_ce_oi_strike=max_ce_row.strike,
        max_pe_oi_strike=max_pe_row.strike,
        net_gex_cr=round(net_gex_cr, 1),
        atm_strike=atm_strike,
        atm_straddle=round(atm_straddle, 2),
        vwap=round(vwap_now, 2),
        supertrend=round(st_val, 2),
        supertrend_dir=st_dir,
        rsi=round(rsi_now, 2),
        adx=round(adx, 2),
        atr=round(atr_now, 2),
        htf_bias=htf_bias,
        htf_minutes=htf_minutes,
        session_regime=session_regime,
        iv_crush_trap=iv_crush_trap,
        option_vwap_ok=active_premium_ok,
        factors=active_factors,
        trade_ticket=ticket,
        market_regime=market_regime,
        pillar_weights=target_pillar_weights,
        realized_vol=realized_vol,
        vrp_spread=vrp_spread,
        gamma_flip_strike=gamma_flip_strike,
        expected_move_pts=expected_move_pts,
        range_exhaustion_pct=range_exhaustion_pct,
        synthetic_basis=synthetic_basis,
        parity_arb_spread=parity_arb_spread,
        convexity_ratio=convexity_ratio,
        breakeven_1h_pts=breakeven_1h_pts,
        oc_confidence=oc_confidence,
        oc_flow_bias=round(oc_flow_bias, 3),
        oc_flow_recent=round(oc_recent, 3),
        oc_flow_reversal=oc_flow_reversal,
        oc_flow_intensity_pct=round(near_churn * 100.0, 2),
        oc_data_quality=round(oc_data_quality, 2),
    )
