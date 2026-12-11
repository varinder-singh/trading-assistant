import type { AISentimentResponse } from '../../types.js'
import { MarketRegistry } from '../../../markets/registry.js'
import type { IMarketSession, MarketId } from '../../../markets/types.js'
import { PeerCredenceRegistry } from '../core/contracts.js'
import { downsampleNumbers, toTimeframeSlice } from '../core/mediator.js'
import { evaluateArmCOption1Blocks, extractWaveBundleFromInput } from '../core/wave-guardrails.js'
import {
  auditEntryStructureProximity,
  isTrappedAboveSupport,
  isTrappedUnderResistance,
  parseSessionMinuteOfDay,
  resolveIstMinuteOfDay,
} from '../core/structure-entry-audit.js'
import type { AgentMessage, CitedIndicatorMap, ConflictMatrix } from '../core/types.js'
import type { Wave2CandidatePayload } from '../../../types/analysis.js'
import {
  DEFAULT_CASH_EQUITY_POLICY,
  type CashEquityAction,
  type CashEquityPolicyConfig,
  type CashEquityPreFlightGates,
  type EquityBenchmarkReport,
  type EquityBenchmarkSlice,
  type EquityHoldingMode,
  type EquityMicrostructureSnapshot,
  type EquityStructureReport,
  type EquityStructureSlice,
} from './types.js'

type RawRecord = Record<string, unknown>

function asRecord(value: unknown): RawRecord {
  return value && typeof value === 'object' ? (value as RawRecord) : {}
}

/**
 * Resolves exchange session rules (timezone, closing bell, intraday cutoffs) dynamically
 * from marketId so NSE and US Alpaca equity evaluations share one market-agnostic pipeline.
 */
export function resolveEquityMarketSession(input: RawRecord): IMarketSession {
  const explicitId = typeof input.marketId === 'string' ? (input.marketId as MarketId) : undefined
  return (explicitId ? MarketRegistry.get(explicitId) : undefined) ?? MarketRegistry.getActiveMarket()
}

/**
 * Maps market-specific account modes (MIS/CNC vs MARGIN/CASH) uniformly onto cash equity
 * rules so intraday leverage and overnight shortability constraints stay broker-accurate.
 */
export function resolveEquityHoldingMode(input: RawRecord, marketId: MarketId): EquityHoldingMode {
  const prefs = asRecord(input.userPreferences)
  const rawMode = input.holdingMode ?? prefs.equityHoldingMode
  if (rawMode === 'MIS' || rawMode === 'CNC' || rawMode === 'MARGIN' || rawMode === 'CASH') {
    return rawMode
  }
  return marketId === 'NSE' ? 'MIS' : 'MARGIN'
}

/**
 * Enforces deterministic cash equity safeguards (shortability, market VIX regime, closing
 * cutoffs, R:R floor) before any spot BUY/SELL verdict reaches order execution.
 */
export class CashEquityVerifier {
  public readonly credence = new PeerCredenceRegistry({
    EquityStructureAgent: 1.0,
    EquityBenchmarkAgent: 0.9,
  })

  public verifyTaskModelInputScope(structure: EquityStructureSlice): { valid: boolean; reason?: string } {
    if (structure.tf15m.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 15m stock price missing or non-positive' }
    }
    if (structure.tf1h.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 1h timeframe missing' }
    }
    return { valid: true }
  }

  public verifySelfModelOutput(params: {
    bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
    reason: string
    citedIndicators?: CitedIndicatorMap | undefined
    structure: EquityStructureSlice
  }): { valid: boolean; discrepancies: string[] } {
    const discrepancies = [
      ...this.checkReasoningActionConsistency(params.bias, params.reason),
      ...this.validateCitations(params.citedIndicators, params.structure),
    ]
    return { valid: discrepancies.length === 0, discrepancies }
  }

  public updatePeerCredence(agentName: string, citationAccurate: boolean): number {
    return citationAccurate ? this.credence.rewardPeer(agentName) : this.credence.penalizePeer(agentName)
  }

  private checkReasoningActionConsistency(bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL', reason: string): string[] {
    const lower = (reason || '').toLowerCase()
    if (bias === 'BULLISH' && (lower.includes('strictly bearish') || lower.includes('sell_equity only'))) {
      return ['SELF_MODEL_MISMATCH: Declared BULLISH bias conflicts with bearish/short reasoning']
    }
    if (bias === 'BEARISH' && (lower.includes('strictly bullish') || lower.includes('buy_equity only'))) {
      return ['SELF_MODEL_MISMATCH: Declared BEARISH bias conflicts with bullish/long reasoning']
    }
    return []
  }

  private validateCitations(cited: CitedIndicatorMap | undefined, structure: EquityStructureSlice): string[] {
    if (!cited) return []
    const checks: (string | null)[] = [
      cited.rsi14 !== undefined && Math.abs(cited.rsi14 - structure.tf15m.rsi14) > 3.0
        ? `CITATION_MISMATCH: Cited rsi14 (${cited.rsi14}) differs from 15m ground truth (${structure.tf15m.rsi14})`
        : null,
      cited.vwap !== undefined && Math.abs(cited.vwap - structure.tf15m.vwap) > structure.tf15m.price * 0.005
        ? `CITATION_MISMATCH: Cited vwap (${cited.vwap}) differs from 15m ground truth (${structure.tf15m.vwap})`
        : null,
    ]
    return checks.filter((item): item is string => item !== null)
  }
}

/**
 * Scopes raw cash-stock market state into lean specialist slices without options-chain data,
 * keeping cash equity analysis token-efficient and isolated from derivatives contamination.
 */
export class CashEquityBlackboardScoper {
  constructor(private readonly policy: CashEquityPolicyConfig = DEFAULT_CASH_EQUITY_POLICY) {}

  /**
   * Computes deterministic market-level vetoes (India VIX >= 28 or CBOE VIX >= 35,
   * shortability rules, intraday cutoff) before spending LLM tokens on equity specialists.
   */
  public computePreFlightGates(input: RawRecord): CashEquityPreFlightGates {
    const market = resolveEquityMarketSession(input)
    const vix = asRecord(input.vix)
    const volConfig = market.config.volatilityBenchmark
    const vixCurrent = Number(vix.current ?? volConfig.baseline)

    if (vixCurrent > volConfig.circuitBreakerThreshold) {
      const vixReason = `${volConfig.name} (${vixCurrent.toFixed(2)}) exceeds ${market.id} circuit breaker (${volConfig.circuitBreakerThreshold})`
      return Object.freeze({
        isBlocked: true,
        blockReasons: [vixReason],
        allowedActions: Object.freeze(['NONE' as const]),
        longGate: Object.freeze({ permitted: false, reason: vixReason }),
        shortGate: Object.freeze({ permitted: false, reason: vixReason }),
        cautionNotes: [],
      })
    }

    const metrics = this.extractGateMetrics(input, market.id)
    const blocks = this.evaluateDirectionalBlocks(metrics)
    const waveBundle = extractWaveBundleFromInput(input)
    const triggerMode = input.triggerMode === 'WAVE2_PULLBACK' ? 'WAVE2_PULLBACK' : 'BREAKOUT'
    const sessionTime = typeof input.time === 'string' ? input.time : market.formatLocalTime()
    const armC = waveBundle
      ? evaluateArmCOption1Blocks(waveBundle, {
          triggerMode,
          sessionTime,
          allowMorningWave2Counter60Advisory: true,
        })
      : null

    const longBlocks = [...blocks.longBlocks, ...(armC?.blockLongReasons ?? [])]
    const shortBlocks = [...blocks.shortBlocks, ...(armC?.blockShortReasons ?? [])]
    const allowLong = longBlocks.length === 0
    const allowShort = shortBlocks.length === 0
    const allowedActions: readonly CashEquityAction[] = Object.freeze([
      ...(allowLong ? (['BUY_EQUITY'] as const) : []),
      ...(allowShort ? (['SELL_EQUITY'] as const) : []),
      'NONE' as const,
    ])

    const cautionNotes = Object.freeze([
      ...(vixCurrent >= volConfig.elevatedThreshold
        ? [`${volConfig.name} (${vixCurrent.toFixed(2)}) is elevated; tighten equity sizing`]
        : []),
      ...(armC?.advisoryNotes ?? []),
    ])

    return Object.freeze({
      isBlocked: allowedActions.length === 1 && allowedActions[0] === 'NONE',
      blockReasons: Object.freeze([...longBlocks, ...shortBlocks]),
      allowedActions,
      longGate: Object.freeze({
        permitted: allowLong,
        reason: allowLong ? null : longBlocks.join('; '),
      }),
      shortGate: Object.freeze({
        permitted: allowShort,
        reason: allowShort ? null : shortBlocks.join('; '),
      }),
      cautionNotes,
    })
  }

  public buildStructureSlice(input: RawRecord): EquityStructureSlice {
    const market = resolveEquityMarketSession(input)
    const sessionTime = typeof input.time === 'string' ? input.time : market.formatLocalTime()
    const tf15m = toTimeframeSlice(asRecord(input.tf15m), '15m')
    const dailyContext = this.buildDailyContext(input.dailyContext)
    const microstructure = this.buildMicrostructure(input, tf15m.price, tf15m.vwap)
    const liveTrigger = this.buildLiveTrigger(input.liveContext, tf15m.price)
    const waveBundle = extractWaveBundleFromInput(input) ?? undefined
    const triggerMode: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined =
      input.triggerMode === 'WAVE2_PULLBACK'
        ? 'WAVE2_PULLBACK'
        : input.triggerMode === 'BREAKOUT'
          ? 'BREAKOUT'
          : undefined
    const wave2Context =
      input.wave2Context && typeof input.wave2Context === 'object'
        ? (input.wave2Context as Wave2CandidatePayload)
        : undefined

    return Object.freeze({
      symbol: String(input.symbol || 'UNKNOWN'),
      marketId: market.id,
      currency: market.currency,
      mode: String(input.mode || 'intraday'),
      sessionTime,
      tf1h: toTimeframeSlice(asRecord(input.tf1h), '1h'),
      tf30m: toTimeframeSlice(asRecord(input.tf30m || input.tf15m), '30m'),
      tf15m,
      tf5m: toTimeframeSlice(asRecord(input.tf5m || input.tf15m), '5m'),
      dailyContext,
      microstructure,
      ...(waveBundle ? { waveBundle } : {}),
      ...(triggerMode ? { triggerMode } : {}),
      ...(wave2Context ? { wave2Context } : {}),
      ...(liveTrigger ? { liveTrigger } : {}),
      omittedContextManifest: Object.freeze([
        'raw_ohlcv_candles_stripped (use timeframe indicators)',
        'swing_points_truncated_to_10 (use inspectEquitySwingsAndVwap tool)',
        'derivatives_chain_excluded (cash equity segment)',
      ]),
    })
  }

  public buildBenchmarkSlice(input: RawRecord): EquityBenchmarkSlice {
    const market = resolveEquityMarketSession(input)
    const volConfig = market.config.volatilityBenchmark
    const vix = asRecord(input.vix)
    const benchmark = this.extractBenchmarkObject(input)
    const sentiment = input.sentiment as AISentimentResponse | undefined
    const defaultSentiment: AISentimentResponse = { sentiment: 'neutral', confidence: 0.5, reason: 'No headlines' }

    return Object.freeze({
      symbol: String(input.symbol || 'UNKNOWN'),
      marketId: market.id,
      sessionTime: typeof input.time === 'string' ? input.time : market.formatLocalTime(),
      ...(benchmark ? { benchmark } : {}),
      volatility: Object.freeze({
        symbol: volConfig.symbol,
        name: volConfig.name,
        current: Number(vix.current ?? volConfig.baseline),
        change: Number(vix.change ?? 0),
        sentiment: String(vix.sentiment || 'normal'),
        elevatedThreshold: volConfig.elevatedThreshold,
        circuitBreakerThreshold: volConfig.circuitBreakerThreshold,
      }),
      newsSentiment: sentiment || defaultSentiment,
      omittedContextManifest: Object.freeze(['stock_chart_isolated (handled by EquityStructureAgent)']),
    })
  }

  /**
   * Detects directional disagreement between Structure and Benchmark specialists so conflicting
   * stock setups are escalated to the Dialectic Council rather than averaged blindly.
   */
  public computeConflictMatrix(params: {
    structureEnvelope?: AgentMessage<EquityStructureReport> | undefined
    benchmarkEnvelope?: AgentMessage<EquityBenchmarkReport> | undefined
    verifier: CashEquityVerifier
  }): ConflictMatrix {
    const { structureEnvelope, benchmarkEnvelope, verifier } = params
    const missingPerspectives = [
      ...(!structureEnvelope || structureEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [EquityStructureAgent] degraded — flag coverage gap']
        : []),
      ...(!benchmarkEnvelope || benchmarkEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [EquityBenchmarkAgent] degraded — flag coverage gap']
        : []),
    ]

    const entries = [
      structureEnvelope
        ? {
            name: 'EquityStructureAgent',
            bias: structureEnvelope.handoff.claim.bias,
            conf: structureEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('EquityStructureAgent'),
          }
        : null,
      benchmarkEnvelope
        ? {
            name: 'EquityBenchmarkAgent',
            bias: benchmarkEnvelope.handoff.claim.bias,
            conf: benchmarkEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('EquityBenchmarkAgent'),
          }
        : null,
    ].filter((e): e is NonNullable<typeof e> => e !== null)

    const sBias = structureEnvelope?.handoff.claim.bias
    const bBias = benchmarkEnvelope?.handoff.claim.bias
    const oppositeBias =
      sBias !== undefined && bBias !== undefined && sBias !== 'NEUTRAL' && bBias !== 'NEUTRAL' && sBias !== bBias
    const benchmarkVeto = Boolean(benchmarkEnvelope?.handoff.claim.vetoRecommended)
    const hasDirectConflict = oppositeBias || benchmarkVeto

    const conflicts = [
      ...(oppositeBias ? [`Structure (${sBias}) opposes Benchmark (${bBias})`] : []),
      ...(benchmarkVeto
        ? [`EquityBenchmarkAgent recommended VETO: ${benchmarkEnvelope?.handoff.claim.reason ?? ''}`]
        : []),
    ]

    const weightedBullishScore = entries
      .filter((e) => e.bias === 'BULLISH')
      .reduce((sum, e) => sum + (e.conf / 100) * e.weight, 0)
    const weightedBearishScore = entries
      .filter((e) => e.bias === 'BEARISH')
      .reduce((sum, e) => sum + (e.conf / 100) * e.weight, 0)

    const highestEntry =
      entries.length > 0
        ? entries.reduce((best, curr) => (curr.conf * curr.weight > best.conf * best.weight ? curr : best))
        : { name: 'None' }

    const unanimousDirection = !hasDirectConflict && (sBias === 'BULLISH' || sBias === 'BEARISH') ? sBias : 'NONE'

    return Object.freeze({
      unanimousDirection,
      hasDirectConflict,
      conflicts: Object.freeze(conflicts),
      missingPerspectives: Object.freeze(missingPerspectives),
      weightedBullishScore: Number(weightedBullishScore.toFixed(3)),
      weightedBearishScore: Number(weightedBearishScore.toFixed(3)),
      highestConvictionAgent: highestEntry.name,
    })
  }

  private extractGateMetrics(input: RawRecord, marketId: MarketId) {
    const tf15m = asRecord(input.tf15m)
    const tf5m = asRecord(input.tf5m)
    const micro = asRecord(input.microstructure)
    const bench = this.extractBenchmarkObject(input)
    const holdingMode = resolveEquityHoldingMode(input, marketId)
    const shortable = input.shortable === false ? false : true
    const price = Number(tf15m.price ?? 0)
    const vwap = Number(tf15m.vwap ?? 0)
    const structureAudit = auditEntryStructureProximity({
      price,
      support: Number(tf15m.support ?? 0),
      resistance: Number(tf15m.resistance ?? 0),
      vwap,
      atr14: Number(tf15m.atr14 ?? 0),
      dayHigh: Number(micro.dayHigh ?? input.dayHigh ?? 0),
      dayLow: Number(micro.dayLow ?? input.dayLow ?? 0),
    })
    const sessionMinuteIst =
      marketId === 'NSE'
        ? (parseSessionMinuteOfDay(input.time as string | Date | number | undefined) ?? resolveIstMinuteOfDay())
        : null

    return {
      marketId,
      holdingMode,
      shortable,
      price,
      vwap,
      trend15m: String(tf15m.trend ?? '').toUpperCase(),
      structureAudit,
      sessionMinuteIst,
      rsi15m: Number(tf15m.rsi ?? tf15m.rsi14 ?? 50),
      rsi5m: Number(tf5m.rsi ?? tf5m.rsi14 ?? 50),
      benchmarkSymbol: bench?.symbol ?? 'BENCHMARK',
      benchmarkTrend: (bench?.trend15m ?? '').toUpperCase(),
      benchmarkChangePct: Number(bench?.changePct ?? 0),
    }
  }

  private evaluateDirectionalBlocks(metrics: ReturnType<typeof this.extractGateMetrics>) {
    const benchmarkBlocksLong =
      metrics.benchmarkTrend.includes('BEAR') || metrics.benchmarkChangePct < -this.policy.minBenchmarkMovePct
    const benchmarkBlocksShort =
      metrics.benchmarkTrend.includes('BULL') || metrics.benchmarkChangePct > this.policy.minBenchmarkMovePct
    const rsiBlocksLong = metrics.rsi15m > this.policy.maxRsi15mForLong || metrics.rsi5m > this.policy.maxRsi5mForLong
    const rsiBlocksShort =
      metrics.rsi15m < this.policy.minRsi15mForShort || metrics.rsi5m < this.policy.minRsi5mForShort
    const resistanceTrapBlocksLong = isTrappedUnderResistance(metrics.structureAudit)
    const supportTrapBlocksShort = isTrappedAboveSupport(metrics.structureAudit)

    const isStockBullishAboveVwap =
      (metrics.trend15m.includes('BULL') || metrics.trend15m.includes('UP')) &&
      (metrics.vwap <= 0 || metrics.price >= metrics.vwap)
    const isStockBearishBelowVwap =
      (metrics.trend15m.includes('BEAR') || metrics.trend15m.includes('DOWN')) &&
      (metrics.vwap <= 0 || metrics.price <= metrics.vwap)
    const counterTrendShortBlocked =
      isStockBullishAboveVwap &&
      !benchmarkBlocksLong &&
      (rsiBlocksLong || resistanceTrapBlocksLong || metrics.rsi15m >= 70)
    const counterTrendLongBlocked =
      isStockBearishBelowVwap &&
      !benchmarkBlocksShort &&
      (rsiBlocksShort || supportTrapBlocksShort || metrics.rsi15m <= 30)

    const isNseCnc = metrics.marketId === 'NSE' && metrics.holdingMode === 'CNC'
    const btstWindowBlocked =
      isNseCnc &&
      metrics.sessionMinuteIst !== null &&
      (metrics.sessionMinuteIst < this.policy.btstEntryStartMinuteIst ||
        metrics.sessionMinuteIst > this.policy.btstEntryEndMinuteIst)
    const btstDayRangeBlocked =
      isNseCnc &&
      metrics.structureAudit.dayRangePosition !== null &&
      metrics.structureAudit.dayRangePosition < this.policy.btstMinDayRangePosition
    const btstBelowVwapBlocked = isNseCnc && metrics.price > 0 && metrics.vwap > 0 && metrics.price < metrics.vwap

    const cncShortBlocked = isNseCnc
    const cashAccountShortBlocked = metrics.marketId !== 'NSE' && metrics.holdingMode === 'CASH'
    const nonShortableBlocked = !metrics.shortable

    const longBlocks = [
      ...(benchmarkBlocksLong
        ? [
            `Benchmark (${metrics.benchmarkSymbol}) is ${metrics.benchmarkTrend} (${metrics.benchmarkChangePct >= 0 ? '+' : ''}${metrics.benchmarkChangePct.toFixed(2)}%); buying equities against downtrend is blocked.`,
          ]
        : []),
      ...(rsiBlocksLong
        ? [
            `Exhaustion guard: 15m RSI (${metrics.rsi15m.toFixed(1)}) / 5m RSI (${metrics.rsi5m.toFixed(1)}) overextended for longs.`,
          ]
        : []),
      ...(resistanceTrapBlocksLong
        ? [
            `Structure trap guard: spot is pinned inside <0.25% overhead resistance or overextended at Day-0 high for longs.`,
          ]
        : []),
      ...(counterTrendLongBlocked
        ? [
            `Counter-trend flip guard: stock 15m trend is bearish below VWAP with exhausted/support-blocked shorts; fading with BUY_EQUITY is blocked — abstain instead.`,
          ]
        : []),
      ...(btstWindowBlocked ? [`BTST CNC entries are restricted to the 14:15-15:15 IST closing-strength window.`] : []),
      ...(btstDayRangeBlocked
        ? [
            `BTST CNC closing-strength guard: dayRangePosition (${(metrics.structureAudit.dayRangePosition ?? 0).toFixed(2)}) is below 0.75.`,
          ]
        : []),
      ...(btstBelowVwapBlocked
        ? [`BTST CNC closing-strength guard: price (${metrics.price}) must close above VWAP (${metrics.vwap}).`]
        : []),
    ]

    const shortBlocks = [
      ...(benchmarkBlocksShort
        ? [
            `Benchmark (${metrics.benchmarkSymbol}) is ${metrics.benchmarkTrend} (${metrics.benchmarkChangePct >= 0 ? '+' : ''}${metrics.benchmarkChangePct.toFixed(2)}%); shorting equities against uptrend is blocked.`,
          ]
        : []),
      ...(rsiBlocksShort
        ? [
            `Exhaustion guard: 15m RSI (${metrics.rsi15m.toFixed(1)}) / 5m RSI (${metrics.rsi5m.toFixed(1)}) exhausted for shorts.`,
          ]
        : []),
      ...(supportTrapBlocksShort
        ? [
            `Structure trap guard: spot is pinned inside <0.25% intraday support or overextended at Day-0 low for shorts.`,
          ]
        : []),
      ...(counterTrendShortBlocked
        ? [
            `Counter-trend flip guard: stock 15m trend is bullish above VWAP with overextended/resistance-blocked longs; fading with SELL_EQUITY is blocked — abstain instead.`,
          ]
        : []),
      ...(cncShortBlocked ? ['SEBI prohibits overnight shorting of cash equities in CNC holding mode.'] : []),
      ...(cashAccountShortBlocked ? ['Short selling is prohibited in CASH account mode; requires MARGIN.'] : []),
      ...(nonShortableBlocked ? ['Instrument is marked non-shortable by broker.'] : []),
    ]

    return { longBlocks, shortBlocks }
  }

  private extractBenchmarkObject(input: RawRecord): EquityBenchmarkSlice['benchmark'] {
    const rawBench = input.benchmark ? asRecord(input.benchmark) : null
    if (rawBench && (rawBench.trend15m || rawBench.symbol)) {
      return Object.freeze({
        symbol: String(rawBench.symbol || (input.marketId === 'US_EQUITIES' ? 'SPY' : 'NIFTY')),
        trend15m: String(rawBench.trend15m || 'SIDEWAYS'),
        rsi15m: Number(rawBench.rsi15m ?? 50),
        ...(rawBench.changePct !== undefined ? { changePct: Number(rawBench.changePct) } : {}),
        relativeStrength: rawBench.relativeStrength !== undefined ? Number(rawBench.relativeStrength) : undefined,
      })
    }
    const niftyCtx = input.niftyContext ? asRecord(input.niftyContext) : null
    if (!niftyCtx) return undefined
    return Object.freeze({
      symbol: 'NIFTY',
      trend15m: String(niftyCtx.trend || 'SIDEWAYS'),
      rsi15m: Number(niftyCtx.rsi ?? 50),
      relativeStrength: input.relativeStrengthVsNifty !== undefined ? Number(input.relativeStrengthVsNifty) : undefined,
    })
  }

  private buildDailyContext(rawDailyContext: unknown): EquityStructureSlice['dailyContext'] {
    if (!rawDailyContext || typeof rawDailyContext !== 'object') return null
    const dc = asRecord(rawDailyContext)
    return Object.freeze({
      atr14: Number(dc.atr14 || 20),
      pdh: Number(dc.pdh || 0),
      pdl: Number(dc.pdl || 0),
      pdc: Number(dc.pdc || 0),
      pdr: Number(dc.pdr || 0),
      isCompression: Boolean(dc.isCompression),
    })
  }

  private buildMicrostructure(
    input: RawRecord,
    fallbackPrice: number,
    fallbackVwap: number
  ): EquityMicrostructureSnapshot {
    const micro = asRecord(input.microstructure)
    const bucketsRaw = micro.minuteBuckets ?? input.minuteBuckets
    const minuteBuckets = Array.isArray(bucketsRaw) ? bucketsRaw.map(Number) : []
    return Object.freeze({
      atp: Number(micro.atp ?? input.atp ?? fallbackVwap ?? fallbackPrice ?? 0),
      changePct: Number(micro.changePct ?? input.changePct ?? 0),
      volumeSurgeRatio: Number(micro.volumeSurgeRatio ?? input.volumeSurgeRatio ?? 1.0),
      obi: Number(micro.obi ?? input.obi ?? 0),
      minuteBuckets: Object.freeze(minuteBuckets),
      dayHigh: micro.dayHigh !== undefined ? Number(micro.dayHigh) : undefined,
      dayLow: micro.dayLow !== undefined ? Number(micro.dayLow) : undefined,
    })
  }

  private buildLiveTrigger(rawLiveContext: unknown, fallbackPrice: number): EquityStructureSlice['liveTrigger'] {
    if (!rawLiveContext || typeof rawLiveContext !== 'object') return undefined
    const lc = asRecord(rawLiveContext)
    const tick = asRecord(lc.tick)
    const rawTicks = Array.isArray(lc.recentTicks)
      ? lc.recentTicks.map((t) => Number(typeof t === 'object' && t ? asRecord(t).last_price : t)).filter((n) => n > 0)
      : []
    return Object.freeze({
      reason: String(lc.reason || 'Live Surge'),
      lastPrice: Number(tick.last_price || fallbackPrice || 0),
      downsampledTicks: downsampleNumbers(rawTicks, 15),
    })
  }
}
