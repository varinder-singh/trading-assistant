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
