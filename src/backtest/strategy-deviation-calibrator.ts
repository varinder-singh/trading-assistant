import { getAssetClassProfile, isBearishTrade } from './asset-class-profiles.js'
import { clampValue, computeMean, computeStdDev, computeTrimmedMean, roundTo } from './math.js'
import type {
  BacktestAssetClass,
  CalibrationSampleSufficiency,
  DeviationCalibrationRecommendation,
  StrategyVariantSummary,
  TradeForensicReplay,
} from './types.js'

const MIN_PROVISIONAL_SAMPLE = 10
const MIN_READY_SAMPLE = 20

/**
 * Aggregates per-trade deviation metrics across archived replays per asset class
 * and computes bounded, risk-invariant strategy adjustments from observed mean deviations.
 */
export class StrategyDeviationCalibrator {
  public calibrate(
    replays: readonly TradeForensicReplay[],
    summaries: readonly StrategyVariantSummary[],
    assetClass?: BacktestAssetClass
  ): DeviationCalibrationRecommendation {
    const profile = getAssetClassProfile(assetClass ?? 'STOCK_OPTION')
    const sampleSize = replays.length
    const sufficiency = this.classifySampleSufficiency(sampleSize)
    const liveCount = replays.filter((r) => !r.usedFallbackCandles).length
    const candleCoveragePct = sampleSize > 0 ? roundTo((liveCount / sampleSize) * 100, 1) : 0
    const meanStats = this.computeMeanDeviations(replays)
    const rates = this.computeOutcomeRates(replays)

    const suggestedRatchetArmingPct = this.deriveBoundedRatchetArming(
      meanStats.meanPostExitContinuationPct,
      rates.prematureShakeoutRatePct,
      profile
    )
    const suggestedStagnationMins = this.deriveBoundedStagnationCutoff(
      meanStats.meanTimingDeviationMins,
      replays,
      profile
    )
    const suggestedRsiBounds = this.deriveBoundedRsiRange(replays)
    const requireBenchmarkAlignment = this.shouldRecommendBenchmarkFilter(summaries)

    return {
      assetClass: assetClass ?? 'ALL',
      candleCoveragePct,
      sampleSize,
      sufficiency,
      ...meanStats,
      ...rates,
      suggestedRatchetArmingPct,
      suggestedStagnationMins,
      enableUnderlyingInvalidation: assetClass !== 'EQUITY' && rates.underlyingSlAvgEdgePnl > 0,
      suggestedRsiBounds,
      requireBenchmarkAlignment,
      rationale: this.buildRationale(sampleSize, sufficiency, candleCoveragePct, meanStats, rates, summaries),
    }
  }

  private classifySampleSufficiency(sampleSize: number): CalibrationSampleSufficiency {
    if (sampleSize >= MIN_READY_SAMPLE) return 'STATISTICALLY_READY'
    if (sampleSize >= MIN_PROVISIONAL_SAMPLE) return 'PROVISIONAL'
    return 'INSUFFICIENT_SAMPLE'
  }

  private computeMeanDeviations(replays: readonly TradeForensicReplay[]) {
    const exitDevs = replays.map((r) => r.deviations.exitCaptureDeviationPct)
    const postExitConts = replays.map((r) => r.deviations.postExitContinuationPct)
    const targetDevs = replays.map((r) => r.deviations.targetDeviationPct)
    const slDevs = replays.map((r) => r.deviations.stopLossDeviationPct)
    const timingDevs = replays.map((r) => r.deviations.timingDeviationMins)

    return {
      meanExitCaptureDeviationPct: roundTo(computeMean(exitDevs), 2),
      trimmedMeanExitCaptureDeviationPct: roundTo(computeTrimmedMean(exitDevs, 0.1), 2),
      meanPostExitContinuationPct: roundTo(computeMean(postExitConts), 2),
      meanTargetDeviationPct: roundTo(computeMean(targetDevs), 2),
      meanStopLossDeviationPct: roundTo(computeMean(slDevs), 2),
      meanTimingDeviationMins: roundTo(computeMean(timingDevs), 1),
      stdDevExitDeviationPct: roundTo(computeStdDev(exitDevs), 2),
    }
  }

  private computeOutcomeRates(replays: readonly TradeForensicReplay[]) {
    if (replays.length === 0) {
      return { prematureShakeoutRatePct: 0, deadOnArrivalRatePct: 0, underlyingSlAvgEdgePnl: 0 }
    }

    const shakeouts = replays.filter((r) => r.outcomeClass === 'PREMATURE_SHAKEOUT').length
    const doa = replays.filter((r) => r.outcomeClass === 'DEAD_ON_ARRIVAL').length
    const slEdgeValues = replays.map((r) => r.simulatedUnderlyingSlPnl - r.trade.realizedPnl)

    return {
      prematureShakeoutRatePct: roundTo((shakeouts / replays.length) * 100, 1),
      deadOnArrivalRatePct: roundTo((doa / replays.length) * 100, 1),
      underlyingSlAvgEdgePnl: roundTo(computeMean(slEdgeValues), 2),
    }
  }

  private deriveBoundedRatchetArming(
    meanPostExitContinuationPct: number,
    shakeoutRatePct: number,
    profile: ReturnType<typeof getAssetClassProfile>
  ): number {
    const r = profile.calibrationRatchetRange
    const rawStep =
      shakeoutRatePct >= 15 || meanPostExitContinuationPct >= profile.shakeoutContinuationPct * 1.2
        ? r.wideArm
        : r.defaultArm
    return roundTo(clampValue(rawStep, r.min, r.max), 3)
  }

  private deriveBoundedStagnationCutoff(
    meanTimingDeviationMins: number,
    replays: readonly TradeForensicReplay[],
    profile: ReturnType<typeof getAssetClassProfile>
  ): number {
    const range = profile.calibrationStagnationRange
    const stagnantCount = replays.filter((r) => r.outcomeClass === 'STAGNANT_BLEED').length
    if (stagnantCount === 0 && meanTimingDeviationMins < 15) return range.baseline
    const rawCutoff = Math.round(range.baseline - Math.min(35, Math.max(0, meanTimingDeviationMins * 0.6)))
    return clampValue(rawCutoff, range.min, range.max)
  }

  private deriveBoundedRsiRange(replays: readonly TradeForensicReplay[]) {
    const rsiChecked = replays.filter((r) => r.trade.rsi15m !== null)
    const chasedRsiTrades = rsiChecked.filter((r) =>
      isBearishTrade(r.trade) ? r.trade.rsi15m! < 35 : r.trade.rsi15m! > 65
    )
    if (chasedRsiTrades.length < 3) return { minPut: 30, maxCall: 70 }
    const chasedMeanPnl = computeMean(chasedRsiTrades.map((r) => r.trade.realizedPnl))
    return chasedMeanPnl < 0 ? { minPut: 35, maxCall: 65 } : { minPut: 30, maxCall: 70 }
  }

  private shouldRecommendBenchmarkFilter(summaries: readonly StrategyVariantSummary[]): boolean {
    const baseline = summaries.find((s) => s.variantId === 'BASELINE_LIVE')
    const bench = summaries.find((s) => s.variantId === 'BENCHMARK_ALIGNED')
    if (!baseline || !bench) return false
    return bench.netPnl > baseline.netPnl
  }

  private buildRationale(
    sampleSize: number,
    sufficiency: CalibrationSampleSufficiency,
    candleCoveragePct: number,
    meanStats: ReturnType<StrategyDeviationCalibrator['computeMeanDeviations']>,
    rates: ReturnType<StrategyDeviationCalibrator['computeOutcomeRates']>,
    summaries: readonly StrategyVariantSummary[]
  ): string[] {
    const bestVariant = [...summaries].sort((a, b) => b.netPnl - a.netPnl)[0]
    return [
      `Sample size: ${sampleSize} closed trade(s) [${sufficiency}] | Live 1m candle coverage: ${candleCoveragePct}%.`,
      `Mean exit capture deviation: ${meanStats.meanExitCaptureDeviationPct}% (trimmed: ${meanStats.trimmedMeanExitCaptureDeviationPct}%, SD: ${meanStats.stdDevExitDeviationPct}%).`,
      `Mean post-exit EOD continuation: +${meanStats.meanPostExitContinuationPct}% | Premature shakeout rate: ${rates.prematureShakeoutRatePct}%.`,
      `Dead-on-arrival entry rate: ${rates.deadOnArrivalRatePct}% | Mean timing drift past peak: ${meanStats.meanTimingDeviationMins}m.`,
      `Underlying SL avg edge per trade: ₹${rates.underlyingSlAvgEdgePnl} | Mean SL deviation: ${meanStats.meanStopLossDeviationPct}%.`,
      bestVariant
        ? `Top backtest variant: ${bestVariant.name} (Net ₹${bestVariant.netPnl}, WR ${bestVariant.winRatePct}%, PF ${bestVariant.profitFactor}, vs Baseline ${bestVariant.pnlDeltaVsBaseline >= 0 ? '+' : ''}₹${bestVariant.pnlDeltaVsBaseline}).`
        : 'No backtest variants evaluated.',
    ]
  }
}
