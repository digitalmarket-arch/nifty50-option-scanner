# Nifty 50 v4.2 32-Factor Pro Quant Option Scanner (Full-Stack App)

Institutional full-stack **Nifty 50 Index Options Scanner & Greeks Engine (v4.2)** powered by **32 dynamically weighted high-probability factors**, **Regime-Adaptive Pillar Weighting**, a **4-Regime Full-Spectrum Strategy Playbook**, **Live Portfolio Greeks & Circuit Breaker**, and a **3-Way Walk-Forward Quantitative Backtester (`v2.0` vs `v3.0` vs `v4.0`)**.

Calibrated to **NSE December 2026 F&O Specifications**:
- **Lot Size**: `65` units per lot · **Weekly Expiry**: Every **Tuesday**
- **Live Signals on Chart**: `STRONG BUY`, `BUY`, `NEUTRAL / CHOP`, `SELL`, `STRONG SELL`
- **CE & PE ITM · ATM · OTM Live Signal Charts + Strike Efficiency Optimizer**:
  - Every Spot signal stamps exact **CE/PE ITM, ATM, and OTM strikes & ₹ premiums** directly on the trigger candle, with **Zero-Gamma Flip** & **OI Walls** overlaid.
  - 6 clickable **CE/PE ITM·ATM·OTM** cards dynamically compute **Gamma-Theta Convexity**, **1-Hour Breakeven Velocity (`pts/hr`)**, and mark the mathematically optimal strike (**★**) while switching the candlestick chart straight into live **Option Premium OHLC Candles (₹)** with SL / T1 / T2 levels.
- **v4.0 Pro Quant Strategy Upgrades (32 Factors · 9 Gates)**:
  - **Andersen-Bollerslev Realized Volatility vs IV (`VRP Edge` #29)**: Distinguishes **Low-VIX Volatility Compression Squeeze Breakouts** (full Naked Gamma convexity) from **Overpriced Rich-VRP Regimes** (Debit Spread / Iron Condor edge).
  - **Zero-Gamma Flip & Expected Move Exhaustion (#30)**: Locates the exact strike where net dealer GEX flips sign and blocks late-chasing when `>96–115%` of the `±0.85 × ATM Straddle` expected move is already consumed.
  - **Synthetic Futures & Put-Call Parity Arbitrage (#31)**: Tracks `(ATM_K + CE − PE) − Spot` (adjusted for carry) vs Futures basis to capture institutional option-flow lead signals.
  - **Gamma-Theta Convexity Efficiency (#32)**: Measures expected 1-hour Delta+Gamma payoff vs hourly Theta burn.
  - **Regime-Adaptive Dynamic Pillar Weighting**: Automatically shifts pillar weights across `EXPIRY_GAMMA` (0DTE OI/GEX heavy), `HIGH_VIX_EVENT` (Vol/Macro heavy), `TREND_EXPANSION` (Tech/15m HTF heavy), and `BALANCED_INTRADAY` while staying normalized to `100.0%`.
  - **Asymmetric Indian F&O Vega Playbook (4 Regimes)**:
    1. **Naked ITM/ATM Long CE/PE** in cheap/fair IV or VIX-expanding selloffs (`Delta + Vega` tailwind).
    2. **200pt Bull Call Debit Spread** on rallies in elevated IV (`VIX ≥ 18.5` / `IVP ≥ 65%`) to neutralize upside IV crush; **250pt Bear Put Debit Spread** in panic IV (`VIX ≥ 21.5`).
    3. **Defined-Risk 4-Leg Iron Condor** in rangebound positive-GEX chop (`ADX < 20`) with exact Net Credit, Breakevens, and Black-Scholes Probability of Profit (POP %).
  - **Execution & Portfolio Risk Desk**: T1 50% partial booking + Auto-Breakeven Trailing Stop (`SL → Entry + ₹2`), **35-Minute Dead-Trade Time-Stop (`7` bars flat/underwater)**, **15:20 IST EOD Square-Off**, **Live Portfolio Greeks (`Net Δ, Γ, Daily Θ, Vega`)**, **Consecutive-Loss 0.5x Throttle**, and **Daily Max-Loss Circuit Breaker**.
- **Indian Broker REST & WebSocket Adapters**: Built-in support for **Zerodha Kite Connect v3**, **DhanHQ v2**, **Upstox API v2/v3**, **Fyers API v3**, and **NSE Direct**.

## TradingView-Grade Interactive Chart (v4.2)
- **4 Chart Styles**: Switch live between **Candles**, **Heikin-Ashi**, **Hollow Candles**, and **Line / Area**, plus toggleable **Volume Histogram** and **Signals** overlays.
- **Interactive Drawing Toolbar** (anchored across live rolling buffer trims and saved independently per Spot / CE / PE contract):
  - **Crosshair & Pan (`V`)** · **Trendline (`T`)** · **Horizontal S/R Line (`H`)** · **Fibonacci Retracement with 0.618 Golden Pocket (`F`)** · **Measure Ruler with 1-Lot (65) ₹ P&L (`M` or `Shift + Drag`)** · **Long & Short 1:2 Risk:Reward Position Boxes (`R` / `S`)** · **Magnet OHLC Snap (`G`)** · **Undo (`Ctrl+Z`)** & **Clear**.
- **TradingView Navigation**:
  - **Cursor-Anchored Scroll-Wheel Zoom** (or two-finger **Pinch-to-Zoom** on touchpads/mobile).
  - **Manual Y-Axis Drag Scaling**: drag the right price axis up/down to stretch/compress candles; double-click the Y-axis or press **`Alt+R`** (`Auto Y`) to auto-fit.
  - **Live Edge Breathing Margin + `Live »` Jump Pill**, **1-Second Live Candle Countdown**, **Right Price-Axis & Bottom IST Time-Axis Crosshair Pills**, **Smart Auto-Flipping OHLC/CE/PE Tooltip**, **Synchronized Sub-Chart Crosshair**, and **Fullscreen (`⛶ Expand` / `Esc`)**.

---

## Quick Start (One Command)

```bash
./start.sh
# Starts on http://127.0.0.1:8850 by default (or pass a custom port):
python3 app_server.py --port 8850
```

Or run with Docker:
```bash
docker build -t nifty50-scanner .
docker run -p 8850:8850 --env-file .env nifty50-scanner
```

## Run Unit & Full-Stack Tests
```bash
npm test
# Runs node build.mjs + 22 Python unit & full-stack integration tests
```

## Live Broker Configuration
Copy `.env.example` to `.env` (or configure live inside the web app's **Broker** modal):
- **Zerodha Kite v3**: `KITE_API_KEY`, `KITE_ACCESS_TOKEN` (`pip install kiteconnect` for WS)
- **DhanHQ v2**: `DHAN_CLIENT_ID`, `DHAN_ACCESS_TOKEN` (`pip install dhanhq` for WS)
- **Upstox v2 / v3**: `UPSTOX_ACCESS_TOKEN` (`pip install upstox-python-sdk` for WS)
- **Fyers v3**: `FYERS_APP_ID`, `FYERS_ACCESS_TOKEN` (`pip install fyers-apiv3` for WS)
