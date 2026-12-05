const DEFAULT_MIN_INTERVAL_MS = process.env.VITEST === 'true' ? 0 : 380
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_BASE_RETRY_DELAY_MS = 600
const DEFAULT_CANDLE_TTL_MS = 45 * 1000

const RATE_LIMIT_PATTERN = /too many requests|rate limit|429/i

export const KITE_CANDLE_TTL_MS: Record<string, number> = {
  '1d': 30 * 60 * 1000,
  day: 30 * 60 * 1000,
  '1h': 5 * 60 * 1000,
  '60minute': 5 * 60 * 1000,
  '30m': 45 * 1000,
  '30minute': 45 * 1000,
  '15m': 45 * 1000,
  '15minute': 45 * 1000,
  '5m': 45 * 1000,
  '5minute': 45 * 1000,
  '1m': 45 * 1000,
  minute: 45 * 1000,
}

export interface KiteHistoricalCoordinatorOptions {
  minIntervalMs?: number
  maxRetries?: number
  baseRetryDelayMs?: number
  nowFn?: () => number
  sleepFn?: (ms: number) => Promise<void>
}

interface CacheEntry {
  value: unknown
  expiresAt: number
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function resolveKiteCandleTtlMs(interval: string): number {
  return KITE_CANDLE_TTL_MS[interval] ?? DEFAULT_CANDLE_TTL_MS
}

export function isKiteRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const record = err as Record<string, unknown>
  if (record.status === 429 || record.statusCode === 429 || record.code === 429) return true
  const message = typeof record.message === 'string' ? record.message : ''
  return RATE_LIMIT_PATTERN.test(message)
}

/**
 * Serializes Kite historical REST calls under Zerodha's ~3 req/s rate limit,
 * deduplicates concurrent fetches, and serves cached macro/intraday candles within TTL.
 */
export class KiteHistoricalCoordinator {
  private readonly minIntervalMs: number
  private readonly maxRetries: number
  private readonly baseRetryDelayMs: number
  private readonly nowFn: () => number
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private queue: Promise<void> = Promise.resolve()
  private lastRequestAt = 0

  constructor(options: KiteHistoricalCoordinatorOptions = {}) {
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS
    this.nowFn = options.nowFn ?? (() => Date.now())
    this.sleepFn = options.sleepFn ?? defaultSleep
  }

  public schedule<T>(task: () => Promise<T>): Promise<T> {
    const execution = this.queue.then(() => this.executePacedTask(task))
    this.queue = execution.then(
      () => undefined,
      () => undefined
    )
    return execution
  }

  public getOrFetch<T>(cacheKey: string, ttlMs: number, task: () => Promise<T>): Promise<T> {
    const cached = this.readValidCache<T>(cacheKey)
    if (cached !== undefined) return Promise.resolve(cached)

    const existing = this.inFlight.get(cacheKey) as Promise<T> | undefined
    if (existing) return existing

    const pending = this.schedule(task)
      .then((value) => this.storeCacheValue(cacheKey, ttlMs, value))
      .finally(() => {
        this.inFlight.delete(cacheKey)
      })
    this.inFlight.set(cacheKey, pending)
    return pending
  }

  public clearCache(): void {
    this.cache.clear()
  }

  private async executePacedTask<T>(task: () => Promise<T>): Promise<T> {
    const remainingWaitMs = this.minIntervalMs - (this.nowFn() - this.lastRequestAt)
    if (remainingWaitMs > 0) await this.sleepFn(remainingWaitMs)
    this.lastRequestAt = this.nowFn()
    return this.runWithRetry(task, 0)
  }

  private async runWithRetry<T>(task: () => Promise<T>, attempt: number): Promise<T> {
    try {
      this.lastRequestAt = this.nowFn()
      return await task()
    } catch (err) {
      if (!isKiteRateLimitError(err) || attempt >= this.maxRetries) throw err
      await this.sleepFn(this.baseRetryDelayMs * (attempt + 1))
      return this.runWithRetry(task, attempt + 1)
    }
  }

  private readValidCache<T>(cacheKey: string): T | undefined {
    const entry = this.cache.get(cacheKey)
    if (!entry) return undefined
    if (entry.expiresAt > this.nowFn()) return entry.value as T
    this.cache.delete(cacheKey)
    return undefined
  }

  private storeCacheValue<T>(cacheKey: string, ttlMs: number, value: T): T {
    if (ttlMs > 0) {
      this.cache.set(cacheKey, { value, expiresAt: this.nowFn() + ttlMs })
    }
    return value
  }
}

export const kiteHistoricalCoordinator = new KiteHistoricalCoordinator()
