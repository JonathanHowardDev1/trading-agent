# Trading Agent

A Node.js research and backtesting project for evaluating cost-aware WBNB/USDT trading strategies on BNB Chain.

The project combines historical market data, technical indicators, configurable entry and exit rules, transaction-cost modeling, and account-level risk controls. It is intended for strategy research and paper analysis. It does **not** currently submit live trades or guarantee profitable results.

## What it evaluates

- RSI, Bollinger Bands, SMA, EMA, ATR, recent pullbacks, price returns, volume, and bullish reversal signals
- Mean-reversion entries with configurable technical filters
- Fixed or ATR-based dynamic stop losses, trailing stops, and maximum holding periods
- Position sizing, cooldowns, daily trade limits, daily-loss limits, drawdown stops, and consecutive-loss controls
- PancakeSwap V3 pool fees, slippage, gas, token approval costs, and profit-to-cost thresholds
- Expected, conservative, and stress cost scenarios
- Strategy configurations through repeatable historical backtests and parameter comparison runs

## Repository layout

The runnable project is inside the `trading-agent/` directory.

| Path | Purpose |
| --- | --- |
| `trading-agent/src/download-candles.js` | Downloads paginated Binance or Binance.US OHLCV candles and stores metadata with a SHA-256 hash. |
| `trading-agent/src/validate-data.js` | Checks candle structure, timestamps, gaps, duplicates, range coverage, and dataset integrity. |
| `trading-agent/src/indicators.js` | Calculates RSI, Bollinger Bands, SMA, EMA, ATR, rolling highs, returns, volume ratios, and reversal signals. |
| `trading-agent/src/strategy.js` | Applies entry and exit rules and calculates targets, stops, and projected reward-to-risk. |
| `trading-agent/src/cost-model.js` | Models round-trip fees, slippage, gas, approval costs, net return, and profit-to-cost ratios. |
| `trading-agent/src/risk-manager.js` | Enforces position, frequency, cooldown, loss, drawdown, and pause controls. |
| `trading-agent/src/backtest.js` | Runs the historical simulation and reports trades, costs, returns, drawdown, and skipped-signal reasons. |
| `trading-agent/src/compare-cost-profiles.js` | Repeats backtests across cost profiles and projected-movement thresholds. |
| `trading-agent/src/quote-costs.js` | Queries PancakeSwap V3 QuoterV2 to estimate live round-trip routing and gas costs. |
| `trading-agent/configs/` | Contains baseline, scalp, dynamic-stop, and cost-scenario configurations. |

## Requirements

- Node.js 18 or newer
- Internet access for downloading candles or requesting live PancakeSwap quotes
- Optional BNB Chain RPC URL for `quote-costs.js`

## Setup

```bash
git clone https://github.com/JonathanHowardDev1/trading-agent.git
cd trading-agent/trading-agent
npm install
```

The historical data, validation, indicator, strategy, risk, cost-model, and backtest scripts use Node.js built-ins. The live PancakeSwap quote utility also requires ethers:

```bash
npm install ethers
```

## Quick start

### 1. Download historical candles

This example downloads five-minute BNB/USDT candles for January through March 2026:

```bash
node src/download-candles.js \
  --symbol BNBUSDT \
  --interval 5m \
  --start 2026-01-01 \
  --end 2026-03-31 \
  --output data/bnbusdt-5m-2026-q1.json
```

### 2. Validate the dataset

```bash
node src/validate-data.js \
  --data data/bnbusdt-5m-2026-q1.json
```

Do not use a dataset for backtesting if validation reports errors.

### 3. Run a backtest

```bash
node src/backtest.js \
  --data data/bnbusdt-5m-2026-q1.json \
  --config configs/baseline.json \
  --mode fast
```

The result includes starting and ending value, net return, win rate, profit factor, maximum drawdown, total modeled costs, average holding time, cancelled entries, and buy-and-hold comparison values.

### 4. Compare assumptions and movement thresholds

```bash
node src/compare-cost-profiles.js \
  --data data/bnbusdt-5m-2026-q1.json \
  --config configs/baseline.json \
  --profiles configs/cost-profiles.json \
  --movements 0.5,1,1.5
```

This runs the same strategy under expected, conservative, and stress cost assumptions and writes the complete comparison to `results/`.

### 5. Estimate current PancakeSwap V3 costs

```bash
export BSC_RPC_URL="https://your-bnb-chain-rpc.example"
node src/quote-costs.js
```

If `BSC_RPC_URL` is omitted, the script uses the public BNB Chain RPC configured in the source. The quote script is read-only: it requests route estimates and does not sign or broadcast transactions.

## Configuration

Copy an existing JSON file in `configs/` and adjust the values for a new experiment. Important groups include:

- Capital and sizing: `startingUsdt`, `maximumPositionPercent`
- Entry filters: `rsiEntryMaximum`, `minimumPullbackPercent`, `maximumBollingerPosition`, `minimumAtrPercent`
- Exit behavior: `stopLossPercent`, `trailingActivationPercent`, `trailingStopPercent`, `maximumHoldMinutes`
- Risk limits: `maximumTradesPerDay`, `maximumDailyLossPercent`, `maximumDrawdownPercent`, `maximumConsecutiveLosses`
- Economic filters: `minimumNetProfitUsdt`, `minimumProfitToCostRatio`, `minimumNetRewardRiskRatio`
- Execution assumptions: pool fee, slippage, gas price, gas units, and cost multiplier

Keep each experiment's data range, candle interval, configuration file, and cost assumptions together so results remain reproducible.

## Development approach

The strategy and test scenarios were developed iteratively using structured prompt engineering and AI-assisted coding. Generated logic and proposed parameter changes were reviewed against the source code, then evaluated with deterministic dataset validation, historical backtests, cost-profile comparisons, and recorded rejection reasons. AI assistance is not treated as evidence that a strategy is correct or profitable.

## Current limitations

- Historical simulation and quote research only; live order execution is not implemented
- Results depend on historical candle quality and configured cost assumptions
- Backtests cannot reproduce every source of live execution risk, including latency, MEV, route changes, liquidity changes, and RPC failures
- Configuration optimization can overfit a selected historical period
- No financial or investment advice

## Responsible use

Use isolated research data and small paper positions when experimenting. Review every configuration and output before drawing conclusions. Never place private keys, seed phrases, or funded-wallet credentials in this repository.
