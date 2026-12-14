"""Exercise the same v4 signal scenarios in Python and the standalone scanner."""

import json
import subprocess
import unittest
from dataclasses import asdict, replace
from pathlib import Path

from nse_live_server import build_synthetic_snapshot
from scoring_engine import NIFTY_STRIKE_STEP, evaluate_scanner, session_start_index


def fixture_snapshot(side, time=None):
    regime, seed, default_time = {
        "CE": ("bull_breakout", 7, "10:15"),
        "PE": ("bear_distribution", 11, "14:00"),
        "chop": ("theta_chop", 19, "12:15"),
    }[side]
    snap = build_synthetic_snapshot(regime, seed=seed)
    snap.candles[-1].timestamp = time or default_time
    return snap


def standalone(snapshots):
    """Run the shipped evaluator, without its DOM initialization, in one Node process."""
    html = (Path(__file__).parent / "docs" / "index.html").read_text(encoding="utf-8")
    start = html.index("  const LOT_SIZE =")
    constants = html[start:html.index("\n", start)]
    engine = html[html.index("  const STEP =", start):html.index("  // Live Engine State", start)]
    data = json.dumps([asdict(s) for s in snapshots], allow_nan=False)
    proc = subprocess.run(
        ["node", "-"], capture_output=True, text=True, timeout=10,
        input=f"{constants}\n{engine}\nconsole.log(JSON.stringify({data}.map(s => evaluateScanner(s))))",
    )
    if proc.returncode:
        raise AssertionError(proc.stderr)
    return json.loads(proc.stdout)


class TestStrongSignals(unittest.TestCase):
    def check_both_engines(self, cases, check):
        browser = standalone(cases.values())
        self.assertEqual(len(browser), len(cases))
        for (case, snapshot), js in zip(cases.items(), browser):
            py = evaluate_scanner(snapshot).to_dict()
            with self.subTest(case=case):
                for field in ("signal", "strong_side", "strong_threshold", "threshold_adjustments",
                              "oc_flow_available", "htf_minutes", "gates"):
                    self.assertEqual(py[field], js[field], field)
            for name, ev in (("server", py), ("standalone", js)):
                with self.subTest(case=case, engine=name):
                    gates = ev["gates"]
                    self.assertEqual(len(gates), 9)
                    self.assertEqual(gates.keys(), ev["gate_details"].keys())
                    self.assertTrue(all(ev["gate_details"].values()))
                    self.assertEqual(all(gates.values()), ev["signal"] in ("STRONG BUY", "STRONG SELL"))
                    self.assertEqual(ev["strong_threshold"], 45 + sum(ev["threshold_adjustments"].values()))
                    check(case, ev)

    def assert_blocked(self, ev):
        self.assertEqual(ev["signal"], "NEUTRAL")
        self.assertTrue(ev["entry_block_reason"])
        self.assertEqual(ev["trade_ticket"]["strategy_kind"], "NONE")
        self.assertEqual(ev["trade_ticket"]["legs"], [])
        self.assertIn(ev["entry_block_reason"], ev["trade_ticket"]["note"])

    def test_sparse_chain_cannot_claim_full_confidence(self):
        cases = {}
        for side in ("CE", "PE"):
            snap = fixture_snapshot(side)
            atm = evaluate_scanner(snap).atm_strike
            for radius in (0, 50):
                rows = [r for r in snap.option_chain if abs(r.strike - atm) <= radius]
                cases[side, radius] = replace(snap, option_chain=rows)

        def check(_, ev):
            self.assertEqual(ev["signal"], "NEUTRAL")
            self.assertLess(ev["oc_confidence"], 45)
            self.assertFalse(ev["gates"]["Option chain"])

        self.check_both_engines(cases, check)

    def test_chart_interval_and_atm_tie_are_consistent(self):
        snap = fixture_snapshot("CE")
        midpoint = int(snap.spot // 100) * 100 + 25
        cases = {tf: replace(snap, spot=midpoint, timeframe_min=tf) for tf in (1, 5, 10, 30)}

        def check(tf, ev):
            self.assertEqual(ev["atm_strike"], midpoint + 25)
            self.assertEqual(ev["htf_minutes"], 3 * tf)
            self.assertIn(f"{3 * tf}m", ev["gate_details"]["Trend & higher timeframe"])

        self.check_both_engines(cases, check)

    def test_condor_requires_all_four_quotes(self):
        snap = fixture_snapshot("chop")
        legs = evaluate_scanner(snap).trade_ticket.legs
        self.assertEqual(len(legs), 4)
        cases = {}
        for leg in legs:
            updates = {leg.option_type.lower() + "_has_price": False}
            rows = [replace(row, **updates) if row.strike == leg.strike else row for row in snap.option_chain]
            cases[leg.strike] = replace(snap, option_chain=rows)

        def check(_, ev):
            self.assertEqual(ev["trade_ticket"]["strategy_kind"], "NONE")
            self.assertEqual(ev["trade_ticket"]["legs"], [])

        self.check_both_engines(cases, check)

    def test_pages_include_the_shared_checklist(self):
        root = Path(__file__).parent
        js = (root / "web/src/signal-audit.js").read_text().replace("export function ", "function ")
        for name in ("docs/index.html", "nifty50_option_scanner.html"):
            html = (root / name).read_text()
            self.assertIn(js, html)
            self.assertIn('id="standalone-utilities"', html)
            self.assertNotIn("cdn.tailwindcss.com", html)

    def test_exact_atm_requires_both_prices(self):
        cases = {}
        for side in ("CE", "PE"):
            for missing in ("ce", "pe", "row", "zero"):
                snap = fixture_snapshot(side)
                strike = round(snap.spot / NIFTY_STRIKE_STEP) * NIFTY_STRIKE_STEP
                atm = next(r for r in snap.option_chain if r.strike == strike)
                if missing == "row":
                    snap.option_chain.remove(atm)
                elif missing == "zero":
                    setattr(atm, f"{side.lower()}_ltp", 0)
                else:
                    # A missing broker quote can still have a positive placeholder LTP.
                    setattr(atm, f"{missing}_has_price", False)
                    setattr(atm, f"{missing}_ltp", 0.05)
                    setattr(atm, f"{missing}_prev_ltp", 0.05)
                cases[side, missing] = snap

        def check(_, ev):
            self.assert_blocked(ev)
            self.assertEqual(ev["oc_confidence"], 0)

        self.check_both_engines(cases, check)

    def test_active_premium_must_hold_reference_and_have_a_price_history(self):
        cases = {}
        for side in ("CE", "PE"):
            for fraction in (0.985, 0.984, 0):
                snap = fixture_snapshot(side)
                strike = evaluate_scanner(snap).atm_strike
                atm = next(r for r in snap.option_chain if r.strike == strike)
                ltp = getattr(atm, f"{side.lower()}_ltp")
                setattr(atm, f"{side.lower()}_prev_ltp", ltp / fraction if fraction else 0)
                cases[side, fraction] = snap

        def check(case, ev):
            side, fraction = case
            expected = "STRONG BUY" if side == "CE" else "STRONG SELL"
            self.assertEqual(ev["signal"], expected if fraction == 0.985 else "NEUTRAL")
            self.assertEqual(ev["gates"]["Premium & volatility"], fraction == 0.985)

        self.check_both_engines(cases, check)

    def test_feed_block_prevents_directional_and_condor_tickets(self):
        reason = "Waiting for current broker quotes"
        cases = {side: replace(fixture_snapshot(side), entry_block_reason=reason) for side in ("CE", "PE", "chop")}

        def check(_, ev):
            self.assert_blocked(ev)
            self.assertEqual(ev["entry_block_reason"], reason)

        self.check_both_engines(cases, check)

    def test_debit_spread_requires_a_quoted_hedge_and_valid_debit(self):
        cases = {}
        for side in ("CE", "PE"):
            snap = replace(fixture_snapshot(side), india_vix=23, iv_percentile=85)
            long, short = evaluate_scanner(snap).trade_ticket.legs
            cases[side, "valid"] = snap
            missing = [r for r in snap.option_chain if r.strike != short.strike]
            cases[side, "missing leg"] = replace(snap, option_chain=missing)
            prices = {"small debit": long.ltp - 7.35, "unquoted": 0.05, "zero debit": long.ltp, "credit": long.ltp + 1}
            if long.ltp > abs(long.strike - short.strike):
                prices["excess debit"] = 0.05
            for label, price in prices.items():
                changes = {f"{side.lower()}_ltp": price, f"{side.lower()}_has_price": label != "unquoted"}
                chain = [replace(r, **changes) if r.strike == short.strike else r for r in snap.option_chain]
                cases[side, label] = replace(snap, option_chain=chain)

        def check(case, ev):
            _, label = case
            if label in ("valid", "small debit"):
                ticket = ev["trade_ticket"]
                self.assertEqual(ticket["strategy_kind"], "DEBIT_SPREAD")
                long, short = ticket["legs"]
                self.assertAlmostEqual(ticket["spread_net_debit"], long["ltp"] - short["ltp"], places=2)
                self.assertEqual(ticket["max_risk_per_lot"], ticket["capital_per_lot"])
            else:
                self.assert_blocked(ev)

        self.check_both_engines(cases, check)

    def test_inferred_futures_are_not_independent_confirmation(self):
        snap = fixture_snapshot("CE")
        cases = {source: replace(snap, futures_source=source) for source in ("estimated", "synthetic", "unknown", "quoted")}

        def check(source, ev):
            futures = next(f for f in ev["factors"] if f["id"] == 14)
            self.assertEqual(futures["score"] == 0, source != "quoted")

        self.check_both_engines(cases, check)

    def test_flow_threshold_and_direction(self):
        cases = {}
        for side, sign in (("CE", 1), ("PE", -1)):
            snap = fixture_snapshot(side)
            cases[side, "unavailable"] = snap
            for flow, change in (("flat", 0), ("support", sign * 0.08), ("reverse", -sign * 0.08)):
                prev = [replace(r, ce_oi=round(r.ce_oi * (1 + change)), pe_oi=round(r.pe_oi * (1 - change)))
                        for r in snap.option_chain]
                cases[side, flow] = replace(snap, option_chain_prev=prev)

        def check(case, ev):
            side, flow = case
            self.assertEqual(ev["strong_side"], side)
            self.assertEqual(ev["oc_flow_available"], flow != "unavailable")
            self.assertEqual(ev["threshold_adjustments"]["flow"], {"support": -2.5, "reverse": 3.5}.get(flow, 0))
            if flow == "reverse":
                self.assertTrue(ev["oc_flow_reversal"])
                self.assertEqual(ev["signal"], "NEUTRAL")
                self.assertEqual(ev["trade_ticket"]["strategy_kind"], "NONE")
            else:
                self.assertEqual(ev["signal"], "STRONG BUY" if side == "CE" else "STRONG SELL")

        self.check_both_engines(cases, check)

    def test_thin_oi_downgrades_a_high_score_to_moderate(self):
        cases = {side: fixture_snapshot(side) for side in ("CE", "PE")}
        for snap in cases.values():
            for row in snap.option_chain:
                row.ce_chg_oi = round(row.ce_chg_oi * 0.02)
                row.pe_chg_oi = round(row.pe_chg_oi * 0.02)

        def check(side, ev):
            self.assertEqual(ev["signal"], "BUY" if side == "CE" else "SELL")
            self.assertEqual([gate for gate, passed in ev["gates"].items() if not passed], ["Option chain"])

        self.check_both_engines(cases, check)

    def test_session_and_range_thresholds(self):
        cases = {time: fixture_snapshot("CE", time) for time in ("09:20", "10:15", "12:15", "15:06")}
        for move in (1.0, 1.2):
            snap = fixture_snapshot("CE", "12:15")
            opening = snap.candles[session_start_index(snap.candles)]
            opening.open = snap.spot - move * evaluate_scanner(snap).expected_move_pts
            opening.low = min(opening.low, opening.open)
            cases[move] = snap

        def check(case, ev):
            if case == "15:06":
                self.assertEqual(ev["signal"], "NEUTRAL")
                return
            self.assertEqual(ev["threshold_adjustments"]["session"], {"09:20": 10, "10:15": 0}.get(case, 7))
            self.assertEqual(ev["threshold_adjustments"]["range"], 6 if case in (1.0, 1.2) else 0)
            if case == 1.2:
                self.assertEqual(ev["signal"], "NEUTRAL")

        self.check_both_engines(cases, check)
