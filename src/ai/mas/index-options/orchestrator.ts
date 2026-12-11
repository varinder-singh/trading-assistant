import crypto from 'node:crypto'
import type { AISuccessResponse, LLMProvider, TradingAgentType } from '../../types.js'
import type { SwingPoint } from '../../../types/analysis.js'
import type { MemoryService } from '../../memory.js'
import {
  AtomicBudgetLedger,
  CircuitBreaker,
  MasEvaluatorService,
  MessageBusValidator,
  RetryAndRepairPolicy,
  RunDeadline,
} from '../core/contracts.js'
import { END_NODE, StateGraph } from '../core/graph.js'
import { assertDisjointToolGrants } from '../core/mediator.js'
import { emitMasAgentUpdate } from '../core/telemetry.js'
import type { TaskContract } from '../core/types.js'
import { IndexOptionsBlackboardScoper, IndexOptionsVerifier } from './blackboard.js'
import {
  IndexAdversarialCriticAgent,
  IndexConsensusJudgeAgent,
  IndexDialecticCouncilAgent,
  IndexMacroGtiAgent,
  IndexOptionsFlowAgent,
  IndexPositionGuardianAgent,
  IndexStructureAgent,
  resolveIndexSpotPrice,
} from './agents.js'
import { sanitizeIndexOptionsDecision } from './sanitizer.js'
import { IndexOptionsMathValidator } from './tools.js'
import {
  DEFAULT_INDEX_OPTIONS_POLICY,
  INDEX_OPTIONS_TOOL_GRANTS,
  type IndexOptionsBlackboard,
  type IndexOptionsPolicyConfig,
} from './types.js'

/**
 * Orchestrates the strictly isolated Index Options MAS (NIFTY/BANKNIFTY/SENSEX) DAG,
 * enforcing disjoint tool grants, claim supersession, and deterministic pre/post-flight verification.
 */
export class IndexOptionsMASOrchestrator {
  private readonly scoper: IndexOptionsBlackboardScoper
  private readonly bus = new MessageBusValidator()
  private readonly verifier = new IndexOptionsVerifier()
  private readonly circuitBreaker = new CircuitBreaker()
  private readonly retryPolicy = new RetryAndRepairPolicy()
  private readonly evaluator = new MasEvaluatorService()
  private readonly mathValidator: IndexOptionsMathValidator
  private readonly structureAgent = new IndexStructureAgent()
  private readonly optionsAgent = new IndexOptionsFlowAgent()
  private readonly macroAgent = new IndexMacroGtiAgent()
  private readonly criticAgent = new IndexAdversarialCriticAgent()
  private readonly councilAgent = new IndexDialecticCouncilAgent()
  private readonly judgeAgent = new IndexConsensusJudgeAgent()
  public readonly guardianAgent = new IndexPositionGuardianAgent()

  private readonly latestClaimVersionBySymbol = new Map<string, number>()

  constructor(
    private readonly providerFactory: () => LLMProvider,
    private readonly memory: MemoryService,
    private readonly policy: IndexOptionsPolicyConfig = DEFAULT_INDEX_OPTIONS_POLICY
  ) {
    assertDisjointToolGrants(INDEX_OPTIONS_TOOL_GRANTS)
    this.scoper = new IndexOptionsBlackboardScoper(policy)
    this.mathValidator = new IndexOptionsMathValidator(policy)
  }

  /**
   * Increments the monotonic claim epoch per symbol so late async worker results from a
   * superseded analysis cycle cannot overwrite newer blackboard state.
   */
  public nextClaimVersion(symbol: string): number {
    const key = (symbol || 'NIFTY').toUpperCase()
    const next = (this.latestClaimVersionBySymbol.get(key) ?? 0) + 1
    this.latestClaimVersionBySymbol.set(key, next)
    return next
  }

  /**
   * Checks whether a newer analysis epoch has already superseded this worker's claim so
   * stale index signals are safely discarded before judge aggregation.
   */
  public isClaimSuperseded(symbol: string, claimVersion: number): boolean {
    const key = (symbol || 'NIFTY').toUpperCase()
    const latest = this.latestClaimVersionBySymbol.get(key) ?? claimVersion
    return claimVersion < latest
  }

  /**
   * Executes the 3-stage Index Options MAS state graph end-to-end, asserting tool
   * exclusivity and guarding against deadline overruns before returning a sanitized trade decision.
   */
  public async executeGraph(
    input: Record<string, unknown>,
    agentType: TradingAgentType = 'SCALPER',
    userId: string = ''
  ): Promise<AISuccessResponse> {
    const symbol = String(input.symbol || 'NIFTY')
    const claimVersion = this.nextClaimVersion(symbol)
    const runId = `index_mas_${symbol}_v${claimVersion}_${crypto.randomUUID().slice(0, 8)}`
    const deadline = new RunDeadline(25000)
    const budgetLedger = new AtomicBudgetLedger(48000)

    const blackboard = await this.initializeBlackboard({
      input,
      symbol,
      claimVersion,
      runId,
      agentType,
      userId,
    })

    const taskModelCheck = this.verifier.verifyTaskModelInputScope(blackboard.structureSlice, blackboard.optionsSlice)
    if (!taskModelCheck.valid || blackboard.preFlightGates.isBlocked) {
      const reason = !taskModelCheck.valid
        ? taskModelCheck.reason!
        : `Pre-Flight Gate Blocked: ${blackboard.preFlightGates.blockReasons.join('; ')}`
      return this.buildAbstainResponse(blackboard, reason)
    }

    const provider = this.providerFactory()
    const graph = this.buildWorkflowGraph(provider, deadline, budgetLedger, input)

    await graph.run(blackboard, {
      deadline,
      isSuperseded: () => this.isClaimSuperseded(symbol, claimVersion),
      onExpiredOrCanceled: (state, reason) => {
        state.lifecycleState = reason
        state.finalDecision = this.buildAbstainResponse(
          state,
          `Workflow terminated early (${reason}): superseded by newer market tick or deadline expired.`
        )
      },
    })

    return this.finalizeRun(blackboard, agentType)
  }

  private async initializeBlackboard(params: {
    input: Record<string, unknown>
    symbol: string
    claimVersion: number
    runId: string
    agentType: TradingAgentType
    userId: string
  }): Promise<IndexOptionsBlackboard> {
    const { input, symbol, claimVersion, runId, agentType, userId } = params
    const structureSlice = this.scoper.buildStructureSlice(input)
    const { slice: optionsSlice, compactRows } = this.scoper.buildOptionsSlice(input)
    const macroSlice = this.scoper.buildMacroSlice(input)
    const preFlightGates = this.scoper.computePreFlightGates(input, agentType)

    const memoryContextTagged = await this.memory.getTaggedRegimeMemory(
      userId,
      symbol,
      structureSlice.tf15m.trend,
      macroSlice.vix.current,
      agentType
    )

    const taskContract: TaskContract = Object.freeze({
      contractId: `tc_${runId}`,
      objective: `Evaluate ${symbol} (${agentType}) setup and synthesize a risk-bounded Index Options execution plan.`,
      constraints: [
        `All stopLoss and targets must be on the underlying ${symbol} index scale.`,
        'Respect pre-flight VIX, GTI, and VWAP Z-Score regime gates.',
      ],
      successCriteria: ['Valid JSON AISuccessResponse passing Gate 1 and Gate 2 policy verification.'],
      escalationTrigger: 'Abstain (NO_TRADE) on Gate 1 veto, unresolvable specialist conflict, or confidence < 75%.',
    })

    const tf15m = input.tf15m as Record<string, unknown> | undefined
    const rawSwings = Array.isArray(tf15m?.swings) ? (tf15m.swings as SwingPoint[]).slice(-10) : []

    return {
      runId,
      claimVersion,
      symbol,
      userId,
      startedAtMs: Date.now(),
      deadlineMs: 25000,
      policy: this.policy,
      taskContract,
      preFlightGates,
      structureSlice,
      optionsSlice,
      macroSlice,
      rawSwingPoints15m: rawSwings,
      rawOptionRows: compactRows,
      ...(structureSlice.waveBundle ? { waveBundle: structureSlice.waveBundle } : {}),
      memoryContextTagged,
      lifecycleState: 'succeeded',
      activeAgent: agentType,
      mathValidationErrors: [],
      repairAttempts: 0,
      traceSpans: [],
    }
  }

  private finalizeRun(blackboard: IndexOptionsBlackboard, agentType: TradingAgentType): AISuccessResponse {
    const finalDecision =
      blackboard.finalDecision ??
      this.buildAbstainResponse(blackboard, 'Index Options MAS workflow completed without a valid trade decision.')

    const retainedSpecialists = [
      blackboard.structureEnvelope,
      blackboard.optionsEnvelope,
      blackboard.macroEnvelope,
    ].filter((env) => env !== undefined).length

    blackboard.coordinationMetrics = this.evaluator.computeCoordinationMetrics(
      blackboard.traceSpans,
      blackboard.repairAttempts,
      retainedSpecialists,
      3
    )

    if (finalDecision.decision === 'NO_TRADE') {
      this.verifier.credence.recordAbstain()
    } else {
      this.verifier.credence.recordExecution()
    }

    emitMasAgentUpdate({
      agent: agentType,
      status: 'decided',
      message: `${finalDecision.decision} (${finalDecision.optionAction}) confirmed by Index Options MAS (${finalDecision.confidence}%).`,
      data: {
        result: finalDecision,
        technical: blackboard.structureEnvelope?.handoff.claim ?? null,
        options: blackboard.optionsEnvelope?.handoff.claim ?? null,
        macro: blackboard.macroEnvelope?.handoff.claim ?? null,
        critic: blackboard.criticEnvelope?.handoff.claim ?? null,
        deliberationCouncil: blackboard.deliberationCouncil ?? null,
        conflictMatrix: blackboard.conflictMatrix ?? null,
        preFlightGates: blackboard.preFlightGates,
        traceSpans: blackboard.traceSpans,
        coordinationMetrics: blackboard.coordinationMetrics,
      },
    })

    return finalDecision
  }

  private buildWorkflowGraph(
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger,
    rawInput: Record<string, unknown>
  ): StateGraph<IndexOptionsBlackboard> {
    const graph = new StateGraph<IndexOptionsBlackboard>()
    graph.setEntryPoint('parallel_specialists')

    this.registerParallelSpecialistsNode(graph, provider, deadline, budgetLedger)
    this.registerDeliberationNodes(graph, provider, deadline, budgetLedger)
    this.registerSynthesisAndValidationNodes(graph, provider, budgetLedger, rawInput)
    this.wireGraphEdges(graph, rawInput)

    return graph
  }

  private registerParallelSpecialistsNode(
    graph: StateGraph<IndexOptionsBlackboard>,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): void {
    graph.addParallelNode(
      'parallel_specialists',
      [
        {
          branchName: IndexStructureAgent.AGENT_NAME,
          execute: async (state) => this.executeStructureBranch(state, provider, deadline, budgetLedger),
        },
        {
          branchName: IndexOptionsFlowAgent.AGENT_NAME,
          execute: async (state) => this.executeOptionsBranch(state, provider, deadline, budgetLedger),
        },
        {
          branchName: IndexMacroGtiAgent.AGENT_NAME,
          execute: async (state) => this.executeMacroBranch(state, provider, deadline, budgetLedger),
        },
      ],
      (branchName, error) => {
        console.warn(`[IndexMAS Fan-Out] Specialist ${branchName} degraded:`, error)
      }
    )
  }

  private async executeStructureBranch(
    state: IndexOptionsBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    emitMasAgentUpdate({
      agent: 'Structure Specialist',
      status: 'thinking',
      message: 'Analyzing 1h/15m/5m structure, Elliott Wave & Volume Profile...',
    })
    const { envelope, span } = await this.circuitBreaker.execute(() =>
      this.retryPolicy.executeWithTransientRetry(() =>
        this.structureAgent.analyze(state, provider, this.bus, this.verifier, deadline, budgetLedger)
      )
    )
    if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
    state.structureEnvelope = envelope
    state.traceSpans = [...state.traceSpans, span]
    emitMasAgentUpdate({
      agent: 'Structure Specialist',
      status: 'decided',
      message: `${envelope.handoff.claim.bias} (${envelope.handoff.claim.setup}) @ ${envelope.handoff.claim.confidence}%`,
      data: envelope.handoff.claim,
    })
  }

  private async executeOptionsBranch(
    state: IndexOptionsBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    emitMasAgentUpdate({
      agent: 'Options Specialist',
      status: 'thinking',
      message: `Analyzing OI/COI buildup, PCR (${state.optionsSlice.pcr.toFixed(2)}), IVR & Greeks...`,
    })
    const { envelope, span } = await this.circuitBreaker.execute(() =>
      this.retryPolicy.executeWithTransientRetry(() =>
        this.optionsAgent.analyze(state, provider, this.bus, this.verifier, deadline, budgetLedger)
      )
    )
    if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
    state.optionsEnvelope = envelope
    state.traceSpans = [...state.traceSpans, span]
    emitMasAgentUpdate({
      agent: 'Options Specialist',
      status: 'decided',
      message: `${envelope.handoff.claim.bias} (${envelope.handoff.claim.dominantFlow}) @ ${envelope.handoff.claim.confidence}%`,
      data: envelope.handoff.claim,
    })
  }

  private async executeMacroBranch(
    state: IndexOptionsBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    emitMasAgentUpdate({
      agent: 'Macro & GTI',
      status: 'thinking',
      message: `Evaluating India VIX (${state.macroSlice.vix.current}) & 5-component GTI flow...`,
    })
    const { envelope, span } = await this.circuitBreaker.execute(() =>
      this.retryPolicy.executeWithTransientRetry(() =>
        this.macroAgent.analyze(state, provider, this.bus, this.verifier, deadline, budgetLedger)
      )
    )
    if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
    state.macroEnvelope = envelope
    state.traceSpans = [...state.traceSpans, span]
    emitMasAgentUpdate({
      agent: 'Macro & GTI',
      status: 'decided',
      message: `${envelope.handoff.claim.bias} (VIX: ${envelope.handoff.claim.vixRegime}) @ ${envelope.handoff.claim.confidence}%`,
      data: envelope.handoff.claim,
    })
  }

  private registerDeliberationNodes(
    graph: StateGraph<IndexOptionsBlackboard>,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): void {
    graph.addNode('compute_conflict_matrix', (state) => {
      state.conflictMatrix = this.scoper.computeConflictMatrix({
        structureEnvelope: state.structureEnvelope,
        optionsEnvelope: state.optionsEnvelope,
        macroEnvelope: state.macroEnvelope,
        verifier: this.verifier,
      })
    })

    graph.addNode('adversarial_critic', async (state) => {
      emitMasAgentUpdate({
        agent: 'Adversarial Critic',
        status: 'thinking',
        message: 'Running Red-Team Pre-Mortem on specialist claims...',
      })
      try {
        const { envelope, span } = await this.circuitBreaker.execute(() =>
          this.retryPolicy.executeWithTransientRetry(() =>
            this.criticAgent.critique(state, provider, this.bus, deadline, budgetLedger)
          )
        )
        if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
        state.criticEnvelope = envelope
        state.traceSpans = [...state.traceSpans, span]
        emitMasAgentUpdate({
          agent: 'Adversarial Critic',
          status: 'decided',
          message: `Verdict: ${envelope.handoff.claim.verdict} — ${envelope.handoff.claim.reason}`,
          data: envelope.handoff.claim,
        })
      } catch (err) {
        console.warn('[IndexMAS Critic] Degraded gracefully:', err)
      }
    })

    graph.addNode('dialectic_deliberation', async (state) => {
      emitMasAgentUpdate({
        agent: 'Council Moderator',
        status: 'thinking',
        message: 'Convening Dialectic Council to deliberate on specialist claims & red-team objections...',
      })
      try {
        const { synthesis, span } = await this.circuitBreaker.execute(() =>
          this.retryPolicy.executeWithTransientRetry(() =>
            this.councilAgent.deliberate(state, provider, this.verifier, budgetLedger)
          )
        )
        state.deliberationCouncil = synthesis
        state.traceSpans = [...state.traceSpans, span]
        emitMasAgentUpdate({
          agent: 'Council Moderator',
          status: 'decided',
          message: `Council Verdict: ${synthesis.consensusBias} (${synthesis.consensusOptionAction}) — ${synthesis.resolutionRationale}`,
          data: synthesis,
        })
      } catch (err) {
        console.warn('[IndexMAS Deliberation Council] Degraded gracefully:', err)
      }
    })
  }

  private registerSynthesisAndValidationNodes(
    graph: StateGraph<IndexOptionsBlackboard>,
    provider: LLMProvider,
    budgetLedger: AtomicBudgetLedger,
    rawInput: Record<string, unknown>
  ): void {
    graph.addNode('consensus_judge', async (state) => {
      emitMasAgentUpdate({
        agent: 'Consensus Judge',
        status: 'thinking',
        message: 'Synthesizing final risk-bounded trade plan...',
      })
      const { decision, span } = await this.circuitBreaker.execute(() =>
        this.retryPolicy.executeWithTransientRetry(() => this.judgeAgent.synthesize(state, provider, budgetLedger))
      )
      state.finalDecision = decision
      state.traceSpans = [...state.traceSpans, span]
    })

    graph.addNode('validate_trade_math', (state) => {
      if (!state.finalDecision) return
      const validation = this.mathValidator.validateCandidatePlan(
        state.finalDecision,
        state.structureSlice.tf15m.price,
        state.activeAgent,
        state.structureSlice.mode,
        state.preFlightGates,
        state.criticEnvelope?.handoff.claim.verdict
      )

      if (validation.isHardRiskVeto) {
        state.mathValidationErrors = [...validation.errors]
        state.finalDecision = this.buildAbstainResponse(
          state,
          `Gate 1 Policy Veto: ${validation.errors.join('; ')} | Original: ${state.finalDecision.reason}`
        )
        return
      }

      if (!validation.valid) {
        state.mathValidationErrors = [...validation.errors]
        return
      }

      state.mathValidationErrors = []
      state.finalDecision.riskRewardRatio = validation.computedRiskRewardRatio || state.finalDecision.riskRewardRatio
    })

    graph.addNode('repair_trade_math', async (state) => {
      state.repairAttempts += 1
      const repairHint = `Your previous trade plan failed deterministic math validation with errors: [${state.mathValidationErrors.join('; ')}]. Fix entry, stopLoss, and targets on the ${state.symbol} underlying index scale (near ${state.structureSlice.tf15m.price}) or output NO_TRADE.`
      try {
        const { decision, span } = await this.judgeAgent.synthesize(state, provider, budgetLedger, repairHint)
        state.finalDecision = decision
        state.traceSpans = [...state.traceSpans, span]
      } catch (err) {
        console.warn('[IndexMAS Repair] 1-shot repair failed, falling back to deterministic sanitization:', err)
      }
      if (state.finalDecision) {
        sanitizeIndexOptionsDecision(state.finalDecision, rawInput, state.activeAgent)
      }
    })
  }

  /**
   * Wires the fan-out/fan-in specialist DAG (Structure + Options Flow + Macro -> Critic ->
   * Council -> Judge -> Deterministic Verifier) with bounded routing on hold/veto states.
   */
  private wireGraphEdges(graph: StateGraph<IndexOptionsBlackboard>, rawInput: Record<string, unknown>): void {
    graph.addEdge('parallel_specialists', 'compute_conflict_matrix')
    graph.addConditionalEdge('compute_conflict_matrix', (state) => {
      if (!state.structureEnvelope && !state.optionsEnvelope) {
        state.finalDecision = this.buildAbstainResponse(
          state,
          'Both Structure and Options specialists failed during fan-out; abstaining.'
        )
        return END_NODE
      }

      const shouldRunCritic =
        Boolean(state.conflictMatrix?.hasDirectConflict) ||
        (state.conflictMatrix?.missingPerspectives.length ?? 0) > 0 ||
        state.preFlightGates.cautionNotes.length > 0 ||
        (state.structureEnvelope?.handoff.claim.confidence ?? 0) < this.policy.fullSizeConfidence ||
        (state.optionsEnvelope?.handoff.claim.confidence ?? 0) < this.policy.fullSizeConfidence

      return shouldRunCritic ? 'adversarial_critic' : 'consensus_judge'
    })
    graph.addEdge('adversarial_critic', 'dialectic_deliberation')
    graph.addEdge('dialectic_deliberation', 'consensus_judge')
    graph.addEdge('consensus_judge', 'validate_trade_math')
    graph.addConditionalEdge('validate_trade_math', (state) => {
      if (
        state.mathValidationErrors.length > 0 &&
        state.repairAttempts < 1 &&
        state.finalDecision?.decision === 'BUY'
      ) {
        return 'repair_trade_math'
      }
      if (state.finalDecision) {
        sanitizeIndexOptionsDecision(state.finalDecision, rawInput, state.activeAgent)
      }
      emitMasAgentUpdate({
        agent: 'Consensus Judge',
        status: 'decided',
        message: `${state.finalDecision?.decision} (${state.finalDecision?.optionAction}) @ ${state.finalDecision?.confidence}%`,
        data: state.finalDecision,
      })
      return END_NODE
    })
    graph.addEdge('repair_trade_math', END_NODE)
  }

  private buildAbstainResponse(state: IndexOptionsBlackboard, reason: string): AISuccessResponse {
    let spot = 0
    try {
      spot = resolveIndexSpotPrice(state.structureSlice)
    } catch {
      spot = 0
    }
    return {
      decision: 'NO_TRADE',
      setup: 'NONE',
      macroTrend: state.structureSlice.tf15m.trend || 'SIDEWAYS',
      instrument: 'OPTIONS',
      assetClass: 'INDEX_OPTION',
      action: 'NONE',
      optionAction: 'NONE',
      strike: null,
      reason,
      confidence: 0,
      entry: spot,
      stopLoss: spot,
      targets: [],
      riskRewardRatio: 0,
    }
  }
}
