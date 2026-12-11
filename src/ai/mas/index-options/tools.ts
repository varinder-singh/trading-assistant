import type { AIOptionAction, AISuccessResponse, LLMToolDefinition, TradingAgentType } from '../../types.js'
import type { CompactWaveTelemetryBundle } from '../../../types/analysis.js'
import { evaluateSessionHorizon } from '../core/mediator.js'
import { computeGuardianWaveTrailGuidance } from '../core/wave-guardrails.js'
import {
  DEFAULT_INDEX_OPTIONS_POLICY,
  type IndexOptionsBlackboard,
  type IndexOptionsPolicyConfig,
  type IndexPositionEvaluationHistoryEntry,
  type IndexPreFlightGates,
} from './types.js'
import type { IndexOptionsVerifier } from './blackboard.js'

export interface IndexSuggestedTradeGeometry {
  readonly suggestedEntry: number
  readonly suggestedStopLoss: number
  readonly suggestedTargets: readonly number[]
  readonly targetRiskRewardRatio: number
  readonly guidance: string
}

/**
 * Computes bounded, ATR-aware index continuation stop-loss and targets (>= 1.6R) when
 * verifyFinalIndexTradePlan rejects solely on Gate 2 geometry/R:R math so the Judge
 * can repair an aligned setup cleanly instead of defaulting to NO_TRADE.
 */
export function resolveBlackboardSpot(blackboard: IndexOptionsBlackboard): number {
  const liveSpot = blackboard.structureSlice.liveTrigger?.lastPrice
  if (liveSpot && liveSpot > 0) return liveSpot
  if (blackboard.optionsSlice.spotPrice > 0) return blackboard.optionsSlice.spotPrice
  return blackboard.structureSlice.tf15m.price
}

export function computeSuggestedIndexLevels(
  blackboard: IndexOptionsBlackboard,
  optionAction: 'BUY_CE' | 'BUY_PE',
  rawEntry: number,
  rawStopLoss: number
): IndexSuggestedTradeGeometry {
  const spot = resolveBlackboardSpot(blackboard)
  const entry = rawEntry > 0 && !Number.isNaN(rawEntry) ? rawEntry : spot
  const isPut = optionAction === 'BUY_PE'
  const bounds =
    blackboard.structureSlice.mode === 'swing'
      ? blackboard.policy.swingBounds
      : blackboard.activeAgent === 'TREND'
        ? blackboard.policy.trendBounds
        : blackboard.policy.scalperBounds

  const minSlDist = entry * Math.max(bounds.minSlPct, 0.001)
  const maxSlDist = entry * bounds.maxSlPct
  const atr = blackboard.structureSlice.tf15m.atr14 || entry * 0.0025
  const rawSlValid =
    rawStopLoss > 0 && !Number.isNaN(rawStopLoss) && (isPut ? rawStopLoss > entry : rawStopLoss < entry)
  const desiredSlDist = rawSlValid ? Math.abs(rawStopLoss - entry) : Math.max(atr * 1.5, entry * 0.002)
  const boundedSlDist = Math.min(Math.max(desiredSlDist, minSlDist), maxSlDist)
  const suggestedStopLoss = Number((isPut ? entry + boundedSlDist : entry - boundedSlDist).toFixed(2))

  const maxTargetDist = entry * bounds.maxTargetPct
  const rrGoal = Math.max(1.6, bounds.minRiskRewardRatio + 0.1)
  const t1Dist = Math.min(Math.max(boundedSlDist * rrGoal, minSlDist * rrGoal), maxTargetDist)
  const t2Dist = Math.min(Math.max(boundedSlDist * 2.4, t1Dist * 1.25), maxTargetDist)
  const suggestedTargets = [
    Number((isPut ? entry - t1Dist : entry + t1Dist).toFixed(2)),
    Number((isPut ? entry - t2Dist : entry + t2Dist).toFixed(2)),
  ]
  const actualRr = boundedSlDist > 0 ? Number((t1Dist / boundedSlDist).toFixed(2)) : bounds.minRiskRewardRatio

  return {
    suggestedEntry: entry,
    suggestedStopLoss,
    suggestedTargets,
    targetRiskRewardRatio: actualRr,
    guidance: `Use continuation index ${isPut ? 'downside' : 'upside'} targets (${suggestedTargets.join(', ')}) with stopLoss=${suggestedStopLoss} achieving ${actualRr}R and re-verify.`,
  }
}

export interface IndexPolicyGateValidationResult {
  readonly valid: boolean
  readonly isHardRiskVeto: boolean
  readonly errors: readonly string[]
  readonly computedRiskRewardRatio: number
}

/**
 * Enforces deterministic option math invariants (premium floors, call/put R:R ordering,
 * and bounded target multiples) independent of LLM arithmetic errors.
 */
export class IndexOptionsMathValidator {
  constructor(private readonly policy: IndexOptionsPolicyConfig = DEFAULT_INDEX_OPTIONS_POLICY) {}

  public validateCandidatePlan(
    decision: AISuccessResponse,
    spotPrice: number,
    agentType: TradingAgentType,
    mode: string,
    preFlightGates: IndexPreFlightGates,
    criticVerdict?: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  ): IndexPolicyGateValidationResult {
    if (decision.decision === 'NO_TRADE' || decision.optionAction === 'NONE') {
      return { valid: true, isHardRiskVeto: false, errors: [], computedRiskRewardRatio: 0 }
    }

    const hardVetoErrors = this.checkHardSafetyVeto(decision, agentType, preFlightGates, criticVerdict)
    if (hardVetoErrors.length > 0) {
      return { valid: false, isHardRiskVeto: true, errors: hardVetoErrors, computedRiskRewardRatio: 0 }
    }

    const bounds =
      mode === 'swing'
        ? this.policy.swingBounds
        : agentType === 'TREND'
          ? this.policy.trendBounds
          : this.policy.scalperBounds

    const entry = decision.entry || spotPrice
    const stopLoss = decision.stopLoss
    const isBearish = decision.optionAction === 'BUY_PE'
    const firstTarget = decision.targets?.[0]

    const mathErrors: (string | null)[] = [
      entry <= 0 ? 'Entry price must be positive index level' : null,
      !stopLoss || stopLoss < spotPrice * 0.85 || stopLoss > spotPrice * 1.15
        ? `stopLoss (${stopLoss}) is not on the underlying index scale near spot (${spotPrice})`
        : null,
      isBearish && stopLoss <= entry
        ? `BUY_PE requires index stopLoss (${stopLoss}) strictly ABOVE entry (${entry})`
        : null,
      !isBearish && stopLoss >= entry
        ? `BUY_CE requires index stopLoss (${stopLoss}) strictly BELOW entry (${entry})`
        : null,
    ]

    const slDistPct = entry > 0 ? Math.abs(stopLoss - entry) / entry : 0
    const distErrors: (string | null)[] = [
      slDistPct < bounds.minSlPct
        ? `stopLoss distance (${(slDistPct * 100).toFixed(3)}%) is tighter than minimum (${(bounds.minSlPct * 100).toFixed(2)}%)`
        : null,
      slDistPct > bounds.maxSlPct
        ? `stopLoss distance (${(slDistPct * 100).toFixed(2)}%) exceeds maximum (${(bounds.maxSlPct * 100).toFixed(2)}%) for ${agentType}`
        : null,
      !firstTarget
        ? 'At least one index target is required in targets[]'
        : isBearish && firstTarget >= entry
          ? `BUY_PE requires first target (${firstTarget}) strictly BELOW entry (${entry})`
          : !isBearish && firstTarget <= entry
            ? `BUY_CE requires first target (${firstTarget}) strictly ABOVE entry (${entry})`
            : Math.abs(firstTarget - entry) / entry > bounds.maxTargetPct
              ? `First target (${firstTarget}) exceeds max target distance (${(bounds.maxTargetPct * 100).toFixed(1)}%)`
              : null,
    ]

    const riskPts = Math.abs(entry - stopLoss)
    const rewardPts = firstTarget ? Math.abs(firstTarget - entry) : 0
    const computedRr = riskPts > 0 ? Number((rewardPts / riskPts).toFixed(2)) : 0
    const rrError =
      computedRr < bounds.minRiskRewardRatio
        ? `Computed R:R (${computedRr}) is below minimum (${bounds.minRiskRewardRatio}) for ${agentType}`
        : null

    const allErrors = [...mathErrors, ...distErrors, rrError].filter((e): e is string => e !== null)
    return {
      valid: allErrors.length === 0,
      isHardRiskVeto: false,
      errors: allErrors,
      computedRiskRewardRatio: computedRr,
    }
  }

  private checkHardSafetyVeto(
    decision: AISuccessResponse,
    agentType: TradingAgentType,
    preFlightGates: IndexPreFlightGates,
    criticVerdict?: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  ): string[] {
    if (criticVerdict === 'HARD_VETO') {
      return ['HARD_VETO: IndexAdversarialCriticAgent issued a terminal veto on this setup']
    }
    if (preFlightGates.isBlocked) {
      return [`PREFLIGHT_BLOCKED: ${preFlightGates.blockReasons.join('; ')}`]
    }
    if (decision.confidence < this.policy.minExecutionConfidence) {
      return [
        `CONFIDENCE_TOO_LOW: Decision confidence (${decision.confidence}%) is below minimum execution threshold (${this.policy.minExecutionConfidence}%)`,
      ]
    }

    const allowedForSetup =
      decision.setup === 'INSTITUTIONAL_TRAP'
        ? preFlightGates.trapAllowedActions
        : decision.setup === 'TREND_CONTINUATION'
          ? preFlightGates.allowedActions
          : agentType === 'TREND' || decision.setup === 'TRUE_BREAKOUT'
            ? preFlightGates.trendAllowedActions
            : preFlightGates.scalperAllowedActions

    if (!allowedForSetup.includes(decision.optionAction)) {
      return [
        `ACTION_FORBIDDEN_BY_GATE: ${decision.optionAction} is not permitted for ${agentType} (${decision.setup}). Allowed: [${allowedForSetup.join(', ')}]`,
      ]
    }
    return []
  }
}

/**
 * Supplies mutually exclusive, role-scoped tool sets for every Index Options agent so
 * no agent can invoke another specialist's domain tools or bypass MAS boundaries.
 */
export class IndexOptionsToolRegistry {
  /**
   * Exclusive tools for IndexStructureAgent to audit multi-timeframe spot trend,
   * VWAP/opening-range pivots, and volatility contraction strictly on index spot price.
   */
  public static buildStructureTools(blackboard: IndexOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectWaveAndSwings',
        description:
          'Returns the recent 15m swing points (HIGH/LOW), Elliott Wave Fibonacci retracement zones, and Wave 5 target.',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Number of recent swing points to inspect (1 to 10).' },
          },
          required: ['limit'],
        },
        execute: (args) => {
          const limit = Number(args.limit ?? 6)
          if (Number.isNaN(limit) || limit < 1 || limit > 20) {
            return {
              error: `Invalid limit parameter: ${String(args.limit)}`,
              attempts: 1,
              suggestion: 'Pass a numeric limit between 1 and 10.',
            }
          }
          const waveBundle = blackboard.waveBundle ?? blackboard.structureSlice.waveBundle ?? null
          return {
            advisoryOnly: true,
            wavePhase: blackboard.structureSlice.tf15m.wavePhase,
            wave5Target: blackboard.structureSlice.tf15m.wave5Target,
            fibZones: blackboard.structureSlice.tf15m.fibZones,
            recentSwings: blackboard.rawSwingPoints15m.slice(-Math.min(10, Math.round(limit))),
            ...(waveBundle
              ? {
                  waveBundle: {
                    tf15m: waveBundle.tf15m,
                    tf60m: waveBundle.tf1h,
                    tf5m: waveBundle.tf5m,
                    armCGuardrails: waveBundle.armCGuardrails,
                  },
                }
              : {}),
          }
        },
      },
      {
        name: 'getReversalQualityBreakdown',
        description:
          'Returns the Bullish and Bearish Reversal Quality Scores (0-5) and whether Playbook B (INSTITUTIONAL_TRAP) is permitted.',
        parameters: {
          type: 'object',
          properties: { direction: { type: 'string', description: 'BULLISH or BEARISH' } },
          required: ['direction'],
        },
        execute: (args) => {
          const dir = String(args.direction || 'BULLISH').toUpperCase()
          if (dir !== 'BULLISH' && dir !== 'BEARISH') {
            return {
              error: `Invalid direction "${dir}"`,
              attempts: 1,
              suggestion: 'Pass direction as "BULLISH" or "BEARISH".',
            }
          }
          const score =
            dir === 'BULLISH'
              ? blackboard.structureSlice.reversalScore.bullish
              : blackboard.structureSlice.reversalScore.bearish
          return {
            direction: dir,
            score,
            maxScore: 5,
            playbookBPermitted: score >= blackboard.policy.minTrapReversalScore,
            minimumRequired: blackboard.policy.minTrapReversalScore,
          }
        },
      },
      {
        name: 'inspectIndexSessionHorizon',
        description: 'Evaluates remaining intraday session time before EOD square-off to prevent late runway traps.',
        parameters: { type: 'object', properties: {} },
        execute: () => evaluateSessionHorizon(blackboard.structureSlice.istTime),
      },
    ]
  }

  /**
   * Exclusive tools for IndexOptionsFlowAgent to interrogate OI clusters, PCR skew,
   * gamma flip proximity, and option chain liquidity without touching equity or macro tools.
   */
  public static buildOptionsFlowTools(blackboard: IndexOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectIndexOptionChain',
        description: 'Inspects CE and PE option chain rows around a target strike price.',
        parameters: {
          type: 'object',
          properties: {
            centerStrike: { type: 'number', description: 'Center strike price (e.g. ATM strike).' },
            radiusStrikes: { type: 'number', description: 'Number of strikes above and below centerStrike (1 to 4).' },
          },
          required: ['centerStrike'],
        },
        execute: (args) => {
          const center = Number(args.centerStrike || blackboard.optionsSlice.atmStrike)
          if (center <= 0) {
            return {
              error: 'centerStrike must be a positive strike price',
              attempts: 1,
              suggestion: `Use atmStrike (${blackboard.optionsSlice.atmStrike}).`,
            }
          }
          const radius = Math.min(4, Math.max(1, Number(args.radiusStrikes ?? 2))) * blackboard.optionsSlice.strikeStep
          const matching = blackboard.rawOptionRows.filter((r) => Math.abs(r.strike - center) <= radius)
          return {
            centerStrike: center,
            strikeStep: blackboard.optionsSlice.strikeStep,
            rowsCount: matching.length,
            rows: matching,
          }
        },
      },
      {
        name: 'simulateIndexStrikePayoff',
        description:
          'Simulates option premium PnL using a 2nd-Order Taylor Expansion (Delta + 0.5*Gamma*dS^2 + Theta*dt) for a given index move.',
        parameters: {
          type: 'object',
          properties: {
            strike: { type: 'number', description: 'Option strike price' },
            optionType: { type: 'string', description: 'CE or PE' },
            expectedIndexMovePoints: { type: 'number', description: 'Signed index move in points' },
            holdingMinutes: { type: 'number', description: 'Expected holding period in minutes' },
          },
          required: ['strike', 'optionType', 'expectedIndexMovePoints', 'holdingMinutes'],
        },
        execute: (args) => {
          const strike = Number(args.strike)
          const optionType = String(args.optionType || 'CE').toUpperCase()
          const dS = Number(args.expectedIndexMovePoints || 0)
          const holdMins = Math.max(1, Number(args.holdingMinutes || 30))
          const row = blackboard.rawOptionRows.find((r) => r.strike === strike && r.type === optionType)
          if (!row) {
            return {
              error: `Option row not found for ${strike} ${optionType}`,
              attempts: 1,
              suggestion: `Choose a strike around ATM ${blackboard.optionsSlice.atmStrike}.`,
            }
          }
          const signedDelta = optionType === 'CE' ? Math.abs(row.delta) : -Math.abs(row.delta)
          const deltaContribution = signedDelta * dS
          const gammaContribution = 0.5 * row.gamma * dS * dS
          const thetaContribution = -Math.abs(row.theta) * (holdMins / 375)
          const projectedPremiumChange = deltaContribution + gammaContribution + thetaContribution
          const projectedLtp = Math.max(0.05, Number((row.ltp + projectedPremiumChange).toFixed(2)))
          return {
            symbol: row.symbol,
            currentLtp: row.ltp,
            projectedLtp,
            projectedPremiumChange: Number(projectedPremiumChange.toFixed(2)),
            breakdown: {
              deltaContribution: Number(deltaContribution.toFixed(2)),
              gammaContribution: Number(gammaContribution.toFixed(2)),
              thetaContribution: Number(thetaContribution.toFixed(2)),
            },
          }
        },
      },
      {
        name: 'inspectOptionVelocity',
        description:
          'Evaluates if an option contract has spiked excessively in the last 5 minutes to prevent top-tick chasing.',
        parameters: {
          type: 'object',
          properties: {
            strike: { type: 'number', description: 'Option strike' },
            optionType: { type: 'string', description: 'CE or PE' },
          },
          required: ['strike', 'optionType'],
        },
        execute: (args) => {
          const strike = Number(args.strike)
          const optionType = String(args.optionType || 'CE').toUpperCase()
          const row = blackboard.rawOptionRows.find((r) => r.strike === strike && r.type === optionType)
          const liveTicks = blackboard.structureSlice.liveTrigger?.downsampledTicks || []
          const tickSurgePct =
            liveTicks.length >= 2
              ? Number((((liveTicks[liveTicks.length - 1]! - liveTicks[0]!) / liveTicks[0]!) * 100).toFixed(2))
              : 0
          const isHyperExtended = Math.abs(tickSurgePct) > 0.15 || Boolean(row && row.iv > 35)
          const currentLtp = row ? row.ltp : 50
          const suggestedLimitPrice = Number((currentLtp * 0.9).toFixed(2))
          return {
            strike,
            optionType,
            currentLtp,
            recentIndexTickSurgePct: tickSurgePct,
            isHyperExtended,
            executionRecommendation: isHyperExtended ? 'QUEUE_PULLBACK_LIMIT' : 'ENTER_MARKET',
            suggestedLimitPrice: isHyperExtended ? suggestedLimitPrice : currentLtp,
            rationale: isHyperExtended
              ? `Spike surge detected (${tickSurgePct}% index impulse). Queue pending limit at ${suggestedLimitPrice}.`
              : 'Normal order book velocity. Market execution permitted.',
          }
        },
      },
      {
        name: 'inspectDynamicGreeksSurface',
        description:
          'Evaluates strike Delta, Theta burn, and low-denominator sensitivity to prevent sluggish deep OTM strikes.',
        parameters: {
          type: 'object',
          properties: {
            strike: { type: 'number', description: 'Candidate strike price' },
            optionType: { type: 'string', description: 'CE or PE' },
          },
          required: ['strike', 'optionType'],
        },
        execute: (args) => {
          const strike = Number(args.strike)
          const optionType = String(args.optionType || 'CE').toUpperCase()
          const row = blackboard.rawOptionRows.find((r) => r.strike === strike && r.type === optionType)
          const dte = blackboard.optionsSlice.daysToExpiry
          if (!row) {
            return {
              error: `Strike ${strike} ${optionType} not found in active chain.`,
              attempts: 1,
              suggestion: `Select strike near ATM ${blackboard.optionsSlice.atmStrike}.`,
            }
          }
          const isDeltaLowRisk = Math.abs(row.delta) < 0.35 && dte >= 1.0
          const safeAlternative = blackboard.rawOptionRows.find(
            (r) => r.type === optionType && Math.abs(r.delta) >= 0.45 && Math.abs(r.delta) <= 0.6
          )
          return {
            strike: row.strike,
            optionType: row.type,
            ltp: row.ltp,
            delta: row.delta,
            gamma: row.gamma,
            theta: row.theta,
            daysToExpiry: dte,
            isDeltaLowRisk,
            recommendedStrike: isDeltaLowRisk && safeAlternative ? safeAlternative.strike : row.strike,
            rationale: isDeltaLowRisk
              ? `Delta (${row.delta.toFixed(2)}) is sluggish (<0.35 on ${dte.toFixed(1)} DTE). Switch to ATM ${safeAlternative?.strike ?? blackboard.optionsSlice.atmStrike}.`
              : `Delta (${row.delta.toFixed(2)}) is optimal for responsive profit ratchet execution.`,
          }
        },
      },
    ]
  }

  /**
   * Exclusive tools for IndexMacroGtiAgent to weigh India VIX, FII/DII net flows,
   * USD/INR, and constituent breadth before green-lighting index directional beta.
   */
  public static buildMacroTools(blackboard: IndexOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectGtiComponents',
        description:
          'Returns the 5 underlying institutional GTI components (volumeAnomaly, cvd, vwapDeviation, oiSignal, smartMoneyFlow).',
        parameters: { type: 'object', properties: {} },
        execute: () => ({
          gtiScore: blackboard.macroSlice.gtiScore ?? {
            composite: 0,
            classification: 'NEUTRAL',
            confidence: 0,
            components: {},
          },
        }),
      },
      {
        name: 'inspectVixAndNewsRegime',
        description: 'Evaluates India VIX regime distance to circuit breaker and headlines sentiment alignment.',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          const vix = blackboard.macroSlice.vix
          const regime = vix.current > 22 ? 'EXTREME' : vix.current > 16 ? 'ELEVATED' : 'CALM'
          return {
            vixCurrent: vix.current,
            vixChange: vix.change,
            vixRegime: regime,
            circuitBreakerThreshold: blackboard.policy.maxVixAllowed,
            headroomToCircuitBreaker: Number((blackboard.policy.maxVixAllowed - vix.current).toFixed(2)),
            newsSentiment: blackboard.macroSlice.newsSentiment,
          }
        },
      },
    ]
  }

  /**
   * Exclusive tools for IndexAdversarialCriticAgent to stress-test theta decay, IV crush,
   * VIX spikes, and expiry squeeze risks against proposed option entries.
   */
  public static buildCriticTools(blackboard: IndexOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'queryIndexRegimeFailures',
        description:
          'Returns untrusted episodic memory context and pre-flight gate warnings for the active index regime.',
        parameters: { type: 'object', properties: {} },
        execute: () => ({
          memoryData: blackboard.memoryContextTagged.value,
          trustLabel: blackboard.memoryContextTagged.trustLabel,
          preFlightBlockReasons: blackboard.preFlightGates.blockReasons,
          preFlightCautionNotes: blackboard.preFlightGates.cautionNotes,
        }),
      },
      {
        name: 'verifyIndexPreFlightAndRRMargin',
        description:
          'Checks proposed index entry, stopLoss, and target against Pre-Flight Gates and regime R:R bounds before issuing a Critic verdict.',
        parameters: {
          type: 'object',
          properties: {
            optionAction: { type: 'string', description: 'BUY_CE or BUY_PE' },
            entry: { type: 'number', description: 'Index entry price' },
            stopLoss: { type: 'number', description: 'Index stopLoss level' },
            firstTarget: { type: 'number', description: 'First index target level' },
          },
          required: ['optionAction', 'entry', 'stopLoss', 'firstTarget'],
        },
        execute: (args) => {
          const validator = new IndexOptionsMathValidator(blackboard.policy)
          const rawSetup = blackboard.structureEnvelope?.handoff.claim.setup
          const effectiveSetup =
            rawSetup && rawSetup !== 'NONE'
              ? rawSetup
              : blackboard.structureSlice.liveTrigger
                ? 'TRUE_BREAKOUT'
                : 'TRUE_BREAKOUT'
          const candidate: AISuccessResponse = {
            decision: 'BUY',
            optionAction: (String(args.optionAction) === 'BUY_PE' ? 'BUY_PE' : 'BUY_CE') as AIOptionAction,
            setup: effectiveSetup,
            macroTrend: 'SIDEWAYS',
            instrument: 'OPTIONS',
            strike: blackboard.optionsSlice.atmStrike,
            entry: Number(args.entry),
            stopLoss: Number(args.stopLoss),
            targets: [Number(args.firstTarget)],
            riskRewardRatio: 1.5,
            confidence: 80,
            reason: 'Critic pre-mortem verification check',
          }
          const validation = validator.validateCandidatePlan(
            candidate,
            resolveBlackboardSpot(blackboard),
            blackboard.activeAgent,
            blackboard.structureSlice.mode,
            blackboard.preFlightGates
          )
          return {
            ...validation,
            isRepairableGeometryOnly: !validation.valid && !validation.isHardRiskVeto,
          }
        },
      },
    ]
  }

  /**
   * Exclusive tools for IndexDialecticCouncilAgent to weigh peer credence and re-verify
   * disputed option claims when upstream specialists diverge.
   */
  public static buildCouncilTools(
    blackboard: IndexOptionsBlackboard,
    verifier: IndexOptionsVerifier
  ): LLMToolDefinition[] {
    return [
      {
        name: 'auditSpecialistAlignment',
        description:
          'Audits verified citation acceptance, CP-WBFT credence weights, conflict matrix, and strict quorum across all specialists.',
        parameters: { type: 'object', properties: {} },
        execute: () => ({
          conflictMatrix: blackboard.conflictMatrix ?? null,
          criticVerdict: blackboard.criticEnvelope?.handoff.claim.verdict ?? null,
          specialists: {
            structure: blackboard.structureEnvelope
              ? {
                  bias: blackboard.structureEnvelope.handoff.claim.bias,
                  confidence: blackboard.structureEnvelope.handoff.claim.confidence,
                  credenceWeight: verifier.credence.getWeight('IndexStructureAgent'),
                  verifiedCitations: blackboard.structureEnvelope.handoff.acceptance.verifiedCitations,
                  uncertainty: blackboard.structureEnvelope.handoff.uncertainty,
                }
              : null,
            options: blackboard.optionsEnvelope
              ? {
                  bias: blackboard.optionsEnvelope.handoff.claim.bias,
                  confidence: blackboard.optionsEnvelope.handoff.claim.confidence,
                  credenceWeight: verifier.credence.getWeight('IndexOptionsFlowAgent'),
                  verifiedCitations: blackboard.optionsEnvelope.handoff.acceptance.verifiedCitations,
                  uncertainty: blackboard.optionsEnvelope.handoff.uncertainty,
                }
              : null,
            macro: blackboard.macroEnvelope
              ? {
                  bias: blackboard.macroEnvelope.handoff.claim.bias,
                  confidence: blackboard.macroEnvelope.handoff.claim.confidence,
                  vetoRecommended: blackboard.macroEnvelope.handoff.claim.vetoRecommended,
                  credenceWeight: verifier.credence.getWeight('IndexMacroGtiAgent'),
                  verifiedCitations: blackboard.macroEnvelope.handoff.acceptance.verifiedCitations,
                }
              : null,
          },
        }),
      },
    ]
  }

  /**
   * Exclusive tools for IndexConsensusJudgeAgent to audit R:R math, DTE/horizon caps,
   * and final contract coherence before committing an Index Options verdict.
   */
  public static buildJudgeTools(blackboard: IndexOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'verifyFinalIndexTradePlan',
        description:
          'Deterministically validates the final candidate Index Options trade plan against Gate 1 Hard Vetoes and Gate 2 SL/Target/R:R math bounds.',
        parameters: {
          type: 'object',
          properties: {
            decision: { type: 'string', description: 'BUY or NO_TRADE' },
            optionAction: { type: 'string', description: 'BUY_CE, BUY_PE, or NONE' },
            setup: { type: 'string', description: 'TRUE_BREAKOUT, INSTITUTIONAL_TRAP, TREND_CONTINUATION, or NONE' },
            confidence: { type: 'number', description: 'Confidence 0-100' },
            entry: { type: 'number', description: 'Index entry level' },
            stopLoss: { type: 'number', description: 'Index stopLoss level' },
            firstTarget: { type: 'number', description: 'First index target level' },
          },
          required: ['decision', 'optionAction', 'confidence', 'entry', 'stopLoss', 'firstTarget'],
        },
        execute: (args) => {
          const validator = new IndexOptionsMathValidator(blackboard.policy)
          const optionAction = String(args.optionAction || 'NONE') as AIOptionAction
          const decision = String(args.decision || 'NO_TRADE') as AISuccessResponse['decision']
          const candidate: AISuccessResponse = {
            decision,
            optionAction,
            setup: String(args.setup || 'NONE') as AISuccessResponse['setup'],
            macroTrend: blackboard.structureSlice.tf15m.trend,
            instrument: 'OPTIONS',
            strike: blackboard.optionsSlice.atmStrike || null,
            entry: Number(args.entry),
            stopLoss: Number(args.stopLoss),
            targets: [Number(args.firstTarget)],
            riskRewardRatio: 1.5,
            confidence: Number(args.confidence ?? 0),
            reason: 'Judge pre-emission verification',
          }
          const validation = validator.validateCandidatePlan(
            candidate,
            resolveBlackboardSpot(blackboard),
            blackboard.activeAgent,
            blackboard.structureSlice.mode,
            blackboard.preFlightGates,
            blackboard.criticEnvelope?.handoff.claim.verdict
          )
          const needsGeometryHint =
            !validation.valid && !validation.isHardRiskVeto && (optionAction === 'BUY_CE' || optionAction === 'BUY_PE')
          return {
            ...validation,
            ...(needsGeometryHint
              ? {
                  suggestedGeometry: computeSuggestedIndexLevels(
                    blackboard,
                    optionAction,
                    candidate.entry,
                    candidate.stopLoss
                  ),
                }
              : {}),
          }
        },
      },
    ]
  }

  /**
   * Exclusive tools for IndexPositionGuardianAgent to evaluate open index option thesis
   * decay, theta erosion, and dynamic trailing stops without reusing entry-stage tools.
   */
  public static buildPositionGuardianTools(params: {
    openPosition: Record<string, unknown>
    marketData: Record<string, unknown>
    history: readonly IndexPositionEvaluationHistoryEntry[]
  }): LLMToolDefinition[] {
    return [
      {
        name: 'inspectOpenIndexPositionMetrics',
        description:
          'Computes unrealized gain %, incubation elapsed minutes (< 5m guard), underlying VWAP alignment, Wave 5 distance, and monotonic SL check.',
        parameters: {
          type: 'object',
          properties: {
            candidateStopLoss: { type: 'number', description: 'Optional candidate new index stopLoss to validate' },
          },
        },
        execute: (args) => {
          const entryPrice = Number(params.openPosition.entryPrice || 0)
          const currentPrice = Number(params.openPosition.currentPrice || params.openPosition.ltp || 0)
          const gainPct = entryPrice > 0 ? Number((((currentPrice - entryPrice) / entryPrice) * 100).toFixed(2)) : 0
          const entryTs = params.openPosition.timestamp ? new Date(String(params.openPosition.timestamp)).getTime() : 0
          const elapsedMins = entryTs > 0 ? Number(((Date.now() - entryTs) / 60000).toFixed(1)) : 999
          const spotPrice = Number(params.marketData.price || 0)
          const vwap = Number(params.marketData.vwap || 0)
          const currentIndexSl = Number(params.openPosition.indexStopLoss || 0)
          const candidateSl = args.candidateStopLoss !== undefined ? Number(args.candidateStopLoss) : null
          const symbolStr = String(params.openPosition.symbol || '')
          const isCe = symbolStr.endsWith('CE')

          const isMonotonicRatchet =
            candidateSl === null || currentIndexSl <= 0
              ? true
              : isCe
                ? candidateSl >= currentIndexSl
                : candidateSl <= currentIndexSl

          const indexEntry = Number(
            params.openPosition.indexEntry || params.openPosition.spotEntry || params.marketData.spotEntry || 0
          )
          const unrealizedSpotMovePct =
            indexEntry > 0 && spotPrice > 0
              ? Math.max(0, (isCe ? spotPrice - indexEntry : indexEntry - spotPrice) / indexEntry)
              : gainPct > 0
                ? Math.min(0.01, (gainPct / 100) * 0.05)
                : 0
          const waveBundle = (params.marketData.waveBundle as CompactWaveTelemetryBundle | undefined) ?? null
          const waveTrailGuidance = computeGuardianWaveTrailGuidance(waveBundle, unrealizedSpotMovePct)

          return {
            symbol: symbolStr,
            optionType: isCe ? 'CE' : 'PE',
            gainPct,
            t1Hit: Boolean(params.openPosition.t1Hit),
            elapsedMins,
            inIncubationWindow: elapsedMins < 5 && !params.openPosition.t1Hit,
            spotPrice,
            vwap,
            spotAboveVwap: vwap > 0 ? spotPrice >= vwap : null,
            currentIndexStopLoss: currentIndexSl || null,
            candidateSlMonotonic: isMonotonicRatchet,
            priorChecksCount: params.history.length,
            waveTrailGuidance,
          }
        },
      },
    ]
  }
}
