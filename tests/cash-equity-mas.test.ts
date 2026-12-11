import { describe, it, expect } from 'vitest'
import { LLMService } from '../src/ai/llm.js'
import { MemoryService } from '../src/ai/memory.js'
import type { LLMMessage, LLMProvider, LLMToolDefinition } from '../src/ai/types.js'
import { createTaggedValue } from '../src/ai/mas/core/contracts.js'
import { assertDisjointToolGrants } from '../src/ai/mas/core/mediator.js'
import { CashEquityBlackboardScoper } from '../src/ai/mas/cash-equity/blackboard.js'
import { EquityPositionGuardianAgent } from '../src/ai/mas/cash-equity/agents.js'
import { CashEquityMASOrchestrator } from '../src/ai/mas/cash-equity/orchestrator.js'
import { CashEquityToolRegistry } from '../src/ai/mas/cash-equity/tools.js'
import {
  CASH_EQUITY_TOOL_GRANTS,
  DEFAULT_CASH_EQUITY_POLICY,
  type CashEquityBlackboard,
} from '../src/ai/mas/cash-equity/types.js'
import { CashEquityAnalysisService } from '../src/analysis/cash-equity-analysis.js'
import type { Candle } from '../src/types/analysis.js'

function createSampleEquityInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    symbol: 'TATAELXSI',
    marketId: 'NSE',
    mode: 'intraday',
    holdingMode: 'MIS',
    time: '10:30:00',
    tf1h: {
      timeframe: '1h',
      price: 7200,
      vwap: 7140,
      vwapPosition: 'above',
      vwapZScore: 1.0,
      rsi: 59,
      support: 7080,
      resistance: 7350,
      atr14: 65,
      trend: 'uptrend',
    },
    tf30m: {
      timeframe: '30m',
      price: 7200,
      vwap: 7150,
      vwapPosition: 'above',
      vwapZScore: 1.1,
      rsi: 60,
      support: 7100,
      resistance: 7320,
      atr14: 48,
      trend: 'uptrend',
    },
    tf15m: {
      timeframe: '15m',
      price: 7200,
      vwap: 7160,
      vwapPosition: 'above',
      vwapZScore: 1.2,
      rsi: 62,
      support: 7120,
      resistance: 7300,
      atr14: 34,
      trend: 'uptrend',
      swings: [
        { type: 'LOW', price: 7110, timestamp: '2026-12-01T09:30:00Z' },
        { type: 'HIGH', price: 7195, timestamp: '2026-12-01T10:00:00Z' },
      ],
    },
    tf5m: {
      timeframe: '5m',
      price: 7200,
      vwap: 7180,
      vwapPosition: 'above',
      vwapZScore: 0.8,
      rsi: 60,
      support: 7165,
      resistance: 7235,
      atr14: 18,
      trend: 'uptrend',
    },
    microstructure: {
      atp: 7165,
      changePct: 1.85,
      volumeSurgeRatio: 3.1,
      obi: 0.42,
      minuteBuckets: [1200, 1450, 2100, 3800, 4900],
      dayHigh: 7215,
      dayLow: 7050,
    },
    vix: { current: 14.5, change: -0.4, sentiment: 'calm' },
    benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', rsi15m: 51, relativeStrength: 1.45 },
    ...overrides,
  }
}

function buildCandles(basePrice: number, count: number, step: number): Candle[] {
  return Array.from({ length: count }, (_, idx) => {
    const wave = idx % 3 === 1 ? -Math.abs(step) * 1.1 : step * 1.4
    const close = Number((basePrice + idx * (step * 0.4) + wave).toFixed(2))
    return {
      time: 1700000000 + idx * 900,
      open: Number((close - step * 0.4).toFixed(2)),
      high: Number((close + Math.abs(step) * 0.8 + 0.5).toFixed(2)),
      low: Number((close - Math.abs(step) * 0.8 - 0.5).toFixed(2)),
      close,
      volume: 10000 + idx * 500,
    }
  })
}

describe('Phase 2: Market-Agnostic Cash Equity MAS (NSE & US Alpaca)', () => {
  it('enforces disjoint non-empty exclusive tool grants via assertDisjointToolGrants', () => {
    expect(() => assertDisjointToolGrants(CASH_EQUITY_TOOL_GRANTS)).not.toThrow()
    const allTools = Object.values(CASH_EQUITY_TOOL_GRANTS).flat()
    expect(allTools).toHaveLength(12)
    expect(new Set(allTools).size).toBe(12)
  })

  it('executes full NSE Cash Equity graph with exclusive tools, 1-shot math repair, and zero options leakage', async () => {
    const captured: Record<string, { toolNames: string[]; systemPrompt: string; userPrompt: string }> = {}
    let judgeCalls = 0

    const mockProvider: LLMProvider = {
      name: 'mock-nse-equity-mas',
      chat: async () => '{}',
      chatWithTools: async (messages: LLMMessage[], tools: LLMToolDefinition[]) => {
        const systemPrompt = messages[0]?.content || ''
        const userPrompt = messages[1]?.content || ''
        const toolNames = tools.map((t) => t.name)

        if (systemPrompt.includes('EquityStructureAgent')) {
          captured.structure = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              bias: 'BULLISH',
              setup: 'TRUE_BREAKOUT',
              confidence: 72,
              structuralSupport: 7120,
              structuralResistance: 7300,
              candidateStopLoss: 7120,
              candidateTargets: [7320, 7400],
              citedIndicators: { rsi14: 62, vwap: 7160, support: 7120, resistance: 7300 },
              reason: '3.1x volume surge above ATP with positive OBI.',
            }),
            toolCalls: [],
            estimatedInputTokens: 450,
            estimatedOutputTokens: 130,
            stepsUsed: 1,
          }
        }
        if (systemPrompt.includes('EquityBenchmarkAgent')) {
          captured.benchmark = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              bias: 'NEUTRAL',
              confidence: 70,
              volatilityRegime: 'CALM',
              benchmarkAligned: true,
              vetoRecommended: false,
              reason: 'NIFTY sideways (permissive) and India VIX calm.',
            }),
            toolCalls: [],
            estimatedInputTokens: 350,
            estimatedOutputTokens: 110,
            stepsUsed: 1,
          }
        }
        if (systemPrompt.includes('EquityAdversarialCriticAgent')) {
          captured.critic = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              verdict: 'CHALLENGE_REDUCE_SIZE',
              preMortemFailureScenario: 'Minor extension above ATP.',
              counterEvidence: ['Approaching 7300 resistance'],
              regulatoryOrExhaustionRisk: false,
              recommendedConfidenceAdjustment: -5,
              mandatoryConditions: ['Hold above 7120'],
              reason: 'Valid surge with resistance watch.',
            }),
            toolCalls: [],
            estimatedInputTokens: 500,
            estimatedOutputTokens: 130,
            stepsUsed: 1,
          }
        }
        if (systemPrompt.includes('EquityDialecticCouncilAgent')) {
          captured.council = { toolNames, systemPrompt, userPrompt }
          return {
            text: JSON.stringify({
              consensusReached: true,
              consensusBias: 'BULLISH',
              consensusOptionAction: 'BUY_EQUITY',
              confidence: 84,
              resolutionRationale: 'Strong microstructure breakout with permissive benchmark.',
              executionDirectives: { mandatoryConditions: ['Hold above 7120'] },
              speeches: [],
            }),
            toolCalls: [],
            estimatedInputTokens: 500,
            estimatedOutputTokens: 130,
            stepsUsed: 1,
          }
        }
        captured.judge = { toolNames, systemPrompt, userPrompt }
        judgeCalls += 1
        if (judgeCalls === 1) {
          return {
            text: JSON.stringify({
              decision: 'BUY',
              setup: 'TRUE_BREAKOUT',
              macroTrend: 'uptrend',
              instrument: 'EQUITY',
              optionAction: 'BUY_EQUITY',
              strike: null,
              reason: 'Initial plan with inverted SL to trigger repair.',
              confidence: 84,
              entry: 7200,
              stopLoss: 7250,
              targets: [7340, 7420],
              riskRewardRatio: 1.6,
            }),
            toolCalls: [],
            estimatedInputTokens: 600,
            estimatedOutputTokens: 150,
            stepsUsed: 1,
          }
        }
        return {
          text: JSON.stringify({
            decision: 'BUY',
            setup: 'TRUE_BREAKOUT',
            macroTrend: 'uptrend',
            instrument: 'EQUITY',
            optionAction: 'BUY_EQUITY',
            strike: null,
            reason: 'Repaired unleveraged equity breakout plan.',
            confidence: 84,
            entry: 7200,
            stopLoss: 7110,
            targets: [7340, 7420],
            riskRewardRatio: 1.56,
          }),
          toolCalls: [],
          estimatedInputTokens: 650,
          estimatedOutputTokens: 150,
          stepsUsed: 1,
        }
      },
    }

    const orchestrator = new CashEquityMASOrchestrator(() => mockProvider, new MemoryService())
    const decision = await orchestrator.executeGraph(createSampleEquityInput(), 'SCALPER', '')

    expect(judgeCalls).toBe(2)
    expect(decision.decision).toBe('BUY')
    expect(decision.instrument).toBe('EQUITY')
    expect(decision.assetClass).toBe('EQUITY')
    expect(decision.optionAction).toBe('BUY_EQUITY')
    expect(decision.strike).toBeNull()
    expect(decision.stopLoss).toBe(7110)

    expect(captured.structure?.toolNames).toEqual([
      'inspectEquitySwingsAndVwap',
      'inspectEquityWaveConfluence',
      'inspectEquityMicrostructure',
      'inspectEquitySessionHorizon',
    ])
    expect(captured.benchmark?.toolNames).toEqual(['inspectBenchmarkRelativeStrength', 'inspectMarketVolatilityRegime'])
    expect(captured.critic?.toolNames).toEqual([
      'queryEquityRegimeFailures',
      'verifyEquityRegulatoryRules',
      'auditEquityWaveGuardrails',
    ])
    expect(captured.council?.toolNames).toEqual(['auditEquitySpecialistAlignment'])
    expect(captured.judge?.toolNames).toEqual(['verifyFinalEquityTradePlan'])

    const allGraphTools = (['structure', 'benchmark', 'critic', 'council', 'judge'] as const).flatMap(
      (k) => captured[k]?.toolNames ?? []
    )
    const allSixTools = [...allGraphTools, ...(CASH_EQUITY_TOOL_GRANTS[EquityPositionGuardianAgent.AGENT_NAME] ?? [])]
    expect(new Set(allSixTools).size).toBe(allSixTools.length)

    const allPrompts = (['structure', 'benchmark', 'critic', 'council', 'judge'] as const).flatMap((k) => [
      captured[k]?.systemPrompt ?? '',
      captured[k]?.userPrompt ?? '',
    ])
    expect(allPrompts.some((p) => p.includes('BUY_CE') || p.includes('BUY_PE') || p.includes('EQUITY_CASH_ONLY'))).toBe(
      false
    )
  })

  it('enforces SEBI CNC overnight short ban while permitting & sanitizing MIS SELL_EQUITY', async () => {
    const scoper = new CashEquityBlackboardScoper()

    const cncInput = createSampleEquityInput({ holdingMode: 'CNC', time: '14:45:00' })
    const cncGates = scoper.computePreFlightGates(cncInput)
    expect(cncGates.allowedActions).toContain('BUY_EQUITY')
    expect(cncGates.allowedActions).not.toContain('SELL_EQUITY')
    expect(cncGates.blockReasons.some((r) => r.includes('SEBI prohibits overnight shorting'))).toBe(true)

    const mockBlackboard: CashEquityBlackboard = {
      runId: 'cnc_rule_test',
      claimVersion: 1,
      symbol: 'TATAELXSI',
      userId: '',
      marketId: 'NSE',
      marketName: 'National Stock Exchange of India',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      holdingMode: 'CNC',
      shortable: true,
      startedAtMs: 1000,
      deadlineMs: 25000,
      policy: DEFAULT_CASH_EQUITY_POLICY,
      taskContract: {
        contractId: 'tc',
        objective: 'test',
        constraints: [],
        successCriteria: [],
        escalationTrigger: 'no',
      },
      preFlightGates: cncGates,
      structureSlice: scoper.buildStructureSlice(cncInput),
      benchmarkSlice: scoper.buildBenchmarkSlice(cncInput),
      rawSwingPoints15m: [],
      memoryContextTagged: createTaggedValue('none', 'UNTRUSTED_MEMORY', 'test'),
      lifecycleState: 'succeeded',
      activeAgent: 'SCALPER',
      mathValidationErrors: [],
      repairAttempts: 0,
      traceSpans: [],
    }
    const regulatoryTool = CashEquityToolRegistry.buildCriticTools(mockBlackboard).find(
      (t) => t.name === 'verifyEquityRegulatoryRules'
    )!
    const cncShortCheck = (await regulatoryTool.execute({ proposedAction: 'SELL_EQUITY' })) as {
      shortBlockedByHoldingMode: boolean
      permitted: boolean
    }
    expect(cncShortCheck.shortBlockedByHoldingMode).toBe(true)
    expect(cncShortCheck.permitted).toBe(false)

    const misShortProvider: LLMProvider = {
      name: 'mock-mis-short',
      chat: async () => '{}',
      chatWithTools: async (messages: LLMMessage[]) => {
        const sys = messages[0]?.content || ''
        if (sys.includes('EquityStructureAgent')) {
          return {
            text: JSON.stringify({
              bias: 'BEARISH',
              setup: 'TRUE_BREAKOUT',
              confidence: 85,
              structuralSupport: 7050,
              structuralResistance: 7260,
              candidateStopLoss: 7270,
              candidateTargets: [7090, 7010],
              citedIndicators: { rsi14: 38, vwap: 7230, support: 7050, resistance: 7260 },
              reason: 'High volume breakdown below VWAP.',
            }),
            toolCalls: [],
            estimatedInputTokens: 300,
            estimatedOutputTokens: 100,
            stepsUsed: 1,
          }
        }
        if (sys.includes('EquityBenchmarkAgent')) {
          return {
            text: JSON.stringify({
              bias: 'NEUTRAL',
              confidence: 70,
              volatilityRegime: 'CALM',
              benchmarkAligned: true,
              vetoRecommended: false,
              reason: 'NIFTY sideways.',
            }),
            toolCalls: [],
            estimatedInputTokens: 250,
            estimatedOutputTokens: 90,
            stepsUsed: 1,
          }
        }
        return {
          text: JSON.stringify({
            decision: 'SELL',
            setup: 'TRUE_BREAKOUT',
            macroTrend: 'downtrend',
            instrument: 'EQUITY',
            optionAction: 'SELL_EQUITY',
            strike: null,
            reason: 'Clean MIS short breakdown.',
            confidence: 85,
            entry: 7200,
            stopLoss: 7280,
            targets: [7080, 7000],
            riskRewardRatio: 1.5,
          }),
          toolCalls: [],
          estimatedInputTokens: 400,
          estimatedOutputTokens: 120,
          stepsUsed: 1,
        }
      },
    }

    const misShortInput = createSampleEquityInput({
      holdingMode: 'MIS',
      tf15m: {
        ...(createSampleEquityInput().tf15m as Record<string, unknown>),
        vwap: 7230,
        rsi: 38,
        trend: 'downtrend',
      },
      tf5m: { ...(createSampleEquityInput().tf5m as Record<string, unknown>), rsi: 36, trend: 'downtrend' },
    })
    const orchestrator = new CashEquityMASOrchestrator(() => misShortProvider, new MemoryService())
    const shortDecision = await orchestrator.executeGraph(misShortInput, 'SCALPER', '')

    expect(shortDecision.decision).toBe('SELL')
    expect(shortDecision.optionAction).toBe('SELL_EQUITY')
    expect(shortDecision.holdingMode).toBe('MIS')
    expect(shortDecision.stopLoss).toBeGreaterThan(shortDecision.entry)
    expect(shortDecision.targets[0]!).toBeLessThan(shortDecision.entry)
  })

  it('supports US_EQUITIES (Alpaca) market-agnostically with CBOE VIX, MARGIN/CASH short rules, EST horizon, and zero NIFTY/SEBI strings', async () => {
    const scoper = new CashEquityBlackboardScoper()

    const usCashInput = createSampleEquityInput({
      symbol: 'AAPL',
      marketId: 'US_EQUITIES',
      holdingMode: 'CASH',
      vix: { current: 26.0, change: 1.2, sentiment: 'elevated' },
      benchmark: { symbol: 'SPY', trend15m: 'SIDEWAYS', rsi15m: 50, relativeStrength: 0.9 },
    })
    const cashGates = scoper.computePreFlightGates(usCashInput)
    expect(cashGates.isBlocked).toBe(false)
    expect(cashGates.allowedActions).toContain('BUY_EQUITY')
    expect(cashGates.allowedActions).not.toContain('SELL_EQUITY')

    const nonShortableMargin = createSampleEquityInput({
      symbol: 'GME',
      marketId: 'US_EQUITIES',
      holdingMode: 'MARGIN',
      shortable: false,
      vix: { current: 26.0, change: 1.2, sentiment: 'elevated' },
      benchmark: { symbol: 'SPY', trend15m: 'SIDEWAYS', rsi15m: 50, relativeStrength: -1.1 },
    })
    expect(scoper.computePreFlightGates(nonShortableMargin).allowedActions).not.toContain('SELL_EQUITY')

    // Strict intraday benchmark alignment (+/- 0.20% move blocks counter-trend equity entries even when 15m trend label is SIDEWAYS)
    const niftyUpBlocksShort = scoper.computePreFlightGates(
      createSampleEquityInput({ benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', changePct: 0.35 } })
    )
    expect(niftyUpBlocksShort.allowedActions).toContain('BUY_EQUITY')
    expect(niftyUpBlocksShort.allowedActions).not.toContain('SELL_EQUITY')

    const niftyDownBlocksLong = scoper.computePreFlightGates(
      createSampleEquityInput({ benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', changePct: -0.35 } })
    )
    expect(niftyDownBlocksLong.allowedActions).toContain('SELL_EQUITY')
    expect(niftyDownBlocksLong.allowedActions).not.toContain('BUY_EQUITY')

    const niftyFlatPermitsBoth = scoper.computePreFlightGates(
      createSampleEquityInput({ benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', changePct: 0.1 } })
    )
    expect(niftyFlatPermitsBoth.allowedActions).toContain('BUY_EQUITY')
    expect(niftyFlatPermitsBoth.allowedActions).toContain('SELL_EQUITY')

    const capturedPrompts: string[] = []
    let estRunwayMins = -1

    const usProvider: LLMProvider = {
      name: 'mock-us-alpaca',
      chat: async () => '{}',
      chatWithTools: async (messages: LLMMessage[], tools: LLMToolDefinition[]) => {
        const sys = messages[0]?.content || ''
        capturedPrompts.push(sys, messages[1]?.content || '')

        const horizonTool = tools.find((t) => t.name === 'inspectEquitySessionHorizon')
        if (horizonTool) {
          const tagged = (await horizonTool.execute({})) as {
            value: { marketId: string; timeToSquareOffMins: number }
          }
          expect(tagged.value.marketId).toBe('US_EQUITIES')
          estRunwayMins = tagged.value.timeToSquareOffMins
        }

        if (sys.includes('EquityStructureAgent')) {
          return {
            text: JSON.stringify({
              bias: 'BEARISH',
              setup: 'TRUE_BREAKOUT',
              confidence: 86,
              structuralSupport: 215,
              structuralResistance: 224,
              candidateStopLoss: 223,
              candidateTargets: [215, 212],
              citedIndicators: { rsi14: 40, vwap: 221, support: 215, resistance: 224 },
              reason: 'Breakdown below VWAP.',
            }),
            toolCalls: [],
            estimatedInputTokens: 300,
            estimatedOutputTokens: 100,
            stepsUsed: 1,
          }
        }
        if (sys.includes('EquityBenchmarkAgent')) {
          return {
            text: JSON.stringify({
              bias: 'NEUTRAL',
              confidence: 75,
              volatilityRegime: 'ELEVATED',
              benchmarkAligned: true,
              vetoRecommended: false,
              reason: 'SPY sideways, CBOE VIX 26 within US threshold.',
            }),
            toolCalls: [],
            estimatedInputTokens: 250,
            estimatedOutputTokens: 90,
            stepsUsed: 1,
          }
        }
        if (sys.includes('EquityAdversarialCriticAgent')) {
          return {
            text: JSON.stringify({
              verdict: 'APPROVE',
              preMortemFailureScenario: 'Bounce off $215 support.',
              counterEvidence: [],
              regulatoryOrExhaustionRisk: false,
              recommendedConfidenceAdjustment: 0,
              mandatoryConditions: [],
              reason: 'Short permitted in MARGIN account.',
            }),
            toolCalls: [],
            estimatedInputTokens: 350,
            estimatedOutputTokens: 100,
            stepsUsed: 1,
          }
        }
        return {
          text: JSON.stringify({
            decision: 'SELL',
            setup: 'TRUE_BREAKOUT',
            macroTrend: 'downtrend',
            instrument: 'EQUITY',
            optionAction: 'SELL_EQUITY',
            strike: null,
            reason: 'US equity margin short approved.',
            confidence: 85,
            entry: 220,
            stopLoss: 223,
            targets: [215, 212],
            riskRewardRatio: 1.67,
          }),
          toolCalls: [],
          estimatedInputTokens: 400,
          estimatedOutputTokens: 120,
          stepsUsed: 1,
        }
      },
    }

    const usMarginShort = createSampleEquityInput({
      symbol: 'TSLA',
      marketId: 'US_EQUITIES',
      holdingMode: 'MARGIN',
      shortable: true,
      time: '15:00:00',
      tf1h: {
        timeframe: '1h',
        price: 220,
        vwap: 222,
        vwapZScore: -0.9,
        rsi: 41,
        support: 215,
        resistance: 226,
        atr14: 3.2,
        trend: 'downtrend',
      },
      tf15m: {
        timeframe: '15m',
        price: 220,
        vwap: 221,
        vwapZScore: -1.1,
        rsi: 40,
        support: 215,
        resistance: 224,
        atr14: 2.1,
        trend: 'downtrend',
      },
      tf5m: {
        timeframe: '5m',
        price: 220,
        vwap: 220.8,
        vwapZScore: -0.8,
        rsi: 38,
        support: 218,
        resistance: 222,
        atr14: 1.1,
        trend: 'downtrend',
      },
      vix: { current: 26.0, change: 1.2, sentiment: 'elevated' },
      benchmark: { symbol: 'SPY', trend15m: 'SIDEWAYS', rsi15m: 50, relativeStrength: -1.3 },
    })

    const orchestrator = new CashEquityMASOrchestrator(() => usProvider, new MemoryService())
    const decision = await orchestrator.executeGraph(usMarginShort, 'SCALPER', '')

    expect(estRunwayMins).toBe(45) // 15:45 EST square-off - 15:00 = 45 mins
    expect(decision.decision).toBe('SELL')
    expect(decision.optionAction).toBe('SELL_EQUITY')
    expect(capturedPrompts.some((p) => p.includes('US Equities'))).toBe(true)
    expect(capturedPrompts.some((p) => p.includes('USD'))).toBe(true)
    expect(capturedPrompts.some((p) => p.includes('SPY'))).toBe(true)
    expect(capturedPrompts.some((p) => p.includes('NIFTY') || p.includes('SEBI'))).toBe(false)
  })

  it('EquityPositionGuardianAgent enforces VWAP breakeven lock for both Long and Short positions + 5m incubation', async () => {
    const guardian = new EquityPositionGuardianAgent()
    let capturedTools: string[] = []

    const mockProvider: LLMProvider = {
      name: 'mock-equity-guardian',
      chat: async () => '{}',
      chatWithTools: async (_messages: LLMMessage[], tools: LLMToolDefinition[]) => {
        capturedTools = tools.map((t) => t.name)
        return {
          text: JSON.stringify({
            decision: 'HOLD',
            newStopLoss: null,
            riskRewardRatio: 1.5,
            trailingStyle: 'LOOSE',
            cleanSlateCounterfactual: 'HOLD_ONLY',
            confidence: 70,
            reason: 'Holding equity position.',
          }),
          toolCalls: [],
          estimatedInputTokens: 250,
          estimatedOutputTokens: 90,
          stepsUsed: 1,
        }
      },
    }

    const shortReclaimedVwap = await guardian.evaluateOpenPosition(
      {
        openPosition: {
          symbol: 'TSLA',
          side: 'SELL',
          entryPrice: 225,
          currentPrice: 223,
          timestamp: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          t1Hit: true,
        },
        marketData: { price: 223, vwap: 222, rsi: 48, trend: 'sideways' },
      },
      'SCALPER',
      mockProvider,
      'No memory',
      'US_EQUITIES'
    )
    expect(capturedTools).toEqual(['inspectOpenEquityPositionMetrics'])
    expect(shortReclaimedVwap.decision).toBe('UPDATE_SL')

    const longLostVwap = await guardian.evaluateOpenPosition(
      {
        openPosition: {
          symbol: 'TATAELXSI',
          side: 'BUY',
          entryPrice: 7200,
          currentPrice: 7270,
          timestamp: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          t1Hit: true,
        },
        marketData: { price: 7270, vwap: 7280, rsi: 51, trend: 'sideways' },
      },
      'SCALPER',
      mockProvider,
      'No memory',
      'NSE'
    )
    expect(longLostVwap.decision).toBe('UPDATE_SL')
  })

  it('CashEquityAnalysisService.analyzeMarketCandidate runs broker-agnostically for US Alpaca without Kite', async () => {
    const mockProvider: LLMProvider = {
      name: 'mock-alpaca-service',
      chat: async () => '{}',
      chatWithTools: async (messages: LLMMessage[]) => {
        const sys = messages[0]?.content || ''
        if (sys.includes('EquityStructureAgent')) {
          return {
            text: JSON.stringify({
              bias: 'BULLISH',
              setup: 'TRUE_BREAKOUT',
              confidence: 86,
              structuralSupport: 184,
              structuralResistance: 190,
              candidateStopLoss: 184,
              candidateTargets: [190, 193],
              reason: 'Clean US breakout.',
            }),
            toolCalls: [],
            estimatedInputTokens: 300,
            estimatedOutputTokens: 100,
            stepsUsed: 1,
          }
        }
        if (sys.includes('EquityBenchmarkAgent')) {
          return {
            text: JSON.stringify({
              bias: 'BULLISH',
              confidence: 82,
              volatilityRegime: 'CALM',
              benchmarkAligned: true,
              vetoRecommended: false,
              reason: 'SPY bullish.',
            }),
            toolCalls: [],
            estimatedInputTokens: 250,
            estimatedOutputTokens: 90,
            stepsUsed: 1,
          }
        }
        return {
          text: JSON.stringify({
            decision: 'BUY',
            setup: 'TRUE_BREAKOUT',
            macroTrend: 'uptrend',
            instrument: 'EQUITY',
            optionAction: 'BUY_EQUITY',
            strike: null,
            reason: 'AAPL breakout aligned with SPY.',
            confidence: 86,
            entry: 187,
            stopLoss: 184,
            targets: [190, 193],
            riskRewardRatio: 1.5,
          }),
          toolCalls: [],
          estimatedInputTokens: 350,
          estimatedOutputTokens: 110,
          stepsUsed: 1,
        }
      },
    }

    const llmService = new LLMService(() => mockProvider, new MemoryService())
    const service = new CashEquityAnalysisService(llmService)

    const result = await service.analyzeMarketCandidate({
      symbol: 'AAPL',
      marketId: 'US_EQUITIES',
      stockCandles: {
        candles1d: buildCandles(175, 25, 0.5),
        candles1h: buildCandles(180, 20, 0.35),
        candles15m: buildCandles(183, 20, 0.2),
        candles5m: buildCandles(185, 20, 0.1),
      },
      benchmarkCandles: {
        candles1d: buildCandles(540, 25, 0.4),
        candles1h: buildCandles(545, 20, 0.3),
        candles15m: buildCandles(548, 20, 0.2),
        candles5m: buildCandles(550, 20, 0.1),
      },
      benchmarkSymbol: 'SPY',
      volatility: { current: 16.5, change: -0.3, sentiment: 'normal' },
      microstructure: { volumeSurgeRatio: 2.8, obi: 0.35, changePct: 1.6 },
      holdingMode: 'MARGIN',
    })

    expect(result.assetClass).toBe('EQUITY')
    expect(result.decision.symbol).toBe('AAPL')
    expect(result.decision.decision).toBe('BUY')
    expect(result.decision.action).toBe('BUY_EQUITY')
    expect(result.decision.strike).toBeNull()
  })
})
