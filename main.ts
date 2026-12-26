// Hourly Solana momentum bot: risk-adjusted cross-sectional momentum with a
// volatility-scaled gross exposure, a small probe book in downtrends, a
// drawdown guard, and a wide disaster stop.
//
// Every 8 bars (starting after 3 bars of history) each symbol is scored by
// its 6/12/24-hour log returns, each normalised by sqrt(horizon) and by its
// realised hourly volatility. The bot holds up to 4 positive-score symbols,
// weighted by inverse volatility (25% cap each). Gross exposure scales with
// the average selected score, from 30% up to fully invested, so a weak tape
// is mostly cash while a strong trend is fully ridden. When no symbol has a
// positive score it keeps only a 10% probe in the two least-weak symbols,
// which keeps it trading (minimum-trades guardrail) while staying far more
// defensive than buy-and-hold. Targets are traded only outside an 8%-of-equity
// hysteresis band to limit fee churn; sells fill first and the matching buys
// are sent on the next bar once proceeds are in cash. If equity falls 8%
// below its peak, target weights are halved. A position that falls 6% below
// its entry price is sold outright and cooled down for 6 bars.
//
// Parameters were chosen on the dev window by rolling 72-hour sub-window
// backtests (the final window length), favouring median sub-window PnL and
// low drawdown over the single full-window optimum.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8;
const FIRST_REBALANCE = 3;
const TOP_K = 4;
const BAND = 0.08;
const PROBE_GROSS = 0.10;
const STOP_LOSS = 0.06;
const COOLDOWN_BARS = 6;
const MAX_SLIPPAGE_BPS = 10_000;
const HORIZONS: ReadonlyArray<readonly [number, number]> = [[6, 0.4], [12, 0.35], [24, 0.25]];

/** Latest close per symbol for every batch so far, indexed by seq. */
const closes = new Map<string, (number | null)[]>();
/** Target weights waiting for sell proceeds to land before buys are sent. */
let pending: Map<string, number> | null = null;
/** Approximate entry price and last seen quantity per held symbol. */
const entryPrice = new Map<string, number>();
const lastQty = new Map<string, bigint>();
/** Local bar index until which a stopped-out symbol is excluded. */
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;

function volatility(symbol: string, seq: number): number {
  const cs = closes.get(symbol)!;
  const rets: number[] = [];
  for (let i = Math.max(1, seq - 23); i <= seq; i++) {
    const a = cs[i - 1];
    const b = cs[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) {
      rets.push(Math.log(b / a));
    }
  }
  if (rets.length <= 2) return 0.008;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

function score(symbol: string, seq: number, vol: number): number | null {
  const cs = closes.get(symbol)!;
  const now = cs[seq];
  if (now === null || now === undefined || now <= 0) return null;
  let num = 0;
  let den = 0;
  for (const [h, w] of HORIZONS) {
    const then = seq >= h ? cs[seq - h] : null;
    if (then !== null && then !== undefined && then > 0) {
      num += w * Math.log(now / then) / Math.sqrt(h);
      den += w;
    }
  }
  if (den === 0) return null;
  return (num / den) / vol;
}

function positionValue(state: BarsState, symbol: string): number {
  const p = state.positions.get(symbol);
  if (!p) return 0;
  return Number(state.value(symbol, p.qty));
}

function buyOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const wanted: Array<{ symbol: string; notional: number }> = [];
  for (const [symbol, weight] of target) {
    const cur = positionValue(state, symbol);
    const want = weight * equity;
    if (want - cur > BAND * equity) {
      const room = Math.max(0, 0.25 * equity - cur);
      const notional = Math.min(want - cur, room);
      if (notional >= minNotional) wanted.push({ symbol, notional });
    }
  }
  // Never promise more than the cash on hand: scale down proportionally.
  const total = wanted.reduce((s, x) => s + x.notional, 0);
  const cash = Number(state.cash);
  const scale = total > cash && total > 0 ? (cash * 0.999) / total : 1;
  return wanted
    .map(({ symbol, notional }) => ({
      side: 'buy' as const,
      symbol,
      notional_quote_units: BigInt(Math.floor(notional * scale)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }))
    .filter((o) => o.notional_quote_units >= BigInt(state.hello.fees.min_notional_quote_units));
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const arr = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      arr[seq] = c === null ? null : Number(c);
      closes.set(symbol, arr);
    }
    if (state.warmingUp) return [];
    const local = seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;

    // Track approximate entry prices for the disaster stop.
    for (const { symbol } of state.hello.symbols) {
      const p = state.positions.get(symbol);
      const qty = p?.qty ?? 0n;
      const prev = lastQty.get(symbol) ?? 0n;
      const c = closes.get(symbol)![seq];
      if (qty === 0n) {
        entryPrice.delete(symbol);
      } else if (qty > prev && c !== null && c !== undefined) {
        const old = entryPrice.get(symbol);
        if (old === undefined || prev === 0n) {
          entryPrice.set(symbol, c);
        } else {
          const added = Number(qty - prev);
          const held = Number(prev);
          entryPrice.set(symbol, (old * held + c * added) / (held + added));
        }
      }
      lastQty.set(symbol, qty);
    }

    // Disaster stop, checked every bar.
    const stops: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const entry = entryPrice.get(symbol);
      const c = closes.get(symbol)![seq];
      if (entry !== undefined && c !== null && c !== undefined && c < entry * (1 - STOP_LOSS)) {
        stops.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, local + COOLDOWN_BARS);
      }
    }
    if (stops.length > 0) {
      pending = null;
      return stops;
    }

    // Buys funded by last bar's sells.
    if (pending !== null) {
      const target = pending;
      pending = null;
      return buyOrders(state, target);
    }

    if (local < FIRST_REBALANCE || (local - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) return [];

    const scored: Array<{ symbol: string; score: number; vol: number }> = [];
    for (const { symbol } of state.hello.symbols) {
      if (local < (cooldownUntil.get(symbol) ?? -1)) continue;
      const vol = volatility(symbol, seq);
      const s = score(symbol, seq, vol);
      if (s !== null) scored.push({ symbol, score: s, vol });
    }
    scored.sort((a, b) => b.score - a.score);
    const positive = scored.filter((x) => x.score > 0).slice(0, TOP_K);
    let chosen = positive;
    let gross: number;
    if (positive.length > 0) {
      const avg = positive.reduce((s, x) => s + x.score, 0) / positive.length;
      gross = Math.min(0.25 * TOP_K, 0.30 + 0.70 * Math.min(1, Math.max(0, avg / 2)));
    } else {
      chosen = scored.slice(0, 2);
      gross = PROBE_GROSS;
    }
    if (chosen.length === 0) return [];

    const invTotal = chosen.reduce((s, x) => s + 1 / x.vol, 0);
    const target = new Map<string, number>();
    for (const x of chosen) {
      target.set(x.symbol, Math.min(0.25, gross * (1 / x.vol) / invTotal));
    }
    if (peakEquity > 0 && equity < 0.92 * peakEquity) {
      for (const [symbol, w] of target) target.set(symbol, w * 0.5);
    }

    const sells: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const p = state.positions.get(symbol);
      if (!p) continue;
      const cur = positionValue(state, symbol);
      const want = (target.get(symbol) ?? 0) * equity;
      if (cur > 0 && (cur - want > BAND * equity || want === 0)) {
        const frac = Math.min(1, (cur - want) / cur);
        const qty = frac >= 1 ? p.qty : (p.qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      pending = target;
      return sells;
    }
    return buyOrders(state, target);
  },
});
