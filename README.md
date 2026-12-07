# btc-ledger-slow-rider

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/sadiomonro-boop/btc-ledger-slow-rider/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/sadiomonro-boop/btc-ledger-slow-rider/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A causal live trend bot for make.fun's "BTC Ledger: Trade 14 Assets, Keep the Most BTC" bounty ($50 USDC). It starts with 1 BTC, rides the strongest slow trend among ETH, SOL and RAY quoted in BTC — one 70% position at a time — and exits only on a wide 5% trailing stop or a 3% equity drawdown guard. No lookahead, no precomputed schedule, no network: every decision uses only the candles seen so far. Deterministic by construction (no randomness, no clock, no I/O besides stdin/stdout), so its two grading runs agree decision for decision. Practice window: score 1.043514 BTC, final 1.057259 BTC, worst drawdown 1.30%, 1 filled trade. See [STRATEGY.md](STRATEGY.md) for the full reasoning and walk-forward numbers.

## Run it

```sh
node main.ts
```

The bot reads one candle line per asset per step on stdin (`{"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"}`) and answers each line with exactly one decision (`{"action":"hold"}` or `{"action":"buy","pct":N}` / `{"action":"sell","pct":N}`) on stdout. Node 22 or later, no dependencies to install.

Grade it locally against the practice window with the kit's CLI:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
