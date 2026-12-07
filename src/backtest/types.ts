export type ForensicInstrumentRole = 'OPTION' | 'UNDERLYING' | 'BENCHMARK' | 'FUTURES'
export type BacktestAssetClass = 'INDEX_OPTION' | 'STOCK_OPTION' | 'EQUITY'
export const BACKTEST_ASSET_CLASSES: readonly BacktestAssetClass[] = ['INDEX_OPTION', 'STOCK_OPTION', 'EQUITY']

export interface ForensicCandle {
  readonly tradingDate: string
  readonly symbol: string
  readonly instrumentToken: number
  readonly instrumentRole: ForensicInstrumentRole
  readonly intervalMins: number
  readonly candleTimeMs: number
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
  readonly oi: number
}

export interface ArchivedTradeRecord {
  readonly id: string
  readonly userId: string
  readonly tradingDate: string
  readonly symbol: string
  readonly underlyingSymbol: string
  readonly instrumentToken: number
  readonly assetClass: BacktestAssetClass
  readonly side: 'BUY' | 'SELL'
  readonly setup: 'BUY_CE' | 'BUY_PE' | 'BUY_EQUITY' | 'SELL_EQUITY' | string
  readonly quantity: number
  readonly strikePrice: number | null
  readonly entryPrice: number
  readonly exitPrice: number
  readonly realizedPnl: number
  readonly realizedPnlPct: number
  readonly openedAtMs: number
  readonly closedAtMs: number
  readonly rsi15m: number | null
  readonly trend15m: string | null
  readonly vixLevel: number | null
  readonly confidence: number | null
  readonly exitReason: string
  readonly recordedPeakPrice: number | null
  readonly recordedMaxUnrealizedPnl: number | null
  readonly aiOptionStopLoss: number | null
  readonly aiOptionTarget: number | null
  readonly underlyingEntryPrice: number | null
  readonly underlyingStopLoss: number | null
  readonly underlyingTargets: readonly number[]
}

export interface PostExitWindowMetrics {
  readonly windowLabel: '15m' | '30m' | '60m' | 'EOD'
  readonly windowEndMs: number
  readonly candleCount: number
  readonly highPrice: number
  readonly lowPrice: number
  readonly closePrice: number
  readonly mfeFromEntryPct: number
  readonly maeFromEntryPct: number
  readonly continuationFromExitPct: number
  readonly maxPotentialPnl: number
}

export type ForensicTradeOutcomeClass =
  | 'PREMATURE_SHAKEOUT'
  | 'GOOD_PROFIT_LOCK'
  | 'DEAD_ON_ARRIVAL'
  | 'STOP_OUT_AFTER_GREEN'
  | 'STAGNANT_BLEED'

export interface TradeDeviationMetrics {
  readonly exitCaptureDeviationPct: number
  readonly postExitContinuationPct: number
  readonly targetDeviationPct: number
  readonly stopLossDeviationPct: number
  readonly timingDeviationMins: number
}

export interface TradeForensicReplay {
  readonly trade: ArchivedTradeRecord
  readonly usedFallbackCandles: boolean
  readonly outcomeClass: ForensicTradeOutcomeClass
  readonly holdDurationMins: number
  readonly timeToPeakMins: number
  readonly inTradeMfePct: number
  readonly inTradeMaePct: number
  readonly sessionPostEntryMfePct: number
  readonly sessionPostEntryMaePct: number
  readonly didExceedPredictedTarget: boolean
  readonly underlyingStopCrossedAtMs: number | null
  readonly simulatedUnderlyingSlPnl: number
  readonly simulatedUnderlyingSlPnlPct: number
  readonly postExitWindows: readonly PostExitWindowMetrics[]
  readonly deviations: TradeDeviationMetrics
}

export interface ProfitRatchetRule {
  readonly minPeakGainPct: number
  readonly lockPeakGainRatio: number
}

export interface IstBlockedWindow {
  readonly startMinuteOfDay: number
  readonly endMinuteOfDay: number
}

export interface StrategyVariantConfig {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly ratchetTiers: readonly ProfitRatchetRule[]
  readonly hardStopLossPct: number
  readonly stagnationCutoffMins: number
  readonly stagnationMinGainPct: number
  readonly useUnderlyingInvalidation: boolean
  readonly minRsiForPut: number
  readonly maxRsiForCall: number
  readonly requireBenchmarkAlignment: boolean
  readonly minBenchmarkMovePct: number
  readonly blockEntryWindowsIst?: readonly IstBlockedWindow[] | undefined
  readonly dailyMaxLossLimit?: number | null | undefined
}

export interface StrategyTradeSimulation {
  readonly tradeId: string
  readonly tradingDate: string
  readonly symbol: string
  readonly taken: boolean
  readonly usedFallbackCandles: boolean
  readonly skipReason: string | null
  readonly simulatedExitPrice: number
  readonly simulatedExitTimeMs: number
  readonly simulatedExitReason: string
  readonly simulatedPnl: number
  readonly simulatedPnlPct: number
  readonly holdMins: number
}

export interface StrategyVariantSummary {
  readonly variantId: string
  readonly name: string
  readonly description: string
  readonly tradesTaken: number
  readonly skippedCount: number
  readonly winCount: number
  readonly lossCount: number
  readonly winRatePct: number
  readonly netPnl: number
  readonly grossProfit: number
  readonly grossLoss: number
  readonly avgWin: number
  readonly avgLoss: number
  readonly profitFactor: number
  readonly expectancyPerTrade: number
  readonly maxDrawdown: number
  readonly pnlDeltaVsBaseline: number
}

export type CalibrationSampleSufficiency = 'INSUFFICIENT_SAMPLE' | 'PROVISIONAL' | 'STATISTICALLY_READY'

export interface DeviationCalibrationRecommendation {
  readonly assetClass?: BacktestAssetClass | 'ALL'
  readonly candleCoveragePct?: number
  readonly sampleSize: number
  readonly sufficiency: CalibrationSampleSufficiency
  readonly meanExitCaptureDeviationPct: number
  readonly trimmedMeanExitCaptureDeviationPct: number
  readonly meanPostExitContinuationPct: number
  readonly meanTargetDeviationPct: number
  readonly meanStopLossDeviationPct: number
  readonly meanTimingDeviationMins: number
  readonly stdDevExitDeviationPct: number
  readonly prematureShakeoutRatePct: number
  readonly deadOnArrivalRatePct: number
  readonly underlyingSlAvgEdgePnl: number
  readonly suggestedRatchetArmingPct: number
  readonly suggestedStagnationMins: number
  readonly enableUnderlyingInvalidation: boolean
  readonly suggestedRsiBounds: { readonly minPut: number; readonly maxCall: number }
  readonly requireBenchmarkAlignment: boolean
  readonly rationale: readonly string[]
}

export interface AssetClassBacktestReport {
  readonly assetClass: BacktestAssetClass
  readonly label: string
  readonly tradeCount: number
  readonly liveCandleReplayCount: number
  readonly expiredFallbackCount: number
  readonly winCount: number
  readonly lossCount: number
  readonly realizedPnl: number
  readonly replays: readonly TradeForensicReplay[]
  readonly backtestSummaries: readonly StrategyVariantSummary[]
  readonly calibration: DeviationCalibrationRecommendation
}

export interface DailyForensicReportPayload {
  readonly tradingDate: string
  readonly harvestedCandleCount: number
  readonly tradeCount: number
  readonly winCount: number
  readonly lossCount: number
  readonly realizedPnl: number
  readonly replays: readonly TradeForensicReplay[]
  readonly backtestSummaries: readonly StrategyVariantSummary[]
  readonly calibration: DeviationCalibrationRecommendation
  readonly byAssetClass: readonly AssetClassBacktestReport[]
}

export interface ActiveZerodhaCredentials {
  readonly userId: string
  readonly accessToken: string
  readonly apiKey: string | null
}
