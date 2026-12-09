import { EventEmitter } from 'node:events'
import type { Candle } from '../types/analysis.js'
import { getIntradayBaseline } from './kite-historical.js'

export interface LiveCandle extends Candle {
  date: string
  timestamp: number
}

function normalizeEpochMs(value: number): number {
  return value > 1e11 ? value : value * 1000
}

function resolveCandleTimeMs(candle: any): number | null {
  if (typeof candle?.timestamp === 'number' && Number.isFinite(candle.timestamp)) {
    return normalizeEpochMs(candle.timestamp)
  }
  if (typeof candle?.time === 'number' && Number.isFinite(candle.time)) {
    return normalizeEpochMs(candle.time)
  }
  if (candle?.date) {
    const parsed = Date.parse(String(candle.date))
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function normalizeCandle(candle: any): LiveCandle | null {
  const ms = resolveCandleTimeMs(candle)
  if (ms === null) return null

  return {
    time: Math.floor(ms / 1000),
    timestamp: ms,
    date: new Date(ms).toISOString(),
    open: Number(candle.open),
    high: Number(candle.high),
    low: Number(candle.low),
    close: Number(candle.close),
    volume: Number(candle.volume ?? 0),
  }
}

function resolveTickTimestampMs(rawTimestamp: unknown): number | null {
  if (rawTimestamp instanceof Date) {
    const ms = rawTimestamp.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof rawTimestamp === 'number' && Number.isFinite(rawTimestamp)) {
    return normalizeEpochMs(rawTimestamp)
  }
  if (typeof rawTimestamp === 'string') {
    const parsed = Date.parse(rawTimestamp)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export class CandleBuilder extends EventEmitter {
  private candles: Map<number, Map<number, LiveCandle[]>> = new Map()
  private lastTickAtByToken: Map<number, number> = new Map()
  private timeframes = [1, 5, 15, 30, 60]

  public isSeeded(token: number): boolean {
    const tfMap = this.candles.get(token)
    if (!tfMap || tfMap.size === 0) return false
    return Array.from(tfMap.values()).some((series) => series.length > 0)
  }

  public hasRecentLiveTicks(token: number, maxAgeMs: number = 90_000, nowMs: number = Date.now()): boolean {
    const lastTickAt = this.lastTickAtByToken.get(token)
    if (lastTickAt === undefined) return false
    return nowMs - lastTickAt <= maxAgeMs
  }

  public seed(token: number, timeframe: number, historicalCandles: any[]): void {
    if (!this.candles.has(token)) this.candles.set(token, new Map())
    const tfMap = this.candles.get(token)!
    const normalized = historicalCandles
      .map((candle) => normalizeCandle(candle))
      .filter((candle): candle is LiveCandle => candle !== null)
    tfMap.set(timeframe, normalized.slice(-500))
  }

  public async seedFromKite(kc: any, token: number): Promise<void> {
    if (this.isSeeded(token)) return

    console.log(`📊 Seeding CandleBuilder for token ${token}...`)
    try {
      const [c1m, c5m, c15m, c30m, c60m] = await Promise.all([
        getIntradayBaseline(kc, token, 'minute', 2),
        getIntradayBaseline(kc, token, '5minute', 5),
        getIntradayBaseline(kc, token, '15minute', 5),
        getIntradayBaseline(kc, token, '30minute', 5),
        getIntradayBaseline(kc, token, '60minute', 10),
      ])
      const seriesByTf: Array<[number, any[]]> = [
        [1, c1m],
        [5, c5m],
        [15, c15m],
        [30, c30m],
        [60, c60m],
      ]
      for (const [tf, list] of seriesByTf) {
        if (list.length > 0) {
          this.seed(token, tf, list)
        }
      }
      console.log(`✅ CandleBuilder seeded for token ${token}.`)
    } catch (err) {
      console.error(`❌ Failed to seed CandleBuilder for token ${token}:`, err)
    }
  }

  public addTick(tick: any): void {
    if (!tick?.instrument_token || !tick?.last_price || !tick?.exchange_timestamp) return

    const timestamp = resolveTickTimestampMs(tick.exchange_timestamp)
    if (timestamp === null) return

    const token = tick.instrument_token
    const tfMap = this.candles.get(token)
    if (!tfMap) return

    this.lastTickAtByToken.set(token, Date.now())
    const price = tick.last_price
    const volume = tick.last_traded_quantity || 0

    this.timeframes
      .filter((tf) => tfMap.has(tf))
      .forEach((tf) => this.updateTimeframeCandle(token, tf, tfMap.get(tf)!, price, timestamp, volume))
  }

  private updateTimeframeCandle(
    token: number,
    tf: number,
    candles: LiveCandle[],
    price: number,
    timestamp: number,
    volume: number
  ): void {
    const periodMs = tf * 60 * 1000
    const currentCandleTime = Math.floor(timestamp / periodMs) * periodMs
    const lastCandle = candles[candles.length - 1]

    if (!lastCandle) {
      candles.push(this.createNewCandle(currentCandleTime, price, volume))
      return
    }

    const lastCandleTime = resolveCandleTimeMs(lastCandle)
    if (lastCandleTime === null) {
      candles[candles.length - 1] = this.createNewCandle(currentCandleTime, price, volume)
      return
    }

    if (currentCandleTime > lastCandleTime) {
      this.emit('candle_close', { token, timeframe: tf, candle: lastCandle })
      candles.push(this.createNewCandle(currentCandleTime, price, volume))
      if (candles.length > 500) candles.shift()
      return
    }

    lastCandle.high = Math.max(lastCandle.high, price)
    lastCandle.low = Math.min(lastCandle.low, price)
    lastCandle.close = price
    lastCandle.volume += volume
  }

  private createNewCandle(currentCandleTime: number, price: number, volume: number): LiveCandle {
    return {
      time: Math.floor(currentCandleTime / 1000),
      date: new Date(currentCandleTime).toISOString(),
      timestamp: currentCandleTime,
      open: price,
      high: price,
      low: price,
      close: price,
      volume,
    }
  }

  public getCandles(token: number, timeframe: number): LiveCandle[] {
    return this.candles.get(token)?.get(timeframe) || []
  }
}

export const candleBuilder = new CandleBuilder()
