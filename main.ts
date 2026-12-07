// Causal live trend bot for the BTC Ledger competition ("slow rider").
// Reads one candle line per asset per step on stdin, answers each line with
// exactly one decision. No network, no randomness, no lookahead: every
// decision uses only candles seen so far.
//
// Design (from walk-forward research on the practice window):
// - 15-minute noise whipsaws every fast exit rule. Every reactive exit
//   tested (EMA cross, below slow EMA, momentum flip) lost money versus
//   holding, because the trend never reverses for long and each exit +
//   re-entry costs 0.6% in fees plus the round trip. So the bot rides ONE
//   slow confirmed trend and exits only on a WIDE trailing stop (5% below
//   the entry peak) or an equity drawdown guard (3%) — insurance that
//   never fired on the practice window but caps a real downtrend.
// - Entry: the asset with the best risk-adjusted 48-bar momentum
//   (48-bar return / 48-bar realised volatility), once its price is above
//   its 48-bar EMA, that EMA is rising, and its 48-bar return is positive.
// - After any exit, re-entry needs a 48-step cooldown AND a fresh 18-bar
//   breakout, so the bot cannot churn.
// - One position at a time, 70% of total holdings. No dip-buy adds, no
//   rotation: both added trades and losses in testing.
//
// Protocol (RULES.txt): start 1 BTC. One line per asset per step, order
// ETH, SOL, RAY. Answer {"action":"hold"} | {"action":"buy","pct":N} |
// {"action":"sell","pct":N}, N integer 20..100 (% of TOTAL holdings).
// Fills at the next candle open, 0.3% fee. Score = final BTC x (1 - DD).

import * as readline from "node:readline";

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

// ---- Tuned parameters (walk-forward on the practice window) ----
const P = {
  emaLong: 48, // slow EMA span (bars) — the trend filter
  momSlow: 48, // momentum lookback (bars) for trend + selection
  volBars: 48, // bars of realised volatility for risk adjustment
  trendSlopeBars: 12, // bars over which the slow EMA must be rising
  breakoutBars: 18, // re-entry needs a fresh high over previous N bars
  entryMomMin: 0, // min 48-bar momentum to enter (swept: 0.01+ hurt)
  buyPct: 70, // % of total holdings on entry
  stopPct: 0.05, // trailing stop below entry peak (-5%)
  ddGuard: 0.03, // equity drawdown that triggers sell-all + cooldown
  guardCooldown: 12, // steps with no new buys after a guard trigger
  exitCooldown: 48, // steps with no new buys after any exit
  warmupBars: 48, // bars before the first entry is allowed
  lastBuyStep: 284, // no new buys at step >= this (window is 288 steps)
};

const SCALE = 1e12;
const START_BTC = 1e12;

interface AssetState {
  bars: number;
  emaLong: number;
  closes: number[]; // ring of recent closes, newest last (cap 64)
  longs: number[]; // ring of recent slow EMA values (cap 16)
  peakClose: number; // highest close since current position opened
}

interface Pending {
  kind: "buy" | "sell";
  spend: number; // buy: pBTC committed; sell: qty in 1e-12 units
  fillT: number; // t of the step this order must fill on (decision t + 900000)
}

function makeAssetState(): AssetState {
  return { bars: 0, emaLong: 0, closes: [], longs: [], peakClose: 0 };
}

const st: Record<Asset, AssetState> = {
  ETH: makeAssetState(),
  SOL: makeAssetState(),
  RAY: makeAssetState(),
};

// ---- Internal ledger (mirrors the harness, from our own decisions) ----
let balance = START_BTC; // pBTC
const pos: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 }; // qty 1e-12
const latestClose: Record<Asset, number> = { ETH: 0, SOL: 0, RAY: 0 };
const pending: Record<Asset, Pending | null> = { ETH: null, SOL: null, RAY: null };
let pendingSpend = 0;

let stepIdx = -1;
let lastT = -1;
let firstT = -1; // t of the first line; stepIdx is derived from t, not counted
let currentT = -1; // t of the line currently being processed
let peakEquity = START_BTC;
let cooldownUntil = -1;
let prevDd = 0;
let holding: Asset | null = null;
let reservedAsset: Asset | null = null; // buy decided, not yet filled
let entriesMade = 0;

function emaAlpha(span: number): number {
  return 2 / (span + 1);
}

function totalHoldings(): number {
  let e = balance;
  for (const a of ASSETS) {
    if (pos[a] > 0 && latestClose[a] > 0) {
      e += Math.floor((pos[a] * latestClose[a]) / SCALE);
    }
  }
  return e;
}

function momentum(a: Asset, bars: number): number {
  const c = st[a].closes;
  if (c.length <= bars) return -Infinity;
  const old = c[c.length - 1 - bars];
  if (old <= 0) return -Infinity;
  return c[c.length - 1] / old - 1;
}

// Realised volatility: std dev of simple 1-bar returns over volBars.
// Two-pass variance (mean first, then mean squared deviation): the
// one-pass form sumSq/count - mean^2 catastrophically cancels to exactly
// 0.0 when 1-bar returns are near-constant, and bestAsset() then skips
// the asset. Floored so a near-constant asset is never skipped.
function volatility(a: Asset): number {
  const c = st[a].closes;
  const n = P.volBars;
  if (c.length <= n) return Infinity;
  const rets: number[] = [];
  let sum = 0;
  for (let i = c.length - n; i < c.length; i++) {
    const r = c[i] / c[i - 1] - 1;
    rets.push(r);
    sum += r;
  }
  const mean = sum / rets.length;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  const variance = sq / rets.length;
  return Math.max(Math.sqrt(Math.max(variance, 0)), 1e-6);
}

function longRising(a: Asset, bars: number): boolean {
  const s = st[a].longs;
  if (s.length <= bars) return false;
  return s[s.length - 1] > s[s.length - 1 - bars];
}

// Established uptrend: price above the slow EMA, slow EMA rising, and the
// 48-bar return above the entry threshold.
function trendOK(a: Asset): boolean {
  const s = st[a];
  if (s.closes.length === 0) return false;
  const close = s.closes[s.closes.length - 1];
  return (
    close > s.emaLong &&
    longRising(a, P.trendSlopeBars) &&
    momentum(a, P.momSlow) > P.entryMomMin
  );
}

// Best risk-adjusted 48-bar momentum among assets with a valid trend.
function bestAsset(): Asset | null {
  let best: Asset | null = null;
  let bestScore = -Infinity;
  for (const a of ASSETS) {
    const m = momentum(a, P.momSlow);
    const v = volatility(a);
    if (m === -Infinity || !Number.isFinite(v) || v <= 0) continue;
    const score = m / v;
    if (score > bestScore) {
      bestScore = score;
      best = a;
    }
  }
  return best;
}

function isBreakout(a: Asset, close: number): boolean {
  const c = st[a].closes;
  const n = Math.min(P.breakoutBars, c.length - 1);
  if (n <= 0) return false;
  let m = -Infinity;
  for (let i = c.length - 1 - n; i < c.length - 1; i++) {
    if (c[i] > m) m = c[i];
  }
  return close > m;
}

function buy(asset: Asset, e: number): string {
  const spend = Math.floor((e * P.buyPct) / 100);
  if (spend <= 0 || spend > balance - pendingSpend) {
    return JSON.stringify({ action: "hold" });
  }
  st[asset].peakClose = latestClose[asset];
  // The fill must land on this asset's next line (one 15-min step later).
  // If that line never arrives, the harness rejects the order and the
  // fill is discarded in applyFill() instead of executing late.
  pending[asset] = { kind: "buy", spend, fillT: currentT + 900000 };
  pendingSpend += spend;
  reservedAsset = asset;
  return JSON.stringify({ action: "buy", pct: P.buyPct });
}

function exitSell(asset: Asset, cooldownSteps: number = P.exitCooldown): string {
  cooldownUntil = Math.max(cooldownUntil, stepIdx + cooldownSteps);
  pending[asset] = { kind: "sell", spend: pos[asset], fillT: currentT + 900000 };
  return JSON.stringify({ action: "sell", pct: 100 });
}

function decide(asset: Asset, close: number): string {
  const s = st[asset];
  const e = totalHoldings();
  if (e > peakEquity) peakEquity = e;
  const dd = (peakEquity - e) / peakEquity;

  // Drawdown guard (edge-triggered): only a FRESH breach cuts the
  // position and stands the bot down. A stale drawdown from a realised
  // loss must not lock out entries forever.
  const freshBreach = dd > P.ddGuard && prevDd <= P.ddGuard;
  prevDd = dd;
  if (freshBreach) {
    // A guard cut stands the bot down briefly (guardCooldown); a
    // trailing-stop exit stands it down longer (exitCooldown, via
    // exitSell's default). Keep the two apart on purpose.
    cooldownUntil = Math.max(cooldownUntil, stepIdx + P.guardCooldown);
    if (pos[asset] > 0) return exitSell(asset, P.guardCooldown);
    return JSON.stringify({ action: "hold" });
  }

  const inCooldown = stepIdx < cooldownUntil;
  const canBuy = !inCooldown && stepIdx >= P.warmupBars && stepIdx < P.lastBuyStep;

  if (pos[asset] > 0) {
    // We hold this asset: only a wide trailing stop gets us out.
    if (close > s.peakClose) s.peakClose = close;
    if (close < s.peakClose * (1 - P.stopPct)) return exitSell(asset);
    return JSON.stringify({ action: "hold" });
  }

  // Flat in this asset: only enter when we hold nothing elsewhere and
  // have no buy already waiting to fill (fills land next step).
  if (holding !== null || reservedAsset !== null) return JSON.stringify({ action: "hold" });
  if (!canBuy) return JSON.stringify({ action: "hold" });
  // Min-bar insurance: if nothing has ever entered by step 240, a
  // 0-trade outcome is strictly worse than any filled trade, so relax
  // entry to the highest-momentum asset with a positive 48-bar return
  // trading above its slow EMA (no EMA-rising requirement, no
  // risk-adjusted ranking). Still 70%, still one position. This never
  // fires on the practice window (entry at step 55) or the mirrored
  // down-window (entry at step 48).
  if (entriesMade === 0 && stepIdx >= 240) {
    let fb: Asset | null = null;
    let fbM = 0;
    for (const a of ASSETS) {
      const m = momentum(a, P.momSlow);
      const c = st[a].closes;
      if (m > fbM && c.length > 0 && c[c.length - 1] > st[a].emaLong) {
        fbM = m;
        fb = a;
      }
    }
    if (fb === asset) return buy(asset, e);
    return JSON.stringify({ action: "hold" });
  }
  if (!trendOK(asset)) return JSON.stringify({ action: "hold" });
  if (bestAsset() !== asset) return JSON.stringify({ action: "hold" });
  // Re-entries (after any exit) need a fresh breakout, not just a trend
  // that never went away.
  if (entriesMade > 0 && !isBreakout(asset, close)) {
    return JSON.stringify({ action: "hold" });
  }
  return buy(asset, e);
}

function applyFill(asset: Asset, open: number, t: number): void {
  const p = pending[asset];
  if (p === null) return;
  // The order only fills on this asset's line at the fill step. If that
  // line never arrived (no candle at the fill step), the harness rejected
  // the order — discard it here instead of executing a phantom fill at a
  // later line's open. The ledger is untouched: no balance, position, or
  // entriesMade change.
  if (t > p.fillT) {
    pending[asset] = null;
    if (p.kind === "buy") pendingSpend -= p.spend;
    if (reservedAsset === asset) reservedAsset = null;
    return;
  }
  if (t < p.fillT) return; // not the fill step yet; keep waiting
  pending[asset] = null;
  if (p.kind === "buy") {
    const spend = p.spend;
    pendingSpend -= spend;
    const qty = Math.floor((Math.floor((spend * 9970) / 10000) * SCALE) / open);
    if (qty > 0) {
      balance -= spend;
      pos[asset] += qty;
      // The trailing stop trails from the actual entry fill price, not
      // the close the decision was made on.
      st[asset].peakClose = open;
      if (holding === null) holding = asset;
      entriesMade += 1;
      // Re-arm the drawdown guard for the new ride: a realised loss
      // from a previous ride leaves dd above the guard forever while
      // flat, so without this reset a re-entered ride would have no
      // guard at all. The edge-trigger is otherwise unchanged.
      prevDd = 0;
      peakEquity = totalHoldings();
    }
    if (reservedAsset === asset) reservedAsset = null;
  } else {
    const qty = p.spend;
    const proceeds = Math.floor((Math.floor((qty * open) / SCALE) * 9970) / 10000);
    balance += proceeds;
    pos[asset] -= qty;
    if (pos[asset] <= 0) {
      pos[asset] = 0;
      if (holding === asset) holding = null;
    }
  }
}

function onLine(line: string): string {
  let msg: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return JSON.stringify({ action: "hold" });
  }
  const asset = msg.asset;
  if (asset !== "ETH" && asset !== "SOL" && asset !== "RAY") {
    return JSON.stringify({ action: "hold" });
  }
  const t = typeof msg.t === "number" ? msg.t : -1;
  const open = Number(msg.open);
  const close = Number(msg.close);
  if (!Number.isFinite(open) || open <= 0 || !Number.isFinite(close) || close <= 0) {
    return JSON.stringify({ action: "hold" });
  }
  if (t !== lastT) {
    // Derive the step index from t (absolute 15-min steps since the
    // first line) instead of counting t changes: a step where BTC is
    // missing sends no lines at all, and counting would let warmup,
    // lastBuyStep and cooldowns drift by a step.
    if (t >= 0) {
      if (firstT < 0) firstT = t;
      stepIdx = Math.round((t - firstT) / 900000);
    } else {
      stepIdx += 1;
    }
    lastT = t;
  }
  currentT = t;

  // This line's open is the fill price for any order decided last step.
  applyFill(asset, open, t);

  latestClose[asset] = close;
  const s = st[asset];
  s.bars += 1;
  if (s.bars === 1) {
    s.emaLong = close;
  } else {
    s.emaLong += emaAlpha(P.emaLong) * (close - s.emaLong);
  }
  s.closes.push(close);
  if (s.closes.length > 64) s.closes.shift();
  s.longs.push(s.emaLong);
  if (s.longs.length > 16) s.longs.shift();

  return decide(asset, close);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  process.stdout.write(onLine(line) + "\n");
});
