# Volatility-Scaled Momentum Rotation

![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/pamahorl99/makefun-sol26-20261226-morning/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/pamahorl99/makefun-sol26-20261226-morning/reward.svg)

Entry for the [Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2) on [make.fun](https://make.fun).

## Strategy

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly-bars
replay across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.

- Every 8 bars, each symbol is scored by its 6/12/24-hour log returns,
  normalised by sqrt(horizon) and by realised hourly volatility
  (risk-adjusted cross-sectional momentum).
- It holds up to 4 positive-score symbols, inverse-volatility weighted with a
  25% per-symbol cap. Gross exposure scales with the average selected score
  (30% up to fully invested), so weak tapes are mostly cash and strong trends
  are fully ridden.
- With no positive score anywhere, it keeps only a 10% probe in the two
  least-weak symbols: defensive versus buy-and-hold, while still trading
  enough to meet the minimum-trades guardrail.
- Targets trade only outside an 8%-of-equity hysteresis band to limit fee
  churn; sells fill first and matching buys go out on the next bar.
- Drawdown guard: target weights halve when equity is 8% below its peak.
- Disaster stop: a position 6% below its entry price is sold and cooled down
  for 6 bars.

Parameters were selected on the dev window using rolling 72-hour sub-window
backtests (the final window length), favouring median sub-window PnL and low
drawdown over the single full-window optimum. On the dev window the bot
finished at about -1.5% net PnL with 2.3% max drawdown and 41 trades, versus
about -8.7% for the buy-and-hold baseline.

## Layout

- `main.ts` — the bot entrypoint (`node main.ts`).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored unchanged.

## License

MIT — see [LICENSE](LICENSE).
