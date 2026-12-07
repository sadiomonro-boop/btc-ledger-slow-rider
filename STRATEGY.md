# STRATEGY.md — btc-ledger-slow-rider

A causal live trend bot for the BTC Ledger competition. It starts with
1 BTC, trades ETH, SOL and RAY quoted in BTC, and is scored on final BTC
times (1 − worst drawdown) over 288 fifteen-minute candles.

## The core idea

Fifteen-minute noise whipsaws every fast exit rule. In research on the
practice window (1–4 Dec 2026), every reactive exit tested — EMA
crossovers, closing below the slow EMA, momentum flips, tight trailing
stops — lost money versus holding, because the trend never reverses for
long and each exit plus re-entry costs 0.6% in fees plus the round trip.
A plain EMA trend-follower with fast exits scored 0.95–0.99 on practice;
buying once and holding scored 1.03–1.04.

So this bot rides **one slow confirmed trend** and exits only on wide,
slow protection:

1. **Entry — the strongest slow trend.** Once 48 bars have passed, on
   each line the bot checks whether the asset is in an established
   uptrend: its close is above its 48-bar EMA, that EMA has risen over
   the last 12 bars, and its 48-bar return is positive. Among the assets
   in an uptrend it picks the one with the best **risk-adjusted**
   48-bar momentum (48-bar return divided by 48-bar realised
   volatility of 1-bar returns), so it prefers the calm climber (ETH
   on the practice window) over the noisy one (RAY). It buys **70% of
   total holdings** in that one asset and holds nothing else.
2. **Exit — wide trailing stop only.** While holding, the bot tracks the
   highest close since the entry fill. It sells everything only if the
   close falls **5% below that peak**. Nothing else gets it out: not an
   EMA cross, not a red candle, not a weaker asset.
3. **Drawdown guard.** The bot tracks its own equity (BTC balance plus
   positions at latest closes) against its peak. On a **fresh** breach
   of a **3%** equity drawdown it sells everything and stands down for
   12 steps. The guard is edge-triggered: a stale drawdown from an
   already-realised loss never locks out entries forever.
4. **No churn after an exit.** After any exit the bot waits **48 steps**
   and a re-entry additionally needs a **fresh 18-bar breakout** (a new
   high over the previous 18 closes), not just a trend that never went
   away. There are no dip-buy adds and no rotation between assets: both
   added trades and losses in testing.

## What it does not do

- No lookahead: every decision uses only candles seen so far. The final
  window's candles do not exist yet, so no schedule is precomputed and
  nothing is replayed from the practice data.
- No network, no randomness, no clock. The bot is a pure function of
  its input lines, so its two grading runs agree decision for decision.
- No copying: the logic, parameters and sizing are this entry's own,
  tuned walk-forward on the practice window (see below).

## Internal ledger

The harness never tells the bot its balance, so the bot keeps its own
ledger from its own decisions: BTC balance, positions, pending orders,
and latest closes. A buy decided on one step fills at the next candle's
open (0.3% fee); the bot applies the fill when that line arrives, using
that line's open as the fill price, before deciding. A sell of 100%
sells the whole position. Sizes are always a percentage of **total
holdings** (balance plus positions at latest closes), floored exactly
as the rules define them.

## Parameters

| Parameter | Value | Meaning |
|---|---|---|
| Slow EMA span | 48 bars | Trend filter |
| Momentum lookback | 48 bars | Trend + selection |
| Volatility lookback | 48 bars | Risk adjustment |
| Trend slope window | 12 bars | Slow EMA must rise over this |
| Re-entry breakout | 18 bars | Fresh high required to re-enter |
| Entry size | 70% | Of total holdings, one position |
| Trailing stop | 5% | Below highest close since entry fill |
| Drawdown guard | 3% | Fresh breach sells all, 12-step stand-down |
| Exit cooldown | 48 steps | Before any re-entry |
| Warmup | 48 bars | No entries before this |
| Last buy step | 284 | No new buys in the final 4 steps |

## Validation (practice window, 288 steps, 1–4 Dec 2026)

Measured with a black-box driver that feeds the bot the kit's practice
candles and scores it with a ledger reimplemented from RULES.txt, then
confirmed with the kit's own `grade-local`:

- **Full window: score 1.043514 BTC, final 1.057259 BTC, worst
  drawdown 1.30%, 1 filled trade** (buy of ETH decided at step 55,
  filled at step 56 open, held to the end). The 5% stop and the 3%
  guard never fired.
- Walk-forward, expanding prefixes: 48 steps 1.000000 (flat, warmup),
  96 steps 0.978395, 144 steps 0.979949, 192 steps 0.978684, 240 steps
  1.005756, 288 steps 1.043514.
- Walk-forward, non-overlapping 96-step windows: first 0.978395,
  second 0.987835, third 1.020230.
- The early slices sit below 1.0 because the single ride dips before
  the late-window rally; the edge is back-loaded in this window. The
  full-window result and the third window (+2.0%) are the honest read.
- Stress test: the same window mirrored into a downtrend scores
  0.944884 (final 0.977904, drawdown 3.38%, 2 trades) — the guard cut
  the position at step 246 after a counter-trend bounce entry (SOL at
  step 48). The downside of a trend ride is a few percent, not a
  blow-up.

## Runtime

The bot is O(1) per line: a handful of EMA updates and one 48-bar
volatility pass over at most 64 stored closes, all in memory, no I/O
besides stdin/stdout. A full 288-step run (864 lines) finishes in well
under a second on this machine — orders of magnitude inside the 300 s
sandbox budget, with no dependence on machine speed. It writes nothing
to stderr.

## Things tried and rejected

- **Fast EMA trend-following (6/18) with trend-break exits:** 14–21
  trades, score 0.95–0.99, drawdown up to 4.9%. Churn.
- **Pullback entries into a rising slow EMA:** still 21 trades, 0.949.
- **Dip-buy adds:** bought into falling knives; removing them helped.
- **Rotation to a stronger asset:** extra exits, no gain.
- **Faster momentum (36 bars) for entry:** score 0.9404. Slower is
  better here.
- **Higher entry-momentum threshold (48-bar return > 1%):** entered
  later on a noisier asset, score 0.935. Enter as soon as the slow
  trend confirms.
- **Bigger size (85%):** full-window score 1.0529 but drawdown 1.56% —
  rejected as a risk choice (a small score gain for a higher drawdown),
  not because of any competition rule; RULES.txt sets no drawdown cap.
  70% is the balance point.
