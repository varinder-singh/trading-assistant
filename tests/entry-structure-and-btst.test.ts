import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  auditEntryStructureProximity,
  countElapsedNseTradingDays,
  isTrappedAboveSupport,
  isTrappedUnderResistance,
} from '../src/ai/mas/core/structure-entry-audit.js'
import { StockOptionsBlackboardScoper } from '../src/ai/mas/stock-options/blackboard.js'
import { CashEquityBlackboardScoper } from '../src/ai/mas/cash-equity/blackboard.js'
import { PaperTrader } from '../src/execution/paper-trader.js'
import { TradeAnalysisService } from '../src/analysis/trade.js'
import { IndexOptionsBlackboardScoper, IndexOptionsVerifier } from '../src/ai/mas/index-options/blackboard.js'
import { IndexAdversarialCriticAgent, resolveIndexSpotPrice } from '../src/ai/mas/index-options/agents.js'
import { computeSuggestedIndexLevels } from '../src/ai/mas/index-options/tools.js'
import { DEFAULT_INDEX_OPTIONS_POLICY, type IndexOptionsBlackboard } from '../src/ai/mas/index-options/types.js'

function createOptionInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    symbol: 'PERSISTENT',
    marketId: 'NSE',
    mode: 'intraday',
    time: '11:15:00',
    tf15m: {
      timeframe: '15m',
      price: 5800,
      vwap: 5770,
      rsi: 56,
      support: 5740,
      resistance: 5880,
      atr14: 35,
      trend: 'uptrend',
    },
    tf5m: {
      timeframe: '5m',
      price: 5800,
      vwap: 5785,
      rsi: 55,
      support: 5770,
      resistance: 5840,
      atr14: 18,
      trend: 'uptrend',
    },
    microstructure: { dayHigh: 5820, dayLow: 5720, atp: 5775 },
    vix: { current: 14.2 },
    benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', rsi15m: 52 },
    ...overrides,
  }
}

function createEquityInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    symbol: 'AMBUJACEM',
    marketId: 'NSE',
    mode: 'swing',
    holdingMode: 'CNC',
    time: '14:45:00',
    tf15m: {
      timeframe: '15m',
      price: 620,
      vwap: 615,
      rsi: 60,
      support: 610,
      resistance: 632,
      atr14: 4,
      trend: 'uptrend',
    },
    tf5m: {
      timeframe: '5m',
      price: 620,
      vwap: 617,
      rsi: 59,
      support: 614,
      resistance: 628,
      atr14: 2,
      trend: 'uptrend',
    },
    microstructure: { dayHigh: 624, dayLow: 604, atp: 616 },
    vix: { current: 13.8 },
    benchmark: { symbol: 'NIFTY', trend15m: 'BULLISH', changePct: 0.45 },
    ...overrides,
  }
}

describe('Entry-Structure Alignment Audit & Stock Option / Cash Equity Pre-Flight Guards', () => {
  it('flags resistance/support proximity traps and Day-0 VWAP/range exhaustion accurately', () => {
    const resistanceTrap = auditEntryStructureProximity({
      price: 5794,
      support: 5740,
      resistance: 5800, // +0.10% (< 0.25% pre-flight threshold)
      vwap: 5775,
      atr14: 35,
      dayHigh: 5810,
      dayLow: 5730,
    })
    expect(isTrappedUnderResistance(resistanceTrap)).toBe(true)
    expect(isTrappedAboveSupport(resistanceTrap)).toBe(false)

    const supportTrap = auditEntryStructureProximity({
      price: 5746,
      support: 5740, // -0.10% (< 0.25%)
      resistance: 5830,
      vwap: 5770,
      atr14: 35,
      dayHigh: 5820,
      dayLow: 5735,
    })
    expect(isTrappedAboveSupport(supportTrap)).toBe(true)

    const dayHighChase = auditEntryStructureProximity({
      price: 1098,
      support: 1050,
      resistance: 1125, // 2.46% headroom, but Day-0 range >= 0.90 & >= 1.8 ATR above VWAP
      vwap: 1060,
      atr14: 18,
      dayHigh: 1100,
      dayLow: 1000,
    })
    expect(dayHighChase.isExtendedAtDayHigh).toBe(true)
    expect(isTrappedUnderResistance(dayHighChase)).toBe(true)
  })

  it('blocks StockOption Calls pinned under resistance and Puts pinned above support', () => {
    const scoper = new StockOptionsBlackboardScoper()

    const blockedCall = scoper.computePreFlightGates(
      createOptionInput({
        tf15m: {
          price: 5794,
          vwap: 5770,
          rsi: 56,
          support: 5730,
          resistance: 5800, // +0.10% overhead
          atr14: 30,
        },
      })
    )
    expect(blockedCall.callGate.permitted).toBe(false)
    expect(blockedCall.callGate.reason).toContain('Structure trap guard')
    expect(blockedCall.putGate.permitted).toBe(true)

    // When 15m trend is bullish above VWAP and longs are blocked (resistance trap or RSI >= 65),
    // counter-trend flip into BUY_PE MUST also be blocked (PERSISTENT / ZYDUSLIFE fix).
    const blockedCounterTrendPut = scoper.computePreFlightGates(
      createOptionInput({
        tf15m: {
          price: 6400.5,
          vwap: 6360,
          rsi: 75.5,
          support: 6320,
          resistance: 6450,
          atr14: 35,
          trend: 'bullish',
        },
      })
    )
    expect(blockedCounterTrendPut.callGate.permitted).toBe(false)
    expect(blockedCounterTrendPut.putGate.permitted).toBe(false)
    expect(blockedCounterTrendPut.putGate.reason).toContain('Counter-trend flip guard')

    const blockedPut = scoper.computePreFlightGates(
      createOptionInput({
        tf15m: {
          price: 5736,
          vwap: 5765,
          rsi: 45,
          support: 5730, // -0.10% underneath
          resistance: 5820,
          atr14: 30,
        },
      })
    )
    expect(blockedPut.putGate.permitted).toBe(false)
    expect(blockedPut.putGate.reason).toContain('Structure trap guard')

    const healthySetup = scoper.computePreFlightGates(createOptionInput())
    expect(healthySetup.callGate.permitted).toBe(true)
    expect(healthySetup.putGate.permitted).toBe(true)
  })

  it('enforces BTST CNC 14:15-15:15 IST closing-strength gates while keeping MIS untouched', () => {
    const scoper = new CashEquityBlackboardScoper()

    const morningCnc = scoper.computePreFlightGates(createEquityInput({ time: '10:30:00' }))
    expect(morningCnc.longGate.permitted).toBe(false)
    expect(morningCnc.longGate.reason).toContain('14:15-15:15 IST')

    const morningMis = scoper.computePreFlightGates(createEquityInput({ holdingMode: 'MIS', time: '10:30:00' }))
    expect(morningMis.longGate.permitted).toBe(true)

    const weakCloseCnc = scoper.computePreFlightGates(
      createEquityInput({
        tf15m: {
          price: 612,
          vwap: 615,
          rsi: 55,
          support: 604,
          resistance: 632,
          atr14: 4,
        },
        microstructure: { dayHigh: 630, dayLow: 600, atp: 614 }, // dayRangePosition = 0.40 < 0.75 & below VWAP
      })
    )
    expect(weakCloseCnc.longGate.permitted).toBe(false)
    expect(weakCloseCnc.longGate.reason).toContain('dayRangePosition')
    expect(weakCloseCnc.longGate.reason).toContain('above VWAP')

    const validBtstCnc = scoper.computePreFlightGates(createEquityInput())
    expect(validBtstCnc.allowedActions).toEqual(['BUY_EQUITY', 'NONE'])
  })

  it('counts elapsed NSE Mon-Fri trading days accurately across weekends', () => {
    const fridayEntry = '2026-12-04T09:15:00.000Z' // Fri 14:45 IST
    expect(countElapsedNseTradingDays(fridayEntry, '2026-12-04T09:50:00.000Z')).toBe(0)
    expect(countElapsedNseTradingDays(fridayEntry, '2026-12-07T04:00:00.000Z')).toBe(1) // Mon 09:30 IST
    expect(countElapsedNseTradingDays(fridayEntry, '2026-12-09T09:35:00.000Z')).toBe(3) // Wed 15:05 IST
  })
})

describe('PaperTrader Dedicated CNC BTST / 3-Day Swing Controls', () => {
  let paperTrader: PaperTrader
  const mockRepo: any = {
    getOpenTrades: vi.fn().mockResolvedValue([]),
    getTodaysTrades: vi.fn().mockResolvedValue([]),
    insertTrade: vi.fn().mockResolvedValue(undefined),
    closeTrade: vi.fn().mockResolvedValue(undefined),
    recordPartialExit: vi.fn().mockResolvedValue(undefined),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.EQUITY_RISK_PER_TRADE = '1500'
    paperTrader = new PaperTrader('test_btst_user', null as any, mockRepo, null as any)
  })

  it('clamps CNC swing stop-loss to 1.5%-2.0%, sizes shares against the SL floor, and books 50% T1 partial', async () => {
    const res = await paperTrader.placeOrder({
      symbol: 'APLAPOLLO',
      token: 257801,
      side: 'BUY',
      quantity: 1,
      price: 1000,
      context: {
        assetClass: 'EQUITY',
        product: 'CNC',
        aiStopLoss: 995, // Too tight (-0.5%) -> clamped/defaulted to -1.75% (982.50) & sized against >= 1.5%
        aiTarget: 1050,
      },
    })

    expect(res.success).toBe(true)
    const pos = paperTrader.getAllPositions().find((p) => p.symbol === 'APLAPOLLO')
    expect(pos?.aiStopLoss).toBe(982.5)
    expect(pos?.quantity).toBe(100) // ₹1500 / max(|1000-995|, 1000*0.015=15) = 100 shares

    expect(pos?.t1Target).toBeDefined()
    expect(pos?.t1Qty).toBe(50)

    await paperTrader.updatePrice(257801, pos!.t1Target!)
    const afterT1 = paperTrader.getAllPositions().find((p) => p.symbol === 'APLAPOLLO')
    expect(afterT1?.t1Hit).toBe(true)
    expect(afterT1?.quantity).toBe(50)
    expect(afterT1?.aiStopLoss).toBeGreaterThanOrEqual(1000)
  })

  it('enforces 3-slot overnight CNC cap while leaving MIS slots unaffected', async () => {
    const placeCnc = (symbol: string, token: number) =>
      paperTrader.placeOrder({
        symbol,
        token,
        side: 'BUY',
        quantity: 10,
        price: 500,
        context: { assetClass: 'EQUITY', product: 'CNC', aiStopLoss: 491.25 },
      })

    expect((await placeCnc('STOCK_A', 101)).success).toBe(true)
    expect((await placeCnc('STOCK_B', 102)).success).toBe(true)
    expect((await placeCnc('STOCK_C', 103)).success).toBe(true)

    const fourthCnc = await placeCnc('STOCK_D', 104)
    expect(fourthCnc.success).toBe(false)
    expect(fourthCnc.error).toContain('Maximum overnight CNC positions reached')

    const misAlongside = await paperTrader.placeOrder({
      symbol: 'STOCK_MIS_OK',
      token: 105,
      side: 'BUY',
      quantity: 10,
      price: 500,
      context: { assetClass: 'EQUITY', product: 'MIS', aiStopLoss: 497 },
    })
    expect(misAlongside.success).toBe(true)
  })

  it('holds CNC across Day-2 and triggers hard T+3 15:00 IST time-stop expiry', async () => {
    await paperTrader.placeOrder({
      symbol: 'AMBUJACEM',
      token: 325121,
      side: 'BUY',
      quantity: 20,
      price: 620,
      context: { assetClass: 'EQUITY', product: 'CNC', aiStopLoss: 609 },
    })

    const pos = paperTrader.getAllPositions().find((p) => p.symbol === 'AMBUJACEM')!
    pos.timestamp = new Date('2026-12-02T09:15:00.000Z') // Wed 14:45 IST (Day-0)
    pos.currentPrice = 626

    const day2Expired = await paperTrader.enforceCncSwingTimeStops(new Date('2026-12-04T09:45:00.000Z')) // Fri 15:15 IST (T+2)
    expect(day2Expired).toHaveLength(0)
    expect(paperTrader.getAllPositions().find((p) => p.symbol === 'AMBUJACEM')).toBeDefined()

    const beforeCutoff = await paperTrader.enforceCncSwingTimeStops(new Date('2026-12-07T09:15:00.000Z')) // Mon 14:45 IST (T+3 < 15:00)
    expect(beforeCutoff).toHaveLength(0)

    const atExpiry = await paperTrader.enforceCncSwingTimeStops(new Date('2026-12-07T09:32:00.000Z')) // Mon 15:02 IST (T+3 >= 15:00)
    expect(atExpiry).toHaveLength(1)
    expect(paperTrader.getAllPositions().find((p) => p.symbol === 'AMBUJACEM')).toBeUndefined()
  })
})

describe('PaperTrader Profile-Configured Daily Realized Loss Kill-Switch', () => {
  let paperTrader: PaperTrader
  const mockRepo: any = {
    getOpenTrades: vi.fn().mockResolvedValue([]),
    getTodaysTrades: vi.fn().mockResolvedValue([]),
    insertTrade: vi.fn().mockResolvedValue(undefined),
    closeTrade: vi.fn().mockResolvedValue(undefined),
    recordPartialExit: vi.fn().mockResolvedValue(undefined),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.MAX_DAILY_LOSS
    process.env.EQUITY_RISK_PER_TRADE = '5000'
    paperTrader = new PaperTrader('test_kill_switch_user', null as any, mockRepo, null as any)
  })

  it('halts new entries only on realized P&L crossing profile maxDailyLoss (ignores open unrealized loss) and supports mid-session updates', async () => {
    paperTrader.configurePool({ maxDailyLoss: 3000 })
    expect(paperTrader.getMaxDailyLoss()).toBe(-3000)

    const openRes = await paperTrader.placeOrder({
      symbol: 'REALIZED_GUARD_CNC',
      token: 901001,
      side: 'BUY',
      quantity: 1,
      price: 500,
      context: { assetClass: 'EQUITY', product: 'CNC', aiStopLoss: 490 }, // 500 qty (₹10 SL * 500 = ₹5000 risk)
    })
    expect(openRes.success).toBe(true)

    // Deep unrealized drawdown (-₹4,000) ABOVE stop-loss (492 > 490): must NOT halt because realized P&L is ₹0
    await paperTrader.updatePrice(901001, 492)
    const openPos = paperTrader.getAllPositions().find((p) => p.symbol === 'REALIZED_GUARD_CNC')
    expect(openPos?.unrealizedPnL).toBe(-4000)
    expect(paperTrader.isTradingHalted()).toBe(false)

    const secondEntryAllowed = await paperTrader.placeOrder({
      symbol: 'OPEN_UNREALIZED_OK',
      token: 901002,
      side: 'BUY',
      quantity: 1,
      price: 500,
      context: { assetClass: 'EQUITY', product: 'MIS', aiStopLoss: 497 },
    })
    expect(secondEntryAllowed.success).toBe(true)

    // Close first trade at -₹3,200 realized loss -> crosses -₹3,000 profile kill-switch
    const closeLoss = await paperTrader.placeOrder({
      symbol: 'REALIZED_GUARD_CNC',
      token: 901001,
      side: 'SELL',
      quantity: 500,
      price: 493.6,
    })
    expect(closeLoss.success).toBe(true)

    const blockedAfterLoss = await paperTrader.placeOrder({
      symbol: 'HALTED_NEXT_TRADE',
      token: 901003,
      side: 'BUY',
      quantity: 1,
      price: 500,
      context: { assetClass: 'EQUITY', product: 'MIS', aiStopLoss: 497 },
    })
    expect(blockedAfterLoss.success).toBe(false)
    expect(blockedAfterLoss.error).toContain('Trading halted for the day')
    expect(paperTrader.isTradingHalted()).toBe(true)

    // Raising profile limit mid-session to ₹5,000 un-halts immediately
    paperTrader.configurePool({ maxDailyLoss: 5000 })
    expect(paperTrader.getMaxDailyLoss()).toBe(-5000)
    expect(paperTrader.isTradingHalted()).toBe(false)

    const unhaltedEntry = await paperTrader.placeOrder({
      symbol: 'UNHALTED_TRADE',
      token: 901003,
      side: 'BUY',
      quantity: 1,
      price: 500,
      context: { assetClass: 'EQUITY', product: 'MIS', aiStopLoss: 497 },
    })
    expect(unhaltedEntry.success).toBe(true)

    // Clearing profile maxDailyLoss (null) falls back to default (-20000)
    paperTrader.configurePool({ maxDailyLoss: null })
    expect(paperTrader.getMaxDailyLoss()).toBe(-20000)
  })
})

describe('Asset-Class Position Guardian Routing, Option SL Guard & Counter-Trend Equity Flip Guard', () => {
  it('blocks counter-trend SELL_EQUITY on COFORGE-style bullish uptrend above VWAP with overbought RSI', () => {
    const scoper = new CashEquityBlackboardScoper()
    const gates = scoper.computePreFlightGates(
      createEquityInput({
        symbol: 'COFORGE',
        holdingMode: 'MIS',
        time: '11:26:00',
        tf15m: {
          timeframe: '15m',
          price: 2221,
          vwap: 2195,
          rsi: 78.74,
          support: 2180,
          resistance: 2235,
          atr14: 18,
          trend: 'bullish',
        },
        microstructure: { dayHigh: 2225, dayLow: 2150, atp: 2198 },
        benchmark: { symbol: 'NIFTY', trend15m: 'SIDEWAYS', changePct: 0.05 },
      })
    )
    expect(gates.longGate.permitted).toBe(false)
    expect(gates.shortGate.permitted).toBe(false)
    expect(gates.shortGate.reason).toContain('Counter-trend flip guard')
    expect(gates.isBlocked).toBe(true)
  })

  it('routes evaluatePosition by assetClass to CashEquityMAS, StockOptionsMAS, and IndexOptionsMAS', async () => {
    const mockLlm = {
      manageCashEquityPositionWithMAS: vi.fn().mockResolvedValue({
        decision: 'UPDATE_SL',
        newStopLoss: 2238,
        reason: 'equity trail',
        confidence: 82,
      }),
      manageStockOptionPositionWithMAS: vi.fn().mockResolvedValue({
        decision: 'HOLD',
        newStopLoss: null,
        reason: 'stock option hold',
        confidence: 80,
      }),
      manageIndexPositionWithMAS: vi.fn().mockResolvedValue({
        decision: 'UPDATE_SL',
        newIndexStopLoss: 25760,
        reason: 'index trail',
        confidence: 85,
      }),
    }

    const service = new TradeAnalysisService(mockLlm as any)
    vi.spyOn(service as any, 'fetchPositionEvalInputs').mockResolvedValue([
      {
        candles1d: Array(20).fill({ time: 1, open: 100, high: 105, low: 95, close: 102, volume: 1000 }),
        candles1h: [{ time: 1, open: 100, high: 105, low: 95, close: 102, volume: 1000 }],
        candles30m: [{ time: 1, open: 100, high: 105, low: 95, close: 102, volume: 1000 }],
        candles15m: [{ time: 1, open: 100, high: 105, low: 95, close: 102, volume: 1000 }],
        candles5m: [{ time: 1, open: 100, high: 105, low: 95, close: 102, volume: 1000 }],
      },
      { current: 15, change: 0, sentiment: 'normal' },
      { quotes: {}, finalOptions: [] },
    ])
    vi.spyOn(service as any, 'resolvePositionAgentType').mockResolvedValue('SCALPER')

    const eqRes = await service.evaluatePosition(
      null,
      'COFORGE',
      { symbol: 'COFORGE', assetClass: 'EQUITY', side: 'SELL', quantity: 50, avgEntryPrice: 2221 } as any,
      undefined,
      'user-1'
    )
    expect(mockLlm.manageCashEquityPositionWithMAS).toHaveBeenCalledTimes(1)
    expect(mockLlm.manageIndexPositionWithMAS).not.toHaveBeenCalled()
    expect(eqRes.decision.newIndexStopLoss).toBe(2238)

    const optRes = await service.evaluatePosition(
      null,
      'HDFCLIFE26DEC590CE',
      {
        symbol: 'HDFCLIFE26DEC590CE',
        assetClass: 'STOCK_OPTION',
        side: 'BUY',
        quantity: 1100,
        avgEntryPrice: 13.05,
      } as any,
      undefined,
      'user-1'
    )
    expect(mockLlm.manageStockOptionPositionWithMAS).toHaveBeenCalledTimes(1)
    expect(optRes.decision.reason).toBe('stock option hold')

    const idxRes = await service.evaluatePosition(
      null,
      'NIFTY26DEC25800CE',
      { symbol: 'NIFTY26DEC25800CE', assetClass: 'INDEX_OPTION', side: 'BUY', quantity: 75, avgEntryPrice: 120 } as any,
      undefined,
      'user-1'
    )
    expect(mockLlm.manageIndexPositionWithMAS).toHaveBeenCalledTimes(1)
    expect(idxRes.decision.newIndexStopLoss).toBe(25760)
  })

  it('prevents hair-trigger option SL tightening before +5% gain and enforces monotonic equity SL updates', async () => {
    const mockRepo: any = {
      getOpenTrades: vi.fn().mockResolvedValue([]),
      getTodaysTrades: vi.fn().mockResolvedValue([]),
      insertTrade: vi.fn().mockResolvedValue(undefined),
      closeTrade: vi.fn().mockResolvedValue(undefined),
      recordPartialExit: vi.fn().mockResolvedValue(undefined),
    }
    const trader = new PaperTrader('test_trail_user', null as any, mockRepo, null as any)

    // HDFCLIFE scenario: entry 13.05, current 13.25 (+1.53% < +5%), SL 10.44 -> must NOT jump to 13.00 (-0.38%)
    const optPos: any = {
      symbol: 'HDFCLIFE26DEC590CE',
      assetClass: 'STOCK_OPTION',
      side: 'BUY',
      avgEntryPrice: 13.05,
      currentPrice: 13.25,
      aiStopLoss: 10.44,
    }
    ;(trader as any).applyTrailingStopUpdate(optPos, { newIndexStopLoss: 12.99, riskRewardRatio: 2 }, 582, 'SCALPER')
    expect(optPos.aiStopLoss).toBeLessThanOrEqual(Number((13.05 * 0.92).toFixed(2))) // Capped at <= -8% (12.01) while < +5% gain

    // Equity SELL trailing SL tightens strictly below prior SL and stays above currentPrice
    const eqShortPos: any = {
      symbol: 'COFORGE',
      assetClass: 'EQUITY',
      side: 'SELL',
      avgEntryPrice: 2221,
      currentPrice: 2212,
      aiStopLoss: 2244,
    }
    ;(trader as any).applyTrailingStopUpdate(eqShortPos, { newIndexStopLoss: 2232 }, 2212, 'SCALPER')
    expect(eqShortPos.aiStopLoss).toBe(2232)
    ;(trader as any).applyTrailingStopUpdate(eqShortPos, { newIndexStopLoss: 2208 }, 2212, 'SCALPER') // Invalid (< currentPrice) ignored
    expect(eqShortPos.aiStopLoss).toBe(2232)
  })
})

describe('IndexOptionsMAS Symmetric Breakout/Breakdown & Critic Geometry Guard', () => {
  function createIndexInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      symbol: 'NIFTY',
      mode: 'intraday',
      time: '14:57:00',
      vix: { current: 15.1 },
      tf1h: {
        timeframe: '1h',
        price: 25795,
        vwap: 25750,
        rsi: 58,
        support: 25680,
        resistance: 25794,
        atr14: 45,
        trend: 'bullish',
      },
      tf30m: {
        timeframe: '30m',
        price: 25795,
        vwap: 25750,
        rsi: 59,
        support: 25700,
        resistance: 25794,
        atr14: 32,
        trend: 'bullish',
      },
      tf15m: {
        timeframe: '15m',
        price: 25783,
        vwap: 25748,
        vwapZScore: 2.8,
        rsi: 62,
        support: 25677,
        resistance: 25794,
        atr14: 25,
        trend: 'sideways',
      },
      tf5m: {
        timeframe: '5m',
        price: 25795,
        vwap: 25765,
        rsi: 66,
        support: 25740,
        resistance: 25795,
        atr14: 15,
        trend: 'bullish',
      },
      gtiScore: { composite: 0.45, classification: 'BULLISH_ACCUMULATION', confidence: 90 },
      reversalScore: { bullish: 3, bearish: 2 },
      liveContext: { reason: 'Price broke Resistance', tick: { last_price: 25795 } },
      ...overrides,
    }
  }

  it('unlocks BUY_CE on upside breakouts and BUY_PE on downside breakdowns during SCALPER post-chop regimes while preserving blowoff guards', () => {
    const scoper = new IndexOptionsBlackboardScoper()

    // Upside breakout (zScore +2.8 > +2.0): scalperAllowedActions blocks CE, but live breakout unlocks trendAllowedActions (BUY_CE)
    const bullBreakout = scoper.computePreFlightGates(createIndexInput(), 'SCALPER')
    expect(bullBreakout.scalperAllowedActions).not.toContain('BUY_CE')
    expect(bullBreakout.allowedActions).toContain('BUY_CE')
    expect(bullBreakout.blockReasons.some((r) => r.includes('blocks SCALPER'))).toBe(false)

    // Extreme upside blowoff (5m RSI = 82) MUST still block BUY_CE
    const bullBlowoff = scoper.computePreFlightGates(
      createIndexInput({
        tf5m: { timeframe: '5m', price: 25850, vwap: 25760, rsi: 82, atr14: 15 },
      }),
      'SCALPER'
    )
    expect(bullBlowoff.allowedActions).not.toContain('BUY_CE')

    // Downside breakdown (zScore -2.8 < -2.0): symmetric unlock permits BUY_PE
    const bearBreakdown = scoper.computePreFlightGates(
      createIndexInput({
        tf15m: {
          timeframe: '15m',
          price: 25672,
          vwap: 25740,
          vwapZScore: -2.8,
          rsi: 38,
          support: 25677,
          resistance: 25760,
          atr14: 25,
          trend: 'sideways',
        },
        tf5m: { timeframe: '5m', price: 25660, vwap: 25710, rsi: 34, atr14: 15 },
        gtiScore: { composite: -0.45, classification: 'BEARISH_DISTRIBUTION', confidence: 90 },
        liveContext: { reason: 'Price broke Support', tick: { last_price: 25660 } },
      }),
      'SCALPER'
    )
    expect(bearBreakdown.scalperAllowedActions).not.toContain('BUY_PE')
    expect(bearBreakdown.allowedActions).toContain('BUY_PE')

    // Extreme downside blowoff (5m RSI = 18) MUST still block BUY_PE
    const bearBlowoff = scoper.computePreFlightGates(
      createIndexInput({
        tf15m: { timeframe: '15m', price: 25640, vwap: 25740, vwapZScore: -3.2, rsi: 22, atr14: 25 },
        tf5m: { timeframe: '5m', price: 25635, vwap: 25710, rsi: 18, atr14: 15 },
        gtiScore: { composite: -0.45, classification: 'BEARISH_DISTRIBUTION', confidence: 90 },
        liveContext: { reason: 'Break of 5m Swing Low', tick: { last_price: 25635 } },
      }),
      'SCALPER'
    )
    expect(bearBlowoff.allowedActions).not.toContain('BUY_PE')
  })

  it('anchors resolveIndexSpotPrice and symmetric suggested continuation levels to liveTrigger.lastPrice', () => {
    const scoper = new IndexOptionsBlackboardScoper()
    const bullInput = createIndexInput()
    const bearInput = createIndexInput({
      tf15m: {
        timeframe: '15m',
        price: 25672,
        vwap: 25740,
        vwapZScore: -2.8,
        rsi: 38,
        support: 25677,
        resistance: 25760,
        atr14: 25,
        trend: 'sideways',
      },
      gtiScore: { composite: -0.45, classification: 'BEARISH_DISTRIBUTION', confidence: 90 },
      liveContext: { reason: 'Price broke Support', tick: { last_price: 25660 } },
    })

    const bullSlice = scoper.buildStructureSlice(bullInput)
    const bearSlice = scoper.buildStructureSlice(bearInput)
    expect(resolveIndexSpotPrice(bullSlice)).toBe(25795)
    expect(resolveIndexSpotPrice(bearSlice)).toBe(25660)

    const makeBb = (
      slice: ReturnType<typeof scoper.buildStructureSlice>,
      gates: ReturnType<typeof scoper.computePreFlightGates>
    ): IndexOptionsBlackboard =>
      ({
        symbol: 'NIFTY',
        activeAgent: 'SCALPER',
        policy: DEFAULT_INDEX_OPTIONS_POLICY,
        preFlightGates: gates,
        structureSlice: slice,
        optionsSlice: { spotPrice: resolveIndexSpotPrice(slice) },
      }) as unknown as IndexOptionsBlackboard

    const ceGeom = computeSuggestedIndexLevels(
      makeBb(bullSlice, scoper.computePreFlightGates(bullInput, 'SCALPER')),
      'BUY_CE',
      0,
      0
    )
    expect(ceGeom.suggestedEntry).toBe(25795)
    expect(ceGeom.suggestedTargets[0]).toBeGreaterThan(25795)
    expect(ceGeom.suggestedStopLoss).toBeLessThan(25795)

    const peGeom = computeSuggestedIndexLevels(
      makeBb(bearSlice, scoper.computePreFlightGates(bearInput, 'SCALPER')),
      'BUY_PE',
      0,
      0
    )
    expect(peGeom.suggestedEntry).toBe(25660)
    expect(peGeom.suggestedTargets[0]).toBeLessThan(25660)
    expect(peGeom.suggestedStopLoss).toBeGreaterThan(25660)
  })

  it('downgrades Critic geometry-only HARD_VETO to CHALLENGE_REDUCE_SIZE while keeping terminal HARD_VETOs intact, and accepts 5m breakout RSI citations', () => {
    const scoper = new IndexOptionsBlackboardScoper()
    const gates = scoper.computePreFlightGates(createIndexInput(), 'SCALPER')
    const structureSlice = scoper.buildStructureSlice(createIndexInput())
    const critic = new IndexAdversarialCriticAgent()
    const bb = {
      symbol: 'NIFTY',
      activeAgent: 'SCALPER',
      policy: DEFAULT_INDEX_OPTIONS_POLICY,
      preFlightGates: gates,
      structureSlice,
      conflictMatrix: { hasDirectConflict: false },
    } as unknown as IndexOptionsBlackboard

    const geometryVeto = (critic as any).parseReport(
      JSON.stringify({
        verdict: 'HARD_VETO',
        preMortemFailureScenario:
          'Draft target below entry price triggers negative Risk:Reward ratio in SCALPER regime.',
        counterEvidence: ['firstTarget (25780) is below entry (25795)'],
        mandatoryConditions: [],
        reason: 'Invalid risk-reward target placement.',
      }),
      bb
    )
    expect(geometryVeto.verdict).toBe('CHALLENGE_REDUCE_SIZE')
    expect(geometryVeto.mandatoryConditions.some((c: string) => c.includes('verifyFinalIndexTradePlan'))).toBe(true)

    const terminalVeto = (critic as any).parseReport(
      JSON.stringify({
        verdict: 'HARD_VETO',
        preMortemFailureScenario: 'Active Bull Trap at massive resistance wall with conflicting GTI opposition.',
        counterEvidence: ['GTI negative divergence'],
        mandatoryConditions: [],
        reason: 'Structural conflict and bull trap detected.',
      }),
      bb
    )
    expect(terminalVeto.verdict).toBe('HARD_VETO')

    const verifier = new IndexOptionsVerifier()
    const selfCheck = verifier.verifySelfModelOutput({
      bias: 'BULLISH',
      reason: 'Breakout confirmed with 5m RSI 66.',
      citedIndicators: { rsi14: 66, vwap: 25748, support: 25677, resistance: 25794 },
      structure: structureSlice,
      options: { spotPrice: 25795, atmStrike: 25800 } as any,
      macro: {
        gtiScore: { composite: 0.45, classification: 'BULLISH_ACCUMULATION', confidence: 90, components: {} },
      } as any,
    })
    expect(selfCheck.valid).toBe(true)
  })
})
