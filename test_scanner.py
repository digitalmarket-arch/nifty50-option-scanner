"""Comprehensive unit & full-stack tests for v4.0 32-factor Pro Quant scanner, broker adapters, Multi-Leg Playbook, Portfolio Greeks & 3-way backtester."""

import gzip
import json
import os
import sys
import tempfile
import threading
import types
import unittest
import urllib.request
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from pathlib import Path

from backtest_engine import run_ab_backtest
from broker_adapters import (
    BROWSER_USER_AGENT,
    BrokerAuthError,
    BrokerConfig,
    DhanHQAdapter,
    FyersAdapter,
    IST,
    LiveCandleAggregator,
    UpstoxAdapter,
    ZerodhaKiteAdapter,
    _browser_headers,
    _http_json,
    broker_status_summary,
    get_broker_adapter,
    solve_implied_volatility,
)
from nse_live_server import ScannerHTTPHandler, ScannerService, build_synthetic_snapshot
from scoring_engine import (
    NIFTY_LOT_SIZE,
    black_scholes_greeks,
    black_scholes_vega,
    classify_market_regime,
    classify_nse_session,
    compute_gamma_flip_strike,
    compute_max_pain,
    compute_realized_volatility,
    evaluate_scanner,
    oi_flow_conviction,
    option_chain_data_quality,
    recent_oi_velocity,
    resample_htf_candles,
    writer_centric_quadrant,
)


class TestNifty50OptionScannerV4(unittest.TestCase):
    def test_black_scholes_vega_and_iv_solver_roundtrip(self) -> None:
        spot, strike, t, vol = 25900.0, 25950.0, 7.0 / 365.0, 0.165
        ce_p, ce_d, ce_g, ce_th = black_scholes_greeks(spot, strike, t, vol, option_type="CE")
        pe_p, pe_d, pe_g, pe_th = black_scholes_greeks(spot, strike, t, vol, option_type="PE")
        vega = black_scholes_vega(spot, strike, t, vol)
        self.assertAlmostEqual(ce_d - pe_d, 1.0, places=3)
        self.assertAlmostEqual(ce_g, pe_g, places=5)
        self.assertLess(ce_th, 0.0)
        self.assertLess(pe_th, 0.0)
        self.assertGreater(vega, 5.0)

        self.assertAlmostEqual(solve_implied_volatility(ce_p, spot, strike, t, "CE"), 16.5, delta=0.15)
        self.assertAlmostEqual(solve_implied_volatility(pe_p, spot, strike, t, "PE"), 16.5, delta=0.15)

    def test_exactly_32_factors_and_dynamic_regime_100_weight(self) -> None:
        snap = build_synthetic_snapshot("adaptive", seed=101)
        for dte, vix, adx_case in [(0.5, 15.0, "EXPIRY_GAMMA"), (5.0, 21.0, "HIGH_VIX_EVENT"), (5.0, 14.5, "NORMAL")]:
            snap.dte_days = dte
            snap.india_vix = vix
            res = evaluate_scanner(snap)
            self.assertEqual(len(res.factors), 32)
            self.assertAlmostEqual(sum(f.weight for f in res.factors), 100.0, places=3)
            self.assertEqual(res.bullish_count + res.bearish_count + res.neutral_count, 32)
            self.assertEqual(res.trade_ticket.lot_size, NIFTY_LOT_SIZE)
            self.assertEqual(len(res.gates), 9)
            if adx_case != "NORMAL":
                self.assertEqual(res.market_regime, adx_case)

    def test_realized_vol_and_gamma_flip_helpers(self) -> None:
        snap = build_synthetic_snapshot("bull_breakout", seed=7)
        rv = compute_realized_volatility(snap.candles, timeframe_min=5)
        self.assertGreaterEqual(rv, 6.0)
        self.assertLessEqual(rv, 48.0)
        gflip = compute_gamma_flip_strike(snap.option_chain, snap.spot)
        self.assertGreaterEqual(gflip, min(r.strike for r in snap.option_chain) - 50)
        self.assertLessEqual(gflip, max(r.strike for r in snap.option_chain) + 50)
        reg, wts = classify_market_regime(dte_days=0.8, vix=15.0, iv_percentile=40.0, adx=22.0, htf_score=0.5)
        self.assertEqual(reg, "EXPIRY_GAMMA")
        self.assertAlmostEqual(sum(wts.values()), 100.0, places=4)

    def test_bull_breakout_triggers_strong_buy(self) -> None:
        snap = build_synthetic_snapshot("bull_breakout", seed=7)
        snap.candles[-1].timestamp = "10:15"
        res = evaluate_scanner(snap)
        self.assertEqual(res.signal, "STRONG BUY")
        self.assertEqual(res.htf_bias, "BULLISH")
        self.assertGreaterEqual(res.composite_score, 45.0)
        self.assertEqual(res.trade_ticket.option_type, "CE")
        self.assertGreater(res.trade_ticket.target_1_premium, res.trade_ticket.ltp)
        self.assertLess(res.trade_ticket.stop_loss_premium, res.trade_ticket.ltp)

    def test_bear_distribution_asymmetric_vega_and_panic_spread(self) -> None:
        snap = build_synthetic_snapshot("bear_distribution", seed=11)
        snap.candles[-1].timestamp = "14:00"
        # Normal bear expansion (VIX 18.5 < 21.5): keeps Naked ITM Put convexity for Delta+Vega tailwind
        snap.india_vix = 18.5
        snap.iv_percentile = 58.0
        res_naked = evaluate_scanner(snap)
        self.assertEqual(res_naked.signal, "STRONG SELL")
        self.assertEqual(res_naked.trade_ticket.strategy_kind, "NAKED_LONG")

        # Panic IV (VIX 22.8 >= 21.5): automatically switches to 250pt Bear Put Debit Spread
        snap.india_vix = 22.8
        snap.iv_percentile = 84.0
        res_panic = evaluate_scanner(snap)
        self.assertEqual(res_panic.trade_ticket.strategy_kind, "DEBIT_SPREAD")
        self.assertEqual(len(res_panic.trade_ticket.legs), 2)
        self.assertIsNotNone(res_panic.trade_ticket.spread_net_debit)

    def test_high_iv_bull_auto_recommends_200pt_debit_spread(self) -> None:
        snap = build_synthetic_snapshot("bull_breakout", seed=7)
        snap.candles[-1].timestamp = "10:15"
        snap.india_vix = 21.2
        snap.iv_percentile = 78.0
        res = evaluate_scanner(snap)
        self.assertEqual(res.trade_ticket.strategy_kind, "DEBIT_SPREAD")
        self.assertIn("BULL CALL DEBIT SPREAD", res.trade_ticket.strategy_mode)
        self.assertEqual(len(res.trade_ticket.legs), 2)
        self.assertIsNotNone(res.trade_ticket.spread_hedge_contract)
        self.assertIsNotNone(res.trade_ticket.spread_net_debit)

    def test_theta_chop_suppressed_to_neutral_with_iron_condor_playbook(self) -> None:
        snap = build_synthetic_snapshot("theta_chop", seed=19)
        snap.candles[-1].timestamp = "12:15"
        res = evaluate_scanner(snap)
        self.assertEqual(res.signal, "NEUTRAL")
        self.assertEqual(res.trade_ticket.option_type, "NONE")
        self.assertEqual(res.trade_ticket.strategy_kind, "IRON_CONDOR")
        self.assertEqual(len(res.trade_ticket.legs), 4)
        self.assertGreater(res.trade_ticket.net_credit or 0.0, 5.0)
        self.assertGreater(res.trade_ticket.pop_est_pct or 0.0, 40.0)

    def test_nse_closing_cutoff_blocks_fresh_option_entry(self) -> None:
        self.assertEqual(classify_nse_session("15:15")[2], True)
        self.assertEqual(classify_nse_session("12:30")[0], "MIDDAY_THETA_TRAP")
        snap = build_synthetic_snapshot("bull_breakout", seed=7)
        snap.candles[-1].timestamp = "15:15"
        res = evaluate_scanner(snap)
        self.assertEqual(res.signal, "NEUTRAL")
        self.assertEqual(res.session_regime, "CLOSING_CUTOFF")
        self.assertEqual(res.trade_ticket.strategy_kind, "NONE")

    def test_htf_15m_resampler(self) -> None:
        snap = build_synthetic_snapshot("bull_breakout", seed=7, bars=60)
        htf = resample_htf_candles(snap.candles, group_size=3)
        self.assertEqual(len(htf), 20)
        self.assertEqual(htf[0].open, snap.candles[0].open)
        self.assertEqual(htf[0].close, snap.candles[2].close)

    def test_max_pain_within_chain_strikes(self) -> None:
        snap = build_synthetic_snapshot("adaptive", seed=5)
        self.assertIn(compute_max_pain(snap.option_chain), [r.strike for r in snap.option_chain])

    def test_3way_walk_forward_backtest_v4_beats_v2_and_v3(self) -> None:
        bt = run_ab_backtest(sessions=5, seed=2026)
        self.assertEqual(bt["bars_tested"], 375)
        v2, v3, v4 = bt["v2_baseline"], bt["v3_upgraded"], bt["v4_pro"]
        self.assertGreater(v4["net_pnl_rs"], v3["net_pnl_rs"])
        self.assertGreater(v4["net_pnl_rs"], v2["net_pnl_rs"])
        self.assertGreater(v4["profit_factor"], v3["profit_factor"])
        self.assertLess(v4["max_drawdown_rs"], v3["max_drawdown_rs"])


class TestIndianBrokerAdapters(unittest.TestCase):
    def test_live_candle_aggregator_buckets_5m_ticks(self) -> None:
        agg = LiveCandleAggregator(timeframe_min=5)
        agg.on_tick(25900.0, 5000, datetime(2026, 12, 1, 9, 16, 10, tzinfo=IST))
        agg.on_tick(25925.0, 4000, datetime(2026, 12, 1, 9, 19, 45, tzinfo=IST))
        agg.on_tick(25918.0, 3000, datetime(2026, 12, 1, 9, 20, 5, tzinfo=IST))
        bars = agg.snapshot()
        self.assertEqual(len(bars), 2)
        self.assertEqual(bars[0].high, 25925.0)

    def test_zerodha_kite_quote_parser(self) -> None:
        s_map = {25900: ("NFO:NIFTY26D0825900CE", "NFO:NIFTY26D0825900PE")}
        quotes = {
            "NFO:NIFTY26D0825900CE": {"last_price": 182.5, "ohlc": {"close": 165.0}, "oi": 3800000, "oi_day_low": 3400000, "buy_quantity": 9500, "sell_quantity": 5200},
            "NFO:NIFTY26D0825900PE": {"last_price": 168.0, "ohlc": {"close": 185.0}, "oi": 4500000, "oi_day_low": 3900000, "buy_quantity": 4800, "sell_quantity": 8100},
        }
        rows = ZerodhaKiteAdapter.parse_zerodha_quotes(quotes, s_map, 25900.0, dte_days=5.0)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].pe_chg_oi, 600000)

    def test_futures_quote_and_missing_side_provenance(self) -> None:
        adapter = ZerodhaKiteAdapter(BrokerConfig(broker="zerodha", expiry_iso="2026-12-08"))
        spot = 25900.0
        symbols = {25900: ("call", "put")}
        quotes = {"call": {"last_price": 88.0}, "put": {"last_price": 80.0}}

        def snapshot(price):
            rows = adapter.parse_zerodha_quotes(quotes, symbols, spot, dte_days=5)
            return adapter._finalize_snapshot(spot, spot, spot, spot, price, 0, 0, 15, 0,
                                              [], rows, adapter._default_fundamentals(), "NFO:NIFTY-FUT")

        quoted = snapshot(spot + 15)
        self.assertEqual((quoted.futures_source, quoted.futures_price, quoted.futures_contract),
                         ("quoted", 25915, "NFO:NIFTY-FUT"))
        synthetic = snapshot(None)
        self.assertEqual((synthetic.futures_source, synthetic.futures_price), ("synthetic", 25908))
        del quotes["put"]
        missing = snapshot(None)
        self.assertFalse(missing.option_chain[0].pe_has_price)
        self.assertEqual((missing.futures_source, missing.futures_contract), ("estimated", ""))

    def test_dhan_v2_option_chain_parser(self) -> None:
        payload = {
            "data": {
                "last_price": 25900.0,
                "oc": {
                    "25900.000000": {
                        "ce": {"last_price": 185.0, "previous_close_price": 170.0, "oi": 4100000, "previous_oi": 3800000, "implied_volatility": 15.6, "top_bid_quantity": 6500, "top_ask_quantity": 4200, "greeks": {"delta": 0.53, "gamma": 0.0008, "theta": -18.5}},
                        "pe": {"last_price": 162.0, "previous_close_price": 176.0, "oi": 4900000, "previous_oi": 4200000, "implied_volatility": 16.2, "top_bid_quantity": 5100, "top_ask_quantity": 6200, "greeks": {"delta": -0.47, "gamma": 0.0008, "theta": -17.9}},
                    }
                },
            }
        }
        spot, rows = DhanHQAdapter.parse_dhan_option_chain(payload, dte_days=5.0)
        self.assertEqual(spot, 25900.0)
        self.assertEqual(rows[0].ce_delta, 0.53)

    def test_upstox_v2_option_chain_parser(self) -> None:
        payload = {
            "data": [
                {
                    "strike_price": 25900,
                    "underlying_spot_price": 25905.0,
                    "call_options": {"market_data": {"ltp": 190.0, "close_price": 172.0, "oi": 3500000, "prev_oi": 3400000, "bid_qty": 7200, "ask_qty": 4900}, "option_greeks": {"iv": 15.8, "delta": 0.54, "gamma": 0.0008, "theta": -19.0}},
                    "put_options": {"market_data": {"ltp": 159.0, "close_price": 175.0, "oi": 4600000, "prev_oi": 4000000, "bid_qty": 4500, "ask_qty": 7100}, "option_greeks": {"iv": 16.4, "delta": -0.46, "gamma": 0.0008, "theta": -18.2}},
                }
            ]
        }
        spot, rows = UpstoxAdapter.parse_upstox_option_chain(payload, dte_days=5.0)
        self.assertEqual(spot, 25905.0)
        self.assertEqual(rows[0].pe_chg_oi, 600000)

    def test_fyers_v3_option_chain_parser(self) -> None:
        payload = {
            "data": {
                "indiavixData": {"ltp": 15.75, "ltpchp": -2.49},
                "optionsChain": [
                    {"option_type": "", "strike_price": -1, "ltp": 25895.0},
                    {"option_type": "CE", "strike_price": 25900, "ltp": 180.0, "ltpch": 15.0, "oi": 3600000, "oich": -120000, "volume": 500000},
                    {"option_type": "PE", "strike_price": 25900, "ltp": 166.0, "ltpch": -18.0, "oi": 4800000, "oich": 540000, "volume": 620000},
                ],
            }
        }
        spot, vix, _, rows = FyersAdapter.parse_fyers_option_chain(payload, dte_days=5.0)
        self.assertEqual(spot, 25895.0)
        self.assertEqual(vix, 15.75)
        self.assertEqual(rows[0].pe_chg_oi, 540000)

    def test_browser_headers_and_http_json_user_agent_gzip_and_error_body(self) -> None:
        hdrs = _browser_headers({"Authorization": "APP-100:tok123"})
        self.assertEqual(hdrs["User-Agent"], BROWSER_USER_AGENT)
        self.assertTrue(hdrs["User-Agent"].startswith("Mozilla/5.0"))
        self.assertNotIn("Python-urllib", hdrs["User-Agent"])
        self.assertEqual(hdrs["Authorization"], "APP-100:tok123")

        captured_headers: list[dict[str, str]] = []

        class _MockHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                captured_headers.append({k.lower(): v for k, v in self.headers.items()})
                if self.path == "/plain":
                    body = json.dumps({"ok": True, "ua": self.headers.get("User-Agent", "")}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/gzip":
                    body = gzip.compress(json.dumps({"compressed": True, "val": 42}).encode("utf-8"))
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Encoding", "gzip")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    body = json.dumps({"s": "error", "message": "Cloudflare blocked"}).encode("utf-8")
                    self.send_response(403)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), _MockHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}"
        orig_requests = sys.modules.get("requests", ...)
        try:
            # 1. Default transport (requests if installed, else urllib)
            plain = _http_json(f"{base}/plain", {"Authorization": "APP-100:tok123"}, timeout=3)
            self.assertTrue(plain["ok"])
            self.assertEqual(plain["ua"], BROWSER_USER_AGENT)
            self.assertEqual(_http_json(f"{base}/gzip", {}, timeout=3)["val"], 42)
            with self.assertRaises(RuntimeError) as ctx:
                _http_json(f"{base}/forbidden", {}, timeout=3)
            self.assertIn("HTTP 403", str(ctx.exception))
            self.assertIn("Cloudflare blocked", str(ctx.exception))

            # 2. Force pure stdlib urllib fallback (no requests installed)
            sys.modules["requests"] = None  # type: ignore[assignment]
            plain_urllib = _http_json(f"{base}/plain", {"Authorization": "APP-100:tok123"}, timeout=3)
            self.assertEqual(plain_urllib["ua"], BROWSER_USER_AGENT)
            self.assertEqual(_http_json(f"{base}/gzip", {}, timeout=3)["val"], 42)
            with self.assertRaises(RuntimeError) as ctx2:
                _http_json(f"{base}/forbidden", {}, timeout=3)
            self.assertIn("HTTP 403", str(ctx2.exception))
            self.assertIn("Cloudflare blocked", str(ctx2.exception))

            for seen in captured_headers:
                self.assertTrue(seen.get("user-agent", "").startswith("Mozilla/5.0"))
                self.assertNotIn("Python-urllib", seen.get("user-agent", ""))
        finally:
            if orig_requests is ...:
                sys.modules.pop("requests", None)
            else:
                sys.modules["requests"] = orig_requests  # type: ignore[assignment]
            server.shutdown()
            server.server_close()

    def test_fyers_credentials_normalization(self) -> None:
        orig_app = os.environ.get("FYERS_APP_ID")
        orig_tok = os.environ.get("FYERS_ACCESS_TOKEN")
        try:
            # Bare JWT + App ID
            os.environ["FYERS_APP_ID"] = "ABC123-100"
            os.environ["FYERS_ACCESS_TOKEN"] = "eyJ_bare_jwt"
            self.assertTrue(FyersAdapter.is_configured())
            self.assertEqual(FyersAdapter._clean_credentials(), ("ABC123-100", "eyJ_bare_jwt", "ABC123-100:eyJ_bare_jwt"))

            # APP_ID:JWT already prefixed -> no double APP_ID:APP_ID:
            os.environ["FYERS_ACCESS_TOKEN"] = "ABC123-100:eyJ_prefixed_jwt"
            self.assertEqual(FyersAdapter._clean_credentials(), ("ABC123-100", "eyJ_prefixed_jwt", "ABC123-100:eyJ_prefixed_jwt"))

            # Combined APP_ID:JWT with blank FYERS_APP_ID
            os.environ["FYERS_APP_ID"] = ""
            self.assertTrue(FyersAdapter.is_configured())
            self.assertEqual(FyersAdapter._clean_credentials(), ("ABC123-100", "eyJ_prefixed_jwt", "ABC123-100:eyJ_prefixed_jwt"))

            # Missing credentials -> BrokerAuthError
            os.environ["FYERS_APP_ID"] = ""
            os.environ["FYERS_ACCESS_TOKEN"] = ""
            self.assertFalse(FyersAdapter.is_configured())
            with self.assertRaises(BrokerAuthError):
                FyersAdapter(BrokerConfig(broker="fyers")).require_credentials()
        finally:
            if orig_app is None:
                os.environ.pop("FYERS_APP_ID", None)
            else:
                os.environ["FYERS_APP_ID"] = orig_app
            if orig_tok is None:
                os.environ.pop("FYERS_ACCESS_TOKEN", None)
            else:
                os.environ["FYERS_ACCESS_TOKEN"] = orig_tok

    def test_fyers_official_sdk_path_and_auth_error_handling(self) -> None:
        orig_app = os.environ.get("FYERS_APP_ID")
        orig_tok = os.environ.get("FYERS_ACCESS_TOKEN")
        orig_pkg = sys.modules.get("fyers_apiv3", ...)
        orig_mod = sys.modules.get("fyers_apiv3.fyersModel", ...)

        sdk_calls: list[tuple[str, dict]] = []
        init_args: dict[str, object] = {}
        state = {"fail_auth": False}

        class _FakeFyersModel:
            def __init__(self, client_id: str, token: str, is_async: bool = False, log_path: str = "") -> None:
                init_args.update({"client_id": client_id, "token": token, "is_async": is_async, "log_path": log_path})

            def optionchain(self, data: dict) -> dict:
                sdk_calls.append(("optionchain", data))
                if state["fail_auth"]:
                    return {"s": "error", "code": -16, "message": "Could not authenticate"}
                return {
                    "s": "ok",
                    "data": {
                        "indiavixData": {"ltp": 15.75, "ltpchp": -1.2},
                        "optionsChain": [
                            {"option_type": "", "strike_price": -1, "ltp": 25900.0},
                            {"option_type": "CE", "strike_price": 25900, "ltp": 182.0, "ltpch": 12.0, "oi": 3800000, "oich": -100000, "volume": 420000},
                            {"option_type": "PE", "strike_price": 25900, "ltp": 164.0, "ltpch": -15.0, "oi": 4900000, "oich": 520000, "volume": 510000},
                        ],
                    },
                }

            def quotes(self, data: dict) -> dict:
                sdk_calls.append(("quotes", data))
                return {"s": "ok", "d": [{"n": "NSE:NIFTYBANK-INDEX", "v": {"chp": 0.65}}, {"n": "NSE:HDFCBANK-EQ", "v": {"chp": 0.85}}]}

            def history(self, data: dict) -> dict:
                sdk_calls.append(("history", data))
                base_ts = int(datetime(2026, 12, 1, 9, 15, tzinfo=IST).timestamp())
                return {
                    "s": "ok",
                    "candles": [
                        [base_ts + i * 300, 25850.0 + i * 2.0, 25860.0 + i * 2.0, 25845.0 + i * 2.0, 25855.0 + i * 2.0, 150000]
                        for i in range(25)
                    ],
                }

        fake_fyers_model_mod = types.ModuleType("fyers_apiv3.fyersModel")
        fake_fyers_model_mod.FyersModel = _FakeFyersModel  # type: ignore[attr-defined]
        fake_pkg = types.ModuleType("fyers_apiv3")
        fake_pkg.fyersModel = fake_fyers_model_mod  # type: ignore[attr-defined]

        try:
            os.environ["FYERS_APP_ID"] = "XYZ123-100"
            os.environ["FYERS_ACCESS_TOKEN"] = "XYZ123-100:eyJ_sdk_token"
            sys.modules["fyers_apiv3"] = fake_pkg
            sys.modules["fyers_apiv3.fyersModel"] = fake_fyers_model_mod

            adapter = FyersAdapter(BrokerConfig(broker="fyers", expiry_iso="2026-12-08"))
            snap = adapter.fetch_market_snapshot()
            self.assertEqual(init_args["client_id"], "XYZ123-100")
            self.assertEqual(init_args["token"], "eyJ_sdk_token")
            self.assertEqual([name for name, _ in sdk_calls], ["optionchain", "quotes", "history"])
            self.assertEqual(snap.spot, 25900.0)
            self.assertEqual(snap.india_vix, 15.75)
            self.assertEqual(len(snap.candles), 25)
            self.assertEqual(len(snap.option_chain), 1)

            state["fail_auth"] = True
            with self.assertRaises(BrokerAuthError):
                adapter.fetch_market_snapshot()
        finally:
            if orig_pkg is ...:
                sys.modules.pop("fyers_apiv3", None)
            else:
                sys.modules["fyers_apiv3"] = orig_pkg  # type: ignore[assignment]
            if orig_mod is ...:
                sys.modules.pop("fyers_apiv3.fyersModel", None)
            else:
                sys.modules["fyers_apiv3.fyersModel"] = orig_mod  # type: ignore[assignment]
            if orig_app is None:
                os.environ.pop("FYERS_APP_ID", None)
            else:
                os.environ["FYERS_APP_ID"] = orig_app
            if orig_tok is None:
                os.environ.pop("FYERS_ACCESS_TOKEN", None)
            else:
                os.environ["FYERS_ACCESS_TOKEN"] = orig_tok

    def test_fyers_urllib_fallback_sends_browser_user_agent(self) -> None:
        orig_app = os.environ.get("FYERS_APP_ID")
        orig_tok = os.environ.get("FYERS_ACCESS_TOKEN")
        orig_pkg = sys.modules.get("fyers_apiv3", ...)
        orig_req = sys.modules.get("requests", ...)
        seen_ua: list[str] = []
        seen_auth: list[str] = []

        class _MockFyersHTTP(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                seen_ua.append(self.headers.get("User-Agent", ""))
                seen_auth.append(self.headers.get("Authorization", ""))
                if self.path.startswith("/options-chain-v3"):
                    payload = {
                        "s": "ok",
                        "data": {
                            "indiavixData": {"ltp": 14.9, "ltpchp": -0.8},
                            "optionsChain": [
                                {"option_type": "", "strike_price": -1, "ltp": 25950.0},
                                {"option_type": "CE", "strike_price": 25950, "ltp": 175.0, "ltpch": 9.0, "oi": 3100000, "oich": -80000, "volume": 310000},
                                {"option_type": "PE", "strike_price": 25950, "ltp": 168.0, "ltpch": -11.0, "oi": 4400000, "oich": 410000, "volume": 400000},
                            ],
                        },
                    }
                elif self.path.startswith("/quotes"):
                    payload = {"s": "ok", "d": [{"n": "NSE:NIFTYBANK-INDEX", "v": {"chp": 0.42}}]}
                else:
                    base_ts = int(datetime(2026, 12, 1, 9, 15, tzinfo=IST).timestamp())
                    payload = {"s": "ok", "candles": [[base_ts + i * 300, 25910.0, 25960.0, 25900.0, 25950.0, 120000] for i in range(15)]}
                body = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), _MockFyersHTTP)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            os.environ["FYERS_APP_ID"] = "FALLBACK-100"
            os.environ["FYERS_ACCESS_TOKEN"] = "eyJ_fallback_jwt"
            sys.modules["fyers_apiv3"] = None  # type: ignore[assignment]
            sys.modules["requests"] = None  # type: ignore[assignment]

            adapter = FyersAdapter(BrokerConfig(broker="fyers", expiry_iso="2026-12-08"))
            adapter.BASE_URL = f"http://127.0.0.1:{port}"
            snap = adapter.fetch_market_snapshot()
            self.assertEqual(snap.spot, 25950.0)
            self.assertEqual(len(seen_ua), 3)
            self.assertTrue(all(ua == BROWSER_USER_AGENT for ua in seen_ua))
            self.assertTrue(all(a == "FALLBACK-100:eyJ_fallback_jwt" for a in seen_auth))
        finally:
            if orig_pkg is ...:
                sys.modules.pop("fyers_apiv3", None)
            else:
                sys.modules["fyers_apiv3"] = orig_pkg  # type: ignore[assignment]
            if orig_req is ...:
                sys.modules.pop("requests", None)
            else:
                sys.modules["requests"] = orig_req  # type: ignore[assignment]
            if orig_app is None:
                os.environ.pop("FYERS_APP_ID", None)
            else:
                os.environ["FYERS_APP_ID"] = orig_app
            if orig_tok is None:
                os.environ.pop("FYERS_ACCESS_TOKEN", None)
            else:
                os.environ["FYERS_ACCESS_TOKEN"] = orig_tok
            server.shutdown()
            server.server_close()

    def test_upstox_token_normalization_and_auth_guard(self) -> None:
        orig_tok = os.environ.get("UPSTOX_ACCESS_TOKEN")
        try:
            os.environ["UPSTOX_ACCESS_TOKEN"] = "eyJ_upstox_raw"
            self.assertTrue(UpstoxAdapter.is_configured())
            self.assertEqual(UpstoxAdapter._clean_token(), "eyJ_upstox_raw")

            # Accidental leading "Bearer " prefix must be stripped so Authorization never becomes "Bearer Bearer ..."
            os.environ["UPSTOX_ACCESS_TOKEN"] = "Bearer eyJ_upstox_prefixed"
            self.assertEqual(UpstoxAdapter._clean_token(), "eyJ_upstox_prefixed")
            adapter = UpstoxAdapter(BrokerConfig(broker="upstox", expiry_iso="2026-12-08"))
            hdrs = adapter._headers()
            self.assertEqual(hdrs["Authorization"], "Bearer eyJ_upstox_prefixed")
            self.assertEqual(hdrs["User-Agent"], BROWSER_USER_AGENT)

            os.environ["UPSTOX_ACCESS_TOKEN"] = "   "
            self.assertFalse(UpstoxAdapter.is_configured())
            with self.assertRaises(BrokerAuthError):
                adapter.require_credentials()
        finally:
            if orig_tok is None:
                os.environ.pop("UPSTOX_ACCESS_TOKEN", None)
            else:
                os.environ["UPSTOX_ACCESS_TOKEN"] = orig_tok

    def test_upstox_official_sdk_path_auto_expiry_and_auth_error(self) -> None:
        orig_tok = os.environ.get("UPSTOX_ACCESS_TOKEN")
        orig_pkg = sys.modules.get("upstox_client", ...)
        sdk_calls: list[tuple[str, tuple]] = []
        captured: dict[str, object] = {}
        state = {"fail_auth": False}

        class _Model:
            def __init__(self, payload: dict) -> None:
                self._payload = payload

            def to_dict(self) -> dict:
                return self._payload

        class _FakeApiException(Exception):
            def __init__(self, status: int, body: str) -> None:
                super().__init__(body)
                self.status = status
                self.body = body

        class _FakeConfiguration:
            def __init__(self) -> None:
                self.access_token = ""

        class _FakeApiClient:
            def __init__(self, cfg: _FakeConfiguration) -> None:
                self.configuration = cfg
                self.user_agent = "Swagger-Codegen/python"
                captured["client"] = self

        class _FakeOptionsApi:
            def __init__(self, api_client: _FakeApiClient) -> None:
                self.api_client = api_client

            def get_put_call_option_chain(self, instrument_key: str, expiry_date: str) -> _Model:
                sdk_calls.append(("optionchain", (instrument_key, expiry_date)))
                if state["fail_auth"]:
                    raise _FakeApiException(401, json.dumps({"status": "error", "errors": [{"errorCode": "UDAPI100050", "message": "Invalid token"}]}))
                # Simulate holiday expiry returning empty -> adapter should auto-retry with "current_week"
                if expiry_date == "2026-12-08":
                    return _Model({"status": "success", "data": []})
                return _Model({
                    "status": "success",
                    "data": [
                        {
                            "expiry": "2026-12-10",
                            "strike_price": 25900,
                            "underlying_spot_price": 25910.0,
                            "call_options": {"market_data": {"ltp": 188.0, "close_price": 170.0, "oi": 3900000, "prev_oi": 3600000, "bid_qty": 6000, "ask_qty": 4500}, "option_greeks": {"iv": 15.5, "delta": 0.54, "gamma": 0.0008, "theta": -18.5}},
                            "put_options": {"market_data": {"ltp": 160.0, "close_price": 175.0, "oi": 4700000, "prev_oi": 4200000, "bid_qty": 4200, "ask_qty": 6500}, "option_greeks": {"iv": 16.1, "delta": -0.46, "gamma": 0.0008, "theta": -17.9}},
                        }
                    ],
                })

        class _FakeMarketQuoteApi:
            def __init__(self, api_client: _FakeApiClient) -> None:
                self.api_client = api_client

            def get_full_market_quote(self, symbols: str, api_version: str) -> _Model:
                sdk_calls.append(("quotes", (symbols, api_version)))
                return _Model({
                    "status": "success",
                    "data": {
                        "NSE_INDEX:Nifty 50": {"last_price": 25910.0, "ohlc": {"close": 25850.0}},
                        "NSE_INDEX:India VIX": {"last_price": 14.8, "ohlc": {"close": 15.2}},
                        "NSE_INDEX:Nifty Bank": {"last_price": 63200.0, "ohlc": {"close": 62900.0}},
                    },
                })

        class _FakeHistoryV3Api:
            def __init__(self, api_client: _FakeApiClient) -> None:
                self.api_client = api_client

            def get_intra_day_candle_data(self, instrument_key: str, unit: str, interval: str) -> _Model:
                sdk_calls.append(("intraday_v3", (instrument_key, unit, interval)))
                # Simulate pre-open/after-hours empty intraday -> triggers historical V3 fallback
                return _Model({"status": "success", "data": {"candles": []}})

            def get_historical_candle_data1(self, instrument_key: str, unit: str, interval: str, to_date: str, from_date: str) -> _Model:
                sdk_calls.append(("historical_v3", (instrument_key, unit, interval, to_date, from_date)))
                # Return newest-first like Upstox API does
                rows = [
                    [f"2026-12-01T{9 + (15 + i * 5) // 60:02d}:{(15 + i * 5) % 60:02d}:00+05:30", 25850.0 + i * 2.0, 25860.0 + i * 2.0, 25845.0 + i * 2.0, 25855.0 + i * 2.0, 140000, 0]
                    for i in range(20)
                ]
                return _Model({"status": "success", "data": {"candles": list(reversed(rows))}})

        fake_upstox = types.ModuleType("upstox_client")
        fake_upstox.Configuration = _FakeConfiguration  # type: ignore[attr-defined]
        fake_upstox.ApiClient = _FakeApiClient  # type: ignore[attr-defined]
        fake_upstox.OptionsApi = _FakeOptionsApi  # type: ignore[attr-defined]
        fake_upstox.MarketQuoteApi = _FakeMarketQuoteApi  # type: ignore[attr-defined]
        fake_upstox.HistoryV3Api = _FakeHistoryV3Api  # type: ignore[attr-defined]

        try:
            os.environ["UPSTOX_ACCESS_TOKEN"] = "Bearer eyJ_upstox_sdk"
            sys.modules["upstox_client"] = fake_upstox

            adapter = UpstoxAdapter(BrokerConfig(broker="upstox", expiry_iso="2026-12-08", timeframe_min=5))
            snap = adapter.fetch_market_snapshot()
            api_client = captured["client"]
            self.assertEqual(api_client.configuration.access_token, "eyJ_upstox_sdk")  # type: ignore[attr-defined]
            self.assertEqual(api_client.user_agent, BROWSER_USER_AGENT)  # type: ignore[attr-defined]
            self.assertEqual(
                [name for name, _ in sdk_calls],
                ["optionchain", "optionchain", "quotes", "intraday_v3", "historical_v3"],
            )
            self.assertEqual(sdk_calls[1][1][1], "current_week")
            self.assertIn("2026-12-10", snap.entry_block_reason)
            self.assertIn("2026-12-08", snap.entry_block_reason)
            self.assertEqual(evaluate_scanner(snap).signal, "NEUTRAL")
            self.assertEqual(snap.spot, 25910.0)
            self.assertEqual(snap.india_vix, 14.8)
            self.assertEqual(len(snap.candles), 20)
            # Verified reversed back to chronological order (09:15 first)
            self.assertEqual(snap.candles[0].timestamp, "09:15")
            self.assertEqual(len(snap.option_chain), 1)

            state["fail_auth"] = True
            with self.assertRaises(BrokerAuthError):
                adapter.fetch_market_snapshot()
        finally:
            if orig_pkg is ...:
                sys.modules.pop("upstox_client", None)
            else:
                sys.modules["upstox_client"] = orig_pkg  # type: ignore[assignment]
            if orig_tok is None:
                os.environ.pop("UPSTOX_ACCESS_TOKEN", None)
            else:
                os.environ["UPSTOX_ACCESS_TOKEN"] = orig_tok

    def test_upstox_urllib_fallback_sends_browser_user_agent_and_uses_v3_candles(self) -> None:
        orig_tok = os.environ.get("UPSTOX_ACCESS_TOKEN")
        orig_pkg = sys.modules.get("upstox_client", ...)
        orig_req = sys.modules.get("requests", ...)
        seen_ua: list[str] = []
        seen_auth: list[str] = []
        seen_paths: list[str] = []

        class _MockUpstoxHTTP(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                seen_ua.append(self.headers.get("User-Agent", ""))
                seen_auth.append(self.headers.get("Authorization", ""))
                seen_paths.append(self.path)
                if self.path.startswith("/v2/option/chain"):
                    payload = {
                        "status": "success",
                        "data": [
                            {
                                "expiry": "2026-12-08",
                                "strike_price": 25900,
                                "underlying_spot_price": 25920.0,
                                "call_options": {"market_data": {"ltp": 192.0, "close_price": 175.0, "oi": 3400000, "prev_oi": 3300000, "bid_qty": 5500, "ask_qty": 4100}, "option_greeks": {"iv": 15.2, "delta": 0.55, "gamma": 0.0008, "theta": -18.2}},
                                "put_options": {"market_data": {"ltp": 156.0, "close_price": 172.0, "oi": 4500000, "prev_oi": 4100000, "bid_qty": 4300, "ask_qty": 6200}, "option_greeks": {"iv": 15.8, "delta": -0.45, "gamma": 0.0008, "theta": -17.6}},
                            }
                        ],
                    }
                elif self.path.startswith("/v2/market-quote/quotes"):
                    payload = {
                        "status": "success",
                        "data": {
                            "NSE_INDEX:Nifty 50": {"last_price": 25920.0, "ohlc": {"close": 25880.0}},
                            "NSE_INDEX:India VIX": {"last_price": 14.5, "ohlc": {"close": 14.9}},
                            "NSE_INDEX:Nifty Bank": {"last_price": 63100.0, "ohlc": {"close": 62800.0}},
                        },
                    }
                else:
                    rows = [
                        [f"2026-12-02T{9 + (15 + i * 5) // 60:02d}:{(15 + i * 5) % 60:02d}:00+05:30", 25890.0 + i, 25930.0 + i, 25885.0 + i, 25920.0 + i, 130000, 0]
                        for i in range(15)
                    ]
                    payload = {"status": "success", "data": {"candles": list(reversed(rows))}}
                body = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), _MockUpstoxHTTP)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            os.environ["UPSTOX_ACCESS_TOKEN"] = "eyJ_upstox_http"
            sys.modules["upstox_client"] = None  # type: ignore[assignment]
            sys.modules["requests"] = None  # type: ignore[assignment]

            adapter = UpstoxAdapter(BrokerConfig(broker="upstox", expiry_iso="2026-12-08", timeframe_min=5))
            adapter.BASE_URL = f"http://127.0.0.1:{port}"
            snap = adapter.fetch_market_snapshot()
            self.assertEqual(snap.spot, 25920.0)
            self.assertEqual(snap.india_vix, 14.5)
            self.assertEqual(len(snap.candles), 15)
            self.assertEqual(snap.candles[0].timestamp, "09:15")
            self.assertEqual(len(seen_ua), 3)
            self.assertTrue(all(ua == BROWSER_USER_AGENT for ua in seen_ua))
            self.assertTrue(all(a == "Bearer eyJ_upstox_http" for a in seen_auth))
            self.assertTrue(any("/v3/historical-candle/intraday/" in p and "/minutes/5" in p for p in seen_paths))
        finally:
            if orig_pkg is ...:
                sys.modules.pop("upstox_client", None)
            else:
                sys.modules["upstox_client"] = orig_pkg  # type: ignore[assignment]
            if orig_req is ...:
                sys.modules.pop("requests", None)
            else:
                sys.modules["requests"] = orig_req  # type: ignore[assignment]
            if orig_tok is None:
                os.environ.pop("UPSTOX_ACCESS_TOKEN", None)
            else:
                os.environ["UPSTOX_ACCESS_TOKEN"] = orig_tok
            server.shutdown()
            server.server_close()

    def test_broker_registry_and_missing_credentials_guard(self) -> None:
        self.assertEqual(set(broker_status_summary().keys()), {"zerodha", "dhan", "upstox", "fyers"})
        adapter = get_broker_adapter("dhan")
        if not adapter.is_configured():
            with self.assertRaises(BrokerAuthError):
                adapter.require_credentials()

    def test_http_bridge_endpoints(self) -> None:
        ScannerHTTPHandler.service = ScannerService(broker="sim", regime="bull_breakout")
        server = HTTPServer(("127.0.0.1", 0), ScannerHTTPHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=3) as r:
                health = json.loads(r.read().decode("utf-8"))
                self.assertEqual(health["version"], "4.2")
                self.assertEqual(health["factors"], 32)
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/snapshot", timeout=3) as r:
                snap = json.loads(r.read().decode("utf-8"))
                self.assertEqual(len(snap["evaluation"]["factors"]), 32)
        finally:
            server.shutdown()
            server.server_close()


class TestFullStackAppServerV4(unittest.TestCase):
    def test_full_stack_v4_routes_greeks_timestop_condor_breaker_and_backtest(self) -> None:
        from http.server import ThreadingHTTPServer
        from app_server import FullStackHandler, LiveScannerEngine

        engine = LiveScannerEngine(broker="sim", regime="adaptive")
        FullStackHandler.engine = engine
        server = ThreadingHTTPServer(("127.0.0.1", 0), FullStackHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}"
        try:
            with urllib.request.urlopen(f"{base}/health", timeout=3) as r:
                h = json.loads(r.read().decode("utf-8"))
                self.assertEqual(h["version"], "4.2")
                self.assertEqual(h["factors"], 32)

            with urllib.request.urlopen(f"{base}/", timeout=3) as r:
                html = r.read().decode("utf-8")
                self.assertIn("32 Factors", html)

            # Switch to bull_breakout & verify CE/PE ITM/ATM/OTM OPTIMAL tags + 32 factors
            req_ctrl = urllib.request.Request(
                f"{base}/api/control",
                data=json.dumps({"regime": "bull_breakout", "step_bar": True}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req_ctrl, timeout=3) as r:
                state = json.loads(r.read().decode("utf-8"))
                self.assertEqual(len(state["evaluation"]["factors"]), 32)
                self.assertTrue(any(v["optimal"] for v in state["live_moneyness"]["ce"].values()))
                self.assertTrue(any(v["optimal"] for v in state["live_moneyness"]["pe"].values()))

            for _ in range(10):
                state = engine.step(force_new_bar=True)
                if state["evaluation"]["trade_ticket"]["option_type"] == "CE":
                    break
            self.assertEqual(state["evaluation"]["trade_ticket"]["option_type"], "CE")

            # Open OTM CE paper trade & verify Portfolio Greeks + T1 auto-breakeven trailing stop
            pos = engine.open_paper_trade(lots=2, option_type="CE", moneyness="otm")
            self.assertEqual(pos.qty, 130)
            pb = engine.get_payload()["paper_book"]
            self.assertGreater(pb["portfolio_greeks"]["net_delta"], 0.0)
            self.assertLess(pb["portfolio_greeks"]["daily_theta_rs"], 0.0)
            for r in engine.option_chain:
                if r.strike == pos.strike:
                    r.ce_ltp = pos.target_1 + 3.0
            engine._mark_paper_positions()
            self.assertTrue(pos.t1_hit)
            self.assertGreaterEqual(pos.stop_loss, pos.entry_ltp + 2.0)

            # Verify 35-minute (7-bar) Smart Dead-Trade Time-Stop
            pos_ts = engine.open_paper_trade(lots=1, option_type="CE", moneyness="atm")
            pos_ts.bars_held = 7
            pos_ts.current_ltp = pos_ts.entry_ltp - 1.0
            for r in engine.option_chain:
                if r.strike == pos_ts.strike:
                    r.ce_ltp = pos_ts.entry_ltp - 1.0
            engine._mark_paper_positions()
            self.assertEqual(pos_ts.status, "HIT_TIME_STOP")

            # Verify Daily Loss Circuit Breaker Lock + Reset
            engine.breaker_locked = True
            with self.assertRaises(ValueError):
                engine.open_paper_trade(lots=1, option_type="CE", moneyness="itm")
            engine.reset_circuit_breaker()
            self.assertFalse(engine.breaker_locked)

            # Verify Iron Condor Multi-Leg Deployment in Theta Chop
            engine.apply_control({"regime": "theta_chop", "step_bar": True})
            for _ in range(18):
                state = engine.step(force_new_bar=True)
                if state["evaluation"]["trade_ticket"]["strategy_kind"] == "IRON_CONDOR":
                    break
            if state["evaluation"]["trade_ticket"]["strategy_kind"] == "IRON_CONDOR":
                ic_pos = engine.open_strategy_trade(lots=1)
                self.assertEqual(ic_pos.strategy_kind, "IRON_CONDOR")
                self.assertEqual(len(ic_pos.legs), 4)

            # Verify /api/backtest 3-way endpoint
            with urllib.request.urlopen(f"{base}/api/backtest?seed=2026&sessions=5", timeout=5) as r:
                bt = json.loads(r.read().decode("utf-8"))
                self.assertEqual(bt["bars_tested"], 375)
                self.assertIn("v4_pro", bt)
                self.assertGreater(bt["v4_pro"]["net_pnl_rs"], bt["v3_upgraded"]["net_pnl_rs"])

            # Verify SSE stream
            with urllib.request.urlopen(f"{base}/api/stream", timeout=3) as r:
                line = r.readline().decode("utf-8")
                self.assertTrue(line.startswith("data: "))
                self.assertEqual(len(json.loads(line[6:])["evaluation"]["factors"]), 32)
        finally:
            engine.stop()
            server.shutdown()
            server.server_close()

    def test_v42_fresh_boot_active_session_and_bounded_drift(self) -> None:
        from app_server import LiveScannerEngine

        engine = LiveScannerEngine(broker="sim", regime="adaptive")
        boot = engine.get_payload()
        ev = boot["evaluation"]
        # Fresh boot must land inside active trading window, NOT 15:10+ CLOSING_CUTOFF
        self.assertEqual(ev["session_regime"], "AFTERNOON_GAMMA_PRIME")
        self.assertNotEqual(ev["signal"], "NEUTRAL")
        self.assertIn(ev["trade_ticket"]["option_type"], ("CE", "PE"))
        self.assertEqual(boot["bar_seq_base"], 0)

        # Advance 180 full bars across multiple simulated sessions in bull_breakout
        engine.apply_control({"regime": "bull_breakout"})
        max_dev_pct = 0.0
        for _ in range(180):
            engine.step(force_new_bar=True)
            c = engine.candles[-1].close
            dev_pct = abs(c - engine._session_anchor) / max(engine._session_anchor, 1.0) * 100.0
            max_dev_pct = max(max_dev_pct, dev_pct)
            self.assertGreater(c, 22000.0)
            self.assertLess(c, 30000.0)
        self.assertLess(max_dev_pct, 2.5)
        self.assertGreater(engine.get_payload()["bar_seq_base"], 0)

    def test_v42_session_reset_vwap_and_nse_spot_anchor(self) -> None:
        from nse_live_server import parse_nse_public_snapshot
        from scoring_engine import Candle, compute_vwap_bands, session_start_index

        bars = [
            Candle("15:20", 24000, 24010, 23990, 24000, 100_000),
            Candle("15:25", 24000, 24010, 23990, 24000, 100_000),
            Candle("09:15", 25000, 25020, 24980, 25010, 100_000),
            Candle("09:20", 25010, 25030, 25000, 25020, 100_000),
        ]
        self.assertEqual(session_start_index(bars), 2)
        _, vwap_now, _ = compute_vwap_bands(bars)
        # Anchored intraday VWAP must reflect day-2 (~25,000), not yesterday's 24,000
        self.assertGreater(vwap_now, 24990.0)

        # NSE live snapshot candles must shift to live underlying spot (e.g. 24,500)
        raw_nse = {
            "records": {"underlyingValue": 24500.0},
            "filtered": {
                "data": [
                    {
                        "strikePrice": 24500,
                        "CE": {"lastPrice": 160.0, "change": 10.0, "openInterest": 50000, "changeinOpenInterest": 2000, "impliedVolatility": 15.0, "bidQty": 500, "askQty": 500},
                        "PE": {"lastPrice": 155.0, "change": -8.0, "openInterest": 52000, "changeinOpenInterest": 3000, "impliedVolatility": 15.5, "bidQty": 500, "askQty": 500},
                    }
                ]
            },
        }
        snap = parse_nse_public_snapshot(raw_nse, "2026-12-08")
        self.assertIsNotNone(snap)
        self.assertAlmostEqual(snap.candles[-1].close, 24500.0, delta=0.5)  # type: ignore[union-attr]
        self.assertEqual(solve_implied_volatility(100.0, 0.0, 25000.0, 0.02, "CE"), 15.0)

    def test_v42_http_400_validation_and_eod_square_off(self) -> None:
        import urllib.error
        from http.server import ThreadingHTTPServer
        from app_server import FullStackHandler, LiveScannerEngine

        engine = LiveScannerEngine(broker="sim", regime="adaptive")
        FullStackHandler.engine = engine
        server = ThreadingHTTPServer(("127.0.0.1", 0), FullStackHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}"
        try:
            # 1. Malformed JSON -> HTTP 400 (never 500)
            req_bad = urllib.request.Request(f"{base}/api/control", data=b"{not-json", headers={"Content-Type": "application/json"}, method="POST")
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req_bad, timeout=3)
            self.assertEqual(ctx.exception.code, 400)

            # 2. Non-object JSON -> HTTP 400
            req_arr = urllib.request.Request(f"{base}/api/control", data=b"[1,2,3]", headers={"Content-Type": "application/json"}, method="POST")
            with self.assertRaises(urllib.error.HTTPError) as ctx2:
                urllib.request.urlopen(req_arr, timeout=3)
            self.assertEqual(ctx2.exception.code, 400)

            # 3. Bad backtest query param -> HTTP 400
            with self.assertRaises(urllib.error.HTTPError) as ctx3:
                urllib.request.urlopen(f"{base}/api/backtest?seed=notanint", timeout=3)
            self.assertEqual(ctx3.exception.code, 400)

            # 4. EOD 15:20 auto square-off
            pos = engine.open_paper_trade(lots=1, option_type="CE", moneyness="atm")
            engine.candles[-1].timestamp = "15:20"
            engine._mark_paper_positions()
            self.assertEqual(pos.status, "EOD_SQUARE_OFF")
        finally:
            engine.stop()
            server.shutdown()
            server.server_close()

    def test_github_pages_broker_modal_and_pna_cors(self) -> None:
        from http.server import ThreadingHTTPServer
        from pathlib import Path
        from app_server import FullStackHandler, LiveScannerEngine

        docs_html = (Path(__file__).resolve().parent / "docs" / "index.html").read_text(encoding="utf-8")
        for token in (
            'id="btnBrokerCfg"',
            'id="brokerModal"',
            'UPSTOX_ACCESS_TOKEN',
            'FYERS_APP_ID',
            'FYERS_ACCESS_TOKEN',
            'KITE_ACCESS_TOKEN',
            'DHAN_ACCESS_TOKEN',
            'fetchUpstoxDirect',
            'fetchFyersDirect',
        ):
            self.assertIn(token, docs_html)

        engine = LiveScannerEngine(broker="sim", regime="adaptive")
        FullStackHandler.engine = engine
        server = ThreadingHTTPServer(("127.0.0.1", 0), FullStackHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            req_opt = urllib.request.Request(f"http://127.0.0.1:{port}/api/control", method="OPTIONS")
            with urllib.request.urlopen(req_opt, timeout=3) as resp:
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")
                self.assertEqual(resp.headers.get("Access-Control-Allow-Private-Network"), "true")
        finally:
            engine.stop()
            server.shutdown()
            server.server_close()

    def test_fyers_and_upstox_oauth_flow_and_endpoint(self) -> None:
        import hashlib
        from http.server import ThreadingHTTPServer
        from pathlib import Path
        from unittest.mock import patch
        import broker_adapters as ba
        from app_server import FullStackHandler, LiveScannerEngine

        # 1. Fyers redirect URL includes BOTH code=200 and auth_code=<jwt> — must extract auth_code!
        fyers_cb = "https://digitalmarket-arch.github.io/nifty50-option-scanner/?s=ok&code=200&auth_code=eyJTEST_FYERS_CODE&state=nifty50_fyers"
        self.assertEqual(ba.extract_oauth_code(fyers_cb, ("auth_code", "code")), "eyJTEST_FYERS_CODE")
        self.assertEqual(ba.extract_oauth_code("raw_code_123", ("auth_code", "code")), "raw_code_123")
        upstox_cb = "https://digitalmarket-arch.github.io/nifty50-option-scanner/?code=mk404x&state=nifty50_upstox"
        self.assertEqual(ba.extract_oauth_code(upstox_cb, ("code", "auth_code")), "mk404x")

        # 2. Auth URL builders
        f_url = ba.build_fyers_auth_url("SP1234-100", "https://example.com/cb")
        self.assertIn("https://api-t1.fyers.in/api/v3/generate-authcode?", f_url)
        self.assertIn("client_id=SP1234-100", f_url)
        u_url = ba.build_upstox_auth_url("UPKEY99", "https://example.com/cb")
        self.assertIn("https://api.upstox.com/v2/login/authorization/dialog?", u_url)
        self.assertIn("client_id=UPKEY99", u_url)

        # 3. Fyers validate-authcode SHA-256 appIdHash & token exchange
        expected_hash = hashlib.sha256(b"SP1234-100:MYSECRET").hexdigest()
        captured_fyers: dict = {}

        def fake_http_json(url: str, headers: dict, method: str = "GET", payload: dict | None = None, timeout: float = 10.0) -> dict:
            captured_fyers["url"] = url
            captured_fyers["method"] = method
            captured_fyers["payload"] = payload
            return {"s": "ok", "code": 200, "access_token": "eyJFYERS_ACCESS_TOKEN_OK"}

        with patch.object(ba, "_http_json", side_effect=fake_http_json), patch.dict(os.environ, {}, clear=False):
            res = ba.exchange_fyers_auth_code("SP1234-100", "MYSECRET", fyers_cb)
            self.assertEqual(res["access_token"], "eyJFYERS_ACCESS_TOKEN_OK")
            self.assertEqual(captured_fyers["url"], "https://api-t1.fyers.in/api/v3/validate-authcode")
            self.assertEqual(captured_fyers["payload"]["appIdHash"], expected_hash)
            self.assertEqual(captured_fyers["payload"]["code"], "eyJTEST_FYERS_CODE")
            self.assertEqual(os.environ.get("FYERS_ACCESS_TOKEN"), "eyJFYERS_ACCESS_TOKEN_OK")

        # 4. Upstox form-encoded token exchange via HTTP route /api/oauth/exchange
        captured_upstox: dict = {}

        def fake_http_form(url: str, form_data: dict, headers: dict | None = None, timeout: float = 10.0) -> dict:
            captured_upstox["url"] = url
            captured_upstox["form_data"] = form_data
            return {"access_token": "UPSTOX_TOKEN_OK"}

        engine = LiveScannerEngine(broker="sim", regime="adaptive")
        FullStackHandler.engine = engine
        server = ThreadingHTTPServer(("127.0.0.1", 0), FullStackHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with patch.object(ba, "_http_form_json", side_effect=fake_http_form), patch.dict(os.environ, {}, clear=False):
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/oauth/exchange",
                    data=json.dumps({
                        "broker": "upstox",
                        "api_key": "UPKEY99",
                        "api_secret": "UPSEC88",
                        "redirect_uri": "https://example.com/cb",
                        "code": upstox_cb,
                    }).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=3) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(body["status"], "ok")
                self.assertEqual(body["access_token"], "UPSTOX_TOKEN_OK")
                self.assertEqual(captured_upstox["url"], "https://api.upstox.com/v2/login/authorization/token")
                self.assertEqual(captured_upstox["form_data"]["code"], "mk404x")
        finally:
            engine.stop()
            server.shutdown()
            server.server_close()

        # 5. GitHub Pages docs/index.html contains OAuth flow controls
        docs_html = (Path(__file__).resolve().parent / "docs" / "index.html").read_text(encoding="utf-8")
        for token in (
            'id="brokerOauthBox"',
            'FYERS_SECRET_ID',
            'UPSTOX_API_KEY',
            'generate-authcode',
            'validate-authcode',
            'handleOauthRedirectCallback',
        ):
            self.assertIn(token, docs_html)

    def test_option_chain_priority_blocks_divergent_false_signals(self) -> None:
        # 1. Option Chain pillars (Open Interest + Options & Vol) must carry >= 62% weight in every regime
        for dte, vix, adx, htf in [(0.5, 15.0, 20.0, 0.2), (5.0, 21.0, 20.0, 0.2), (5.0, 14.5, 28.0, 0.7), (5.0, 14.5, 18.0, 0.1)]:
            _, wts = classify_market_regime(dte_days=dte, vix=vix, iv_percentile=40.0, adx=adx, htf_score=htf)
            oc_wt = wts["Open Interest"] + wts["Options & Vol"]
            self.assertGreaterEqual(oc_wt, 62.0)
            self.assertLessEqual(wts["Fundamental"], 10.0)

        # 2. Bullish technical breakout INTO heavy Call writing + Put unwinding must be blocked (NEUTRAL, never BUY)
        snap_a = build_synthetic_snapshot("bull_breakout", seed=7)
        snap_a.candles[-1].timestamp = "10:30"
        for r in snap_a.option_chain:
            r.ce_chg_oi = abs(r.ce_oi) // 4
            r.pe_chg_oi = -abs(r.pe_oi) // 6
            r.ce_ltp = max(1.0, r.ce_prev_ltp * 0.96)
            r.pe_ltp = r.pe_prev_ltp * 1.08
        res_a = evaluate_scanner(snap_a)
        self.assertEqual(res_a.signal, "NEUTRAL")
        self.assertLess(res_a.pillar_scores["Open Interest"], -35.0)
        self.assertLess(res_a.pillar_scores["Options & Vol"], -10.0)
        f11_a = next(f for f in res_a.factors if f.id == 11)
        f16_a = next(f for f in res_a.factors if f.id == 16)
        f20_a = next(f for f in res_a.factors if f.id == 20)
        self.assertLess(f11_a.score, -0.30)
        self.assertLess(f16_a.score, -0.35)
        self.assertLess(f20_a.score, -0.35)

        # 3. Bearish technical dip INTO heavy Put writing + Call short-covering must be blocked (NEUTRAL, never SELL)
        snap_b = build_synthetic_snapshot("bear_distribution", seed=11)
        snap_b.candles[-1].timestamp = "10:30"
        for r in snap_b.option_chain:
            r.pe_chg_oi = abs(r.pe_oi) // 4
            r.ce_chg_oi = -abs(r.ce_oi) // 6
            r.ce_ltp = r.ce_prev_ltp * 1.08
            r.pe_ltp = max(1.0, r.pe_prev_ltp * 0.94)
        res_b = evaluate_scanner(snap_b)
        self.assertEqual(res_b.signal, "NEUTRAL")
        self.assertGreater(res_b.pillar_scores["Open Interest"], 35.0)
        self.assertGreater(res_b.pillar_scores["Options & Vol"], 10.0)

        # 4. Bearish live Option Chain must still fire STRONG SELL even if static EOD FII default is bullish (+6305 Cr)
        snap_e = build_synthetic_snapshot("bear_distribution", seed=11)
        snap_e.candles[-1].timestamp = "10:45"
        snap_e.oi_shift_score = 0.0
        snap_e.futures_oi_chg_pct = 0.0
        snap_e.fundamentals.fii_cash_cr = 6305.0
        snap_e.fundamentals.dii_cash_cr = -2306.0
        snap_e.fundamentals.fii_fut_long_pct = 54.0
        res_e = evaluate_scanner(snap_e)
        self.assertEqual(res_e.signal, "STRONG SELL")
        self.assertLess(res_e.pillar_scores["Open Interest"], -50.0)

    def test_v43_option_chain_flow_conviction_velocity_and_confidence(self) -> None:
        import copy

        # 1. Helper units
        self.assertEqual(writer_centric_quadrant(1000, 95.0, 100.0, 40.0, True), -1.0)   # Call writing = bearish
        self.assertEqual(writer_centric_quadrant(1000, 95.0, 100.0, 40.0, False), 1.0)   # Put writing = bullish
        self.assertEqual(writer_centric_quadrant(-1000, 110.0, 100.0, 40.0, True), 1.0)  # Call short covering = bullish
        self.assertEqual(writer_centric_quadrant(0, 110.0, 100.0, 40.0, True), 0.0)
        # Up-day Call OI added with premium merely drifting up with spot must NOT read bullish (old spot echo)
        self.assertLess(writer_centric_quadrant(1000, 104.0, 100.0, 40.0, True), 0.0)

        base = build_synthetic_snapshot("bull_breakout", seed=7)
        base.candles[-1].timestamp = "10:30"
        conv_full, churn_full = oi_flow_conviction(base.option_chain)
        thin = copy.deepcopy(base.option_chain)
        for r in thin:
            r.ce_chg_oi = int(r.ce_chg_oi * 0.02)
            r.pe_chg_oi = int(r.pe_chg_oi * 0.02)
        conv_thin, churn_thin = oi_flow_conviction(thin)
        self.assertLess(churn_thin, churn_full)
        self.assertLess(conv_thin, conv_full)
        self.assertGreaterEqual(conv_thin, 0.35)
        self.assertAlmostEqual(option_chain_data_quality(base.option_chain), 1.0, places=6)
        spot = base.spot
        atm = int(round(spot / 50) * 50)
        self.assertEqual(recent_oi_velocity(base.option_chain, None, spot, atm), (0.0, 0.0, False))

        # 2. Confirmed bull flow keeps STRONG BUY with high OC confidence
        res = evaluate_scanner(base)
        self.assertEqual(res.signal, "STRONG BUY")
        self.assertGreaterEqual(res.oc_confidence, 65.0)
        self.assertFalse(res.oc_flow_reversal)

        # 3. Fresh 15-min reversal (Call writing + Put unwinding) vetoes the stale cumulative-ΔOI STRONG BUY
        rev = copy.deepcopy(base)
        prev = copy.deepcopy(rev.option_chain)
        for p in prev:
            p.ce_oi = int(p.ce_oi * 0.90)
            p.pe_oi = int(p.pe_oi * 1.08)
        rev.option_chain_prev = prev
        vel, _, avail = recent_oi_velocity(rev.option_chain, prev, spot, atm)
        self.assertTrue(avail)
        self.assertLessEqual(vel, -0.40)
        res_rev = evaluate_scanner(rev)
        self.assertTrue(res_rev.oc_flow_reversal)
        self.assertEqual(res_rev.signal, "NEUTRAL")

        conf = copy.deepcopy(base)
        prev_c = copy.deepcopy(conf.option_chain)
        for p in prev_c:
            p.ce_oi = int(p.ce_oi * 1.05)
            p.pe_oi = int(p.pe_oi * 0.94)
        conf.option_chain_prev = prev_c
        res_conf = evaluate_scanner(conf)
        self.assertEqual(res_conf.signal, "STRONG BUY")
        self.assertGreater(res_conf.oc_flow_recent, 0.40)
        self.assertGreaterEqual(res_conf.oc_confidence, res.oc_confidence)

        # 4. Thin (0.6% churn) early flow can never be STRONG
        thin_snap = copy.deepcopy(base)
        thin_snap.candles[-1].timestamp = "09:35"
        thin_snap.option_chain = thin
        res_thin = evaluate_scanner(thin_snap)
        self.assertNotIn(res_thin.signal, ("STRONG BUY", "STRONG SELL"))
        self.assertLess(res_thin.pillar_scores["Open Interest"], res.pillar_scores["Open Interest"])

        # 5. Dead option-chain feed (no ΔOI / ΔLTP): confidence 0 => no directional trade
        dead = copy.deepcopy(base)
        for r in dead.option_chain:
            r.ce_chg_oi = 0
            r.pe_chg_oi = 0
            r.ce_prev_ltp = r.ce_ltp
            r.pe_prev_ltp = r.pe_ltp
        res_dead = evaluate_scanner(dead)
        self.assertEqual(res_dead.oc_confidence, 0.0)
        self.assertEqual(res_dead.signal, "NEUTRAL")

        # 6. Up-day Call writing + Put unwinding: writer-centric #16 must turn bearish (no spot echo)
        echo = copy.deepcopy(base)
        for r in echo.option_chain:
            r.ce_chg_oi = abs(r.ce_oi) // 5
            r.pe_chg_oi = -abs(r.pe_oi) // 8
        res_echo = evaluate_scanner(echo)
        f16 = next(f for f in res_echo.factors if f.id == 16)
        self.assertLess(f16.score, 0.0)
        self.assertLess(res_echo.pillar_scores["Open Interest"], 0.0)
        self.assertEqual(res_echo.signal, "NEUTRAL")

        # 7. Full-stack server supplies the ~15-min-old chain once 4+ bars exist
        from app_server import LiveScannerEngine

        engine = LiveScannerEngine(broker="sim", regime="bull_breakout")
        engine._chain_hist.clear()
        for _ in range(5):
            engine.step(force_new_bar=True)
        prev_chain = engine._prev_chain_for_velocity()
        self.assertIsNotNone(prev_chain)
        self.assertIsNot(prev_chain, engine.option_chain)
        self.assertLessEqual(len(engine._chain_hist), 12)

    def test_atm_ce_pe_live_twin_charts_wired_in_all_frontends(self) -> None:
        from pathlib import Path

        root = Path(__file__).resolve().parent
        docs = (root / "docs" / "index.html").read_text(encoding="utf-8")
        standalone = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        self.assertEqual(docs, standalone)  # GitHub Pages and standalone single-file build must stay identical
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        web_chart = (root / "web" / "src" / "chart.js").read_text(encoding="utf-8")
        for html in (docs, web_html):
            for token in ('id="atmTwinPanel"', 'id="atmCeChart"', 'id="atmPeChart"', 'id="atmCeHdr"', 'id="atmPeHdr"',
                          'id="atmStraddle"', 'id="btnTwinZoomIn"', 'id="btnTwinZoomOut"', 'id="chkTwinLevels"'):
                self.assertIn(token, html)
        # Pages build: twins always pinned to live edge, synced crosshair, 1-click paper buy, keyboard + tape navigation
        for token in ("function drawAtmTwin(", "function renderAtmTwinHeaders(", "function syncHoverToBar(", "function openPaperLeg(",
                      "data-twin-buy", "data-twin-open", "data-sig-time", "'arrowleft'", "drawAtmTwins(); updateToolUi();"):
            self.assertIn(token, docs)
        # Full-stack build
        self.assertIn("export function drawAtmTwinChart(", web_chart)
        self.assertIn("export function getTwinViewport(", web_chart)
        for token in ("renderAtmTwinHeaders(data)", "drawAtmTwins();", "openPaperTrade(lots, optType, 'atm')", "'arrowleft'"):
            self.assertIn(token, web_app)

    def test_display_customizer_fullscreen_and_panels_wired_in_all_frontends(self) -> None:
        from pathlib import Path

        root = Path(__file__).resolve().parent
        docs = (root / "docs" / "index.html").read_text(encoding="utf-8")
        self.assertEqual(docs, (root / "nifty50_option_scanner.html").read_text(encoding="utf-8"))
        module = (root / "web" / "src" / "customize.js").read_text(encoding="utf-8")
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        build = (root / "build.mjs").read_text(encoding="utf-8")
        # Shared module: one source of truth, embedded verbatim in the Pages build
        self.assertIn("export function initCustomizer(cfg)", module)
        self.assertIn(module.replace("export function initCustomizer", "function initCustomizer", 1).rstrip("\n"), docs)
        for token in ("nifty_ui_prefs_v1", "__czChartFont", "__czChartLine", "requestFullscreen", "cz-max", "cz-resize",
                      "data-cz-card", "LAYOUT_PRESETS", "'KeyF'", "'Escape'", "themechange"):
            self.assertIn(token, module)
        # Both frontends expose the hooks the module drives
        for html in (docs, web_html):
            for token in ('id="appRoot"', 'id="rightRail"', 'id="btnCustomize"', 'id="btnPageFull"', 'data-cz-max="twins"',
                          'data-panel="chart"', 'data-panel="strip"', 'data-panel="subchart"', 'data-panel="twins"',
                          'data-panel="confluence"', 'data-panel="playbook"', 'data-panel="tape"', 'data-panel="tabs"',
                          'data-panel-group="rail"', 'data-panel-max="#btnFullscreen"'):
                self.assertIn(token, html)
        self.assertIn("initCustomizer({", docs)
        self.assertIn("import { initCustomizer } from './customize.js';", web_app)
        self.assertIn("uiScaleMode: 'zoom'", web_app)
        self.assertIn("'customize.js', 'app.js'", build)
        # Canvas stroke baseline reset so the line-width setting scales every chart
        self.assertIn("ctx.lineWidth = 1;", docs)
        self.assertIn("ctx.lineWidth = 1;", (root / "web" / "src" / "chart.js").read_text(encoding="utf-8"))

    def test_streaming_dates_multi_timeframe_resampling_and_sync_controls(self) -> None:
        from pathlib import Path
        from app_server import LiveScannerEngine
        from broker_adapters import nse_bucket_hhmm

        # 1. NSE 09:15-aligned intraday candle bucketing across 1m, 3m, 5m, 15m, 30m, 60m (1h)
        t_1037 = datetime(2026, 12, 3, 10, 37, tzinfo=IST)
        self.assertEqual(nse_bucket_hhmm(t_1037, 1), "10:37")
        self.assertEqual(nse_bucket_hhmm(t_1037, 3), "10:36")
        self.assertEqual(nse_bucket_hhmm(t_1037, 5), "10:35")
        self.assertEqual(nse_bucket_hhmm(t_1037, 15), "10:30")
        self.assertEqual(nse_bucket_hhmm(t_1037, 30), "10:15")
        self.assertEqual(nse_bucket_hhmm(t_1037, 60), "10:15")

        # 2. LiveScannerEngine stamps dates, exposes 1m base stream, and resamples OHLCV accurately on TF change
        engine = LiveScannerEngine(broker="sim", regime="adaptive")
        p5 = engine.get_payload()
        self.assertRegex(p5["stream_date"], r"^\d{4}-\d{2}-\d{2}$")
        self.assertTrue(all(c.get("date") == p5["stream_date"] for c in p5["candles"]))
        self.assertGreaterEqual(len(p5["base_candles_1m"]), 200)
        len_5m = len(p5["candles"])
        spot_5m = p5["spot"]

        p15 = engine.apply_control({"timeframe_min": 15})
        self.assertEqual(p15["timeframe_min"], 15)
        self.assertLess(len(p15["candles"]), len_5m)
        self.assertAlmostEqual(p15["candles"][-1]["close"], spot_5m, places=2)

        p1 = engine.apply_control({"timeframe_min": 1})
        self.assertEqual(p1["timeframe_min"], 1)
        self.assertGreater(len(p1["candles"]), len_5m)
        self.assertAlmostEqual(p1["candles"][-1]["close"], spot_5m, places=2)

        p60 = engine.apply_control({"timeframe_min": 60})
        self.assertEqual(p60["timeframe_min"], 60)
        self.assertEqual(p60["candles"][0]["timestamp"], "09:15")

        # 3. Both frontends expose streaming dates, per-chart TF bars (1m..1h), and Sync TF toggle
        root = Path(__file__).resolve().parent
        docs = (root / "docs" / "index.html").read_text(encoding="utf-8")
        self.assertEqual(docs, (root / "nifty50_option_scanner.html").read_text(encoding="utf-8"))
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_chart = (root / "web" / "src" / "chart.js").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        for html in (docs, web_html):
            for token in (
                'id="hdrStreamClock"',
                'id="hdrStreamBadge"',
                'id="btnSyncTf"',
                'id="mainTfGroup"',
                'id="chartStreamDate"',
                'id="subDateBadge"',
                'id="subTfGroup"',
                'id="atmTwinDate"',
                'id="twinTfGroup"',
                '<option value="30">30m</option>',
                '<option value="60">1h</option>',
            ):
                self.assertIn(token, html)
        for token in ("function setChartTimeframe(", "function toggleTfSync(", "function autoConnectSavedBroker(", "function resampleCandles(", "nifty_tf_prefs_v1"):
            self.assertIn(token, docs)
        for token in ("export function getSpotSeriesForTf(", "export function getOptionSpecForTf(", "export function findBarIdxForHover("):
            self.assertIn(token, web_chart)
        for token in ("function setWebChartTimeframe(", "function toggleWebTfSync("):
            self.assertIn(token, web_app)

    def test_v44_oi_wall_headwind_and_trade_management_precision(self) -> None:
        import copy

        # 1. Buying right under an actively defended Call OI wall (ce_chg_oi > 0 within 35 pts) is vetoed
        bull = build_synthetic_snapshot("bull_breakout", seed=7)
        bull.candles[-1].timestamp = "10:30"
        atm = int(round(bull.spot / 50) * 50)
        wall_strike = atm if atm >= bull.spot else atm + 50
        bull.spot = float(wall_strike - 18)
        bull.candles[-1].close = bull.spot
        defended = copy.deepcopy(bull)
        for r in defended.option_chain:
            if r.strike == wall_strike:
                r.ce_oi = 95_00_000
                r.ce_chg_oi = 18_50_000  # Writers actively defending resistance ceiling
            else:
                r.pe_chg_oi = int(r.pe_chg_oi * 0.25)
                r.ce_chg_oi = int(abs(r.ce_chg_oi) * 0.15)
        res_defended = evaluate_scanner(defended)
        self.assertEqual(res_defended.signal, "NEUTRAL")

        # When that exact same Call wall UNWINDS (short-covering squeeze, ce_chg_oi < 0), STRONG BUY fires!
        squeeze = copy.deepcopy(bull)
        for r in squeeze.option_chain:
            if r.strike == wall_strike:
                r.ce_oi = 95_00_000
                r.ce_chg_oi = -18_50_000
        res_squeeze = evaluate_scanner(squeeze)
        self.assertIn(res_squeeze.signal, ("BUY", "STRONG BUY"))

        # 2. Selling right into an actively defended Put OI support floor (pe_chg_oi > 0 within 35 pts) is vetoed
        bear = build_synthetic_snapshot("bear_distribution", seed=11)
        bear.candles[-1].timestamp = "10:30"
        atm_b = int(round(bear.spot / 50) * 50)
        put_wall = atm_b if atm_b <= bear.spot else atm_b - 50
        bear.spot = float(put_wall + 18)
        bear.candles[-1].close = bear.spot
        for r in bear.option_chain:
            if r.strike == put_wall:
                r.pe_oi = 95_00_000
                r.pe_chg_oi = 19_00_000  # Put writers actively defending support floor
            else:
                r.ce_chg_oi = int(r.ce_chg_oi * 0.25)
                r.pe_chg_oi = int(abs(r.pe_chg_oi) * 0.15)
        res_put_defended = evaluate_scanner(bear)
        self.assertEqual(res_put_defended.signal, "NEUTRAL")

        # 3. Walk-forward v4.4 quality bar: >= 85% win rate, PF > 50, Max DD < ₹250
        bt = run_ab_backtest(sessions=5, seed=2026)
        v4 = bt["v4_pro"]
        self.assertGreaterEqual(v4["win_rate_pct"], 85.0)
        self.assertGreater(v4["profit_factor"], 50.0)
        self.assertLess(v4["max_drawdown_rs"], 250.0)

    def test_atm_ce_pe_desktop_notifications_wired_in_all_frontends(self) -> None:
        from pathlib import Path

        root = Path(__file__).resolve().parent
        docs = (root / "docs" / "index.html").read_text(encoding="utf-8")
        standalone = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        self.assertEqual(docs, standalone)
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        web_css = (root / "web" / "styles" / "main.css").read_text(encoding="utf-8")

        for html in (docs, web_html):
            for token in (
                'id="btnAtmAlerts"',
                'id="btnTwinAlerts"',
                'id="atmAlertModal"',
                'id="chkAtmAlertsOn"',
                'id="atmPermStatus"',
                'id="btnGrantAtmPerm"',
                'id="selAtmAlertScope"',
                'id="chkAtmAlertSound"',
                'id="btnTestAtmAlert"',
                'id="atmAlertHistory"',
                'id="atmAlertStack"',
                'value="pair_markers"',
            ):
                self.assertIn(token, html)

        for token in (
            "nifty_atm_alerts_v1",
            "function dispatchAtmDesktopAlert(",
            "function processAtmChartSignals(",
            "function requestAtmNotificationPermission(",
            "function sendTestAtmAlert(",
            "new window.Notification(",
        ):
            self.assertIn(token, docs)

        for token in (
            "nifty_atm_alerts_v1",
            "function dispatchAtmAlertWeb(",
            "function checkWebAtmSignals(",
            "function requestAtmPermWeb(",
            "function sendTestAtmAlertWeb(",
            "new window.Notification(",
        ):
            self.assertIn(token, web_app)

        self.assertIn(".atm-alert-stack", web_css)
        self.assertIn(".atm-alert-card", web_css)

    def test_persistent_daily_signal_journal_and_coach_wired_in_all_frontends(self) -> None:
        import tempfile
        from http.server import ThreadingHTTPServer
        from pathlib import Path
        from urllib.request import Request, urlopen
        from app_server import FullStackHandler, LiveScannerEngine

        root = Path(__file__).resolve().parent
        docs = (root / "docs" / "index.html").read_text(encoding="utf-8")
        standalone = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        self.assertEqual(docs, standalone)
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        web_css = (root / "web" / "styles" / "main.css").read_text(encoding="utf-8")

        for html in (docs, web_html):
            for token in (
                'id="btnOpenJournal"',
                'id="hdrJournalCount"',
                'id="btnTapeOpenJournal"',
                'data-tab="journal"',
                'id="pane-journal"',
                'id="btnJournalCsv"',
                'id="btnJournalJson"',
                'id="btnJournalImport"',
                'id="btnJournalClearSim"',
                'id="selJournalDate"',
                'id="selJournalFeed"',
                'id="selJournalType"',
                'id="selJournalOutcome"',
                'id="journalKpiStrip"',
                'id="journalCoachGrid"',
                'id="journalTableBody"',
            ):
                self.assertIn(token, html)

        self.assertIn("nifty_signal_journal_v1", docs)
        self.assertIn("function recordAndTrackJournal(", docs)
        self.assertIn("function computeJournalAnalyticsJs(", docs)
        self.assertIn("nifty_signal_journal_v1", web_app)
        self.assertIn("function syncWebSignalJournal(", web_app)
        self.assertIn("function computeJournalAnalyticsWeb(", web_app)
        self.assertIn(".journal-coach-grid", web_css)

        with tempfile.TemporaryDirectory() as td:
            jpath = Path(td) / "signal_journal.json"
            eng = LiveScannerEngine(broker="sim", regime="bear_distribution", journal_path=jpath)
            for _ in range(18):
                eng.step(force_new_bar=True)
            self.assertTrue(jpath.is_file())
            self.assertGreaterEqual(len(eng.signal_journal), 3)
            cats = {r["category"] for r in eng.signal_journal}
            self.assertIn("ENTRY", cats)
            self.assertIn("EXIT", cats)

            handler_cls = type("_JournalHandler", (FullStackHandler,), {"engine": eng})
            srv = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                with urlopen(f"http://127.0.0.1:{port}/api/signals?type=entries") as resp:
                    j_data = json.loads(resp.read().decode("utf-8"))
                self.assertGreaterEqual(j_data["analytics"]["entry_count"], 2)
                self.assertGreaterEqual(len(j_data["analytics"]["recommendations"]), 3)
                first_id = j_data["signals"][0]["id"]

                note_req = Request(
                    f"http://127.0.0.1:{port}/api/signals",
                    data=json.dumps({"action": "note", "id": first_id, "tag": "A+ Setup", "note": "Strong OI buildup"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urlopen(note_req) as resp:
                    note_res = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(note_res["updated"]["tag"], "A+ Setup")

                with urlopen(f"http://127.0.0.1:{port}/api/signals/csv") as resp:
                    csv_body = resp.read().decode("utf-8")
                self.assertIn("COMPOSITE_SCORE", csv_body)
                self.assertIn("A+ Setup", csv_body)
                self.assertIn("Strong OI buildup", csv_body)
            finally:
                srv.shutdown()
                srv.server_close()

            # Verify full disk reload across engine restarts preserves annotations & signals
            eng_reload = LiveScannerEngine(broker="sim", regime="adaptive", journal_path=jpath)
            matched = [r for r in eng_reload.signal_journal if r["id"] == first_id]
            self.assertEqual(len(matched), 1)
            self.assertEqual(matched[0]["tag"], "A+ Setup")
            self.assertEqual(matched[0]["note"], "Strong OI buildup")

    def test_candle_ohlc_continuity_option_calibration_and_tf_indicators(self) -> None:
        from app_server import LiveScannerEngine

        with tempfile.TemporaryDirectory() as td:
            eng = LiveScannerEngine(broker="sim", regime="adaptive", journal_path=Path(td) / "j.json")
            # Run 18 live intra-bar/1m micro-ticks and verify 1m-to-5m synchronization
            t0_1m = eng._base_1m[-1].timestamp
            for _ in range(18):
                eng.step(force_new_bar=False)
            self.assertNotEqual(eng._base_1m[-1].timestamp, t0_1m)

            for tf in (1, 3, 5, 15, 30, 60):
                payload = eng.apply_control({"timeframe_min": tf})
                cs = payload["candles"]
                self.assertGreaterEqual(len(cs), 5)
                for i, c in enumerate(cs):
                    self.assertGreaterEqual(c["high"], max(c["open"], c["close"]))
                    self.assertLessEqual(c["low"], min(c["open"], c["close"]))
                    if i > 0 and c["date"] == cs[i - 1]["date"] and c["timestamp"] > cs[i - 1]["timestamp"]:
                        self.assertAlmostEqual(c["open"], cs[i - 1]["close"], places=2)

                # Bar meta must contain real indicator series (not flattened dummy RSI=50 / VWAP=close)
                meta = payload["bar_meta"]
                self.assertEqual(len(meta), len(cs))
                if len(meta) >= 18:
                    distinct_rsi = {round(m["rsi"], 1) for m in meta[:-1]}
                    self.assertGreater(len(distinct_rsi), 2)

                # Every option chart must be continuous within each session and end smoothly at live leg LTP
                for key, spec in payload["option_charts"].items():
                    ocs = spec["candles"]
                    self.assertEqual(len(ocs), len(cs), msg=f"{key} at {tf}m")
                    self.assertAlmostEqual(ocs[-1]["close"], spec["ltp"], places=2)
                    for i, oc in enumerate(ocs):
                        self.assertGreaterEqual(oc["high"], max(oc["open"], oc["close"]))
                        self.assertLessEqual(oc["low"], min(oc["open"], oc["close"]))
                        self.assertGreaterEqual(oc["low"], 0.05)
                        if i > 0 and oc["date"] == ocs[i - 1]["date"] and oc["timestamp"] > ocs[i - 1]["timestamp"]:
                            self.assertAlmostEqual(oc["open"], ocs[i - 1]["close"], places=2)

            # Changing expiry or macro must re-price cleanly without falsely advancing open journal bars_tracked
            open_before = {r["id"]: r["bars_tracked"] for r in eng.signal_journal if r.get("status") == "OPEN"}
            p_exp = eng.apply_control({"expiry_iso": "2026-12-29", "dte_days": 12.0})
            self.assertAlmostEqual(p_exp["dte_days"], 12.0, places=2)
            for rid, bt in open_before.items():
                self.assertEqual(eng._journal_by_id[rid]["bars_tracked"], bt)

    def test_paper_debit_spread_close_iron_condor_eod_live_bar_counter_and_nse_dedup(self) -> None:
        from app_server import LiveScannerEngine
        from scoring_engine import Candle, compute_vwap_bands, session_start_index
        from nse_live_server import build_synthetic_snapshot, parse_nse_public_snapshot

        # 1. session_start_index & compute_vwap_bands reset when calendar date changes even if HH:MM increases
        cs_dates = [
            Candle("10:00", 25800, 25820, 25790, 25810, 100000, date="2026-12-01"),
            Candle("11:00", 25950, 25980, 25940, 25970, 100000, date="2026-12-02"),
        ]
        self.assertEqual(session_start_index(cs_dates), 1)
        vwaps, last_vwap, _ = compute_vwap_bands(cs_dates)
        self.assertAlmostEqual(last_vwap, (25980 + 25940 + 25970) / 3.0, places=2)

        # 2. parse_nse_public_snapshot deduplicates multi-expiry rows in records.data
        raw_multi = {
            "records": {
                "underlyingValue": 25900.0,
                "expiryDates": ["08-Dec-2026", "15-Dec-2026"],
                "data": [
                    {"strikePrice": 25900, "expiryDate": "08-Dec-2026", "CE": {"lastPrice": 185.0, "openInterest": 1000, "changeinOpenInterest": 100}, "PE": {"lastPrice": 175.0, "openInterest": 1200, "changeinOpenInterest": 150}},
                    {"strikePrice": 25900, "expiryDate": "15-Dec-2026", "CE": {"lastPrice": 265.0, "openInterest": 5000, "changeinOpenInterest": 500}, "PE": {"lastPrice": 255.0, "openInterest": 6000, "changeinOpenInterest": 600}},
                ],
            }
        }
        snap_nse = parse_nse_public_snapshot(raw_multi, "2026-12-08")
        self.assertIsNotNone(snap_nse)
        assert snap_nse is not None
        self.assertEqual(len(snap_nse.option_chain), 1)
        self.assertAlmostEqual(snap_nse.option_chain[0].ce_ltp, 185.0, places=2)

        # 3. DEBIT_SPREAD retains 100% size on manual close & portfolio Greeks after T1 hit; Iron Condor squares off at EOD
        with tempfile.TemporaryDirectory() as td:
            eng = LiveScannerEngine(broker="sim", regime="bull_breakout", journal_path=Path(td) / "j2.json")
            for _ in range(6):
                eng.step(force_new_bar=True)
            eng.latest_eval["trade_ticket"] = {
                "strategy_kind": "DEBIT_SPREAD",
                "option_type": "CE",
                "spread_net_debit": 100.0,
                "ltp": 100.0,
                "delta": 0.25,
                "theta": -4.0,
                "vega": 3.0,
                "legs": [
                    {"side": "BUY", "strike": 25900, "option_type": "CE", "ltp": 180.0},
                    {"side": "SELL", "strike": 26050, "option_type": "CE", "ltp": 80.0},
                ],
            }
            pos_sp = eng.open_strategy_trade(lots=1)
            pos_sp.t1_hit = True
            pos_sp.current_ltp = 140.0
            pg = eng.get_payload()["paper_book"]["portfolio_greeks"]
            self.assertAlmostEqual(pg["capital_deployed"], 100.0 * 65, places=1)
            # Mock lookup_ltp via current_ltp close check
            closed_sp = eng.close_paper_trade(pos_sp.id)
            self.assertAlmostEqual(closed_sp.pnl, (closed_sp.exit_ltp - 100.0) * 65, places=2)

            # Iron Condor EOD square-off at 15:20 IST
            atm_k = int(round(eng.candles[-1].close / 50.0) * 50)
            sc_p = eng._lookup_ltp(atm_k + 250, "CE", 25.0)
            lc_p = eng._lookup_ltp(atm_k + 300, "CE", 12.0)
            sp_p = eng._lookup_ltp(atm_k - 250, "PE", 25.0)
            lp_p = eng._lookup_ltp(atm_k - 300, "PE", 12.0)
            cr_now = round(max(10.0, (sc_p - lc_p) + (sp_p - lp_p)), 2)
            eng.latest_eval["trade_ticket"] = {
                "strategy_kind": "IRON_CONDOR",
                "contract": "NIFTY IRON CONDOR",
                "strike": atm_k,
                "net_credit": cr_now,
                "ltp": cr_now,
                "delta": 0.0,
                "theta": 8.0,
                "vega": -5.0,
                "legs": [
                    {"side": "SELL", "strike": atm_k + 250, "option_type": "CE", "ltp": sc_p},
                    {"side": "BUY", "strike": atm_k + 300, "option_type": "CE", "ltp": lc_p},
                    {"side": "SELL", "strike": atm_k - 250, "option_type": "PE", "ltp": sp_p},
                    {"side": "BUY", "strike": atm_k - 300, "option_type": "PE", "ltp": lp_p},
                ],
            }
            pos_ic = eng.open_strategy_trade(lots=1)
            self.assertEqual(pos_ic.status, "OPEN")
            eng.candles[-1].timestamp = "15:20"
            eng._mark_paper_positions()
            self.assertEqual(pos_ic.status, "EOD_SQUARE_OFF")
            with self.assertRaises(ValueError):
                eng.open_strategy_trade(lots=1)

            # Live broker ingestion increments _bar_counter & isolates cross-session OI velocity
            bc_before = eng._bar_counter
            snap_live = build_synthetic_snapshot("adaptive", seed=42, bars=30)
            for idx_c, sc in enumerate(snap_live.candles):
                sc.date = "2026-12-03" if idx_c < 29 else "2026-12-04"
            snap_live.candles[-1].timestamp = "09:15"
            eng._ingest_live_snapshot(snap_live)
            self.assertGreater(eng._bar_counter, bc_before)
            self.assertIsNone(eng._prev_chain_for_velocity(lookback_bars=3))

    def test_smart_money_bulk_consolidation_sl_hunt_and_psych_wired_in_all_frontends(self) -> None:
        import subprocess
        from pathlib import Path

        root = Path(__file__).resolve().parent
        docs_html = (root / "docs" / "index.html").read_text(encoding="utf-8")
        root_html = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_chart = (root / "web" / "src" / "chart.js").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        dist_html = (root / "dist" / "index.html").read_text(encoding="utf-8")
        dist_js = "\n".join(p.read_text(encoding="utf-8") for p in (root / "dist" / "assets").glob("*.js"))

        self.assertEqual(docs_html, root_html, "docs/index.html and nifty50_option_scanner.html must stay byte-identical")

        ui_tokens = (
            'id="chkSmartMoney"',
            'id="psychCoachBar"',
            'id="psychStateChip"',
            'id="psychCoachText"',
            'id="smFilterGroup"',
            'data-sm-filter="bulk"',
            'data-sm-filter="consolidation"',
            'data-sm-filter="sl_hunt"',
            'data-sm-filter="traps"',
        )
        for tok in ui_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_html)
            self.assertIn(tok, dist_html)

        logic_tokens = (
            "analyzeSmartMoneyAndPsych",
            "drawSmartMoneyZones",
            "drawSmartMoneyCallouts",
            "renderPsychCoachBar",
            "BULK_BUY",
            "BULK_SELL",
            "SL_HUNT_BULL",
            "SL_HUNT_BEAR",
            "FOMO_TOP",
            "PANIC_BOT",
            "ABSORPTION_BULL",
            "CONSOLIDATION",
        )
        for tok in logic_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_chart)
            self.assertIn(tok, dist_js)
        self.assertIn("showSmartMoney", web_app)

        # Execute analyzeSmartMoneyAndPsych via Node ESM to verify mathematical detection of
        # Consolidation, Stoploss Hunting (Bear Trap & Bull Trap), Bulk Buying, and Bulk Selling
        node_probe = """
import { analyzeSmartMoneyAndPsych } from './web/src/chart.js';
const cs = [];
let tMin = 9 * 60 + 15;
const pushBar = (o, h, l, c, v) => {
  const hh = String(Math.floor(tMin / 60)).padStart(2, '0');
  const mm = String(tMin % 60).padStart(2, '0');
  cs.push({ date: '2026-12-03', timestamp: `${hh}:${mm}`, open: o, high: h, low: l, close: c, volume: v });
  tMin += 5;
};
// 1. 8-bar tight Consolidation / Theta-Chop box around 24,500..24,518
for (let i = 0; i < 8; i++) {
  const up = i % 2 === 0;
  pushBar(up ? 24503 : 24515, 24518, 24500, up ? 24515 : 24503, 150000);
}
// 2. Bear-trap Stoploss Hunt below 24,500 support -> snaps back to 24,516
pushBar(24505, 24518, 24482, 24516, 260000);
// 3. Institutional Bulk Buying breakout candle
pushBar(24516, 24578, 24514, 24574, 380000);
for (let i = 0; i < 6; i++) {
  pushBar(24570 + i * 2, 24584 + i * 2, 24564 + i * 2, 24576 + i * 2, 160000);
}
// 4. Bull-trap Stoploss Hunt above prior high -> rejected hard
pushBar(24585, 24612, 24576, 24578, 290000);
// 5. Institutional Bulk Selling breakdown candle
pushBar(24578, 24580, 24512, 24516, 410000);

const res = analyzeSmartMoneyAndPsych(cs, { isOpt: false });
const kinds = new Set(res.events.map(e => e.kind));
if (res.consolidationZones.length < 1) throw new Error('Expected consolidation zone');
if (!kinds.has('SL_HUNT_BULL')) throw new Error('Expected SL_HUNT_BULL');
if (!kinds.has('BULK_BUY')) throw new Error('Expected BULK_BUY');
if (!kinds.has('SL_HUNT_BEAR')) throw new Error('Expected SL_HUNT_BEAR');
if (!kinds.has('BULK_SELL')) throw new Error('Expected BULK_SELL');
if (res.orderBlocks.length < 2) throw new Error('Expected Demand & Supply order blocks');
console.log('SMART_MONEY_ENGINE_OK', JSON.stringify(res.counts));
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_probe],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, f"Node probe failed: {proc.stderr}")
        self.assertIn("SMART_MONEY_ENGINE_OK", proc.stdout)

    def test_refresh_and_zoom_in_out_wired_in_every_chart_all_frontends(self) -> None:
        from pathlib import Path

        root = Path(__file__).resolve().parent
        docs_html = (root / "docs" / "index.html").read_text(encoding="utf-8")
        root_html = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_chart = (root / "web" / "src" / "chart.js").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        dist_html = (root / "dist" / "index.html").read_text(encoding="utf-8")
        dist_js = "\n".join(p.read_text(encoding="utf-8") for p in (root / "dist" / "assets").glob("*.js"))

        self.assertEqual(docs_html, root_html, "docs/index.html and nifty50_option_scanner.html must stay byte-identical")

        # Static toolbar controls across Main, Sub, ATM Twin bar, OI Walls, and Backtest Equity charts
        html_tokens = (
            'id="btnZoomIn"',
            'id="btnZoomOut"',
            'id="btnRefreshMain"',
            'id="btnSubZoomIn"',
            'id="btnSubZoomOut"',
            'id="btnSubRefresh"',
            'id="btnTwinZoomIn"',
            'id="btnTwinZoomOut"',
            'id="btnTwinRefresh"',
            'id="btnOiZoomIn"',
            'id="btnOiZoomOut"',
            'id="btnOiRefresh"',
            'id="btnBtZoomIn"',
            'id="btnBtZoomOut"',
            'id="btnBtRefresh"',
        )
        for tok in html_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_html)
            self.assertIn(tok, dist_html)

        # Dynamic per-card zoom & refresh controls on individual ATM CE & ATM PE cards + zoom state fields
        for tok in ("data-twin-zoom", "data-twin-refresh", "twinLegBars", "oiVisibleStrikes", "btZoomFrac", "subBars"):
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_app)
            self.assertIn(tok, dist_js)
        for tok in ("oiVisibleStrikes", "btZoomFrac", "subBars", "twinLegBars"):
            self.assertIn(tok, web_chart)

    def test_selectable_chart_labels_lines_and_advanced_studio_all_frontends(self) -> None:
        import subprocess
        from pathlib import Path

        root = Path(__file__).resolve().parent
        docs_html = (root / "docs" / "index.html").read_text(encoding="utf-8")
        root_html = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_css = (root / "web" / "styles" / "main.css").read_text(encoding="utf-8")
        web_chart = (root / "web" / "src" / "chart.js").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        dist_html = (root / "dist" / "index.html").read_text(encoding="utf-8")
        dist_js = "\n".join(p.read_text(encoding="utf-8") for p in (root / "dist" / "assets").glob("*.js"))

        self.assertEqual(docs_html, root_html, "docs/index.html and nifty50_option_scanner.html must stay byte-identical")

        html_tokens = (
            'id="chartObjInspector"',
            'id="objInspText"',
            'id="objInspCopy"',
            'id="objInspCustomText"',
            'id="objInspColor"',
            'id="objInspDash"',
            'id="objInspHideDel"',
            'id="objInspReset"',
            'id="chartDomTextLayer"',
            'id="atmCeTextLayer"',
            'id="atmPeTextLayer"',
            'id="btnTextSelectMode"',
            'id="btnChartSettings"',
            'id="chartSettingsModal"',
            'id="btnChartSnap"',
            'id="chkBb"',
            'id="chkVpvr"',
            'id="chkOrb"',
            'data-tool="rect"',
            'data-tool="text"',
            'value="bars"',
            'value="baseline"',
            'value="stepline"',
            'id="csPane-candles"',
            'id="csPane-indicators"',
            'id="csPane-labels"',
            'id="csPane-canvas"',
            "chart-selectable-text",
        )
        for tok in html_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_html)
            self.assertIn(tok, dist_html)

        self.assertIn(".chart-dom-label", docs_html)
        self.assertIn(".chart-dom-label", web_css)
        self.assertIn("user-select: text", web_css)

        chart_tokens = (
            "hitTestChartScene",
            "calcBollingerBands",
            "calcVolumeProfile",
            "calcSessionOrb",
            "makeDefaultChartCfg",
            "syncDomTextLayer",
            "drawSceneSelectionOverlay",
        )
        for tok in chart_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_chart)
            self.assertIn(tok, dist_js)
        for tok in ("dragObjState", "pendingLineClick", "selectedChartObj"):
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_app)

        node_probe = """
import {
  calcBollingerBands,
  calcVolumeProfile,
  calcSessionOrb,
  hitTestChartScene,
  makeDefaultChartCfg,
} from './web/src/chart.js';

const cfg = makeDefaultChartCfg();
if (cfg.bbPeriod !== 20 || cfg.vpvrBins !== 18 || cfg.scaleMode !== 'regular') {
  throw new Error('Unexpected default chart config');
}

const cs = [];
let tMin = 9 * 60 + 15;
for (let i = 0; i < 30; i++) {
  const hh = String(Math.floor(tMin / 60)).padStart(2, '0');
  const mm = String(tMin % 60).padStart(2, '0');
  const base = 24500 + Math.sin(i * 0.4) * 35 + i * 1.8;
  cs.push({
    date: '2026-12-04',
    timestamp: `${hh}:${mm}`,
    open: base - 6,
    high: base + 14,
    low: base - 12,
    close: base + 5,
    volume: 140000 + (i % 5) * 35000,
  });
  tMin += 5;
}

const bb = calcBollingerBands(cs.map(c => c.close), 20, 2);
const lastIdx = cs.length - 1;
if (!(bb.upper[lastIdx] > bb.mid[lastIdx] && bb.mid[lastIdx] > bb.lower[lastIdx])) {
  throw new Error('Bollinger Bands ordering failed');
}

const vp = calcVolumeProfile(cs, 0, cs.length, 18);
if (!vp || vp.rows.length !== 18 || !(vp.vahPrice >= vp.pocPrice && vp.pocPrice >= vp.valPrice)) {
  throw new Error('Volume Profile POC/VAH/VAL failed');
}

const orb = calcSessionOrb(cs);
if (!orb || orb.sessStartIdx !== 0 || !(orb.orbHigh >= orb.orbLow)) {
  throw new Error('Session 15m ORB calculation failed');
}

const scene = {
  items: [
    { id: 'ind:vwap', kind: 'line', points: [[40, 200], [300, 200], [600, 200]] },
    { id: 'sig:10', kind: 'label', rect: { x: 180, y: 188, w: 96, h: 24 }, text: 'STRONG BUY' },
    {
      id: 'drw:1',
      kind: 'drawing',
      subKind: 'trendline',
      handles: [{ name: 'p1', x: 100, y: 120 }, { name: 'p2', x: 240, y: 160 }],
      segments: [[100, 120, 240, 160]],
    },
  ],
};
// Label takes priority over underlying indicator line
const hitLbl = hitTestChartScene(scene, 210, 200);
if (!hitLbl || hitLbl.id !== 'sig:10') throw new Error('Expected label hit priority over line');
// Indicator line hit within tolerance
const hitLine = hitTestChartScene(scene, 420, 203);
if (!hitLine || hitLine.id !== 'ind:vwap') throw new Error('Expected indicator line hit');
// Drawing endpoint handle hit
const hitDrwHandle = hitTestChartScene(scene, 102, 121);
if (!hitDrwHandle || hitDrwHandle.id !== 'drw:1' || hitDrwHandle.activeHandle !== 'p1') {
  throw new Error('Expected drawing p1 handle hit');
}
// Empty space returns null
if (hitTestChartScene(scene, 500, 50) !== null) throw new Error('Expected null hit on empty canvas');
console.log('ADVANCED_CHART_SCENE_OK');
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_probe],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, f"Node probe failed: {proc.stderr}")
        self.assertIn("ADVANCED_CHART_SCENE_OK", proc.stdout)

    def test_interactive_atm_twin_drag_and_contract_expand_all_frontends(self) -> None:
        import subprocess
        from pathlib import Path

        root = Path(__file__).resolve().parent
        docs_html = (root / "docs" / "index.html").read_text(encoding="utf-8")
        root_html = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_css = (root / "web" / "styles" / "main.css").read_text(encoding="utf-8")
        web_chart = (root / "web" / "src" / "chart.js").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        dist_html = (root / "dist" / "index.html").read_text(encoding="utf-8")
        dist_js = "\n".join(p.read_text(encoding="utf-8") for p in (root / "dist" / "assets").glob("*.js"))

        self.assertEqual(docs_html, root_html, "docs/index.html and nifty50_option_scanner.html must stay byte-identical")

        html_tokens = (
            'id="btnTwinSyncPan"',
            'id="btnTwinContract"',
            'id="twinHeightLbl"',
            'id="btnTwinExpand"',
            'id="btnTwinStack"',
            'id="btnTwinCollapse"',
            'id="atmTwinSplitter"',
            'id="atmTwinResizeBar"',
            'id="btnCeJumpLive"',
            'id="btnPeJumpLive"',
            'id="btnCeAutoY"',
            'id="btnPeAutoY"',
        )
        for tok in html_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_html)
            self.assertIn(tok, dist_html)

        css_tokens = (
            ".atm-twin-splitter",
            ".atm-twin-resize-bar",
            ".twin-collapsed",
            ".twin-stacked",
            ".twin-float-pill",
        )
        for tok in css_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_css)

        logic_tokens = (
            "ensureTwinView",
            "twinView",
            "twinDrag",
            "twinMeasure",
            "data-twin-expand",
            "nifty_twin_layout_v1",
        )
        for tok in logic_tokens:
            self.assertIn(tok, docs_html)
            self.assertIn(tok, dist_js)
            self.assertTrue(tok in web_chart or tok in web_app, f"{tok} missing in web/src")

        node_probe = """
import { ensureTwinView, getTwinViewport } from './web/src/chart.js';

const cs = [];
let tMin = 9 * 60 + 15;
for (let i = 0; i < 80; i++) {
  const hh = String(Math.floor(tMin / 60)).padStart(2, '0');
  const mm = String(tMin % 60).padStart(2, '0');
  const base = 150 + Math.sin(i * 0.25) * 18 + i * 0.4;
  cs.push({
    date: '2026-12-08',
    timestamp: `${hh}:${mm}`,
    open: +(base - 3).toFixed(2),
    high: +(base + 7).toFixed(2),
    low: +(base - 6).toFixed(2),
    close: +(base + 2).toFixed(2),
    volume: 12000 + i * 250,
  });
  tMin += 5;
}

const mockCanvas = {
  parentElement: { getBoundingClientRect: () => ({ width: 520, height: 260 }) },
};
const mockData = {
  timeframe_min: 5,
  option_charts: {
    ce_atm: {
      key: 'ce_atm',
      candles: cs,
      ltp: cs[cs.length - 1].close,
      sl: 120,
      t1: 220,
    },
  },
};
const ui = {
  twinBars: 40,
  twinLegBars: { ce_atm: null, pe_atm: null },
  twinShowLevels: true,
  chartStyle: 'candles',
  chartTfs: { main: 5, sub: 5, ce_atm: 5, pe_atm: 5 },
};

const vpLive = getTwinViewport(mockCanvas, mockData, ui, 'ce_atm');
if (!vpLive || vpLive.startIdx !== 40 || vpLive.endIdx !== 80 || vpLive.panOffset !== 0) {
  throw new Error(`Unexpected live viewport: ${JSON.stringify(vpLive)}`);
}

// Pan backwards 15 bars into history
const tv = ensureTwinView(ui, 'ce_atm');
tv.panOffset = 15;
const vpPan = getTwinViewport(mockCanvas, mockData, ui, 'ce_atm');
if (!vpPan || vpPan.endIdx !== 65 || vpPan.startIdx !== 25 || vpPan.panOffset !== 15) {
  throw new Error(`Unexpected panned viewport: start=${vpPan?.startIdx} end=${vpPan?.endIdx} pan=${vpPan?.panOffset}`);
}

// Vertical scale expand (yScaleMult > 1 contracts price window so candles expand taller)
tv.panOffset = 0;
tv.yScaleMult = 1.0;
const vpAutoY = getTwinViewport(mockCanvas, mockData, ui, 'ce_atm');
const spanAuto = vpAutoY.maxP - vpAutoY.minP;

tv.yScaleMult = 2.2;
const vpExpY = getTwinViewport(mockCanvas, mockData, ui, 'ce_atm');
const spanExp = vpExpY.maxP - vpExpY.minP;
if (!(spanExp < spanAuto * 0.7)) {
  throw new Error(`Expected yScaleMult=2.2 to expand candles vertically: spanExp=${spanExp}, spanAuto=${spanAuto}`);
}

// Vertical scale contract (yScaleMult < 1 widens price window so candles contract smaller)
tv.yScaleMult = 0.5;
const vpConY = getTwinViewport(mockCanvas, mockData, ui, 'ce_atm');
const spanCon = vpConY.maxP - vpConY.minP;
if (!(spanCon > spanAuto * 1.4)) {
  throw new Error(`Expected yScaleMult=0.5 to contract candles vertically: spanCon=${spanCon}, spanAuto=${spanAuto}`);
}

console.log('INTERACTIVE_TWIN_VIEWPORT_OK');
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_probe],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, f"Node twin probe failed: {proc.stderr}")
        self.assertIn("INTERACTIVE_TWIN_VIEWPORT_OK", proc.stdout)

    def test_iv_increase_visualization_in_option_and_spot_charts_all_frontends(self) -> None:
        import subprocess
        from pathlib import Path
        from app_server import LiveScannerEngine

        root = Path(__file__).resolve().parent
        # 1. Backend engine must supply per-bar IV and IV-change metadata on Spot and Option charts
        with tempfile.TemporaryDirectory() as td:
            eng = LiveScannerEngine(broker="sim", regime="rbi_vol_spike", journal_path=Path(td) / "j_iv.json")
            for _ in range(4):
                eng.step(force_new_bar=True)
            payload = eng.get_payload()
            meta = payload["bar_meta"]
            self.assertEqual(len(meta), len(payload["candles"]))
            for m in meta:
                for key in ("atm_iv", "ce_iv", "pe_iv", "india_vix", "iv_chg", "iv_sess_chg"):
                    self.assertIn(key, m)
                self.assertGreater(m["atm_iv"], 5.0)
            for opt_key in ("ce_atm", "pe_atm", "ce_itm", "pe_otm"):
                spec = payload["option_charts"][opt_key]
                self.assertIn("iv", spec)
                self.assertIn("iv_sess_chg", spec)
                ocs = spec["candles"]
                self.assertAlmostEqual(ocs[-1]["iv"], spec["iv"], places=2)
                self.assertTrue(any(c["iv_chg"] > 0 for c in ocs), f"Expected IV increase bars in {opt_key}")

        # 2. All frontends (docs == root, web, dist) must wire IV controls, sub-tab & renderers
        docs_html = (root / "docs" / "index.html").read_text(encoding="utf-8")
        root_html = (root / "nifty50_option_scanner.html").read_text(encoding="utf-8")
        web_html = (root / "web" / "index.html").read_text(encoding="utf-8")
        web_chart = (root / "web" / "src" / "chart.js").read_text(encoding="utf-8")
        web_app = (root / "web" / "src" / "app.js").read_text(encoding="utf-8")
        dist_html = (root / "dist" / "index.html").read_text(encoding="utf-8")
        dist_js = "\n".join(p.read_text(encoding="utf-8") for p in (root / "dist" / "assets").glob("*.js"))

        self.assertEqual(docs_html, root_html, "docs/index.html and nifty50_option_scanner.html must stay byte-identical")
        for tok in ('id="chkIvOverlay"', 'id="chkTwinIv"', 'id="legIv"', 'id="atmTwinIv"', 'data-sub="iv"'):
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_html)
            self.assertIn(tok, dist_html)
        for tok in ("computeIvSeries", "drawIvOverlayRibbon", "drawIvSurgeBadges", "synthesizeAnchoredIvPath"):
            self.assertIn(tok, docs_html)
            self.assertIn(tok, web_chart)
            self.assertIn(tok, dist_js)
        self.assertIn("lastMainIv", web_app)
        self.assertIn("lastMainIv", docs_html)

        # 3. Node ESM probe of computeIvSeries on both Spot/Index and Option series
        node_probe = """
import { computeIvSeries } from './web/src/chart.js';

const spotCs = [];
const spotMeta = [];
const optCs = [];
let tMin = 9 * 60 + 15;
for (let i = 0; i < 36; i++) {
  const hh = String(Math.floor(tMin / 60)).padStart(2, '0');
  const mm = String(tMin % 60).padStart(2, '0');
  const spike = (i >= 14 && i <= 18) ? (i - 13) * 0.45 : (i >= 28 ? (i - 27) * 0.35 : 0);
  const atmIv = +(14.2 + spike).toFixed(2);
  const baseP = 25900 - spike * 25;
  spotCs.push({ date: '2026-12-09', timestamp: `${hh}:${mm}`, open: baseP + 8, high: baseP + 18, low: baseP - 15, close: baseP - 5, volume: 180000 });
  spotMeta.push({ atm_iv: atmIv, ce_iv: +(atmIv - 0.3).toFixed(2), pe_iv: +(atmIv + 0.5).toFixed(2) });
  optCs.push({ date: '2026-12-09', timestamp: `${hh}:${mm}`, open: 165, high: 180 + spike * 8, low: 160, close: 170 + spike * 7, volume: 65000, iv: +(atmIv + 0.5).toFixed(2) });
  tMin += 5;
}

const spotIv = computeIvSeries(spotCs, spotMeta, null, { india_vix: 17.0 });
if (!spotIv.surges.length || !(spotIv.liveSessChg > 1.5)) {
  throw new Error(`Spot IV increase detection failed: surges=${spotIv.surges.length} sessChg=${spotIv.liveSessChg}`);
}
if (!spotIv.surges[0].line1.includes('IV')) {
  throw new Error(`Unexpected spot IV surge label: ${spotIv.surges[0].line1}`);
}

const optIv = computeIvSeries(optCs, null, { option_type: 'PE', iv: optCs[optCs.length - 1].iv, contract: 'NIFTY 25900 PE' }, { india_vix: 17.0 });
if (!optIv.surges.length || !(optIv.liveSessChg > 1.5) || !optIv.byBar[17].expanding) {
  throw new Error(`Option IV increase detection failed: surges=${optIv.surges.length} sessChg=${optIv.liveSessChg}`);
}
console.log('IV_INCREASE_SERIES_OK');
"""
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", node_probe],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(proc.returncode, 0, f"Node IV probe failed: {proc.stderr}")
        self.assertIn("IV_INCREASE_SERIES_OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()




