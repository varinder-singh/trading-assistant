import type { AIOptionAction, LLMToolCallRecord } from '../../types.js'
import type { OpeningRange, WaveContext } from '../../../types/analysis.js'

export interface AutonomyContract {
  readonly role: string
  readonly goal: string
  readonly observableState: readonly string[]
  readonly decisionScope: readonly string[]
  readonly feedbackLoop: string
  readonly healthyEscalationBand: readonly [number, number]
}

export interface TaskContract {
  readonly contractId: string
  readonly objective: string
  readonly constraints: readonly string[]
  readonly successCriteria: readonly string[]
  readonly escalationTrigger: string
}

export type TaskLifecycleState = 'succeeded' | 'failed' | 'rejected' | 'expired' | 'canceled'

export interface HandoffPayload<T> {
  readonly claim: T
  readonly provenance: {
    readonly sourceAgent: string
    readonly citedFields: readonly string[]
    readonly toolCallsUsed: readonly string[]
  }
  readonly uncertainty: readonly string[]
  readonly action: 'PROPOSE' | 'CRITIQUE' | 'SYNTHESIZE' | 'VETO' | 'ABSTAIN'
  readonly permissions: readonly string[]
  readonly resultSchema: string
  readonly acceptance: {
    readonly verifiedCitations: boolean
    readonly verifiedReasoningActionMatch: boolean
    readonly withinDeadline: boolean
  }
}

export interface AgentMessage<T> {
  readonly messageId: string
  readonly correlationId: string
  readonly sender: string
  readonly recipient: string
  readonly claimVersion: number
  readonly timestampMs: number
  readonly deadlineRemainingMs: number
  readonly lifecycleState: TaskLifecycleState
  readonly handoff: HandoffPayload<T>
  readonly hmacSignature: string
}

export type TrustLabel = 'TRUSTED_SYSTEM' | 'VERIFIED_TOOL' | 'UNTRUSTED_MEMORY' | 'UNTRUSTED_EXTERNAL'

export interface TaggedValue<T> {
  readonly value: T
  readonly trustLabel: TrustLabel
  readonly source: string
  readonly sanitizedAtMs: number
}

export interface CapabilityGrant {
  readonly grantId: string
  readonly granteeAgent: string
  readonly issuer: string
  readonly allowedTools: readonly string[]
  readonly readableSlices: readonly string[]
  readonly writableFields: readonly string[]
  readonly maxToolCalls: number
  readonly maxTokens: number
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly claimVersionBound: number
  readonly delegationDepth: number
}

export interface OTelMasSpanAttributes {
  readonly 'gen_ai.system': string
  readonly 'gen_ai.request.model': string
  readonly 'gen_ai.agent.name': string
  readonly 'gen_ai.usage.input_tokens': number
  readonly 'gen_ai.usage.output_tokens': number
  readonly 'gen_ai.usage.cached_tokens': number
  readonly 'mas.workflow.id': string
  readonly 'mas.step.index': number
  readonly 'mas.pattern': 'PARALLEL_FANOUT' | 'ADVERSARIAL_DEBATE' | 'HIERARCHICAL_JUDGE' | 'REFLEXION_REPAIR'
  readonly 'mas.handoff.source': string
  readonly 'mas.handoff.target': string
  readonly 'mas.termination_reason': TaskLifecycleState
}

export interface AgentTraceSpan {
  readonly nodeId: string
  readonly agentName: string
  readonly startedAtMs: number
  readonly durationMs: number
  readonly status: 'ok' | 'degraded' | 'vetoed' | 'repaired' | 'canceled'
  readonly summary: string
  readonly toolCalls: readonly LLMToolCallRecord[]
  readonly otelAttributes: OTelMasSpanAttributes
}

export interface CoordinationMetrics {
  readonly redundancyRatio: number
  readonly workloadConcentration: number
  readonly handoffRetention: number
  readonly convergenceRounds: number
  readonly costPerSuccessfulOutcomeTokens: number
  readonly passPowerK: number
}

export interface ConflictMatrix {
  readonly unanimousDirection: 'BULLISH' | 'BEARISH' | 'NONE'
  readonly hasDirectConflict: boolean
  readonly conflicts: readonly string[]
  readonly missingPerspectives: readonly string[]
  readonly weightedBullishScore: number
  readonly weightedBearishScore: number
  readonly highestConvictionAgent: string
}

export interface CitedIndicatorMap {
  readonly rsi14?: number | undefined
  readonly vwap?: number | undefined
  readonly support?: number | undefined
  readonly resistance?: number | undefined
  readonly pcr?: number | undefined
  readonly gtiComposite?: number | undefined
}

export interface TimeframeSummarySlice {
  readonly timeframe: string
  readonly price: number
  readonly vwap: number
  readonly vwapPosition: string
  readonly vwapZScore: number
  readonly rsi14: number
  readonly support: number
  readonly resistance: number
  readonly atr14: number
  readonly trend: string
  readonly ema: Record<string, number>
  readonly emaSlope: Record<string, number>
  readonly adx?: { readonly adx: number; readonly plusDI: number; readonly minusDI: number } | undefined
  readonly wavePhase?: WaveContext['currentPhase'] | undefined
  readonly wave5Target?: number | undefined
  readonly fibZones?: WaveContext['fibZones'] | undefined
  readonly openingRange?: OpeningRange | undefined
  readonly recentSwingsCount: number
}

export interface DeliberationSpeech {
  readonly agentName: string
  readonly role: 'PROPOSAL' | 'COUNTER_ARGUMENT' | 'REBUTTAL' | 'SYNTHESIS'
  readonly thesis: string
  readonly citedEvidence: readonly string[]
  readonly recommendedAction: AIOptionAction | 'NO_TRADE'
}

export interface DeliberationCouncilSynthesis {
  readonly consensusReached: boolean
  readonly consensusBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'NO_TRADE'
  readonly consensusOptionAction: AIOptionAction
  readonly confidence: number
  readonly resolutionRationale: string
  readonly executionDirectives: {
    readonly requirePullbackLimit?: boolean | undefined
    readonly suggestedLimitPrice?: number | undefined
    readonly minDeltaRequired?: number | undefined
    readonly tightenedIndexStopLoss?: number | undefined
    readonly mandatoryConditions: readonly string[]
  }
  readonly speeches: readonly DeliberationSpeech[]
}

export interface PostMortemDistilledLesson {
  readonly tradeId: string
  readonly symbol: string
  readonly regime: string
  readonly setup: string
  readonly outcome: 'WIN' | 'LOSS'
  readonly pnl: number
  readonly rootCauseCategory:
    | 'VALID_EXECUTION'
    | 'FALSE_BREAKOUT_TRAP'
    | 'OPTIONS_FLOW_MISMATCH'
    | 'PREMATURE_STOP_SHAKEOUT'
    | 'THETA_IV_CRUSH'
  readonly actionableRule: string
  readonly importanceScore: number
  readonly candidateLineageId: string
}
