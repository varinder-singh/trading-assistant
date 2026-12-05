import { computePctChange, parseIstTimestampMs, roundTo } from './math.js'
import type {
  ArchivedTradeRecord,
  ForensicCandle,
  ProfitRatchetRule,
  StrategyTradeSimulation,
  StrategyVariantConfig,
  StrategyVariantSummary,
} from './types.js'

const BASELINE_RATCHET_TIERS: readonly ProfitRatchetRule[] = [
  { minPeakGainPct: 0.2, lockPeakGainRatio: 0.8 },
  { minPeakGainPct: 0.14, lockPeakGainRatio: 0.7 },
  { minPeakGainPct: 0.09, lockPeakGainRatio: 0.55 },
  { minPeakGainPct: 0.05, lockPeakGainRatio: 0.2 },
]

const WIDER_RATCHET_TIERS: readonly ProfitRatchetRule[] = [
  { minPeakGainPct: 0.35, lockPeakGainRatio: 0.75 },
  { minPeakGainPct: 0.26, lockPeakGainRatio: 0.65 },
  { minPeakGainPct: 0.18, lockPeakGainRatio: 0.5 },
  { minPeakGainPct: 0.12, lockPeakGainRatio: 0.25 },
]

export const DEFAULT_STRATEGY_VARIANTS: readonly StrategyVariantConfig[] = [
  {
    id: 'BASELINE_LIVE',
    name: 'Baseline Live (Current)',
    description: '+5/+9/+14/+20 ratchet, -20% SL, 60m stagnation, RSI 25/75, no underlying SL',
    ratchetTiers: BASELINE_RATCHET_TIERS,
    hardStopLossPct: 0.2,
    stagnationCutoffMins: 60,
    stagnationMinGainPct: 0.04,
    useUnderlyingInvalidation: false,
    minRsiForPut: 25,
    maxRsiForCall: 75,
    requireBenchmarkAlignment: false,
    minBenchmarkMovePct: 0.2,
  },
  {
    id: 'WIDER_RATCHET',
    name: 'Wider Ratchet (+12% Arm)',
    description: '+12/+18/+26/+35 ratchet locking 25%/50%/65%/75% of peak gain',
    ratchetTiers: WIDER_RATCHET_TIERS,
    hardStopLossPct: 0.2,
    stagnationCutoffMins: 60,
    stagnationMinGainPct: 0.04,
    useUnderlyingInvalidation: false,
    minRsiForPut: 25,
    maxRsiForCall: 75,
    requireBenchmarkAlignment: false,
    minBenchmarkMovePct: 0.2,
  },
  {
    id: 'UNDERLYING_SL_GUARD',
    name: 'Underlying Structural SL',
    description: 'Baseline rules plus immediate exit when underlying spot breaks decision stopLoss',
    ratchetTiers: BASELINE_RATCHET_TIERS,
    hardStopLossPct: 0.2,
    stagnationCutoffMins: 60,
    stagnationMinGainPct: 0.04,
    useUnderlyingInvalidation: true,
    minRsiForPut: 25,
    maxRsiForCall: 75,
    requireBenchmarkAlignment: false,
    minBenchmarkMovePct: 0.2,
  },
  {
    id: 'STAGNATION_30M',
    name: '30m Stagnation Cutoff',
    description: 'Exit flat/underperforming options (< +4%) after 30 minutes to curb theta decay',
    ratchetTiers: BASELINE_RATCHET_TIERS,
    hardStopLossPct: 0.2,
    stagnationCutoffMins: 30,
    stagnationMinGainPct: 0.04,
    useUnderlyingInvalidation: false,
    minRsiForPut: 25,
    maxRsiForCall: 75,
    requireBenchmarkAlignment: false,
    minBenchmarkMovePct: 0.2,
  },
  {
    id: 'STRICT_RSI_35_65',
    name: 'Strict RSI (35/65)',
    description: 'Block oversold PE (<35) and overbought CE (>65) exhaustion entries',
    ratchetTiers: BASELINE_RATCHET_TIERS,
    hardStopLossPct: 0.2,
    stagnationCutoffMins: 60,
    stagnationMinGainPct: 0.04,
    useUnderlyingInvalidation: false,
    minRsiForPut: 35,
    maxRsiForCall: 65,
    requireBenchmarkAlignment: false,
    minBenchmarkMovePct: 0.2,
  },
  {
    id: 'BENCHMARK_ALIGNED',
    name: 'NIFTY Aligned Only',
    description: 'Block PE when NIFTY is up >+0.20% from open and CE when down <-0.20%',
    ratchetTiers: BASELINE_RATCHET_TIERS,
    hardStopLossPct: 0.2,
    stagnationCutoffMins: 60,
    stagnationMinGainPct: 0.04,
    useUnderlyingInvalidation: false,
    minRsiForPut: 25,
    maxRsiForCall: 75,
    requireBenchmarkAlignment: true,
    minBenchmarkMovePct: 0.2,
  },
  {
    id: 'COMBINED_DISCIPLINED',
    name: 'Combined Disciplined',
    description: 'Wider ratchet + underlying SL + 30m stagnation + RSI 32/68 + NIFTY alignment',
    ratchetTiers: WIDER_RATCHET_TIERS,
    hardStopLossPct: 0.2,
    stagnationCutoffMins: 30,
    stagnationMinGainPct: 0.04,
    useUnderlyingInvalidation: true,
    minRsiForPut: 32,
    maxRsiForCall: 68,
    requireBenchmarkAlignment: true,
    minBenchmarkMovePct: 0.2,
  },
]

interface SimulationBarState {
  readonly peakPrice: number
  readonly currentStopLoss: number
  readonly exitPrice: number | null
  readonly exitTimeMs: number | null
  readonly exitReason: string | null
}

/**
 * Deterministically simulates candidate entry and exit strategy variants over archived
 * 1-minute Zerodha candles to quantify win rate, expectancy, drawdown, and PnL edge.
 */
export class StrategyBacktestRunner {
  public evaluateVariants(
    trades: readonly ArchivedTradeRecord[],
    candles: readonly ForensicCandle[],
    variants: readonly StrategyVariantConfig[] = DEFAULT_STRATEGY_VARIANTS
  ): StrategyVariantSummary[] {
    const candlesByToken = this.groupCandlesByToken(candles)
    const candlesBySymbol = this.groupCandlesBySymbol(candles)
    const rawSummaries = variants.map((variant) =>
      this.evaluateSingleVariant(variant, trades, candlesByToken, candlesBySymbol)
    )
    const baselinePnl = rawSummaries[0]?.netPnl ?? 0
    return rawSummaries.map((summary) => ({
      ...summary,
      pnlDeltaVsBaseline: roundTo(summary.netPnl - baselinePnl, 2),
    }))
  }

  public simulateTradeForVariant(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    candlesByToken: ReadonlyMap<number, readonly ForensicCandle[]>,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): StrategyTradeSimulation {
    const skipReason = this.checkEntryFilter(trade, variant, candlesBySymbol)
    if (skipReason) return this.buildSkippedSimulation(trade, skipReason)

    const optionCandles = this.resolveOptionStream(trade, candlesByToken, candlesBySymbol)
    if (optionCandles.length === 0) return this.buildFallbackSimulation(trade)

    const underlyingSlTime = this.resolveUnderlyingSlCrossTime(trade, variant, candlesBySymbol)
    const finalState = this.stepCandles(trade, variant, optionCandles, underlyingSlTime)
    return this.buildCompletedSimulation(trade, optionCandles, finalState)
  }

  private evaluateSingleVariant(
    variant: StrategyVariantConfig,
    trades: readonly ArchivedTradeRecord[],
    candlesByToken: ReadonlyMap<number, readonly ForensicCandle[]>,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): StrategyVariantSummary {
    const sims = trades.map((trade) => this.simulateTradeForVariant(trade, variant, candlesByToken, candlesBySymbol))
    const takenSims = sims.filter((sim) => sim.taken)
    const stats = this.aggregateStats(takenSims)
    return this.toVariantSummary(variant, takenSims.length, sims.length - takenSims.length, stats)
  }

  private checkEntryFilter(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    candlesBySymbol: ReadonlyMap<string, readonly ForensicCandle[]>
  ): string | null {
    const rsiReason = this.checkRsiBounds(trade, variant)
    if (rsiReason) return rsiReason
    if (!variant.requireBenchmarkAlignment) return null
    return this.checkBenchmarkFilter(trade, variant, candlesBySymbol)
  }

  private checkRsiBounds(trade: ArchivedTradeRecord, variant: StrategyVariantConfig): string | null {
    if (trade.rsi15m === null) return null
    const isPut = trade.setup === 'BUY_PE' || trade.symbol.endsWith('PE')
    if (isPut && trade.rsi15m < variant.minRsiForPut) return `RSI_${trade.rsi15m}_BELOW_${variant.minRsiForPut}`
    if (!isPut && trade.rsi15m > variant.maxRsiForCall) return `RSI_${trade.rsi15m}_ABOVE_${variant.maxRsiForCall}`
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
    const movePct = computePctChange(currentBar.close, dayOpen)
    const isPut = trade.setup === 'BUY_PE' || trade.symbol.endsWith('PE')
    if (isPut && movePct > variant.minBenchmarkMovePct) return `NIFTY_BULLISH_+${movePct}%`
    if (!isPut && movePct < -variant.minBenchmarkMovePct) return `NIFTY_BEARISH_${movePct}%`
    return null
  }

  private resolveOptionStream(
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
    const isPut = trade.setup === 'BUY_PE' || trade.symbol.endsWith('PE')
    const cross = stream.find((c) => (isPut ? c.high >= trade.underlyingStopLoss! : c.low <= trade.underlyingStopLoss!))
    return cross?.candleTimeMs ?? null
  }

  private stepCandles(
    trade: ArchivedTradeRecord,
    variant: StrategyVariantConfig,
    optionCandles: readonly ForensicCandle[],
    underlyingSlTimeMs: number | null
  ): SimulationBarState {
    const initial: SimulationBarState = {
      peakPrice: trade.entryPrice,
      currentStopLoss: roundTo(trade.entryPrice * (1 - variant.hardStopLossPct), 2),
      exitPrice: null,
      exitTimeMs: null,
      exitReason: null,
    }
    return optionCandles.reduce(
      (state, candle) => this.advanceBar(state, candle, trade, variant, underlyingSlTimeMs),
      initial
    )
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

    const nextPeak = Math.max(state.peakPrice, candle.high)
    const nextSl = this.computeUpdatedStop(state.currentStopLoss, trade.entryPrice, nextPeak, variant.ratchetTiers)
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
    const gainFraction = (candle.close - trade.entryPrice) / trade.entryPrice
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

  private computeUpdatedStop(
    currentSl: number,
    entryPrice: number,
    peakPrice: number,
    tiers: readonly ProfitRatchetRule[]
  ): number {
    const peakGain = peakPrice - entryPrice
    if (peakGain <= 0 || entryPrice <= 0) return currentSl
    const matched = tiers.find((tier) => peakGain / entryPrice >= tier.minPeakGainPct)
    if (!matched) return currentSl
    const ratcheted = roundTo(entryPrice + peakGain * matched.lockPeakGainRatio, 2)
    return Math.max(currentSl, ratcheted)
  }

  private buildCompletedSimulation(
    trade: ArchivedTradeRecord,
    optionCandles: readonly ForensicCandle[],
    finalState: SimulationBarState
  ): StrategyTradeSimulation {
    const lastBar = optionCandles[optionCandles.length - 1]!
    const exitPrice = finalState.exitPrice ?? lastBar.close
    const exitTimeMs = finalState.exitTimeMs ?? lastBar.candleTimeMs
    const exitReason = finalState.exitReason ?? 'EOD_CLOSE'
    const simulatedPnl = roundTo((exitPrice - trade.entryPrice) * trade.quantity, 2)

    return {
      tradeId: trade.id,
      symbol: trade.symbol,
      taken: true,
      skipReason: null,
      simulatedExitPrice: exitPrice,
      simulatedExitReason: exitReason,
      simulatedPnl,
      simulatedPnlPct: computePctChange(exitPrice, trade.entryPrice),
      holdMins: roundTo(Math.max(0, (exitTimeMs - trade.openedAtMs) / 60_000), 1),
    }
  }

  private buildSkippedSimulation(trade: ArchivedTradeRecord, skipReason: string): StrategyTradeSimulation {
    return {
      tradeId: trade.id,
      symbol: trade.symbol,
      taken: false,
      skipReason,
      simulatedExitPrice: 0,
      simulatedExitReason: skipReason,
      simulatedPnl: 0,
      simulatedPnlPct: 0,
      holdMins: 0,
    }
  }

  private buildFallbackSimulation(trade: ArchivedTradeRecord): StrategyTradeSimulation {
    return {
      tradeId: trade.id,
      symbol: trade.symbol,
      taken: true,
      skipReason: null,
      simulatedExitPrice: trade.exitPrice,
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
    const netPnl = roundTo(grossProfit - grossLoss, 2)
    const maxDrawdown = this.computeMaxDrawdown(takenSims)
    return { wins: wins.length, losses: losses.length, grossProfit, grossLoss, netPnl, maxDrawdown }
  }

  private computeMaxDrawdown(takenSims: readonly StrategyTradeSimulation[]): number {
    const initial = { equity: 0, peak: 0, maxDd: 0 }
    const result = takenSims.reduce((acc, sim) => {
      const nextEq = acc.equity + sim.simulatedPnl
      const nextPeak = Math.max(acc.peak, nextEq)
      const nextDd = Math.max(acc.maxDd, nextPeak - nextEq)
      return { equity: nextEq, peak: nextPeak, maxDd: nextDd }
    }, initial)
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
