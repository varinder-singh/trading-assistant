import type { Connect as KiteConnect } from 'kiteconnect'
import { getInstrumentToken } from '../data/kite.js'
import { getCachedInstruments } from '../data/instrument-classifier.js'
import { createLogger } from '../utils/logger.js'
import type { ForensicRepository } from '../db/repositories/forensic-repo.js'
import type { ArchivedTradeRecord, ForensicCandle, ForensicInstrumentRole } from './types.js'

const logger = createLogger('ZerodhaCandleHarvester')

export interface HarvestTarget {
  readonly symbol: string
  readonly instrumentToken: number
  readonly instrumentRole: ForensicInstrumentRole
}

interface RawKiteCandle {
  readonly date: Date | string
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume?: number
  readonly oi?: number
}

/**
 * Pulls and archives full-session 1-minute Zerodha OHLCV/OI candles for every traded contract,
 * underlying stock, and NIFTY benchmark before exchange contracts expire and vanish.
 */
export class ZerodhaCandleHarvester {
  constructor(
    private readonly kc: KiteConnect,
    private readonly forensicRepo: ForensicRepository,
    private readonly paceDelayMs: number = 420
  ) {}

  public async harvestForTrades(
    tradingDate: string,
    trades: readonly ArchivedTradeRecord[]
  ): Promise<ForensicCandle[]> {
    const targets = await this.collectUniqueTargets(trades)
    if (targets.length === 0) return []

    logger.info(`[Harvester] Fetching 1m candles for ${targets.length} instruments on ${tradingDate}...`)
    const candles = await this.fetchSequentially(tradingDate, targets)
    await this.forensicRepo.saveCandles(candles)
    logger.info(`[Harvester] Archived ${candles.length} candles for ${tradingDate}.`)
    return candles
  }

  private async collectUniqueTargets(trades: readonly ArchivedTradeRecord[]): Promise<HarvestTarget[]> {
    const optionTargets = this.buildOptionTargets(trades)
    const underlyingTargets = await this.buildUnderlyingTargets(trades)
    const niftyTargets = await this.buildNiftyBenchmarkTargets()
    const combined = [...optionTargets, ...underlyingTargets, ...niftyTargets]
    return this.deduplicateTargets(combined)
  }

  private buildOptionTargets(trades: readonly ArchivedTradeRecord[]): HarvestTarget[] {
    return trades
      .filter((trade) => trade.instrumentToken > 0)
      .map((trade) => ({
        symbol: trade.symbol,
        instrumentToken: trade.instrumentToken,
        instrumentRole: 'OPTION' as const,
      }))
  }

  private async buildUnderlyingTargets(trades: readonly ArchivedTradeRecord[]): Promise<HarvestTarget[]> {
    const uniqueUnderlyings = Array.from(new Set(trades.map((trade) => trade.underlyingSymbol).filter(Boolean)))
    const resolved = await Promise.all(uniqueUnderlyings.map((symbol) => this.resolveEquityTarget(symbol)))
    return resolved.filter((target): target is HarvestTarget => target !== null)
  }

  private async resolveEquityTarget(symbol: string): Promise<HarvestTarget | null> {
    const token = await getInstrumentToken(this.kc, symbol)
    if (!token) return null
    return { symbol, instrumentToken: token, instrumentRole: 'UNDERLYING' }
  }

  private async buildNiftyBenchmarkTargets(): Promise<HarvestTarget[]> {
    const spotToken = await getInstrumentToken(this.kc, 'NIFTY')
    const futuresTarget = await this.resolveNearestNiftyFuture()
    const spotTarget: HarvestTarget[] = spotToken
      ? [{ symbol: 'NIFTY', instrumentToken: spotToken, instrumentRole: 'BENCHMARK' }]
      : []
    return futuresTarget ? [...spotTarget, futuresTarget] : spotTarget
  }

  private async resolveNearestNiftyFuture(): Promise<HarvestTarget | null> {
    const nfo = await getCachedInstruments(this.kc, 'NFO')
    const sortedFutures = nfo
      .filter((inst) => inst.name === 'NIFTY' && inst.segment === 'NFO-FUT' && inst.expiry instanceof Date)
      .sort((a, b) => a.expiry.getTime() - b.expiry.getTime())

    const nearest = sortedFutures[0]
    if (!nearest) return null
    return {
      symbol: nearest.tradingsymbol,
      instrumentToken: Number(nearest.instrument_token),
      instrumentRole: 'FUTURES',
    }
  }

  private deduplicateTargets(targets: readonly HarvestTarget[]): HarvestTarget[] {
    return Array.from(
      targets
        .reduce((acc, target) => acc.set(target.instrumentToken, target), new Map<number, HarvestTarget>())
        .values()
    )
  }

  private async fetchSequentially(tradingDate: string, targets: readonly HarvestTarget[]): Promise<ForensicCandle[]> {
    return targets.reduce(
      async (accPromise, target, index) => {
        const acc = await accPromise
        if (index > 0 && this.paceDelayMs > 0) {
          await this.sleep(this.paceDelayMs)
        }
        const batch = await this.fetchSingleInstrumentCandles(tradingDate, target)
        return [...acc, ...batch]
      },
      Promise.resolve([] as ForensicCandle[])
    )
  }

  private async fetchSingleInstrumentCandles(tradingDate: string, target: HarvestTarget): Promise<ForensicCandle[]> {
    const from = `${tradingDate} 09:15:00`
    const to = `${tradingDate} 15:30:00`

    try {
      const rows = (await this.kc.getHistoricalData(
        target.instrumentToken.toString(),
        'minute',
        from,
        to,
        false,
        target.instrumentRole !== 'BENCHMARK'
      )) as RawKiteCandle[]

      return rows.map((row) => this.toForensicCandle(tradingDate, target, row))
    } catch (err) {
      logger.warn(`[Harvester] Failed to fetch 1m candles for ${target.symbol} (${target.instrumentToken}):`, err)
      return []
    }
  }

  private toForensicCandle(tradingDate: string, target: HarvestTarget, row: RawKiteCandle): ForensicCandle {
    const candleTimeMs = row.date instanceof Date ? row.date.getTime() : new Date(row.date).getTime()
    return {
      tradingDate,
      symbol: target.symbol,
      instrumentToken: target.instrumentToken,
      instrumentRole: target.instrumentRole,
      intervalMins: 1,
      candleTimeMs,
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.volume ?? 0),
      oi: Number(row.oi ?? 0),
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
