import { computePctChange, parseIstTimestampMs, roundTo } from './math.js'
import type {
  ArchivedTradeRecord,
  ForensicCandle,
  ForensicTradeOutcomeClass,
  PostExitWindowMetrics,
  TradeDeviationMetrics,
  TradeForensicReplay,
} from './types.js'

const WINDOW_DEFS: ReadonlyArray<{
  readonly label: PostExitWindowMetrics['windowLabel']
  readonly minutes: number | null
}> = [
  { label: '15m', minutes: 15 },
  { label: '30m', minutes: 30 },
  { label: '60m', minutes: 60 },
  { label: 'EOD', minutes: null },
]

/**
 * Replays closed trades against 1-minute option and underlying candles to measure
 * post-exit shakeout continuation, dead-on-arrival entries, and per-trade deviations.
 */
export class TradeForensicReplayEngine {
  public replayBatch(
    trades: readonly ArchivedTradeRecord[],
    candles: readonly ForensicCandle[]
  ): TradeForensicReplay[] {
    const candlesByToken = this.groupCandlesByToken(candles)
    const candlesBySymbol = this.groupCandlesBySymbol(candles)
    return trades.map((trade) => this.replayTrade(trade, candlesByToken, candlesBySymbol))
  }

  public replayTrade(
    trade: ArchivedTradeRecord,
    candlesByToken: ReadonlyMap<number, readonly ForensicCandle[]>,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): TradeForensicReplay {
    const optionCandles = candlesByToken.get(trade.instrumentToken) ?? candlesBySymbol.get(trade.symbol) ?? []
    const underlyingCandles = candlesBySymbol.get(trade.underlyingSymbol) ?? []
    return this.buildReplayReport(trade, optionCandles, underlyingCandles)
  }

  private buildReplayReport(
    trade: ArchivedTradeRecord,
    optionCandles: readonly ForensicCandle[],
    underlyingCandles: readonly ForensicCandle[]
  ): TradeForensicReplay {
    const inTradeCandles = optionCandles.filter(
      (c) => c.candleTimeMs >= trade.openedAtMs - 60_000 && c.candleTimeMs <= trade.closedAtMs
    )
    const postEntryCandles = optionCandles.filter((c) => c.candleTimeMs >= trade.openedAtMs - 60_000)
    const postExitWindows = this.evaluatePostExitWindows(trade, optionCandles)
    const underlyingSlSim = this.simulateUnderlyingStopExit(trade, optionCandles, underlyingCandles)
    const metrics = this.computeExcursionMetrics(trade, inTradeCandles, postEntryCandles)

    return this.assembleReplayOutput(trade, metrics, postExitWindows, underlyingSlSim)
  }

  private assembleReplayOutput(
    trade: ArchivedTradeRecord,
    metrics: {
      holdDurationMins: number
      timeToPeakMins: number
      inTradeMfePct: number
      inTradeMaePct: number
      sessionPostEntryMfePct: number
      sessionPostEntryMaePct: number
    },
    postExitWindows: readonly PostExitWindowMetrics[],
    underlyingSlSim: { crossedAtMs: number | null; simulatedPnl: number; simulatedPnlPct: number }
  ): TradeForensicReplay {
    const eodWindow = postExitWindows.find((w) => w.windowLabel === 'EOD')
    const postExitContinuationPct = eodWindow?.continuationFromExitPct ?? 0
    const outcomeClass = this.classifyOutcome(trade, metrics.inTradeMfePct, postExitContinuationPct)
    const targetPct = this.computePredictedTargetPct(trade)
    const didExceedPredictedTarget = targetPct !== null && metrics.sessionPostEntryMfePct >= targetPct
    const deviations = this.computeDeviations(
      trade,
      metrics,
      postExitContinuationPct,
      targetPct,
      underlyingSlSim.simulatedPnlPct
    )

    return {
      trade,
      outcomeClass,
      holdDurationMins: metrics.holdDurationMins,
      timeToPeakMins: metrics.timeToPeakMins,
      inTradeMfePct: metrics.inTradeMfePct,
      inTradeMaePct: metrics.inTradeMaePct,
      sessionPostEntryMfePct: metrics.sessionPostEntryMfePct,
      sessionPostEntryMaePct: metrics.sessionPostEntryMaePct,
      didExceedPredictedTarget,
      underlyingStopCrossedAtMs: underlyingSlSim.crossedAtMs,
      simulatedUnderlyingSlPnl: underlyingSlSim.simulatedPnl,
      simulatedUnderlyingSlPnlPct: underlyingSlSim.simulatedPnlPct,
      postExitWindows,
      deviations,
    }
  }

  private computeExcursionMetrics(
    trade: ArchivedTradeRecord,
    inTradeCandles: readonly ForensicCandle[],
    postEntryCandles: readonly ForensicCandle[]
  ) {
    const holdDurationMins = roundTo(Math.max(0, (trade.closedAtMs - trade.openedAtMs) / 60_000), 1)
    const inTradePeak = this.resolvePeakHigh(inTradeCandles, trade.recordedPeakPrice ?? trade.entryPrice)
    const inTradeTrough = this.resolveTroughLow(inTradeCandles, Math.min(trade.entryPrice, trade.exitPrice))
    const sessionPeakCandle = this.findHighestCandle(postEntryCandles)
    const sessionPeak = sessionPeakCandle ? Math.max(sessionPeakCandle.high, inTradePeak) : inTradePeak
    const sessionTrough = this.resolveTroughLow(postEntryCandles, inTradeTrough)
    const peakTimeMs = sessionPeakCandle?.candleTimeMs ?? trade.closedAtMs

    return {
      holdDurationMins,
      timeToPeakMins: roundTo(Math.max(0, (peakTimeMs - trade.openedAtMs) / 60_000), 1),
      inTradeMfePct: computePctChange(inTradePeak, trade.entryPrice),
      inTradeMaePct: computePctChange(inTradeTrough, trade.entryPrice),
      sessionPostEntryMfePct: computePctChange(sessionPeak, trade.entryPrice),
      sessionPostEntryMaePct: computePctChange(sessionTrough, trade.entryPrice),
    }
  }

  private evaluatePostExitWindows(
    trade: ArchivedTradeRecord,
    optionCandles: readonly ForensicCandle[]
  ): PostExitWindowMetrics[] {
    const eodCloseMs = parseIstTimestampMs(trade.tradingDate, '15:30:00')
    return WINDOW_DEFS.map((def) => {
      const windowEndMs = def.minutes === null ? eodCloseMs : trade.closedAtMs + def.minutes * 60_000
      const slice = optionCandles.filter((c) => c.candleTimeMs > trade.closedAtMs && c.candleTimeMs <= windowEndMs)
      return this.summarizeWindow(trade, def.label, windowEndMs, slice)
    })
  }

  private summarizeWindow(
    trade: ArchivedTradeRecord,
    windowLabel: PostExitWindowMetrics['windowLabel'],
    windowEndMs: number,
    slice: readonly ForensicCandle[]
  ): PostExitWindowMetrics {
    if (slice.length === 0) {
      return this.emptyWindowMetrics(trade, windowLabel, windowEndMs)
    }

    const highPrice = slice.reduce((max, c) => Math.max(max, c.high), slice[0]!.high)
    const lowPrice = slice.reduce((min, c) => Math.min(min, c.low), slice[0]!.low)
    const closePrice = slice[slice.length - 1]!.close

    return {
      windowLabel,
      windowEndMs,
      candleCount: slice.length,
      highPrice: roundTo(highPrice, 2),
      lowPrice: roundTo(lowPrice, 2),
      closePrice: roundTo(closePrice, 2),
      mfeFromEntryPct: computePctChange(highPrice, trade.entryPrice),
      maeFromEntryPct: computePctChange(lowPrice, trade.entryPrice),
      continuationFromExitPct: computePctChange(highPrice, trade.exitPrice),
      maxPotentialPnl: roundTo((highPrice - trade.entryPrice) * trade.quantity, 2),
    }
  }

  private emptyWindowMetrics(
    trade: ArchivedTradeRecord,
    windowLabel: PostExitWindowMetrics['windowLabel'],
    windowEndMs: number
  ): PostExitWindowMetrics {
    return {
      windowLabel,
      windowEndMs,
      candleCount: 0,
      highPrice: trade.exitPrice,
      lowPrice: trade.exitPrice,
      closePrice: trade.exitPrice,
      mfeFromEntryPct: trade.realizedPnlPct,
      maeFromEntryPct: trade.realizedPnlPct,
      continuationFromExitPct: 0,
      maxPotentialPnl: trade.realizedPnl,
    }
  }

  private simulateUnderlyingStopExit(
    trade: ArchivedTradeRecord,
    optionCandles: readonly ForensicCandle[],
    underlyingCandles: readonly ForensicCandle[]
  ): { crossedAtMs: number | null; simulatedPnl: number; simulatedPnlPct: number } {
    if (!trade.underlyingStopLoss || underlyingCandles.length === 0) {
      return { crossedAtMs: null, simulatedPnl: trade.realizedPnl, simulatedPnlPct: trade.realizedPnlPct }
    }

    const crossCandle = this.findUnderlyingStopCross(trade, underlyingCandles)
    if (!crossCandle) {
      return { crossedAtMs: null, simulatedPnl: trade.realizedPnl, simulatedPnlPct: trade.realizedPnlPct }
    }

    const exitOptionPrice = this.resolveOptionPriceAtTime(optionCandles, crossCandle.candleTimeMs, trade.exitPrice)
    const simulatedPnl = roundTo((exitOptionPrice - trade.entryPrice) * trade.quantity, 2)
    return {
      crossedAtMs: crossCandle.candleTimeMs,
      simulatedPnl,
      simulatedPnlPct: computePctChange(exitOptionPrice, trade.entryPrice),
    }
  }

  private findUnderlyingStopCross(
    trade: ArchivedTradeRecord,
    underlyingCandles: readonly ForensicCandle[]
  ): ForensicCandle | undefined {
    const sl = trade.underlyingStopLoss
    if (!sl) return undefined

    const activeCandles = underlyingCandles.filter(
      (c) => c.candleTimeMs > trade.openedAtMs && c.candleTimeMs <= trade.closedAtMs
    )
    const isPut = trade.setup === 'BUY_PE' || trade.symbol.endsWith('PE')
    return activeCandles.find((c) => (isPut ? c.high >= sl : c.low <= sl))
  }

  private resolveOptionPriceAtTime(
    optionCandles: readonly ForensicCandle[],
    timestampMs: number,
    fallbackPrice: number
  ): number {
    const matched = optionCandles.find((c) => c.candleTimeMs >= timestampMs)
    return matched ? matched.close : fallbackPrice
  }

  private classifyOutcome(
    trade: ArchivedTradeRecord,
    inTradeMfePct: number,
    postExitContinuationPct: number
  ): ForensicTradeOutcomeClass {
    const isTrailingExit = trade.exitReason.toLowerCase().includes('trailing')
    if (isTrailingExit && postExitContinuationPct >= 10) return 'PREMATURE_SHAKEOUT'
    if (trade.realizedPnl > 0) return 'GOOD_PROFIT_LOCK'
    if (inTradeMfePct < 1.5 && trade.realizedPnl <= 0) return 'DEAD_ON_ARRIVAL'
    if (inTradeMfePct >= 4 && trade.realizedPnl < 0) return 'STOP_OUT_AFTER_GREEN'
    return 'STAGNANT_BLEED'
  }

  private computePredictedTargetPct(trade: ArchivedTradeRecord): number | null {
    if (!trade.aiOptionTarget || trade.entryPrice <= 0) return null
    return computePctChange(trade.aiOptionTarget, trade.entryPrice)
  }

  private computeDeviations(
    trade: ArchivedTradeRecord,
    metrics: { holdDurationMins: number; timeToPeakMins: number; sessionPostEntryMfePct: number },
    postExitContinuationPct: number,
    predictedTargetPct: number | null,
    simulatedUnderlyingSlPnlPct: number
  ): TradeDeviationMetrics {
    return {
      exitCaptureDeviationPct: roundTo(trade.realizedPnlPct - metrics.sessionPostEntryMfePct, 2),
      postExitContinuationPct,
      targetDeviationPct: roundTo(
        predictedTargetPct !== null ? metrics.sessionPostEntryMfePct - predictedTargetPct : 0,
        2
      ),
      stopLossDeviationPct: roundTo(trade.realizedPnlPct - simulatedUnderlyingSlPnlPct, 2),
      timingDeviationMins: roundTo(metrics.holdDurationMins - metrics.timeToPeakMins, 1),
    }
  }

  private resolvePeakHigh(candles: readonly ForensicCandle[], fallbackHigh: number): number {
    if (candles.length === 0) return fallbackHigh
    return candles.reduce((max, c) => Math.max(max, c.high), fallbackHigh)
  }

  private resolveTroughLow(candles: readonly ForensicCandle[], fallbackLow: number): number {
    if (candles.length === 0) return fallbackLow
    return candles.reduce((min, c) => Math.min(min, c.low), fallbackLow)
  }

  private findHighestCandle(candles: readonly ForensicCandle[]): ForensicCandle | undefined {
    if (candles.length === 0) return undefined
    return candles.reduce((best, curr) => (curr.high > best.high ? curr : best), candles[0]!)
  }

  private groupCandlesByToken(candles: readonly ForensicCandle[]): Map<number, ForensicCandle[]> {
    return candles.reduce((acc, candle) => {
      const existing = acc.get(candle.instrumentToken) ?? []
      return acc.set(candle.instrumentToken, [...existing, candle])
    }, new Map<number, ForensicCandle[]>())
  }

  private groupCandlesBySymbol(candles: readonly ForensicCandle[]): Map<string, ForensicCandle[]> {
    return candles.reduce((acc, candle) => {
      const key = candle.symbol.toUpperCase()
      const existing = acc.get(key) ?? []
      return acc.set(key, [...existing, candle])
    }, new Map<string, ForensicCandle[]>())
  }
}
