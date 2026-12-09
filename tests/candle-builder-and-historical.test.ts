import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CandleBuilder } from '../src/data/candle-builder.js'
import { kiteHistoricalCoordinator } from '../src/data/kite-historical-cache.js'
import { formatKiteIstTimestamp, getIntradayBaseline } from '../src/data/kite-historical.js'
import { calculateVWAP } from '../src/indicators/vwap.js'

describe('kite-historical IST formatting & baseline fetch', () => {
  beforeEach(() => {
    kiteHistoricalCoordinator.clearCache()
    vi.restoreAllMocks()
  })

  it('formats UTC dates into Kite IST timestamps (Asia/Kolkata +05:30)', () => {
    const utcMorning = new Date('2026-12-09T04:46:09.000Z')
    expect(formatKiteIstTimestamp(utcMorning)).toBe('2026-12-09 10:16:09')
  })

  it('passes IST date bounds to kc.getHistoricalData in getIntradayBaseline', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T04:46:09.000Z'))

    try {
      const getHistoricalData = vi.fn().mockResolvedValue([
        {
          date: '2026-12-09T10:15:00+05:30',
          open: 165.0,
          high: 166.2,
          low: 164.8,
          close: 165.9,
          volume: 12000,
        },
      ])
      const mockKc = { getHistoricalData } as any

      const candles = await getIntradayBaseline(mockKc, 256265, '5minute', 2)

      expect(getHistoricalData).toHaveBeenCalledTimes(1)
      const [token, interval, fromStr, toStr] = getHistoricalData.mock.calls[0]!
      expect(token).toBe('256265')
      expect(interval).toBe('5minute')
      expect(fromStr).toBe('2026-12-07 10:16:09')
      expect(toStr).toBe('2026-12-09 10:16:09')
      expect(candles).toHaveLength(1)
      expect(candles[0]!.time).toBe(Date.parse('2026-12-09T10:15:00+05:30') / 1000)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('CandleBuilder unified schema, rollover, and live tick tracking', () => {
  it('normalizes seeded Unix-second candles and rolls over cleanly with VWAP-compatible output', () => {
    const builder = new CandleBuilder()
    const seedTimeSec = Math.floor(Date.parse('2026-12-09T05:00:00.000Z') / 1000)

    builder.seed(256265, 5, [
      {
        time: seedTimeSec,
        open: 25900,
        high: 25920,
        low: 25890,
        close: 25910,
        volume: 0,
      },
    ])

    const closedEvents: Array<{ token: number; timeframe: number; candle: any }> = []
    builder.on('candle_close', (evt) => closedEvents.push(evt))

    const nextBarTime = new Date('2026-12-09T05:06:12.000Z')
    builder.addTick({
      instrument_token: 256265,
      last_price: 25940,
      last_traded_quantity: 0,
      exchange_timestamp: nextBarTime,
    })

    const candles = builder.getCandles(256265, 5)
    expect(candles).toHaveLength(2)
    expect(closedEvents).toHaveLength(1)
    expect(closedEvents[0]!.candle.time).toBe(seedTimeSec)

    for (const c of candles) {
      expect(Number.isFinite(c.time)).toBe(true)
      expect(Number.isFinite(c.timestamp)).toBe(true)
      expect(typeof c.date).toBe('string')
    }

    expect(() => calculateVWAP(candles)).not.toThrow()
    expect(calculateVWAP(candles)).toBeGreaterThan(25000)
  })

  it('populates time, timestamp, and date on createNewCandle when starting from an empty buffer', () => {
    const builder = new CandleBuilder()
    builder.seed(256265, 15, [])

    builder.addTick({
      instrument_token: 256265,
      last_price: 25950,
      last_traded_quantity: 100,
      exchange_timestamp: new Date('2026-12-09T06:18:10.000Z'),
    })

    const candles = builder.getCandles(256265, 15)
    expect(candles).toHaveLength(1)
    expect(candles[0]!.time).toBe(Math.floor(candles[0]!.timestamp / 1000))
    expect(() => calculateVWAP(candles)).not.toThrow()
    expect(calculateVWAP(candles)).toBe(25950)
  })

  it('tracks isSeeded against non-empty arrays and reports live tick freshness accurately', async () => {
    const builder = new CandleBuilder()
    const emptyKc = { getHistoricalData: vi.fn().mockResolvedValue([]) } as any

    kiteHistoricalCoordinator.clearCache()
    await builder.seedFromKite(emptyKc, 999001)
    expect(builder.isSeeded(999001)).toBe(false)
    expect(builder.hasRecentLiveTicks(999001)).toBe(false)

    builder.seed(256265, 15, [{ time: 1765256400, open: 100, high: 101, low: 99, close: 100, volume: 10 }])
    expect(builder.isSeeded(256265)).toBe(true)
    expect(builder.hasRecentLiveTicks(256265)).toBe(false)

    const nowMs = Date.now()
    builder.addTick({
      instrument_token: 256265,
      last_price: 102,
      last_traded_quantity: 5,
      exchange_timestamp: new Date(nowMs),
    })

    expect(builder.hasRecentLiveTicks(256265, 90_000, nowMs + 5_000)).toBe(true)
    expect(builder.hasRecentLiveTicks(256265, 90_000, nowMs + 120_000)).toBe(false)
  })
})
