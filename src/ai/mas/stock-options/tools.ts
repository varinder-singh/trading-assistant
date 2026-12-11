import type { AISuccessResponse, LLMToolDefinition } from '../../types.js'
import type { CompactWaveTelemetryBundle } from '../../../types/analysis.js'
import { evaluateSessionHorizon } from '../core/mediator.js'
import { auditEntryStructureProximity } from '../core/structure-entry-audit.js'
import { computeGuardianWaveTrailGuidance, evaluateArmCOption1Blocks } from '../core/wave-guardrails.js'
import type { StockOptionsVerifier } from './blackboard.js'
import {
  DEFAULT_STOCK_OPTIONS_POLICY,
  type StockOptionAction,
  type StockOptionPositionEvaluationHistoryEntry,
  type StockOptionStrikeRow,
  type StockOptionsBlackboard,
  type StockOptionsPolicyConfig,
  type StockOptionsPreFlightGates,
} from './types.js'

export interface StockOptionsValidationResult {
  readonly valid: boolean
  readonly isHardRiskVeto: boolean
  readonly errors: readonly string[]
  readonly computedRiskRewardRatio: number
}

export interface SuggestedTradeGeometry {
  readonly suggestedStrike?: number | null | undefined
  readonly suggestedEntry: number
  readonly suggestedStopLoss: number
  readonly suggestedTargets: readonly number[]
  readonly targetRiskRewardRatio: number
  readonly guidance: string
}

/**
 * Computes bounded, ATR-aware continuation stop-loss and targets (>= 1.6R) when an
 * LLM Judge emits a Gate 2 R:R error (e.g., mistaking nearby intraday support for target),
 * giving the Judge constructive repair geometry within strict percentage limits.
 */
export function computeSuggestedOptionLevels(
  blackboard: StockOptionsBlackboard,
  optionAction: 'BUY_CE' | 'BUY_PE',
  rawEntry: number,
  rawStopLoss: number,
  effectiveStrike: number | null
): SuggestedTradeGeometry {
  const spot = blackboard.structureSlice.tf15m.price
  const entry = rawEntry > 0 && !Number.isNaN(rawEntry) ? rawEntry : spot
  const isPut = optionAction === 'BUY_PE'
  const bounds =
    blackboard.structureSlice.mode === 'swing' ? blackboard.policy.swingBounds : blackboard.policy.intradayBounds
  const minSlDist = entry * Math.max(bounds.minSlPct, 0.005)
  const maxSlDist = entry * bounds.maxSlPct
  const atr = blackboard.structureSlice.tf15m.atr14 || entry * 0.008
  const rawSlValid =
    rawStopLoss > 0 && !Number.isNaN(rawStopLoss) && (isPut ? rawStopLoss > entry : rawStopLoss < entry)
  const desiredSlDist = rawSlValid ? Math.abs(rawStopLoss - entry) : Math.max(atr * 1.5, entry * 0.008)
  const boundedSlDist = Math.min(Math.max(desiredSlDist, minSlDist), maxSlDist)
  const suggestedStopLoss = Number((isPut ? entry + boundedSlDist : entry - boundedSlDist).toFixed(2))

  const maxTargetDist = entry * bounds.maxTargetPct
  const t1Dist = Math.min(Math.max(boundedSlDist * 1.6, entry * 0.008), maxTargetDist)
  const t2Dist = Math.min(Math.max(boundedSlDist * 2.4, t1Dist * 1.2), maxTargetDist)
  const suggestedTargets = [
    Number((isPut ? entry - t1Dist : entry + t1Dist).toFixed(2)),
    Number((isPut ? entry - t2Dist : entry + t2Dist).toFixed(2)),
  ]
  const actualRr = boundedSlDist > 0 ? Number((t1Dist / boundedSlDist).toFixed(2)) : bounds.minRiskRewardRatio

  return {
    suggestedStrike: effectiveStrike,
    suggestedEntry: entry,
    suggestedStopLoss,
    suggestedTargets,
    targetRiskRewardRatio: actualRr,
    guidance: `Use continuation ${isPut ? 'downside' : 'upside'} targets (${suggestedTargets.join(', ')}) achieving ${actualRr}R with strike=${effectiveStrike ?? 'ATM'} and re-verify.`,
  }
}

/**
 * Validates Stock F&O Option plans deterministically across regulatory gates, action
 * exclusivity (BUY_CE/BUY_PE only), option liquidity/1-lot risk, and underlying spot R:R.
 */
export class StockOptionsMathValidator {
  constructor(private readonly policy: StockOptionsPolicyConfig = DEFAULT_STOCK_OPTIONS_POLICY) {}

  public validateCandidatePlan(
    decision: AISuccessResponse,
    blackboard: StockOptionsBlackboard,
    criticVerdict?: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  ): StockOptionsValidationResult {
    if (decision.decision === 'NO_TRADE' || decision.optionAction === 'NONE') {
      return { valid: true, isHardRiskVeto: false, errors: [], computedRiskRewardRatio: 0 }
    }

    const hardVetoErrors = this.checkHardSafetyVeto(decision, blackboard.preFlightGates, criticVerdict)
    if (hardVetoErrors.length > 0) {
      return { valid: false, isHardRiskVeto: true, errors: hardVetoErrors, computedRiskRewardRatio: 0 }
    }

    const contractErrors = this.checkStrikeAndContractRisk(decision, blackboard)
    const spotGeometry = this.checkSpotGeometryAndRR(decision, blackboard)
    const allErrors = [...contractErrors, ...spotGeometry.errors]

    return {
      valid: allErrors.length === 0,
      isHardRiskVeto: false,
      errors: allErrors,
      computedRiskRewardRatio: spotGeometry.computedRr,
    }
  }

  private checkHardSafetyVeto(
    decision: AISuccessResponse,
    preFlightGates: StockOptionsPreFlightGates,
    criticVerdict?: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  ): string[] {
    if (criticVerdict === 'HARD_VETO') {
      return ['HARD_VETO: StockOptionAdversarialCriticAgent issued a terminal veto on this setup']
    }
    if (preFlightGates.isBlocked) {
      return [`PREFLIGHT_BLOCKED: ${preFlightGates.blockReasons.join('; ')}`]
    }
    if (decision.confidence < this.policy.minExecutionConfidence) {
      return [
        `CONFIDENCE_TOO_LOW: Decision confidence (${decision.confidence}%) is below minimum (${this.policy.minExecutionConfidence}%)`,
      ]
    }

    const action = decision.optionAction as StockOptionAction
    if (action !== 'BUY_CE' && action !== 'BUY_PE') {
      return [`INVALID_STOCK_OPTION_ACTION: "${decision.optionAction}" is prohibited; only BUY_CE or BUY_PE allowed`]
    }
    if (!preFlightGates.allowedActions.includes(action)) {
      return [`ACTION_FORBIDDEN_BY_GATE: ${action} is blocked (${preFlightGates.blockReasons.join('; ')})`]
    }
    return []
  }

  private checkStrikeAndContractRisk(decision: AISuccessResponse, blackboard: StockOptionsBlackboard): string[] {
    const strike = decision.strike
    if (!strike || strike <= 0 || Number.isNaN(strike)) {
      return ['MISSING_STRIKE: Stock option decision requires a positive strike price']
    }

    const chain = blackboard.chainSlice
    if (chain.focusedRows.length === 0) return []

    const targetType = decision.optionAction === 'BUY_PE' ? 'PE' : 'CE'
    const matched = chain.focusedRows.find((row) => row.strike === strike && row.type === targetType)
    if (!matched) {
      const atm = chain.atmStrike || blackboard.structureSlice.tf15m.price
      const maxWindow = Math.max(chain.strikeStep, 1) * 5
      if (atm > 0 && Math.abs(strike - atm) > maxWindow) {
        return [`STRIKE_OUT_OF_BAND: Strike ${strike} (${targetType}) exceeds +-5 step band around ATM ${atm}`]
      }
      return [`STRIKE_NOT_IN_CHAIN: Contract ${strike} ${targetType} is unavailable in focused chain`]
    }

    const spreadError =
      matched.spreadPct > this.policy.maxBidAskSpreadPct
        ? `ILLIQUID_SPREAD: ${matched.symbol || strike} bid-ask spread (${matched.spreadPct}%) exceeds ${this.policy.maxBidAskSpreadPct}% cap`
        : null

    const oneLotRisk = matched.ltp > 0 ? chain.lotSize * matched.ltp * chain.optionStopLossPct : 0
    const lotRiskError =
      chain.maxOptionRiskPerTrade !== null && oneLotRisk > chain.maxOptionRiskPerTrade
        ? `LOT_RISK_EXCEEDED: 1-lot option risk (${oneLotRisk.toFixed(2)}) exceeds cap (${chain.maxOptionRiskPerTrade})`
        : null

    return [spreadError, lotRiskError].filter((item): item is string => item !== null)
  }

  private checkSpotGeometryAndRR(decision: AISuccessResponse, blackboard: StockOptionsBlackboard) {
    const spotPrice = blackboard.structureSlice.tf15m.price
    const bounds = blackboard.structureSlice.mode === 'swing' ? this.policy.swingBounds : this.policy.intradayBounds
    const entry = decision.entry || spotPrice
    const stopLoss = decision.stopLoss
    const isPut = decision.optionAction === 'BUY_PE'
    const targets = Array.isArray(decision.targets) ? decision.targets : []
    const firstTarget = targets[0]

    const slOutOfRange =
      spotPrice > 0 && (stopLoss < spotPrice * 0.85 || stopLoss > spotPrice * 1.15)
        ? `stopLoss (${stopLoss}) is outside reasonable range near underlying spot (${spotPrice})`
        : null
    const wrongSlSide = isPut
      ? stopLoss <= entry
        ? `BUY_PE requires underlying stopLoss (${stopLoss}) strictly ABOVE entry (${entry})`
        : null
      : stopLoss >= entry
        ? `BUY_CE requires underlying stopLoss (${stopLoss}) strictly BELOW entry (${entry})`
        : null

    const slDistPct = entry > 0 ? Math.abs(stopLoss - entry) / entry : 0
    const slDistError =
      slDistPct < bounds.minSlPct
        ? `stopLoss distance (${(slDistPct * 100).toFixed(2)}%) is tighter than minimum (${(bounds.minSlPct * 100).toFixed(2)}%)`
        : slDistPct > bounds.maxSlPct
          ? `stopLoss distance (${(slDistPct * 100).toFixed(2)}%) exceeds maximum (${(bounds.maxSlPct * 100).toFixed(2)}%)`
          : null

    const targetSideError =
      targets.length === 0
        ? 'At least one underlying spot target is required in targets[]'
        : targets.some((t) => (isPut ? t >= entry : t <= entry))
          ? `${decision.optionAction} requires every target on the ${isPut ? 'downside (< entry)' : 'upside (> entry)'}`
          : targets.some((t) => Math.abs(t - entry) / entry > bounds.maxTargetPct)
            ? `Underlying target exceeds max target distance (${(bounds.maxTargetPct * 100).toFixed(1)}%)`
            : null

    const riskPts = Math.abs(entry - stopLoss)
    const rewardPts = firstTarget !== undefined ? Math.abs(firstTarget - entry) : 0
    const computedRr = riskPts > 0 ? Number((rewardPts / riskPts).toFixed(2)) : 0
    const rrError =
      computedRr < bounds.minRiskRewardRatio
        ? `Computed R:R (${computedRr}) is below minimum (${bounds.minRiskRewardRatio}) for Stock Options`
        : null

    const errors = [
      entry <= 0 ? 'Entry must be a positive underlying stock price' : null,
      slOutOfRange,
      wrongSlSide,
      slDistError,
      targetSideError,
      rrError,
    ].filter((item): item is string => item !== null)

    return { errors, computedRr }
  }
}

/**
 * Provides mutually exclusive tool grants per Stock F&O Options agent so every reasoning
 * hop operates only on authorized slices and zero tools leak across Index or Cash-Equity agents.
 */
export class StockOptionsToolRegistry {
  /**
   * Exclusive tools for StockOptionStructureAgent to audit underlying multi-timeframe trends,
   * microstructure tape surges, and market-specific intraday session cutoffs.
   */
  public static buildStructureTools(blackboard: StockOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectStockOptionSwingsAndVwap',
        description: 'Returns recent 15m underlying swings (<=10), PDH/PDL/PDC, ATP vs VWAP spread, and 5m/15m RSI.',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Number of recent swings (1 to 10).' },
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
        name: 'inspectStockOptionWaveConfluence',
        description:
          'Returns compressed 60m/15m/5m Wave+Fib+RSI V2 confluence telemetry, Golden Zone pullback context, and Arm C flags.',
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
        name: 'inspectStockOptionMicrostructure',
        description:
          'Returns tape volume surge ratio, Order Book Imbalance (OBI), change %, and downsampled volume buckets.',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          const m = blackboard.structureSlice.microstructure
          const price = blackboard.structureSlice.tf15m.price
          const dayRangePosition =
            m.dayHigh && m.dayLow && m.dayHigh > m.dayLow
              ? Number(((price - m.dayLow) / (m.dayHigh - m.dayLow)).toFixed(2))
              : null
          return {
            symbol: blackboard.symbol,
            volumeSurgeRatio: m.volumeSurgeRatio,
            obi: m.obi,
            changePct: m.changePct,
            minuteBuckets: m.minuteBuckets,
            dayRangePosition,
            isStrongCallTape: m.volumeSurgeRatio >= 2.0 && m.obi > 0 && price > m.atp,
            isStrongPutTape: m.volumeSurgeRatio >= 2.0 && m.obi < 0 && price < m.atp,
          }
        },
      },
      {
        name: 'inspectStockOptionSessionHorizon',
        description: 'Evaluates remaining session time before intraday square-off cutoff in the active market.',
        parameters: { type: 'object', properties: {} },
        execute: () => evaluateSessionHorizon(blackboard.structureSlice.sessionTime, blackboard.marketId),
      },
    ]
  }

  /**
   * Exclusive tools for StockOptionChainAgent to inspect contract liquidity, bid-ask spreads,
   * 1-lot capital risk, and SEBI/exchange physical settlement expiry cutoffs.
   */
  public static buildChainTools(blackboard: StockOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectStockOptionChainLiquidity',
        description: 'Inspects CE/PE strikes around ATM for OI, volume, buildup, IV, and bid-ask spread liquidity.',
        parameters: {
          type: 'object',
          properties: {
            optionType: { type: 'string', enum: ['CE', 'PE', 'BOTH'], description: 'Filter CE, PE, or BOTH' },
          },
        },
        execute: (args) => {
          const filterType = String(args.optionType || 'BOTH').toUpperCase()
          const c = blackboard.chainSlice
          const rows =
            filterType === 'CE' || filterType === 'PE'
              ? c.focusedRows.filter((row) => row.type === filterType)
              : c.focusedRows
          return {
            symbol: c.symbol,
            spotPrice: c.spotPrice,
            atmStrike: c.atmStrike,
            strikeStep: c.strikeStep,
            pcr: c.pcr,
            marketFlow: c.marketFlow,
            supportWall: c.supportWall,
            resistanceWall: c.resistanceWall,
            ivRank: c.ivRank,
            contracts: rows.slice(0, 12).map((row) => {
              const oneLotRisk = Number((c.lotSize * row.ltp * c.optionStopLossPct).toFixed(2))
              const withinRiskCap =
                c.maxOptionRiskPerTrade === null || row.ltp <= 0 || oneLotRisk <= c.maxOptionRiskPerTrade
              return {
                strike: row.strike,
                type: row.type,
                ltp: row.ltp,
                spreadPct: row.spreadPct,
                volume: row.volume,
                oi: row.oi,
                buildup: row.buildup,
                delta: row.delta,
                iv: row.iv,
                estimatedOneLotRisk: oneLotRisk,
                withinRiskCap,
              }
            }),
          }
        },
      },
      {
        name: 'simulateStockOptionLotRiskAndPayoff',
        description: 'Computes exact 1-lot premium risk (lotSize * ltp * slPct) vs maxOptionRiskPerTrade cap.',
        parameters: {
          type: 'object',
          properties: {
            strike: { type: 'number', description: 'Candidate option strike' },
            optionType: { type: 'string', enum: ['CE', 'PE'], description: 'CE or PE' },
          },
          required: ['strike', 'optionType'],
        },
        execute: (args) => {
          const strike = Number(args.strike || blackboard.chainSlice.atmStrike)
          const optType = String(args.optionType || 'CE').toUpperCase() === 'PE' ? 'PE' : 'CE'
          const c = blackboard.chainSlice
          const matched: StockOptionStrikeRow | undefined =
            c.focusedRows.find((row) => row.strike === strike && row.type === optType) ??
            c.focusedRows.find((row) => row.type === optType)
          const premium = matched?.ltp ?? 0
          const oneLotCost = Number((c.lotSize * premium).toFixed(2))
          const estimatedOneLotRisk = Number((oneLotCost * c.optionStopLossPct).toFixed(2))
          const spreadPct = matched?.spreadPct ?? 0

          const isRiskWithinCap =
            c.maxOptionRiskPerTrade === null || premium <= 0 || estimatedOneLotRisk <= c.maxOptionRiskPerTrade

          return {
            strike: matched?.strike ?? strike,
            optionType: optType,
            lotSize: c.lotSize,
            premium,
            spreadPct,
            oneLotCapital: oneLotCost,
            estimatedOneLotRisk,
            maxOptionRiskPerTrade: c.maxOptionRiskPerTrade ?? 'UNCAPPED_USER_PROFILE',
            lotRiskApproved: isRiskWithinCap && spreadPct <= blackboard.policy.maxBidAskSpreadPct,
          }
        },
      },
      {
        name: 'evaluateStockOptionWaveSuitability',
        description:
          'Audits bid-ask spread, DTE, delta band [0.38, 0.72], 1-lot 18% risk cap, and expansion buildup to decide if Wave 2 pullback suits Options or Cash Equity fallback.',
        parameters: {
          type: 'object',
          properties: {
            optionAction: { type: 'string', enum: ['BUY_CE', 'BUY_PE'], description: 'Proposed option action' },
            strike: { type: 'number', description: 'Optional strike price' },
          },
          required: ['optionAction'],
        },
        execute: (args) => {
          const optType = String(args.optionAction || 'BUY_CE').toUpperCase() === 'BUY_PE' ? 'PE' : 'CE'
          const c = blackboard.chainSlice
          const strike = Number(args.strike || c.atmStrike)
          const matched: StockOptionStrikeRow | undefined =
            c.focusedRows.find((row) => row.strike === strike && row.type === optType) ??
            c.focusedRows.find((row) => row.type === optType)
          const isWave2 = (blackboard.triggerMode ?? blackboard.structureSlice.triggerMode) === 'WAVE2_PULLBACK'
          const spreadLimit = isWave2 ? Math.min(blackboard.policy.maxBidAskSpreadPct, 1.5) : blackboard.policy.maxBidAskSpreadPct
          const minDteRequired = isWave2 ? Math.max(5, c.minDaysToExpiry) : c.minDaysToExpiry
          const spreadPct = matched?.spreadPct ?? 99
          const premium = matched?.ltp ?? 0
          const deltaAbs = matched?.delta !== undefined && matched.delta !== null ? Math.abs(matched.delta) : null
          const oneLotRisk = Number((c.lotSize * premium * c.optionStopLossPct).toFixed(2))
          const withinRiskCap =
            c.maxOptionRiskPerTrade === null || (premium > 0 && oneLotRisk <= c.maxOptionRiskPerTrade)
          const volSurge = blackboard.structureSlice.microstructure.volumeSurgeRatio
          const hasBuildup = matched ? !String(matched.buildup || '').toUpperCase().includes('NEUTRAL') : false
          const reasons: string[] = []

          if (!matched || premium <= 0) {
            reasons.push(`No liquid ${optType} strike with positive LTP found near ${strike}.`)
          }
          if (spreadPct > spreadLimit) {
            reasons.push(`Bid-ask spread ${spreadPct.toFixed(2)}% > ${spreadLimit}% limit.`)
          }
          if (c.daysToExpiry < minDteRequired) {
            reasons.push(`DTE ${c.daysToExpiry.toFixed(1)}d < ${minDteRequired}d required (theta decay risk).`)
          }
          if (deltaAbs !== null && deltaAbs > 0 && (deltaAbs < 0.38 || deltaAbs > 0.72)) {
            reasons.push(`Option |delta|=${deltaAbs.toFixed(2)} outside [0.38, 0.72] target band.`)
          }
          if (!withinRiskCap) {
            reasons.push(`1-lot 18% stop risk (${oneLotRisk}) exceeds maxOptionRiskPerTrade (${c.maxOptionRiskPerTrade}).`)
          }
          if (isWave2 && volSurge < 1.2 && !hasBuildup) {
            reasons.push(`Slow Wave 2 pullback lacks tape expansion (volSurge=${volSurge.toFixed(2)}x, neutral buildup) — high theta bleed risk.`)
          }

          const suitableForOption = reasons.length === 0 && !c.isNearPhysicalSettlement && !c.isInFnoBan
          const recommendCashEquityFallback = !suitableForOption && isWave2 && !c.isInFnoBan

          return {
            suitableForOption,
            recommendCashEquityFallback,
            fallbackReasonCode: recommendCashEquityFallback ? 'WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY' : null,
            optionType: optType,
            strike: matched?.strike ?? strike,
            spreadPct,
            daysToExpiry: c.daysToExpiry,
            deltaAbs,
            oneLotRisk,
            withinRiskCap,
            reasons,
          }
        },
      },
      {
        name: 'inspectPhysicalSettlementAndExpiry',
        description: 'Checks daysToExpiry against physical settlement cutoff (NSE SEBI 4d / US 1d) and F&O ban status.',
        parameters: { type: 'object', properties: {} },
        execute: () => {
          const c = blackboard.chainSlice
          return {
            marketId: c.marketId,
            nearestExpiry: c.nearestExpiry || 'UNKNOWN',
            daysToExpiry: c.daysToExpiry,
            minDaysToExpiry: c.minDaysToExpiry,
            isNearPhysicalSettlement: c.isNearPhysicalSettlement,
            isInFnoBan: c.isInFnoBan,
            safeForOptionEntry: !c.isNearPhysicalSettlement && !c.isInFnoBan,
          }
        },
      },
    ]
  }

  /**
   * Exclusive tools for StockOptionBenchmarkAgent to validate benchmark trend alignment
   * (NIFTY/SPY) and exchange volatility thresholds before approving stock option beta.
   */
  public static buildBenchmarkTools(blackboard: StockOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'inspectStockOptionBenchmarkStrength',
        description: 'Checks stock trend alignment and relative strength alpha against regional benchmark (NIFTY/SPY).',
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
            alignment: !bench ? 'NO_BENCHMARK' : isDivergent ? 'DIVERGENT' : isBull || isBear ? 'ALIGNED' : 'SIDEWAYS',
            recommendation:
              !isAboveVwap && isBull
                ? 'VETO_COUNTER_TREND_PUT'
                : isAboveVwap && isBear
                  ? 'CAUTION_COUNTER_TREND_CALL'
                  : 'ALLOW',
          }
        },
      },
      {
        name: 'inspectStockOptionVolatilityRegime',
        description: 'Evaluates regional VIX index headroom against circuit breaker and news sentiment.',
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
   * Exclusive tools for StockOptionAdversarialCriticAgent to audit historical failure memory,
   * wide spreads, oversized 1-lot exposure, F&O ban traps, and RSI exhaustion.
   */
  public static buildCriticTools(blackboard: StockOptionsBlackboard): LLMToolDefinition[] {
    return [
      {
        name: 'queryStockOptionRegimeFailures',
        description: 'Reads tagged memory warnings and per-direction permissions (BUY_CE vs BUY_PE) for this setup.',
        parameters: { type: 'object', properties: {} },
        execute: () => ({
          memoryData: blackboard.memoryContextTagged.value,
          trustLabel: blackboard.memoryContextTagged.trustLabel,
          directionalPermissions: {
            BUY_CE: blackboard.preFlightGates.callGate,
            BUY_PE: blackboard.preFlightGates.putGate,
          },
          preFlightCautionNotes: blackboard.preFlightGates.cautionNotes,
        }),
      },
      {
        name: 'verifyStockOptionSlippageAndSettlement',
        description: 'Audits strike bid-ask spread, 1-lot risk cap, physical settlement cutoff, and RSI exhaustion.',
        parameters: {
          type: 'object',
          properties: {
            proposedAction: { type: 'string', description: 'BUY_CE or BUY_PE' },
            strike: { type: 'number', description: 'Proposed option strike' },
          },
          required: ['proposedAction'],
        },
        execute: (args) => {
          const action = String(args.proposedAction || 'BUY_CE').toUpperCase()
          const c = blackboard.chainSlice
          const optType = action === 'BUY_PE' ? 'PE' : 'CE'
          const strike = Number(args.strike || c.atmStrike)
          const matched = c.focusedRows.find((row) => row.strike === strike && row.type === optType)
          const spreadPct = matched?.spreadPct ?? 0
          const oneLotRisk = matched && matched.ltp > 0 ? c.lotSize * matched.ltp * c.optionStopLossPct : 0
          const s = blackboard.structureSlice
          const rsiExhausted =
            optType === 'PE'
              ? s.tf15m.rsi14 < blackboard.policy.minRsi15mForPut || s.tf5m.rsi14 < blackboard.policy.minRsi5mForPut
              : s.tf15m.rsi14 > blackboard.policy.maxRsi15mForCall || s.tf5m.rsi14 > blackboard.policy.maxRsi5mForCall

          const riskWithinCap = c.maxOptionRiskPerTrade === null || oneLotRisk <= c.maxOptionRiskPerTrade

          return {
            proposedAction: action,
            strike,
            spreadPct,
            maxBidAskSpreadPct: blackboard.policy.maxBidAskSpreadPct,
            oneLotRisk: Number(oneLotRisk.toFixed(2)),
            maxOptionRiskPerTrade: c.maxOptionRiskPerTrade ?? 'UNCAPPED_USER_PROFILE',
            isNearPhysicalSettlement: c.isNearPhysicalSettlement,
            isInFnoBan: c.isInFnoBan,
            rsiExhausted,
            safe:
              !c.isNearPhysicalSettlement &&
              !c.isInFnoBan &&
              !rsiExhausted &&
              spreadPct <= blackboard.policy.maxBidAskSpreadPct &&
              riskWithinCap,
          }
        },
      },
      {
        name: 'auditStockOptionWaveGuardrails',
        description:
          'Audits strict Arm C Wave+Fib+RSI V2 entry rules (15m Wave 3 RSI Rule, 60m direction alignment, 15m RSI chasing; ignores 5m noise).',
        parameters: {
          type: 'object',
          properties: {
            proposedAction: { type: 'string', enum: ['BUY_CE', 'BUY_PE'], description: 'Proposed option direction' },
          },
          required: ['proposedAction'],
        },
        execute: (args) => {
          const action = String(args.proposedAction || 'BUY_CE').toUpperCase()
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
            allowMorningWave2Counter60Advisory: false,
          })
          const blockReasons = action === 'BUY_PE' ? evalRes.blockShortReasons : evalRes.blockLongReasons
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
   * Exclusive tool for StockOptionDialecticCouncilAgent to weigh peer credence across
   * Structure, Chain, and Benchmark claims when specialist conflicts arise.
   */
  public static buildCouncilTools(
    blackboard: StockOptionsBlackboard,
    verifier: StockOptionsVerifier
  ): LLMToolDefinition[] {
    return [
      {
        name: 'auditStockOptionSpecialistAlignment',
        description: 'Audits specialist credence weights, citations, and directional conflict matrix.',
        parameters: { type: 'object', properties: {} },
        execute: () => ({
          conflictMatrix: blackboard.conflictMatrix ?? null,
          criticVerdict: blackboard.criticEnvelope?.handoff.claim.verdict ?? null,
          specialists: {
            structure: blackboard.structureEnvelope
              ? {
                  bias: blackboard.structureEnvelope.handoff.claim.bias,
                  confidence: blackboard.structureEnvelope.handoff.claim.confidence,
                  credenceWeight: verifier.credence.getWeight('StockOptionStructureAgent'),
                  verifiedCitations: blackboard.structureEnvelope.handoff.acceptance.verifiedCitations,
                }
              : null,
            chain: blackboard.chainEnvelope
              ? {
                  bias: blackboard.chainEnvelope.handoff.claim.bias,
                  confidence: blackboard.chainEnvelope.handoff.claim.confidence,
                  liquidityVerdict: blackboard.chainEnvelope.handoff.claim.liquidityVerdict,
                  lotRiskApproved: blackboard.chainEnvelope.handoff.claim.lotRiskApproved,
                  credenceWeight: verifier.credence.getWeight('StockOptionChainAgent'),
                }
              : null,
            benchmark: blackboard.benchmarkEnvelope
              ? {
                  bias: blackboard.benchmarkEnvelope.handoff.claim.bias,
                  confidence: blackboard.benchmarkEnvelope.handoff.claim.confidence,
                  vetoRecommended: blackboard.benchmarkEnvelope.handoff.claim.vetoRecommended,
                  credenceWeight: verifier.credence.getWeight('StockOptionBenchmarkAgent'),
                }
              : null,
          },
        }),
      },
    ]
  }

  /**
   * Exclusive tool for StockOptionConsensusJudgeAgent to deterministically verify final
   * option strike, liquidity, 1-lot risk, and underlying spot R:R prior to JSON emission.
   */
  public static buildJudgeTools(
    blackboard: StockOptionsBlackboard,
    mathValidator: StockOptionsMathValidator
  ): LLMToolDefinition[] {
    return [
      {
        name: 'verifyFinalStockOptionTradePlan',
        description:
          'Validates candidate Stock Option decision (BUY_CE / BUY_PE), strike, liquidity, and underlying R:R, returning continuation target geometry hints on Gate 2 R:R errors.',
        parameters: {
          type: 'object',
          properties: {
            decision: { type: 'string', description: 'BUY or NO_TRADE' },
            optionAction: { type: 'string', description: 'BUY_CE, BUY_PE, or NONE' },
            strike: { type: 'number', description: 'Option strike price (e.g. ATM strike from Chain slice)' },
            setup: { type: 'string', description: 'Setup classification' },
            confidence: { type: 'number', description: 'Confidence 0-100' },
            entry: { type: 'number', description: 'Underlying stock entry spot price' },
            stopLoss: { type: 'number', description: 'Underlying stock stopLoss spot price' },
            firstTarget: { type: 'number', description: 'First underlying stock target price' },
          },
          required: ['decision', 'optionAction', 'strike', 'confidence', 'entry', 'stopLoss', 'firstTarget'],
        },
        execute: (args) => {
          const parsedAction = String(args.optionAction || 'NONE') as AISuccessResponse['optionAction']
          const rawStrike = args.strike !== undefined && args.strike !== null ? Number(args.strike) : 0
          const effectiveStrike =
            rawStrike > 0 && !Number.isNaN(rawStrike)
              ? rawStrike
              : blackboard.chainEnvelope?.handoff.claim.recommendedStrike || blackboard.chainSlice.atmStrike || null

          const candidate: AISuccessResponse = {
            decision: String(args.decision || 'NO_TRADE') as AISuccessResponse['decision'],
            optionAction: parsedAction,
            setup: String(args.setup || 'NONE') as AISuccessResponse['setup'],
            macroTrend: blackboard.structureSlice.tf15m.trend,
            instrument: 'OPTIONS',
            strike: effectiveStrike,
            entry: Number(args.entry),
            stopLoss: Number(args.stopLoss),
            targets: [Number(args.firstTarget)],
            riskRewardRatio: 1.5,
            confidence: Number(args.confidence ?? 0),
            reason: 'Judge pre-emission verification',
          }
          const validation = mathValidator.validateCandidatePlan(
            candidate,
            blackboard,
            blackboard.criticEnvelope?.handoff.claim.verdict
          )
          const needsGeometryHint =
            !validation.valid && !validation.isHardRiskVeto && (parsedAction === 'BUY_CE' || parsedAction === 'BUY_PE')
          return {
            ...validation,
            resolvedStrike: effectiveStrike,
            ...(needsGeometryHint
              ? {
                  suggestedGeometry: computeSuggestedOptionLevels(
                    blackboard,
                    parsedAction,
                    candidate.entry,
                    candidate.stopLoss,
                    effectiveStrike
                  ),
                }
              : {}),
          }
        },
      },
    ]
  }

  /**
   * Exclusive tool for StockOptionPositionGuardianAgent to inspect open stock option decay,
   * underlying VWAP breaches, and SEBI physical settlement proximity without entry tools.
   */
  public static buildPositionGuardianTools(params: {
    openPosition: Record<string, unknown>
    marketData: Record<string, unknown>
    daysToExpiry: number
    minDaysToExpiry: number
    history: readonly StockOptionPositionEvaluationHistoryEntry[]
  }): LLMToolDefinition[] {
    return [
      {
        name: 'inspectOpenStockOptionPositionMetrics',
        description:
          'Computes option premium PnL %, underlying spot VWAP breach, physical settlement urgency (DTE), and SL monotonicity.',
        parameters: {
          type: 'object',
          properties: {
            candidateStopLoss: { type: 'number', description: 'Optional candidate new option or spot stopLoss' },
          },
        },
        execute: (args) => {
          const entryPrice = Number(params.openPosition.entryPrice || 0)
          const currentPrice = Number(params.openPosition.currentPrice || params.openPosition.ltp || 0)
          const gainPct = entryPrice > 0 ? Number((((currentPrice - entryPrice) / entryPrice) * 100).toFixed(2)) : 0
          const spotPrice = Number(params.marketData.spotPrice || params.marketData.price || 0)
          const vwap = Number(params.marketData.vwap || 0)
          const isPut = String(params.openPosition.optionAction || params.openPosition.symbol || '').includes('PE')
          const isUnderlyingVwapBroken =
            spotPrice > 0 && vwap > 0 ? (isPut ? spotPrice > vwap : spotPrice < vwap) : false
          const currentSl = Number(params.openPosition.stopLoss || params.openPosition.aiStopLoss || 0)
          const candidateSl = args.candidateStopLoss !== undefined ? Number(args.candidateStopLoss) : null
          const underlyingEntry = Number(
            params.openPosition.underlyingEntryPrice || params.openPosition.entrySpot || params.marketData.spotEntryPrice || 0
          )
          const unrealizedSpotMovePct =
            underlyingEntry > 0 && spotPrice > 0
              ? Math.max(0, (isPut ? (underlyingEntry - spotPrice) : (spotPrice - underlyingEntry)) / underlyingEntry)
              : gainPct > 0
                ? Math.min(0.01, (gainPct / 100) * 0.05)
                : 0
          const waveBundle = (params.marketData.waveBundle as CompactWaveTelemetryBundle | undefined) ?? null
          const waveTrailGuidance = computeGuardianWaveTrailGuidance(waveBundle, unrealizedSpotMovePct)

          return {
            symbol: String(params.openPosition.symbol || ''),
            optionType: isPut ? 'PE' : 'CE',
            gainPct,
            daysToExpiry: params.daysToExpiry,
            minDaysToExpiry: params.minDaysToExpiry,
            physicalSettlementRisk: params.daysToExpiry <= params.minDaysToExpiry,
            isUnderlyingVwapBroken,
            currentStopLoss: currentSl || null,
            candidateSlMonotonic: candidateSl === null || currentSl <= 0 ? true : candidateSl >= currentSl,
            priorChecksCount: params.history.length,
            waveTrailGuidance,
          }
        },
      },
    ]
  }
}
