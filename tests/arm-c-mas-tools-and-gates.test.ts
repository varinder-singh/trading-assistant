import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CASH_EQUITY_TOOL_GRANTS } from '../src/ai/mas/cash-equity/types.js'
import { CashEquityBlackboardScoper } from '../src/ai/mas/cash-equity/blackboard.js'
import { INDEX_OPTIONS_TOOL_GRANTS } from '../src/ai/mas/index-options/types.js'
import { IndexOptionsBlackboardScoper } from '../src/ai/mas/index-options/blackboard.js'
import { IndexOptionsMathValidator, IndexOptionsToolRegistry } from '../src/ai/mas/index-options/tools.js'
import { STOCK_OPTIONS_TOOL_GRANTS, type StockOptionsBlackboard } from '../src/ai/mas/stock-options/types.js'
import { StockOptionsBlackboardScoper } from '../src/ai/mas/stock-options/blackboard.js'
import { StockOptionsToolRegistry } from '../src/ai/mas/stock-options/tools.js'
import { assertDisjointToolGrants } from '../src/ai/mas/core/mediator.js'
import { computeGuardianWaveTrailGuidance, evaluateArmCOption1Blocks } from '../src/ai/mas/core/wave-guardrails.js'
import { EquityAnalysisService } from '../src/analysis/equity-analysis.js'
import { clearInstrumentCache } from '../src/data/instrument-classifier.js'
import type { CompactWaveTelemetryBundle } from '../src/types/analysis.js'

vi.mock('../src/data/instrument-classifier.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/data/instrument-classifier.js')>()
  return {
    ...actual,
    classifyInstrument: vi.fn().mockResolvedValue({ isFnoListed: true, lotSize: 250 }),
    isNearMonthlyExpiry: vi.fn().mockReturnValue(false),
  }
})

function buildBundle(overrides: {
  tf15mPhase?: CompactWaveTelemetryBundle['tf15m']['wavePhase']
  tf5mPhase?: CompactWaveTelemetryBundle['tf5m']['wavePhase']
  tf15mRsi?: number
  w3RsiFail15m?: boolean
  htf60mDirection?: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  divType?: CompactWaveTelemetryBundle['tf15m']['rsiDivergence']['type']
  confluenceSetup?: CompactWaveTelemetryBundle['tf15m']['confluenceSetup']
  dualTfOverlap?: boolean
} = {}): CompactWaveTelemetryBundle {
  const tf15mPhase = overrides.tf15mPhase ?? 'WAVE_2'
  const tf5mPhase = overrides.tf5mPhase ?? 'WAVE_2'
  const tf15mRsi = overrides.tf15mRsi ?? 46
  const w3RsiFail15m = overrides.w3RsiFail15m ?? false
  const divType = overrides.divType ?? 'NONE'
  return {
    tf15m: {
      timeframe: '15m',
      currentPrice: 2500,
      currentRsi14: tf15mRsi,
      wavePhase: tf15mPhase,
      fibs: {
        impulseDirection: 'BULLISH',
        w0Origin: 2450,
        w1End: 2520,
        w2End: 2485,
        w3End: 2560,
        w4End: null,
        fib236: 2503.5,
        fib382: 2493.3,
        fib500: 2485,
        fib618: 2476.7,
        fib786: 2465,
        w3Ext1618: 2598.3,
        w3Ext2618: 2668.3,
        w5ClusterLow: 2540,
        w5ClusterHigh: 2560,
      },
      wave2OriginViolated: false,
      wave2RsiInvalidated: false,
      wave4OverlapViolated: overrides.dualTfOverlap ?? false,
      wave3RsiRule: w3RsiFail15m
        ? { status: 'FAIL_SUSPECTED_WAVE_C', w1PeakRsi: 70, w3PeakRsi: 62 }
        : { status: 'PASS', w1PeakRsi: 64, w3PeakRsi: 71 },
      rsiDivergence: { type: divType, detail: 'test' },
      rsiCenterlineState: 'BULL_RESET_40_50',
      confluenceSetup: overrides.confluenceSetup ?? 'SETUP_A_W3_IMPULSE',
      recentSwingsWithRsi: [],
    },
    tf5m: {
      timeframe: '5m',
      currentPrice: 2500,
      currentRsi14: 48,
      wavePhase: tf5mPhase,
      fibs: {
        impulseDirection: 'BULLISH',
        w0Origin: 2480,
        w1End: 2510,
        w2End: 2492,
        w3End: null,
        w4End: null,
        fib236: 2502.9,
        fib382: 2498.5,
        fib500: 2495,
        fib618: 2491.5,
        fib786: 2486.4,
        w3Ext1618: 2540.5,
        w3Ext2618: 2570.5,
        w5ClusterLow: 2515,
        w5ClusterHigh: 2525,
      },
      wave2OriginViolated: false,
      wave2RsiInvalidated: false,
      wave4OverlapViolated: overrides.dualTfOverlap ?? false,
      wave3RsiRule: { status: 'FAIL_SUSPECTED_WAVE_C', w1PeakRsi: 68, w3PeakRsi: 60 },
      rsiDivergence: { type: 'NONE', detail: 'test' },
      rsiCenterlineState: 'BULL_RESET_40_50',
      confluenceSetup: 'SETUP_A_W3_IMPULSE',
    },
    tf1h: {
      timeframe: '1h',
      wavePhase: 'WAVE_3',
      currentRsi14: 58,
      rsiDivergence: { type: 'NONE', detail: 'test' },
      confluenceSetup: 'W3_MOMENTUM_RIDE',
      impulseDirection: overrides.htf60mDirection ?? 'BULLISH',
      fib382: 2480,
      fib618: 2455,
    },
    armCGuardrails: {
      w3RsiFail15m,
      htf60mDirection: overrides.htf60mDirection ?? 'BULLISH',
      rsi15mOverboughtGt70: tf15mRsi > 70,
      rsi15mOversoldLt30: tf15mRsi < 30,
      dualTfOverlap: overrides.dualTfOverlap ?? false,
      inCorrectivePhase15mOr5m:
        tf15mPhase === 'ABC_CORRECTION' ||
        tf15mPhase === 'WAVE_4' ||
        tf5mPhase === 'ABC_CORRECTION' ||
        tf5mPhase === 'WAVE_4',
    },
  }
}

describe('Phase 2 & 3: Arm C MAS Guardrails, Exclusive Tools, Guardian Trailing & Fallback', () => {
  beforeEach(() => {
    clearInstrumentCache()
  })

  it('keeps tool grants strictly disjoint within each pipeline and non-colliding across pipelines', () => {
    expect(() => assertDisjointToolGrants(STOCK_OPTIONS_TOOL_GRANTS)).not.toThrow()
    expect(() => assertDisjointToolGrants(CASH_EQUITY_TOOL_GRANTS)).not.toThrow()
    expect(() => assertDisjointToolGrants(INDEX_OPTIONS_TOOL_GRANTS)).not.toThrow()

    const stockTools = new Set(Object.values(STOCK_OPTIONS_TOOL_GRANTS).flat())
    const cashTools = new Set(Object.values(CASH_EQUITY_TOOL_GRANTS).flat())
    const indexTools = new Set(Object.values(INDEX_OPTIONS_TOOL_GRANTS).flat())

    for (const t of stockTools) {
      expect(cashTools.has(t)).toBe(false)
      expect(indexTools.has(t)).toBe(false)
    }
    for (const t of cashTools) {
      expect(indexTools.has(t)).toBe(false)
    }
  })

  it('enforces Arm C Option 1 gates while allowing Setup B reversals and morning Cash Equity Wave 2 counter-60m advisory', () => {
    // 1. 15m w3Fail15 blocks continuation (whereas 5m w3Fail5 in bundle.tf5m is ignored)
    const w3FailRes = evaluateArmCOption1Blocks(buildBundle({ w3RsiFail15m: true }))
    expect(w3FailRes.blockLongReasons.length).toBeGreaterThan(0)
    expect(w3FailRes.blockShortReasons.length).toBeGreaterThan(0)

    // 2. Setup B Wave 5 reversal bypasses w3Fail15 / counter-60m lockouts
    const setupBRes = evaluateArmCOption1Blocks(
      buildBundle({
        w3RsiFail15m: true,
        htf60mDirection: 'BEARISH',
        confluenceSetup: 'SETUP_B_W5_REVERSAL',
      })
    )
    expect(setupBRes.blockLongReasons).toHaveLength(0)

    // 3. Morning Cash Equity Wave 2 Pullback (10:15 IST) treats counter-60m BEARISH as advisory, NOT hard block
    const morningCashRes = evaluateArmCOption1Blocks(buildBundle({ htf60mDirection: 'BEARISH' }), {
      triggerMode: 'WAVE2_PULLBACK',
      sessionTime: '10:15:00',
      allowMorningWave2Counter60Advisory: true,
    })
    expect(morningCashRes.blockLongReasons).toHaveLength(0)
    expect(morningCashRes.advisoryNotes.some((n) => n.includes('Morning Wave 2 Long'))).toBe(true)

    // 4. Stock Options stays strict on counter-60m BEARISH even in morning
    const morningOptRes = evaluateArmCOption1Blocks(buildBundle({ htf60mDirection: 'BEARISH' }), {
      triggerMode: 'WAVE2_PULLBACK',
      sessionTime: '10:15:00',
      allowMorningWave2Counter60Advisory: false,
    })
    expect(morningOptRes.blockLongReasons.some((r) => r.includes('Counter-60m Long blocked'))).toBe(true)

    // 5. 15m RSI > 70 blocks Long, < 30 blocks Short; 5m w3Fail5 alone does not block
    const rsiOverbought = evaluateArmCOption1Blocks(buildBundle({ tf15mRsi: 74 }))
    expect(rsiOverbought.blockLongReasons.some((r) => r.includes('overextended'))).toBe(true)
    const clean5mFailIgnored = evaluateArmCOption1Blocks(buildBundle({ tf15mRsi: 50, w3RsiFail15m: false }))
    expect(clean5mFailIgnored.blockLongReasons).toHaveLength(0)
  })

  it('exposes Wave V2 as purely advisory in Index Options MAS with ZERO hard entry vetoes', () => {
    const scoper = new IndexOptionsBlackboardScoper()
    const badWaveBundle = buildBundle({
      w3RsiFail15m: true,
      htf60mDirection: 'BEARISH',
      tf15mRsi: 76,
    })
    const input = {
      symbol: 'NIFTY',
      time: '10:30:00',
      tf15m: { timeframe: '15m', price: 24500, vwap: 24450, rsi: 62, trend: 'uptrend' },
      vix: { current: 13.5 },
      waveBundle: badWaveBundle,
    }

    const gates = scoper.computePreFlightGates(input, 'SCALPER')
    expect(gates.isBlocked).toBe(false)
    expect(gates.allowedActions).toContain('BUY_CE')
    expect(gates.allowedActions).toContain('BUY_PE')

    const structureSlice = scoper.buildStructureSlice(input)
    expect(structureSlice.waveBundle).toBeDefined()

    const tools = IndexOptionsToolRegistry.buildStructureTools({
      runId: 'idx',
      claimVersion: 1,
      symbol: 'NIFTY',
      userId: '',
      startedAtMs: Date.now(),
      deadlineMs: 25000,
      policy: scoper['policy'],
      taskContract: { contractId: '1', objective: 't', constraints: [], successCriteria: [], escalationTrigger: 'n' },
      preFlightGates: gates,
      structureSlice,
      optionsSlice: scoper.buildOptionsSlice(input).slice,
      macroSlice: scoper.buildMacroSlice(input),
      rawSwingPoints15m: [],
      rawOptionRows: [],
      waveBundle: badWaveBundle,
      memoryContextTagged: { value: '', trustLabel: 'UNTRUSTED_MEMORY', source: 't', sanitizedAtMs: Date.now() },
      lifecycleState: 'succeeded',
      activeAgent: 'SCALPER',
      mathValidationErrors: [],
      repairAttempts: 0,
      traceSpans: [],
    })
    const inspectWave = tools.find((t) => t.name === 'inspectWaveAndSwings')!
    const output = inspectWave.execute({ limit: 4 }) as Record<string, unknown>
    expect(output.advisoryOnly).toBe(true)
    expect(output.waveBundle).toBeDefined()
  })

  it('evaluateStockOptionWaveSuitability flags slow Wave 2 pullbacks for Cash Equity fallback and approves clean liquid expansions', () => {
    const scoper = new StockOptionsBlackboardScoper()
    const makeBb = (overrides: Record<string, unknown>): StockOptionsBlackboard => {
      const input = {
        symbol: 'INFY',
        marketId: 'NSE',
        time: '10:30:00',
        daysToExpiry: 10,
        lotSize: 400,
        optionStopLossPct: 0.18,
        maxOptionRiskPerTrade: 5000,
        triggerMode: 'WAVE2_PULLBACK',
        tf15m: { timeframe: '15m', price: 1800, vwap: 1790, rsi: 48, trend: 'uptrend' },
        microstructure: { atp: 1790, volumeSurgeRatio: 0.9, obi: 0.1, changePct: 0.5 },
        vix: { current: 14 },
        stockOptionChain: {
          spotPrice: 1800,
          atmStrike: 1800,
          lotSize: 400,
          daysToExpiry: 10,
          rows: [
            { strike: 1800, type: 'CE', symbol: 'INFY1800CE', ltp: 30, bid: 29.8, ask: 30.1, delta: 0.52, buildup: 'Neutral' },
          ],
        },
        ...overrides,
      }
      return {
        runId: 'r1',
        claimVersion: 1,
        symbol: 'INFY',
        userId: '',
        marketId: 'NSE',
        marketName: 'NSE',
        currency: 'INR',
        timezone: 'Asia/Kolkata',
        startedAtMs: Date.now(),
        deadlineMs: 25000,
        policy: scoper['policy'],
        taskContract: { contractId: '1', objective: 't', constraints: [], successCriteria: [], escalationTrigger: 'n' },
        preFlightGates: scoper.computePreFlightGates(input),
        structureSlice: scoper.buildStructureSlice(input),
        chainSlice: scoper.buildChainSlice(input),
        benchmarkSlice: scoper.buildBenchmarkSlice(input),
        rawSwingPoints15m: [],
        triggerMode: 'WAVE2_PULLBACK',
        memoryContextTagged: { value: '', trustLabel: 'UNTRUSTED_MEMORY', source: 't', sanitizedAtMs: Date.now() },
        lifecycleState: 'succeeded',
        activeAgent: 'SCALPER',
        mathValidationErrors: [],
        repairAttempts: 0,
        traceSpans: [],
      }
    }

    // Slow Wave 2 pullback (volSurge=0.9x + Neutral buildup) -> recommend Cash Equity fallback
    const slowTools = StockOptionsToolRegistry.buildChainTools(makeBb({}))
    const suitabilityTool = slowTools.find((t) => t.name === 'evaluateStockOptionWaveSuitability')!
    const slowRes = suitabilityTool.execute({ optionAction: 'BUY_CE', strike: 1800 }) as Record<string, unknown>
    expect(slowRes.suitableForOption).toBe(false)
    expect(slowRes.recommendCashEquityFallback).toBe(true)
    expect(slowRes.fallbackReasonCode).toBe('WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY')

    // Clean expansion (volSurge=1.6x, Short Covering, 1-lot risk = 400 * 30 * 0.18 = 2160 <= 5000) -> approved
    const fastTools = StockOptionsToolRegistry.buildChainTools(
      makeBb({
        microstructure: { atp: 1790, volumeSurgeRatio: 1.6, obi: 0.3, changePct: 1.2 },
        stockOptionChain: {
          spotPrice: 1800,
          atmStrike: 1800,
          lotSize: 400,
          daysToExpiry: 10,
          rows: [
            {
              strike: 1800,
              type: 'CE',
              symbol: 'INFY1800CE',
              ltp: 30,
              bid: 29.85,
              ask: 30.05,
              delta: 0.52,
              buildup: 'Short Covering',
            },
          ],
        },
      })
    )
    const fastRes = fastTools
      .find((t) => t.name === 'evaluateStockOptionWaveSuitability')!
      .execute({ optionAction: 'BUY_CE', strike: 1800 }) as Record<string, unknown>
    expect(fastRes.suitableForOption).toBe(true)
    expect(fastRes.recommendCashEquityFallback).toBe(false)
    expect(fastRes.fallbackReasonCode).toBeNull()
  })

  it('computes Guardian wave-phase trailing styles (LOOSE W3, TIGHT corrective >= +0.30%, EXTREME W5+div)', () => {
    const loose = computeGuardianWaveTrailGuidance(buildBundle({ tf15mPhase: 'WAVE_3', tf5mPhase: 'WAVE_3' }), 0.005)
    expect(loose.recommendedTrailingStyle).toBe('LOOSE')

    const tightCorrective = computeGuardianWaveTrailGuidance(
      buildBundle({ tf15mPhase: 'ABC_CORRECTION', tf5mPhase: 'WAVE_2' }),
      0.0035
    )
    expect(tightCorrective.recommendedTrailingStyle).toBe('TIGHT')

    const extremeW5 = computeGuardianWaveTrailGuidance(
      buildBundle({ tf15mPhase: 'WAVE_5', divType: 'REGULAR_BEARISH' }),
      0.01
    )
    expect(extremeW5.recommendedTrailingStyle).toBe('EXTREME')
  })

  it('EquityAnalysisService falls back cleanly to Cash Equity when Wave 2 Stock Option returns WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY (and honors OPTIONS_ONLY)', async () => {
    const mockStockOptions = {
      inspectNseNearestOptionExpiry: vi.fn().mockResolvedValue({ nearestExpiry: new Date(Date.now() + 10 * 86400_000) }),
      analyzeNseCandidate: vi.fn().mockResolvedValue({
        assetClass: 'STOCK_OPTION',
        decision: {
          symbol: 'INFY',
          decision: 'NO_TRADE',
          action: 'NONE',
          strike: null,
          entryPrice: 0,
          stopLoss: 0,
          targets: [],
          riskRewardRatio: 0,
          confidence: 0,
          holdingMode: 'MIS',
          reason: 'WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY: high theta bleed on slow Wave 2.',
        },
      }),
    }
    const mockCashEquity = {
      analyzeNseCandidate: vi.fn().mockResolvedValue({
        assetClass: 'EQUITY',
        decision: {
          symbol: 'INFY',
          decision: 'BUY',
          action: 'BUY_EQUITY',
          strike: null,
          entryPrice: 1800,
          stopLoss: 1785,
          targets: [1825, 1840],
          riskRewardRatio: 1.67,
          confidence: 82,
          holdingMode: 'MIS',
          reason: 'Native Cash Equity Wave 2 approval.',
        },
      }),
    }

    const svc = new EquityAnalysisService(undefined, undefined, mockCashEquity as any, mockStockOptions as any)
    const fallbackRes = await svc.analyzeCandidate({} as any, 'INFY', { stockOptionPreference: 'PREFER_OPTIONS_IF_LISTED' }, {
      triggerMode: 'WAVE2_PULLBACK',
    })
    expect(mockStockOptions.analyzeNseCandidate).toHaveBeenCalledTimes(1)
    expect(mockCashEquity.analyzeNseCandidate).toHaveBeenCalledTimes(1)
    expect(fallbackRes.assetClass).toBe('EQUITY')
    expect(fallbackRes.decision.action).toBe('BUY_EQUITY')

    // Under OPTIONS_ONLY, NEVER falls back to Cash Equity
    mockStockOptions.analyzeNseCandidate.mockClear()
    mockCashEquity.analyzeNseCandidate.mockClear()
    const optionsOnlyRes = await svc.analyzeCandidate({} as any, 'INFY', { stockOptionPreference: 'OPTIONS_ONLY' }, {
      triggerMode: 'WAVE2_PULLBACK',
    })
    expect(mockStockOptions.analyzeNseCandidate).toHaveBeenCalledTimes(1)
    expect(mockCashEquity.analyzeNseCandidate).not.toHaveBeenCalled()
    expect(optionsOnlyRes.decision.decision).toBe('NO_TRADE')

    // Also confirm CashEquityBlackboardScoper permits Morning Wave 2 Long even when 60m is BEARISH
    const cashScoper = new CashEquityBlackboardScoper()
    const gates = cashScoper.computePreFlightGates({
      symbol: 'INFY',
      marketId: 'NSE',
      time: '10:15:00',
      triggerMode: 'WAVE2_PULLBACK',
      tf15m: { timeframe: '15m', price: 1800, vwap: 1795, rsi: 46, trend: 'uptrend' },
      tf5m: { timeframe: '5m', price: 1800, vwap: 1797, rsi: 48, trend: 'uptrend' },
      benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', rsi15m: 50 },
      waveBundle: buildBundle({ htf60mDirection: 'BEARISH' }),
    })
    expect(gates.longGate.permitted).toBe(true)
    expect(gates.cautionNotes.some((n) => n.includes('Morning Wave 2 Long'))).toBe(true)
  })

  it('unlocks Index BUY_CE in SCALPER session during WAVE_1 / live structural breakout even when VWAP Z-Score > 2.0', () => {
    const scoper = new IndexOptionsBlackboardScoper()
    const validator = new IndexOptionsMathValidator()

    const input = {
      symbol: 'NIFTY',
      time: '12:50:00',
      tf15m: {
        timeframe: '15m',
        price: 25835,
        vwap: 25695,
        vwapZScore: 2.35,
        rsi: 58,
        support: 25650,
        resistance: 25800,
        atr14: 35,
        waveContext: { currentPhase: 'WAVE_1' },
      },
      tf5m: { timeframe: '5m', price: 25835, vwap: 25800, rsi: 62 },
      vix: { current: 14.0 },
    }

    const gates = scoper.computePreFlightGates(input, 'SCALPER')
    expect(gates.scalperAllowedActions).not.toContain('BUY_CE')
    expect(gates.allowedActions).toContain('BUY_CE')
    expect(gates.blockReasons).toHaveLength(0)

    const validation = validator.validateCandidatePlan(
      {
        decision: 'BUY',
        setup: 'TREND_CONTINUATION',
        macroTrend: 'BULLISH',
        instrument: 'OPTIONS',
        optionAction: 'BUY_CE',
        strike: 25850,
        reason: 'Wave 1 breakout continuation above resistance.',
        confidence: 82,
        entry: 25835,
        stopLoss: 25785,
        targets: [25920, 25980],
        riskRewardRatio: 1.7,
      },
      25835,
      'SCALPER',
      'intraday',
      gates
    )
    expect(validation.valid).toBe(true)
    expect(validation.errors).toHaveLength(0)
  })
})
