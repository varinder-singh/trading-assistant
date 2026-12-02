import { describe, it, expect, vi } from 'vitest'
import { runAnalysis } from './trade.js'
import * as yahoo from '../data/yahoo.js'
import { LLMService } from '../ai/llm.js'
import * as news from '../data/news.js'
import * as vix from '../data/vix.js'
import * as kiteOptions from '../data/kite-options.js'

vi.mock('../data/yahoo.js')
vi.mock('../ai/llm.js')
vi.mock('../data/news.js')
vi.mock('../data/vix.js')
vi.mock('../data/kite-options.js')
vi.mock('../data/kite-historical.js')
vi.mock('./sentiment.js', () => ({
  analyzeSentiment: vi.fn(() => Promise.resolve({ sentiment: 'positive', confidence: 0.8, reason: 'test' })),
}))
vi.mock('./kite-options.js', () => ({
  analyzeOptions: vi.fn(() => ({ rows: [], atmStrike: 0, flow: 'NEUTRAL' })),
}))

describe('runAnalysis', () => {
  it('should orchestrate multi-timeframe analysis correctly', async () => {
    // Setup mocks
    const mockCandle = { time: 1, open: 100, high: 110, low: 90, close: 105, volume: 1000 }
    vi.mocked(yahoo.getMultiTimeframeCandles).mockResolvedValue({
      candles1d: Array(20).fill(mockCandle),
      candles1h: [mockCandle],
      candles30m: [],
      candles15m: [mockCandle],
      candles5m: [mockCandle],
    })
    vi.mocked(news.getNews).mockResolvedValue([])
    vi.mocked(vix.getIndiaVix).mockResolvedValue({
      current: 15,
      change: 0,
      sentiment: 'normal',
    })
    vi.mocked(kiteOptions.getOptionChain).mockResolvedValue({
      quotes: {},
      finalOptions: [],
      nearestExpiry: '2024-05-30T00:00:00.000Z',
      selectedStrikes: [],
      lotSize: 75,
    })
    vi.mocked(LLMService.prototype.evaluateMarketState).mockResolvedValue({
      activeAgent: 'SCALPER',
      confidence: 100,
      rationale: 'test',
    })
    vi.mocked(LLMService.prototype.analyzeIndexOptionsWithMAS).mockResolvedValue({
      decision: 'BUY',
      setup: 'TRUE_BREAKOUT',
      macroTrend: 'BULLISH',
      instrument: 'OPTIONS',
      optionAction: 'BUY_CE',
      strike: 22500,
      reason: 'test',
      confidence: 90,
      entry: 100,
      stopLoss: 90,
      targets: [120],
      riskRewardRatio: 2,
    })

    const result = await runAnalysis({ getInstruments: vi.fn().mockResolvedValue([]) } as any, 'NIFTY', 'intraday')

    expect(result.tf1h).toBeDefined()
    expect(result.tf15m).toBeDefined()
    expect(result.tf5m).toBeDefined()
    expect(result.aiDecision?.decision).toBe('BUY')
    expect(LLMService.prototype.analyzeIndexOptionsWithMAS).toHaveBeenCalledWith(
      expect.objectContaining({
        tf1h: expect.any(Object),
        tf15m: expect.any(Object),
        tf5m: expect.any(Object),
      }),
      'SCALPER',
      expect.any(String)
    )
  })
})
