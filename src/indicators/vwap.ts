import type { Candle } from '../types/analysis.js'

type TimestampedCandle = Candle & {
  timestamp?: number
  date?: string | Date
}

function normalizeEpochMs(value: number): number {
  return value > 1e11 ? value : value * 1000
}

function resolveCandleTimeMs(candle: TimestampedCandle): number | null {
  if (typeof candle.time === 'number' && Number.isFinite(candle.time)) {
    return normalizeEpochMs(candle.time)
  }
  if (typeof candle.timestamp === 'number' && Number.isFinite(candle.timestamp)) {
    return normalizeEpochMs(candle.timestamp)
  }
  if (candle.date) {
    const parsed = Date.parse(String(candle.date))
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function toUtcDateKey(timeMs: number | null): string | null {
  if (timeMs === null || !Number.isFinite(timeMs)) return null
  const date = new Date(timeMs)
  return Number.isFinite(date.getTime()) ? date.toISOString().split('T')[0]! : null
}

export function calculateVWAP(candles: Candle[]): number {
  if (candles.length === 0) return 0

  const entries = candles.map((candle) => ({
    candle,
    dateKey: toUtcDateKey(resolveCandleTimeMs(candle as TimestampedCandle)),
  }))

  const lastDatedEntry = [...entries].reverse().find((entry) => entry.dateKey !== null)
  const todayCandles = lastDatedEntry
    ? entries.filter((entry) => entry.dateKey === lastDatedEntry.dateKey).map((entry) => entry.candle)
    : candles

  const { cumulativePV, cumulativeVolume, cumulativeTypicalPrice } = todayCandles.reduce(
    (acc, c) => {
      const typicalPrice = (c.high + c.low + c.close) / 3
      return {
        cumulativePV: acc.cumulativePV + typicalPrice * c.volume,
        cumulativeVolume: acc.cumulativeVolume + c.volume,
        cumulativeTypicalPrice: acc.cumulativeTypicalPrice + typicalPrice,
      }
    },
    { cumulativePV: 0, cumulativeVolume: 0, cumulativeTypicalPrice: 0 }
  )

  if (todayCandles.length === 0) return 0
  if (cumulativeVolume > 0) return cumulativePV / cumulativeVolume
  return cumulativeTypicalPrice / todayCandles.length
}

export function calculateVWAPZScore(candles: Candle[], vwap: number): number {
  if (candles.length === 0 || vwap === 0) return 0
  const lastN = candles.slice(-20)
  const typicalPrices = lastN.map((c) => (c.high + c.low + c.close) / 3)
  const mean = typicalPrices.reduce((a, b) => a + b, 0) / typicalPrices.length
  const variance = typicalPrices.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / typicalPrices.length
  const stdDev = Math.sqrt(variance)
  if (stdDev === 0) return 0
  const currentPrice = candles[candles.length - 1]!.close
  return (currentPrice - vwap) / stdDev
}
