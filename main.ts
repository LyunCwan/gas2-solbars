// Solana 1H bars: concentrated trend rotation with a cash gate.
//
// The final window is three days of hourly bars over seven assets, and
// a prize needs beating buy-and-hold with at most 25% drawdown and at
// least 8 trades. Holding everything is the baseline to beat, so this
// bot holds only what is actually trending:
//
//   * Score each asset by 24h return blended with 6h return, and only
//     consider assets above their 48h average (trend, not bounce).
//   * Hold the top 2 qualifying assets, rebalanced every 6 hours;
//     if none qualify, sit in cash (drawdown guard).
//   * Cut any position down 8% from cost at the next bar, whatever the
//     rotation says, and do not re-enter it that bar.
//   * Size: split cash evenly over entrants, capped by max weight.
//
// Deterministic: only the bar stream, no clock, no randomness.

import { BPS, runBars, type BuyInput, type OrderInput } from "./vendor/makefun-bars.ts";

const REBALANCE_EVERY = 6;
const TOP_N = 2;
const STOP = 0.92;
const MAX_SLIPPAGE_BPS = 10000;

const closes = new Map<string, number[]>();
let entering: string[] | null = null;
const stoppedOut = new Set<string>();

function average(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function score(symbol: string): number | null {
  const history = closes.get(symbol) ?? [];
  const n = history.length;
  if (n < 49) return null;
  const now = history[n - 1];
  const dayAgo = history[n - 25];
  const sixAgo = history[n - 7];
  const trend = average(history.slice(n - 48));
  if (now <= trend) return null;
  const dayReturn = now / dayAgo - 1;
  const sixReturn = now / sixAgo - 1;
  if (dayReturn <= 0) return null;
  return dayReturn + 0.5 * sixReturn;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const history = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      history.push(close === null ? (history[history.length - 1] ?? 0) : Number(close));
      closes.set(symbol, history);
    }

    const orders: OrderInput[] = [];

    if (state.warmingUp) return [];

    // Stop-loss first, on any bar.
    for (const [symbol, position] of state.positions) {
      if (state.close(symbol) === null) continue;
      const mark = Number(state.value(symbol, position.qty));
      if (mark < Number(position.cost) * STOP) {
        orders.push({
          side: "sell",
          symbol,
          qty: position.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        stoppedOut.add(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Buys chosen on the previous bar, after its sells filled.
    if (entering !== null) {
      const want = entering.filter((s) => !stoppedOut.has(s));
      entering = null;
      stoppedOut.clear();
      return buys(state, want);
    }
    stoppedOut.clear();

    const scoredSeq = batch.seq - state.warmupBars;
    if (closes.get(state.hello.symbols[0].symbol)!.length < 49) return [];
    if (scoredSeq % REBALANCE_EVERY !== 0) return [];

    const ranked = state.hello.symbols
      .map(({ symbol }) => ({ symbol, value: score(symbol) }))
      .filter((x): x is { symbol: string; value: number } => x.value !== null)
      .sort((a, b) => b.value - a.value)
      .slice(0, TOP_N)
      .map((x) => x.symbol);

    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !ranked.includes(symbol))
      .map(([symbol, position]) => ({
        side: "sell" as const,
        symbol,
        qty: position.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    if (sells.length === 0) return buys(state, ranked);
    entering = ranked;
    return sells;
  },
});

function buys(
  state: Parameters<Parameters<typeof runBars>[0]["onBatch"]>[0],
  symbols: string[],
): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = Math.min(TOP_N, caps.max_open_positions) - state.positions.size;
  const coming = symbols
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, Math.max(0, room));
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: "buy" as const,
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}
