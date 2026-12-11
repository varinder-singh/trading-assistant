import type { AISuccessResponse, LLMToolDefinition } from '../../types.js'
import type { CompactWaveTelemetryBundle } from '../../../types/analysis.js'
import { evaluateSessionHorizon } from '../core/mediator.js'
import { auditEntryStructureProximity } from '../core/structure-entry-audit.js'
import { computeGuardianWaveTrailGuidance, evaluateArmCOption1Blocks } from '../core/wave-guardrails.js'
import type { CashEquityVerifier } from './blackboard.js'
import {
  DEFAULT_CASH_EQUITY_POLICY,
  type CashEquityAction,
  type CashEquityBlackboard,
  type CashEquityPolicyConfig,
  type CashEquityPreFlightGates,
  type EquityPositionEvaluationHistoryEntry,
} from './types.js'

export interface CashEquityValidationResult {
  readonly valid: boolean
  readonly isHardRiskVeto: boolean
  readonly errors: readonly string[]
  readonly computedRiskRewardRatio: number
}

/**
 * Validates spot stock entry, stop-loss, and target geometry (no premium or strike fields)
 * plus shortability rules so LLM arithmetic errors cannot invert equity R:R bounds.
 */
export class CashEquityMathValidator {
  constructor(private readonly policy: CashEquityPolicyConfig = DEFAULT_CASH_EQUITY_POLICY) {}

  public validateCandidatePlan(params: {
    decision: AISuccessResponse
    spotPrice: number
    mode: string
    preFlightGates: CashEquityPreFlightGates
    criticVerdict?: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO' | undefined
  }): CashEquityValidationResult {
    const { decision, spotPrice, mode, preFlightGates, criticVerdict } = params
    if (decision.decision === 'NO_TRADE' || decision.optionAction === 'NONE') {
      return { valid: true, isHardRiskVeto: false, errors: [], computedRiskRewardRatio: 0 }
    }

    const hardVetoErrors = this.checkHardSafetyVeto(decision, preFlightGates, criticVerdict)
    if (hardVetoErrors.length > 0) {
      return { valid: false, isHardRiskVeto: true, errors: hardVetoErrors, computedRiskRewardRatio: 0 }
    }

    const bounds = mode === 'swing' ? this.policy.swingBounds : this.policy.intradayBounds
    const entry = decision.entry || spotPrice
    const stopLoss = decision.stopLoss
    const isShort = decision.optionAction === 'SELL_EQUITY' || decision.decision === 'SELL'
    const firstTarget = decision.targets?.[0]

    const mathErrors: (string | null)[] = [
      entry <= 0 ? 'Entry price must be positive stock price' : null,
      !stopLoss || stopLoss < spotPrice * 0.85 || stopLoss > spotPrice * 1.15
        ? `stopLoss (${stopLoss}) is outside reasonable range near spot (${spotPrice})`
        : null,
      isShort && stopLoss <= entry
        ? `SELL_EQUITY requires stopLoss (${stopLoss}) strictly ABOVE entry (${entry})`
        : null,
      !isShort && stopLoss >= entry
        ? `BUY_EQUITY requires stopLoss (${stopLoss}) strictly BELOW entry (${entry})`
        : null,
    ]

    const slDistPct = entry > 0 ? Math.abs(stopLoss - entry) / entry : 0
    const distErrors: (string | null)[] = [
      slDistPct < bounds.minSlPct
        ? `stopLoss distance (${(slDistPct * 100).toFixed(2)}%) is tighter than minimum (${(bounds.minSlPct * 100).toFixed(2)}%)`
        : null,
      slDistPct > bounds.maxSlPct
        ? `stopLoss distance (${(slDistPct * 100).toFixed(2)}%) exceeds maximum (${(bounds.maxSlPct * 100).toFixed(2)}%)`
        : null,
      !firstTarget
        ? 'At least one equity target is required in targets[]'
        : isShort && firstTarget >= entry
          ? `SELL_EQUITY requires first target (${firstTarget}) strictly BELOW entry (${entry})`
          : !isShort && firstTarget <= entry
            ? `BUY_EQUITY requires first target (${firstTarget}) strictly ABOVE entry (${entry})`
            : Math.abs(firstTarget - entry) / entry > bounds.maxTargetPct
              ? `First target (${firstTarget}) exceeds max target distance (${(bounds.maxTargetPct * 100).toFixed(1)}%)`
              : null,
    ]

    const riskPts = Math.abs(entry - stopLoss)
    const rewardPts = firstTarget ? Math.abs(firstTarget - entry) : 0
    const computedRr = riskPts > 0 ? Number((rewardPts / riskPts).toFixed(2)) : 0
    const rrError =
      computedRr < bounds.minRiskRewardRatio
        ? `Computed R:R (${computedRr}) is below minimum (${bounds.minRiskRewardRatio}) for Cash Equity`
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
    preFlightGates: CashEquityPreFlightGates,
    criticVerdict?: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  ): string[] {
    if (criticVerdict === 'HARD_VETO') {
      return ['HARD_VETO: EquityAdversarialCriticAgent issued a terminal veto on this setup']
    }
    if (preFlightGates.isBlocked) {
      return [`PREFLIGHT_BLOCKED: ${preFlightGates.blockReasons.join('; ')}`]
    }
    if (decision.confidence < this.policy.minExecutionConfidence) {
      return [
        `CONFIDENCE_TOO_LOW: Decision confidence (${decision.confidence}%) is below minimum (${this.policy.minExecutionConfidence}%)`,
      ]
    }

    const action = decision.optionAction as CashEquityAction
    if (action !== 'BUY_EQUITY' && action !== 'SELL_EQUITY') {
      return [`INVALID_EQUITY_ACTION: "${decision.optionAction}" is not valid in CashEquityMAS`]
    }
    if (!preFlightGates.allowedActions.includes(action)) {
      return [`ACTION_FORBIDDEN_BY_GATE: ${action} is not permitted (${preFlightGates.blockReasons.join('; ')})`]
    }
    return []
  }
}

/**
 * Supplies disjoint, options-free tool sets per Cash Equity agent role so equity analysis
 * remains pure across NSE and US Alpaca markets with zero F&O leakage.
 */
/**
 * Computes bounded, ATR-aware continuation stop-loss and targets (>= 1.6R) when an
 * LLM Judge emits a Gate 2 R:R error on breakout/breakdown setups.
 */
function computeSuggestedEquityLevels(
  blackboard: CashEquityBlackboard,
  action: 'BUY_EQUITY' | 'SELL_EQUITY',
  rawEntry: number,
  rawStopLoss: number
) {
  const spot = blackboard.structureSlice.tf15m.price
  const entry = rawEntry > 0 && !Number.isNaN(rawEntry) ? rawEntry : spot
  const isShort = action === 'SELL_EQUITY'
  const bounds =
    blackboard.structureSlice.mode === 'swing' ? blackboard.policy.swingBounds : blackboard.policy.intradayBounds
  const minSlDist = entry * Math.max(bounds.minSlPct, 0.005)
  const maxSlDist = entry * bounds.maxSlPct
  const atr = blackboard.structureSlice.tf15m.atr14 || entry * 0.008
  const rawSlValid =
    rawStopLoss > 0 && !Number.isNaN(rawStopLoss) && (isShort ? rawStopLoss > entry : rawStopLoss < entry)
  const desiredSlDist = rawSlValid ? Math.abs(rawStopLoss - entry) : Math.max(atr * 1.5, entry * 0.008)
  const boundedSlDist = Math.min(Math.max(desiredSlDist, minSlDist), maxSlDist)
  const suggestedStopLoss = Number((isShort ? entry + boundedSlDist : entry - boundedSlDist).toFixed(2))

  const maxTargetDist = entry * bounds.maxTargetPct
  const t1Dist = Math.min(Math.max(boundedSlDist * 1.6, entry * 0.008), maxTargetDist)
  const t2Dist = Math.min(Math.max(boundedSlDist * 2.4, t1Dist * 1.2), maxTargetDist)
  const suggestedTargets = [
    Number((isShort ? entry - t1Dist : entry + t1Dist).toFixed(2)),
    Number((isShort ? entry - t2Dist : entry + t2Dist).toFixed(2)),
  ]
  const actualRr = boundedSlDist > 0 ? Number((t1Dist / boundedSlDist).toFixed(2)) : bounds.minRiskRewardRatio

  return {
    suggestedEntry: entry,
    suggestedStopLoss,
    suggestedTargets,
    targetRiskRewardRatio: actualRr,
    guidance: `Use continuation ${isShort ? 'downside' : 'upside'} targets (${suggestedTargets.join(', ')}) achieving ${actualRr}R and re-verify.`,
  }
}

export class CashEquityToolRegistry {
  /**
   * Exclusive tools for EquityStructureAgent to inspect multi-timeframe stock price action,
   * VWAP/volume expansion, and support/resistance without benchmark or option bias.
   */
  public static buildStructureTools(blackboard: CashEquityBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectEquitySwingsAndVwap',
        description: 'Returns recent 15m swing points (<=10), PDH/PDL/PDC, ATP vs 15m VWAP spread %, and 5m/15m RSI.',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Number of recent swing points (1 to 10).' },
          },
          required: ['limit'],
        },
        execute: (args) => {
          const limit = Number(args.limit ?? 6)
          if (Number.isNaN(limit) || limit < 1 || limit > 20) {
            return { error: `Invalid limit: ${String(args.limit)}`, attempts: 1, suggestion: 'Pass 1 to 10.' }
          }
          const s = blackboard.structureSlice
          const price = s.tf15m.price
          const atpSpreadPct =
            s.microstructure.atp > 0
              ? Number((((price - s.microstructure.atp) / s.microstructure.atp) * 100).toFixed(2))
              : 0
          const entryAlignment = auditEntryStructureProximity({
            price,
            support: s.tf15m.support,
            resistance: s.tf15m.resistance,
            vwap: s.tf15m.vwap,
            atr14: s.tf15m.atr14,
            dayHigh: s.microstructure.dayHigh ?? 0,
            dayLow: s.microstructure.dayLow ?? 0,
          })
          return {
            symbol: s.symbol,
            currency: s.currency,
            price,
            atp: s.microstructure.atp,
            atpSpreadPct,
            vwap15m: s.tf15m.vwap,
            rsi15m: s.tf15m.rsi14,
            rsi5m: s.tf5m.rsi14,
            entryAlignment,
            dailyLevels: s.dailyContext,
            recentSwings: blackboard.rawSwingPoints15m.slice(-Math.min(10, Math.round(limit))),
          }
        },
      },
      {
        name: 'inspectEquityWaveConfluence',
        description:
          'Returns compressed 60m/15m/5m Wave+Fib+RSI V2 confluence telemetry, Golden Zone pullback context, and Arm C guardrail flags.',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          const waveBundle = blackboard.waveBundle ?? blackboard.structureSlice.waveBundle
          const triggerMode = blackboard.triggerMode ?? blackboard.structureSlice.triggerMode ?? 'BREAKOUT'
          const wave2Context = blackboard.wave2Context ?? blackboard.structureSlice.wave2Context ?? null
          if (!waveBundle) {
            return {
              available: false,
              triggerMode,
              wave2Context,
              message: 'MTF Wave+Fib+RSI V2 telemetry unavailable; use swing/VWAP confluence instead.',
            }
          }
          return {
            available: true,
            triggerMode,
            wave2Context,
            tf15m: waveBundle.tf15m,
            tf60m: waveBundle.tf1h,
            tf5m: waveBundle.tf5m,
            armCGuardrails: waveBundle.armCGuardrails,
          }
        },
      },
      {
        name: 'inspectEquityMicrostructure',
        description:
          'Returns real-time tape microstructure: 5m volume surge ratio, Order Book Imbalance (OBI), day change %, and rolling 1m volume buckets.',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          const m = blackboard.structureSlice.microstructure
          const price = blackboard.structureSlice.tf15m.price
          const dayRangePos =
            m.dayHigh && m.dayLow && m.dayHigh > m.dayLow
              ? Number(((price - m.dayLow) / (m.dayHigh - m.dayLow)).toFixed(2))
              : null
          return {
            symbol: blackboard.symbol,
            volumeSurgeRatio: m.volumeSurgeRatio,
            obi: m.obi,
            changePct: m.changePct,
            minuteBuckets: m.minuteBuckets,
            dayRangePosition: dayRangePos,
            isStrongBuyTape: m.volumeSurgeRatio >= 2.0 && m.obi > 0 && price > m.atp,
            isStrongSellTape: m.volumeSurgeRatio >= 2.0 && m.obi < 0 && price < m.atp,
          }
        },
      },
      {
        name: 'inspectEquitySessionHorizon',
        description:
          'Evaluates remaining session time before mandatory intraday square-off in the active market timezone.',
        parameters: { type: 'object', properties: {} },
        execute: () => evaluateSessionHorizon(blackboard.structureSlice.sessionTime, blackboard.marketId),
      },
    ]
  }

  /**
   * Exclusive tools for EquityBenchmarkAgent to gauge relative strength vs market benchmark
   * (NIFTY/SPY), VIX regime, and cash liquidity/shortability constraints.
   */
  public static buildBenchmarkTools(blackboard: CashEquityBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectBenchmarkRelativeStrength',
        description:
          'Evaluates stock trend alignment and relative strength alpha against the regional market benchmark (e.g. NIFTY or SPY).',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          const tf15m = blackboard.structureSlice.tf15m
          const bench = blackboard.benchmarkSlice.benchmark
          const isAboveVwap = tf15m.price > tf15m.vwap
          const trend = (bench?.trend15m || 'SIDEWAYS').toUpperCase()
          const isBull = trend.includes('BULL')
          const isBear = trend.includes('BEAR')
          const isDivergent = (isAboveVwap && isBear) || (!isAboveVwap && isBull)

          return {
            symbol: blackboard.symbol,
            marketId: blackboard.marketId,
            benchmarkSymbol: bench?.symbol ?? 'NONE',
            benchmarkTrend: bench?.trend15m ?? 'NONE',
            benchmarkRsi15m: bench?.rsi15m ?? null,
            relativeStrengthAlpha: bench?.relativeStrength ?? 0,
            stockVsVwap: isAboveVwap ? 'ABOVE' : 'BELOW',
            alignment: !bench
              ? 'NO_BENCHMARK'
              : isDivergent
                ? 'DIVERGENT'
                : isBull || isBear
                  ? 'ALIGNED'
                  : 'PERMISSIVE_SIDEWAYS',
            recommendation:
              !isAboveVwap && isBull
                ? 'VETO_COUNTER_TREND_SHORT'
                : isAboveVwap && isBear
                  ? 'CAUTION_COUNTER_TREND_LONG'
                  : 'ALLOW',
          }
        },
      },
      {
        name: 'inspectMarketVolatilityRegime',
        description:
          'Evaluates market-specific volatility index (India VIX, CBOE VIX, etc.) and news sentiment alignment.',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          const vol = blackboard.benchmarkSlice.volatility
          const regime =
            vol.current >= vol.circuitBreakerThreshold
              ? 'EXTREME'
              : vol.current >= vol.elevatedThreshold
                ? 'ELEVATED'
                : 'CALM'
          return {
            marketId: blackboard.marketId,
            volatilitySymbol: vol.symbol,
            volatilityName: vol.name,
            current: vol.current,
            change: vol.change,
            regime,
            headroomToCircuitBreaker: Number((vol.circuitBreakerThreshold - vol.current).toFixed(2)),
            newsSentiment: blackboard.benchmarkSlice.newsSentiment,
          }
        },
      },
    ]
  }

  /**
   * Exclusive tools for EquityAdversarialCriticAgent to probe false-breakout exhaustion,
   * overhead supply traps, and macro/liquidity headwinds on cash equity entries.
   */
  public static buildCriticTools(blackboard: CashEquityBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'queryEquityRegimeFailures',
        description:
          'Returns untrusted episodic memory context and per-direction permissions (BUY_EQUITY vs SELL_EQUITY).',
        parameters: { type: 'object', properties: {} },
        execute: () => ({
          memoryData: blackboard.memoryContextTagged.value,
          trustLabel: blackboard.memoryContextTagged.trustLabel,
          directionalPermissions: {
            BUY_EQUITY: blackboard.preFlightGates.longGate,
            SELL_EQUITY: blackboard.preFlightGates.shortGate,
          },
          preFlightCautionNotes: blackboard.preFlightGates.cautionNotes,
        }),
      },
      {
        name: 'verifyEquityRegulatoryRules',
        description:
          'Verifies market-specific shorting eligibility (NSE SEBI CNC vs MIS; US MARGIN vs CASH & shortable), circuit proximity, and RSI exhaustion.',
        parameters: {
          type: 'object',
          properties: {
            proposedAction: { type: 'string', description: 'BUY_EQUITY or SELL_EQUITY' },
          },
          required: ['proposedAction'],
        },
        execute: (args) => {
          const action = String(args.proposedAction || 'BUY_EQUITY').toUpperCase()
          const s = blackboard.structureSlice
          const isShort = action === 'SELL_EQUITY'
          const shortBlockedByHoldingMode =
            isShort &&
            ((blackboard.marketId === 'NSE' && blackboard.holdingMode === 'CNC') ||
              (blackboard.marketId !== 'NSE' && blackboard.holdingMode === 'CASH') ||
              !blackboard.shortable)
          const exhausted = isShort
            ? s.tf15m.rsi14 < blackboard.policy.minRsi15mForShort || s.tf5m.rsi14 < blackboard.policy.minRsi5mForShort
            : s.tf15m.rsi14 > blackboard.policy.maxRsi15mForLong || s.tf5m.rsi14 > blackboard.policy.maxRsi5mForLong

          return {
            marketId: blackboard.marketId,
            holdingMode: blackboard.holdingMode,
            shortable: blackboard.shortable,
            proposedAction: action,
            shortBlockedByHoldingMode,
            exhaustionDetected: exhausted,
            rsi15m: s.tf15m.rsi14,
            rsi5m: s.tf5m.rsi14,
            dayChangePct: s.microstructure.changePct,
            permitted:
              !shortBlockedByHoldingMode &&
              !exhausted &&
              blackboard.preFlightGates.allowedActions.includes(action as 'BUY_EQUITY' | 'SELL_EQUITY'),
          }
        },
      },
      {
        name: 'auditEquityWaveGuardrails',
        description:
          'Audits Arm C Wave+Fib+RSI V2 rules for Cash Equity (including morning 09:45-11:30 Wave 2 pullback counter-60m advisory exception).',
        parameters: {
          type: 'object',
          properties: {
            proposedAction: {
              type: 'string',
              enum: ['BUY_EQUITY', 'SELL_EQUITY'],
              description: 'Proposed cash equity direction',
            },
          },
          required: ['proposedAction'],
        },
        execute: (args) => {
          const action = String(args.proposedAction || 'BUY_EQUITY').toUpperCase()
          const waveBundle = blackboard.waveBundle ?? blackboard.structureSlice.waveBundle
          if (!waveBundle) {
            return {
              available: false,
              proposedAction: action,
              blocked: false,
              blockReasons: [],
              advisoryNotes: ['Wave+Fib+RSI V2 telemetry unavailable on this input.'],
            }
          }
          const evalRes = evaluateArmCOption1Blocks(waveBundle, {
            triggerMode: blackboard.triggerMode ?? blackboard.structureSlice.triggerMode,
            sessionTime: blackboard.structureSlice.sessionTime,
            allowMorningWave2Counter60Advisory: true,
          })
          const blockReasons = action === 'SELL_EQUITY' ? evalRes.blockShortReasons : evalRes.blockLongReasons
          return {
            available: true,
            proposedAction: action,
            blocked: blockReasons.length > 0,
            blockReasons,
            advisoryNotes: evalRes.advisoryNotes,
            armCGuardrails: waveBundle.armCGuardrails,
          }
        },
      },
    ]
  }

  /**
   * Exclusive tools for EquityDialecticCouncilAgent to weigh peer credence and verify
   * disputed stock structure vs benchmark claims before final adjudication.
   */
  public static buildCouncilTools(blackboard: CashEquityBlackboard, verifier: CashEquityVerifier): LLMToolDefinition[] {
    return [
      {
        name: 'auditEquitySpecialistAlignment',
        description:
          'Audits citation verification, CP-WBFT credence weights, and conflict matrix across equity specialists.',
        parameters: { type: 'object', properties: {} },
        execute: () => ({
          conflictMatrix: blackboard.conflictMatrix ?? null,
          criticVerdict: blackboard.criticEnvelope?.handoff.claim.verdict ?? null,
          specialists: {
            structure: blackboard.structureEnvelope
              ? {
                  bias: blackboard.structureEnvelope.handoff.claim.bias,
                  confidence: blackboard.structureEnvelope.handoff.claim.confidence,
                  credenceWeight: verifier.credence.getWeight('EquityStructureAgent'),
                  verifiedCitations: blackboard.structureEnvelope.handoff.acceptance.verifiedCitations,
                  uncertainty: blackboard.structureEnvelope.handoff.uncertainty,
                }
              : null,
            benchmark: blackboard.benchmarkEnvelope
              ? {
                  bias: blackboard.benchmarkEnvelope.handoff.claim.bias,
                  confidence: blackboard.benchmarkEnvelope.handoff.claim.confidence,
                  vetoRecommended: blackboard.benchmarkEnvelope.handoff.claim.vetoRecommended,
                  credenceWeight: verifier.credence.getWeight('EquityBenchmarkAgent'),
                }
              : null,
          },
        }),
      },
    ]
  }

  /**
   * Exclusive tools for EquityConsensusJudgeAgent to audit spot R:R, holding-mode horizon,
   * and final BUY/SELL/HOLD coherence for cash stock setups.
   */
  public static buildJudgeTools(blackboard: CashEquityBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'verifyFinalEquityTradePlan',
        description:
          'Deterministically validates candidate Cash Equity trade plan (BUY_EQUITY / SELL_EQUITY) against Gate 1 safety and Gate 2 unleveraged R:R bounds.',
        parameters: {
          type: 'object',
          properties: {
            decision: { type: 'string', description: 'BUY, SELL, or NO_TRADE' },
            optionAction: { type: 'string', description: 'BUY_EQUITY, SELL_EQUITY, or NONE' },
            setup: { type: 'string', description: 'TRUE_BREAKOUT, INSTITUTIONAL_TRAP, TREND_CONTINUATION, or NONE' },
            confidence: { type: 'number', description: 'Confidence 0-100' },
            entry: { type: 'number', description: 'Underlying stock entry price' },
            stopLoss: { type: 'number', description: 'Underlying stock stopLoss price' },
            firstTarget: { type: 'number', description: 'First underlying stock target price' },
          },
          required: ['decision', 'optionAction', 'confidence', 'entry', 'stopLoss', 'firstTarget'],
        },
        execute: (args) => {
          const validator = new CashEquityMathValidator(blackboard.policy)
          const actionStr = String(args.optionAction || 'NONE') as AISuccessResponse['optionAction']
          const candidate: AISuccessResponse = {
            decision: String(args.decision || 'NO_TRADE') as AISuccessResponse['decision'],
            optionAction: actionStr,
            setup: String(args.setup || 'NONE') as AISuccessResponse['setup'],
            macroTrend: blackboard.structureSlice.tf15m.trend,
            instrument: 'EQUITY',
            strike: null,
            entry: Number(args.entry),
            stopLoss: Number(args.stopLoss),
            targets: [Number(args.firstTarget)],
            riskRewardRatio: 1.5,
            confidence: Number(args.confidence ?? 0),
            reason: 'Judge pre-emission verification',
          }
          const validation = validator.validateCandidatePlan({
            decision: candidate,
            spotPrice: blackboard.structureSlice.tf15m.price,
            mode: blackboard.structureSlice.mode,
            preFlightGates: blackboard.preFlightGates,
            criticVerdict: blackboard.criticEnvelope?.handoff.claim.verdict,
          })
          const needsGeometry =
            !validation.valid &&
            !validation.isHardRiskVeto &&
            (actionStr === 'BUY_EQUITY' || actionStr === 'SELL_EQUITY')
          return {
            ...validation,
            ...(needsGeometry
              ? {
                  suggestedGeometry: computeSuggestedEquityLevels(
                    blackboard,
                    actionStr,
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
   * Exclusive tools for EquityPositionGuardianAgent to evaluate open cash stock trailing
   * stops, PnL protection, and session square-off urgency without entry-stage tools.
   */
  public static buildPositionGuardianTools(params: {
    openPosition: Record<string, unknown>
    marketData: Record<string, unknown>
    history: readonly EquityPositionEvaluationHistoryEntry[]
  }): LLMToolDefinition[] {
    return [
      {
        name: 'inspectOpenEquityPositionMetrics',
        description:
          'Computes directional unrealized gain % (Long & Short), 5m incubation elapsed minutes, VWAP breakdown status, and monotonic SL ratchet check.',
        parameters: {
          type: 'object',
          properties: {
            candidateStopLoss: { type: 'number', description: 'Optional candidate new stock stopLoss' },
          },
        },
        execute: (args) => {
          const entryPrice = Number(params.openPosition.entryPrice || 0)
          const currentPrice = Number(params.openPosition.currentPrice || params.openPosition.ltp || 0)
          const isShort = params.openPosition.side === 'SELL' || Boolean(params.openPosition.isShortEntry)
          const gainPct =
            entryPrice > 0
              ? Number(
                  (((isShort ? entryPrice - currentPrice : currentPrice - entryPrice) / entryPrice) * 100).toFixed(2)
                )
              : 0
          const entryTs = params.openPosition.timestamp ? new Date(String(params.openPosition.timestamp)).getTime() : 0
          const elapsedMins = entryTs > 0 ? Number(((Date.now() - entryTs) / 60000).toFixed(1)) : 999
          const vwap = Number(params.marketData.vwap || 0)
          const isVwapViolated = vwap > 0 ? (isShort ? currentPrice > vwap : currentPrice < vwap) : false
          const currentSl = Number(params.openPosition.stopLoss || params.openPosition.aiStopLoss || 0)
          const candidateSl = args.candidateStopLoss !== undefined ? Number(args.candidateStopLoss) : null
          const isMonotonic =
            candidateSl === null || currentSl <= 0
              ? true
              : isShort
                ? candidateSl <= currentSl
                : candidateSl >= currentSl
          const waveBundle = (params.marketData.waveBundle as CompactWaveTelemetryBundle | undefined) ?? null
          const waveTrailGuidance = computeGuardianWaveTrailGuidance(waveBundle, gainPct / 100)

          return {
            symbol: String(params.openPosition.symbol || ''),
            direction: isShort ? 'SHORT' : 'LONG',
            gainPct,
            t1Hit: Boolean(params.openPosition.t1Hit),
            elapsedMins,
            inIncubationWindow: elapsedMins < 5 && !params.openPosition.t1Hit,
            currentPrice,
            vwap,
            isVwapViolated,
            currentStopLoss: currentSl || null,
            candidateSlMonotonic: isMonotonic,
            priorChecksCount: params.history.length,
            waveTrailGuidance,
          }
        },
      },
    ]
  }
}
