"""Deterministic tests of the scanner's live-feed boundary. No network or real clock."""
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from app_server import IST, LiveScannerEngine
from nse_live_server import build_synthetic_snapshot


class TradingClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.current.astimezone(tz) if tz else cls.current.replace(tzinfo=None)


class TestLiveFeed(unittest.TestCase):
    def setUp(self):
        TradingClock.current = datetime(2026, 12, 7, 11, 15, tzinfo=IST)
        clock = patch("app_server.datetime", TradingClock)
        clock.start()
        self.addCleanup(clock.stop)
        adapters = patch("app_server.get_broker_adapter")
        self.factory = adapters.start()
        self.addCleanup(adapters.stop)
        self.fetch = self.factory.return_value.fetch_market_snapshot
        self.snap = build_synthetic_snapshot("bull_breakout", seed=7, bars=25)
        self.snap.futures_source = "quoted"
        for bar in self.snap.candles:
            bar.date = "2026-12-07"
        self.fetch.return_value = self.snap
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.journal = Path(directory.name) / "journal.json"

    def engine(self, broker="upstox", timeframe=5):
        return LiveScannerEngine(broker=broker, expiry_iso="2026-12-08",
                                 timeframe_min=timeframe, journal_path=self.journal)

    def assert_blocked(self, payload, reason):
        self.assertIn(reason, payload["entry_block_reason"])
        ev = payload["evaluation"]
        self.assertEqual(ev["signal"], "NEUTRAL")
        self.assertEqual(ev["trade_ticket"]["strategy_kind"], "NONE")
        self.assertEqual(ev["entry_block_reason"], payload["entry_block_reason"])
        self.assertFalse(ev["gates"]["Feed & session"])

    def test_live_start_failure_and_recovery_never_trade_the_seed(self):
        engine = self.engine()
        self.factory.assert_called_once_with("upstox", "2026-12-08", 5)
        pending = engine.get_payload()
        self.assert_blocked(pending, "Waiting for UPSTOX")
        self.assertEqual(pending["quote_broker"], "sim")
        self.assertFalse(engine.signal_journal)
        self.assertFalse(engine.signals_log)
        self.assertFalse(engine._chain_hist)
        with self.assertRaisesRegex(ValueError, "Waiting"):
            engine.open_paper_trade(option_type="CE")

        live = engine.step()
        self.assertEqual(live["entry_block_reason"], "")
        self.assertEqual(live["evaluation"]["signal"], "STRONG BUY")
        self.assertEqual(live["live_snapshot_at"], "2026-12-07 11:15:00")
        self.assertEqual(live["quote_broker"], "upstox")
        self.assertEqual(live["iv_percentile"], self.snap.iv_percentile)
        self.assertEqual(live["india_vix_chg_pct"], self.snap.india_vix_chg_pct)
        self.assertEqual(live["oi_shift_score"], self.snap.oi_shift_score)
        self.assertTrue(engine._chain_hist)
        journal = deepcopy(engine.signal_journal)
        position = engine.open_paper_trade(option_type="CE")
        before = deepcopy(position)
        self.fetch.side_effect = RuntimeError("connection lost")
        failed = engine.step(force_new_bar=True)
        self.assert_blocked(failed, "connection lost")
        self.assertEqual(failed["candles"], live["candles"])
        self.assertEqual(failed["option_chain"], live["option_chain"])
        self.assertFalse(engine._chain_hist)
        self.assertEqual(engine.signal_journal, journal)
        self.assertEqual(position, before)
        with self.assertRaisesRegex(ValueError, "connection lost"):
            engine.open_strategy_trade(ticket_override=live["evaluation"]["trade_ticket"])

        self.fetch.side_effect = None
        recovered = engine.step()
        self.assertIsNone(recovered["warning"])
        self.assertEqual(recovered["evaluation"]["signal"], "STRONG BUY")
        self.assertFalse(recovered["evaluation"]["oc_flow_available"])

    def test_transition_while_paused_and_wrong_expiry(self):
        engine = self.engine("sim")
        pending = engine.apply_control({"broker": "dhan", "playing": False})
        self.assert_blocked(pending, "Waiting for DHAN")
        self.assertFalse(engine.signals_log)
        self.assertFalse(any(m.get("signal") for m in engine.bar_meta))
        self.assertFalse(engine._chain_hist)
        fresh = engine.step()
        self.assertEqual(fresh["quote_broker"], "dhan")
        position = engine.open_paper_trade(option_type="CE")
        before = deepcopy(position)
        pending = engine.apply_control({"expiry_iso": "2026-12-15", "macro": {"fii_cash_cr": 1000}})
        self.assert_blocked(pending, "2026-12-15")
        self.assertEqual(pending["quote_expiry_iso"], "2026-12-08")
        self.assertEqual(pending["expiry_label"], "08 Dec 2026")
        self.assertFalse(engine._chain_hist)
        self.assert_blocked(engine.step(), "Expiry mismatch")
        self.snap.expiry_label = "15 Dec 2026"
        for row in self.snap.option_chain:
            row.ce_ltp *= 2
        switched = engine.step()
        self.assertEqual(switched["entry_block_reason"], "")
        self.assertEqual(switched["quote_expiry_iso"], "2026-12-15")
        self.assertEqual(position, before)
        sim = engine.apply_control({"broker": "sim"})
        self.assertEqual(sim["entry_block_reason"], "")
        self.assertEqual(sim["futures_source"], "simulated")
        self.assertIsNone(sim["live_snapshot_at"])

    def test_stale_payload_and_control_cannot_reactivate_a_signal(self):
        engine = self.engine()
        engine.step()
        TradingClock.current += timedelta(seconds=61)
        with self.assertRaisesRegex(ValueError, "stale"):
            engine.open_paper_trade(option_type="CE")
        self.assert_blocked(engine.get_payload(), "stale")
        self.assert_blocked(engine.apply_control({"reset_macro": True}), "stale")
        self.assertEqual(engine.step()["entry_block_reason"], "")
        TradingClock.current += timedelta(minutes=15)
        self.assert_blocked(engine.step(), "stale")
        self.assertEqual(engine.candles[-1].timestamp, "11:15")
        self.snap.candles[-1].date = "2026-12-04"
        self.assert_blocked(engine.step(), "stale")

    def test_snapshot_must_be_live_unexpired_and_in_session(self):
        engine = self.engine()
        self.snap.futures_source = "simulated"
        self.assert_blocked(engine.step(), "simulated")
        self.snap.futures_source = "synthetic"  # A real parity-derived futures price.
        self.assertEqual(engine.step()["entry_block_reason"], "")
        self.snap.spot = float("nan")
        self.assert_blocked(engine.step(), "invalid spot")
        self.snap.spot = self.snap.candles[-1].close
        TradingClock.current = TradingClock.current.replace(hour=15, minute=6)
        self.snap.candles[-1].timestamp = "15:05"
        self.assert_blocked(engine.step(), "closing cutoff")
        TradingClock.current = TradingClock.current.replace(hour=16)
        self.assert_blocked(engine.step(), "outside regular trading hours")
        TradingClock.current += timedelta(days=2)
        self.assert_blocked(engine.step(), "expired")

    def test_nse_outage_and_display_only_history(self):
        engine = self.engine("nse")
        with patch("app_server.fetch_nse_option_chain_live", return_value=None):
            self.assert_blocked(engine.step(), "No market snapshot")
        raw = {"records": {"underlyingValue": 26000, "data": [
            {"expiryDate": "08-Dec-2026", "strikePrice": 26000,
             "CE": {"lastPrice": 182, "impliedVolatility": 14},
             "PE": {"lastPrice": 175, "impliedVolatility": 15}},
        ]}}
        with patch("app_server.fetch_nse_option_chain_live", return_value=raw), \
                patch("nse_live_server.datetime", TradingClock):
            display = engine.step()
            self.assert_blocked(display, "Candle history is simulated")
            self.assertEqual(display["spot"], 26000)
            self.assertFalse(engine.signal_journal)
            self.assertFalse(engine._chain_hist)
            wrong = engine.apply_control({"expiry_iso": "2026-12-15", "step_bar": True})
            self.assert_blocked(wrong, "No market snapshot")
            self.assertEqual(wrong["quote_expiry_iso"], "2026-12-08")

    def test_manual_entries_require_the_requested_leg_but_no_scanner_signal(self):
        engine = self.engine()
        atm = 50 * round(self.snap.spot / 50)
        row = next(r for r in self.snap.option_chain if r.strike == atm)
        row.ce_has_price = False
        payload = engine.step()
        self.assertEqual(payload["evaluation"]["signal"], "NEUTRAL")
        self.assertFalse(payload["live_moneyness"]["ce"]["atm"]["has_price"])
        with self.assertRaisesRegex(ValueError, "Missing price"):
            engine.open_paper_trade(option_type="CE", moneyness="atm")
        self.assertEqual(engine.open_paper_trade(option_type="PE", moneyness="atm").strike, atm)
        self.snap.option_chain.remove(row)
        engine.step()
        with self.assertRaisesRegex(ValueError, "Missing price"):
            engine.open_paper_trade(option_type="PE", moneyness="atm")

    def test_live_spread_ignores_old_ticket_prices_and_requires_both_legs(self):
        engine = self.engine()
        atm = 50 * round(self.snap.spot / 50)
        long = next(r for r in self.snap.option_chain if r.strike == atm)
        hedge = next(r for r in self.snap.option_chain if r.strike == atm + 100)
        ticket = {
            "strategy_kind": "DEBIT_SPREAD", "option_type": "CE", "spread_net_debit": 1.0,
            "legs": [
                {"strike": long.strike, "option_type": "CE", "side": "BUY", "ltp": 101},
                {"strike": hedge.strike, "option_type": "CE", "side": "SELL", "ltp": 100},
            ],
        }
        engine.step()
        engine.latest_eval["trade_ticket"] = {}
        pos = engine.open_strategy_trade(ticket_override=ticket)
        self.assertEqual(pos.entry_ltp, round(long.ce_ltp - hedge.ce_ltp, 2))
        before = deepcopy(pos)
        hedge.ce_has_price = False
        long.ce_ltp *= 2
        engine.step()
        self.assertEqual(pos, before)
        engine.latest_eval["trade_ticket"] = {}
        with self.assertRaisesRegex(ValueError, "Missing live price"):
            engine.open_strategy_trade(ticket_override=ticket)

    def test_closing_cutoff_uses_clock_even_if_the_candle_opened_earlier(self):
        engine = self.engine(timeframe=30)
        engine.step()
        position = engine.open_paper_trade(option_type="CE")
        TradingClock.current = TradingClock.current.replace(hour=15, minute=6)
        self.snap.candles[-1].timestamp = "14:45"
        self.assert_blocked(engine.step(), "closing cutoff")
        TradingClock.current = TradingClock.current.replace(minute=20)
        self.snap.candles[-1].timestamp = "15:15"
        self.assert_blocked(engine.step(), "closing cutoff")
        self.assertEqual(position.status, "EOD_SQUARE_OFF")
        self.assertEqual(position.closed_at, "15:20")

    def test_chain_velocity_uses_elapsed_minutes_and_isolates_context(self):
        engine = self.engine(timeframe=30)
        engine.step()
        first = engine.option_chain
        self.fetch.return_value = deepcopy(self.snap)
        TradingClock.current += timedelta(minutes=10)
        engine.step()
        self.assertIsNone(engine._prev_chain_for_velocity())
        TradingClock.current += timedelta(minutes=5)
        engine.step()
        self.assertEqual(engine.candles[-1].timestamp, "11:15")
        self.assertIs(engine._prev_chain_for_velocity(), first)
        engine.apply_control({"timeframe_min": 15})
        self.assertIsNone(engine._prev_chain_for_velocity())
        engine.apply_control({"broker": "fyers"})
        self.assertFalse(engine._chain_hist)
        self.assertIsNone(engine._prev_chain_for_velocity())

    def test_simulator_does_not_round_two_ten_minute_bars_to_fifteen(self):
        engine = self.engine("sim", timeframe=10)
        self.assertIsNone(engine._prev_chain_for_velocity())
        engine.apply_control({"timeframe_min": 5})
        self.assertIsNone(engine._prev_chain_for_velocity())
        for _ in range(3):
            engine.step(force_new_bar=True)
        self.assertIsNotNone(engine._prev_chain_for_velocity())


if __name__ == "__main__":
    unittest.main()
