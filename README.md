# btc-race-4h-20261201-1000

[![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/novia2698/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/novia2698/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A cbBTC scalper for make.fun's 4-hour BTC race: a trend-riding core (90% of cash on a 12/26 EMA cross, 200 bps stop, 360-bar hold) plus small $120 RSI-dip scalp lots (TP +40 bps, SL -70 bps, 45-bar hold) that keep the trade count above the 20-trade guardrail. Backtested on the kit's 24-hour dev window at about +$15 net PnL, ~200 trades, ~2% max drawdown.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (hello, one batch per 1-minute bar, done) through the vendored shim in `vendor/`. It needs no arguments, no network, and no environment: every decision is a pure function of the bars it receives.

---

<sub>Entered on [make.fun](https://make.fun/?ref=bpr1tvsc&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
