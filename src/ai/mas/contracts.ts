import type {
  AutonomyContract,
  CapabilityGrant,
  CitedIndicatorMap,
  StructureBlackboardSlice,
  OptionsBlackboardSlice,
  MacroBlackboardSlice,
} from './types.js'
export {
  AgentBudget,
  AtomicBudgetLedger,
  CircuitBreaker,
  MasEvaluatorService,
  MessageBusValidator,
  RetryAndRepairPolicy,
  RunDeadline,
  createTaggedValue,
  type CircuitState,
  type FailureClassification,
} from './core/contracts.js'

// ============================================================================
// B2 (Ch. 2 pp. 26-30 & Ch. 4 p. 92): MultiLevelVerifier (Task, Self, Peer Models)
// ============================================================================
export class MultiLevelVerifier {
  private readonly peerCredenceScores = new Map<string, number>([
    ['RegimeAndStructureAgent', 1.0],
    ['OptionsFlowAgent', 1.0],
    ['MacroSentimentAgent', 0.85],
  ])

  private totalRuns = 0
  private totalEscalations = 0

  /**
   * Task-Model Verification: Ensures market data snapshot is complete and non-impoverished.
   */
  public verifyTaskModelInputScope(
    structure: StructureBlackboardSlice,
    options: OptionsBlackboardSlice
  ): { valid: boolean; reason?: string } {
    if (!structure.tf15m || structure.tf15m.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 15m spot price missing or non-positive' }
    }
    if (!structure.tf1h || structure.tf1h.price <= 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: 1h timeframe missing' }
    }
    if (options.atmStrike <= 0 && options.focusedRows.length > 0) {
      return { valid: false, reason: 'TASK_MODEL_IMPOVERISHED: ATM strike missing with active option rows' }
    }
    return { valid: true }
  }

  /**
   * Self-Model Verification:
   * 1. Reasoning-Action Consistency Check (catches 13.2% MAST failure mode, Ch. 11 p. 415)
   * 2. Ground-Truth Indicator Citation Check (_validate_citations, Ch. 4 p. 92)
   */
  public verifySelfModelOutput(params: {
    bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
    reason: string
    citedIndicators?: CitedIndicatorMap | undefined
    structure: StructureBlackboardSlice
    options: OptionsBlackboardSlice
    macro: MacroBlackboardSlice
  }): { valid: boolean; discrepancies: string[] } {
    const discrepancies = [
      ...this.checkReasoningActionConsistency(params.bias, params.reason),
      ...this.validateCitations(params.citedIndicators, params.structure, params.options, params.macro),
    ]
    return {
      valid: discrepancies.length === 0,
      discrepancies,
    }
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
    structure: StructureBlackboardSlice,
    options: OptionsBlackboardSlice,
    macro: MacroBlackboardSlice
  ): string[] {
    if (!cited) return []

    const checks: (string | null)[] = [
      cited.rsi14 !== undefined && Math.abs(cited.rsi14 - structure.tf15m.rsi14) > 3.0
        ? `CITATION_MISMATCH: Cited rsi14 (${cited.rsi14}) differs from 15m ground truth (${structure.tf15m.rsi14})`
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

  /**
   * Peer-Model Verification (CP-WBFT dynamic credence weighting, Ch. 2 p. 29):
   */
  public getPeerCredenceWeight(agentName: string): number {
    return this.peerCredenceScores.get(agentName) ?? 0.8
  }

  public updatePeerCredence(agentName: string, citationAccurate: boolean): number {
    const current = this.getPeerCredenceWeight(agentName)
    const updated = citationAccurate ? Math.min(1.25, current + 0.05) : Math.max(0.3, current - 0.15)
    this.peerCredenceScores.set(agentName, Number(updated.toFixed(3)))
    return updated
  }

  public recordEscalationOutcome(didEscalateOrAbstain: boolean): {
    escalationRate: number
    withinHealthyBand: boolean
  } {
    this.totalRuns += 1
    if (didEscalateOrAbstain) this.totalEscalations += 1
    const rate = this.totalRuns > 0 ? this.totalEscalations / this.totalRuns : 0
    return {
      escalationRate: Number(rate.toFixed(4)),
      withinHealthyBand: rate >= 0.02 && rate <= 0.2,
    }
  }
}

// ============================================================================
// B1 & B12: Pre-defined AutonomyContracts & CapabilityGrant builder
// ============================================================================

export const AGENT_AUTONOMY_CONTRACTS: Readonly<Record<string, AutonomyContract>> = Object.freeze({
  RegimeAndStructureAgent: {
    role: 'Price Action, Elliott Wave & Multi-Timeframe Structure Specialist',
    goal: 'Classify active regime (SCALPER vs TREND), wave phase, and structural index invalidation/targets.',
    observableState: ['structureSlice', 'rawSwingPoints15m'],
    decisionScope: ['activeRegime', 'bias', 'setup', 'candidateIndexStopLoss', 'candidateIndexTargets'],
    feedbackLoop: 'Self-Model citation verifier & Peer credence update',
    healthyEscalationBand: [0.02, 0.2],
  },
  OptionsFlowAgent: {
    role: 'NSE Options Chain, OI/COI Buildup & Greeks Specialist',
    goal: 'Determine institutional options flow bias and select optimal Gamma/Delta strike.',
    observableState: ['optionsSlice', 'rawOptionRows'],
    decisionScope: ['bias', 'recommendedStrike', 'recommendedOptionAction', 'ivCrushRisk', 'thetaDecayRisk'],
    feedbackLoop: 'Self-Model PCR citation verifier & 2nd-Order Taylor payoff check',
    healthyEscalationBand: [0.02, 0.2],
  },
  MacroSentimentAgent: {
    role: 'Volatility (India VIX), News Sentiment & GTI Institutional Order Flow Specialist',
    goal: 'Assess macro tail-risk and institutional flow alignment.',
    observableState: ['macroSlice'],
    decisionScope: ['bias', 'vixRegime', 'institutionalFlowAligned', 'vetoRecommended'],
    feedbackLoop: 'GTI composite citation check',
    healthyEscalationBand: [0.02, 0.2],
  },
  AdversarialCriticAgent: {
    role: 'Pre-Mortem Red-Team Critic & Flow Contradiction Detector',
    goal: 'Challenge specialist consensus using disjoint evidence (past regime failures, flow divergence, R:R math).',
    observableState: ['structureEnvelope', 'optionsEnvelope', 'macroEnvelope', 'conflictMatrix', 'memoryContextTagged'],
    decisionScope: ['verdict', 'recommendedConfidenceAdjustment', 'mandatoryConditions'],
    feedbackLoop: 'False-positive/false-negative veto tracking',
    healthyEscalationBand: [0.05, 0.3],
  },
  ConsensusJudgeAgent: {
    role: 'Final Trade Synthesis & Risk-Bounded Execution Judge',
    goal: 'Synthesize verified specialist claims and critic pre-mortem into a mathematically valid trade plan.',
    observableState: ['preFlightGates', 'structureEnvelope', 'optionsEnvelope', 'macroEnvelope', 'criticEnvelope'],
    decisionScope: ['decision', 'optionAction', 'strike', 'entry', 'stopLoss', 'targets', 'riskRewardRatio'],
    feedbackLoop: 'Ordered Runtime Policy Gate & 1-Shot Math/Schema Repair',
    healthyEscalationBand: [0.05, 0.25],
  },
})

export function buildAgentCapabilityGrant(
  agentName: string,
  claimVersion: number,
  allowedTools: readonly string[],
  readableSlices: readonly string[],
  writableFields: readonly string[]
): CapabilityGrant {
  const now = Date.now()
  return Object.freeze({
    grantId: `grant_${agentName}_v${claimVersion}_${now}`,
    granteeAgent: agentName,
    issuer: 'TradingMASOrchestrator',
    allowedTools,
    readableSlices,
    writableFields,
    maxToolCalls: 3,
    maxTokens: 12000,
    issuedAtMs: now,
    expiresAtMs: now + 25000,
    claimVersionBound: claimVersion,
    delegationDepth: 1,
  })
}
