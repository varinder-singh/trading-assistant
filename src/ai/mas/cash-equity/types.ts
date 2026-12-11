import type { AIMarketActivitySetup, AISentimentResponse, AISuccessResponse, TradingAgentType } from '../../types.js'
import type { MarketId } from '../../../markets/types.js'
import type { CompactWaveTelemetryBundle, SwingPoint, Wave2CandidatePayload } from '../../../types/analysis.js'
import type {
  AgentMessage,
  AgentTraceSpan,
  CitedIndicatorMap,
  ConflictMatrix,
  CoordinationMetrics,
  DeliberationCouncilSynthesis,
  TaggedValue,
  TaskContract,
  TaskLifecycleState,
  TimeframeSummarySlice,
} from '../core/types.js'

export type EquityHoldingMode = 'MIS' | 'CNC' | 'MARGIN' | 'CASH'
export type CashEquityAction = 'BUY_EQUITY' | 'SELL_EQUITY' | 'NONE'

export interface CashEquityRiskBounds {
  readonly minSlPct: number
  readonly maxSlPct: number
  readonly maxTargetPct: number
  readonly minRiskRewardRatio: number
}

export interface CashEquityPolicyConfig {
  readonly policyVersion: string
  readonly minExecutionConfidence: number
  readonly fullSizeConfidence: number
  readonly minRsi15mForShort: number
  readonly maxRsi15mForLong: number
  readonly minRsi5mForShort: number
  readonly maxRsi5mForLong: number
  readonly minBenchmarkMovePct: number
  readonly maxIntradayTargetPct: number
  readonly btstEntryStartMinuteIst: number
  readonly btstEntryEndMinuteIst: number
  readonly btstMinDayRangePosition: number
  readonly maxOvernightCncPositions: number
  readonly cncMaxHoldTradingDays: number
  readonly intradayBounds: CashEquityRiskBounds
  readonly swingBounds: CashEquityRiskBounds
}

export const DEFAULT_CASH_EQUITY_POLICY: CashEquityPolicyConfig = Object.freeze({
  policyVersion: '2026.12.v3-cash-equity',
  minExecutionConfidence: 75,
  fullSizeConfidence: 75,
  minRsi15mForShort: 25,
  maxRsi15mForLong: 75,
  minRsi5mForShort: 20,
  maxRsi5mForLong: 80,
  minBenchmarkMovePct: 0.2,
  maxIntradayTargetPct: 0.05,
  btstEntryStartMinuteIst: 855,
  btstEntryEndMinuteIst: 915,
  btstMinDayRangePosition: 0.75,
  maxOvernightCncPositions: 3,
  cncMaxHoldTradingDays: 3,
  intradayBounds: Object.freeze({
    minSlPct: 0.004,
    maxSlPct: 0.03,
    maxTargetPct: 0.05,
    minRiskRewardRatio: 1.4,
  }),
  swingBounds: Object.freeze({
    minSlPct: 0.015,
    maxSlPct: 0.02,
    maxTargetPct: 0.08,
    minRiskRewardRatio: 1.5,
  }),
})

export const CASH_EQUITY_TOOL_GRANTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  EquityStructureAgent: Object.freeze([
    'inspectEquitySwingsAndVwap',
    'inspectEquityWaveConfluence',
    'inspectEquityMicrostructure',
    'inspectEquitySessionHorizon',
  ]),
  EquityBenchmarkAgent: Object.freeze(['inspectBenchmarkRelativeStrength', 'inspectMarketVolatilityRegime']),
  EquityAdversarialCriticAgent: Object.freeze([
    'queryEquityRegimeFailures',
    'auditEquityWaveGuardrails',
    'verifyEquityRegulatoryRules',
  ]),
  EquityDialecticCouncilAgent: Object.freeze(['auditEquitySpecialistAlignment']),
  EquityConsensusJudgeAgent: Object.freeze(['verifyFinalEquityTradePlan']),
  EquityPositionGuardianAgent: Object.freeze(['inspectOpenEquityPositionMetrics']),
})

export interface EquityMicrostructureSnapshot {
  readonly atp: number
  readonly changePct: number
  readonly volumeSurgeRatio: number
  readonly obi: number
  readonly minuteBuckets: readonly number[]
  readonly dayHigh?: number | undefined
  readonly dayLow?: number | undefined
}

export interface EquityStructureSlice {
  readonly symbol: string
  readonly marketId: MarketId
  readonly currency: string
  readonly mode: string
  readonly sessionTime: string
  readonly tf1h: TimeframeSummarySlice
  readonly tf30m: TimeframeSummarySlice
  readonly tf15m: TimeframeSummarySlice
  readonly tf5m: TimeframeSummarySlice
  readonly dailyContext: {
    readonly atr14: number
    readonly pdh: number
    readonly pdl: number
    readonly pdc: number
    readonly pdr: number
    readonly isCompression: boolean
  } | null
  readonly microstructure: EquityMicrostructureSnapshot
  readonly waveBundle?: CompactWaveTelemetryBundle | undefined
  readonly triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined
  readonly wave2Context?: Wave2CandidatePayload | undefined
  readonly liveTrigger?:
    | {
        readonly reason: string
        readonly lastPrice: number
        readonly downsampledTicks: readonly number[]
      }
    | undefined
  readonly omittedContextManifest: readonly string[]
}

export interface EquityBenchmarkSlice {
  readonly symbol: string
  readonly marketId: MarketId
  readonly sessionTime: string
  readonly benchmark?:
    | {
        readonly symbol: string
        readonly trend15m: string
        readonly rsi15m: number
        readonly changePct?: number | undefined
        readonly relativeStrength?: number | undefined
      }
    | undefined
  readonly volatility: {
    readonly symbol: string
    readonly name: string
    readonly current: number
    readonly change: number
    readonly sentiment: string
    readonly elevatedThreshold: number
    readonly circuitBreakerThreshold: number
  }
  readonly newsSentiment: AISentimentResponse
  readonly omittedContextManifest: readonly string[]
}

export interface EquityDirectionalGateStatus {
  readonly permitted: boolean
  readonly reason: string | null
}

export interface CashEquityPreFlightGates {
  readonly isBlocked: boolean
  readonly blockReasons: readonly string[]
  readonly allowedActions: readonly CashEquityAction[]
  readonly longGate: EquityDirectionalGateStatus
  readonly shortGate: EquityDirectionalGateStatus
  readonly cautionNotes: readonly string[]
}

export interface EquityStructureReport {
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly setup: AIMarketActivitySetup
  readonly confidence: number
  readonly structuralSupport: number
  readonly structuralResistance: number
  readonly candidateStopLoss: number
  readonly candidateTargets: readonly number[]
  readonly citedIndicators?: CitedIndicatorMap | undefined
  readonly reason: string
}

export interface EquityBenchmarkReport {
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly confidence: number
  readonly volatilityRegime: 'CALM' | 'ELEVATED' | 'EXTREME'
  readonly benchmarkAligned: boolean
  readonly vetoRecommended: boolean
  readonly reason: string
}

export interface EquityCriticReport {
  readonly verdict: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  readonly preMortemFailureScenario: string
  readonly counterEvidence: readonly string[]
  readonly regulatoryOrExhaustionRisk: boolean
  readonly recommendedConfidenceAdjustment: number
  readonly mandatoryConditions: readonly string[]
  readonly reason: string
}

export interface EquityPositionEvaluationHistoryEntry {
  readonly timestampMs: number
  readonly decision: 'HOLD' | 'EXIT' | 'UPDATE_SL'
  readonly newStopLoss: number | null
  readonly reason: string
}

export interface EquityPositionGuardianReport {
  readonly decision: 'HOLD' | 'EXIT' | 'UPDATE_SL'
  readonly newStopLoss: number | null
  readonly riskRewardRatio: number | null
  readonly trailingStyle: 'LOOSE' | 'TIGHT' | 'EXTREME'
  readonly cleanSlateCounterfactual: 'WOULD_ENTER_FRESH' | 'HOLD_ONLY' | 'THESIS_BROKEN'
  readonly confidence: number
  readonly reason: string
}

export interface CashEquityBlackboard {
  readonly runId: string
  readonly claimVersion: number
  readonly symbol: string
  readonly userId: string
  readonly marketId: MarketId
  readonly marketName: string
  readonly currency: string
  readonly timezone: string
  readonly holdingMode: EquityHoldingMode
  readonly shortable: boolean
  readonly startedAtMs: number
  readonly deadlineMs: number
  readonly policy: CashEquityPolicyConfig
  readonly taskContract: TaskContract
  readonly preFlightGates: CashEquityPreFlightGates
  readonly structureSlice: EquityStructureSlice
  readonly benchmarkSlice: EquityBenchmarkSlice
  readonly rawSwingPoints15m: readonly SwingPoint[]
  readonly waveBundle?: CompactWaveTelemetryBundle | undefined
  readonly triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined
  readonly wave2Context?: Wave2CandidatePayload | undefined
  readonly memoryContextTagged: TaggedValue<string>
  lifecycleState: TaskLifecycleState
  activeAgent: TradingAgentType
  structureEnvelope?: AgentMessage<EquityStructureReport> | undefined
  benchmarkEnvelope?: AgentMessage<EquityBenchmarkReport> | undefined
  conflictMatrix?: ConflictMatrix | undefined
  criticEnvelope?: AgentMessage<EquityCriticReport> | undefined
  deliberationCouncil?: DeliberationCouncilSynthesis | undefined
  finalDecision?: AISuccessResponse | undefined
  mathValidationErrors: string[]
  repairAttempts: number
  traceSpans: AgentTraceSpan[]
  coordinationMetrics?: CoordinationMetrics | undefined
}
