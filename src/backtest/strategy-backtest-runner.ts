import { getRatchetedStopLoss, getShortRatchetedStopLoss } from '../execution/expiry-risk-profile.js'
import { getAssetClassProfile, getVariantsForAssetClass, isBearishTrade } from './asset-class-profiles.js'
import { parseIstTimestampMs, resolveIstMinuteOfDay, roundTo } from './math.js'
import {
  BACKTEST_ASSET_CLASSES,
  type ArchivedTradeRecord,
  type BacktestAssetClass,
  type ForensicCandle,
  type ProfitRatchetRule,
  type StrategyTradeSimulation,
  type StrategyVariantConfig,
  type StrategyVariantSummary,
} from './types.js'

export const DEFAULT_STRATEGY_VARIANTS: readonly StrategyVariantConfig[] = getVariantsForAssetClass('STOCK_OPTION')

type VariantAdaptationMode = 'ADAPT_BY_CLASS' | 'EXPLICIT_CONFIG'

interface SimulationBarState {
  readonly peakPrice: number
  readonly currentStopLoss: number
  readonly exitPrice: number | null
  readonly exitTimeMs: number | null
  readonly exitReason: string | null
}

function computeTradeReturnPct(side: ArchivedTradeRecord['side'], exitPrice: number, entryPrice: number): number {
  if (entryPrice <= 0) return 0
  const rawPct =
    side === 'SELL' ? ((entryPrice - exitPrice) / entryPrice) * 100 : ((exitPrice - entryPrice) / entryPrice) * 100
  return roundTo(rawPct, 2)
}

/**
 * Deterministically simulates candidate entry and exit strategy variants over archived
 * 1-minute Zerodha candles per asset class (`INDEX_OPTION`, `STOCK_OPTION`, `EQUITY`).
 */
export class StrategyBacktestRunner {
  public evaluateVariants(
    trades: readonly ArchivedTradeRecord[],
    candles: readonly ForensicCandle[],
    variants: readonly StrategyVariantConfig[] = DEFAULT_STRATEGY_VARIANTS
  ): StrategyVariantSummary[] {
    const candlesByToken = this.groupCandlesByToken(candles)
    const candlesBySymbol = this.groupCandlesBySymbol(candles)
    const mode: VariantAdaptationMode = variants === DEFAULT_STRATEGY_VARIANTS ? 'ADAPT_BY_CLASS' : 'EXPLICIT_CONFIG'
    const rawSummaries = variants.map((variant) =>
      this.evaluateSingleVariant(variant, trades, candlesByToken, candlesBySymbol, mode)
    )
    const baselinePnl = rawSummaries[0]?.netPnl ?? 0
    return rawSummaries.map((summary) => ({
      ...summary,
      pnlDeltaVsBaseline: roundTo(summary.netPnl - baselinePnl, 2),
    }))
  }

  public evaluateByAssetClass(
    trades: readonly ArchivedTradeRecord[],
    candles: readonly ForensicCandle[]
  ): Record<BacktestAssetClass, StrategyVariantSummary[]> {
    const candlesByToken = this.groupCandlesByToken(candles)
    const candlesBySymbol = this.groupCandlesBySymbol(candles)
    return BACKTEST_ASSET_CLASSES.reduce(
      (acc, assetClass) => {
        const classTrades = trades.filter((t) => t.assetClass === assetClass)
        const variants = getVariantsForAssetClass(assetClass)
        const raw = variants.map((variant) =>
          this.evaluateSingleVariant(variant, classTrades, candlesByToken, candlesBySymbol, 'EXPLICIT_CONFIG')
        )
        const base = raw[0]?.netPnl ?? 0
        acc[assetClass] = raw.map((s) => ({ ...s, pnlDeltaVsBaseline: roundTo(s.netPnl - base, 2) }))
        return acc
      },
      {} as Record<BacktestAssetClass, StrategyVariantSummary[]>
    )
  }

  public simulateTradeForVariant(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    candlesByToken: ReadonlyMap<number, readonly ForensicCandle[]>,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): StrategyTradeSimulation {
    const skipReason = this.checkEntryFilter(trade, variant, candlesBySymbol)
    if (skipReason) return this.buildSkippedSimulation(trade, skipReason)

    const priceStream = this.resolvePriceStream(trade, candlesByToken, candlesBySymbol)
    if (priceStream.length === 0) return this.buildFallbackSimulation(trade)

    const underlyingSlTime = this.resolveUnderlyingSlCrossTime(trade, variant, candlesBySymbol)
    const finalState = this.stepCandles(trade, variant, priceStream, underlyingSlTime)
    return this.buildCompletedSimulation(trade, priceStream, finalState)
  }

  private evaluateSingleVariant(
    variant: StrategyVariantConfig,
    trades: readonly ArchivedTradeRecord[],
    candlesByToken: ReadonlyMap<number, readonly ForensicCandle[]>,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>,
    mode: VariantAdaptationMode
  ): StrategyVariantSummary {
    const orderedTrades = [...trades].sort((a, b) => a.openedAtMs - b.openedAtMs)
    const sims = orderedTrades.reduce<readonly StrategyTradeSimulation[]>((priorSims, trade) => {
      const effectiveVariant = mode === 'ADAPT_BY_CLASS' ? this.adaptVariantForTrade(trade, variant) : variant
      const sim = this.isDailyLossKillSwitchTriggered(trade, effectiveVariant, priorSims)
        ? this.buildSkippedSimulation(trade, 'DAILY_LOSS_KILL_SWITCH')
        : this.simulateTradeForVariant(trade, effectiveVariant, candlesByToken, candlesBySymbol)
      return [...priorSims, sim]
    }, [])
    const takenSims = sims.filter((sim) => sim.taken)
    return this.toVariantSummary(
      variant,
      takenSims.length,
      sims.length - takenSims.length,
      this.aggregateStats(takenSims)
    )
  }

  private isDailyLossKillSwitchTriggered(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    priorSims: readonly StrategyTradeSimulation[]
  ): boolean {
    if (!variant.dailyMaxLossLimit || variant.dailyMaxLossLimit <= 0) return false
    const realizedSoFar = priorSims
      .filter((s) => s.taken && s.tradingDate === trade.tradingDate && s.simulatedExitTimeMs <= trade.openedAtMs)
      .reduce((sum, s) => sum + s.simulatedPnl, 0)
    return realizedSoFar <= -variant.dailyMaxLossLimit
  }

  private adaptVariantForTrade(trade: ArchivedTradeRecord, variant: StrategyVariantConfig): StrategyVariantConfig {
    if (trade.assetClass === 'STOCK_OPTION') return variant
    const matched = getVariantsForAssetClass(trade.assetClass).find((v) => v.id === variant.id)
    if (matched) return matched

    const p = getAssetClassProfile(trade.assetClass)
    return {
      ...variant,
      ratchetTiers: p.baselineRatchetTiers,
      hardStopLossPct: p.defaultHardStopLossPct,
      stagnationCutoffMins: variant.id.startsWith('STAGNATION_') ? p.tightStagnationMins : p.baselineStagnationMins,
      stagnationMinGainPct: p.stagnationMinGainPct,
    }
  }

  private checkEntryFilter(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): string | null {
    const windowReason = this.checkTimeWindowFilter(trade, variant)
    if (windowReason) return windowReason
    const rsiReason = this.checkRsiBounds(trade, variant)
    if (rsiReason) return rsiReason
    if (!variant.requireBenchmarkAlignment) return null
    return this.checkBenchmarkFilter(trade, variant, candlesBySymbol)
  }

  private checkTimeWindowFilter(trade: ArchivedTradeRecord, variant: StrategyVariantConfig): string | null {
    if (!variant.blockEntryWindowsIst || variant.blockEntryWindowsIst.length === 0) return null
    const minuteOfDay = resolveIstMinuteOfDay(trade.openedAtMs)
    const blocked = variant.blockEntryWindowsIst.find(
      (w) => minuteOfDay >= w.startMinuteOfDay && minuteOfDay < w.endMinuteOfDay
    )
    return blocked ? 'MIDDAY_CHOP_11_13_IST' : null
  }

  private checkRsiBounds(trade: ArchivedTradeRecord, variant: StrategyVariantConfig): string | null {
    if (trade.rsi15m === null) return null
    const bearish = isBearishTrade(trade)
    if (bearish && trade.rsi15m < variant.minRsiForPut) return `RSI_${trade.rsi15m}_BELOW_${variant.minRsiForPut}`
    if (!bearish && trade.rsi15m > variant.maxRsiForCall) return `RSI_${trade.rsi15m}_ABOVE_${variant.maxRsiForCall}`
    return null
  }

  private checkBenchmarkFilter(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): string | null {
    const niftyCandles = (candlesBySymbol.get('NIFTY') ?? []).filter((c) => c.tradingDate === trade.tradingDate)
    if (niftyCandles.length === 0) return null

    const dayOpen = niftyCandles[0]!.open
    const currentBar = this.findLastCandleBefore(niftyCandles, trade.openedAtMs) ?? niftyCandles[0]!
    const movePct = computeTradeReturnPct('BUY', currentBar.close, dayOpen)
    const bearish = isBearishTrade(trade)
    if (bearish && movePct > variant.minBenchmarkMovePct) return `NIFTY_BULLISH_+${movePct}%`
    if (!bearish && movePct < -variant.minBenchmarkMovePct) return `NIFTY_BEARISH_${movePct}%`
    return null
  }

  private resolvePriceStream(
    trade: ArchivedTradeRecord,
    candlesByToken: ReadonlyMap<number, readonly ForensicCandle[]>,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): ForensicCandle[] {
    const raw = candlesByToken.get(trade.instrumentToken) ?? candlesBySymbol.get(trade.symbol) ?? []
    const eodMs = parseIstTimestampMs(trade.tradingDate, '15:25:00')
    return raw.filter((c) => c.candleTimeMs > trade.openedAtMs && c.candleTimeMs <= eodMs)
  }

  private resolveUnderlyingSlCrossTime(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): number | null {
    if (!variant.useUnderlyingInvalidation || !trade.underlyingStopLoss) return null
    const stream = (candlesBySymbol.get(trade.underlyingSymbol) ?? []).filter((c) => c.candleTimeMs > trade.openedAtMs)
    const bearish = isBearishTrade(trade)
    const cross = stream.find((c) =>
      bearish ? c.high >= trade.underlyingStopLoss! : c.low <= trade.underlyingStopLoss!
    )
    return cross?.candleTimeMs ?? null
  }

  private stepCandles(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    priceStream: readonly ForensicCandle[],
    underlyingSlTimeMs: number | null
  ): SimulationBarState {
    const initial: SimulationBarState = {
      peakPrice: trade.entryPrice,
      currentStopLoss: this.resolveInitialStopLoss(trade, variant),
      exitPrice: null,
      exitTimeMs: null,
      exitReason: null,
    }
    return priceStream.reduce(
      (state, candle) => this.advanceBar(state, candle, trade, variant, underlyingSlTimeMs),
      initial
    )
  }

  private resolveInitialStopLoss(trade: ArchivedTradeRecord, variant: StrategyVariantConfig): number {
    const fallback =
      trade.side === 'SELL'
        ? roundTo(trade.entryPrice * (1 + variant.hardStopLossPct), 2)
        : roundTo(trade.entryPrice * (1 - variant.hardStopLossPct), 2)
    if (trade.assetClass !== 'EQUITY' || trade.entryPrice <= 0) return fallback

    const recorded = trade.aiOptionStopLoss ?? trade.underlyingStopLoss
    if (!recorded || recorded <= 0) return fallback

    const isProtective = trade.side === 'SELL' ? recorded > trade.entryPrice : recorded < trade.entryPrice
    const distPct = Math.abs(recorded - trade.entryPrice) / trade.entryPrice
    if (!isProtective || distPct > 0.025) return fallback

    const effectiveSlPct = Math.min(distPct, variant.hardStopLossPct)
    return trade.side === 'SELL'
      ? roundTo(trade.entryPrice * (1 + effectiveSlPct), 2)
      : roundTo(trade.entryPrice * (1 - effectiveSlPct), 2)
  }

  private advanceBar(
    state: SimulationBarState,
    candle: ForensicCandle,
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    underlyingSlTimeMs: number | null
  ): SimulationBarState {
    if (state.exitPrice !== null) return state
    if (underlyingSlTimeMs !== null && candle.candleTimeMs >= underlyingSlTimeMs) {
      return { ...state, exitPrice: candle.close, exitTimeMs: candle.candleTimeMs, exitReason: 'UNDERLYING_SL' }
    }
    return trade.side === 'SELL'
      ? this.advanceShortBar(state, candle, trade, variant)
      : this.advanceLongBar(state, candle, trade, variant)
  }

  private advanceLongBar(
    state: SimulationBarState,
    candle: ForensicCandle,
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig
  ): SimulationBarState {
    const nextPeak = Math.max(state.peakPrice, candle.high)
    const nextSl = this.computeUpdatedLongStop(state.currentStopLoss, trade.entryPrice, nextPeak, variant.ratchetTiers)
    if (candle.low <= nextSl) {
      const reason = nextSl > trade.entryPrice ? 'TRAILING_SL' : 'HARD_SL'
      return {
        peakPrice: nextPeak,
        currentStopLoss: nextSl,
        exitPrice: nextSl,
        exitTimeMs: candle.candleTimeMs,
        exitReason: reason,
      }
    }
    return this.checkBarStagnation(state, nextPeak, nextSl, candle, trade, variant)
  }

  private advanceShortBar(
    state: SimulationBarState,
    candle: ForensicCandle,
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig
  ): SimulationBarState {
    const nextPeak = Math.min(state.peakPrice, candle.low)
    const nextSl = this.computeUpdatedShortStop(state.currentStopLoss, trade.entryPrice, nextPeak, variant.ratchetTiers)
    if (candle.high >= nextSl) {
      const reason = nextSl < trade.entryPrice ? 'TRAILING_SL' : 'HARD_SL'
      return {
        peakPrice: nextPeak,
        currentStopLoss: nextSl,
        exitPrice: nextSl,
        exitTimeMs: candle.candleTimeMs,
        exitReason: reason,
      }
    }
    return this.checkBarStagnation(state, nextPeak, nextSl, candle, trade, variant)
  }

  private checkBarStagnation(
    state: SimulationBarState,
    peakPrice: number,
    currentStopLoss: number,
    candle: ForensicCandle,
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig
  ): SimulationBarState {
    const holdMs = candle.candleTimeMs - trade.openedAtMs
    const cutoffMs = variant.stagnationCutoffMins * 60_000
    const gainFraction =
      trade.side === 'SELL'
        ? (trade.entryPrice - candle.close) / trade.entryPrice
        : (candle.close - trade.entryPrice) / trade.entryPrice
    if (holdMs >= cutoffMs && gainFraction < variant.stagnationMinGainPct) {
      return {
        peakPrice,
        currentStopLoss,
        exitPrice: candle.close,
        exitTimeMs: candle.candleTimeMs,
        exitReason: `STAGNATION_${variant.stagnationCutoffMins}M`,
      }
    }
    return { ...state, peakPrice, currentStopLoss }
  }

  private computeUpdatedLongStop(
    currentSl: number,
    entryPrice: number,
    peakPrice: number,
    tiers: readonly ProfitRatchetRule[]
  ): number {
    const result = getRatchetedStopLoss(entryPrice, peakPrice, tiers)
    return result ? Math.max(currentSl, result.targetSl) : currentSl
  }

  private computeUpdatedShortStop(
    currentSl: number,
    entryPrice: number,
    peakLowPrice: number,
    tiers: readonly ProfitRatchetRule[]
  ): number {
    const result = getShortRatchetedStopLoss(entryPrice, peakLowPrice, tiers)
    return result ? Math.min(currentSl, result.targetSl) : currentSl
  }

  private buildCompletedSimulation(
    trade: ArchivedTradeRecord,
    priceStream: readonly ForensicCandle[],
    finalState: SimulationBarState
  ): StrategyTradeSimulation {
    const lastBar = priceStream[priceStream.length - 1]!
    const exitPrice = finalState.exitPrice ?? lastBar.close
    const exitTimeMs = finalState.exitTimeMs ?? lastBar.candleTimeMs
    const exitReason = finalState.exitReason ?? 'EOD_CLOSE'
    const pnlDelta = trade.side === 'SELL' ? trade.entryPrice - exitPrice : exitPrice - trade.entryPrice

    return {
      tradeId: trade.id,
      tradingDate: trade.tradingDate,
      symbol: trade.symbol,
      taken: true,
      usedFallbackCandles: false,
      skipReason: null,
      simulatedExitPrice: exitPrice,
      simulatedExitTimeMs: exitTimeMs,
      simulatedExitReason: exitReason,
      simulatedPnl: roundTo(pnlDelta * trade.quantity, 2),
      simulatedPnlPct: computeTradeReturnPct(trade.side, exitPrice, trade.entryPrice),
      holdMins: roundTo(Math.max(0, (exitTimeMs - trade.openedAtMs) / 60_000), 1),
    }
  }

  private buildSkippedSimulation(trade: ArchivedTradeRecord, skipReason: string): StrategyTradeSimulation {
    return {
      tradeId: trade.id,
      tradingDate: trade.tradingDate,
      symbol: trade.symbol,
      taken: false,
      usedFallbackCandles: false,
      skipReason,
      simulatedExitPrice: 0,
      simulatedExitTimeMs: trade.openedAtMs,
      simulatedExitReason: skipReason,
      simulatedPnl: 0,
      simulatedPnlPct: 0,
      holdMins: 0,
    }
  }

  private buildFallbackSimulation(trade: ArchivedTradeRecord): StrategyTradeSimulation {
    return {
      tradeId: trade.id,
      tradingDate: trade.tradingDate,
      symbol: trade.symbol,
      taken: true,
      usedFallbackCandles: true,
      skipReason: null,
      simulatedExitPrice: trade.exitPrice,
      simulatedExitTimeMs: trade.closedAtMs,
      simulatedExitReason: trade.exitReason,
      simulatedPnl: trade.realizedPnl,
      simulatedPnlPct: trade.realizedPnlPct,
      holdMins: roundTo(Math.max(0, (trade.closedAtMs - trade.openedAtMs) / 60_000), 1),
    }
  }

  private aggregateStats(takenSims: readonly StrategyTradeSimulation[]) {
    const wins = takenSims.filter((s) => s.simulatedPnl > 0)
    const losses = takenSims.filter((s) => s.simulatedPnl <= 0)
    const grossProfit = roundTo(
      wins.reduce((sum, s) => sum + s.simulatedPnl, 0),
      2
    )
    const grossLoss = roundTo(Math.abs(losses.reduce((sum, s) => sum + s.simulatedPnl, 0)), 2)
    return {
      wins: wins.length,
      losses: losses.length,
      grossProfit,
      grossLoss,
      netPnl: roundTo(grossProfit - grossLoss, 2),
      maxDrawdown: this.computeMaxDrawdown(takenSims),
    }
  }

  private computeMaxDrawdown(takenSims: readonly StrategyTradeSimulation[]): number {
    const result = takenSims.reduce(
      (acc, sim) => {
        const nextEq = acc.equity + sim.simulatedPnl
        const nextPeak = Math.max(acc.peak, nextEq)
        return { equity: nextEq, peak: nextPeak, maxDd: Math.max(acc.maxDd, nextPeak - nextEq) }
      },
      { equity: 0, peak: 0, maxDd: 0 }
    )
    return roundTo(result.maxDd, 2)
  }

  private toVariantSummary(
    variant: StrategyVariantConfig,
    tradesTaken: number,
    skippedCount: number,
    stats: { wins: number; losses: number; grossProfit: number; grossLoss: number; netPnl: number; maxDrawdown: number }
  ): StrategyVariantSummary {
    const winRatePct = tradesTaken > 0 ? roundTo((stats.wins / tradesTaken) * 100, 1) : 0
    const avgWin = stats.wins > 0 ? roundTo(stats.grossProfit / stats.wins, 2) : 0
    const avgLoss = stats.losses > 0 ? roundTo(stats.grossLoss / stats.losses, 2) : 0
    const profitFactor =
      stats.grossLoss > 0 ? roundTo(stats.grossProfit / stats.grossLoss, 2) : stats.grossProfit > 0 ? 99 : 0
    const expectancyPerTrade = tradesTaken > 0 ? roundTo(stats.netPnl / tradesTaken, 2) : 0

    return {
      variantId: variant.id,
      name: variant.name,
      description: variant.description,
      tradesTaken,
      skippedCount,
      winCount: stats.wins,
      lossCount: stats.losses,
      winRatePct,
      netPnl: stats.netPnl,
      grossProfit: stats.grossProfit,
      grossLoss: stats.grossLoss,
      avgWin,
      avgLoss,
      profitFactor,
      expectancyPerTrade,
      maxDrawdown: stats.maxDrawdown,
      pnlDeltaVsBaseline: 0,
    }
  }

  private findLastCandleBefore(candles: readonly ForensicCandle[], timestampMs: number): ForensicCandle | undefined {
    const eligible = candles.filter((c) => c.candleTimeMs <= timestampMs)
    return eligible.length > 0 ? eligible[eligible.length - 1] : undefined
  }

  private groupCandlesByToken(candles: readonly ForensicCandle[]): Map<number, ForensicCandle[]> {
    return candles.reduce((acc, c) => {
      const existing = acc.get(c.instrumentToken) ?? []
      return acc.set(c.instrumentToken, [...existing, c])
    }, new Map<number, ForensicCandle[]>())
  }

  private groupCandlesBySymbol(candles: readonly ForensicCandle[]): Map<string, ForensicCandle[]> {
    return candles.reduce((acc, c) => {
      const key = c.symbol.toUpperCase()
      const existing = acc.get(key) ?? []
      return acc.set(key, [...existing, c])
    }, new Map<string, ForensicCandle[]>())
  }
}
