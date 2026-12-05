import { describe, expect, it, vi } from 'vitest'
import { KiteHistoricalCoordinator, resolveKiteCandleTtlMs } from '../src/data/kite-historical-cache.js'

describe('KiteHistoricalCoordinator', () => {
  it('resolves expected TTLs across macro and intraday intervals', () => {
    expect(resolveKiteCandleTtlMs('1d')).toBe(30 * 60 * 1000)
    expect(resolveKiteCandleTtlMs('1h')).toBe(5 * 60 * 1000)
    expect(resolveKiteCandleTtlMs('15minute')).toBe(45 * 1000)
  })

  it('paces concurrent scheduled calls using configured minIntervalMs', async () => {
    let clock = 1000
    const sleepFn = vi.fn(async (ms: number) => {
      clock += ms
    })
    const coordinator = new KiteHistoricalCoordinator({
      minIntervalMs: 30,
      nowFn: () => clock,
      sleepFn,
    })

    const results = await Promise.all([
      coordinator.schedule(async () => 'a'),
      coordinator.schedule(async () => 'b'),
      coordinator.schedule(async () => 'c'),
    ])

    expect(results).toEqual(['a', 'b', 'c'])
    expect(sleepFn.mock.calls.map(([ms]) => ms)).toEqual([30, 30])
  })

  it('deduplicates in-flight fetches, serves cached responses within TTL, and refreshes on expiry', async () => {
    let clock = 10_000
    const coordinator = new KiteHistoricalCoordinator({
      minIntervalMs: 0,
      nowFn: () => clock,
    })
    const fetcher = vi.fn().mockResolvedValue([{ close: 24500 }])

    const [r1, r2] = await Promise.all([
      coordinator.getOrFetch('kite:256265:day:60', 5000, fetcher),
      coordinator.getOrFetch('kite:256265:day:60', 5000, fetcher),
    ])
    expect(r1).toEqual([{ close: 24500 }])
    expect(r2).toEqual([{ close: 24500 }])
    expect(fetcher).toHaveBeenCalledTimes(1)

    clock = 12_000
    await coordinator.getOrFetch('kite:256265:day:60', 5000, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)

    clock = 16_000
    await coordinator.getOrFetch('kite:256265:day:60', 5000, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('retries HTTP 429 Too many requests errors and succeeds when subsequent attempt passes', async () => {
    const sleepFn = vi.fn().mockResolvedValue(undefined)
    const coordinator = new KiteHistoricalCoordinator({
      minIntervalMs: 0,
      maxRetries: 2,
      baseRetryDelayMs: 50,
      sleepFn,
    })

    const task = vi.fn().mockRejectedValueOnce(new Error('Too many requests')).mockResolvedValueOnce('recovered')

    const result = await coordinator.schedule(task)
    expect(result).toBe('recovered')
    expect(task).toHaveBeenCalledTimes(2)
    expect(sleepFn).toHaveBeenCalledWith(50)
  })
})
