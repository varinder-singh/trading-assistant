import crypto from 'node:crypto'
import type { Kysely, Selectable } from 'kysely'
import { db as dbDefault, type Database } from '../database.js'
import { extractUnderlyingSymbol } from '../../utils/symbol.js'
import { roundTo, resolveIstDayUtcBounds } from '../../backtest/math.js'
import type {
  ActiveZerodhaCredentials,
  ArchivedTradeRecord,
  BacktestAssetClass,
  DailyForensicReportPayload,
  ForensicCandle,
  ForensicInstrumentRole,
} from '../../backtest/types.js'

const INDEX_PREFIX_PATTERN = /^(NIFTY|BANKNIFTY|FINNIFTY|MIDCPNIFTY|SENSEX)/
const OPTION_SUFFIX_PATTERN = /(CE|PE)$/

const CANDLE_UPSERT_CHUNK_SIZE = 250

interface ParsedDecisionInfo {
  readonly underlyingStopLoss: number | null
  readonly underlyingTargets: readonly number[]
  readonly confidence: number | null
}

/**
 * Kysely repository persisting daily 1-minute forensic candles, analytical trade histories,
 * and post-market replay/calibration reports for reproducible strategy backtesting.
 */
export class ForensicRepository {
  constructor(private readonly db: Kysely<Database> = dbDefault) {}

  public async saveCandles(candles: readonly ForensicCandle[]): Promise<number> {
    if (candles.length === 0) return 0

    const chunks = this.chunkCandles(candles, CANDLE_UPSERT_CHUNK_SIZE)
    return chunks.reduce(async (insertedPromise, chunk) => {
      const inserted = await insertedPromise
      await this.insertCandleChunk(chunk)
      return inserted + chunk.length
    }, Promise.resolve(0))
  }

  public async getCandlesForDate(tradingDate: string): Promise<ForensicCandle[]> {
    const rows = await this.db
      .selectFrom('forensicTradeCandles')
      .selectAll()
      .where('tradingDate', '=', tradingDate)
      .orderBy('candleTimeMs', 'asc')
      .execute()

    return rows.map((row) => this.mapCandleRow(row))
  }

  public async getCandlesForDateRange(fromDate: string, toDate: string): Promise<ForensicCandle[]> {
    const rows = await this.db
      .selectFrom('forensicTradeCandles')
      .selectAll()
      .where('tradingDate', '>=', fromDate)
      .where('tradingDate', '<=', toDate)
      .orderBy('candleTimeMs', 'asc')
      .execute()

    return rows.map((row) => this.mapCandleRow(row))
  }

  public async getTradesWithAnalyticsForDate(tradingDate: string): Promise<ArchivedTradeRecord[]> {
    return this.getTradesWithAnalyticsForRange(tradingDate, tradingDate)
  }

  public async getTradesWithAnalyticsForRange(fromDate: string, toDate: string): Promise<ArchivedTradeRecord[]> {
    const { fromIso } = resolveIstDayUtcBounds(fromDate)
    const { toIso } = resolveIstDayUtcBounds(toDate)

    const tradeRows = await this.db
      .selectFrom('trades')
      .selectAll()
      .where('status', '=', 'CLOSED')
      .where('openedAt', '>=', fromIso)
      .where('openedAt', '<=', toIso)
      .orderBy('openedAt', 'asc')
      .execute()

    if (tradeRows.length === 0) return []

    const tradeIds = tradeRows.map((row) => row.id)
    const analyticsRows = await this.db
      .selectFrom('tradeAnalytics')
      .selectAll()
      .where('tradeId', 'in', tradeIds)
      .orderBy('createdAt', 'asc')
      .execute()

    const snapshotRows = await this.db
      .selectFrom('activeAnalysisSnapshots')
      .select(['symbol', 'tradingDate', 'decision', 'levels'])
      .where('tradingDate', '>=', fromDate)
      .where('tradingDate', '<=', toDate)
      .execute()

    return this.assembleArchivedTrades(tradeRows, analyticsRows, snapshotRows)
  }

  public async saveDailyReport(userId: string, payload: DailyForensicReportPayload): Promise<void> {
    const now = new Date().toISOString()
    const existing = await this.db
      .selectFrom('dailyForensicReports')
      .select('id')
      .where('tradingDate', '=', payload.tradingDate)
      .where('userId', '=', userId)
      .executeTakeFirst()

    if (existing) {
      await this.updateExistingReport(existing.id, payload, now)
      return
    }

    await this.insertNewReport(userId, payload, now)
  }

  public async getActiveZerodhaCredentials(): Promise<ActiveZerodhaCredentials | null> {
    const account = await this.db
      .selectFrom('brokerAccounts')
      .select(['userId', 'accessToken', 'apiKey'])
      .where('brokerName', '=', 'zerodha')
      .where('isActive', '=', true)
      .orderBy('updatedAt', 'desc')
      .limit(1)
      .executeTakeFirst()

    if (!account) return null

    return {
      userId: account.userId,
      accessToken: account.accessToken,
      apiKey: account.apiKey,
    }
  }

  private async insertCandleChunk(chunk: readonly ForensicCandle[]): Promise<void> {
    const now = new Date().toISOString()
    const values = chunk.map((candle) => ({
      id: crypto.randomUUID(),
      tradingDate: candle.tradingDate,
      symbol: candle.symbol,
      instrumentToken: candle.instrumentToken,
      instrumentRole: candle.instrumentRole,
      intervalMins: candle.intervalMins,
      candleTimeMs: String(candle.candleTimeMs),
      open: String(candle.open),
      high: String(candle.high),
      low: String(candle.low),
      close: String(candle.close),
      volume: String(candle.volume),
      oi: String(candle.oi),
      createdAt: now,
    }))

    await this.db
      .insertInto('forensicTradeCandles')
      .values(values)
      .onConflict((oc) => oc.columns(['tradingDate', 'instrumentToken', 'intervalMins', 'candleTimeMs']).doNothing())
      .execute()
  }

  private async updateExistingReport(
    reportId: string,
    payload: DailyForensicReportPayload,
    now: string
  ): Promise<void> {
    await this.db
      .updateTable('dailyForensicReports')
      .set({
        totalTrades: payload.tradeCount,
        winCount: payload.winCount,
        lossCount: payload.lossCount,
        realizedPnl: String(payload.realizedPnl),
        meanExitDeviationPct: String(payload.calibration.meanExitCaptureDeviationPct),
        meanSlDeviationPct: String(payload.calibration.meanStopLossDeviationPct),
        meanTargetDeviationPct: String(payload.calibration.meanTargetDeviationPct),
        reportPayload: JSON.stringify(payload),
        calibrationPayload: JSON.stringify(payload.calibration),
        updatedAt: now,
      })
      .where('id', '=', reportId)
      .execute()
  }

  private async insertNewReport(userId: string, payload: DailyForensicReportPayload, now: string): Promise<void> {
    await this.db
      .insertInto('dailyForensicReports')
      .values({
        id: crypto.randomUUID(),
        tradingDate: payload.tradingDate,
        userId,
        totalTrades: payload.tradeCount,
        winCount: payload.winCount,
        lossCount: payload.lossCount,
        realizedPnl: String(payload.realizedPnl),
        meanExitDeviationPct: String(payload.calibration.meanExitCaptureDeviationPct),
        meanSlDeviationPct: String(payload.calibration.meanStopLossDeviationPct),
        meanTargetDeviationPct: String(payload.calibration.meanTargetDeviationPct),
        reportPayload: JSON.stringify(payload),
        calibrationPayload: JSON.stringify(payload.calibration),
        createdAt: now,
        updatedAt: now,
      })
      .execute()
  }

  private chunkCandles(candles: readonly ForensicCandle[], size: number): ForensicCandle[][] {
    const chunkCount = Math.ceil(candles.length / size)
    return Array.from({ length: chunkCount }, (_, idx) => candles.slice(idx * size, (idx + 1) * size))
  }

  private mapCandleRow(row: Database['forensicTradeCandles']): ForensicCandle {
    return {
      tradingDate: row.tradingDate,
      symbol: row.symbol,
      instrumentToken: Number(row.instrumentToken),
      instrumentRole: row.instrumentRole as ForensicInstrumentRole,
      intervalMins: Number(row.intervalMins),
      candleTimeMs: Number(row.candleTimeMs),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.volume),
      oi: Number(row.oi),
    }
  }

  private assembleArchivedTrades(
    tradeRows: Selectable<Database['trades']>[],
    analyticsRows: Selectable<Database['tradeAnalytics']>[],
    snapshotRows: Array<Pick<Database['activeAnalysisSnapshots'], 'symbol' | 'tradingDate' | 'decision' | 'levels'>>
  ): ArchivedTradeRecord[] {
    const entryMap = this.indexAnalyticsByTradeId(analyticsRows, 'ENTRY')
    const exitMap = this.indexAnalyticsByTradeId(analyticsRows, 'EXIT')
    const snapshotMap = this.indexSnapshotsByKey(snapshotRows)

    return tradeRows
      .filter((trade) => Boolean(trade.closedAt && trade.exitPrice))
      .map((trade) => this.toArchivedTradeRecord(trade, entryMap.get(trade.id), exitMap.get(trade.id), snapshotMap))
  }

  private indexAnalyticsByTradeId(
    analyticsRows: Selectable<Database['tradeAnalytics']>[],
    eventType: 'ENTRY' | 'EXIT'
  ): Map<string, Record<string, unknown>> {
    return analyticsRows
      .filter((row) => row.eventType === eventType && Boolean(row.tradeId))
      .reduce((acc, row) => {
        const meta = this.parseJsonRecord(row.metadata)
        return acc.set(String(row.tradeId), meta)
      }, new Map<string, Record<string, unknown>>())
  }

  private indexSnapshotsByKey(
    snapshotRows: Array<Pick<Database['activeAnalysisSnapshots'], 'symbol' | 'tradingDate' | 'decision' | 'levels'>>
  ): Map<string, ParsedDecisionInfo> {
    return snapshotRows.reduce((acc, row) => {
      const key = `${row.symbol.toUpperCase()}:${row.tradingDate}`
      return acc.set(key, this.extractDecisionInfo(row.decision, row.levels))
    }, new Map<string, ParsedDecisionInfo>())
  }

  private toArchivedTradeRecord(
    trade: Selectable<Database['trades']>,
    entryMeta: Record<string, unknown> | undefined,
    exitMeta: Record<string, unknown> | undefined,
    snapshotMap: Map<string, ParsedDecisionInfo>
  ): ArchivedTradeRecord {
    const openedAtMs = this.toEpochMs(trade.openedAt)
    const closedAtMs = this.toEpochMs(trade.closedAt || trade.updatedAt)
    const tradingDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(openedAtMs))
    const underlyingSymbol = extractUnderlyingSymbol(trade.symbol)
    const entryPrice = Number(trade.entryPrice)
    const exitPrice = Number(trade.exitPrice)
    const realizedPnl = Number(trade.pnl ?? 0)
    const snapshotInfo = snapshotMap.get(`${underlyingSymbol}:${tradingDate}`)
    const assetClass = this.resolveAssetClass(trade.assetClass, trade.symbol)
    const setup = this.resolveSetup(assetClass, trade.side, entryMeta?.setup, trade.symbol)

    return {
      id: trade.id,
      userId: trade.userId,
      tradingDate,
      symbol: trade.symbol,
      underlyingSymbol,
      instrumentToken: Number(trade.instrumentToken ?? 0),
      assetClass,
      side: trade.side,
      setup,
      quantity: Number(trade.quantity),
      strikePrice: trade.strikePrice !== null ? Number(trade.strikePrice) : null,
      entryPrice,
      exitPrice,
      realizedPnl: roundTo(realizedPnl, 2),
      realizedPnlPct: this.computeRealizedReturnPct(trade.side, entryPrice, exitPrice),
      openedAtMs,
      closedAtMs,
      rsi15m: this.toNullableNumber(entryMeta?.rsiLevel),
      trend15m: entryMeta?.trend15m ? String(entryMeta.trend15m) : null,
      vixLevel: this.toNullableNumber(entryMeta?.vixLevel),
      confidence: this.toNullableNumber(entryMeta?.aiConfidence) ?? snapshotInfo?.confidence ?? null,
      exitReason: String(exitMeta?.exitReason || 'UNKNOWN'),
      recordedPeakPrice: this.toNullableNumber(exitMeta?.peakPrice),
      recordedMaxUnrealizedPnl: this.toNullableNumber(exitMeta?.maxUnrealizedPnL),
      aiOptionStopLoss: this.toNullableNumber(entryMeta?.aiStopLoss),
      aiOptionTarget: this.toNullableNumber(entryMeta?.aiTarget),
      underlyingEntryPrice: this.extractUnderlyingEntryPrice(entryMeta),
      underlyingStopLoss: snapshotInfo?.underlyingStopLoss ?? null,
      underlyingTargets: snapshotInfo?.underlyingTargets ?? [],
    }
  }

  private resolveAssetClass(rawClass: string | null | undefined, symbol: string): BacktestAssetClass {
    if (rawClass === 'INDEX_OPTION' || rawClass === 'STOCK_OPTION' || rawClass === 'EQUITY') {
      return rawClass
    }
    const upper = symbol.toUpperCase()
    if (!OPTION_SUFFIX_PATTERN.test(upper)) return 'EQUITY'
    return INDEX_PREFIX_PATTERN.test(upper) ? 'INDEX_OPTION' : 'STOCK_OPTION'
  }

  private resolveSetup(
    assetClass: BacktestAssetClass,
    side: 'BUY' | 'SELL',
    rawSetup: unknown,
    symbol: string
  ): string {
    const raw = rawSetup ? String(rawSetup) : ''
    if (assetClass === 'EQUITY') {
      const isShort = side === 'SELL' || raw === 'SELL_EQUITY' || raw === 'BUY_PE'
      return isShort ? 'SELL_EQUITY' : 'BUY_EQUITY'
    }
    if (raw === 'BUY_CE' || raw === 'BUY_PE') return raw
    return symbol.endsWith('PE') ? 'BUY_PE' : 'BUY_CE'
  }

  private parseJsonRecord(raw: unknown): Record<string, unknown> {
    if (!raw) return {}
    if (typeof raw === 'object') return raw as Record<string, unknown>
    try {
      return JSON.parse(String(raw)) as Record<string, unknown>
    } catch {
      return {}
    }
  }

  private extractDecisionInfo(rawDecision: unknown, rawLevels: unknown): ParsedDecisionInfo {
    const decision = this.parseJsonRecord(rawDecision)
    const levels = this.parseJsonRecord(rawLevels)
    const targetsRaw = Array.isArray(decision.targets)
      ? decision.targets
      : Array.isArray(levels.targets)
        ? levels.targets
        : []

    return {
      underlyingStopLoss: this.toNullableNumber(decision.stopLoss ?? levels.stopLoss),
      underlyingTargets: targetsRaw.map(Number).filter((v) => Number.isFinite(v) && v > 0),
      confidence: this.toNullableNumber(decision.confidence),
    }
  }

  private extractUnderlyingEntryPrice(entryMeta: Record<string, unknown> | undefined): number | null {
    const strategyCtx = this.parseJsonRecord(entryMeta?.strategyContext)
    return this.toNullableNumber(strategyCtx.currentIndexPrice ?? strategyCtx.entryPrice)
  }

  private computeRealizedReturnPct(side: 'BUY' | 'SELL', entryPrice: number, exitPrice: number): number {
    if (entryPrice <= 0) return 0
    const mult = side === 'SELL' ? -1 : 1
    return roundTo(((exitPrice - entryPrice) / entryPrice) * mult * 100, 2)
  }

  private toEpochMs(value: string | Date): number {
    if (value instanceof Date) return value.getTime()
    return new Date(value).getTime()
  }

  private toNullableNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null
    const num = Number(value)
    return Number.isFinite(num) ? num : null
  }
}
