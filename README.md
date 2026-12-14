# Nifty 50 option scanner

The scanner combines 32 weighted factors across technicals, open interest, options and volatility, and fundamentals. It supports simulated and broker data, paper trades and expiry payoff scenarios.

Calibrated to **NSE December 2026 F&O Specifications**:
- **Lot Size**: `65` units per lot · **Weekly Expiry**: Every **Tuesday**
- **Live Signals on Chart**: `STRONG BUY`, `BUY`, `NEUTRAL / CHOP`, `SELL`, `STRONG SELL`
- **CE & PE ITM · ATM · OTM Live Signal Charts + Strike Efficiency Optimizer**:
  - Every Spot signal stamps exact **CE/PE ITM, ATM, and OTM strikes & ₹ premiums** directly on the trigger candle, with **Zero-Gamma Flip** & **OI Walls** overlaid.
  - 6 clickable **CE/PE ITM·ATM·OTM** cards dynamically compute **Gamma-Theta Convexity**, **1-Hour Breakeven Velocity (`pts/hr`)**, and mark the mathematically optimal strike (**★**) while switching the candlestick chart straight into live **Option Premium OHLC Candles (₹)** with SL / T1 / T2 levels.
- **v4.0 Pro Quant Strategy Upgrades (32 Factors · 9 Gates)**:
  - **Andersen-Bollerslev Realized Volatility vs IV (`VRP Edge` #29)**: Distinguishes **Low-VIX Volatility Compression Squeeze Breakouts** (full Naked Gamma convexity) from **Overpriced Rich-VRP Regimes** (Debit Spread / Iron Condor edge).
  - **Expected move** uses 85% of the ATM straddle with an 85-point minimum. A chase penalty starts at 96% of the expected move. The scanner blocks further chasing at 115%.
  - **Option-implied basis** compares strike + call premium − put premium with spot and fair carry. The futures gap only contributes with an independent quote or in simulation. Check contract dates before comparing expiries.
  - **Gamma-Theta Convexity Efficiency (#32)**: Measures expected 1-hour Delta+Gamma payoff vs hourly Theta burn.
  - **Regime-Adaptive Dynamic Pillar Weighting**: Automatically shifts pillar weights across `EXPIRY_GAMMA` (0DTE OI/GEX heavy), `HIGH_VIX_EVENT` (Vol/Macro heavy), `TREND_EXPANSION` (Tech/15m HTF heavy), and `BALANCED_INTRADAY` while staying normalized to `100.0%`.
  - **Asymmetric Indian F&O Vega Playbook (4 Regimes)**:
    1. **Naked ITM/ATM Long CE/PE** in cheap/fair IV or VIX-expanding selloffs (`Delta + Vega` tailwind).
    2. A 200-point bull call spread in elevated IV, or a 250-point bear put spread in panic IV. Both legs need prices and the debit must be positive and below the width.
    3. A four-leg iron condor for qualifying range setups. The scanner checks the credit and both wing widths, and waits on a fresh flow reversal or a score at the strong threshold.
  - **Execution & Portfolio Risk Desk**: T1 50% partial booking + Auto-Breakeven Trailing Stop (`SL → Entry + ₹2`), **35-Minute Dead-Trade Time-Stop (`7` bars flat/underwater)**, **15:20 IST EOD Square-Off**, **Live Portfolio Greeks (`Net Δ, Γ, Daily Θ, Vega`)**, **Consecutive-Loss 0.5x Throttle**, and **Daily Max-Loss Circuit Breaker**.
- **Indian Broker REST & WebSocket Adapters**: Built-in support for **Zerodha Kite Connect v3**, **DhanHQ v2**, **Upstox API v2/v3**, **Fyers API v3**, and **NSE Direct**.

## Reading a strong signal

Expand **Strong CE checks** or **Strong PE checks** below **OC Confidence**. The same nine checks appear in the **9-Gate Audit & Lot Sizer** tab. The direction follows the composite score. A positive score tests a call. A negative score tests a put. A strong bearish reading on the index is labeled **STRONG SELL** and maps to **STRONG BUY PE** on the put chart.

A strong signal requires all nine checks. A high composite can still lead to a moderate signal or a wait.

| Check | Requirement for v4 |
| --- | --- |
| Feed and session | Both ATM prices and all required strategy legs must be available. New signals stop after 15:05 IST. |
| Composite | Reach the displayed threshold in the indicated direction. The base is +45 for CE and −45 for PE. |
| Technical and OI | Scores of at least +18 and +22 for CE or at most −18 and −22 for PE. |
| Agreement | At least three pillars at 12 points or more in the same direction, plus 18 agreeing factors. |
| Trend | ADX of at least 18 or an absolute squeeze score of at least 0.90. The trend over grouped bars must not oppose entry. Three 5-minute bars give a 15-minute trend. |
| Option chain | Aligned bias, weighted chain score of at least 14 in that direction, 45% confidence and 60% near-strike conviction. Missing pairs in the nine-strike window reduce confidence. |
| Walls and flow | No actively defended wall within 35 points in the trade direction. Opposing 15-minute OI flow of 0.40 or more blocks entry. |
| Premium and volatility | The ATM premium holds at least 98.5% of its reference price. Convexity reaches 1.20 and the IV-crush and expensive-volatility checks clear. |
| Range | No extreme chase beyond the expected-move limit. |

The threshold magnitude increases by 10 before 09:25 IST, 7 from 11:26 to 13:15, and 6 when chasing a move at 96% or more of its estimated range. When chain bias agrees with the setup, 15-minute flow of at least 0.30 in its direction with at least 70% confidence reduces the threshold by 2.5. Opposing flow of at least 0.15 adds 3.5. A dash means no comparable 15-minute observation. Zero indicates measured flat flow.

**OC confidence** measures agreement and input quality. It does not estimate the probability of profit. Premium checks use last prices, so spreads, slippage and fees can change execution. The single-leg lot sizer uses the selected quote and planned stop. A stop may fill at a worse price.

In live mode, a stale or failed feed, a mismatched expiry or a simulator fallback pauses entries. Freshness uses receipt time and the broker candle history. An individual option may have last traded earlier. The NSE public chain uses simulated candle history and is for reference only. Simulation remains available separately.

## Interactive charts
- **4 Chart Styles**: Switch live between **Candles**, **Heikin-Ashi**, **Hollow Candles**, and **Line / Area**, plus toggleable **Volume Histogram** and **Signals** overlays.
- **Interactive Drawing Toolbar** (anchored across live rolling buffer trims and saved independently per Spot / CE / PE contract):
  - **Crosshair & Pan (`V`)** · **Trendline (`T`)** · **Horizontal S/R Line (`H`)** · **Fibonacci Retracement with 0.618 Golden Pocket (`F`)** · **Measure Ruler with 1-Lot (65) ₹ P&L (`M` or `Shift + Drag`)** · **Long & Short 1:2 Risk:Reward Position Boxes (`R` / `S`)** · **Magnet OHLC Snap (`G`)** · **Undo (`Ctrl+Z`)** & **Clear**.
- **TradingView Navigation**:
  - **Cursor-Anchored Scroll-Wheel Zoom** (or two-finger **Pinch-to-Zoom** on touchpads/mobile).
  - **Manual Y-Axis Drag Scaling**: drag the right price axis up/down to stretch/compress candles; double-click the Y-axis or press **`Alt+R`** (`Auto Y`) to auto-fit.
  - **Live Edge Breathing Margin + `Live »` Jump Pill**, **1-Second Live Candle Countdown**, **Right Price-Axis & Bottom IST Time-Axis Crosshair Pills**, **Smart Auto-Flipping OHLC/CE/PE Tooltip**, **Synchronized Sub-Chart Crosshair**, and **Fullscreen (`⛶ Expand` / `Esc`)**.

---

The lower ATM call and put charts each have their own view. Drag to pan, drag the bottom time axis left to squeeze candles together or right to spread them apart, and drag the right price axis to scale vertically. Select **Scale** to change both axes by dragging directly inside the plot. Scroll and pinch also zoom around a candle. Choose **Trendline**, **Price level**, or **Measure** in either chart’s toolbar. Drag to draw a trendline or measurement, or tap to place a price level. **Undo** removes the last annotation for that contract and timeframe. **Live edge** restores the live view. With the chart focused, the arrow keys pan through history, **+ / −** zoom, and **End** returns to live.

## Option Chain & Payoff

Open **Option Chain & Payoff** to compare call and put last prices by strike alongside spot and the futures reference. Click a strike to use it in a scenario, or choose **Follow ATM** to track the nearest strike. **Freeze prices** holds the displayed inputs while you compare strategies and lot sizes.

The payoff chart supports long calls, long puts, long straddles, adjacent-strike bull call and bear put spreads, and long or short futures. Move the cursor or use the exit-price slider to see gross rupee P&L. Option scenarios settle at expiry and use the displayed leg prices. Futures scenarios use the contract exit price and show P&L independently of margin. Fees, slippage and funding are excluded.

The futures label identifies broker quotes, option-implied parity (strike + call − put), estimates and simulation. Only broker quotes and simulation support futures-entry scenarios. Option premium candle histories are modelled from underlying candles. The premium-by-strike curve uses the current chain snapshot.

## Standalone page

Open `nifty50_option_scanner.html` in a browser for the simulator. The page contains its own CSS and scripts. Broker data still requires a connection. Keep it byte-identical to `docs/index.html` when editing the standalone scanner.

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
# Builds the frontend and runs the JavaScript payoff and Python integration suites
```

## Live Broker Configuration
Copy `.env.example` to `.env` (or configure live inside the web app's **Broker** modal):
- **Zerodha Kite v3**: `KITE_API_KEY`, `KITE_ACCESS_TOKEN` (`pip install kiteconnect` for WS)
- **DhanHQ v2**: `DHAN_CLIENT_ID`, `DHAN_ACCESS_TOKEN` (`pip install dhanhq` for WS)
- **Upstox v2 / v3**: `UPSTOX_ACCESS_TOKEN` (`pip install upstox-python-sdk` for WS)
- **Fyers v3**: `FYERS_APP_ID`, `FYERS_ACCESS_TOKEN` (`pip install fyers-apiv3` for WS)
