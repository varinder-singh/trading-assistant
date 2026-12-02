import { describe, expect, it, vi } from 'vitest'
import { PaperTrader } from '../src/execution/paper-trader.js'
import { parseOptionalPositiveNumber, resolveAssetRiskBudget } from '../src/execution/risk-budget.js'

describe('User Capital & Per-Trade Risk Budget Control', () => {
  it('resolves explicit risk, 100% allocated capital fallback, and uncapped default across all asset classes', () => {
    // 1. Neither capital nor risk set -> uncapped (null), zero hardcoded 2000 cap
    expect(resolveAssetRiskBudget({}, 'STOCK_OPTION')).toEqual({
      assetClass: 'STOCK_OPTION',
      allocatedCapital: null,
      maxRiskPerTrade: null,
      isUncapped: true,
    })

    // 2. Capital set with blank/null risk -> 100% of allocated capital is at risk
    expect(
      resolveAssetRiskBudget({ stockOptionsCapital: '25000', stockOptionsRiskPerTrade: null }, 'STOCK_OPTION')
    ).toEqual({
      assetClass: 'STOCK_OPTION',
      allocatedCapital: 25000,
      maxRiskPerTrade: 25000,
      isUncapped: false,
    })

    // 3. Explicit risk set lower than capital -> caps at explicit risk
    expect(
      resolveAssetRiskBudget({ indexOptionsCapital: 50000, indexOptionsRiskPerTrade: 5000 }, 'INDEX_OPTION')
    ).toEqual({
      assetClass: 'INDEX_OPTION',
      allocatedCapital: 50000,
      maxRiskPerTrade: 5000,
      isUncapped: false,
    })

    // 4. Explicit risk set higher than allocated capital -> bounded by allocated capital
    expect(resolveAssetRiskBudget({ equityCapital: 10000, equityRiskPerTrade: 15000 }, 'EQUITY')).toEqual({
      assetClass: 'EQUITY',
      allocatedCapital: 10000,
      maxRiskPerTrade: 10000,
      isUncapped: false,
    })

    expect(parseOptionalPositiveNumber('')).toBeNull()
    expect(parseOptionalPositiveNumber(0)).toBeNull()
    expect(parseOptionalPositiveNumber('7500')).toBe(7500)
  })

  it('PaperTrader enforces mid-session capital & risk updates live per asset class', async () => {
    const mockRepo = {
      getOpenTrades: vi.fn().mockResolvedValue([]),
      getTodaysTrades: vi.fn().mockResolvedValue([]),
      insertTrade: vi.fn().mockResolvedValue(undefined),
      closeTrade: vi.fn().mockResolvedValue(undefined),
      recordPartialExit: vi.fn().mockResolvedValue(undefined),
    } as never
    const trader = new PaperTrader('user-capital-test', null as never, mockRepo, null as never)

    // Initially uncapped for Stock Options; configure ₹10,000 capital and ₹6,000 max risk mid-session
    trader.configurePool({
      stockOptionsCapital: 10000,
      stockOptionsRiskPerTrade: null, // 100% of capital = ₹10,000 risk allowed
      equityCapital: 20000,
      equityRiskPerTrade: 4000,
    })

    expect(trader.getAssetRiskBudget('STOCK_OPTION').maxRiskPerTrade).toBe(10000)
    expect(trader.getAssetRiskBudget('EQUITY').maxRiskPerTrade).toBe(4000)

    // Place a Stock Option within ₹10,000 capital (250 * ₹30 = ₹7,500 deployed)
    const firstOpt = await trader.placeOrder({
      symbol: 'RELIANCE26DEC2900CE',
      token: 101,
      side: 'BUY',
      quantity: 1,
      price: 30,
      context: {
        assetClass: 'STOCK_OPTION',
        product: 'MIS',
        lotSize: 250,
        aiStopLoss: 24,
        aiTarget: 42,
      },
    })
    expect(firstOpt.success).toBe(true)
    expect(trader.getDeployedCapital('STOCK_OPTION')).toBe(7500)

    // Second Stock Option costs 200 * ₹25 = ₹5,000 -> exceeds remaining ₹2,500 of ₹10,000 cap!
    const secondOpt = await trader.placeOrder({
      symbol: 'INFY26DEC1600CE',
      token: 102,
      side: 'BUY',
      quantity: 1,
      price: 25,
      context: {
        assetClass: 'STOCK_OPTION',
        product: 'MIS',
        lotSize: 200,
        aiStopLoss: 20,
        aiTarget: 35,
      },
    })
    expect(secondOpt.success).toBe(false)
    expect(secondOpt.error).toContain('Allocated capital limit exceeded')

    // Mid-day user increase of Stock Option capital to ₹20,000 allows the second order immediately!
    trader.configurePool({ stockOptionsCapital: 20000 })
    const retryOpt = await trader.placeOrder({
      symbol: 'INFY26DEC1600CE',
      token: 102,
      side: 'BUY',
      quantity: 1,
      price: 25,
      context: {
        assetClass: 'STOCK_OPTION',
        product: 'MIS',
        lotSize: 200,
        aiStopLoss: 20,
        aiTarget: 35,
      },
    })
    expect(retryOpt.success).toBe(true)
    expect(trader.getDeployedCapital('STOCK_OPTION')).toBe(12500)
  })
})
