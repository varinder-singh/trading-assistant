import { describe, it, expect } from 'vitest'
import { calculateVWAP, calculateVWAPZScore } from './vwap.js'
import type { Candle } from '../types/analysis.js'

describe('calculateVWAP', () => {
  const mockCandle = (high: number, low: number, close: number, volume: number): Candle => ({
    open: (high + low) / 2,
    high,
    low,
    close,
    volume,
    time: Date.now(),
  })

  it('should return 0 if no volume', () => {
    expect(calculateVWAP([])).toBe(0)
  })

  it('should calculate VWAP correctly for a single candle', () => {
    const candle = mockCandle(110, 90, 100, 100) // typical price = (110+90+100)/3 = 100
    expect(calculateVWAP([candle])).toBe(100)
  })

  it('should calculate VWAP correctly for multiple candles', () => {
    const c1 = mockCandle(110, 90, 100, 100) // typical = 100, volume = 100, PV = 10000
    const c2 = mockCandle(120, 100, 110, 200) // typical = 110, volume = 200, PV = 22000
    // total PV = 32000, total volume = 300
    // VWAP = 32000 / 300 = 106.666...
    expect(calculateVWAP([c1, c2])).toBeCloseTo(106.67, 2)
  })

  it('falls back to intraday session TWAP when all candles have zero volume (e.g. NIFTY 50 spot)', () => {
    const c1 = mockCandle(24120, 24060, 24090, 0) // typical = 24090
    const c2 = mockCandle(24180, 24120, 24150, 0) // typical = 24150
    const twap = calculateVWAP([c1, c2])
    expect(twap).toBe(24120)
    expect(calculateVWAPZScore([c1, c2], twap)).toBeCloseTo(1, 5)
  })

  it('supports CandleBuilder candles carrying timestamp (ms) or date ISO string without time', () => {
    const baseMs = Date.parse('2026-12-09T06:00:00.000Z')
    const candles = [
      { open: 100, high: 110, low: 90, close: 100, volume: 100, timestamp: baseMs } as unknown as Candle,
      {
        open: 110,
        high: 120,
        low: 100,
        close: 110,
        volume: 200,
        date: new Date(baseMs + 5 * 60 * 1000).toISOString(),
      } as unknown as Candle,
    ]

    expect(calculateVWAP(candles)).toBeCloseTo(106.67, 2)
  })

  it('falls back gracefully instead of throwing RangeError when timestamps are NaN or missing', () => {
    const candles = [
      { open: 100, high: 110, low: 90, close: 100, volume: 100, time: Number.NaN },
      { open: 110, high: 120, low: 100, close: 110, volume: 200, time: undefined as unknown as number },
    ]

    expect(() => calculateVWAP(candles)).not.toThrow()
    expect(calculateVWAP(candles)).toBeCloseTo(106.67, 2)
  })

  it('filters multi-day candles to only the latest trading session day', () => {
    const prevDay = Math.floor(Date.parse('2026-12-08T09:00:00.000Z') / 1000)
    const today = Math.floor(Date.parse('2026-12-09T05:00:00.000Z') / 1000)

    const candles: Candle[] = [
      { open: 500, high: 520, low: 480, close: 500, volume: 1000, time: prevDay },
      { open: 100, high: 110, low: 90, close: 100, volume: 100, time: today },
      { open: 110, high: 120, low: 100, close: 110, volume: 200, time: today + 300 },
    ]

    expect(calculateVWAP(candles)).toBeCloseTo(106.67, 2)
  })
})
