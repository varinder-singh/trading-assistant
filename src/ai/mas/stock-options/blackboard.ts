import type { AISentimentResponse, AISuccessResponse } from '../../types.js'
import { parseOptionalPositiveNumber, resolveAssetRiskBudget } from '../../../execution/risk-budget.js'
import { MarketRegistry } from '../../../markets/registry.js'
import type { IMarketSession, MarketId } from '../../../markets/types.js'
import { PeerCredenceRegistry } from '../core/contracts.js'
import { downsampleNumbers, toTimeframeSlice } from '../core/mediator.js'
import { evaluateArmCOption1Blocks, extractWaveBundleFromInput } from '../core/wave-guardrails.js'
import {
  auditEntryStructureProximity,
  isTrappedAboveSupport,
  isTrappedUnderResistance,
} from '../core/structure-entry-audit.js'
import type { AgentMessage, CitedIndicatorMap, ConflictMatrix } from '../core/types.js'
import type { Wave2CandidatePayload } from '../../../types/analysis.js'
import {
  DEFAULT_STOCK_OPTIONS_POLICY,
  type StockOptionAction,
  type StockOptionBenchmarkReport,
  type StockOptionBenchmarkSlice,
  type StockOptionChainReport,
  type StockOptionChainSlice,
  type StockOptionMicrostructureSnapshot,
  type StockOptionStrikeRow,
  type StockOptionStructureReport,
  type StockOptionStructureSlice,
  type StockOptionsBlackboard,
  type StockOptionsPolicyConfig,
  type StockOptionsPreFlightGates,
} from './types.js'

type RawRecord = Record<string, unknown>

function asRecord(value: unknown): RawRecord {
  return value && typeof value === 'object' ? (value as RawRecord) : {}
}

/**
 * Resolves the target exchange session from `marketId` so NSE NFO and US/Alpaca
 * equity options apply their own timezone, closing cutoffs, and VIX circuit breakers.
 */
export function resolveStockOptionMarketSession(input: RawRecord): IMarketSession {
  const explicitId = typeof input.marketId === 'string' ? (input.marketId as MarketId) : undefined
  return (explicitId ? MarketRegistry.get(explicitId) : undefined) ?? MarketRegistry.getActiveMarket()
}

/**
 * Computes bid-ask spread percentage on an option contract so illiquid stock options
 * with destructive entry/exit slippage are rejected before capital is risked.
 */
export function computeBidAskSpreadPct(bid: number, ask: number): number {
  if (bid <= 0 || ask <= 0 || ask < bid) return 0
  return Number((((ask - bid) / ask) * 100).toFixed(2))
}

/**
 * Derives the live exchange strike increment directly from listed strikes rather than
 * hardcoding fixed index steps, with spot-proportional fallbacks when rows are absent.
 */
export function inferStockStrikeStep(rows: readonly StockOptionStrikeRow[], spotPrice: number): number {
  const strikes = [...new Set(rows.map((row) => row.strike).filter((s) => s > 0))].sort((a, b) => a - b)
  const diffs = strikes
    .slice(1)
    .map((strike, idx) => Number((strike - strikes[idx]!).toFixed(4)))
    .filter((diff) => diff > 0)

  if (diffs.length > 0) {
    return Math.min(...diffs)
  }

  if (spotPrice <= 250) return 5
  if (spotPrice <= 1000) return 10
  if (spotPrice <= 2500) return 20
  return 50
}

/**
 * Deterministic verifier for Stock F&O Options enforcing input integrity, self-consistency,
 * strict BUY_CE/BUY_PE exclusivity, and final consensus coherence before execution.
 */
export class StockOptionsVerifier {
  public readonly credence = new PeerCredenceRegistry({
    StockOptionStructureAgent: 1.0,
    StockOptionChainAgent: 0.95,
    StockOptionBenchmarkAgent: 0.85,
  })

  public verifyTaskModelInputScope(structure: StockOptionStructureSlice): { valid: boolean; reason?: string } {
    if (structure.tf15m.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 15m underlying stock price missing or non-positive' }
    }
    if (structure.tf1h.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 1h underlying timeframe missing' }
    }
    return { valid: true }
  }

  public verifySelfModelOutput(params: {
    bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
    reason: string
    citedIndicators?: CitedIndicatorMap | undefined
    structure: StockOptionStructureSlice
  }): { valid: boolean; discrepancies: string[] } {
    const discrepancies = [
      ...this.checkReasoningActionConsistency(params.bias, params.reason),
      ...this.validateCitations(params.citedIndicators, params.structure),
    ]
    return { valid: discrepancies.length === 0, discrepancies }
  }

  public verifyFinalDecisionCoherence(
    decision: AISuccessResponse,
    blackboard: StockOptionsBlackboard,
    mathErrors: readonly string[]
  ): { valid: boolean; reasons: string[] } {
    if (decision.decision === 'NO_TRADE' || decision.decision === 'HOLD') {
      return { valid: true, reasons: [] }
    }

    const checks: (string | null)[] = [
      decision.optionAction !== 'BUY_CE' && decision.optionAction !== 'BUY_PE'
        ? `STOCK_OPTIONS_ACTION_ERROR: Only BUY_CE or BUY_PE allowed, got ${decision.optionAction}`
        : null,
      !decision.strike || decision.strike <= 0
        ? 'STOCK_OPTIONS_STRIKE_ERROR: Directional stock option verdict requires a valid positive strike'
        : null,
      decision.confidence < blackboard.policy.minExecutionConfidence
        ? `CONFIDENCE_FLOOR_ERROR: ${decision.confidence}% below ${blackboard.policy.minExecutionConfidence}% threshold`
        : null,
      !blackboard.preFlightGates.allowedActions.includes(decision.optionAction as StockOptionAction)
        ? `PREFLIGHT_GATE_VIOLATION: ${decision.optionAction} is disallowed by Stock Options pre-flight gates`
        : null,
      ...mathErrors,
    ]
    const reasons = checks.filter((item): item is string => item !== null)
    return { valid: reasons.length === 0, reasons }
  }

  public updatePeerCredence(agentName: string, citationAccurate: boolean): number {
    return citationAccurate ? this.credence.rewardPeer(agentName) : this.credence.penalizePeer(agentName)
  }

  private checkReasoningActionConsistency(bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL', reason: string): string[] {
    const lower = (reason || '').toLowerCase()
    if (bias === 'BULLISH' && (lower.includes('strictly bearish') || lower.includes('buy_pe only'))) {
      return ['SELF_MODEL_MISMATCH: Declared BULLISH bias conflicts with bearish/put reasoning']
    }
    if (bias === 'BEARISH' && (lower.includes('strictly bullish') || lower.includes('buy_ce only'))) {
      return ['SELF_MODEL_MISMATCH: Declared BEARISH bias conflicts with bullish/call reasoning']
    }
    return []
  }

  private validateCitations(cited: CitedIndicatorMap | undefined, structure: StockOptionStructureSlice): string[] {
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
 * Scopes raw market payloads into minimal, Stock-F&O-specific blackboard slices while enforcing
 * upfront pre-flight gates (F&O ban, SEBI 4-day settlement cutoff, VIX circuit breaker, RSI bounds).
 */
export class StockOptionsBlackboardScoper {
  constructor(private readonly policy: StockOptionsPolicyConfig = DEFAULT_STOCK_OPTIONS_POLICY) {}

  /**
   * Computes deterministic market and regulatory gates upfront (F&O ban, NSE SEBI 4-day
   * physical settlement risk, exchange VIX breakers, benchmark alignment, and RSI exhaustion)
   * so doomed Stock Option setups abstain or pre-route cleanly before wasting LLM tokens.
   */
  public computePreFlightGates(input: RawRecord): StockOptionsPreFlightGates {
    const market = resolveStockOptionMarketSession(input)
    const volConfig = market.config.volatilityBenchmark
    const vix = asRecord(input.vix)
    const vixCurrent = Number(vix.current ?? volConfig.baseline)
    const hardBlocks = this.evaluateHardRegulatoryBlocks(input, market, vixCurrent)

    if (hardBlocks.length > 0) {
      const hardReason = hardBlocks.join('; ')
      return Object.freeze({
        isBlocked: true,
        blockReasons: Object.freeze(hardBlocks),
        allowedActions: Object.freeze(['NONE' as const]),
        callGate: Object.freeze({ permitted: false, reason: hardReason }),
        putGate: Object.freeze({ permitted: false, reason: hardReason }),
        cautionNotes: Object.freeze([]),
      })
    }

    const metrics = this.extractDirectionalMetrics(input, market.id)
    const directional = this.evaluateDirectionalBlocks(metrics)
    const waveBundle = extractWaveBundleFromInput(input)
    const triggerMode = input.triggerMode === 'WAVE2_PULLBACK' ? 'WAVE2_PULLBACK' : 'BREAKOUT'
    const sessionTime = typeof input.time === 'string' ? input.time : market.formatLocalTime()
    const armC = waveBundle
      ? evaluateArmCOption1Blocks(waveBundle, {
          triggerMode,
          sessionTime,
          allowMorningWave2Counter60Advisory: false,
        })
      : null

    const callBlocks = [...directional.callBlocks, ...(armC?.blockLongReasons ?? [])]
    const putBlocks = [...directional.putBlocks, ...(armC?.blockShortReasons ?? [])]
    const allowCall = callBlocks.length === 0
    const allowPut = putBlocks.length === 0
    const allowedActions: readonly StockOptionAction[] = Object.freeze([
      ...(allowCall ? (['BUY_CE'] as const) : []),
      ...(allowPut ? (['BUY_PE'] as const) : []),
      'NONE' as const,
    ])

    const cautionNotes = Object.freeze([
      ...(vixCurrent >= volConfig.elevatedThreshold
        ? [`${volConfig.name} (${vixCurrent.toFixed(2)}) is elevated; tighten option stop sizing`]
        : []),
      ...(armC?.advisoryNotes ?? []),
    ])

    return Object.freeze({
      isBlocked: allowedActions.length === 1 && allowedActions[0] === 'NONE',
      blockReasons: Object.freeze([...callBlocks, ...putBlocks]),
      allowedActions,
      callGate: Object.freeze({
        permitted: allowCall,
        reason: allowCall ? null : callBlocks.join('; '),
      }),
      putGate: Object.freeze({
        permitted: allowPut,
        reason: allowPut ? null : putBlocks.join('; '),
      }),
      cautionNotes,
    })
  }

  public buildStructureSlice(input: RawRecord): StockOptionStructureSlice {
    const market = resolveStockOptionMarketSession(input)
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
        'swing_points_truncated_to_10 (use inspectStockOptionSwingsAndVwap tool)',
        'minute_buckets_downsampled_to_12',
      ]),
    })
  }

  /**
   * Compresses stock option chains to focused +-5 strikes around ATM (max 10 rows per side /
   * 20 contracts) and precomputes settlement proximity, spreads, and 1-lot risk caps.
   */
  public buildChainSlice(input: RawRecord): StockOptionChainSlice {
    const market = resolveStockOptionMarketSession(input)
    const tf15m = asRecord(input.tf15m)
    const chain = this.resolveChainSource(input)
    const spotPrice = Number(chain.spotPrice || tf15m.price || input.price || 0)
    const allRows = this.parseChainRows(chain.rows)
    const strikeStep = inferStockStrikeStep(allRows, spotPrice)
    const atmStrike = this.resolveAtmStrike(chain.atmStrike, allRows, spotPrice, strikeStep)
    const focusedRows = this.compressFocusedRows(allRows, atmStrike, strikeStep)

    const { daysToExpiry, minDaysToExpiry, nearestExpiry, isNearPhysicalSettlement } = this.resolveExpiryMetadata(
      input,
      chain,
      market.id
    )
    const prefs = asRecord(input.userPreferences)
    const lotSize = Number(chain.lotSize ?? input.lotSize ?? (market.id === 'US_EQUITIES' ? 100 : 1)) || 1
    const explicitRisk = parseOptionalPositiveNumber(
      chain.maxOptionRiskPerTrade ?? input.maxOptionRiskPerTrade ?? prefs.maxOptionRiskPerTrade
    )
    const profileBudget = resolveAssetRiskBudget(prefs, 'STOCK_OPTION')
    const maxOptionRiskPerTrade =
      explicitRisk ?? profileBudget.maxRiskPerTrade ?? this.policy.defaultMaxOptionRiskPerTrade
    const optionStopLossPct = Number(
      chain.optionStopLossPct ?? input.optionStopLossPct ?? this.policy.defaultOptionStopLossPct
    )

    return Object.freeze({
      symbol: String(input.symbol || 'UNKNOWN'),
      marketId: market.id,
      spotPrice,
      atmStrike,
      strikeStep,
      lotSize,
      nearestExpiry,
      daysToExpiry,
      minDaysToExpiry,
      isNearPhysicalSettlement,
      isInFnoBan: Boolean(input.isInFnoBan || chain.isInFnoBan),
      maxOptionRiskPerTrade,
      optionStopLossPct,
      pcr: Number(chain.pcr ?? 1.0),
      marketFlow: String(chain.marketFlow || 'NEUTRAL'),
      supportWall: Number(chain.supportWall ?? chain.support ?? atmStrike),
      resistanceWall: Number(chain.resistanceWall ?? chain.resistance ?? atmStrike),
      ivRank: Number(chain.ivRank ?? 50),
      focusedRows,
      omittedContextManifest: Object.freeze([
        'far_otm_itm_strikes_pruned_beyond_5_steps_from_atm',
        'max_10_contracts_per_side_retained',
      ]),
    })
  }

  public buildBenchmarkSlice(input: RawRecord): StockOptionBenchmarkSlice {
    const market = resolveStockOptionMarketSession(input)
    const volConfig = market.config.volatilityBenchmark
    const vix = asRecord(input.vix)
    const benchmark = this.extractBenchmarkObject(input, market.id)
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
      omittedContextManifest: Object.freeze(['underlying_chart_isolated (handled by StockOptionStructureAgent)']),
    })
  }

  /**
   * Computes directional alignment across Structure, Option Chain, and Benchmark specialists so
   * any Bullish-vs-Bearish conflict or specialist veto escalates to active Council deliberation.
   */
  public computeConflictMatrix(params: {
    structureEnvelope?: AgentMessage<StockOptionStructureReport> | undefined
    chainEnvelope?: AgentMessage<StockOptionChainReport> | undefined
    benchmarkEnvelope?: AgentMessage<StockOptionBenchmarkReport> | undefined
    verifier: StockOptionsVerifier
  }): ConflictMatrix {
    const { structureEnvelope, chainEnvelope, benchmarkEnvelope, verifier } = params
    const missingPerspectives = this.collectMissingPerspectives(structureEnvelope, chainEnvelope, benchmarkEnvelope)
    const entries = this.buildSpecialistEntries(structureEnvelope, chainEnvelope, benchmarkEnvelope, verifier)
    const directionalBiases = entries.filter((entry) => entry.bias === 'BULLISH' || entry.bias === 'BEARISH')

    const hasBullish = directionalBiases.some((entry) => entry.bias === 'BULLISH')
    const hasBearish = directionalBiases.some((entry) => entry.bias === 'BEARISH')
    const oppositeBias = hasBullish && hasBearish
    const benchmarkVeto = Boolean(benchmarkEnvelope?.handoff.claim.vetoRecommended)
    const illiquidChain = chainEnvelope?.handoff.claim.liquidityVerdict === 'ILLIQUID'
    const hasDirectConflict = oppositeBias || benchmarkVeto || illiquidChain

    const conflicts = [
      ...(oppositeBias
        ? [
            `Directional conflict among Stock Option specialists: ${directionalBiases
              .map((entry) => `${entry.name}=${entry.bias}`)
              .join(', ')}`,
          ]
        : []),
      ...(benchmarkVeto
        ? [`StockOptionBenchmarkAgent recommended VETO: ${benchmarkEnvelope?.handoff.claim.reason ?? ''}`]
        : []),
      ...(illiquidChain ? ['StockOptionChainAgent flagged ILLIQUID option spread/depth'] : []),
    ]

    const weightedBullishScore = entries
      .filter((entry) => entry.bias === 'BULLISH')
      .reduce((sum, entry) => sum + (entry.conf / 100) * entry.weight, 0)
    const weightedBearishScore = entries
      .filter((entry) => entry.bias === 'BEARISH')
      .reduce((sum, entry) => sum + (entry.conf / 100) * entry.weight, 0)

    const highestEntry =
      entries.length > 0
        ? entries.reduce((best, curr) => (curr.conf * curr.weight > best.conf * best.weight ? curr : best))
        : { name: 'None' }

    const sBias = structureEnvelope?.handoff.claim.bias
    const unanimousDirection =
      !hasDirectConflict && directionalBiases.length > 0 && (sBias === 'BULLISH' || sBias === 'BEARISH')
        ? sBias
        : 'NONE'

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

  private evaluateHardRegulatoryBlocks(input: RawRecord, market: IMarketSession, vixCurrent: number): string[] {
    const chain = this.resolveChainSource(input)
    const volConfig = market.config.volatilityBenchmark
    const isInFnoBan = Boolean(input.isInFnoBan || chain.isInFnoBan)
    const { hasExplicitExpiry, daysToExpiry, minDaysToExpiry, isNearPhysicalSettlement } = this.resolveExpiryMetadata(
      input,
      chain,
      market.id
    )

    return [
      ...(isInFnoBan
        ? [`${String(input.symbol || 'STOCK')} is currently under F&O Ban period; option entries blocked.`]
        : []),
      ...(isNearPhysicalSettlement || (hasExplicitExpiry && daysToExpiry <= minDaysToExpiry)
        ? [
            `Expiry within ${daysToExpiry.toFixed(1)}d <= ${minDaysToExpiry}d physical-settlement guard (${market.id}): stock option entry blocked.`,
          ]
        : []),
      ...(vixCurrent >= volConfig.circuitBreakerThreshold
        ? [
            `${volConfig.name} (${vixCurrent.toFixed(2)}) reached ${market.id} circuit breaker (${volConfig.circuitBreakerThreshold}).`,
          ]
        : []),
    ]
  }

  private extractDirectionalMetrics(input: RawRecord, marketId: MarketId) {
    const tf15m = asRecord(input.tf15m)
    const tf5m = asRecord(input.tf5m)
    const micro = asRecord(input.microstructure)
    const bench = this.extractBenchmarkObject(input, marketId)
    const structureAudit = auditEntryStructureProximity({
      price: Number(tf15m.price ?? 0),
      support: Number(tf15m.support ?? 0),
      resistance: Number(tf15m.resistance ?? 0),
      vwap: Number(tf15m.vwap ?? 0),
      atr14: Number(tf15m.atr14 ?? 0),
      dayHigh: Number(micro.dayHigh ?? input.dayHigh ?? 0),
      dayLow: Number(micro.dayLow ?? input.dayLow ?? 0),
    })
    return {
      price: Number(tf15m.price ?? 0),
      vwap: Number(tf15m.vwap ?? 0),
      trend15m: String(tf15m.trend ?? '').toUpperCase(),
      rsi15m: Number(tf15m.rsi ?? tf15m.rsi14 ?? 50),
      rsi5m: Number(tf5m.rsi ?? tf5m.rsi14 ?? 50),
      benchmarkSymbol: bench?.symbol ?? (marketId === 'US_EQUITIES' ? 'SPY' : 'NIFTY'),
      benchmarkTrend: (bench?.trend15m ?? '').toUpperCase(),
      structureAudit,
    }
  }

  private evaluateDirectionalBlocks(metrics: ReturnType<typeof this.extractDirectionalMetrics>) {
    const benchmarkBlocksCall = metrics.benchmarkTrend.includes('BEAR')
    const benchmarkBlocksPut = metrics.benchmarkTrend.includes('BULL')
    const rsiBlocksCall = metrics.rsi15m > this.policy.maxRsi15mForCall || metrics.rsi5m > this.policy.maxRsi5mForCall
    const rsiBlocksPut = metrics.rsi15m < this.policy.minRsi15mForPut || metrics.rsi5m < this.policy.minRsi5mForPut
    const resistanceTrapBlocksCall = isTrappedUnderResistance(metrics.structureAudit)
    const supportTrapBlocksPut = isTrappedAboveSupport(metrics.structureAudit)

    const isStockBullishAboveVwap =
      (metrics.trend15m.includes('BULL') || metrics.trend15m.includes('UP')) &&
      (metrics.vwap <= 0 || metrics.price >= metrics.vwap)
    const isStockBearishBelowVwap =
      (metrics.trend15m.includes('BEAR') || metrics.trend15m.includes('DOWN')) &&
      (metrics.vwap <= 0 || metrics.price <= metrics.vwap)
    const counterTrendPutBlocked =
      isStockBullishAboveVwap &&
      !benchmarkBlocksCall &&
      (rsiBlocksCall || resistanceTrapBlocksCall || metrics.rsi15m >= 65)
    const counterTrendCallBlocked =
      isStockBearishBelowVwap && !benchmarkBlocksPut && (rsiBlocksPut || supportTrapBlocksPut || metrics.rsi15m <= 35)

    const callBlocks = [
      ...(benchmarkBlocksCall
        ? [
            `Benchmark (${metrics.benchmarkSymbol}) is ${metrics.benchmarkTrend}; buying Call options against downtrend is blocked.`,
          ]
        : []),
      ...(rsiBlocksCall
        ? [
            `Exhaustion guard: 15m RSI (${metrics.rsi15m.toFixed(1)}) / 5m RSI (${metrics.rsi5m.toFixed(1)}) overextended for Calls.`,
          ]
        : []),
      ...(resistanceTrapBlocksCall
        ? [
            `Structure trap guard: spot is pinned inside <0.25% overhead resistance or overextended at Day-0 high for Calls.`,
          ]
        : []),
      ...(counterTrendCallBlocked
        ? [
            `Counter-trend flip guard: stock 15m trend is bearish below VWAP with exhausted/support-blocked Puts; fading with BUY_CE is blocked — abstain instead.`,
          ]
        : []),
    ]

    const putBlocks = [
      ...(benchmarkBlocksPut
        ? [
            `Benchmark (${metrics.benchmarkSymbol}) is ${metrics.benchmarkTrend}; buying Put options against uptrend is blocked.`,
          ]
        : []),
      ...(rsiBlocksPut
        ? [
            `Exhaustion guard: 15m RSI (${metrics.rsi15m.toFixed(1)}) / 5m RSI (${metrics.rsi5m.toFixed(1)}) exhausted for Puts.`,
          ]
        : []),
      ...(supportTrapBlocksPut
        ? [`Structure trap guard: spot is pinned inside <0.25% intraday support or overextended at Day-0 low for Puts.`]
        : []),
      ...(counterTrendPutBlocked
        ? [
            `Counter-trend flip guard: stock 15m trend is bullish above VWAP with overextended/resistance-blocked longs; fading with BUY_PE is blocked — abstain instead.`,
          ]
        : []),
    ]

    return { callBlocks, putBlocks }
  }

  private resolveChainSource(input: RawRecord): RawRecord {
    const stockChain = asRecord(input.stockOptionChain)
    if (Object.keys(stockChain).length > 0) return stockChain
    const genericChain = asRecord(input.optionChain)
    if (Object.keys(genericChain).length > 0) return genericChain
    return asRecord(input.optionsAnalysisZerodha)
  }

  private resolveExpiryMetadata(input: RawRecord, chain: RawRecord, marketId: MarketId) {
    const minDaysToExpiry = Number(
      input.minDaysToExpiry ??
        chain.minDaysToExpiry ??
        (marketId === 'NSE' ? this.policy.nseMinDaysToExpiry : this.policy.defaultMinDaysToExpiry)
    )
    const greeksContext = asRecord(chain.greeksContext)
    const rawDte = input.daysToExpiry ?? chain.daysToExpiry ?? greeksContext.daysToExpiry
    const nearestExpiry = String(input.nearestExpiry ?? chain.nearestExpiry ?? '')

    let daysToExpiry = 14
    let hasExplicitExpiry = false
    if (typeof rawDte === 'number' && Number.isFinite(rawDte)) {
      daysToExpiry = rawDte
      hasExplicitExpiry = true
    } else if (nearestExpiry) {
      const expMs = Date.parse(nearestExpiry)
      if (!Number.isNaN(expMs)) {
        daysToExpiry = Math.max(0, (expMs - Date.now()) / (1000 * 60 * 60 * 24))
        hasExplicitExpiry = true
      }
    }

    const isNearPhysicalSettlement =
      Boolean(input.isNearPhysicalSettlement || chain.isNearPhysicalSettlement) ||
      (hasExplicitExpiry && daysToExpiry <= minDaysToExpiry)

    return { hasExplicitExpiry, daysToExpiry, minDaysToExpiry, nearestExpiry, isNearPhysicalSettlement }
  }

  private parseChainRows(rawRows: unknown): StockOptionStrikeRow[] {
    if (!Array.isArray(rawRows)) return []
    return rawRows
      .filter((item): item is RawRecord => Boolean(item && typeof item === 'object'))
      .map((item) => {
        const greeks = asRecord(item.greeks)
        const ltp = Number(item.ltp ?? item.last_price ?? 0)
        const bid = Number(item.bid ?? 0)
        const ask = Number(item.ask ?? 0)
        const explicitSpread = typeof item.spreadPct === 'number' ? item.spreadPct : computeBidAskSpreadPct(bid, ask)

        return Object.freeze({
          strike: Number(item.strike || 0),
          type: (item.type === 'PE' ? 'PE' : 'CE') as 'CE' | 'PE',
          symbol: String(item.symbol || item.tradingsymbol || ''),
          ltp,
          bid,
          ask,
          spreadPct: explicitSpread,
          volume: Number(item.volume || 0),
          oi: Number(item.oi || 0),
          intervalOi: Number(item.intervalOi || 0),
          buildup: String(item.buildup || 'Neutral'),
          delta: Number(item.delta ?? greeks.delta ?? 0),
          gamma: Number(item.gamma ?? greeks.gamma ?? 0),
          theta: Number(item.theta ?? greeks.theta ?? 0),
          iv: Number(item.iv ?? greeks.iv ?? 0),
        })
      })
      .filter((row) => row.strike > 0)
  }

  private resolveAtmStrike(
    explicitAtm: unknown,
    rows: readonly StockOptionStrikeRow[],
    spotPrice: number,
    strikeStep: number
  ): number {
    if (typeof explicitAtm === 'number' && explicitAtm > 0) return explicitAtm
    if (rows.length > 0 && spotPrice > 0) {
      return rows.reduce(
        (best, row) => (Math.abs(row.strike - spotPrice) < Math.abs(best - spotPrice) ? row.strike : best),
        rows[0]!.strike
      )
    }
    if (spotPrice <= 0) return 0
    return Math.round(spotPrice / strikeStep) * strikeStep
  }

  private compressFocusedRows(
    rows: readonly StockOptionStrikeRow[],
    atmStrike: number,
    strikeStep: number
  ): readonly StockOptionStrikeRow[] {
    if (rows.length === 0) return Object.freeze([])
    const maxDistance = strikeStep * 5
    const inBand = rows.filter((row) => atmStrike <= 0 || Math.abs(row.strike - atmStrike) <= maxDistance)
    const byDistance = (a: StockOptionStrikeRow, b: StockOptionStrikeRow) =>
      Math.abs(a.strike - atmStrike) - Math.abs(b.strike - atmStrike)

    const ceRows = inBand
      .filter((row) => row.type === 'CE')
      .sort(byDistance)
      .slice(0, 10)
    const peRows = inBand
      .filter((row) => row.type === 'PE')
      .sort(byDistance)
      .slice(0, 10)
    return Object.freeze([...ceRows, ...peRows])
  }

  private extractBenchmarkObject(input: RawRecord, marketId: MarketId): StockOptionBenchmarkSlice['benchmark'] {
    const rawBench = input.benchmark ? asRecord(input.benchmark) : null
    if (rawBench && (rawBench.trend15m || rawBench.symbol)) {
      return Object.freeze({
        symbol: String(rawBench.symbol || (marketId === 'US_EQUITIES' ? 'SPY' : 'NIFTY')),
        trend15m: String(rawBench.trend15m || 'SIDEWAYS'),
        rsi15m: Number(rawBench.rsi15m ?? 50),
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

  private collectMissingPerspectives(
    structureEnvelope?: AgentMessage<StockOptionStructureReport>,
    chainEnvelope?: AgentMessage<StockOptionChainReport>,
    benchmarkEnvelope?: AgentMessage<StockOptionBenchmarkReport>
  ): string[] {
    return [
      ...(!structureEnvelope || structureEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [StockOptionStructureAgent] degraded — flag coverage gap']
        : []),
      ...(!chainEnvelope || chainEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [StockOptionChainAgent] degraded — flag coverage gap']
        : []),
      ...(!benchmarkEnvelope || benchmarkEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [StockOptionBenchmarkAgent] degraded — flag coverage gap']
        : []),
    ]
  }

  private buildSpecialistEntries(
    structureEnvelope: AgentMessage<StockOptionStructureReport> | undefined,
    chainEnvelope: AgentMessage<StockOptionChainReport> | undefined,
    benchmarkEnvelope: AgentMessage<StockOptionBenchmarkReport> | undefined,
    verifier: StockOptionsVerifier
  ) {
    return [
      structureEnvelope
        ? {
            name: 'StockOptionStructureAgent',
            bias: structureEnvelope.handoff.claim.bias,
            conf: structureEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('StockOptionStructureAgent'),
          }
        : null,
      chainEnvelope
        ? {
            name: 'StockOptionChainAgent',
            bias: chainEnvelope.handoff.claim.bias,
            conf: chainEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('StockOptionChainAgent'),
          }
        : null,
      benchmarkEnvelope
        ? {
            name: 'StockOptionBenchmarkAgent',
            bias: benchmarkEnvelope.handoff.claim.bias,
            conf: benchmarkEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('StockOptionBenchmarkAgent'),
          }
        : null,
    ].filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  }

  private buildDailyContext(rawDailyContext: unknown): StockOptionStructureSlice['dailyContext'] {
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
  ): StockOptionMicrostructureSnapshot {
    const micro = asRecord(input.microstructure)
    const bucketsRaw = micro.minuteBuckets ?? input.minuteBuckets
    const minuteBuckets = Array.isArray(bucketsRaw) ? downsampleNumbers(bucketsRaw.map(Number), 12) : []
    return Object.freeze({
      atp: Number(micro.atp ?? input.atp ?? fallbackVwap ?? fallbackPrice ?? 0),
      changePct: Number(micro.changePct ?? input.changePct ?? 0),
      volumeSurgeRatio: Number(micro.volumeSurgeRatio ?? input.volumeSurgeRatio ?? 1.0),
      obi: Number(micro.obi ?? input.obi ?? 0),
      minuteBuckets: Object.freeze([...minuteBuckets]),
      dayHigh: micro.dayHigh !== undefined ? Number(micro.dayHigh) : undefined,
      dayLow: micro.dayLow !== undefined ? Number(micro.dayLow) : undefined,
    })
  }

  private buildLiveTrigger(rawLiveContext: unknown, fallbackPrice: number): StockOptionStructureSlice['liveTrigger'] {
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
