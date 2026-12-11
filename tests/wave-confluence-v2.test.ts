import { describe, expect, it } from 'vitest'
import { calculateRSI, calculateRsiSeries } from '../src/indicators/rsi.js'
import { calculateSwingsWithRsi } from '../src/indicators/swings.js'
import { compressWaveBundle, detectWaveConfluenceV2 } from '../src/indicators/waves.js'
import type { Candle, WaveConfluenceV2 } from '../src/types/analysis.js'

function buildCandlesFromCloses(closes: number[], startSec = 1765425000): Candle[] {
  return closes.map((close, idx) => {
    const prev = idx > 0 ? closes[idx - 1]! : close
    const open = prev
    const high = Math.max(open, close) + 0.5
    const low = Math.min(open, close) - 0.5
    return {
      time: startSec + idx * 900,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 10000 + idx * 250,
    }
  })
}

describe('Phase 1: V2 Wave + Fibonacci + Wilder RSI Confluence Engine', () => {
  it('computes Wilder calculateRsiSeries matching calculateRSI terminal value across full candle array', () => {
    const closes = [
      100, 101, 102.5, 101.8, 103, 104.2, 103.5, 105, 106.5, 107.2, 106.1, 108, 109.4, 110.2, 109.5, 111.1, 112.4,
      111.8, 113.0, 114.2,
    ]
    const candles = buildCandlesFromCloses(closes)
    const series = calculateRsiSeries(candles, 14)
    expect(series).toHaveLength(candles.length)
    const single = calculateRSI(candles, 14)
    expect(series[series.length - 1]).toBeCloseTo(single, 1)
    for (const val of series) {
      expect(val).toBeGreaterThanOrEqual(0)
      expect(val).toBeLessThanOrEqual(100)
    }
  })

  it('attaches bar-aligned RSI values to HIGH/LOW pivots via calculateSwingsWithRsi', () => {
    const closes = [
      100, 100, 100, 102, 104, 106, 108, // W1 peak ~108
      107, 105, 103, 102, // W2 trough ~102
      104, 107, 111, 115, // up
      114, 112, 110, 111, 113,
    ]
    const candles = buildCandlesFromCloses(closes)
    const rsiSeries = calculateRsiSeries(candles, 14)
    const swings = calculateSwingsWithRsi(candles, rsiSeries, 2, 10)
    expect(swings.length).toBeGreaterThanOrEqual(2)
    for (const s of swings) {
      expect(typeof s.rsi14).toBe('number')
      expect(s.rsi14).toBeGreaterThan(0)
    }
  })

  it('detects Setup A Wave 2 Golden Zone Fibonacci retracement and W3 161.8% extension', () => {
    // Explicit W0 (98) LOW pivot -> W1 (110) HIGH pivot -> pullback to 103.5 (54% retracement)
    const closes = [
      102, 102, 102, 102, 102, 102, 102, 102, 102, 102,
      101, 99.5, 98, 99.5, 101, // confirmed w0 LOW at 98
      104, 107.5, 110, 108.5, 107, // confirmed w1 HIGH at 110
      105.2, 103.8, 103.5, // Wave 2 Golden Zone (~54% retrace of 98->110)
    ]
    const candles = buildCandlesFromCloses(closes)
    const res = detectWaveConfluenceV2({
      timeframe: '15m',
      candles,
      currentPrice: candles[candles.length - 1]!.close,
    })
    expect(res.fibs.impulseDirection).toBe('BULLISH')
    expect(res.wavePhase).toBe('WAVE_2')
    expect(res.confluenceSetup).toBe('SETUP_A_W3_IMPULSE')
    expect(res.wave2OriginViolated).toBe(false)
    expect(res.fibs.fib500).toBeGreaterThan(98)
    expect(res.fibs.w3Ext1618!).toBeGreaterThan(res.fibs.w1End!)
  })

  it('flags Wave 3 RSI Rule failure (FAIL_SUSPECTED_WAVE_C) when Wave 3 makes higher high with weaker RSI than Wave 1', () => {
    // Crisp 4 pivots: W0 LOW (98) -> W1 sharp spike HIGH (114, high RSI) -> W2 LOW (103) -> W3 slow weak HIGH (115.5, lower RSI)
    const closes = [
      102, 102, 102, 102, 102, 102, 102, 102,
      100.5, 99, 98, 101, 105, // w0 LOW at 98
      110, 114, 111, 108, // sharp w1 HIGH at 114 (RSI jumps high)
      105, 103, 104, 105, // w2 LOW at 103 (cools RSI down)
      106, 107, 106.5, 107.5, 108.5, 108.0, 109.2, 110.4, 111.5, 112.6, 113.8, 115.5, 114.0, 113.0, // w3 HIGH at 115.5 (weaker RSI)
    ]
    const candles = buildCandlesFromCloses(closes)
    const res = detectWaveConfluenceV2({
      timeframe: '15m',
      candles,
      currentPrice: candles[candles.length - 1]!.close,
    })
    expect(res.wave3RsiRule.status).toBe('FAIL_SUSPECTED_WAVE_C')
    expect(res.wave3RsiRule.w3PeakRsi).not.toBeNull()
    expect(res.wave3RsiRule.w3PeakRsi!).toBeLessThan(res.wave3RsiRule.w1PeakRsi!)
  })

  it('compressWaveBundle strips 5m swings, truncates 15m swings <= 6, and computes Arm C boolean guardrails', () => {
    const mockWave = (overrides: Partial<WaveConfluenceV2> = {}): WaveConfluenceV2 => ({
      timeframe: '15m',
      currentPrice: 2500,
      currentRsi14: 72.5,
      wavePhase: 'WAVE_4',
      fibs: {
        impulseDirection: 'BULLISH',
        w0Origin: 2400,
        w1End: 2480,
        w2End: 2440,
        w3End: 2560,
        w4End: 2470,
        fib236: 2531.68,
        fib382: 2514.16,
        fib500: 2500,
        fib618: 2485.84,
        fib786: 2465.68,
        w3Ext1618: 2569.44,
        w3Ext2618: 2649.44,
        w5ClusterLow: 2519.44,
        w5ClusterHigh: 2550,
      },
      wave2OriginViolated: false,
      wave2RsiInvalidated: false,
      wave4OverlapViolated: true,
      wave3RsiRule: { status: 'FAIL_SUSPECTED_WAVE_C', w1PeakRsi: 68, w3PeakRsi: 61 },
      rsiDivergence: { type: 'NONE', detail: 'none' },
      rsiCenterlineState: 'OVERBOUGHT_GT70',
      confluenceSetup: 'INVALID_COUNT_OR_CHOP',
      recentSwingsWithRsi: Array.from({ length: 8 }, (_, idx) => ({
        type: idx % 2 === 0 ? 'LOW' : 'HIGH',
        price: 2400 + idx * 10,
        time: 1000 + idx * 900,
        rsi14: 50 + idx,
      })),
      ...overrides,
    })

    const tf15m = mockWave({ timeframe: '15m' })
    const tf5m = mockWave({
      timeframe: '5m',
      currentRsi14: 55,
      wave4OverlapViolated: true,
      wave3RsiRule: { status: 'PASS', w1PeakRsi: 60, w3PeakRsi: 66 },
    })
    const tf1h = mockWave({
      timeframe: '1h',
      currentRsi14: 44,
      wavePhase: 'ABC_CORRECTION',
      fibs: { ...mockWave().fibs, impulseDirection: 'BEARISH' },
      wave4OverlapViolated: false,
      wave3RsiRule: { status: 'INSUFFICIENT_PIVOTS', w1PeakRsi: 50, w3PeakRsi: null },
    })

    const bundle = compressWaveBundle({ tf15m, tf5m, tf1h })
    expect(bundle.tf15m.recentSwingsWithRsi).toHaveLength(6)
    expect('recentSwingsWithRsi' in bundle.tf5m).toBe(false)
    expect(bundle.armCGuardrails.w3RsiFail15m).toBe(true)
    expect(bundle.armCGuardrails.htf60mDirection).toBe('BEARISH')
    expect(bundle.armCGuardrails.rsi15mOverboughtGt70).toBe(true)
    expect(bundle.armCGuardrails.dualTfOverlap).toBe(true)
    expect(bundle.armCGuardrails.inCorrectivePhase15mOr5m).toBe(true)
  })

  it('does not force ABC_CORRECTION from historical Wave 4 overlap once live price breaks out above Wave 3 high', () => {
    // W0=100 -> W1=110 -> W2=104 -> W3=116 -> W4=108 (overlaps W1=110!) -> live breakout to 118 (> W3=116)
    const closes = [
      104, 104, 104, 104, 104, 104, 104, 104,
      102, 100, 103, 106, // w0=100
      108, 110, 108.5, 107, // w1=110
      105, 104, 106, 109, // w2=104
      113, 116, 113, 110, // w3=116
      108, 109, 112, 117, 124, // w4=108 overlapped w1=110, then strong breakout > w3=116 with fresh RSI surge
    ]
    const candles = buildCandlesFromCloses(closes)
    const res = detectWaveConfluenceV2({
      timeframe: '15m',
      candles,
      currentPrice: candles[candles.length - 1]!.close,
    })
    expect(res.fibs.impulseDirection).toBe('BULLISH')
    expect(res.wave4OverlapViolated).toBe(true)
    expect(res.wavePhase).not.toBe('ABC_CORRECTION')
    expect(res.wavePhase).toBe('WAVE_3')
  })
})
