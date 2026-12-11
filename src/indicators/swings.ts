import type { Candle, SwingPoint, SwingPointWithRsi } from '../types/analysis.js'

/**
 * Identifies local swing highs and lows using a basic fractal approach.
 * A high is a peak if it is higher than its neighbors.
 * A low is a trough if it is lower than its neighbors.
 */
export function calculateSwings(candles: Candle[], lookback: number = 2): SwingPoint[] {
  if (candles.length < lookback * 2 + 1) return []

  const indices = Array.from({ length: candles.length - lookback * 2 }, (_, idx) => idx + lookback)

  return indices.flatMap((i): SwingPoint[] => {
    const current = candles[i]
    if (!current) return []

    const lookbackRange = Array.from({ length: lookback }, (_, j) => j + 1)
    const neighbors = lookbackRange.map((j) => ({
      prev: candles[i - j],
      next: candles[i + j],
    }))

    const valid = neighbors.every((n) => n.prev && n.next)
    if (!valid) return []

    const isHigh = neighbors.every((n) => n.prev!.high < current.high && n.next!.high <= current.high)
    const isLow = neighbors.every((n) => n.prev!.low > current.low && n.next!.low >= current.low)

    if (isHigh) return [{ type: 'HIGH', price: current.high, time: current.time }]
    if (isLow) return [{ type: 'LOW', price: current.low, time: current.time }]
    return []
  })
}

/**
 * Fractal swing detector that attaches the 14-period Wilder RSI at each swing candle
 * and truncates to the most recent `maxSwings` pivots for divergence and Wave 3 checks.
 */
export function calculateSwingsWithRsi(
  candles: readonly Candle[],
  rsiSeries: readonly number[],
  lookback: number = 2,
  maxSwings: number = 10
): SwingPointWithRsi[] {
  if (candles.length < lookback * 2 + 1) return []

  const swings: SwingPointWithRsi[] = []
  for (let i = lookback; i < candles.length - lookback; i++) {
    const current = candles[i]
    if (!current) continue

    let isHigh = true
    let isLow = true
    for (let j = 1; j <= lookback; j++) {
      const prev = candles[i - j]
      const next = candles[i + j]
      if (!prev || !next) {
        isHigh = false
        isLow = false
        break
      }
      if (!(prev.high < current.high && next.high <= current.high)) isHigh = false
      if (!(prev.low > current.low && next.low >= current.low)) isLow = false
    }

    const rsi14 = Number((rsiSeries[i] ?? 50).toFixed(2))
    if (isHigh) {
      swings.push({ type: 'HIGH', price: current.high, time: current.time, rsi14 })
    } else if (isLow) {
      swings.push({ type: 'LOW', price: current.low, time: current.time, rsi14 })
    }
  }

  return swings.slice(-maxSwings)
}
