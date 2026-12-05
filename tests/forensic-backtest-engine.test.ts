import { describe, expect, it, vi } from 'vitest'
import {
  clampValue,
  computeMean,
  computePctChange,
  computeStdDev,
  computeTrimmedMean,
  parseIstTimestampMs,
} from '../src/backtest/math.js'
import { TradeForensicReplayEngine } from '../src/backtest/forensic-replay-engine.js'
import { DEFAULT_STRATEGY_VARIANTS, StrategyBacktestRunner } from '../src/backtest/strategy-backtest-runner.js'
import { StrategyDeviationCalibrator } from '../src/backtest/strategy-deviation-calibrator.js'
import { ZerodhaCandleHarvester } from '../src/backtest/zerodha-candle-harvester.js'
import type { ArchivedTradeRecord, ForensicCandle } from '../src/backtest/types.js'
import { clearInstrumentCache } from '../src/data/instrument-classifier.js'
import { extractUnderlyingSymbol } from '../src/utils/symbol.js'

const DATE = '2026-12-04'

function makeCandle(params: {
  symbol: string
  token: number
  role: ForensicCandle['instrumentRole']
  clock: string
  open: number
  high: number
  low: number
  close: number
}): ForensicCandle {
  return {
    tradingDate: DATE,
    symbol: params.symbol,
    instrumentToken: params.token,
    instrumentRole: params.role,
    intervalMins: 1,
    candleTimeMs: parseIstTimestampMs(DATE, params.clock),
    open: params.open,
    high: params.high,
    low: params.low,
    close: params.close,
    volume: 1000,
    oi: 5000,
  }
}

function makeArchivedTrade(overrides: Partial<ArchivedTradeRecord> = {}): ArchivedTradeRecord {
  const openedAtMs = parseIstTimestampMs(DATE, '10:00:00')
  const closedAtMs = parseIstTimestampMs(DATE, '10:05:00')
  return {
    id: 't-1',
    userId: 'u-1',
    tradingDate: DATE,
    symbol: 'TEST26DEC1000CE',
    underlyingSymbol: 'TEST',
    instrumentToken: 9001,
    assetClass: 'STOCK_OPTION',
    side: 'BUY',
    setup: 'BUY_CE',
    quantity: 100,
    strikePrice: 1000,
    entryPrice: 100,
    exitPrice: 101,
    realizedPnl: 100,
    realizedPnlPct: 1.0,
    openedAtMs,
    closedAtMs,
    rsi15m: 55,
    trend15m: 'bullish',
    vixLevel: 15,
    confidence: 85,
    exitReason: 'Trailing Stop Hit (Locked Profit)',
    recordedPeakPrice: 106,
    recordedMaxUnrealizedPnl: 600,
    aiOptionStopLoss: 80,
    aiOptionTarget: 130,
    underlyingEntryPrice: 1000,
    underlyingStopLoss: 990,
    underlyingTargets: [1020],
    ...overrides,
  }
}

describe('Forensic Math & Symbol Utilities', () => {
  it('computes mean, trimmed mean, std dev, pct change, and clamps accurately', () => {
    expect(computeMean([10, 20, 30])).toBe(20)
    expect(computeTrimmedMean([1, 10, 12, 14, 100], 0.2)).toBe(12)
    expect(computeStdDev([10, 10, 10])).toBe(0)
    expect(computeStdDev([10, 20])).toBe(7.0711)
    expect(computePctChange(115, 100)).toBe(15)
    expect(clampValue(100, 25, 60)).toBe(60)
    expect(extractUnderlyingSymbol('ICICIBANK26DEC1650CE')).toBe('ICICIBANK')
  })
})

describe('TradeForensicReplayEngine & Post-Exit Continuation', () => {
  it('detects PREMATURE_SHAKEOUT and computes +15m/+30m/+60m/EOD post-exit MFE', () => {
    const trade = makeArchivedTrade()
    const candles: ForensicCandle[] = [
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:01:00',
        open: 100,
        high: 106,
        low: 99,
        close: 105,
      }),
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:05:00',
        open: 105,
        high: 105,
        low: 100.5,
        close: 101,
      }),
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:15:00',
        open: 102,
        high: 118,
        low: 101,
        close: 116,
      }),
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:50:00',
        open: 116,
        high: 132,
        low: 114,
        close: 130,
      }),
      makeCandle({
        symbol: 'TEST',
        token: 1001,
        role: 'UNDERLYING',
        clock: '10:05:00',
        open: 1000,
        high: 1005,
        low: 998,
        close: 1004,
      }),
    ]

    const engine = new TradeForensicReplayEngine()
    const [replay] = engine.replayBatch([trade], candles)
    expect(replay).toBeDefined()
    expect(replay?.outcomeClass).toBe('PREMATURE_SHAKEOUT')
    expect(replay?.sessionPostEntryMfePct).toBe(32)
    expect(replay?.didExceedPredictedTarget).toBe(true)

    const w15 = replay?.postExitWindows.find((w) => w.windowLabel === '15m')
    const wEod = replay?.postExitWindows.find((w) => w.windowLabel === 'EOD')
    expect(w15?.highPrice).toBe(118)
    expect(wEod?.highPrice).toBe(132)
    expect(replay?.deviations.exitCaptureDeviationPct).toBe(-31)
    expect(replay?.deviations.postExitContinuationPct).toBeGreaterThan(30)
  })

  it('classifies DEAD_ON_ARRIVAL and simulates early underlying stop exit savings', () => {
    const trade = makeArchivedTrade({
      id: 't-doa',
      symbol: 'BAD26DEC500PE',
      underlyingSymbol: 'BAD',
      instrumentToken: 9002,
      setup: 'BUY_PE',
      entryPrice: 20,
      exitPrice: 16,
      realizedPnl: -400,
      realizedPnlPct: -20,
      exitReason: 'Stop-Loss hit',
      recordedPeakPrice: 20,
      underlyingEntryPrice: 500,
      underlyingStopLoss: 505,
      closedAtMs: parseIstTimestampMs(DATE, '10:30:00'),
    })

    const candles: ForensicCandle[] = [
      makeCandle({
        symbol: 'BAD',
        token: 1002,
        role: 'UNDERLYING',
        clock: '10:04:00',
        open: 500,
        high: 506,
        low: 499,
        close: 505.5,
      }),
      makeCandle({
        symbol: 'BAD26DEC500PE',
        token: 9002,
        role: 'OPTION',
        clock: '10:04:00',
        open: 20,
        high: 20,
        low: 18.8,
        close: 19,
      }),
      makeCandle({
        symbol: 'BAD26DEC500PE',
        token: 9002,
        role: 'OPTION',
        clock: '10:30:00',
        open: 17,
        high: 17,
        low: 15.8,
        close: 16,
      }),
    ]

    const engine = new TradeForensicReplayEngine()
    const [replay] = engine.replayBatch([trade], candles)
    expect(replay?.outcomeClass).toBe('DEAD_ON_ARRIVAL')
    expect(replay?.underlyingStopCrossedAtMs).toBe(parseIstTimestampMs(DATE, '10:04:00'))
    expect(replay?.simulatedUnderlyingSlPnl).toBe(-100)
    expect(replay?.deviations.stopLossDeviationPct).toBe(-15)
  })
})

describe('StrategyBacktestRunner & StrategyDeviationCalibrator', () => {
  it('evaluates WIDER_RATCHET, UNDERLYING_SL_GUARD, STRICT_RSI_35_65, and BENCHMARK_ALIGNED accurately', () => {
    const shakeoutTrade = makeArchivedTrade({ id: 't-win' })
    const chasedTrade = makeArchivedTrade({
      id: 't-chased',
      symbol: 'CHASED26DEC500PE',
      underlyingSymbol: 'CHASED',
      instrumentToken: 9003,
      setup: 'BUY_PE',
      rsi15m: 28,
      entryPrice: 50,
      exitPrice: 40,
      realizedPnl: -1000,
      realizedPnlPct: -20,
      closedAtMs: parseIstTimestampMs(DATE, '10:35:00'),
      underlyingStopLoss: 505,
    })

    const candles: ForensicCandle[] = [
      // Shakeout option hits 106 -> pulls back to 101 -> runs to 130
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:01:00',
        open: 100,
        high: 106,
        low: 99,
        close: 105,
      }),
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:05:00',
        open: 105,
        high: 105,
        low: 100.5,
        close: 104,
      }),
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:15:00',
        open: 104,
        high: 130,
        low: 104,
        close: 128,
      }),
      makeCandle({
        symbol: 'TEST26DEC1000CE',
        token: 9001,
        role: 'OPTION',
        clock: '10:25:00',
        open: 128,
        high: 128,
        low: 118,
        close: 120,
      }),
      // Chased PE hits underlying stop at 10:03 then drops to 40
      makeCandle({
        symbol: 'CHASED',
        token: 1003,
        role: 'UNDERLYING',
        clock: '10:03:00',
        open: 500,
        high: 506,
        low: 499,
        close: 505.5,
      }),
      makeCandle({
        symbol: 'CHASED26DEC500PE',
        token: 9003,
        role: 'OPTION',
        clock: '10:03:00',
        open: 50,
        high: 50,
        low: 48,
        close: 48,
      }),
      makeCandle({
        symbol: 'CHASED26DEC500PE',
        token: 9003,
        role: 'OPTION',
        clock: '10:35:00',
        open: 42,
        high: 42,
        low: 39.5,
        close: 40,
      }),
      // NIFTY bullish +0.4%
      makeCandle({
        symbol: 'NIFTY',
        token: 256265,
        role: 'BENCHMARK',
        clock: '09:15:00',
        open: 25000,
        high: 25020,
        low: 24990,
        close: 25010,
      }),
      makeCandle({
        symbol: 'NIFTY',
        token: 256265,
        role: 'BENCHMARK',
        clock: '09:59:00',
        open: 25090,
        high: 25110,
        low: 25080,
        close: 25100,
      }),
    ]

    const runner = new StrategyBacktestRunner()
    const summaries = runner.evaluateVariants([shakeoutTrade, chasedTrade], candles, DEFAULT_STRATEGY_VARIANTS)

    const baseline = summaries.find((s) => s.variantId === 'BASELINE_LIVE')!
    const wider = summaries.find((s) => s.variantId === 'WIDER_RATCHET')!
    const undSl = summaries.find((s) => s.variantId === 'UNDERLYING_SL_GUARD')!
    const strictRsi = summaries.find((s) => s.variantId === 'STRICT_RSI_35_65')!
    const bench = summaries.find((s) => s.variantId === 'BENCHMARK_ALIGNED')!

    expect(baseline.netPnl).toBeLessThan(wider.netPnl)
    expect(undSl.netPnl).toBeGreaterThan(baseline.netPnl)
    expect(strictRsi.skippedCount).toBe(1)
    expect(bench.skippedCount).toBe(1)

    const replays = new TradeForensicReplayEngine().replayBatch([shakeoutTrade, chasedTrade], candles)
    const calibration = new StrategyDeviationCalibrator().calibrate(replays, summaries)
    expect(calibration.sampleSize).toBe(2)
    expect(calibration.sufficiency).toBe('INSUFFICIENT_SAMPLE')
    expect(calibration.suggestedRatchetArmingPct).toBeGreaterThanOrEqual(0.05)
    expect(calibration.suggestedRatchetArmingPct).toBeLessThanOrEqual(0.15)
    expect(calibration.suggestedStagnationMins).toBeGreaterThanOrEqual(25)
    expect(calibration.suggestedStagnationMins).toBeLessThanOrEqual(60)
  })
})

describe('ZerodhaCandleHarvester', () => {
  it('resolves option, underlying, NIFTY spot and nearest NIFTY future tokens and saves deduplicated candles', async () => {
    clearInstrumentCache()
    const futureExpiry = new Date('2026-12-31T00:00:00Z')
    const mockKc = {
      getInstruments: vi.fn().mockImplementation(async (segment: 'NSE' | 'NFO') => {
        if (segment === 'NSE') {
          return [
            { tradingsymbol: 'TEST', name: 'TEST', instrument_token: 1001 },
            { tradingsymbol: 'NIFTY 50', name: 'NIFTY 50', instrument_token: 256265 },
          ]
        }
        return [
          {
            tradingsymbol: 'NIFTY26DECFUT',
            name: 'NIFTY',
            segment: 'NFO-FUT',
            instrument_token: 555001,
            expiry: futureExpiry,
          },
        ]
      }),
      getHistoricalData: vi
        .fn()
        .mockResolvedValue([
          { date: '2026-12-04T09:15:00+05:30', open: 100, high: 102, low: 99, close: 101, volume: 500, oi: 1000 },
        ]),
    }
    const saveCandles = vi.fn().mockImplementation(async (c: ForensicCandle[]) => c.length)
    const mockRepo = { saveCandles }

    const harvester = new ZerodhaCandleHarvester(mockKc as never, mockRepo as never, 0)
    const saved = await harvester.harvestForTrades(DATE, [makeArchivedTrade()])

    // Option 9001 + Underlying 1001 + NIFTY spot 256265 + NIFTY FUT 555001 = 4 instruments * 1 candle = 4
    expect(mockKc.getHistoricalData).toHaveBeenCalledTimes(4)
    expect(saveCandles).toHaveBeenCalledTimes(1)
    expect(saved).toHaveLength(4)
    expect(saved.map((c) => c.instrumentRole).sort()).toEqual(['BENCHMARK', 'FUTURES', 'OPTION', 'UNDERLYING'])
  })
})
