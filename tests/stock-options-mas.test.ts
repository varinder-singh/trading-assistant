import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LLMService } from '../src/ai/llm.js'
import { MemoryService } from '../src/ai/memory.js'
import type { AISuccessResponse, LLMMessage, LLMProvider, LLMToolDefinition } from '../src/ai/types.js'
import { AtomicBudgetLedger, MessageBusValidator, RunDeadline } from '../src/ai/mas/core/contracts.js'
import { assertDisjointToolGrants } from '../src/ai/mas/core/mediator.js'
import { CASH_EQUITY_TOOL_GRANTS } from '../src/ai/mas/cash-equity/types.js'
import { INDEX_OPTIONS_TOOL_GRANTS } from '../src/ai/mas/index-options/types.js'
import { StockOptionBenchmarkAgent, StockOptionPositionGuardianAgent } from '../src/ai/mas/stock-options/agents.js'
import { StockOptionsBlackboardScoper, StockOptionsVerifier } from '../src/ai/mas/stock-options/blackboard.js'
import { StockOptionsMASOrchestrator } from '../src/ai/mas/stock-options/orchestrator.js'
import { sanitizeStockOptionsDecision } from '../src/ai/mas/stock-options/sanitizer.js'
import { StockOptionsMathValidator, StockOptionsToolRegistry } from '../src/ai/mas/stock-options/tools.js'
import { STOCK_OPTIONS_TOOL_GRANTS, type StockOptionsBlackboard } from '../src/ai/mas/stock-options/types.js'
import { CashEquityAnalysisService } from '../src/analysis/cash-equity-analysis.js'
import { EquityAnalysisService } from '../src/analysis/equity-analysis.js'
import { StockOptionsAnalysisService, hasAffordableLiquidOptionStrike } from '../src/analysis/stock-options-analysis.js'
import { clearInstrumentCache } from '../src/data/instrument-classifier.js'
import type { Candle } from '../src/types/analysis.js'

function createSampleStockOptionInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    symbol: 'RELIANCE',
    marketId: 'NSE',
    mode: 'intraday',
    time: '10:30:00',
    daysToExpiry: 12,
    lotSize: 250,
    maxOptionRiskPerTrade: 2000,
    optionStopLossPct: 0.2,
    isInFnoBan: false,
    tf1h: {
      timeframe: '1h',
      price: 2900,
      vwap: 2880,
      vwapPosition: 'above',
      vwapZScore: 1.0,
      rsi: 58,
      support: 2850,
      resistance: 2960,
      atr14: 28,
      trend: 'uptrend',
    },
    tf30m: {
      timeframe: '30m',
      price: 2900,
      vwap: 2885,
      vwapPosition: 'above',
      vwapZScore: 1.1,
      rsi: 60,
      support: 2865,
      resistance: 2950,
      atr14: 20,
      trend: 'uptrend',
    },
    tf15m: {
      timeframe: '15m',
      price: 2900,
      vwap: 2888,
      vwapPosition: 'above',
      vwapZScore: 1.2,
      rsi: 62,
      support: 2875,
      resistance: 2945,
      atr14: 14,
      trend: 'uptrend',
      swings: [
        { type: 'LOW', price: 2870, timestamp: '2026-12-01T09:30:00Z' },
        { type: 'HIGH', price: 2905, timestamp: '2026-12-01T10:15:00Z' },
      ],
    },
    tf5m: {
      timeframe: '5m',
      price: 2900,
      vwap: 2892,
      vwapPosition: 'above',
      vwapZScore: 0.9,
      rsi: 61,
      support: 2888,
      resistance: 2918,
      atr14: 8,
      trend: 'uptrend',
    },
    microstructure: {
      atp: 2888,
      changePct: 1.45,
      volumeSurgeRatio: 2.8,
      obi: 0.38,
      minuteBuckets: [1100, 1400, 1800, 2400, 3200],
      dayHigh: 2908,
      dayLow: 2852,
    },
    vix: { current: 14.2, change: -0.3, sentiment: 'calm' },
    benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', rsi15m: 52, relativeStrength: 1.25 },
    stockOptionChain: {
      spotPrice: 2900,
      atmStrike: 2900,
      lotSize: 250,
      daysToExpiry: 12,
      pcr: 1.18,
      marketFlow: 'SHORT_COVERING',
      supportWall: 2860,
      resistanceWall: 2960,
      ivRank: 42,
      rows: [
        {
          strike: 2900,
          type: 'CE',
          symbol: 'RELIANCE26DEC2900CE',
          ltp: 32,
          bid: 31.8,
          ask: 32.2,
          volume: 12000,
          oi: 450000,
          intervalOi: -35000,
          buildup: 'Short Covering',
          delta: 0.52,
          gamma: 0.01,
          theta: -3.2,
          iv: 21,
        },
        {
          strike: 2900,
          type: 'PE',
          symbol: 'RELIANCE26DEC2900PE',
          ltp: 28,
          bid: 27.6,
          ask: 28.1,
          volume: 9800,
          oi: 510000,
          intervalOi: 40000,
          buildup: 'Long Buildup',
          delta: -0.48,
          gamma: 0.01,
          theta: -3.0,
          iv: 21.5,
        },
      ],
    },
    ...overrides,
  }
}

function buildCandles(base: number, count: number, step: number): Candle[] {
  const nowSec = Math.floor(Date.now() / 1000)
  let price = base
  return Array.from({ length: count }, (_, idx) => {
    const delta = idx % 2 === 1 ? -step * 0.65 : step
    price = Number((price + delta).toFixed(2))
    return {
      time: nowSec - (count - idx) * 60,
      open: Number((price - delta * 0.4).toFixed(2)),
      high: Number((price + Math.abs(step) * 0.8 + 0.5).toFixed(2)),
      low: Number((price - Math.abs(step) * 0.8 - 0.5).toFixed(2)),
      close: price,
      volume: 15000 + idx * 500,
    }
  })
}

function createBlackboardFixture(overrides: Record<string, unknown> = {}): StockOptionsBlackboard {
  const scoper = new StockOptionsBlackboardScoper()
  const raw = createSampleStockOptionInput(overrides)
  return {
    runId: 'test_run',
    claimVersion: 1,
    symbol: String(raw.symbol || 'RELIANCE'),
    userId: 'user_1',
    marketId: (raw.marketId as 'NSE' | 'US_EQUITIES') || 'NSE',
    marketName: 'National Stock Exchange of India',
    currency: raw.marketId === 'US_EQUITIES' ? 'USD' : 'INR',
    timezone: raw.marketId === 'US_EQUITIES' ? 'America/New_York' : 'Asia/Kolkata',
    startedAtMs: Date.now(),
    deadlineMs: 25000,
    policy: scoper['policy'],
    taskContract: {
      contractId: 'tc_1',
      objective: 'Test',
      constraints: [],
      successCriteria: [],
      escalationTrigger: 'Test',
    },
    preFlightGates: scoper.computePreFlightGates(raw),
    structureSlice: scoper.buildStructureSlice(raw),
    chainSlice: scoper.buildChainSlice(raw),
    benchmarkSlice: scoper.buildBenchmarkSlice(raw),
    rawSwingPoints15m: [],
    memoryContextTagged: {
      value: 'No memory',
      trustLabel: 'UNTRUSTED_MEMORY',
      source: 'test',
      sanitizedAtMs: Date.now(),
    },
    lifecycleState: 'succeeded',
    activeAgent: 'SCALPER',
    mathValidationErrors: [],
    repairAttempts: 0,
    traceSpans: [],
  }
}

describe('Phase 3: Isolated Stock F&O Options MAS & Pre-Routing', () => {
  beforeEach(() => {
    clearInstrumentCache()
  })

  it('enforces non-empty, 100% mutually exclusive tools across all 7 Stock Options agents and zero overlap with Index or Cash Equity', () => {
    expect(() => assertDisjointToolGrants(STOCK_OPTIONS_TOOL_GRANTS)).not.toThrow()
    expect(Object.keys(STOCK_OPTIONS_TOOL_GRANTS)).toHaveLength(7)

    const stockOptTools = new Set(Object.values(STOCK_OPTIONS_TOOL_GRANTS).flat())
    const indexOptTools = new Set(Object.values(INDEX_OPTIONS_TOOL_GRANTS).flat())
    const cashEquityTools = new Set(Object.values(CASH_EQUITY_TOOL_GRANTS).flat())

    for (const tool of stockOptTools) {
      expect(indexOptTools.has(tool)).toBe(false)
      expect(cashEquityTools.has(tool)).toBe(false)
    }
  })

  it('computes Pre-Flight Gates for SEBI 4-day settlement, F&O ban, NSE/US VIX circuit breakers, benchmark alignment, and RSI bounds', () => {
    const scoper = new StockOptionsBlackboardScoper()

    const settlementBlocked = scoper.computePreFlightGates(createSampleStockOptionInput({ daysToExpiry: 3 }))
    expect(settlementBlocked.isBlocked).toBe(true)
    expect(settlementBlocked.blockReasons.some((r) => r.includes('physical-settlement'))).toBe(true)

    const usNearExpiryAllowed = scoper.computePreFlightGates(
      createSampleStockOptionInput({ marketId: 'US_EQUITIES', symbol: 'NVDA', daysToExpiry: 3 })
    )
    expect(usNearExpiryAllowed.isBlocked).toBe(false)

    const banBlocked = scoper.computePreFlightGates(createSampleStockOptionInput({ isInFnoBan: true }))
    expect(banBlocked.isBlocked).toBe(true)
    expect(banBlocked.blockReasons.some((r) => r.includes('F&O Ban'))).toBe(true)

    const nseVixBlocked = scoper.computePreFlightGates(createSampleStockOptionInput({ vix: { current: 28.1 } }))
    expect(nseVixBlocked.isBlocked).toBe(true)

    const usVixCalmAt29 = scoper.computePreFlightGates(
      createSampleStockOptionInput({ marketId: 'US_EQUITIES', symbol: 'NVDA', vix: { current: 29 }, daysToExpiry: 7 })
    )
    expect(usVixCalmAt29.isBlocked).toBe(false)

    const usVixBlocked = scoper.computePreFlightGates(
      createSampleStockOptionInput({ marketId: 'US_EQUITIES', symbol: 'NVDA', vix: { current: 35.2 }, daysToExpiry: 7 })
    )
    expect(usVixBlocked.isBlocked).toBe(true)

    const bullBenchBlocksPut = scoper.computePreFlightGates(
      createSampleStockOptionInput({ benchmark: { symbol: 'NIFTY', trend15m: 'BULLISH' } })
    )
    expect(bullBenchBlocksPut.allowedActions).not.toContain('BUY_PE')
    expect(bullBenchBlocksPut.allowedActions).toContain('BUY_CE')
    expect(bullBenchBlocksPut.callGate).toEqual({ permitted: true, reason: null })
    expect(bullBenchBlocksPut.putGate.permitted).toBe(false)

    const bearBenchBlocksCall = scoper.computePreFlightGates(
      createSampleStockOptionInput({ benchmark: { symbol: 'NIFTY', trend15m: 'BEARISH' } })
    )
    expect(bearBenchBlocksCall.allowedActions).not.toContain('BUY_CE')
    expect(bearBenchBlocksCall.allowedActions).toContain('BUY_PE')
    expect(bearBenchBlocksCall.callGate.permitted).toBe(false)
    expect(bearBenchBlocksCall.putGate).toEqual({ permitted: true, reason: null })

    const overboughtCall = scoper.computePreFlightGates(
      createSampleStockOptionInput({ tf15m: { price: 2900, rsi: 68 } })
    )
    expect(overboughtCall.allowedActions).not.toContain('BUY_CE')

    const oversoldPut = scoper.computePreFlightGates(createSampleStockOptionInput({ tf15m: { price: 2900, rsi: 32 } }))
    expect(oversoldPut.allowedActions).not.toContain('BUY_PE')

    const healthySetup = scoper.computePreFlightGates(createSampleStockOptionInput({ tf15m: { price: 2900, rsi: 58 } }))
    expect(healthySetup.allowedActions).toContain('BUY_CE')
    expect(healthySetup.allowedActions).toContain('BUY_PE')
  })

  it('StockOptionsMathValidator and sanitizeStockOptionsDecision enforce action exclusivity, spread <= 12%, 1-lot risk cap, and R:R math', () => {
    const validator = new StockOptionsMathValidator()
    const bb = createBlackboardFixture()

    const eqActionAttempt: AISuccessResponse = {
      decision: 'SELL',
      setup: 'TRUE_BREAKOUT',
      macroTrend: 'BEARISH',
      instrument: 'EQUITY',
      optionAction: 'SELL_EQUITY',
      strike: null,
      reason: 'Illegally attempting cash short inside stock options',
      confidence: 88,
      entry: 2900,
      stopLoss: 2930,
      targets: [2840],
      riskRewardRatio: 2.0,
    }
    const sanitizedEq = sanitizeStockOptionsDecision(eqActionAttempt, bb)
    expect(sanitizedEq.decision).toBe('NO_TRADE')
    expect(sanitizedEq.optionAction).toBe('NONE')

    const mathEqValidation = validator.validateCandidatePlan(eqActionAttempt, bb)
    expect(mathEqValidation.valid).toBe(false)
    expect(mathEqValidation.isHardRiskVeto).toBe(true)

    const lowConfAttempt: AISuccessResponse = {
      ...eqActionAttempt,
      decision: 'BUY',
      instrument: 'OPTIONS',
      optionAction: 'BUY_CE',
      strike: 2900,
      confidence: 70,
      stopLoss: 2875,
      targets: [2945],
    }
    expect(validator.validateCandidatePlan(lowConfAttempt, bb).valid).toBe(false)

    // Wide spread & high 1-lot risk check
    const illiquidBb = createBlackboardFixture({
      lotSize: 500,
      maxOptionRiskPerTrade: 2000,
      stockOptionChain: {
        spotPrice: 2900,
        atmStrike: 2900,
        lotSize: 500,
        daysToExpiry: 12,
        rows: [
          {
            strike: 2900,
            type: 'CE',
            symbol: 'RELIANCE26DEC2900CE',
            ltp: 40, // 1-lot risk = 500 * 40 * 0.2 = 4000 > 2000
            bid: 30,
            ask: 40, // 25% spread > 12%
          },
        ],
      },
    })
    const validShapeCandidate: AISuccessResponse = {
      decision: 'BUY',
      setup: 'TRUE_BREAKOUT',
      macroTrend: 'BULLISH',
      instrument: 'OPTIONS',
      optionAction: 'BUY_CE',
      strike: 2900,
      reason: 'Call breakout',
      confidence: 85,
      entry: 2900,
      stopLoss: 2875,
      targets: [2945],
      riskRewardRatio: 1.8,
    }
    const riskCheck = validator.validateCandidatePlan(validShapeCandidate, illiquidBb)
    expect(riskCheck.valid).toBe(false)
    expect(riskCheck.errors.some((e) => e.includes('ILLIQUID_SPREAD'))).toBe(true)
    expect(riskCheck.errors.some((e) => e.includes('LOT_RISK_EXCEEDED'))).toBe(true)

    // Without an explicit user maxOptionRiskPerTrade, a ₹6,000 1-lot monthly option is NOT killed by a hardcoded ₹2,000 cap
    const uncappedUserBb = createBlackboardFixture({
      lotSize: 500,
      maxOptionRiskPerTrade: undefined,
      stockOptionChain: {
        spotPrice: 2900,
        atmStrike: 2900,
        lotSize: 500,
        daysToExpiry: 25,
        rows: [
          {
            strike: 2900,
            type: 'CE',
            symbol: 'RELIANCE26DEC2900CE',
            ltp: 60, // 1-lot risk = 500 * 60 * 0.2 = 6000
            bid: 59.5,
            ask: 60.2, // Tight spread
          },
        ],
      },
    })
    expect(uncappedUserBb.chainSlice.maxOptionRiskPerTrade).toBeNull()
    expect(validator.validateCandidatePlan(validShapeCandidate, uncappedUserBb).valid).toBe(true)

    expect(validator.validateCandidatePlan(validShapeCandidate, bb).valid).toBe(true)
  })

  it('StockOptionsMASOrchestrator executes disjoint tool loops for all specialists + Council on conflict + returns BUY_CE for NSE and BUY_PE for US Alpaca', async () => {
    const calledToolsByAgent = new Map<string, string[]>()

    const makeMockProvider = (market: 'NSE' | 'US'): LLMProvider => ({
      name: `mock-${market}`,
      chat: async () => '{}',
      chatWithTools: async (messages: LLMMessage[], tools: LLMToolDefinition[]) => {
        const sys = messages[0]?.content || ''
        const invoked: string[] = []
        for (const tool of tools) {
          invoked.push(tool.name)
          await tool.execute({
            limit: 4,
            strike: market === 'NSE' ? 2900 : 120,
            optionType: market === 'NSE' ? 'CE' : 'PE',
            proposedAction: market === 'NSE' ? 'BUY_CE' : 'BUY_PE',
            decision: 'BUY',
            optionAction: market === 'NSE' ? 'BUY_CE' : 'BUY_PE',
            setup: 'TRUE_BREAKOUT',
            confidence: 85,
            entry: market === 'NSE' ? 2900 : 120,
            stopLoss: market === 'NSE' ? 2875 : 122,
            firstTarget: market === 'NSE' ? 2945 : 116,
          })
        }

        if (sys.includes('StockOptionStructureAgent')) {
          calledToolsByAgent.set('StockOptionStructureAgent', invoked)
          return {
            text: JSON.stringify({
              bias: market === 'NSE' ? 'BULLISH' : 'BEARISH',
              setup: 'TRUE_BREAKOUT',
              confidence: 86,
              structuralSupport: market === 'NSE' ? 2875 : 116,
              structuralResistance: market === 'NSE' ? 2945 : 122,
              candidateStopLoss: market === 'NSE' ? 2875 : 122,
              candidateTargets: [market === 'NSE' ? 2945 : 116],
              reason: 'Strong structural tape momentum.',
            }),
            toolCalls: invoked.map((toolName) => ({ toolName, args: {}, result: {}, durationMs: 1 })),
            estimatedInputTokens: 300,
            estimatedOutputTokens: 90,
            stepsUsed: 2,
          }
        }

        if (sys.includes('StockOptionChainAgent')) {
          calledToolsByAgent.set('StockOptionChainAgent', invoked)
          return {
            text: JSON.stringify({
              bias: market === 'NSE' ? 'BULLISH' : 'BEARISH',
              confidence: 82,
              dominantFlow: market === 'NSE' ? 'SHORT_COVERING' : 'PUT_LONG_BUILDUP',
              recommendedStrike: market === 'NSE' ? 2900 : 120,
              recommendedOptionAction: market === 'NSE' ? 'BUY_CE' : 'BUY_PE',
              liquidityVerdict: 'LIQUID',
              ivCrushRisk: 'LOW',
              lotRiskApproved: true,
              keySignals: ['Tight spread', 'Risk within cap'],
              reason: 'Option chain confirms directional liquidity.',
            }),
            toolCalls: invoked.map((toolName) => ({ toolName, args: {}, result: {}, durationMs: 1 })),
            estimatedInputTokens: 280,
            estimatedOutputTokens: 85,
            stepsUsed: 2,
          }
        }

        if (sys.includes('StockOptionBenchmarkAgent')) {
          calledToolsByAgent.set('StockOptionBenchmarkAgent', invoked)
          // Deliberately introduce mild disagreement for NSE so Dialectic Council runs active tool loop
          const bias = market === 'NSE' ? 'BEARISH' : 'BEARISH'
          return {
            text: JSON.stringify({
              bias,
              confidence: market === 'NSE' ? 55 : 80,
              volatilityRegime: 'CALM',
              benchmarkAligned: market === 'US',
              vetoRecommended: false,
              reason: 'Benchmark check completed.',
            }),
            toolCalls: invoked.map((toolName) => ({ toolName, args: {}, result: {}, durationMs: 1 })),
            estimatedInputTokens: 220,
            estimatedOutputTokens: 70,
            stepsUsed: 2,
          }
        }

        if (sys.includes('StockOptionAdversarialCriticAgent')) {
          calledToolsByAgent.set('StockOptionAdversarialCriticAgent', invoked)
          return {
            text: JSON.stringify({
              verdict: market === 'NSE' ? 'CHALLENGE_REDUCE_SIZE' : 'APPROVE',
              preMortemFailureScenario: 'Sudden benchmark fade',
              counterEvidence: market === 'NSE' ? ['Mild benchmark divergence'] : [],
              settlementOrSlippageRisk: false,
              recommendedConfidenceAdjustment: -2,
              mandatoryConditions: ['Respect VWAP invalidation'],
              reason: 'Controlled slippage and ample DTE.',
            }),
            toolCalls: invoked.map((toolName) => ({ toolName, args: {}, result: {}, durationMs: 1 })),
            estimatedInputTokens: 240,
            estimatedOutputTokens: 80,
            stepsUsed: 2,
          }
        }

        if (sys.includes('StockOptionDialecticCouncilAgent')) {
          calledToolsByAgent.set('StockOptionDialecticCouncilAgent', invoked)
          return {
            text: JSON.stringify({
              consensusReached: true,
              consensusBias: 'BULLISH',
              consensusOptionAction: 'BUY_CE',
              confidence: 83,
              resolutionRationale: 'Structure and Option Chain short-covering outweigh mild benchmark hesitation.',
              executionDirectives: { mandatoryConditions: ['Respect VWAP invalidation'] },
              speeches: [
                {
                  agentName: 'Council Moderator',
                  role: 'SYNTHESIS',
                  thesis: 'Approve BUY_CE at 2900 strike.',
                  citedEvidence: ['Tight spread', '2.8x volume surge'],
                  recommendedAction: 'BUY_CE',
                },
              ],
            }),
            toolCalls: invoked.map((toolName) => ({ toolName, args: {}, result: {}, durationMs: 1 })),
            estimatedInputTokens: 260,
            estimatedOutputTokens: 90,
            stepsUsed: 2,
          }
        }

        calledToolsByAgent.set('StockOptionConsensusJudgeAgent', invoked)
        return {
          text: JSON.stringify({
            decision: 'BUY',
            setup: 'TRUE_BREAKOUT',
            macroTrend: market === 'NSE' ? 'BULLISH' : 'BEARISH',
            instrument: 'OPTIONS',
            optionAction: market === 'NSE' ? 'BUY_CE' : 'BUY_PE',
            strike: market === 'NSE' ? 2900 : 120,
            reason: `Validated ${market} stock option entry.`,
            confidence: 84,
            entry: market === 'NSE' ? 2900 : 120,
            stopLoss: market === 'NSE' ? 2875 : 122,
            targets: [market === 'NSE' ? 2945 : 116],
            riskRewardRatio: 1.8,
          }),
          toolCalls: invoked.map((toolName) => ({ toolName, args: {}, result: {}, durationMs: 1 })),
          estimatedInputTokens: 320,
          estimatedOutputTokens: 100,
          stepsUsed: 2,
        }
      },
    })

    const nseOrchestrator = new StockOptionsMASOrchestrator(() => makeMockProvider('NSE'), new MemoryService())
    const nseResult = await nseOrchestrator.executeGraph(createSampleStockOptionInput(), 'SCALPER', 'user_nse')

    expect(nseResult.decision).toBe('BUY')
    expect(nseResult.optionAction).toBe('BUY_CE')
    expect(nseResult.strike).toBe(2900)
    expect(nseResult.instrument).toBe('OPTIONS')
    expect(calledToolsByAgent.get('StockOptionStructureAgent')).toEqual([
      'inspectStockOptionSwingsAndVwap',
      'inspectStockOptionWaveConfluence',
      'inspectStockOptionMicrostructure',
      'inspectStockOptionSessionHorizon',
    ])
    expect(calledToolsByAgent.get('StockOptionChainAgent')).toEqual([
      'inspectStockOptionChainLiquidity',
      'simulateStockOptionLotRiskAndPayoff',
      'evaluateStockOptionWaveSuitability',
      'inspectPhysicalSettlementAndExpiry',
    ])
    expect(calledToolsByAgent.get('StockOptionBenchmarkAgent')).toEqual([
      'inspectStockOptionBenchmarkStrength',
      'inspectStockOptionVolatilityRegime',
    ])
    expect(calledToolsByAgent.get('StockOptionAdversarialCriticAgent')).toEqual([
      'queryStockOptionRegimeFailures',
      'verifyStockOptionSlippageAndSettlement',
      'auditStockOptionWaveGuardrails',
    ])
    expect(calledToolsByAgent.get('StockOptionDialecticCouncilAgent')).toEqual(['auditStockOptionSpecialistAlignment'])
    expect(calledToolsByAgent.get('StockOptionConsensusJudgeAgent')).toEqual(['verifyFinalStockOptionTradePlan'])

    const usOrchestrator = new StockOptionsMASOrchestrator(() => makeMockProvider('US'), new MemoryService())
    const usResult = await usOrchestrator.executeGraph(
      createSampleStockOptionInput({
        symbol: 'NVDA',
        marketId: 'US_EQUITIES',
        daysToExpiry: 10,
        lotSize: 100,
        maxOptionRiskPerTrade: 500,
        tf15m: { timeframe: '15m', price: 120, vwap: 121.5, rsi: 40, trend: 'downtrend' },
        tf5m: { timeframe: '5m', price: 120, vwap: 120.8, rsi: 38, trend: 'downtrend' },
        benchmark: { symbol: 'SPY', trend15m: 'BEARISH', rsi15m: 42, relativeStrength: -1.1 },
        stockOptionChain: {
          spotPrice: 120,
          atmStrike: 120,
          lotSize: 100,
          daysToExpiry: 10,
          rows: [
            {
              strike: 120,
              type: 'PE',
              symbol: 'NVDA261212P00120000',
              ltp: 2.0,
              bid: 1.95,
              ask: 2.05,
              volume: 5000,
              oi: 40000,
            },
          ],
        },
      }),
      'SCALPER',
      'user_us'
    )
    expect(usResult.decision).toBe('BUY')
    expect(usResult.optionAction).toBe('BUY_PE')
    expect(usResult.strike).toBe(120)
  })

  it('StockOptionPositionGuardianAgent invokes its exclusive tool and enforces deterministic EXIT inside SEBI physical settlement window', async () => {
    const guardian = new StockOptionPositionGuardianAgent()
    const calledTools: string[] = []
    const mockProvider: LLMProvider = {
      name: 'mock-guardian',
      chat: async () => '{}',
      chatWithTools: async (_messages, tools) => {
        for (const tool of tools) {
          calledTools.push(tool.name)
          await tool.execute({})
        }
        return {
          text: JSON.stringify({
            decision: 'HOLD',
            newStopLoss: null,
            riskRewardRatio: 1.8,
            trailingStyle: 'LOOSE',
            cleanSlateCounterfactual: 'HOLD_ONLY',
            confidence: 80,
            reason: 'Position holding steady.',
          }),
          toolCalls: tools.map((t) => ({ toolName: t.name, args: {}, result: {}, durationMs: 1 })),
          estimatedInputTokens: 150,
          estimatedOutputTokens: 60,
          stepsUsed: 2,
        }
      },
    }

    const report = await guardian.evaluateOpenPosition(
      {
        openPosition: {
          symbol: 'RELIANCE26DEC2900CE',
          entryPrice: 32,
          currentPrice: 38,
          stopLoss: 25.6,
          daysToExpiry: 3, // Inside SEBI 4-day settlement cutoff
        },
        marketData: { tf15m: { price: 2920, vwap: 2895, trend: 'uptrend' } },
      },
      'SCALPER',
      mockProvider,
      'No memory',
      'NSE'
    )

    expect(calledTools).toEqual(['inspectOpenStockOptionPositionMetrics'])
    expect(report.decision).toBe('EXIT')
    expect(report.cleanSlateCounterfactual).toBe('THESIS_BROKEN')
    expect(report.reason).toContain('SEBI physical settlement cutoff')
  })

  it('EquityAnalysisService upfront pre-routing isolates Cash Equity, near-expiry F&O pre-routing, and eligible Stock Options without calling legacy analyzeWithEnsemble', async () => {
    const expiryIn2Days = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
    const expiryIn12Days = new Date(Date.now() + 12 * 24 * 60 * 60 * 1000)

    const mockKc = {
      getInstruments: vi.fn().mockImplementation(async (segment: 'NSE' | 'NFO') => {
        if (segment === 'NFO') {
          return [
            {
              name: 'NEAREXP',
              segment: 'NFO-OPT',
              instrument_type: 'CE',
              strike: 500,
              lot_size: 100,
              expiry: expiryIn2Days,
            },
            {
              name: 'FAREXP',
              segment: 'NFO-OPT',
              instrument_type: 'CE',
              strike: 1000,
              lot_size: 200,
              expiry: expiryIn12Days,
            },
          ]
        }
        return [
          { tradingsymbol: 'NONFNO', name: 'NONFNO', instrument_token: 101 },
          { tradingsymbol: 'NEAREXP', name: 'NEAREXP', instrument_token: 102 },
          { tradingsymbol: 'FAREXP', name: 'FAREXP', instrument_token: 103 },
        ]
      }),
    } as never

    const mockLlm = new LLMService()
    const ensembleSpy = vi.spyOn(mockLlm, 'analyzeWithEnsemble')

    const mockCashService = new CashEquityAnalysisService(mockLlm)
    const cashSpy = vi.spyOn(mockCashService, 'analyzeNseCandidate').mockResolvedValue({
      assetClass: 'EQUITY',
      decision: {
        symbol: 'CASH_MOCK',
        decision: 'BUY',
        action: 'BUY_EQUITY',
        strike: null,
        entryPrice: 100,
        stopLoss: 98,
        targets: [104],
        riskRewardRatio: 2.0,
        confidence: 85,
        holdingMode: 'MIS',
        reason: 'Routed to isolated Cash Equity MAS.',
      },
    })

    const mockStockOptService = new StockOptionsAnalysisService(mockLlm)
    const stockOptSpy = vi.spyOn(mockStockOptService, 'analyzeNseCandidate').mockResolvedValue({
      assetClass: 'STOCK_OPTION',
      decision: {
        symbol: 'FAREXP',
        decision: 'BUY',
        action: 'BUY_CE',
        strike: 1000,
        entryPrice: 1000,
        stopLoss: 988,
        targets: [1024],
        riskRewardRatio: 2.0,
        confidence: 86,
        holdingMode: 'MIS',
        reason: 'Routed to isolated Stock Options MAS.',
      },
      optionDetails: {
        symbol: 'FAREXP26DEC1000CE',
        token: 99901,
        expiry: expiryIn12Days,
        lotSize: 200,
      },
    })

    const service = new EquityAnalysisService(undefined, mockLlm, mockCashService, mockStockOptService)

    // 1. Non-F&O stock -> Cash Equity MAS
    const nonFnoRes = await service.analyzeCandidate(mockKc, 'NONFNO')
    expect(nonFnoRes.assetClass).toBe('EQUITY')
    expect(cashSpy).toHaveBeenCalledTimes(1)
    expect(stockOptSpy).not.toHaveBeenCalled()

    // 2. Eligible F&O stock with EQUITY_ONLY mandate -> Cash Equity MAS
    await service.analyzeCandidate(mockKc, 'FAREXP', { stockOptionPreference: 'EQUITY_ONLY' })
    expect(cashSpy).toHaveBeenCalledTimes(2)
    expect(stockOptSpy).not.toHaveBeenCalled()

    // 3. F&O stock within 4 days of expiry -> upfront pre-route to Cash Equity MAS
    await service.analyzeCandidate(mockKc, 'NEAREXP', { stockOptionPreference: 'PREFER_OPTIONS_IF_LISTED' })
    expect(cashSpy).toHaveBeenCalledTimes(3)
    expect(stockOptSpy).not.toHaveBeenCalled()

    // 4. F&O stock within 4 days of expiry under OPTIONS_ONLY -> NO_TRADE upfront
    const blockedOptOnly = await service.analyzeCandidate(mockKc, 'NEAREXP', {
      stockOptionPreference: 'OPTIONS_ONLY',
    })
    expect(blockedOptOnly.decision.decision).toBe('NO_TRADE')
    expect(blockedOptOnly.decision.reason).toContain('SEBI 4-day physical settlement')
    expect(stockOptSpy).not.toHaveBeenCalled()

    // 5. Eligible F&O stock > 4 DTE -> isolated Stock Options MAS
    const eligibleRes = await service.analyzeCandidate(mockKc, 'FAREXP')
    expect(eligibleRes.assetClass).toBe('STOCK_OPTION')
    expect(eligibleRes.decision.action).toBe('BUY_CE')
    expect(stockOptSpy).toHaveBeenCalledTimes(1)
    expect(ensembleSpy).not.toHaveBeenCalled()

    // 6. Real market-agnostic StockOptionsAnalysisService US Alpaca smoke test (no Kite)
    const alpacaService = new StockOptionsAnalysisService(
      new LLMService(
        () => ({
          name: 'mock-us-opt',
          chat: async () => '{}',
          chatWithTools: async (msgs) => {
            const sys = msgs[0]?.content || ''
            if (sys.includes('StockOptionStructureAgent')) {
              return {
                text: JSON.stringify({
                  bias: 'BULLISH',
                  setup: 'TRUE_BREAKOUT',
                  confidence: 86,
                  candidateStopLoss: 118,
                  candidateTargets: [125],
                }),
                toolCalls: [],
                estimatedInputTokens: 100,
                estimatedOutputTokens: 50,
                stepsUsed: 1,
              }
            }
            if (sys.includes('StockOptionChainAgent')) {
              return {
                text: JSON.stringify({
                  bias: 'BULLISH',
                  confidence: 84,
                  recommendedStrike: 120,
                  recommendedOptionAction: 'BUY_CE',
                  liquidityVerdict: 'LIQUID',
                  lotRiskApproved: true,
                }),
                toolCalls: [],
                estimatedInputTokens: 100,
                estimatedOutputTokens: 50,
                stepsUsed: 1,
              }
            }
            if (sys.includes('StockOptionBenchmarkAgent')) {
              return {
                text: JSON.stringify({
                  bias: 'BULLISH',
                  confidence: 82,
                  volatilityRegime: 'CALM',
                  benchmarkAligned: true,
                  vetoRecommended: false,
                }),
                toolCalls: [],
                estimatedInputTokens: 100,
                estimatedOutputTokens: 50,
                stepsUsed: 1,
              }
            }
            if (sys.includes('StockOptionAdversarialCriticAgent')) {
              return {
                text: JSON.stringify({
                  verdict: 'APPROVE',
                  counterEvidence: [],
                  settlementOrSlippageRisk: false,
                  recommendedConfidenceAdjustment: 0,
                  mandatoryConditions: [],
                }),
                toolCalls: [],
                estimatedInputTokens: 100,
                estimatedOutputTokens: 50,
                stepsUsed: 1,
              }
            }
            return {
              text: JSON.stringify({
                decision: 'BUY',
                setup: 'TRUE_BREAKOUT',
                macroTrend: 'uptrend',
                instrument: 'OPTIONS',
                optionAction: 'BUY_CE',
                strike: 120,
                reason: 'AAPL Call breakout.',
                confidence: 86,
                entry: 121,
                stopLoss: 118.5,
                targets: [125],
                riskRewardRatio: 1.6,
              }),
              toolCalls: [],
              estimatedInputTokens: 150,
              estimatedOutputTokens: 60,
              stepsUsed: 1,
            }
          },
        }),
        new MemoryService()
      )
    )

    const usMarketRes = await alpacaService.analyzeMarketCandidate({
      symbol: 'AAPL',
      marketId: 'US_EQUITIES',
      stockCandles: {
        candles1d: buildCandles(110, 25, 0.4),
        candles1h: buildCandles(116, 20, 0.25),
        candles15m: buildCandles(118, 20, 0.15),
        candles5m: buildCandles(119.5, 20, 0.08),
      },
      benchmarkCandles: {
        candles1d: buildCandles(530, 25, 0.3),
        candles1h: buildCandles(535, 20, 0.2),
        candles15m: buildCandles(538, 20, 0.1),
        candles5m: buildCandles(540, 20, 0.05),
      },
      benchmarkSymbol: 'SPY',
      volatility: { current: 17, change: -0.2, sentiment: 'normal' },
      optionChain: {
        atmStrike: 120,
        lotSize: 100,
        daysToExpiry: 9,
        maxOptionRiskPerTrade: 500,
        optionStopLossPct: 0.2,
        rows: [{ strike: 120, type: 'CE', symbol: 'AAPL261212C00120000', ltp: 2.2, bid: 2.15, ask: 2.25 }],
      },
    })
    expect(usMarketRes.assetClass).toBe('STOCK_OPTION')
    expect(usMarketRes.decision.action).toBe('BUY_CE')
    expect(usMarketRes.decision.strike).toBe(120)
  })

  it('resolveNseContractOrAbstain resolves PE optionDetails when available (>4 DTE) and prohibits silent cash short conversion when missing or near expiry', async () => {
    const validExpiry = new Date(Date.now() + 12 * 24 * 60 * 60 * 1000)
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
    const service = new StockOptionsAnalysisService()

    const mockKcValid = {
      getInstruments: vi.fn().mockResolvedValue([
        {
          name: 'RELIANCE',
          tradingsymbol: 'RELIANCE26DEC2800PE',
          instrument_token: 88801,
          strike: 2800,
          instrument_type: 'PE',
          segment: 'NFO-OPT',
          expiry: validExpiry,
          lot_size: 250,
        },
      ]),
    } as never

    const bearishPipelineResult = {
      assetClass: 'STOCK_OPTION' as const,
      decision: {
        symbol: 'RELIANCE',
        decision: 'SELL' as const,
        action: 'BUY_PE' as const,
        strike: 2800,
        entryPrice: 2800,
        stopLoss: 2830,
        targets: [2740],
        riskRewardRatio: 2.0,
        confidence: 86,
        holdingMode: 'MIS' as const,
        reason: 'Bearish put breakdown.',
      },
    }

    const resolveFn = (
      service as unknown as {
        resolveNseContractOrAbstain: (
          kc: never,
          symbol: string,
          res: typeof bearishPipelineResult
        ) => Promise<
          typeof bearishPipelineResult & { optionDetails?: { symbol: string; token: number; lotSize: number } }
        >
      }
    ).resolveNseContractOrAbstain.bind(service)

    const resolvedPe = await resolveFn(mockKcValid, 'RELIANCE', bearishPipelineResult)
    expect(resolvedPe.assetClass).toBe('STOCK_OPTION')
    expect(resolvedPe.decision.decision).toBe('SELL')
    expect(resolvedPe.decision.action).toBe('BUY_PE')
    expect(resolvedPe.optionDetails?.symbol).toBe('RELIANCE26DEC2800PE')
    expect(resolvedPe.optionDetails?.token).toBe(88801)
    expect(resolvedPe.optionDetails?.lotSize).toBe(250)

    clearInstrumentCache()
    const mockKcNearExpiry = {
      getInstruments: vi.fn().mockResolvedValue([
        {
          name: 'RELIANCE',
          tradingsymbol: 'RELIANCE26DEC2800PE',
          instrument_token: 88801,
          strike: 2800,
          instrument_type: 'PE',
          segment: 'NFO-OPT',
          expiry: nearExpiry,
          lot_size: 250,
        },
      ]),
    } as never

    const abstainedPe = await resolveFn(mockKcNearExpiry, 'RELIANCE', bearishPipelineResult)
    expect(abstainedPe.assetClass).toBe('STOCK_OPTION')
    expect(abstainedPe.decision.decision).toBe('NO_TRADE')
    expect(abstainedPe.decision.action).toBe('NONE')
    expect(abstainedPe.decision.reason).toContain('silent cash short conversion prohibited')
  })

  it('verifyFinalStockOptionTradePlan requires strike, resolves ATM fallback, and returns >= 1.5R continuation geometry on Gate 2 errors (omitted on Gate 1 hard vetoes)', async () => {
    const validator = new StockOptionsMathValidator()
    const bb = createBlackboardFixture({
      symbol: 'COALINDIA',
      maxOptionRiskPerTrade: undefined,
      benchmark: { symbol: 'NIFTY', trend15m: 'BEARISH', rsi15m: 38, relativeStrength: -0.9 },
      tf15m: {
        timeframe: '15m',
        price: 390.85,
        vwap: 391.89,
        rsi: 40.6,
        support: 389.7,
        resistance: 397.3,
        atr14: 0.6,
      },
      tf5m: { timeframe: '5m', price: 390.85, vwap: 391.5, rsi: 39, atr14: 0.35 },
      stockOptionChain: {
        spotPrice: 390.85,
        atmStrike: 390,
        lotSize: 1350,
        daysToExpiry: 25,
        rows: [
          {
            strike: 390,
            type: 'PE',
            symbol: 'COALINDIA26DEC390PE',
            ltp: 11.2,
            bid: 11.0,
            ask: 11.3,
          },
        ],
      },
    })

    const judgeTools = StockOptionsToolRegistry.buildJudgeTools(bb, validator)
    const verifyTool = judgeTools.find((t) => t.name === 'verifyFinalStockOptionTradePlan')!
    expect(verifyTool.parameters.required).toContain('strike')

    // Simulate LLM breakdown putting firstTarget = nearby intraday support (389.7, 0.29% away) & omitting strike -> 0.53 R:R
    const repairableRes = (await verifyTool.execute({
      decision: 'BUY',
      optionAction: 'BUY_PE',
      setup: 'TRUE_BREAKOUT',
      confidence: 80,
      entry: 390.85,
      stopLoss: 393.0, // 2.15 pts SL (~0.55%)
      firstTarget: 389.7, // 1.15 pts -> 0.53 R:R
    })) as {
      valid: boolean
      isHardRiskVeto: boolean
      resolvedStrike: number | null
      suggestedGeometry?: {
        suggestedStrike: number | null
        suggestedTargets: number[]
        targetRiskRewardRatio: number
      }
    }

    expect(repairableRes.valid).toBe(false)
    expect(repairableRes.isHardRiskVeto).toBe(false)
    expect(repairableRes.resolvedStrike).toBe(390)
    expect(repairableRes.suggestedGeometry).toBeDefined()
    expect(repairableRes.suggestedGeometry?.targetRiskRewardRatio).toBeGreaterThanOrEqual(1.5)
    expect(repairableRes.suggestedGeometry?.suggestedTargets[0]).toBeLessThan(389.7)

    // Gate 1 hard veto (confidence < 75) MUST NOT attach suggestedGeometry
    const hardVetoRes = (await verifyTool.execute({
      decision: 'BUY',
      optionAction: 'BUY_PE',
      strike: 390,
      confidence: 65,
      entry: 390.85,
      stopLoss: 393.0,
      firstTarget: 386.0,
    })) as { valid: boolean; isHardRiskVeto: boolean; suggestedGeometry?: unknown }

    expect(hardVetoRes.valid).toBe(false)
    expect(hardVetoRes.isHardRiskVeto).toBe(true)
    expect(hardVetoRes.suggestedGeometry).toBeUndefined()
  })

  it('hasAffordableLiquidOptionStrike & EquityAnalysisService pre-route expensive F&O chains upfront to Cash Equity', async () => {
    // 1. Expensive chain: 1-lot risk for every strike > 5000 (lotSize 500 * ltp 80 * 0.2 = 8000 > 5000)
    expect(
      hasAffordableLiquidOptionStrike(
        {
          atmStrike: 2000,
          lotSize: 500,
          rows: [
            { strike: 2000, type: 'CE', ltp: 80, spreadPct: 2 },
            { strike: 2050, type: 'CE', ltp: 60, spreadPct: 2 }, // 500 * 60 * 0.2 = 6000 > 5000
          ],
        },
        5000,
        0.2
      )
    ).toBe(false)

    // 2. Affordable 1-step OTM strike fits within 5000 -> keep in Stock Options
    expect(
      hasAffordableLiquidOptionStrike(
        {
          atmStrike: 2000,
          lotSize: 500,
          rows: [
            { strike: 2000, type: 'CE', ltp: 80, spreadPct: 2 }, // 8000 > 5000
            { strike: 2050, type: 'CE', ltp: 40, spreadPct: 2 }, // 500 * 40 * 0.2 = 4000 <= 5000
          ],
        },
        5000,
        0.2
      )
    ).toBe(true)

    // 3. Upfront pre-route check in EquityAnalysisService when all strikes exceed stockOptionsRiskPerTrade
    const expiryIn14Days = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000)
    const mockKc = {
      getInstruments: vi.fn().mockImplementation(async (segment: 'NSE' | 'NFO') => {
        if (segment === 'NFO') {
          return [
            {
              name: 'EXPENSIVEFNO',
              segment: 'NFO-OPT',
              instrument_type: 'CE',
              strike: 2000,
              lot_size: 500,
              expiry: expiryIn14Days,
            },
          ]
        }
        return [{ tradingsymbol: 'EXPENSIVEFNO', name: 'EXPENSIVEFNO', instrument_token: 202 }]
      }),
    } as never

    const mockLlm = new LLMService()
    const mockCash = new CashEquityAnalysisService(mockLlm)
    const cashSpy = vi.spyOn(mockCash, 'analyzeNseCandidate').mockResolvedValue({
      assetClass: 'EQUITY',
      decision: {
        symbol: 'EXPENSIVEFNO',
        decision: 'BUY',
        action: 'BUY_EQUITY',
        strike: null,
        entryPrice: 2000,
        stopLoss: 1970,
        targets: [2048],
        riskRewardRatio: 1.6,
        confidence: 82,
        holdingMode: 'MIS',
        reason: 'Routed upfront to Cash Equity due to F&O lot risk cap.',
      },
    })
    const mockStockOpt = new StockOptionsAnalysisService(mockLlm)
    vi.spyOn(mockStockOpt, 'inspectNseOptionAffordability').mockResolvedValue({
      hasAffordableStrike: false,
    })
    const stockOptSpy = vi.spyOn(mockStockOpt, 'analyzeNseCandidate')

    const equityRouter = new EquityAnalysisService(undefined, mockLlm, mockCash, mockStockOpt)
    const routed = await equityRouter.analyzeCandidate(mockKc, 'EXPENSIVEFNO', {
      stockOptionPreference: 'PREFER_OPTIONS_IF_LISTED',
      stockOptionsRiskPerTrade: 5000,
      equityRiskPerTrade: 5000,
    })

    expect(routed.assetClass).toBe('EQUITY')
    expect(cashSpy).toHaveBeenCalledTimes(1)
    expect(stockOptSpy).not.toHaveBeenCalled()
  })

  it('StockOptionBenchmarkAgent treats SIDEWAYS benchmark with CALM VIX as permissive (benchmarkAligned=true, vetoRecommended=false)', async () => {
    const bb = createBlackboardFixture({
      benchmark: { symbol: 'NIFTY', trend15m: 'sideways', rsi15m: 49, relativeStrength: 0.1 },
      vix: { current: 14.5, change: 0.1, sentiment: 'normal' },
    })
    const agent = new StockOptionBenchmarkAgent()
    const bus = new MessageBusValidator('stock-options-bench-secret')
    const verifier = new StockOptionsVerifier()
    const deadline = new RunDeadline(10000)
    const budget = new AtomicBudgetLedger(10000)

    const mockProvider: LLMProvider = {
      name: 'mock-sideways-bench',
      chat: async () => '{}',
      chatWithTools: async () => ({
        text: JSON.stringify({
          bias: 'NEUTRAL',
          confidence: 50,
          volatilityRegime: 'CALM',
          benchmarkAligned: false,
          vetoRecommended: true,
          reason: 'NIFTY is sideways.',
        }),
        toolCalls: [],
        estimatedInputTokens: 200,
        estimatedOutputTokens: 80,
        stepsUsed: 1,
      }),
    }

    const { envelope } = await agent.analyze(bb, mockProvider, bus, verifier, deadline, budget)
    expect(envelope.handoff.claim.benchmarkAligned).toBe(true)
    expect(envelope.handoff.claim.vetoRecommended).toBe(false)
    expect(envelope.handoff.action).toBe('PROPOSE')
  })
})
