import { calculateRsiSeries } from '../indicators/rsi.js'
import { calculateSwingsWithRsi } from '../indicators/swings.js'
import type { Candle, Wave2CandidatePayload } from '../types/analysis.js'

const IST_OFFSET_MS = 330 * 60_000
const FIVE_MIN_MS = 5 * 60_000
const MAX_5M_BARS = 80
const MIN_BARS_REQUIRED = 16
const MIN_W1_MOVE_PCT = 0.008 // >= 0.8% intraday Wave 1 impulse

export interface Wave2PullbackMatch {
  readonly symbol: string
  readonly payload: Wave2CandidatePayload
  readonly priorityBoost: number
  readonly reason: string
}

interface SymbolTickState {
  candles: Candle[]
  lastCumulativeVolume: number
}

function getIstParts(timestampMs: number): { dateKey: string; minuteOfDay: number; bucketUtcMs: number } {
  const istMs = timestampMs + IST_OFFSET_MS
  const d = new Date(istMs)
  const year = d.getUTCFullYear()
  const month = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes()
  const bucketIstMs = Math.floor(istMs / FIVE_MIN_MS) * FIVE_MIN_MS
  return {
    dateKey: `${year}-${month}-${day}`,
    minuteOfDay,
    bucketUtcMs: bucketIstMs - IST_OFFSET_MS,
  }
}

function resolveSessionWindow(minuteOfDay: number): 'MORNING' | 'AFTERNOON' | null {
  // Active equity Wave 2 window: 09:45 (585) to 14:15 (855) IST
  if (minuteOfDay < 585 || minuteOfDay > 855) return null
  return minuteOfDay <= 690 ? 'MORNING' : 'AFTERNOON' // Morning boost: 09:45-11:30 IST
}

function toEpochSec(rawTime: number): number {
  return rawTime > 1e12 ? Math.floor(rawTime / 1000) : Math.floor(rawTime)
}

function resolveTickTimestampMs(rawTs: unknown, fallbackNowMs: number): number {
  if (rawTs instanceof Date && !Number.isNaN(rawTs.getTime())) return rawTs.getTime()
  if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) {
    return rawTs > 1e12 ? rawTs : rawTs * 1000
  }
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const parsed = Date.parse(rawTs)
    if (!Number.isNaN(parsed)) return parsed
  }
  return fallbackNowMs
}

/**
 * Stateful Equity-only intraday scanner that aggregates live ticks (or warmup candles)
 * into bounded 5m bars and detects high-probability Wave 2 Golden Zone (50%-70%)
 * pullbacks off >=0.8% Wave 1 impulses with RSI reset and 5m curl confirmation.
 */
export class Wave2PullbackScanner {
  private readonly states = new Map<string, SymbolTickState>()
  private readonly dailyTriggered = new Set<string>()

  public seed5mCandles(symbol: string, candles: readonly Candle[]): void {
    const key = symbol.toUpperCase().trim()
    if (!key || candles.length === 0) return
    const existing = this.states.get(key)
    this.states.set(key, {
      candles: candles.slice(-MAX_5M_BARS).map((c) => ({ ...c })),
      lastCumulativeVolume: existing?.lastCumulativeVolume ?? 0,
    })
  }

  public getCandles(symbol: string): readonly Candle[] {
    return this.states.get(symbol.toUpperCase().trim())?.candles ?? []
  }

  public resetDailyState(): void {
    this.dailyTriggered.clear()
    this.states.clear()
  }

  public ingestTick(params: {
    symbol: string
    price: number
    cumulativeVolume?: number | undefined
    tickVolumeDelta?: number | undefined
    timestamp?: unknown
    volumeSurgeRatio?: number | undefined
    nowMs?: number | undefined
  }): Wave2PullbackMatch | null {
    const key = params.symbol.toUpperCase().trim()
    if (!key || !Number.isFinite(params.price) || params.price <= 0) return null

    const nowMs = params.nowMs ?? resolveTickTimestampMs(params.timestamp, Date.now())
    const { bucketUtcMs } = getIstParts(nowMs)
    const bucketSec = Math.floor(bucketUtcMs / 1000)

    let state = this.states.get(key)
    if (!state) {
      state = { candles: [], lastCumulativeVolume: 0 }
      this.states.set(key, state)
    }

    let volDelta = Math.max(0, Number(params.tickVolumeDelta ?? 0))
    if (typeof params.cumulativeVolume === 'number' && Number.isFinite(params.cumulativeVolume)) {
      if (state.lastCumulativeVolume > 0 && params.cumulativeVolume >= state.lastCumulativeVolume) {
        volDelta = params.cumulativeVolume - state.lastCumulativeVolume
      }
      state.lastCumulativeVolume = params.cumulativeVolume
    }

    const lastBar = state.candles[state.candles.length - 1]
    if (!lastBar || toEpochSec(lastBar.time) < bucketSec) {
      state.candles.push({
        time: bucketSec,
        open: params.price,
        high: params.price,
        low: params.price,
        close: params.price,
        volume: volDelta,
      })
      if (state.candles.length > MAX_5M_BARS) {
        state.candles.shift()
      }
    } else {
      lastBar.high = Math.max(lastBar.high, params.price)
      lastBar.low = Math.min(lastBar.low, params.price)
      lastBar.close = params.price
      lastBar.volume += volDelta
    }

    return this.evaluateSymbol(key, nowMs, params.volumeSurgeRatio ?? 1.0)
  }

  public evaluateSymbol(symbol: string, nowMs = Date.now(), volumeSurgeRatio = 1.0): Wave2PullbackMatch | null {
    const key = symbol.toUpperCase().trim()
    const state = this.states.get(key)
    if (!state || state.candles.length < MIN_BARS_REQUIRED) return null

    const { dateKey, minuteOfDay } = getIstParts(nowMs)
    const sessionWindow = resolveSessionWindow(minuteOfDay)
    if (!sessionWindow) return null

    const candles = state.candles
    const rsiSeries = calculateRsiSeries(candles, 14)
    if (rsiSeries.length < candles.length) return null

    const currIdx = candles.length - 1
    const curr = candles[currIdx]!
    const prev = candles[currIdx - 1]!
    const rsiCurr = rsiSeries[currIdx] ?? 50
    const rsiPrev = rsiSeries[currIdx - 1] ?? rsiCurr
    const swings = calculateSwingsWithRsi(candles, rsiSeries, 2, 12)

    const bull = this.checkBullishWave2(swings, candles, rsiSeries, curr, prev, rsiCurr, rsiPrev)
    if (bull) {
      const trigKey = `${dateKey}_${key}_BULLISH`
      if (!this.dailyTriggered.has(trigKey)) {
        this.dailyTriggered.add(trigKey)
        const payload: Wave2CandidatePayload = {
          direction: 'BULLISH',
          w0: Number(bull.w0.toFixed(2)),
          w1: Number(bull.w1.toFixed(2)),
          w2: Number(bull.w2.toFixed(2)),
          retracePct: Number(bull.retracePct.toFixed(1)),
          rsi5: Number(rsiCurr.toFixed(1)),
          volSurge12x: volumeSurgeRatio >= 1.2,
          inGoldenZone: true,
          sessionWindow,
        }
        return {
          symbol: key,
          payload,
          priorityBoost: sessionWindow === 'MORNING' ? 1.5 : 0.75,
          reason: `Wave 2 Golden Zone (${payload.retracePct}% retrace off +${bull.w1Pct.toFixed(2)}% W1, 5m RSI ${rsiPrev.toFixed(1)}->${payload.rsi5})`,
        }
      }
    }

    const bear = this.checkBearishWave2(swings, candles, rsiSeries, curr, prev, rsiCurr, rsiPrev)
    if (bear) {
      const trigKey = `${dateKey}_${key}_BEARISH`
      if (!this.dailyTriggered.has(trigKey)) {
        this.dailyTriggered.add(trigKey)
        const payload: Wave2CandidatePayload = {
          direction: 'BEARISH',
          w0: Number(bear.w0.toFixed(2)),
          w1: Number(bear.w1.toFixed(2)),
          w2: Number(bear.w2.toFixed(2)),
          retracePct: Number(bear.retracePct.toFixed(1)),
          rsi5: Number(rsiCurr.toFixed(1)),
          volSurge12x: volumeSurgeRatio >= 1.2,
          inGoldenZone: true,
          sessionWindow,
        }
        return {
          symbol: key,
          payload,
          priorityBoost: sessionWindow === 'MORNING' ? 1.5 : 0.75,
          reason: `Bearish Wave 2 Golden Zone (${payload.retracePct}% bounce off -${bear.w1Pct.toFixed(2)}% W1, 5m RSI ${rsiPrev.toFixed(1)}->${payload.rsi5})`,
        }
      }
    }

    return null
  }

  private checkBullishWave2(
    swings: ReturnType<typeof calculateSwingsWithRsi>,
    candles: readonly Candle[],
    rsiSeries: readonly number[],
    curr: Candle,
    prev: Candle,
    rsiCurr: number,
    rsiPrev: number
  ): { w0: number; w1: number; w2: number; retracePct: number; w1Pct: number } | null {
    let bestPair: { w0Idx: number; w0: number; w1Idx: number; w1: number } | null = null
    for (let i = swings.length - 1; i >= 1; i--) {
      const sHigh = swings[i]!
      const sLow = swings[i - 1]!
      if (sHigh.type === 'HIGH' && sLow.type === 'LOW' && sHigh.price > sLow.price) {
        const w1Move = (sHigh.price - sLow.price) / Math.max(sLow.price, 0.01)
        if (w1Move >= MIN_W1_MOVE_PCT) {
          const w0Idx = candles.findIndex((c) => c.time === sLow.time)
          const w1Idx = candles.findIndex((c) => c.time === sHigh.time)
          if (w0Idx >= 0 && w1Idx > w0Idx) {
            bestPair = { w0Idx, w0: sLow.price, w1Idx, w1: sHigh.price }
            break
          }
        }
      }
    }
    if (!bestPair) return null

    const postW1Start = bestPair.w1Idx + 1
    if (postW1Start >= candles.length) return null

    let peakW1Rsi = 0
    for (let i = Math.max(0, bestPair.w1Idx - 1); i <= Math.min(rsiSeries.length - 1, bestPair.w1Idx + 1); i++) {
      peakW1Rsi = Math.max(peakW1Rsi, rsiSeries[i] ?? 0)
    }
    if (peakW1Rsi < 60) return null

    let w2Low = Number.POSITIVE_INFINITY
    let minW2Rsi = Number.POSITIVE_INFINITY
    for (let i = postW1Start; i < candles.length; i++) {
      w2Low = Math.min(w2Low, candles[i]!.low)
      minW2Rsi = Math.min(minW2Rsi, rsiSeries[i] ?? 50)
    }
    if (w2Low <= bestPair.w0 || minW2Rsi < 30) return null
    if (curr.close >= bestPair.w1) return null

    const w1Range = bestPair.w1 - bestPair.w0
    const retracePct = ((bestPair.w1 - w2Low) / w1Range) * 100
    if (retracePct < 50 || retracePct > 70) return null

    const rsiInResetZone = rsiCurr >= 38 && rsiCurr <= 58
    const bullCurl = curr.close > curr.open && (rsiCurr > rsiPrev || curr.close > prev.close)
    if (!rsiInResetZone || !bullCurl) return null

    return {
      w0: bestPair.w0,
      w1: bestPair.w1,
      w2: w2Low,
      retracePct,
      w1Pct: (w1Range / bestPair.w0) * 100,
    }
  }

  private checkBearishWave2(
    swings: ReturnType<typeof calculateSwingsWithRsi>,
    candles: readonly Candle[],
    rsiSeries: readonly number[],
    curr: Candle,
    prev: Candle,
    rsiCurr: number,
    rsiPrev: number
  ): { w0: number; w1: number; w2: number; retracePct: number; w1Pct: number } | null {
    let bestPair: { w0Idx: number; w0: number; w1Idx: number; w1: number } | null = null
    for (let i = swings.length - 1; i >= 1; i--) {
      const sLow = swings[i]!
      const sHigh = swings[i - 1]!
      if (sLow.type === 'LOW' && sHigh.type === 'HIGH' && sHigh.price > sLow.price) {
        const w1Move = (sHigh.price - sLow.price) / Math.max(sHigh.price, 0.01)
        if (w1Move >= MIN_W1_MOVE_PCT) {
          const w0Idx = candles.findIndex((c) => c.time === sHigh.time)
          const w1Idx = candles.findIndex((c) => c.time === sLow.time)
          if (w0Idx >= 0 && w1Idx > w0Idx) {
            bestPair = { w0Idx, w0: sHigh.price, w1Idx, w1: sLow.price }
            break
          }
        }
      }
    }
    if (!bestPair) return null

    const postW1Start = bestPair.w1Idx + 1
    if (postW1Start >= candles.length) return null

    let troughW1Rsi = 100
    for (let i = Math.max(0, bestPair.w1Idx - 1); i <= Math.min(rsiSeries.length - 1, bestPair.w1Idx + 1); i++) {
      troughW1Rsi = Math.min(troughW1Rsi, rsiSeries[i] ?? 50)
    }
    if (troughW1Rsi > 40) return null

    let w2High = 0
    let maxW2Rsi = 0
    for (let i = postW1Start; i < candles.length; i++) {
      w2High = Math.max(w2High, candles[i]!.high)
      maxW2Rsi = Math.max(maxW2Rsi, rsiSeries[i] ?? 50)
    }
    if (w2High >= bestPair.w0 || maxW2Rsi > 70) return null
    if (curr.close <= bestPair.w1) return null

    const w1Range = bestPair.w0 - bestPair.w1
    const retracePct = ((w2High - bestPair.w1) / w1Range) * 100
    if (retracePct < 50 || retracePct > 70) return null

    const rsiInResetZone = rsiCurr >= 42 && rsiCurr <= 62
    const bearCurl = curr.close < curr.open && (rsiCurr < rsiPrev || curr.close < prev.close)
    if (!rsiInResetZone || !bearCurl) return null

    return {
      w0: bestPair.w0,
      w1: bestPair.w1,
      w2: w2High,
      retracePct,
      w1Pct: (w1Range / bestPair.w0) * 100,
    }
  }
}
