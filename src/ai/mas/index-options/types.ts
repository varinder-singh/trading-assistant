import type {
  AIMarketActivitySetup,
  AIOptionAction,
  AISentimentResponse,
  AISuccessResponse,
  TradingAgentType,
} from '../../types.js'
import type {
  CompactWaveTelemetryBundle,
  GTIScore,
  OpeningRange,
  SwingPoint,
  VolumeProfile,
} from '../../../types/analysis.js'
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

export interface IndexRegimeRiskBounds {
  readonly minSlPct: number
  readonly maxSlPct: number
  readonly maxTargetPct: number
  readonly minRiskRewardRatio: number
}

export interface IndexOptionsPolicyConfig {
  readonly policyVersion: string
  readonly maxVixAllowed: number
  readonly minExecutionConfidence: number
  readonly fullSizeConfidence: number
  readonly minTrapReversalScore: number
  readonly maxScalperVwapZScore: number
  readonly maxTrendBlowoffVwapZScore: number
  readonly gtiSevereOppositionThreshold: number
  readonly gtiMildOppositionThreshold: number
  readonly maxIvrForAtmBuy: number
  readonly minItmDeltaForHighIvr: number
  readonly minItmDeltaForZeroDteChop: number
  readonly scalperBounds: IndexRegimeRiskBounds
  readonly trendBounds: IndexRegimeRiskBounds
  readonly swingBounds: IndexRegimeRiskBounds
}

export const DEFAULT_INDEX_OPTIONS_POLICY: IndexOptionsPolicyConfig = Object.freeze({
  policyVersion: '2026.12.v3-index-options',
  maxVixAllowed: 25,
  minExecutionConfidence: 75,
  fullSizeConfidence: 75,
  minTrapReversalScore: 3,
  maxScalperVwapZScore: 2.0,
  maxTrendBlowoffVwapZScore: 3.5,
  gtiSevereOppositionThreshold: 0.6,
  gtiMildOppositionThreshold: 0.3,
  maxIvrForAtmBuy: 70,
  minItmDeltaForHighIvr: 0.55,
  minItmDeltaForZeroDteChop: 0.6,
  scalperBounds: Object.freeze({
    minSlPct: 0.0004,
    maxSlPct: 0.015,
    maxTargetPct: 0.03,
    minRiskRewardRatio: 1.2,
  }),
  trendBounds: Object.freeze({
    minSlPct: 0.0008,
    maxSlPct: 0.02,
    maxTargetPct: 0.05,
    minRiskRewardRatio: 1.5,
  }),
  swingBounds: Object.freeze({
    minSlPct: 0.001,
    maxSlPct: 0.025,
    maxTargetPct: 0.05,
    minRiskRewardRatio: 1.5,
  }),
})

export const INDEX_OPTIONS_TOOL_GRANTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  IndexStructureAgent: Object.freeze([
    'inspectWaveAndSwings',
    'getReversalQualityBreakdown',
    'inspectIndexSessionHorizon',
  ]),
  IndexOptionsFlowAgent: Object.freeze([
    'inspectIndexOptionChain',
    'simulateIndexStrikePayoff',
    'inspectOptionVelocity',
    'inspectDynamicGreeksSurface',
  ]),
  IndexMacroGtiAgent: Object.freeze(['inspectGtiComponents', 'inspectVixAndNewsRegime']),
  IndexAdversarialCriticAgent: Object.freeze(['queryIndexRegimeFailures', 'verifyIndexPreFlightAndRRMargin']),
  IndexDialecticCouncilAgent: Object.freeze(['auditSpecialistAlignment']),
  IndexConsensusJudgeAgent: Object.freeze(['verifyFinalIndexTradePlan']),
  IndexPositionGuardianAgent: Object.freeze(['inspectOpenIndexPositionMetrics']),
})

export interface IndexPreFlightGates {
  readonly isBlocked: boolean
  readonly blockReasons: readonly string[]
  readonly allowedActions: readonly AIOptionAction[]
  readonly scalperAllowedActions: readonly AIOptionAction[]
  readonly trendAllowedActions: readonly AIOptionAction[]
  readonly trapAllowedActions: readonly AIOptionAction[]
  readonly reducedSizingMandatory: boolean
  readonly cautionNotes: readonly string[]
}

export interface IndexStructureSlice {
  readonly symbol: string
  readonly mode: string
  readonly istTime: string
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
    readonly openingRange?: OpeningRange | undefined
    readonly volumeProfile?: Omit<VolumeProfile, 'nodes'> | undefined
  } | null
  readonly reversalScore: { readonly bullish: number; readonly bearish: number }
  readonly waveBundle?: CompactWaveTelemetryBundle | undefined
  readonly liveTrigger?:
    | {
        readonly reason: string
        readonly lastPrice: number
        readonly downsampledTicks: readonly number[]
      }
    | undefined
  readonly omittedContextManifest: readonly string[]
}

export interface IndexOptionStrikeRow {
  readonly strike: number
  readonly type: 'CE' | 'PE'
  readonly symbol: string
  readonly ltp: number
  readonly oi: number
  readonly intervalOi: number
  readonly buildup: string
  readonly delta: number
  readonly gamma: number
  readonly theta: number
  readonly iv: number
}

export interface IndexOptionsSlice {
  readonly symbol: string
  readonly spotPrice: number
  readonly atmStrike: number
  readonly strikeStep: number
  readonly pcr: number
  readonly pcrAtm: number
  readonly pcrChange?: number | undefined
  readonly atmNetFlow?: number | undefined
  readonly flowSentiment?: string | undefined
  readonly shortCoveringStrikes?: readonly number[] | undefined
  readonly sentiment: string
  readonly atmSentiment: string
  readonly marketFlow: string
  readonly supportWall: number
  readonly resistanceWall: number
  readonly ivRank: number
  readonly ivPercentile: number
  readonly daysToExpiry: number
  readonly recommendedBuyStrikeCE?:
    | {
        readonly strike: number
        readonly rationale: string
        readonly expectedGamma: number
        readonly gammaPremiumRatio: number
      }
    | undefined
  readonly recommendedBuyStrikePE?:
    | {
        readonly strike: number
        readonly rationale: string
        readonly expectedGamma: number
        readonly gammaPremiumRatio: number
      }
    | undefined
  readonly topShortCovering: readonly string[]
  readonly topLongBuildup: readonly string[]
  readonly focusedRows: readonly IndexOptionStrikeRow[]
  readonly omittedContextManifest: readonly string[]
}

export interface IndexMacroSlice {
  readonly symbol: string
  readonly istTime: string
  readonly vix: {
    readonly current: number
    readonly change: number
    readonly sentiment: string
  }
  readonly newsSentiment: AISentimentResponse
  readonly gtiScore?: GTIScore | undefined
  readonly omittedContextManifest: readonly string[]
}

export interface IndexStructureReport {
  readonly activeRegime: TradingAgentType
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly setup: AIMarketActivitySetup
  readonly wavePhase: string
  readonly confidence: number
  readonly structuralSupport: number
  readonly structuralResistance: number
  readonly candidateIndexStopLoss: number
  readonly candidateIndexTargets: readonly number[]
  readonly citedIndicators?: CitedIndicatorMap | undefined
  readonly reason: string
}

export interface IndexOptionsFlowReport {
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly confidence: number
  readonly dominantFlow: string
  readonly recommendedStrike: number | null
  readonly recommendedOptionAction: AIOptionAction
  readonly ivCrushRisk: 'LOW' | 'MODERATE' | 'HIGH'
  readonly thetaDecayRisk: 'LOW' | 'MODERATE' | 'HIGH'
  readonly keySignals: readonly string[]
  readonly citedIndicators?: CitedIndicatorMap | undefined
  readonly reason: string
}

export interface IndexMacroGtiReport {
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly confidence: number
  readonly vixRegime: 'CALM' | 'ELEVATED' | 'EXTREME'
  readonly institutionalFlowAligned: boolean
  readonly vetoRecommended: boolean
  readonly citedIndicators?: CitedIndicatorMap | undefined
  readonly reason: string
}

export interface IndexCriticReport {
  readonly verdict: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  readonly preMortemFailureScenario: string
  readonly counterEvidence: readonly string[]
  readonly flowContradictionDetected: boolean
  readonly recommendedConfidenceAdjustment: number
  readonly mandatoryConditions: readonly string[]
  readonly reason: string
}

export interface IndexPositionEvaluationHistoryEntry {
  readonly timestampMs: number
  readonly decision: 'HOLD' | 'EXIT' | 'UPDATE_SL'
  readonly newIndexStopLoss: number | null
  readonly reason: string
}

export interface IndexPositionGuardianReport {
  readonly decision: 'HOLD' | 'EXIT' | 'UPDATE_SL'
  readonly newIndexStopLoss: number | null
  readonly riskRewardRatio: number | null
  readonly trailingStyle: 'LOOSE' | 'TIGHT' | 'EXTREME'
  readonly cleanSlateCounterfactual: 'WOULD_ENTER_FRESH' | 'HOLD_ONLY' | 'THESIS_BROKEN'
  readonly confidence: number
  readonly reason: string
}

export interface IndexOptionsBlackboard {
  readonly runId: string
  readonly claimVersion: number
  readonly symbol: string
  readonly userId: string
  readonly startedAtMs: number
  readonly deadlineMs: number
  readonly policy: IndexOptionsPolicyConfig
  readonly taskContract: TaskContract
  readonly preFlightGates: IndexPreFlightGates
  readonly structureSlice: IndexStructureSlice
  readonly optionsSlice: IndexOptionsSlice
  readonly macroSlice: IndexMacroSlice
  readonly rawSwingPoints15m: readonly SwingPoint[]
  readonly rawOptionRows: readonly IndexOptionStrikeRow[]
  readonly waveBundle?: CompactWaveTelemetryBundle | undefined
  readonly memoryContextTagged: TaggedValue<string>
  lifecycleState: TaskLifecycleState
  activeAgent: TradingAgentType
  structureEnvelope?: AgentMessage<IndexStructureReport> | undefined
  optionsEnvelope?: AgentMessage<IndexOptionsFlowReport> | undefined
  macroEnvelope?: AgentMessage<IndexMacroGtiReport> | undefined
  conflictMatrix?: ConflictMatrix | undefined
  criticEnvelope?: AgentMessage<IndexCriticReport> | undefined
  deliberationCouncil?: DeliberationCouncilSynthesis | undefined
  finalDecision?: AISuccessResponse | undefined
  mathValidationErrors: string[]
  repairAttempts: number
  traceSpans: AgentTraceSpan[]
  coordinationMetrics?: CoordinationMetrics | undefined
}
