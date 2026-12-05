import { getAssetClassProfile, isBearishTrade, isShortSideTrade } from './asset-class-profiles.js'
import { parseIstTimestampMs, roundTo } from './math.js'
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

interface ExcursionMetrics {
  readonly holdDurationMins: number
  readonly timeToPeakMins: number
  readonly inTradeMfePct: number
  readonly inTradeMaePct: number
  readonly sessionPostEntryMfePct: number
  readonly sessionPostEntryMaePct: number
}

function computeDirectionalPct(shortSide: boolean, price: number, referencePrice: number): number {
  if (referencePrice <= 0) return 0
  const rawPct = shortSide
    ? ((referencePrice - price) / referencePrice) * 100
    : ((price - referencePrice) / referencePrice) * 100
  return roundTo(rawPct, 2)
}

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

    return this.assembleReplayOutput(trade, optionCandles.length === 0, metrics, postExitWindows, underlyingSlSim)
  }

  private assembleReplayOutput(
    trade: ArchivedTradeRecord,
    usedFallbackCandles: boolean,
    metrics: ExcursionMetrics,
    postExitWindows: readonly PostExitWindowMetrics[],
    underlyingSlSim: { crossedAtMs: number | null; simulatedPnl: number; simulatedPnlPct: number }
  ): TradeForensicReplay {
    const eodWindow = postExitWindows.find((w) => w.windowLabel === 'EOD')
    const postExitContinuationPct = eodWindow?.continuationFromExitPct ?? 0
    const targetPct = this.computePredictedTargetPct(trade)
    const didExceedPredictedTarget = targetPct !== null && metrics.sessionPostEntryMfePct >= targetPct

    return {
      trade,
      usedFallbackCandles,
      outcomeClass: this.classifyOutcome(trade, metrics.inTradeMfePct, postExitContinuationPct),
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
      deviations: this.computeDeviations(
        trade,
        metrics,
        postExitContinuationPct,
        targetPct,
        underlyingSlSim.simulatedPnlPct
      ),
    }
  }

  private computeExcursionMetrics(
    trade: ArchivedTradeRecord,
    inTradeCandles: readonly ForensicCandle[],
    postEntryCandles: readonly ForensicCandle[]
  ): ExcursionMetrics {
    const shortSide = isShortSideTrade(trade)
    const extremes = this.extractDirectionalExtremes(trade, shortSide, inTradeCandles, postEntryCandles)

    return {
      holdDurationMins: roundTo(Math.max(0, (trade.closedAtMs - trade.openedAtMs) / 60_000), 1),
      timeToPeakMins: roundTo(Math.max(0, (extremes.peakTimeMs - trade.openedAtMs) / 60_000), 1),
      inTradeMfePct: computeDirectionalPct(shortSide, extremes.inTradeFav, trade.entryPrice),
      inTradeMaePct: computeDirectionalPct(shortSide, extremes.inTradeAdv, trade.entryPrice),
      sessionPostEntryMfePct: computeDirectionalPct(shortSide, extremes.sessionFav, trade.entryPrice),
      sessionPostEntryMaePct: computeDirectionalPct(shortSide, extremes.sessionAdv, trade.entryPrice),
    }
  }

  private extractDirectionalExtremes(
    trade: ArchivedTradeRecord,
    shortSide: boolean,
    inTradeCandles: readonly ForensicCandle[],
    postEntryCandles: readonly ForensicCandle[]
  ) {
    const favFallback = trade.recordedPeakPrice ?? trade.entryPrice
    const advFallback = shortSide
      ? Math.max(trade.entryPrice, trade.exitPrice)
      : Math.min(trade.entryPrice, trade.exitPrice)
    const inTradeFav = shortSide
      ? this.resolveTroughLow(inTradeCandles, favFallback)
      : this.resolvePeakHigh(inTradeCandles, favFallback)
    const inTradeAdv = shortSide
      ? this.resolvePeakHigh(inTradeCandles, advFallback)
      : this.resolveTroughLow(inTradeCandles, advFallback)
    const peakCandle = this.findFavorableCandle(postEntryCandles, shortSide)
    const sessionFav = peakCandle
      ? shortSide
        ? Math.min(peakCandle.low, inTradeFav)
        : Math.max(peakCandle.high, inTradeFav)
      : inTradeFav
    const sessionAdv = shortSide
      ? this.resolvePeakHigh(postEntryCandles, inTradeAdv)
      : this.resolveTroughLow(postEntryCandles, inTradeAdv)

    return {
      inTradeFav,
      inTradeAdv,
      sessionFav,
      sessionAdv,
      peakTimeMs: peakCandle?.candleTimeMs ?? trade.closedAtMs,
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

    const shortSide = isShortSideTrade(trade)
    const highPrice = slice.reduce((max, c) => Math.max(max, c.high), slice[0]!.high)
    const lowPrice = slice.reduce((min, c) => Math.min(min, c.low), slice[0]!.low)
    const favorablePrice = shortSide ? lowPrice : highPrice
    const adversePrice = shortSide ? highPrice : lowPrice
    const pnlMove = shortSide ? trade.entryPrice - favorablePrice : favorablePrice - trade.entryPrice

    return {
      windowLabel,
      windowEndMs,
      candleCount: slice.length,
      highPrice: roundTo(highPrice, 2),
      lowPrice: roundTo(lowPrice, 2),
      closePrice: roundTo(slice[slice.length - 1]!.close, 2),
      mfeFromEntryPct: computeDirectionalPct(shortSide, favorablePrice, trade.entryPrice),
      maeFromEntryPct: computeDirectionalPct(shortSide, adversePrice, trade.entryPrice),
      continuationFromExitPct: computeDirectionalPct(shortSide, favorablePrice, trade.exitPrice),
      maxPotentialPnl: roundTo(pnlMove * trade.quantity, 2),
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

    const shortSide = isShortSideTrade(trade)
    const exitOptionPrice = this.resolveOptionPriceAtTime(optionCandles, crossCandle.candleTimeMs, trade.exitPrice)
    const delta = shortSide ? trade.entryPrice - exitOptionPrice : exitOptionPrice - trade.entryPrice
    return {
      crossedAtMs: crossCandle.candleTimeMs,
      simulatedPnl: roundTo(delta * trade.quantity, 2),
      simulatedPnlPct: computeDirectionalPct(shortSide, exitOptionPrice, trade.entryPrice),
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
    const bearish = isBearishTrade(trade)
    return activeCandles.find((c) => (bearish ? c.high >= sl : c.low <= sl))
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
    const profile = getAssetClassProfile(trade.assetClass)
    const isTrailingExit = trade.exitReason.toLowerCase().includes('trailing')
    if (isTrailingExit && postExitContinuationPct >= profile.shakeoutContinuationPct) return 'PREMATURE_SHAKEOUT'
    if (trade.realizedPnl > 0) return 'GOOD_PROFIT_LOCK'
    if (inTradeMfePct < profile.deadOnArrivalMfePct && trade.realizedPnl <= 0) return 'DEAD_ON_ARRIVAL'
    if (inTradeMfePct >= profile.stopOutAfterGreenMfePct && trade.realizedPnl < 0) return 'STOP_OUT_AFTER_GREEN'
    return 'STAGNANT_BLEED'
  }

  private computePredictedTargetPct(trade: ArchivedTradeRecord): number | null {
    if (!trade.aiOptionTarget || trade.entryPrice <= 0) return null
    return computeDirectionalPct(isShortSideTrade(trade), trade.aiOptionTarget, trade.entryPrice)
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

  private findFavorableCandle(candles: readonly ForensicCandle[], shortSide: boolean): ForensicCandle | undefined {
    if (candles.length === 0) return undefined
    return candles.reduce(
      (best, curr) => (shortSide ? (curr.low < best.low ? curr : best) : curr.high > best.high ? curr : best),
      candles[0]!
    )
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
