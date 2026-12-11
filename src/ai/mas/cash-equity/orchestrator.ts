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
import {
  CashEquityBlackboardScoper,
  CashEquityVerifier,
  resolveEquityHoldingMode,
  resolveEquityMarketSession,
} from './blackboard.js'
import {
  EquityAdversarialCriticAgent,
  EquityBenchmarkAgent,
  EquityConsensusJudgeAgent,
  EquityDialecticCouncilAgent,
  EquityPositionGuardianAgent,
  EquityStructureAgent,
  resolveEquitySpotPrice,
  toLegacyHoldingMode,
} from './agents.js'
import { sanitizeCashEquityDecision } from './sanitizer.js'
import { CashEquityMathValidator } from './tools.js'
import {
  CASH_EQUITY_TOOL_GRANTS,
  DEFAULT_CASH_EQUITY_POLICY,
  type CashEquityBlackboard,
  type CashEquityPolicyConfig,
} from './types.js'

/**
 * Orchestrates the market-agnostic Cash Equity MAS (NSE & US Alpaca) without derivatives
 * dependencies, enforcing mutually exclusive agent tools and deterministic trade gates.
 */
export class CashEquityMASOrchestrator {
  private readonly scoper: CashEquityBlackboardScoper
  private readonly bus = new MessageBusValidator()
  private readonly verifier = new CashEquityVerifier()
  private readonly circuitBreaker = new CircuitBreaker()
  private readonly retryPolicy = new RetryAndRepairPolicy()
  private readonly evaluator = new MasEvaluatorService()
  private readonly mathValidator: CashEquityMathValidator
  private readonly structureAgent = new EquityStructureAgent()
  private readonly benchmarkAgent = new EquityBenchmarkAgent()
  private readonly criticAgent = new EquityAdversarialCriticAgent()
  private readonly councilAgent = new EquityDialecticCouncilAgent()
  private readonly judgeAgent = new EquityConsensusJudgeAgent()
  public readonly guardianAgent = new EquityPositionGuardianAgent()

  private readonly latestClaimVersionBySymbol = new Map<string, number>()

  constructor(
    private readonly providerFactory: () => LLMProvider,
    private readonly memory: MemoryService,
    private readonly policy: CashEquityPolicyConfig = DEFAULT_CASH_EQUITY_POLICY
  ) {
    assertDisjointToolGrants(CASH_EQUITY_TOOL_GRANTS)
    this.scoper = new CashEquityBlackboardScoper(policy)
    this.mathValidator = new CashEquityMathValidator(policy)
  }

  public nextClaimVersion(symbol: string): number {
    const key = (symbol || 'EQUITY').toUpperCase()
    const next = (this.latestClaimVersionBySymbol.get(key) ?? 0) + 1
    this.latestClaimVersionBySymbol.set(key, next)
    return next
  }

  public isClaimSuperseded(symbol: string, claimVersion: number): boolean {
    const key = (symbol || 'EQUITY').toUpperCase()
    const latest = this.latestClaimVersionBySymbol.get(key) ?? claimVersion
    return claimVersion < latest
  }

  /**
   * Executes the isolated Cash Equity MAS DAG for NSE or US spot equities, validating tool
   * exclusivity and deadline bounds before returning a sanitized spot trade decision.
   */
  public async executeGraph(
    input: Record<string, unknown>,
    agentType: TradingAgentType = 'SCALPER',
    userId: string = ''
  ): Promise<AISuccessResponse> {
    const symbol = String(input.symbol || 'UNKNOWN')
    const claimVersion = this.nextClaimVersion(symbol)
    const runId = `equity_mas_${symbol}_v${claimVersion}_${crypto.randomUUID().slice(0, 8)}`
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

    const taskModelCheck = this.verifier.verifyTaskModelInputScope(blackboard.structureSlice)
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
          `Workflow terminated early (${reason}): superseded by newer tick or deadline expired.`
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
  }): Promise<CashEquityBlackboard> {
    const { input, symbol, claimVersion, runId, agentType, userId } = params
    const market = resolveEquityMarketSession(input)
    const holdingMode = resolveEquityHoldingMode(input, market.id)
    const shortable = input.shortable === false ? false : true
    const structureSlice = this.scoper.buildStructureSlice(input)
    const benchmarkSlice = this.scoper.buildBenchmarkSlice(input)
    const preFlightGates = this.scoper.computePreFlightGates(input)

    const memoryContextTagged = await this.memory.getTaggedRegimeMemory(
      userId,
      symbol,
      structureSlice.tf15m.trend,
      benchmarkSlice.volatility.current,
      agentType
    )

    const taskContract: TaskContract = Object.freeze({
      contractId: `tc_${runId}`,
      objective: `Evaluate ${symbol} (${market.id}, ${holdingMode}) cash equity setup and synthesize an unleveraged trade plan.`,
      constraints: [
        `All stopLoss and targets must be in ${market.currency} on the ${symbol} stock price scale.`,
        `Respect ${market.id} regulatory shorting rules (${holdingMode}), volatility circuit breaker, and RSI exhaustion gates.`,
      ],
      successCriteria: ['Valid JSON AISuccessResponse passing Gate 1 and Gate 2 equity math verification.'],
      escalationTrigger: 'Abstain (NO_TRADE) on Gate 1 veto, benchmark conflict, or confidence < 75%.',
    })

    const tf15m = input.tf15m as Record<string, unknown> | undefined
    const rawSwings = Array.isArray(tf15m?.swings) ? (tf15m.swings as SwingPoint[]).slice(-10) : []

    return {
      runId,
      claimVersion,
      symbol,
      userId,
      marketId: market.id,
      marketName: market.name,
      currency: market.currency,
      timezone: market.timezone,
      holdingMode,
      shortable,
      startedAtMs: Date.now(),
      deadlineMs: 25000,
      policy: this.policy,
      taskContract,
      preFlightGates,
      structureSlice,
      benchmarkSlice,
      rawSwingPoints15m: rawSwings,
      ...(structureSlice.waveBundle ? { waveBundle: structureSlice.waveBundle } : {}),
      ...(structureSlice.triggerMode ? { triggerMode: structureSlice.triggerMode } : {}),
      ...(structureSlice.wave2Context ? { wave2Context: structureSlice.wave2Context } : {}),
      memoryContextTagged,
      lifecycleState: 'succeeded',
      activeAgent: agentType,
      mathValidationErrors: [],
      repairAttempts: 0,
      traceSpans: [],
    }
  }

  private finalizeRun(blackboard: CashEquityBlackboard, agentType: TradingAgentType): AISuccessResponse {
    const finalDecision =
      blackboard.finalDecision ??
      this.buildAbstainResponse(blackboard, 'Cash Equity MAS workflow completed without a valid trade decision.')

    const retainedSpecialists = [blackboard.structureEnvelope, blackboard.benchmarkEnvelope].filter(
      (env) => env !== undefined
    ).length

    blackboard.coordinationMetrics = this.evaluator.computeCoordinationMetrics(
      blackboard.traceSpans,
      blackboard.repairAttempts,
      retainedSpecialists,
      2
    )

    if (finalDecision.decision === 'NO_TRADE') {
      this.verifier.credence.recordAbstain()
    } else {
      this.verifier.credence.recordExecution()
    }

    emitMasAgentUpdate({
      agent: agentType,
      status: 'decided',
      message: `${finalDecision.decision} (${finalDecision.optionAction}) confirmed by Cash Equity MAS (${finalDecision.confidence}%).`,
      data: {
        result: finalDecision,
        technical: blackboard.structureEnvelope?.handoff.claim ?? null,
        benchmark: blackboard.benchmarkEnvelope?.handoff.claim ?? null,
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
  ): StateGraph<CashEquityBlackboard> {
    const graph = new StateGraph<CashEquityBlackboard>()
    graph.setEntryPoint('parallel_specialists')

    this.registerParallelSpecialistsNode(graph, provider, deadline, budgetLedger)
    this.registerDeliberationNodes(graph, provider, deadline, budgetLedger)
    this.registerSynthesisAndValidationNodes(graph, provider, budgetLedger, rawInput)
    this.wireGraphEdges(graph, rawInput)

    return graph
  }

  private registerParallelSpecialistsNode(
    graph: StateGraph<CashEquityBlackboard>,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): void {
    graph.addParallelNode(
      'parallel_specialists',
      [
        {
          branchName: EquityStructureAgent.AGENT_NAME,
          execute: async (state) => this.executeStructureBranch(state, provider, deadline, budgetLedger),
        },
        {
          branchName: EquityBenchmarkAgent.AGENT_NAME,
          execute: async (state) => this.executeBenchmarkBranch(state, provider, deadline, budgetLedger),
        },
      ],
      (branchName, error) => {
        console.warn(`[CashEquityMAS Fan-Out] Specialist ${branchName} degraded:`, error)
      }
    )
  }

  private async executeStructureBranch(
    state: CashEquityBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    emitMasAgentUpdate({
      agent: 'Equity Structure',
      status: 'thinking',
      message: `Analyzing ${state.symbol} multi-timeframe price action & tape microstructure...`,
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
      agent: 'Equity Structure',
      status: 'decided',
      message: `${envelope.handoff.claim.bias} (${envelope.handoff.claim.setup}) @ ${envelope.handoff.claim.confidence}%`,
      data: envelope.handoff.claim,
    })
  }

  private async executeBenchmarkBranch(
    state: CashEquityBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    const vol = state.benchmarkSlice.volatility
    emitMasAgentUpdate({
      agent: 'Benchmark & Volatility',
      status: 'thinking',
      message: `Evaluating ${state.benchmarkSlice.benchmark?.symbol ?? 'broad market'} alignment & ${vol.name} (${vol.current})...`,
    })
    const { envelope, span } = await this.circuitBreaker.execute(() =>
      this.retryPolicy.executeWithTransientRetry(() =>
        this.benchmarkAgent.analyze(state, provider, this.bus, this.verifier, deadline, budgetLedger)
      )
    )
    if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
    state.benchmarkEnvelope = envelope
    state.traceSpans = [...state.traceSpans, span]
    emitMasAgentUpdate({
      agent: 'Benchmark & Volatility',
      status: 'decided',
      message: `${envelope.handoff.claim.bias} (Vol: ${envelope.handoff.claim.volatilityRegime}) @ ${envelope.handoff.claim.confidence}%`,
      data: envelope.handoff.claim,
    })
  }

  private registerDeliberationNodes(
    graph: StateGraph<CashEquityBlackboard>,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): void {
    graph.addNode('compute_conflict_matrix', (state) => {
      state.conflictMatrix = this.scoper.computeConflictMatrix({
        structureEnvelope: state.structureEnvelope,
        benchmarkEnvelope: state.benchmarkEnvelope,
        verifier: this.verifier,
      })
    })

    graph.addNode('adversarial_critic', async (state) => {
      emitMasAgentUpdate({
        agent: 'Equity Critic',
        status: 'thinking',
        message: 'Running regulatory, RSI exhaustion & benchmark pre-mortem...',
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
          agent: 'Equity Critic',
          status: 'decided',
          message: `Verdict: ${envelope.handoff.claim.verdict} — ${envelope.handoff.claim.reason}`,
          data: envelope.handoff.claim,
        })
      } catch (err) {
        console.warn('[CashEquityMAS Critic] Degraded gracefully:', err)
      }
    })

    graph.addNode('dialectic_deliberation', async (state) => {
      emitMasAgentUpdate({
        agent: 'Council Moderator',
        status: 'thinking',
        message: 'Convening Equity Dialectic Council...',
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
          message: `Council Verdict: ${synthesis.consensusBias} (${synthesis.consensusOptionAction})`,
          data: synthesis,
        })
      } catch (err) {
        console.warn('[CashEquityMAS Deliberation Council] Degraded gracefully:', err)
      }
    })
  }

  private registerSynthesisAndValidationNodes(
    graph: StateGraph<CashEquityBlackboard>,
    provider: LLMProvider,
    budgetLedger: AtomicBudgetLedger,
    rawInput: Record<string, unknown>
  ): void {
    graph.addNode('consensus_judge', async (state) => {
      emitMasAgentUpdate({
        agent: 'Consensus Judge',
        status: 'thinking',
        message: 'Synthesizing final unleveraged Cash Equity trade plan...',
      })
      const { decision, span } = await this.circuitBreaker.execute(() =>
        this.retryPolicy.executeWithTransientRetry(() => this.judgeAgent.synthesize(state, provider, budgetLedger))
      )
      state.finalDecision = decision
      state.traceSpans = [...state.traceSpans, span]
    })

    graph.addNode('validate_trade_math', (state) => {
      if (!state.finalDecision) return
      const validation = this.mathValidator.validateCandidatePlan({
        decision: state.finalDecision,
        spotPrice: state.structureSlice.tf15m.price,
        mode: state.structureSlice.mode,
        preFlightGates: state.preFlightGates,
        criticVerdict: state.criticEnvelope?.handoff.claim.verdict,
      })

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
      const repairHint = `Your previous equity trade plan failed math validation: [${state.mathValidationErrors.join('; ')}]. Fix entry, stopLoss, and targets on the ${state.symbol} stock price scale (${state.currency}, near ${state.structureSlice.tf15m.price}) or output NO_TRADE.`
      try {
        const { decision, span } = await this.judgeAgent.synthesize(state, provider, budgetLedger, repairHint)
        state.finalDecision = decision
        state.traceSpans = [...state.traceSpans, span]
      } catch (err) {
        console.warn('[CashEquityMAS Repair] 1-shot repair failed, falling back to deterministic sanitization:', err)
      }
      if (state.finalDecision) {
        sanitizeCashEquityDecision(state.finalDecision, rawInput, state.structureSlice.mode)
      }
    })
  }

  private wireGraphEdges(graph: StateGraph<CashEquityBlackboard>, rawInput: Record<string, unknown>): void {
    graph.addEdge('parallel_specialists', 'compute_conflict_matrix')
    graph.addConditionalEdge('compute_conflict_matrix', (state) => {
      if (!state.structureEnvelope) {
        state.finalDecision = this.buildAbstainResponse(
          state,
          'EquityStructureAgent failed during fan-out; abstaining.'
        )
        return END_NODE
      }

      const shouldRunCritic =
        Boolean(state.conflictMatrix?.hasDirectConflict) ||
        (state.conflictMatrix?.missingPerspectives.length ?? 0) > 0 ||
        state.preFlightGates.cautionNotes.length > 0 ||
        state.structureEnvelope.handoff.claim.confidence < this.policy.fullSizeConfidence

      return shouldRunCritic ? 'adversarial_critic' : 'consensus_judge'
    })
    graph.addEdge('adversarial_critic', 'dialectic_deliberation')
    graph.addEdge('dialectic_deliberation', 'consensus_judge')
    graph.addEdge('consensus_judge', 'validate_trade_math')
    graph.addConditionalEdge('validate_trade_math', (state) => {
      const isDirectional = state.finalDecision?.decision === 'BUY' || state.finalDecision?.decision === 'SELL'
      if (state.mathValidationErrors.length > 0 && state.repairAttempts < 1 && isDirectional) {
        return 'repair_trade_math'
      }
      if (state.finalDecision) {
        sanitizeCashEquityDecision(state.finalDecision, rawInput, state.structureSlice.mode)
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

  private buildAbstainResponse(state: CashEquityBlackboard, reason: string): AISuccessResponse {
    let spot = 0
    try {
      spot = resolveEquitySpotPrice(state.structureSlice)
    } catch {
      spot = 0
    }
    return {
      decision: 'NO_TRADE',
      setup: 'NONE',
      macroTrend: state.structureSlice.tf15m.trend || 'SIDEWAYS',
      instrument: 'EQUITY',
      assetClass: 'EQUITY',
      holdingMode: toLegacyHoldingMode(state.holdingMode),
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
