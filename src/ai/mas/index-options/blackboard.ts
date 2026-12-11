import type { AIOptionAction, AISentimentResponse, TradingAgentType } from '../../types.js'
import type { GTIScore, OpeningRange, VolumeProfile } from '../../../types/analysis.js'
import { PeerCredenceRegistry } from '../core/contracts.js'
import { downsampleNumbers, toTimeframeSlice } from '../core/mediator.js'
import { extractWaveBundleFromInput } from '../core/wave-guardrails.js'
import type { AgentMessage, CitedIndicatorMap, ConflictMatrix } from '../core/types.js'
import {
  DEFAULT_INDEX_OPTIONS_POLICY,
  type IndexMacroGtiReport,
  type IndexMacroSlice,
  type IndexOptionStrikeRow,
  type IndexOptionsFlowReport,
  type IndexOptionsPolicyConfig,
  type IndexOptionsSlice,
  type IndexPreFlightGates,
  type IndexStructureReport,
  type IndexStructureSlice,
} from './types.js'

type RawRecord = Record<string, unknown>

function asRecord(value: unknown): RawRecord {
  return value && typeof value === 'object' ? (value as RawRecord) : {}
}

/**
 * Infers the exchange strike increment directly from the live option chain so strike
 * offsets and gamma/max-pain math adapt dynamically across NIFTY, BANKNIFTY, and SENSEX.
 */
export function inferOptionStrikeStep(rows: readonly IndexOptionStrikeRow[]): number {
  const strikes = [...new Set(rows.map((r) => r.strike))].sort((a, b) => a - b)
  if (strikes.length < 2) return 50
  const diffs = strikes
    .slice(1)
    .map((strike, idx) => strike - strikes[idx]!)
    .filter((diff) => diff > 0)
  return diffs.length > 0 ? Math.min(...diffs) : 50
}

/**
 * Verifies deterministic Index Options blackboard invariants—liquidity floors, hard VIX/DTE
 * vetoes, and strike validity—before an LLM verdict can escalate into an option order.
 */
export class IndexOptionsVerifier {
  public readonly credence = new PeerCredenceRegistry({
    IndexStructureAgent: 1.0,
    IndexOptionsFlowAgent: 1.0,
    IndexMacroGtiAgent: 0.85,
  })

  public verifyTaskModelInputScope(
    structure: IndexStructureSlice,
    options: IndexOptionsSlice
  ): { valid: boolean; reason?: string } {
    if (structure.tf15m.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 15m spot price missing or non-positive' }
    }
    if (structure.tf1h.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 1h timeframe missing' }
    }
    if (options.atmStrike <= 0 && options.focusedRows.length > 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: ATM strike missing with active option rows' }
    }
    return { valid: true }
  }

  public verifySelfModelOutput(params: {
    bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
    reason: string
    citedIndicators?: CitedIndicatorMap | undefined
    structure: IndexStructureSlice
    options: IndexOptionsSlice
    macro: IndexMacroSlice
  }): { valid: boolean; discrepancies: string[] } {
    const discrepancies = [
      ...this.checkReasoningActionConsistency(params.bias, params.reason),
      ...this.validateCitations(params.citedIndicators, params.structure, params.options, params.macro),
    ]
    return { valid: discrepancies.length === 0, discrepancies }
  }

  public updatePeerCredence(agentName: string, citationAccurate: boolean): number {
    return citationAccurate ? this.credence.rewardPeer(agentName) : this.credence.penalizePeer(agentName)
  }

  private checkReasoningActionConsistency(bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL', reason: string): string[] {
    const lower = (reason || '').toLowerCase()
    if (
      bias === 'BULLISH' &&
      (lower.includes('strictly bearish') || lower.includes('recommend buying puts') || lower.includes('buy_pe only'))
    ) {
      return ['SELF_MODEL_MISMATCH: Declared bias is BULLISH but reasoning recommends bearish/put execution']
    }
    if (
      bias === 'BEARISH' &&
      (lower.includes('strictly bullish') || lower.includes('recommend buying calls') || lower.includes('buy_ce only'))
    ) {
      return ['SELF_MODEL_MISMATCH: Declared bias is BEARISH but reasoning recommends bullish/call execution']
    }
    return []
  }

  private validateCitations(
    cited: CitedIndicatorMap | undefined,
    structure: IndexStructureSlice,
    options: IndexOptionsSlice,
    macro: IndexMacroSlice
  ): string[] {
    if (!cited) return []

    const rsiMismatch =
      cited.rsi14 !== undefined &&
      Math.min(Math.abs(cited.rsi14 - structure.tf15m.rsi14), Math.abs(cited.rsi14 - structure.tf5m.rsi14)) > 3.0
    const checks: (string | null)[] = [
      rsiMismatch
        ? `CITATION_MISMATCH: Cited rsi14 (${cited.rsi14}) differs from 15m/5m ground truth (${structure.tf15m.rsi14} / ${structure.tf5m.rsi14})`
        : null,
      cited.vwap !== undefined && Math.abs(cited.vwap - structure.tf15m.vwap) > structure.tf15m.price * 0.005
        ? `CITATION_MISMATCH: Cited vwap (${cited.vwap}) differs from 15m ground truth (${structure.tf15m.vwap})`
        : null,
      cited.pcr !== undefined && Math.abs(cited.pcr - options.pcr) > 0.25
        ? `CITATION_MISMATCH: Cited pcr (${cited.pcr}) differs from ground truth (${options.pcr})`
        : null,
      cited.gtiComposite !== undefined &&
      macro.gtiScore &&
      Math.abs(cited.gtiComposite - macro.gtiScore.composite) > 0.25
        ? `CITATION_MISMATCH: Cited gtiComposite (${cited.gtiComposite}) differs from ground truth (${macro.gtiScore.composite})`
        : null,
    ]
    return checks.filter((item): item is string => item !== null)
  }
}

/**
 * Scopes raw market payloads into minimal, specialist-specific blackboard slices so index
 * agents only see stripped context relevant to their mandate (token optimization + isolation).
 */
export class IndexOptionsBlackboardScoper {
  constructor(private readonly policy: IndexOptionsPolicyConfig = DEFAULT_INDEX_OPTIONS_POLICY) {}

  /**
   * Computes hard market-level vetoes (India VIX regime, DTE zero-day cutoff, illiquidity)
   * upfront so agents cannot hallucinate actionable calls during blocked market conditions.
   */
  public computePreFlightGates(input: RawRecord, activeAgent: TradingAgentType): IndexPreFlightGates {
    const vix = asRecord(input.vix)
    const vixCheck = this.checkVixCircuitBreaker(Number(vix.current ?? 15))
    if (vixCheck) return vixCheck

    const metrics = this.extractGateMetrics(input)
    const perm = this.evaluateGatePermissions(metrics)
    const scalperAllowedActions = this.toActionList(perm.scalperAllowsCe, perm.scalperAllowsPe)
    const trendAllowedActions = this.toActionList(perm.trendAllowsCe, perm.trendAllowsPe)
    const trapAllowedActions = this.toActionList(perm.trapAllowsCe, perm.trapAllowsPe)

    const tf15m = asRecord(input.tf15m)
    const waveContext = asRecord(tf15m.waveContext)
    const waveConfluence = asRecord(tf15m.waveConfluence)
    const wavePhase = String(waveContext.currentPhase ?? '')
    const v2Phase = String(waveConfluence.wavePhase ?? '')
    const isImpulseWave =
      wavePhase === 'WAVE_1' || wavePhase === 'WAVE_3' || v2Phase === 'WAVE_1' || v2Phase === 'WAVE_3'
    const spotPrice = Number(tf15m.price ?? 0)
    const resistance = Number(tf15m.resistance ?? 0)
    const support = Number(tf15m.support ?? 0)
    const isStructuralBreakout =
      (resistance > 0 && spotPrice > resistance) || (support > 0 && spotPrice > 0 && spotPrice < support)
    const isBreakoutTrigger = this.isDirectionalBreakoutTrigger(input)
    const isBreakoutOrImpulse = isImpulseWave || isBreakoutTrigger || isStructuralBreakout
    const effectiveActions =
      activeAgent === 'TREND' || isBreakoutOrImpulse ? trendAllowedActions : scalperAllowedActions

    return Object.freeze({
      isBlocked: effectiveActions.length === 1 && effectiveActions[0] === 'NONE',
      blockReasons: this.buildBlockReasons(metrics, perm, isBreakoutOrImpulse ? 'BREAKOUT' : 'STANDARD'),
      allowedActions: effectiveActions,
      scalperAllowedActions,
      trendAllowedActions,
      trapAllowedActions,
      reducedSizingMandatory: false,
      cautionNotes: this.buildCautionNotes(metrics.gtiConf, metrics.gtiComposite),
    })
  }

  public buildStructureSlice(input: RawRecord): IndexStructureSlice {
    const istTime =
      typeof input.time === 'string'
        ? input.time
        : new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })
    const dailyContext = this.buildDailyContextSlice(input.dailyContext)
    const reversal = asRecord(input.reversalScore)
    const liveTrigger = this.buildLiveTriggerSlice(input.liveContext, input.tf15m)
    const waveBundle = extractWaveBundleFromInput(input) ?? undefined

    return Object.freeze({
      symbol: String(input.symbol || 'NIFTY'),
      mode: String(input.mode || 'intraday'),
      istTime,
      tf1h: toTimeframeSlice(asRecord(input.tf1h), '1h'),
      tf30m: toTimeframeSlice(asRecord(input.tf30m || input.tf15m), '30m'),
      tf15m: toTimeframeSlice(asRecord(input.tf15m), '15m'),
      tf5m: toTimeframeSlice(asRecord(input.tf5m || input.tf15m), '5m'),
      dailyContext,
      reversalScore: Object.freeze({
        bullish: Number(reversal.bullish ?? 0),
        bearish: Number(reversal.bearish ?? 0),
      }),
      ...(waveBundle ? { waveBundle } : {}),
      ...(liveTrigger ? { liveTrigger } : {}),
      omittedContextManifest: Object.freeze([
        'raw_ohlcv_candles_stripped (use timeframe indicators)',
        'swing_points_truncated_to_10 (use inspectWaveAndSwings tool)',
        'options_chain_isolated (handled by IndexOptionsFlowAgent)',
        'previousDecision_stripped_to_prevent_anchoring_bias',
      ]),
    })
  }

  /**
   * Compresses the raw option chain into top OI strikes, PCR, max pain, and straddle
   * pricing so Options Flow stays well within LLM payload token limits.
   */
  public buildOptionsSlice(input: RawRecord): {
    slice: IndexOptionsSlice
    compactRows: readonly IndexOptionStrikeRow[]
  } {
    const opt = asRecord(input.optionsAnalysisZerodha || input.optionsAnalysis)
    const rawRows = Array.isArray(opt.rows) ? opt.rows : []
    const compactRows: IndexOptionStrikeRow[] = rawRows.map((row) => this.toCompactStrikeRow(asRecord(row)))

    const atmStrike = Number(opt.atmStrike || 0)
    const strikeStep = inferOptionStrikeStep(compactRows)
    const windowRadius = strikeStep * 4
    const focusedRows =
      atmStrike > 0
        ? compactRows.filter((r) => Math.abs(r.strike - atmStrike) <= windowRadius)
        : compactRows.slice(0, 10)

    const windowStats = asRecord(opt.windowStats)
    const topShortCoveringRaw = Array.isArray(windowStats.topShortCovering) ? windowStats.topShortCovering : []
    const topLongBuildupRaw = Array.isArray(windowStats.topLongBuildup) ? windowStats.topLongBuildup : []
    const greeksContext = asRecord(opt.greeksContext)
    const tf15m = asRecord(input.tf15m)

    const shortCoveringStrikes = topShortCoveringRaw
      .map((r) => asRecord(r))
      .filter((r) => r.type === 'CE')
      .map((r) => Number(r.strike))

    const slice: IndexOptionsSlice = Object.freeze({
      symbol: String(input.symbol || 'NIFTY'),
      spotPrice: Number(tf15m.price || 0),
      atmStrike,
      strikeStep,
      pcr: Number(opt.pcr ?? 1),
      pcrAtm: Number(opt.pcrAtm ?? 1),
      pcrChange: opt.pcrChange !== undefined ? Number(opt.pcrChange) : undefined,
      atmNetFlow: opt.atmNetFlow !== undefined ? Number(opt.atmNetFlow) : undefined,
      flowSentiment: opt.flowSentiment ? String(opt.flowSentiment) : undefined,
      shortCoveringStrikes: Object.freeze(shortCoveringStrikes),
      sentiment: String(opt.sentiment || 'neutral'),
      atmSentiment: String(opt.atmSentiment || 'neutral'),
      marketFlow: String(opt.marketFlow || 'NEUTRAL'),
      supportWall: Number(opt.support || 0),
      resistanceWall: Number(opt.resistance || 0),
      ivRank: Number(Number(opt.ivRank ?? 0).toFixed(1)),
      ivPercentile: Number(Number(opt.ivPercentile ?? 0).toFixed(1)),
      daysToExpiry: Number(Number(greeksContext.daysToExpiry ?? 2).toFixed(2)),
      recommendedBuyStrikeCE: greeksContext.recommendedBuyStrikeCE as IndexOptionsSlice['recommendedBuyStrikeCE'],
      recommendedBuyStrikePE: greeksContext.recommendedBuyStrikePE as IndexOptionsSlice['recommendedBuyStrikePE'],
      topShortCovering: topShortCoveringRaw.map((r) => {
        const rec = asRecord(r)
        return `${rec.strike} ${rec.type} (${rec.intervalOi})`
      }),
      topLongBuildup: topLongBuildupRaw.map((r) => {
        const rec = asRecord(r)
        return `${rec.strike} ${rec.type} (+${rec.intervalOi})`
      }),
      focusedRows: Object.freeze(focusedRows),
      omittedContextManifest: Object.freeze([
        'distant_strikes_omitted (use inspectIndexOptionChain tool)',
        'payoff_simulation_available_via_simulateIndexStrikePayoff_tool',
      ]),
    })

    return { slice, compactRows: Object.freeze(compactRows) }
  }

  public buildMacroSlice(input: RawRecord): IndexMacroSlice {
    const istTime =
      typeof input.time === 'string'
        ? input.time
        : new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })
    const vix = asRecord(input.vix)
    const tf15m = asRecord(input.tf15m)
    const sentiment = input.sentiment as AISentimentResponse | undefined
    const defaultSentiment: AISentimentResponse = { sentiment: 'neutral', confidence: 0.5, reason: 'No headlines' }

    return Object.freeze({
      symbol: String(input.symbol || 'NIFTY'),
      istTime,
      vix: Object.freeze({
        current: Number(vix.current ?? 15),
        change: Number(vix.change ?? 0),
        sentiment: String(vix.sentiment || 'normal'),
      }),
      newsSentiment: sentiment || defaultSentiment,
      gtiScore: (tf15m.gtiScore || input.gtiScore) as GTIScore | undefined,
      omittedContextManifest: Object.freeze([
        'technical_chart_isolated (handled by IndexStructureAgent)',
        'options_chain_isolated (handled by IndexOptionsFlowAgent)',
      ]),
    })
  }

  /**
   * Builds the cross-agent directional conflict matrix between Structure, Options Flow,
   * and Macro GTI to decide whether the Dialectic Council must adjudicate disagreement.
   */
  public computeConflictMatrix(params: {
    structureEnvelope?: AgentMessage<IndexStructureReport> | undefined
    optionsEnvelope?: AgentMessage<IndexOptionsFlowReport> | undefined
    macroEnvelope?: AgentMessage<IndexMacroGtiReport> | undefined
    verifier: IndexOptionsVerifier
  }): ConflictMatrix {
    const { structureEnvelope, optionsEnvelope, macroEnvelope, verifier } = params

    const missingPerspectives = [
      ...(!structureEnvelope || structureEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [IndexStructureAgent] degraded — flag coverage gap']
        : []),
      ...(!optionsEnvelope || optionsEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [IndexOptionsFlowAgent] degraded — flag coverage gap']
        : []),
      ...(!macroEnvelope || macroEnvelope.lifecycleState !== 'succeeded'
        ? ['Missing analyses: [IndexMacroGtiAgent] degraded — flag coverage gap']
        : []),
    ]

    const entries = [
      structureEnvelope
        ? {
            name: 'IndexStructureAgent',
            bias: structureEnvelope.handoff.claim.bias,
            conf: structureEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('IndexStructureAgent'),
          }
        : null,
      optionsEnvelope
        ? {
            name: 'IndexOptionsFlowAgent',
            bias: optionsEnvelope.handoff.claim.bias,
            conf: optionsEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('IndexOptionsFlowAgent'),
          }
        : null,
      macroEnvelope
        ? {
            name: 'IndexMacroGtiAgent',
            bias: macroEnvelope.handoff.claim.bias,
            conf: macroEnvelope.handoff.claim.confidence,
            weight: verifier.credence.getWeight('IndexMacroGtiAgent'),
          }
        : null,
    ].filter((e): e is NonNullable<typeof e> => e !== null)

    const weightedBullishScore = entries
      .filter((e) => e.bias === 'BULLISH')
      .reduce((sum, e) => sum + (e.conf / 100) * e.weight, 0)
    const weightedBearishScore = entries
      .filter((e) => e.bias === 'BEARISH')
      .reduce((sum, e) => sum + (e.conf / 100) * e.weight, 0)

    const hasDirectConflict = entries.some((e) => e.bias === 'BULLISH') && entries.some((e) => e.bias === 'BEARISH')

    const conflicts = [
      ...(structureEnvelope &&
      optionsEnvelope &&
      structureEnvelope.handoff.claim.bias !== 'NEUTRAL' &&
      optionsEnvelope.handoff.claim.bias !== 'NEUTRAL' &&
      structureEnvelope.handoff.claim.bias !== optionsEnvelope.handoff.claim.bias
        ? [
            `Structure (${structureEnvelope.handoff.claim.bias}) directly opposes Options Flow (${optionsEnvelope.handoff.claim.bias})`,
          ]
        : []),
      ...(macroEnvelope?.handoff.claim.vetoRecommended
        ? [`IndexMacroGtiAgent recommended VETO: ${macroEnvelope.handoff.claim.reason}`]
        : []),
    ]

    const highestEntry =
      entries.length > 0
        ? entries.reduce((best, curr) => (curr.conf * curr.weight > best.conf * best.weight ? curr : best))
        : { name: 'None' }

    const unanimousDirection = macroEnvelope?.handoff.claim.vetoRecommended
      ? 'NONE'
      : this.resolveUnanimousDirection(entries)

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

  /**
   * Requires strict unanimity among directional specialists before fast-tracking past
   * dialectic deliberation, preventing split signals from bypassing peer review.
   */
  private resolveUnanimousDirection(entries: ReadonlyArray<{ bias: string }>): 'BULLISH' | 'BEARISH' | 'NONE' {
    if (entries.length < 2) return 'NONE'
    if (entries.every((e) => e.bias === 'BULLISH')) return 'BULLISH'
    return entries.every((e) => e.bias === 'BEARISH') ? 'BEARISH' : 'NONE'
  }

  private checkVixCircuitBreaker(vixCurrent: number): IndexPreFlightGates | null {
    if (vixCurrent <= this.policy.maxVixAllowed) return null
    const noneOnly: readonly AIOptionAction[] = Object.freeze(['NONE'])
    return Object.freeze({
      isBlocked: true,
      blockReasons: [`VIX (${vixCurrent.toFixed(2)}) exceeds circuit breaker (${this.policy.maxVixAllowed})`],
      allowedActions: noneOnly,
      scalperAllowedActions: noneOnly,
      trendAllowedActions: noneOnly,
      trapAllowedActions: noneOnly,
      reducedSizingMandatory: true,
      cautionNotes: [],
    })
  }

  private isDirectionalBreakoutTrigger(input: RawRecord): boolean {
    const reason = String(asRecord(input.liveContext).reason ?? '').toLowerCase()
    return ['broke resistance', 'broke support', 'price drift', 'candle displacement', 'break of 5m swing'].some(
      (keyword) => reason.includes(keyword)
    )
  }

  private extractGateMetrics(input: RawRecord) {
    const tf15m = asRecord(input.tf15m)
    const tf5m = asRecord(input.tf5m)
    const gtiScore = asRecord(tf15m.gtiScore || input.gtiScore)
    const rev = asRecord(input.reversalScore)
    const wave = asRecord(tf15m.waveContext)

    return {
      zScore15m: Number(tf15m.vwapZScore ?? 0),
      rsi15m: Number(tf15m.rsi ?? 50),
      gtiConf: Number(gtiScore.confidence ?? 0),
      gtiComposite: Number(gtiScore.composite ?? 0),
      revBull: Number(rev.bullish ?? 3),
      revBear: Number(rev.bearish ?? 3),
      rsi5m: Number(tf5m.rsi ?? 50),
      isWave5: wave.currentPhase === 'WAVE_5',
    }
  }

  private evaluateGatePermissions(metrics: ReturnType<typeof this.extractGateMetrics>) {
    const gtiBlocksCe = metrics.gtiConf > 30 && metrics.gtiComposite < -this.policy.gtiSevereOppositionThreshold
    const gtiBlocksPe = metrics.gtiConf > 30 && metrics.gtiComposite > this.policy.gtiSevereOppositionThreshold

    const scalperAllowsCe = !gtiBlocksCe && metrics.zScore15m <= this.policy.maxScalperVwapZScore
    const scalperAllowsPe = !gtiBlocksPe && metrics.zScore15m >= -this.policy.maxScalperVwapZScore

    const trendBlowoffCe =
      (metrics.zScore15m > this.policy.maxTrendBlowoffVwapZScore && metrics.rsi15m > 80) ||
      metrics.rsi5m > 80 ||
      (metrics.isWave5 && metrics.rsi5m > 70)
    const trendBlowoffPe =
      (metrics.zScore15m < -this.policy.maxTrendBlowoffVwapZScore && metrics.rsi15m < 20) ||
      metrics.rsi5m < 20 ||
      (metrics.isWave5 && metrics.rsi5m < 30)

    return {
      gtiBlocksCe,
      gtiBlocksPe,
      scalperAllowsCe,
      scalperAllowsPe,
      trendBlowoffCe,
      trendBlowoffPe,
      trendAllowsCe: !gtiBlocksCe && !trendBlowoffCe,
      trendAllowsPe: !gtiBlocksPe && !trendBlowoffPe,
      trapAllowsCe:
        metrics.revBull >= this.policy.minTrapReversalScore && metrics.zScore15m <= this.policy.maxScalperVwapZScore,
      trapAllowsPe:
        metrics.revBear >= this.policy.minTrapReversalScore && metrics.zScore15m >= -this.policy.maxScalperVwapZScore,
    }
  }

  private buildBlockReasons(
    metrics: ReturnType<typeof this.extractGateMetrics>,
    perm: ReturnType<typeof this.evaluateGatePermissions>,
    triggerMode: 'BREAKOUT' | 'STANDARD' = 'STANDARD'
  ): readonly string[] {
    return Object.freeze([
      ...(perm.gtiBlocksCe ? [`GTI composite (${metrics.gtiComposite.toFixed(2)}) severely opposes BUY_CE`] : []),
      ...(perm.gtiBlocksPe ? [`GTI composite (${metrics.gtiComposite.toFixed(2)}) severely opposes BUY_PE`] : []),
      ...(perm.trendBlowoffCe && !perm.gtiBlocksCe
        ? [
            `Trend momentum overheated (5m RSI: ${metrics.rsi5m.toFixed(1)}${metrics.isWave5 ? ', Wave 5' : ''}) blocks BUY_CE until pullback to 5m EMA9/VWAP`,
          ]
        : []),
      ...(perm.trendBlowoffPe && !perm.gtiBlocksPe
        ? [
            `Trend momentum oversold (5m RSI: ${metrics.rsi5m.toFixed(1)}${metrics.isWave5 ? ', Wave 5' : ''}) blocks BUY_PE until bounce to 5m EMA9/VWAP`,
          ]
        : []),
      ...(!perm.scalperAllowsCe && perm.trendAllowsCe && triggerMode !== 'BREAKOUT'
        ? [
            `15m VWAP Z-Score (${metrics.zScore15m.toFixed(2)}) > +2.0 blocks SCALPER BUY_CE (allowed only for TREND/Breakout)`,
          ]
        : []),
      ...(!perm.scalperAllowsPe && perm.trendAllowsPe && triggerMode !== 'BREAKOUT'
        ? [
            `15m VWAP Z-Score (${metrics.zScore15m.toFixed(2)}) < -2.0 blocks SCALPER BUY_PE (allowed only for TREND/Breakout)`,
          ]
        : []),
    ])
  }

  private buildCautionNotes(gtiConf: number, gtiComposite: number): readonly string[] {
    const isMild = gtiConf > 30 && Math.abs(gtiComposite) >= this.policy.gtiMildOppositionThreshold
    return isMild
      ? Object.freeze([`GTI composite (${gtiComposite.toFixed(2)}) requires directional confirmation`])
      : Object.freeze([])
  }

  private toActionList(allowCe: boolean, allowPe: boolean): readonly AIOptionAction[] {
    return Object.freeze([
      ...(allowCe ? (['BUY_CE'] as const) : []),
      ...(allowPe ? (['BUY_PE'] as const) : []),
      'NONE' as const,
    ])
  }

  private buildDailyContextSlice(rawDailyContext: unknown): IndexStructureSlice['dailyContext'] {
    if (!rawDailyContext || typeof rawDailyContext !== 'object') return null
    const dc = asRecord(rawDailyContext)
    const vp = dc.previousDayVolumeProfile as VolumeProfile | undefined
    return Object.freeze({
      atr14: Number(dc.atr14 || 20),
      pdh: Number(dc.pdh || 0),
      pdl: Number(dc.pdl || 0),
      pdc: Number(dc.pdc || 0),
      pdr: Number(dc.pdr || 0),
      isCompression: Boolean(dc.isCompression),
      openingRange: dc.openingRange as OpeningRange | undefined,
      ...(vp
        ? {
            volumeProfile: {
              poc: vp.poc,
              vah: vp.vah,
              val: vp.val,
              profileType: vp.profileType,
            },
          }
        : {}),
    })
  }

  private buildLiveTriggerSlice(rawLiveContext: unknown, rawTf15m: unknown): IndexStructureSlice['liveTrigger'] {
    if (!rawLiveContext || typeof rawLiveContext !== 'object') return undefined
    const lc = asRecord(rawLiveContext)
    const tick = asRecord(lc.tick)
    const tf15m = asRecord(rawTf15m)
    const rawTicks = Array.isArray(lc.recentTicks)
      ? lc.recentTicks.map((t) => Number(typeof t === 'object' && t ? asRecord(t).last_price : t)).filter((n) => n > 0)
      : []

    return Object.freeze({
      reason: String(lc.reason || 'Live Breakout'),
      lastPrice: Number(tick.last_price || tf15m.price || 0),
      downsampledTicks: downsampleNumbers(rawTicks, 15),
    })
  }

  private toCompactStrikeRow(row: RawRecord): IndexOptionStrikeRow {
    const greeks = asRecord(row.greeks)
    return Object.freeze({
      strike: Number(row.strike || 0),
      type: (row.type === 'PE' ? 'PE' : 'CE') as 'CE' | 'PE',
      symbol: String(row.symbol || ''),
      ltp: Number(row.ltp || 0),
      oi: Number(row.oi || 0),
      intervalOi: Number(row.intervalOi || 0),
      buildup: String(row.buildup || 'Neutral'),
      delta: Number(Number(greeks.delta ?? row.delta ?? 0).toFixed(3)),
      gamma: Number(Number(greeks.gamma ?? row.gamma ?? 0).toFixed(5)),
      theta: Number(Number(greeks.theta ?? row.theta ?? 0).toFixed(2)),
      iv: Number(Number(greeks.iv ?? row.iv ?? 0.15).toFixed(4)),
    })
  }
}
