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
import { StockOptionsBlackboardScoper, StockOptionsVerifier, resolveStockOptionMarketSession } from './blackboard.js'
import {
  StockOptionAdversarialCriticAgent,
  StockOptionBenchmarkAgent,
  StockOptionChainAgent,
  StockOptionConsensusJudgeAgent,
  StockOptionDialecticCouncilAgent,
  StockOptionPositionGuardianAgent,
  StockOptionStructureAgent,
  resolveStockOptionSpotPrice,
} from './agents.js'
import { sanitizeStockOptionsDecision } from './sanitizer.js'
import { StockOptionsMathValidator } from './tools.js'
import {
  DEFAULT_STOCK_OPTIONS_POLICY,
  STOCK_OPTIONS_TOOL_GRANTS,
  type StockOptionsBlackboard,
  type StockOptionsPolicyConfig,
} from './types.js'

/**
 * Orchestrates the strictly isolated Stock F&O Options MAS (NSE & US equity options),
 * enforcing mutually exclusive agent tools, regulatory settlement gates, and 1-lot risk caps.
 */
export class StockOptionsMASOrchestrator {
  private readonly scoper: StockOptionsBlackboardScoper
  private readonly bus = new MessageBusValidator()
  private readonly verifier = new StockOptionsVerifier()
  private readonly circuitBreaker = new CircuitBreaker()
  private readonly retryPolicy = new RetryAndRepairPolicy()
  private readonly evaluator = new MasEvaluatorService()
  private readonly mathValidator: StockOptionsMathValidator
  private readonly structureAgent = new StockOptionStructureAgent()
  private readonly chainAgent = new StockOptionChainAgent()
  private readonly benchmarkAgent = new StockOptionBenchmarkAgent()
  private readonly criticAgent = new StockOptionAdversarialCriticAgent()
  private readonly councilAgent = new StockOptionDialecticCouncilAgent()
  private readonly judgeAgent = new StockOptionConsensusJudgeAgent()
  public readonly guardianAgent = new StockOptionPositionGuardianAgent()

  private readonly latestClaimVersionBySymbol = new Map<string, number>()

  constructor(
    private readonly providerFactory: () => LLMProvider,
    private readonly memory: MemoryService,
    private readonly policy: StockOptionsPolicyConfig = DEFAULT_STOCK_OPTIONS_POLICY
  ) {
    assertDisjointToolGrants(STOCK_OPTIONS_TOOL_GRANTS)
    this.scoper = new StockOptionsBlackboardScoper(policy)
    this.mathValidator = new StockOptionsMathValidator(policy)
  }

  /**
   * Advances the monotonic claim epoch per symbol so delayed async worker outputs from an
   * earlier price tick cannot overwrite newer blackboard state.
   */
  public nextClaimVersion(symbol: string): number {
    const key = (symbol || 'STOCK_OPT').toUpperCase()
    const next = (this.latestClaimVersionBySymbol.get(key) ?? 0) + 1
    this.latestClaimVersionBySymbol.set(key, next)
    return next
  }

  public isClaimSuperseded(symbol: string, claimVersion: number): boolean {
    const key = (symbol || 'STOCK_OPT').toUpperCase()
    const latest = this.latestClaimVersionBySymbol.get(key) ?? claimVersion
    return claimVersion < latest
  }

  /**
   * Executes the isolated 3-stage Stock F&O Options MAS DAG end-to-end, blocking F&O ban or
   * near-expiry contracts upfront before returning a sanitized BUY_CE / BUY_PE / NO_TRADE plan.
   */
  public async executeGraph(
    input: Record<string, unknown>,
    agentType: TradingAgentType = 'SCALPER',
    userId: string = ''
  ): Promise<AISuccessResponse> {
    const symbol = String(input.symbol || 'UNKNOWN')
    const claimVersion = this.nextClaimVersion(symbol)
    const runId = `stock_opt_mas_${symbol}_v${claimVersion}_${crypto.randomUUID().slice(0, 8)}`
    const deadline = new RunDeadline(25000)
    const budgetLedger = new AtomicBudgetLedger(52000)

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
    const graph = this.buildWorkflowGraph(provider, deadline, budgetLedger)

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
  }): Promise<StockOptionsBlackboard> {
    const { input, symbol, claimVersion, runId, agentType, userId } = params
    const market = resolveStockOptionMarketSession(input)
    const structureSlice = this.scoper.buildStructureSlice(input)
    const chainSlice = this.scoper.buildChainSlice(input)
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
      objective: `Evaluate ${symbol} (${market.id}) Stock Option setup (BUY_CE / BUY_PE only) respecting physical settlement and liquidity caps.`,
      constraints: [
        `Entry, stopLoss, and targets reflect ${symbol} underlying price in ${market.currency}.`,
        `Never convert rejected BUY_PE setups into cash equity shorts; obey ${chainSlice.minDaysToExpiry}d expiry cutoff and ${chainSlice.maxOptionRiskPerTrade} risk cap.`,
      ],
      successCriteria: ['Valid AISuccessResponse passing StockOptionsMathValidator & coherence verification.'],
      escalationTrigger: 'Abstain (NO_TRADE) on settlement cutoff, F&O ban, illiquid spread, or confidence < 75%.',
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
      startedAtMs: Date.now(),
      deadlineMs: 25000,
      policy: this.policy,
      taskContract,
      preFlightGates,
      structureSlice,
      chainSlice,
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

  private finalizeRun(blackboard: StockOptionsBlackboard, agentType: TradingAgentType): AISuccessResponse {
    const rawDecision =
      blackboard.finalDecision ??
      this.buildAbstainResponse(blackboard, 'Stock Options MAS completed without a valid trade decision.')
    const finalDecision = sanitizeStockOptionsDecision(rawDecision, blackboard)

    const retainedSpecialists = [
      blackboard.structureEnvelope,
      blackboard.chainEnvelope,
      blackboard.benchmarkEnvelope,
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
      message: `${finalDecision.decision} (${finalDecision.optionAction} ${finalDecision.strike ?? ''}) confirmed by Stock Options MAS (${finalDecision.confidence}%).`,
      data: {
        result: finalDecision,
        technical: blackboard.structureEnvelope?.handoff.claim ?? null,
        chain: blackboard.chainEnvelope?.handoff.claim ?? null,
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
    budgetLedger: AtomicBudgetLedger
  ): StateGraph<StockOptionsBlackboard> {
    const graph = new StateGraph<StockOptionsBlackboard>()
    graph.setEntryPoint('parallel_specialists')

    this.registerParallelSpecialistsNode(graph, provider, deadline, budgetLedger)
    this.registerDeliberationNodes(graph, provider, deadline, budgetLedger)
    this.registerSynthesisAndValidationNodes(graph, provider, budgetLedger)
    this.wireGraphEdges(graph)

    return graph
  }

  private registerParallelSpecialistsNode(
    graph: StateGraph<StockOptionsBlackboard>,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): void {
    graph.addParallelNode(
      'parallel_specialists',
      [
        {
          branchName: StockOptionStructureAgent.AGENT_NAME,
          execute: async (state) => this.executeStructureBranch(state, provider, deadline, budgetLedger),
        },
        {
          branchName: StockOptionChainAgent.AGENT_NAME,
          execute: async (state) => this.executeChainBranch(state, provider, deadline, budgetLedger),
        },
        {
          branchName: StockOptionBenchmarkAgent.AGENT_NAME,
          execute: async (state) => this.executeBenchmarkBranch(state, provider, deadline, budgetLedger),
        },
      ],
      (branchName, error) => {
        console.warn(`[StockOptionsMAS Fan-Out] Specialist ${branchName} degraded:`, error)
      }
    )
  }

  private async executeStructureBranch(
    state: StockOptionsBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    emitMasAgentUpdate({
      agent: 'Stock Structure',
      status: 'thinking',
      message: `Analyzing ${state.symbol} underlying price action & microstructure...`,
    })
    const { envelope, span } = await this.circuitBreaker.execute(() =>
      this.retryPolicy.executeWithTransientRetry(() =>
        this.structureAgent.analyze(state, provider, this.bus, this.verifier, deadline, budgetLedger)
      )
    )
    if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
    state.structureEnvelope = envelope
    state.traceSpans = [...state.traceSpans, span]
  }

  private async executeChainBranch(
    state: StockOptionsBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    emitMasAgentUpdate({
      agent: 'Stock Option Chain',
      status: 'thinking',
      message: `Checking ${state.symbol} strike liquidity, 1-lot risk & settlement DTE...`,
    })
    const { envelope, span } = await this.circuitBreaker.execute(() =>
      this.retryPolicy.executeWithTransientRetry(() =>
        this.chainAgent.analyze(state, provider, this.bus, this.verifier, deadline, budgetLedger)
      )
    )
    if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
    state.chainEnvelope = envelope
    state.traceSpans = [...state.traceSpans, span]
  }

  private async executeBenchmarkBranch(
    state: StockOptionsBlackboard,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<void> {
    emitMasAgentUpdate({
      agent: 'Benchmark & Volatility',
      status: 'thinking',
      message: `Evaluating ${state.benchmarkSlice.benchmark?.symbol ?? 'benchmark'} alignment & VIX headroom...`,
    })
    const { envelope, span } = await this.circuitBreaker.execute(() =>
      this.retryPolicy.executeWithTransientRetry(() =>
        this.benchmarkAgent.analyze(state, provider, this.bus, this.verifier, deadline, budgetLedger)
      )
    )
    if (!this.bus.verifyEnvelope(envelope, state.claimVersion).valid) return
    state.benchmarkEnvelope = envelope
    state.traceSpans = [...state.traceSpans, span]
  }

  private registerDeliberationNodes(
    graph: StateGraph<StockOptionsBlackboard>,
    provider: LLMProvider,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): void {
    graph.addNode('compute_conflict_matrix', (state) => {
      state.conflictMatrix = this.scoper.computeConflictMatrix({
        structureEnvelope: state.structureEnvelope,
        chainEnvelope: state.chainEnvelope,
        benchmarkEnvelope: state.benchmarkEnvelope,
        verifier: this.verifier,
      })
    })

    graph.addNode('adversarial_critic', async (state) => {
      emitMasAgentUpdate({
        agent: 'Stock Options Critic',
        status: 'thinking',
        message: 'Auditing physical settlement cutoff, spread slippage & 1-lot risk...',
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
      } catch (err) {
        console.warn('[StockOptionsMAS Critic] Degraded gracefully:', err)
      }
    })

    graph.addNode('dialectic_deliberation', async (state) => {
      emitMasAgentUpdate({
        agent: 'Council Moderator',
        status: 'thinking',
        message: 'Convening Stock Options Dialectic Council...',
      })
      try {
        const { synthesis, span } = await this.circuitBreaker.execute(() =>
          this.retryPolicy.executeWithTransientRetry(() =>
            this.councilAgent.deliberate(state, provider, this.verifier, budgetLedger)
          )
        )
        state.deliberationCouncil = synthesis
        state.traceSpans = [...state.traceSpans, span]
      } catch (err) {
        console.warn('[StockOptionsMAS Council] Degraded gracefully:', err)
      }
    })
  }

  private registerSynthesisAndValidationNodes(
    graph: StateGraph<StockOptionsBlackboard>,
    provider: LLMProvider,
    budgetLedger: AtomicBudgetLedger
  ): void {
    graph.addNode('consensus_judge', async (state) => {
      emitMasAgentUpdate({
        agent: 'Consensus Judge',
        status: 'thinking',
        message: 'Synthesizing final strike-bound Stock Option plan...',
      })
      const { decision, span } = await this.circuitBreaker.execute(() =>
        this.retryPolicy.executeWithTransientRetry(() =>
          this.judgeAgent.synthesize(state, provider, budgetLedger, this.mathValidator)
        )
      )
      state.finalDecision = decision
      state.traceSpans = [...state.traceSpans, span]
    })

    graph.addNode('validate_trade_math', (state) => {
      if (!state.finalDecision) return
      const validation = this.mathValidator.validateCandidatePlan(
        state.finalDecision,
        state,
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

      const coherence = this.verifier.verifyFinalDecisionCoherence(state.finalDecision, state, validation.errors)
      if (!validation.valid || !coherence.valid) {
        state.mathValidationErrors = [...new Set([...validation.errors, ...coherence.reasons])]
        return
      }

      state.mathValidationErrors = []
      state.finalDecision.riskRewardRatio = validation.computedRiskRewardRatio || state.finalDecision.riskRewardRatio
    })

    graph.addNode('repair_trade_math', async (state) => {
      state.repairAttempts += 1
      try {
        const { decision, span } = await this.judgeAgent.synthesize(
          state,
          provider,
          budgetLedger,
          this.mathValidator,
          state.mathValidationErrors
        )
        state.finalDecision = decision
        state.traceSpans = [...state.traceSpans, span]
      } catch (err) {
        console.warn('[StockOptionsMAS Repair] 1-shot repair failed, downgrading safely:', err)
      }
      if (state.finalDecision) {
        state.finalDecision = sanitizeStockOptionsDecision(state.finalDecision, state)
      }
    })
  }

  private wireGraphEdges(graph: StateGraph<StockOptionsBlackboard>): void {
    graph.addEdge('parallel_specialists', 'compute_conflict_matrix')
    graph.addConditionalEdge('compute_conflict_matrix', (state) => {
      if (!state.structureEnvelope) {
        state.finalDecision = this.buildAbstainResponse(
          state,
          'StockOptionStructureAgent failed during fan-out; abstaining.'
        )
        return END_NODE
      }
      return 'adversarial_critic'
    })
    graph.addEdge('adversarial_critic', 'dialectic_deliberation')
    graph.addEdge('dialectic_deliberation', 'consensus_judge')
    graph.addEdge('consensus_judge', 'validate_trade_math')
    graph.addConditionalEdge('validate_trade_math', (state) => {
      const isDirectional = state.finalDecision?.decision === 'BUY'
      if (state.mathValidationErrors.length > 0 && state.repairAttempts < 1 && isDirectional) {
        return 'repair_trade_math'
      }
      if (state.finalDecision) {
        state.finalDecision = sanitizeStockOptionsDecision(state.finalDecision, state)
      }
      return END_NODE
    })
    graph.addEdge('repair_trade_math', END_NODE)
  }

  private buildAbstainResponse(state: StockOptionsBlackboard, reason: string): AISuccessResponse {
    let spot = 0
    try {
      spot = resolveStockOptionSpotPrice(state.structureSlice)
    } catch {
      spot = 0
    }
    return {
      decision: 'NO_TRADE',
      setup: 'NONE',
      macroTrend: state.structureSlice.tf15m.trend || 'SIDEWAYS',
      instrument: 'OPTIONS',
      assetClass: 'STOCK_OPTION',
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
