import type { Candle, CompactWaveTelemetryBundle, TechnicalAnalysis } from '../types/analysis.js'
import { detectTrend } from '../indicators/trend.js'
import { calculateVWAP, calculateVWAPZScore } from '../indicators/vwap.js'
import { calculateRSI } from '../indicators/rsi.js'

import { calculateATR } from '../indicators/atr.js'
import { calculateEMA, calculateEMASlope } from '../indicators/ema.js'
import { calculateORB } from '../indicators/orb.js'
import { calculateSwings } from '../indicators/swings.js'
import { compressWaveBundle, detectWaveConfluenceV2, detectWaveStructure } from '../indicators/waves.js'
import type { DailyContext } from '../types/technical-analysis.js'
import { calculateVolumeProfile } from '../indicators/volume-profile.js'
import { calculateADX } from '../indicators/adx.js'

function resolvePreviousDayVolumeProfile(prevDayStart: number, currentDayStart: number, intradayCandles?: Candle[]) {
  if (!intradayCandles || intradayCandles.length === 0) return undefined
  const prevDayIntraday = intradayCandles.filter((c) => c.time >= prevDayStart && c.time < currentDayStart)
  if (prevDayIntraday.length === 0) return undefined
  return calculateVolumeProfile(prevDayIntraday, 5) ?? undefined
}

export function analyzeDailyContext(candles1d: Candle[], intradayCandles?: Candle[]): DailyContext | null {
  if (candles1d.length < 15) return null

  const atr14 = calculateATR(candles1d, 14)
  const prevDay = candles1d[candles1d.length - 2]
  const currentDay = candles1d[candles1d.length - 1]

  if (!prevDay || !currentDay) return null

  const pdh = prevDay.high
  const pdl = prevDay.low
  const pdc = prevDay.close
  const pdr = pdh - pdl

  const isCompression = pdr < 0.7 * atr14
  const openingRange =
    calculateORB(intradayCandles && intradayCandles.length > 0 ? intradayCandles : candles1d) ?? undefined
  const previousDayVolumeProfile = resolvePreviousDayVolumeProfile(prevDay.time, currentDay.time, intradayCandles)

  return {
    atr14,
    pdh,
    pdl,
    pdc,
    pdr,
    isCompression,
    currentDayOpen: currentDay.open,
    openingRange,
    previousDayVolumeProfile,
  }
}

export function analyzeTechnical(
  candles: Candle[],
  timeframe: string = '15m',
  emaPeriods: number[] = []
): TechnicalAnalysis {
  if (candles.length === 0) {
    throw new Error('Cannot analyze technical indicators without candles')
  }

  const trend = detectTrend(candles)
  const vwap = calculateVWAP(candles)
  const rsi = calculateRSI(candles)

  const lastCandle = candles[candles.length - 1]!
  const last = lastCandle.close

  const highs = candles.slice(-20).map((c) => c.high)
  const lows = candles.slice(-20).map((c) => c.low)

  const resistance = Math.max(...highs)
  const support = Math.min(...lows)

  const vwapPosition = last > vwap ? 'above' : 'below'

  const ema: Record<string, number> = Object.fromEntries(
    emaPeriods.map((period) => [period, calculateEMA(candles, period)])
  )
  const emaSlope: Record<string, number> = Object.fromEntries(
    emaPeriods.map((period) => [period, calculateEMASlope(candles, period)])
  )

  const vwapZScore = calculateVWAPZScore(candles, vwap)
  const adx = calculateADX(candles, 14)
  const atr14 = calculateATR(candles, 14)

  const swings = calculateSwings(candles, 2)
  const waveContext = detectWaveStructure(swings, last)
  const waveConfluence =
    candles.length >= 5
      ? detectWaveConfluenceV2({ timeframe, candles, currentPrice: last, lookback: 2 })
      : undefined
  const openingRange = calculateORB(candles) ?? undefined

  return {
    trend,
    support,
    resistance,
    vwap,
    vwapPosition,
    price: last,
    rsi,
    timeframe,
    ema,
    swings,
    waveContext,
    ...(waveConfluence ? { waveConfluence } : {}),
    openingRange,
    vwapZScore,
    emaSlope,
    adx,
    atr14,
  }
}

export function analyzeMultiTimeframe(
  candles1h: Candle[],
  candles30m: Candle[],
  candles15m: Candle[],
  candles5m: Candle[]
) {
  const tf1h = analyzeTechnical(candles1h, '1h', [50, 200])
  const tf30m = analyzeTechnical(candles30m, '30m', [9, 21])
  const tf15m = analyzeTechnical(candles15m, '15m', [9, 21])
  const tf5m = analyzeTechnical(candles5m, '5m', [9, 21])

  const w15 = tf15m.waveConfluence
  const w5 =
    tf5m.waveConfluence ??
    (w15 ? detectWaveConfluenceV2({ timeframe: '5m', candles: candles5m, currentPrice: tf15m.price }) : undefined)
  const w1h =
    tf1h.waveConfluence ??
    (w15 ? detectWaveConfluenceV2({ timeframe: '1h', candles: candles1h, currentPrice: tf15m.price }) : undefined)
  const waveBundle: CompactWaveTelemetryBundle | undefined =
    w15 && w5 && w1h ? compressWaveBundle({ tf15m: w15, tf5m: w5, tf1h: w1h }) : undefined

  return {
    tf1h,
    tf30m,
    tf15m,
    tf5m,
    ...(waveBundle ? { waveBundle } : {}),
  }
}
