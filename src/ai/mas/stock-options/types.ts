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

export type StockOptionAction = 'BUY_CE' | 'BUY_PE' | 'NONE'

export interface StockOptionsRiskBounds {
  readonly minSlPct: number
  readonly maxSlPct: number
  readonly maxTargetPct: number
  readonly minRiskRewardRatio: number
}

/**
 * Policy thresholds governing Stock F&O Option deliberation, regulatory physical-settlement
 * cutoffs (SEBI 4-day NSE rule vs exchange defaults), liquidity spreads, and risk bounds.
 */
export interface StockOptionsPolicyConfig {
  readonly policyVersion: string
  readonly minExecutionConfidence: number
  readonly fullSizeConfidence: number
  readonly nseMinDaysToExpiry: number
  readonly defaultMinDaysToExpiry: number
  readonly maxBidAskSpreadPct: number
  readonly defaultOptionStopLossPct: number
  readonly defaultMaxOptionRiskPerTrade: number | null
  readonly minRsi15mForPut: number
  readonly maxRsi15mForCall: number
  readonly minRsi5mForPut: number
  readonly maxRsi5mForCall: number
  readonly intradayBounds: StockOptionsRiskBounds
  readonly swingBounds: StockOptionsRiskBounds
}

export const DEFAULT_STOCK_OPTIONS_POLICY: StockOptionsPolicyConfig = Object.freeze({
  policyVersion: '2026.12.v3-stock-options',
  minExecutionConfidence: 75,
  fullSizeConfidence: 75,
  nseMinDaysToExpiry: 4,
  defaultMinDaysToExpiry: 1,
  maxBidAskSpreadPct: 12,
  defaultOptionStopLossPct: 0.18,
  defaultMaxOptionRiskPerTrade: null,
  minRsi15mForPut: 35,
  maxRsi15mForCall: 65,
  minRsi5mForPut: 25,
  maxRsi5mForCall: 75,
  intradayBounds: Object.freeze({
    minSlPct: 0.004,
    maxSlPct: 0.035,
    maxTargetPct: 0.06,
    minRiskRewardRatio: 1.4,
  }),
  swingBounds: Object.freeze({
    minSlPct: 0.008,
    maxSlPct: 0.05,
    maxTargetPct: 0.12,
    minRiskRewardRatio: 1.5,
  }),
})

/**
 * Mutually exclusive tool grants across all 7 Stock F&O Options agents so no specialist,
 * critic, council, judge, or guardian overlaps tools or leaks into Index/Cash-Equity flows.
 */
export const STOCK_OPTIONS_TOOL_GRANTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  StockOptionStructureAgent: Object.freeze([
    'inspectStockOptionSwingsAndVwap',
    'inspectStockOptionWaveConfluence',
    'inspectStockOptionMicrostructure',
    'inspectStockOptionSessionHorizon',
  ]),
  StockOptionChainAgent: Object.freeze([
    'inspectStockOptionChainLiquidity',
    'simulateStockOptionLotRiskAndPayoff',
    'evaluateStockOptionWaveSuitability',
    'inspectPhysicalSettlementAndExpiry',
  ]),
  StockOptionBenchmarkAgent: Object.freeze([
    'inspectStockOptionBenchmarkStrength',
    'inspectStockOptionVolatilityRegime',
  ]),
  StockOptionAdversarialCriticAgent: Object.freeze([
    'queryStockOptionRegimeFailures',
    'auditStockOptionWaveGuardrails',
    'verifyStockOptionSlippageAndSettlement',
  ]),
  StockOptionDialecticCouncilAgent: Object.freeze(['auditStockOptionSpecialistAlignment']),
  StockOptionConsensusJudgeAgent: Object.freeze(['verifyFinalStockOptionTradePlan']),
  StockOptionPositionGuardianAgent: Object.freeze(['inspectOpenStockOptionPositionMetrics']),
})

export interface StockOptionMicrostructureSnapshot {
  readonly atp: number
  readonly changePct: number
  readonly volumeSurgeRatio: number
  readonly obi: number
  readonly minuteBuckets: readonly number[]
  readonly dayHigh?: number | undefined
  readonly dayLow?: number | undefined
}

export interface StockOptionStructureSlice {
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
  readonly microstructure: StockOptionMicrostructureSnapshot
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

export interface StockOptionStrikeRow {
  readonly strike: number
  readonly type: 'CE' | 'PE'
  readonly symbol: string
  readonly ltp: number
  readonly bid: number
  readonly ask: number
  readonly spreadPct: number
  readonly volume: number
  readonly oi: number
  readonly intervalOi: number
  readonly buildup: string
  readonly delta: number
  readonly gamma: number
  readonly theta: number
  readonly iv: number
}

export interface StockOptionChainSlice {
  readonly symbol: string
  readonly marketId: MarketId
  readonly spotPrice: number
  readonly atmStrike: number
  readonly strikeStep: number
  readonly lotSize: number
  readonly nearestExpiry: string
  readonly daysToExpiry: number
  readonly minDaysToExpiry: number
  readonly isNearPhysicalSettlement: boolean
  readonly isInFnoBan: boolean
  readonly maxOptionRiskPerTrade: number | null
  readonly optionStopLossPct: number
  readonly pcr: number
  readonly marketFlow: string
  readonly supportWall: number
  readonly resistanceWall: number
  readonly ivRank: number
  readonly focusedRows: readonly StockOptionStrikeRow[]
  readonly omittedContextManifest: readonly string[]
}

export interface StockOptionBenchmarkSlice {
  readonly symbol: string
  readonly marketId: MarketId
  readonly sessionTime: string
  readonly benchmark?:
    | {
        readonly symbol: string
        readonly trend15m: string
        readonly rsi15m: number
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

export interface DirectionalGateStatus {
  readonly permitted: boolean
  readonly reason: string | null
}

export interface StockOptionsPreFlightGates {
  readonly isBlocked: boolean
  readonly blockReasons: readonly string[]
  readonly allowedActions: readonly StockOptionAction[]
  readonly callGate: DirectionalGateStatus
  readonly putGate: DirectionalGateStatus
  readonly cautionNotes: readonly string[]
}

export interface StockOptionStructureReport {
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

export interface StockOptionChainReport {
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly confidence: number
  readonly dominantFlow: string
  readonly recommendedStrike: number | null
  readonly recommendedOptionAction: StockOptionAction
  readonly liquidityVerdict: 'LIQUID' | 'THIN' | 'ILLIQUID'
  readonly ivCrushRisk: 'LOW' | 'MODERATE' | 'HIGH'
  readonly lotRiskApproved: boolean
  readonly keySignals: readonly string[]
  readonly reason: string
}

export interface StockOptionBenchmarkReport {
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly confidence: number
  readonly volatilityRegime: 'CALM' | 'ELEVATED' | 'EXTREME'
  readonly benchmarkAligned: boolean
  readonly vetoRecommended: boolean
  readonly reason: string
}

export interface StockOptionCriticReport {
  readonly verdict: 'APPROVE' | 'CHALLENGE_REDUCE_SIZE' | 'HARD_VETO'
  readonly preMortemFailureScenario: string
  readonly counterEvidence: readonly string[]
  readonly settlementOrSlippageRisk: boolean
  readonly recommendedConfidenceAdjustment: number
  readonly mandatoryConditions: readonly string[]
  readonly reason: string
}

export interface StockOptionPositionEvaluationHistoryEntry {
  readonly timestampMs: number
  readonly decision: 'HOLD' | 'EXIT' | 'UPDATE_SL'
  readonly newStopLoss: number | null
  readonly reason: string
}

export interface StockOptionPositionGuardianReport {
  readonly decision: 'HOLD' | 'EXIT' | 'UPDATE_SL'
  readonly newStopLoss: number | null
  readonly riskRewardRatio: number | null
  readonly trailingStyle: 'LOOSE' | 'TIGHT' | 'EXTREME'
  readonly cleanSlateCounterfactual: 'WOULD_ENTER_FRESH' | 'HOLD_ONLY' | 'THESIS_BROKEN'
  readonly confidence: number
  readonly reason: string
}

export interface StockOptionsBlackboard {
  readonly runId: string
  readonly claimVersion: number
  readonly symbol: string
  readonly userId: string
  readonly marketId: MarketId
  readonly marketName: string
  readonly currency: string
  readonly timezone: string
  readonly startedAtMs: number
  readonly deadlineMs: number
  readonly policy: StockOptionsPolicyConfig
  readonly taskContract: TaskContract
  readonly preFlightGates: StockOptionsPreFlightGates
  readonly structureSlice: StockOptionStructureSlice
  readonly chainSlice: StockOptionChainSlice
  readonly benchmarkSlice: StockOptionBenchmarkSlice
  readonly rawSwingPoints15m: readonly SwingPoint[]
  readonly waveBundle?: CompactWaveTelemetryBundle | undefined
  readonly triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined
  readonly wave2Context?: Wave2CandidatePayload | undefined
  readonly memoryContextTagged: TaggedValue<string>
  lifecycleState: TaskLifecycleState
  activeAgent: TradingAgentType
  structureEnvelope?: AgentMessage<StockOptionStructureReport> | undefined
  chainEnvelope?: AgentMessage<StockOptionChainReport> | undefined
  benchmarkEnvelope?: AgentMessage<StockOptionBenchmarkReport> | undefined
  conflictMatrix?: ConflictMatrix | undefined
  criticEnvelope?: AgentMessage<StockOptionCriticReport> | undefined
  deliberationCouncil?: DeliberationCouncilSynthesis | undefined
  finalDecision?: AISuccessResponse | undefined
  mathValidationErrors: string[]
  repairAttempts: number
  traceSpans: AgentTraceSpan[]
  coordinationMetrics?: CoordinationMetrics | undefined
}
