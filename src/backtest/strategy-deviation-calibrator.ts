import { clampValue, computeMean, computeStdDev, computeTrimmedMean, roundTo } from './math.js'
import type {
  CalibrationSampleSufficiency,
  DeviationCalibrationRecommendation,
  StrategyVariantSummary,
  TradeForensicReplay,
} from './types.js'

const MIN_PROVISIONAL_SAMPLE = 10
const MIN_READY_SAMPLE = 20

/**
 * Aggregates per-trade deviation metrics across archived replays and computes bounded,
 * risk-invariant strategy adjustments from observed mean deviations.
 */
export class StrategyDeviationCalibrator {
  public calibrate(
    replays: readonly TradeForensicReplay[],
    summaries: readonly StrategyVariantSummary[]
  ): DeviationCalibrationRecommendation {
    const sampleSize = replays.length
    const sufficiency = this.classifySampleSufficiency(sampleSize)
    const meanStats = this.computeMeanDeviations(replays)
    const rates = this.computeOutcomeRates(replays)

    const suggestedRatchetArmingPct = this.deriveBoundedRatchetArming(
      meanStats.meanPostExitContinuationPct,
      rates.prematureShakeoutRatePct
    )
    const suggestedStagnationMins = this.deriveBoundedStagnationCutoff(meanStats.meanTimingDeviationMins, replays)
    const suggestedRsiBounds = this.deriveBoundedRsiRange(replays)
    const requireBenchmarkAlignment = this.shouldRecommendBenchmarkFilter(summaries)
    const rationale = this.buildRationale(sampleSize, sufficiency, meanStats, rates, summaries)

    return {
      sampleSize,
      sufficiency,
      ...meanStats,
      ...rates,
      suggestedRatchetArmingPct,
      suggestedStagnationMins,
      enableUnderlyingInvalidation: rates.underlyingSlAvgEdgePnl > 0,
      suggestedRsiBounds,
      requireBenchmarkAlignment,
      rationale,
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

  private deriveBoundedRatchetArming(meanPostExitContinuationPct: number, shakeoutRatePct: number): number {
    const rawStep = shakeoutRatePct >= 15 || meanPostExitContinuationPct >= 12 ? 0.12 : 0.08
    return roundTo(clampValue(rawStep, 0.05, 0.15), 2)
  }

  private deriveBoundedStagnationCutoff(
    meanTimingDeviationMins: number,
    replays: readonly TradeForensicReplay[]
  ): number {
    const stagnantCount = replays.filter((r) => r.outcomeClass === 'STAGNANT_BLEED').length
    if (stagnantCount === 0 && meanTimingDeviationMins < 15) return 60
    const rawCutoff = Math.round(60 - Math.min(30, Math.max(0, meanTimingDeviationMins * 0.6)))
    return clampValue(rawCutoff, 25, 60)
  }

  private deriveBoundedRsiRange(replays: readonly TradeForensicReplay[]) {
    const rsiChecked = replays.filter((r) => r.trade.rsi15m !== null)
    const chasedRsiTrades = rsiChecked.filter((r) => {
      const isPut = r.trade.setup === 'BUY_PE'
      return isPut ? r.trade.rsi15m! < 35 : r.trade.rsi15m! > 65
    })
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
    meanStats: ReturnType<StrategyDeviationCalibrator['computeMeanDeviations']>,
    rates: ReturnType<StrategyDeviationCalibrator['computeOutcomeRates']>,
    summaries: readonly StrategyVariantSummary[]
  ): string[] {
    const bestVariant = [...summaries].sort((a, b) => b.netPnl - a.netPnl)[0]
    return [
      `Sample size: ${sampleSize} closed trade(s) [${sufficiency}].`,
      `Mean exit capture deviation: ${meanStats.meanExitCaptureDeviationPct}% (trimmed: ${meanStats.trimmedMeanExitCaptureDeviationPct}%, SD: ${meanStats.stdDevExitDeviationPct}%).`,
      `Mean post-exit EOD continuation: +${meanStats.meanPostExitContinuationPct}% | Premature shakeout rate: ${rates.prematureShakeoutRatePct}%.`,
      `Dead-on-arrival entry rate (<1.5% MFE): ${rates.deadOnArrivalRatePct}% | Mean timing drift past peak: ${meanStats.meanTimingDeviationMins}m.`,
      `Underlying SL avg edge per trade: ₹${rates.underlyingSlAvgEdgePnl} | Mean SL deviation: ${meanStats.meanStopLossDeviationPct}%.`,
      bestVariant
        ? `Top backtest variant: ${bestVariant.name} (Net ₹${bestVariant.netPnl}, WR ${bestVariant.winRatePct}%, PF ${bestVariant.profitFactor}, vs Baseline ${bestVariant.pnlDeltaVsBaseline >= 0 ? '+' : ''}₹${bestVariant.pnlDeltaVsBaseline}).`
        : 'No backtest variants evaluated.',
    ]
  }
}
