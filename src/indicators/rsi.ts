import type { Candle } from '../types/analysis.js'

/**
 * Computes Wilder's RMA RSI series across all candles, matching `calculateRSI` exactly
 * while avoiding O(N^2) slice recalculations when attaching RSI values to swing pivots.
 */
export function calculateRsiSeries(candles: readonly Candle[], period: number = 14): number[] {
  if (candles.length === 0) return []
  if (candles.length < period + 1) {
    return candles.map(() => 50)
  }

  const result = new Array<number>(candles.length).fill(50)
  let sumGain = 0
  let sumLoss = 0

  for (let i = 1; i <= period; i++) {
    const change = candles[i]!.close - candles[i - 1]!.close
    if (change > 0) sumGain += change
    else sumLoss += Math.abs(change)
  }

  let avgGain = sumGain / period
  let avgLoss = sumLoss / period
  result[period] = avgLoss === 0 ? 100 : Number((100 - 100 / (1 + avgGain / avgLoss)).toFixed(2))

  for (let i = period + 1; i < candles.length; i++) {
    const change = candles[i]!.close - candles[i - 1]!.close
    const gain = change > 0 ? change : 0
    const loss = change < 0 ? Math.abs(change) : 0
    avgGain = (avgGain * (period - 1) + gain) / period
    avgLoss = (avgLoss * (period - 1) + loss) / period
    result[i] = avgLoss === 0 ? 100 : Number((100 - 100 / (1 + avgGain / avgLoss)).toFixed(2))
  }

  return result
}

/**
 * Calculates Wilder's Relative Strength Index (RSI) using Wilder's RMA smoothing:
 * - First `period` price changes seed the initial simple average gain and loss.
 * - Subsequent price changes apply Wilder's recursive smoothing:
 *   avgGain = (prevAvgGain * (period - 1) + currentGain) / period
 */
export function calculateRSI(candles: Candle[], period = 14): number {
  const series = calculateRsiSeries(candles, period)
  return series[series.length - 1] ?? 50
}
