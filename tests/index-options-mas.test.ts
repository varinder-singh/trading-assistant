import { describe, it, expect } from 'vitest'
import { MemoryService } from '../src/ai/memory.js'
import type { LLMMessage, LLMProvider, LLMToolDefinition } from '../src/ai/types.js'
import { createTaggedValue } from '../src/ai/mas/core/contracts.js'
import { assertDisjointToolGrants } from '../src/ai/mas/core/mediator.js'
import type { AgentMessage } from '../src/ai/mas/core/types.js'
import { IndexOptionsBlackboardScoper, IndexOptionsVerifier } from '../src/ai/mas/index-options/blackboard.js'
import { IndexPositionGuardianAgent } from '../src/ai/mas/index-options/agents.js'
import { IndexOptionsMASOrchestrator } from '../src/ai/mas/index-options/orchestrator.js'
import { IndexOptionsToolRegistry } from '../src/ai/mas/index-options/tools.js'
import {
  DEFAULT_INDEX_OPTIONS_POLICY,
  INDEX_OPTIONS_TOOL_GRANTS,
  type IndexMacroGtiReport,
  type IndexOptionsBlackboard,
  type IndexOptionsFlowReport,
  type IndexStructureReport,
} from '../src/ai/mas/index-options/types.js'

function createSampleNiftyInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    symbol: 'NIFTY',
    mode: 'intraday',
    time: '10:30:00',
    tf1h: {
      timeframe: '1h',
      price: 24500,
      vwap: 24450,
      vwapPosition: 'above',
      vwapZScore: 1.1,
      rsi: 60,
      support: 24350,
      resistance: 24650,
      atr14: 45,
      trend: 'uptrend',
    },
    tf30m: {
      timeframe: '30m',
      price: 24500,
      vwap: 24460,
      vwapPosition: 'above',
      vwapZScore: 1.2,
      rsi: 61,
      support: 24380,
      resistance: 24620,
      atr14: 32,
      trend: 'uptrend',
    },
    tf15m: {
      timeframe: '15m',
      price: 24500,
      vwap: 24470,
      vwapPosition: 'above',
      vwapZScore: 1.25,
      rsi: 62,
      support: 24420,
      resistance: 24580,
      atr14: 24,
      trend: 'uptrend',
      waveContext: { currentPhase: 'WAVE_3', wave5Target: 24610 },
      swings: [
        { type: 'LOW', price: 24380, timestamp: '2026-10-30T09:30:00Z' },
        { type: 'HIGH', price: 24490, timestamp: '2026-10-30T10:00:00Z' },
        { type: 'LOW', price: 24435, timestamp: '2026-10-30T10:15:00Z' },
      ],
      gtiScore: {
        composite: 0.45,
        classification: 'INSTITUTIONAL_BUY',
        confidence: 78,
        components: {
          volumeAnomaly: 0.5,
          cvd: 0.4,
          vwapDeviation: 0.3,
          oiSignal: 0.6,
          smartMoneyFlow: 0.45,
        },
      },
    },
    tf5m: {
      timeframe: '5m',
      price: 24500,
      vwap: 24485,
      vwapPosition: 'above',
      vwapZScore: 0.9,
      rsi: 58,
      support: 24460,
      resistance: 24540,
      atr14: 11,
      trend: 'uptrend',
    },
    vix: { current: 14.2, change: -1.5, sentiment: 'calm' },
    reversalScore: { bullish: 4, bearish: 1 },
    optionsAnalysisZerodha: {
      atmStrike: 24500,
      pcr: 1.18,
      pcrAtm: 1.24,
      sentiment: 'bullish',
      atmSentiment: 'bullish',
      marketFlow: 'LONG_BUILDUP',
      support: 24400,
      resistance: 24600,
      ivRank: 42,
      ivPercentile: 45,
      greeksContext: { daysToExpiry: 3 },
      rows: [
        {
          strike: 24450,
          type: 'CE',
          symbol: 'NIFTY26DEC24450CE',
          ltp: 155,
          oi: 3800000,
          intervalOi: -90000,
          buildup: 'Short Covering',
          greeks: { delta: 0.58, gamma: 0.0022, theta: -13.9, iv: 0.141 },
        },
        {
          strike: 24500,
          type: 'CE',
          symbol: 'NIFTY26DEC24500CE',
          ltp: 120,
          oi: 4500000,
          intervalOi: -120000,
          buildup: 'Short Covering',
          greeks: { delta: 0.52, gamma: 0.0024, theta: -14.5, iv: 0.142 },
        },
        {
          strike: 24500,
          type: 'PE',
          symbol: 'NIFTY26DEC24500PE',
          ltp: 98,
          oi: 6200000,
          intervalOi: 250000,
          buildup: 'Short Buildup',
          greeks: { delta: -0.48, gamma: 0.0024, theta: -13.8, iv: 0.145 },
        },
      ],
    },
    ...overrides,
  }
}

function makeEnvelope<T>(sender: string, claim: T, verifiedCitations: boolean = true): AgentMessage<T> {
  return {
    messageId: `msg_${sender}`,
    correlationId: 'run_idx_1',
    sender,
    recipient: 'IndexConsensusJudgeAgent',
    claimVersion: 1,
    timestampMs: 1000,
    deadlineRemainingMs: 10000,
    lifecycleState: 'succeeded',
    handoff: {
      claim,
      provenance: { sourceAgent: sender, citedFields: [], toolCallsUsed: [] },
      uncertainty: [],
      action: 'PROPOSE',
      permissions: [],
      resultSchema: 'Test.v1',
      acceptance: { verifiedCitations, verifiedReasoningActionMatch: true, withinDeadline: true },
    },
    hmacSignature: 'sig',
  }
}

describe('Phase 1: Isolated Index Options MAS & Full Agent Loops', () => {
  it('enforces disjoint non-empty exclusive tool grants via assertDisjointToolGrants', () => {
    expect(() => assertDisjointToolGrants(INDEX_OPTIONS_TOOL_GRANTS)).not.toThrow()
    expect(() =>
      assertDisjointToolGrants({
        AgentA: ['sharedTool', 'toolA'],
        AgentB: ['sharedTool'],
      })
    ).toThrow('MAS_TOOL_EXCLUSIVITY_VIOLATION')
    expect(() =>
      assertDisjointToolGrants({
        AgentA: ['toolA'],
        AgentEmpty: [],
      })
    ).toThrow('MAS_EMPTY_TOOL_GRANT')
  })

  it('infers adaptive strike spacing for both NIFTY (50-pt) and BANKNIFTY (100-pt)', () => {
    const scoper = new IndexOptionsBlackboardScoper()

    const nifty = scoper.buildOptionsSlice(createSampleNiftyInput())
    expect(nifty.slice.strikeStep).toBe(50)

    const bankNiftyInput = createSampleNiftyInput({
      symbol: 'BANKNIFTY',
      tf15m: { ...(createSampleNiftyInput().tf15m as Record<string, unknown>), price: 52000 },
      optionsAnalysisZerodha: {
        atmStrike: 52000,
        pcr: 1.1,
        marketFlow: 'LONG_BUILDUP',
        rows: [
          { strike: 51500, type: 'CE', symbol: 'BANKNIFTY51500CE', ltp: 620, oi: 1000, intervalOi: 100 },
          { strike: 51900, type: 'CE', symbol: 'BANKNIFTY51900CE', ltp: 310, oi: 2000, intervalOi: 200 },
          { strike: 52000, type: 'CE', symbol: 'BANKNIFTY52000CE', ltp: 240, oi: 3000, intervalOi: 300 },
          { strike: 52400, type: 'PE', symbol: 'BANKNIFTY52400PE', ltp: 510, oi: 1500, intervalOi: 150 },
          { strike: 52500, type: 'PE', symbol: 'BANKNIFTY52500PE', ltp: 590, oi: 1200, intervalOi: 120 },
        ],
      },
    })

    const bankNifty = scoper.buildOptionsSlice(bankNiftyInput)
    expect(bankNifty.slice.strikeStep).toBe(100)
    expect(bankNifty.slice.focusedRows.map((r) => r.strike)).toEqual([51900, 52000, 52400])
  })

  it('computeConflictMatrix enforces strict >= 2 specialist unanimity', () => {
    const scoper = new IndexOptionsBlackboardScoper()
    const verifier = new IndexOptionsVerifier()

    const structureBull = makeEnvelope<IndexStructureReport>('IndexStructureAgent', {
      activeRegime: 'TREND',
      bias: 'BULLISH',
      setup: 'TRUE_BREAKOUT',
      wavePhase: 'WAVE_3',
      confidence: 84,
      structuralSupport: 24420,
      structuralResistance: 24580,
      candidateIndexStopLoss: 24430,
      candidateIndexTargets: [24610],
      reason: 'Bullish breakout',
    })
    const optionsNeutral = makeEnvelope<IndexOptionsFlowReport>('IndexOptionsFlowAgent', {
      bias: 'NEUTRAL',
      confidence: 65,
      dominantFlow: 'NEUTRAL',
      recommendedStrike: 24500,
      recommendedOptionAction: 'NONE',
      ivCrushRisk: 'LOW',
      thetaDecayRisk: 'LOW',
      keySignals: [],
      reason: 'Neutral OI',
    })
    const macroNeutral = makeEnvelope<IndexMacroGtiReport>('IndexMacroGtiAgent', {
      bias: 'NEUTRAL',
      confidence: 60,
      vixRegime: 'CALM',
      institutionalFlowAligned: true,
      vetoRecommended: false,
      reason: 'Calm macro',
    })

    const mixed = scoper.computeConflictMatrix({
      structureEnvelope: structureBull,
      optionsEnvelope: optionsNeutral,
      macroEnvelope: macroNeutral,
      verifier,
    })
    expect(mixed.unanimousDirection).toBe('NONE')

    const optionsBull = makeEnvelope<IndexOptionsFlowReport>('IndexOptionsFlowAgent', {
      bias: 'BULLISH',
      confidence: 82,
      dominantFlow: 'SHORT_COVERING',
      recommendedStrike: 24500,
      recommendedOptionAction: 'BUY_CE',
      ivCrushRisk: 'LOW',
      thetaDecayRisk: 'LOW',
      keySignals: ['24500 CE Short Covering'],
      reason: 'Call short covering',
    })
    const macroBull = makeEnvelope<IndexMacroGtiReport>('IndexMacroGtiAgent', {
      bias: 'BULLISH',
      confidence: 78,
      vixRegime: 'CALM',
      institutionalFlowAligned: true,
      vetoRecommended: false,
      reason: 'GTI positive',
    })

    const aligned = scoper.computeConflictMatrix({
      structureEnvelope: structureBull,
      optionsEnvelope: optionsBull,
      macroEnvelope: macroBull,
      verifier,
    })
    expect(aligned.unanimousDirection).toBe('BULLISH')
  })

  it('executes full agent loop everywhere (including Council & Judge), triggers 1-shot math repair, and guarantees pairwise disjoint tools', async () => {
    const captured: Record<string, { toolNames: string[]; systemPrompt: string; userPrompt: string }> = {}
    let judgeCallCount = 0

    const mockProvider: LLMProvider = {
      name: 'mock-index-mas',
      chat: async () => '{}',
      chatWithTools: async (messages: LLMMessage[], tools: LLMToolDefinition[]) => {
        const systemPrompt = messages[0]?.content || ''
        const userPrompt = messages[1]?.content || ''
        const toolNames = tools.map((t) => t.name)

        if (systemPrompt.includes('IndexStructureAgent')) {
          captured.structure = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              activeRegime: 'TREND',
              bias: 'BULLISH',
              setup: 'TRUE_BREAKOUT',
              wavePhase: 'WAVE_3',
              confidence: 72,
              structuralSupport: 24420,
              structuralResistance: 24580,
              candidateIndexStopLoss: 24430,
              candidateIndexTargets: [24610, 24680],
              citedIndicators: { rsi14: 62, vwap: 24470, support: 24420, resistance: 24580 },
              reason: '15m Wave 3 breakout.',
            }),
            toolCalls: [],
            estimatedInputTokens: 500,
            estimatedOutputTokens: 150,
            stepsUsed: 1,
          }
        }
        if (systemPrompt.includes('IndexOptionsFlowAgent')) {
          captured.options = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              bias: 'BULLISH',
              confidence: 82,
              dominantFlow: 'LONG_BUILDUP',
              recommendedStrike: 24500,
              recommendedOptionAction: 'BUY_CE',
              ivCrushRisk: 'LOW',
              thetaDecayRisk: 'LOW',
              keySignals: ['24500 CE Short Covering'],
              citedIndicators: { pcr: 1.18 },
              reason: 'Call short covering.',
            }),
            toolCalls: [],
            estimatedInputTokens: 500,
            estimatedOutputTokens: 150,
            stepsUsed: 1,
          }
        }
        if (systemPrompt.includes('IndexMacroGtiAgent')) {
          captured.macro = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              bias: 'BULLISH',
              confidence: 78,
              vixRegime: 'CALM',
              institutionalFlowAligned: true,
              vetoRecommended: false,
              citedIndicators: { gtiComposite: 0.45 },
              reason: 'Calm VIX and GTI +0.45.',
            }),
            toolCalls: [],
            estimatedInputTokens: 400,
            estimatedOutputTokens: 120,
            stepsUsed: 1,
          }
        }
        if (systemPrompt.includes('IndexAdversarialCriticAgent')) {
          captured.critic = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              verdict: 'CHALLENGE_REDUCE_SIZE',
              preMortemFailureScenario: '24580 resistance test.',
              counterEvidence: ['Approaching intraday resistance'],
              flowContradictionDetected: false,
              recommendedConfidenceAdjustment: -5,
              mandatoryConditions: ['Hold above 24430'],
              reason: 'Minor caution at resistance.',
            }),
            toolCalls: [],
            estimatedInputTokens: 600,
            estimatedOutputTokens: 140,
            stepsUsed: 1,
          }
        }
        if (systemPrompt.includes('IndexDialecticCouncilAgent')) {
          captured.council = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              consensusReached: true,
              consensusBias: 'BULLISH',
              consensusOptionAction: 'BUY_CE',
              confidence: 82,
              resolutionRationale: 'All specialists align bullish despite resistance caution.',
              executionDirectives: { mandatoryConditions: ['Hold above 24430'] },
              speeches: [],
            }),
            toolCalls: [],
            estimatedInputTokens: 600,
            estimatedOutputTokens: 150,
            stepsUsed: 1,
          }
        }
        captured.judge = { toolNames, systemPrompt, userPrompt }
        judgeCallCount += 1
        if (judgeCallCount === 1) {
          return {
            text: JSON.stringify({
              decision: 'BUY',
              setup: 'TRUE_BREAKOUT',
              macroTrend: 'UPTREND',
              instrument: 'OPTIONS',
              optionAction: 'BUY_CE',
              strike: 24500,
              reason: 'Initial plan with inverted SL to trigger repair.',
              confidence: 80,
              entry: 24500,
              stopLoss: 24590,
              targets: [24610, 24680],
              riskRewardRatio: 1.5,
            }),
            toolCalls: [],
            estimatedInputTokens: 700,
            estimatedOutputTokens: 160,
            stepsUsed: 1,
          }
        }
        return {
          text: JSON.stringify({
            decision: 'BUY',
            setup: 'TRUE_BREAKOUT',
            macroTrend: 'UPTREND',
            instrument: 'OPTIONS',
            optionAction: 'BUY_CE',
            strike: 24500,
            reason: 'Repaired plan with structural SL below entry.',
            confidence: 82,
            entry: 24500,
            stopLoss: 24430,
            targets: [24610, 24680],
            riskRewardRatio: 1.57,
          }),
          toolCalls: [],
          estimatedInputTokens: 750,
          estimatedOutputTokens: 160,
          stepsUsed: 1,
        }
      },
    }

    const orchestrator = new IndexOptionsMASOrchestrator(() => mockProvider, new MemoryService())
    const decision = await orchestrator.executeGraph(createSampleNiftyInput(), 'TREND', '')

    expect(judgeCallCount).toBe(2)
    expect(decision.decision).toBe('BUY')
    expect(decision.optionAction).toBe('BUY_CE')
    expect(decision.stopLoss).toBe(24430)

    expect(captured.structure?.toolNames).toEqual([
      'inspectWaveAndSwings',
      'getReversalQualityBreakdown',
      'inspectIndexSessionHorizon',
    ])
    expect(captured.options?.toolNames).toEqual([
      'inspectIndexOptionChain',
      'simulateIndexStrikePayoff',
      'inspectOptionVelocity',
      'inspectDynamicGreeksSurface',
    ])
    expect(captured.macro?.toolNames).toEqual(['inspectGtiComponents', 'inspectVixAndNewsRegime'])
    expect(captured.critic?.toolNames).toEqual(['queryIndexRegimeFailures', 'verifyIndexPreFlightAndRRMargin'])
    expect(captured.council?.toolNames).toEqual(['auditSpecialistAlignment'])
    expect(captured.judge?.toolNames).toEqual(['verifyFinalIndexTradePlan'])

    const allGraphTools = (['structure', 'options', 'macro', 'critic', 'council', 'judge'] as const).flatMap(
      (k) => captured[k]?.toolNames ?? []
    )
    const allSevenAgentTools = [
      ...allGraphTools,
      ...(INDEX_OPTIONS_TOOL_GRANTS[IndexPositionGuardianAgent.AGENT_NAME] ?? []),
    ]
    expect(new Set(allSevenAgentTools).size).toBe(allSevenAgentTools.length)

    const allPrompts = (['structure', 'options', 'macro', 'critic', 'council', 'judge'] as const).flatMap((k) => [
      captured[k]?.systemPrompt ?? '',
      captured[k]?.userPrompt ?? '',
    ])
    expect(allPrompts.some((p) => p.includes('EQUITY_CASH_ONLY') || p.includes('SELL_EQUITY'))).toBe(false)
    expect(captured.critic?.userPrompt).not.toContain('PRECOMPUTED SESSION & BENCHMARK CHECKS')
  })

  it('Council and Judge tools return deterministic citation audits and plan validation diagnostics', async () => {
    const scoper = new IndexOptionsBlackboardScoper()
    const verifier = new IndexOptionsVerifier()
    const raw = createSampleNiftyInput()
    const { slice: optionsSlice, compactRows } = scoper.buildOptionsSlice(raw)
    const structureEnvelope = makeEnvelope<IndexStructureReport>(
      'IndexStructureAgent',
      {
        activeRegime: 'TREND',
        bias: 'BULLISH',
        setup: 'TRUE_BREAKOUT',
        wavePhase: 'WAVE_3',
        confidence: 80,
        structuralSupport: 24420,
        structuralResistance: 24580,
        candidateIndexStopLoss: 24430,
        candidateIndexTargets: [24610],
        reason: 'Valid structure',
      },
      false
    )

    const blackboard: IndexOptionsBlackboard = {
      runId: 'idx_tool_test',
      claimVersion: 1,
      symbol: 'NIFTY',
      userId: '',
      startedAtMs: 1000,
      deadlineMs: 25000,
      policy: DEFAULT_INDEX_OPTIONS_POLICY,
      taskContract: {
        contractId: 'tc_1',
        objective: 'Test',
        constraints: [],
        successCriteria: [],
        escalationTrigger: 'Abstain',
      },
      preFlightGates: scoper.computePreFlightGates(raw, 'TREND'),
      structureSlice: scoper.buildStructureSlice(raw),
      optionsSlice,
      macroSlice: scoper.buildMacroSlice(raw),
      rawSwingPoints15m: [],
      rawOptionRows: compactRows,
      memoryContextTagged: createTaggedValue('none', 'UNTRUSTED_MEMORY', 'test'),
      lifecycleState: 'succeeded',
      activeAgent: 'TREND',
      structureEnvelope,
      mathValidationErrors: [],
      repairAttempts: 0,
      traceSpans: [],
    }

    const councilTool = IndexOptionsToolRegistry.buildCouncilTools(blackboard, verifier)[0]!
    const audit = (await councilTool.execute({})) as { specialists: { structure: { verifiedCitations: boolean } } }
    expect(audit.specialists.structure.verifiedCitations).toBe(false)

    const judgeTool = IndexOptionsToolRegistry.buildJudgeTools(blackboard)[0]!
    const validation = (await judgeTool.execute({
      decision: 'BUY',
      optionAction: 'BUY_CE',
      setup: 'TRUE_BREAKOUT',
      confidence: 85,
      entry: 24500,
      stopLoss: 24550,
      firstTarget: 24650,
    })) as { valid: boolean; errors: string[] }
    expect(validation.valid).toBe(false)
    expect(validation.errors.some((e) => e.includes('BUY_CE requires index stopLoss'))).toBe(true)
  })

  it('IndexPositionGuardianAgent invokes inspectOpenIndexPositionMetrics and locks breakeven on VWAP break', async () => {
    const guardian = new IndexPositionGuardianAgent()
    let capturedTools: string[] = []

    const mockProvider: LLMProvider = {
      name: 'mock-guardian',
      chat: async () => '{}',
      chatWithTools: async (_messages: LLMMessage[], tools: LLMToolDefinition[]) => {
        capturedTools = tools.map((t) => t.name)
        return {
          text: JSON.stringify({
            decision: 'HOLD',
            newIndexStopLoss: null,
            riskRewardRatio: 1.5,
            trailingStyle: 'LOOSE',
            cleanSlateCounterfactual: 'HOLD_ONLY',
            confidence: 70,
            reason: 'Holding NIFTY CE.',
          }),
          toolCalls: [],
          estimatedInputTokens: 300,
          estimatedOutputTokens: 100,
          stepsUsed: 1,
        }
      },
    }

    const report = await guardian.evaluateOpenPosition(
      {
        openPosition: {
          symbol: 'NIFTY26DEC24500CE',
          side: 'BUY',
          entryPrice: 120,
          currentPrice: 122,
          timestamp: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
          t1Hit: true,
        },
        marketData: {
          price: 122,
          vwap: 125,
          rsi: 45,
          trend: 'bearish',
        },
      },
      'SCALPER',
      mockProvider,
      'No memory'
    )

    expect(capturedTools).toEqual(['inspectOpenIndexPositionMetrics'])
    expect(report.decision).toBe('UPDATE_SL')
  })

  it('verifyFinalIndexTradePlan attaches >= 1.5R continuation suggestedGeometry on Gate 2 errors and omits it on Gate 1 hard vetoes', async () => {
    const scoper = new IndexOptionsBlackboardScoper()
    const raw = createSampleNiftyInput({
      tf15m: {
        timeframe: '15m',
        price: 24500,
        vwap: 24480,
        rsi: 58,
        support: 24460,
        resistance: 24515,
        atr14: 35,
        trend: 'uptrend',
      },
    })
    const { slice: optionsSlice, compactRows } = scoper.buildOptionsSlice(raw)
    const bb: IndexOptionsBlackboard = {
      runId: 'idx-geom-test',
      claimVersion: 1,
      symbol: 'NIFTY',
      userId: '',
      startedAtMs: 1000,
      deadlineMs: 25000,
      policy: DEFAULT_INDEX_OPTIONS_POLICY,
      taskContract: {
        contractId: 'tc_geom',
        objective: 'Test',
        constraints: [],
        successCriteria: [],
        escalationTrigger: 'Abstain',
      },
      preFlightGates: scoper.computePreFlightGates(raw, 'SCALPER'),
      structureSlice: scoper.buildStructureSlice(raw),
      optionsSlice,
      macroSlice: scoper.buildMacroSlice(raw),
      rawSwingPoints15m: [],
      rawOptionRows: compactRows,
      memoryContextTagged: createTaggedValue('none', 'UNTRUSTED_MEMORY', 'test'),
      lifecycleState: 'succeeded',
      activeAgent: 'SCALPER',
      mathValidationErrors: [],
      repairAttempts: 0,
      traceSpans: [],
    }

    const judgeTools = IndexOptionsToolRegistry.buildJudgeTools(bb)
    const verifyTool = judgeTools.find((t) => t.name === 'verifyFinalIndexTradePlan')!

    // Gate 2 failure: firstTarget = nearby resistance 24515 (+15 pts) vs SL 24430 (70 pts risk) -> 0.21 R:R < 1.5
    const repairableRes = (await verifyTool.execute({
      decision: 'BUY',
      optionAction: 'BUY_CE',
      setup: 'TRUE_BREAKOUT',
      confidence: 82,
      entry: 24500,
      stopLoss: 24430,
      firstTarget: 24515,
    })) as {
      valid: boolean
      isHardRiskVeto: boolean
      suggestedGeometry?: {
        suggestedTargets: number[]
        targetRiskRewardRatio: number
      }
    }

    expect(repairableRes.valid).toBe(false)
    expect(repairableRes.isHardRiskVeto).toBe(false)
    expect(repairableRes.suggestedGeometry).toBeDefined()
    expect(repairableRes.suggestedGeometry?.targetRiskRewardRatio).toBeGreaterThanOrEqual(1.5)
    expect(repairableRes.suggestedGeometry?.suggestedTargets[0]).toBeGreaterThan(24515)

    // Gate 1 hard veto (confidence 60 < minExecutionConfidence 75) -> NO suggestedGeometry
    const hardVetoRes = (await verifyTool.execute({
      decision: 'BUY',
      optionAction: 'BUY_CE',
      setup: 'TRUE_BREAKOUT',
      confidence: 60,
      entry: 24500,
      stopLoss: 24430,
      firstTarget: 24620,
    })) as { valid: boolean; isHardRiskVeto: boolean; suggestedGeometry?: unknown }

    expect(hardVetoRes.valid).toBe(false)
    expect(hardVetoRes.isHardRiskVeto).toBe(true)
    expect(hardVetoRes.suggestedGeometry).toBeUndefined()
  })
})
