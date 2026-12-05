import { createKiteClient } from '../data/kite.js'
import { decryptSecret } from '../utils/crypto.js'
import type { ForensicRepository } from '../db/repositories/forensic-repo.js'
import { getAssetClassProfile, getVariantsForAssetClass } from './asset-class-profiles.js'
import { roundTo } from './math.js'
import { TradeForensicReplayEngine } from './forensic-replay-engine.js'
import { StrategyBacktestRunner } from './strategy-backtest-runner.js'
import { StrategyDeviationCalibrator } from './strategy-deviation-calibrator.js'
import { ZerodhaCandleHarvester } from './zerodha-candle-harvester.js'
import {
  BACKTEST_ASSET_CLASSES,
  type ArchivedTradeRecord,
  type AssetClassBacktestReport,
  type BacktestAssetClass,
  type DailyForensicReportPayload,
  type ForensicCandle,
} from './types.js'

/**
 * Coordinates daily post-market candle archiving, post-exit trade replay,
 * per-asset-class strategy backtesting, and bounded mean-deviation calibration.
 */
export class ForensicPipelineService {
  constructor(
    private readonly repo: ForensicRepository,
    private readonly replayEngine: TradeForensicReplayEngine = new TradeForensicReplayEngine(),
    private readonly backtestRunner: StrategyBacktestRunner = new StrategyBacktestRunner(),
    private readonly calibrator: StrategyDeviationCalibrator = new StrategyDeviationCalibrator()
  ) {}

  public async archiveAndAnalyzeDate(
    tradingDate: string,
    assetClassFilter?: BacktestAssetClass
  ): Promise<DailyForensicReportPayload> {
    const trades = await this.repo.getTradesWithAnalyticsForDate(tradingDate)
    const harvestedCandles = await this.pullCandlesIfAvailable(tradingDate, trades)
    const candles = harvestedCandles.length > 0 ? harvestedCandles : await this.repo.getCandlesForDate(tradingDate)
    const filteredTrades = assetClassFilter ? trades.filter((t) => t.assetClass === assetClassFilter) : trades
    return this.analyzeAndPersist(tradingDate, filteredTrades, candles)
  }

  public async replayArchivedDate(
    tradingDate: string,
    assetClassFilter?: BacktestAssetClass
  ): Promise<DailyForensicReportPayload> {
    const [trades, candles] = await Promise.all([
      this.repo.getTradesWithAnalyticsForDate(tradingDate),
      this.repo.getCandlesForDate(tradingDate),
    ])
    const filteredTrades = assetClassFilter ? trades.filter((t) => t.assetClass === assetClassFilter) : trades
    return this.analyzeAndPersist(tradingDate, filteredTrades, candles)
  }

  public async backtestDateRange(
    fromDate: string,
    toDate: string,
    assetClassFilter?: BacktestAssetClass
  ): Promise<DailyForensicReportPayload> {
    const [trades, candles] = await Promise.all([
      this.repo.getTradesWithAnalyticsForRange(fromDate, toDate),
      this.repo.getCandlesForDateRange(fromDate, toDate),
    ])
    const filteredTrades = assetClassFilter ? trades.filter((t) => t.assetClass === assetClassFilter) : trades
    return this.buildReportPayload(`${fromDate}..${toDate}`, filteredTrades, candles)
  }

  private async pullCandlesIfAvailable(
    tradingDate: string,
    trades: readonly ArchivedTradeRecord[]
  ): Promise<ForensicCandle[]> {
    if (trades.length === 0) return []
    const creds = await this.repo.getActiveZerodhaCredentials()
    if (!creds) {
      console.warn('[Forensic] No active Zerodha credentials found; falling back to archived DB candles.')
      return []
    }
    const token = this.resolveAccessToken(creds.accessToken)
    const kc = createKiteClient(token, creds.apiKey ?? undefined)
    const harvester = new ZerodhaCandleHarvester(kc, this.repo)
    return harvester.harvestForTrades(tradingDate, trades)
  }

  private async analyzeAndPersist(
    tradingDate: string,
    trades: readonly ArchivedTradeRecord[],
    candles: readonly ForensicCandle[]
  ): Promise<DailyForensicReportPayload> {
    const payload = this.buildReportPayload(tradingDate, trades, candles)
    const userId = trades[0]?.userId ?? (await this.repo.getActiveZerodhaCredentials())?.userId
    if (userId && trades.length > 0) {
      await this.repo.saveDailyReport(userId, payload)
    }
    return payload
  }

  private buildReportPayload(
    tradingDate: string,
    trades: readonly ArchivedTradeRecord[],
    candles: readonly ForensicCandle[]
  ): DailyForensicReportPayload {
    const replays = this.replayEngine.replayBatch(trades, candles)
    const backtestSummaries = this.backtestRunner.evaluateVariants(trades, candles)
    const calibration = this.calibrator.calibrate(replays, backtestSummaries)
    const byAssetClass = BACKTEST_ASSET_CLASSES.map((assetClass) =>
      this.buildAssetClassReport(assetClass, trades, replays, candles)
    )

    return {
      tradingDate,
      harvestedCandleCount: candles.length,
      tradeCount: trades.length,
      winCount: trades.filter((t) => t.realizedPnl > 0).length,
      lossCount: trades.filter((t) => t.realizedPnl <= 0).length,
      realizedPnl: roundTo(
        trades.reduce((sum, t) => sum + t.realizedPnl, 0),
        2
      ),
      replays,
      backtestSummaries,
      calibration,
      byAssetClass,
    }
  }

  private buildAssetClassReport(
    assetClass: BacktestAssetClass,
    allTrades: readonly ArchivedTradeRecord[],
    allReplays: readonly ReturnType<TradeForensicReplayEngine['replayBatch']>[number][],
    candles: readonly ForensicCandle[]
  ): AssetClassBacktestReport {
    const classTrades = allTrades.filter((t) => t.assetClass === assetClass)
    const classReplays = allReplays.filter((r) => r.trade.assetClass === assetClass)
    const classSummaries = this.backtestRunner.evaluateVariants(
      classTrades,
      candles,
      getVariantsForAssetClass(assetClass)
    )
    const liveCandleReplayCount = classReplays.filter((r) => !r.usedFallbackCandles).length

    return {
      assetClass,
      label: getAssetClassProfile(assetClass).label,
      tradeCount: classTrades.length,
      liveCandleReplayCount,
      expiredFallbackCount: classTrades.length - liveCandleReplayCount,
      winCount: classTrades.filter((t) => t.realizedPnl > 0).length,
      lossCount: classTrades.filter((t) => t.realizedPnl <= 0).length,
      realizedPnl: roundTo(
        classTrades.reduce((sum, t) => sum + t.realizedPnl, 0),
        2
      ),
      replays: classReplays,
      backtestSummaries: classSummaries,
      calibration: this.calibrator.calibrate(classReplays, classSummaries, assetClass),
    }
  }

  private resolveAccessToken(encryptedOrRaw: string): string {
    try {
      return decryptSecret(encryptedOrRaw)
    } catch {
      return encryptedOrRaw
    }
  }
}
