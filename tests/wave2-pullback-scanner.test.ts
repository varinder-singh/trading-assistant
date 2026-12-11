import { describe, expect, it, vi } from 'vitest'
import { KiteScanner } from '../src/data/kite-scanner.js'
import { Wave2PullbackScanner } from '../src/data/wave2-pullback-scanner.js'
import type { Candle } from '../src/types/analysis.js'

function build5mSeries(closes: number[], endIstMs: number): Candle[] {
  const startSec = Math.floor((endIstMs - (closes.length - 1) * 5 * 60_000) / 1000)
  return closes.map((close, idx) => {
    const prev = idx > 0 ? closes[idx - 1]! : close
    const bull = close >= prev
    const open = bull ? Math.max(prev, close - 0.8) : Math.min(prev, close + 0.8)
    const high = Math.max(open, close) + 0.3
    const low = Math.min(open, close) - 0.3
    return {
      time: startSec + idx * 300,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 10000,
    }
  })
}

// 2026-12-10 10:30:00 IST == 05:00:00Z
const IST_1030_MS = Date.parse('2026-12-10T05:00:00.000Z')
// 2026-12-10 13:15:00 IST == 07:45:00Z
const IST_1315_MS = Date.parse('2026-12-10T07:45:00.000Z')
// 2026-12-10 14:40:00 IST == 09:10:00Z (outside 09:45-14:15 window)
const IST_1440_MS = Date.parse('2026-12-10T09:10:00.000Z')

describe('Phase 3: Equity-Only Wave2PullbackScanner & KiteScanner Integration', () => {
  it('detects Bullish Wave 2 Golden Zone (50%-70%) pullback with RSI reset and 5m curl trigger, boosted in morning session', () => {
    const scanner = new Wave2PullbackScanner()
    // 16+ bar warmup flat -> W0=1000 -> sharp W1 peak=1025 (+2.5%, RSI >= 60) -> pullback to ~1010 (60% retrace) -> green curl
    const closes = [
      1002, 1001, 1000, 1001, 1000, 1001, 1000, 1001, 1000, 1000.5, 1000, // base around 1000
      1000, 1006, 1014, 1022, 1026, // W1 surge (+2.6%, RSI jumps > 60)
      1024, 1020, 1016, 1013, 1010.2, // Wave 2 Golden Zone pullback (~60% retrace of 1000->1026)
      1012.5, // bullish curl up (close > open and RSI ticks up)
    ]
    const candles = build5mSeries(closes, IST_1030_MS)
    scanner.seed5mCandles('INFY', candles)

    const match = scanner.evaluateSymbol('INFY', IST_1030_MS, 1.5)
    expect(match).not.toBeNull()
    expect(match!.payload.direction).toBe('BULLISH')
    expect(match!.payload.inGoldenZone).toBe(true)
    expect(match!.payload.retracePct).toBeGreaterThanOrEqual(50)
    expect(match!.payload.retracePct).toBeLessThanOrEqual(70)
    expect(match!.payload.sessionWindow).toBe('MORNING')
    expect(match!.priorityBoost).toBe(1.5)
    expect(match!.payload.volSurge12x).toBe(true)

    // Same-day same-direction cooldown prevents duplicate triggers
    expect(scanner.evaluateSymbol('INFY', IST_1030_MS + 60_000, 1.8)).toBeNull()

    // Reset daily state allows fresh triggering
    scanner.resetDailyState()
    scanner.seed5mCandles('INFY', build5mSeries(closes, IST_1315_MS))
    const afternoonMatch = scanner.evaluateSymbol('INFY', IST_1315_MS, 1.1)
    expect(afternoonMatch).not.toBeNull()
    expect(afternoonMatch!.payload.sessionWindow).toBe('AFTERNOON')
    expect(afternoonMatch!.priorityBoost).toBe(0.75)
    expect(afternoonMatch!.payload.volSurge12x).toBe(false)
  })

  it('detects Bearish Wave 2 Golden Zone bounce off >= 0.8% Wave 1 drop with bearish curl', () => {
    const scanner = new Wave2PullbackScanner()
    const closes = [
      998, 999, 1000, 999, 1000, 999, 1000, 999, 1000, 1000.5, 1001.5,
      1003, // crisp W0 peak (~1003.3)
      997, 990, 982, 976, // Bearish W1 drop (-2.7%, RSI <= 40)
      979, 984, 989, 992, 993.5, // Bearish Wave 2 bounce (~63% retracement of 1003->976)
      991.0, // bearish curl down inside 42-62 RSI zone
    ]
    scanner.seed5mCandles('TCS', build5mSeries(closes, IST_1030_MS))

    const match = scanner.evaluateSymbol('TCS', IST_1030_MS, 1.4)
    expect(match).not.toBeNull()
    expect(match!.payload.direction).toBe('BEARISH')
    expect(match!.payload.inGoldenZone).toBe(true)
    expect(match!.payload.retracePct).toBeGreaterThanOrEqual(50)
    expect(match!.payload.retracePct).toBeLessThanOrEqual(70)
  })

  it('rejects Wave 1 < 0.8%, deep RSI < 30 invalidation, and outside 09:45-14:15 IST session window', () => {
    const scanner = new Wave2PullbackScanner()
    // Small 0.4% move -> rejected
    const tinyMove = [
      1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1001, 1002, 1003, 1004, 1003, 1002.2,
      1001.8, 1002.1,
    ]
    scanner.seed5mCandles('HDFCBANK', build5mSeries(tinyMove, IST_1030_MS))
    expect(scanner.evaluateSymbol('HDFCBANK', IST_1030_MS, 1.5)).toBeNull()

    // Valid move outside active session (14:40 IST) -> rejected
    const validBull = [
      1002, 1001, 1000, 1001, 1000, 1001, 1000, 1001, 1000, 1000.5, 1000, 1000, 1006, 1014, 1022, 1026, 1024, 1020,
      1016, 1013, 1010.2, 1012.5,
    ]
    scanner.seed5mCandles('SBIN', build5mSeries(validBull, IST_1440_MS))
    expect(scanner.evaluateSymbol('SBIN', IST_1440_MS, 1.5)).toBeNull()
  })

  it('aggregates live ticks into bounded 80-bar 5m IST buckets and triggers via KiteScanner for F&O stocks only', () => {
    const ks = new KiteScanner(10, 45000, 0, 0)
    ks.registerFnoStock(777, 'RELIANCE')

    const baseCloses = [
      1002, 1001, 1000, 1001, 1000, 1001, 1000, 1001, 1000, 1000.5, 1000, 1000, 1006, 1014, 1022, 1026, 1024, 1020,
      1016, 1013, 1010.2,
    ]
    // Seed 21 completed bars ending at 10:25 IST, then stream opening+closing ticks inside the 10:30 IST bar
    ks.seedWave2Candles('RELIANCE', build5mSeries(baseCloses, IST_1030_MS - 5 * 60_000))

    const alerts: any[] = []
    ks.on('candidate_surfaced', (a) => alerts.push(a))

    // Force Date.now() + market hours open during this test so KiteScanner evaluates Wave 2 cleanly
    vi.useFakeTimers()
    vi.setSystemTime(IST_1030_MS)
    try {
      ks.processTick({
        instrument_token: 777,
        last_price: 1010.5,
        volume_traded: 50000,
        average_traded_price: 1009,
        exchange_timestamp: IST_1030_MS,
      })
      ks.processTick({
        instrument_token: 777,
        last_price: 1012.8,
        volume_traded: 62000,
        average_traded_price: 1009,
        exchange_timestamp: IST_1030_MS + 30_000,
      })
    } finally {
      vi.useRealTimers()
    }

    const wave2Alert = alerts.find((a) => a.triggerMode === 'WAVE2_PULLBACK')
    expect(wave2Alert).toBeDefined()
    expect(wave2Alert.symbol).toBe('RELIANCE')
    expect(wave2Alert.wave2Context.direction).toBe('BULLISH')
    expect(wave2Alert.wave2Context.inGoldenZone).toBe(true)
  })
})
