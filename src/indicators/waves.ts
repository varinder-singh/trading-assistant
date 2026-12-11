import type {
  Candle,
  CompactWaveTelemetryBundle,
  RsiDivergenceSignal,
  SwingPoint,
  SwingPointWithRsi,
  Wave3RsiRuleCheck,
  WaveConfluenceSetup,
  WaveConfluenceV2,
  WaveContext,
  WaveFibMap,
} from '../types/analysis.js'
import { calculateRsiSeries } from './rsi.js'
import { calculateSwingsWithRsi } from './swings.js'

/**
 * Deterministically detects the current Elliott Wave phase based on swing points.
 * Distinguishes bullish impulse/pullback structure from bearish impulse/pullback structure
 * using swing progression (HH/HL vs LH/LL) and projects mathematical Wave 5 Fibonacci extensions.
 */
function getBearishPhase(
  currentPrice: number,
  lastLowPrice: number,
  fib382: number,
  fib618: number,
  wave5Target: number
): WaveContext['currentPhase'] {
  if (currentPrice <= wave5Target) return 'WAVE_5'
  if (currentPrice < lastLowPrice) return 'WAVE_3'
  if (currentPrice >= lastLowPrice && currentPrice <= fib382) return 'WAVE_4'
  if (currentPrice > fib382 && currentPrice <= fib618) return 'WAVE_2'
  return 'ABC_CORRECTION'
}

function getBullishPhase(
  currentPrice: number,
  lastHighPrice: number,
  fib382: number,
  fib618: number,
  wave5Target: number
): WaveContext['currentPhase'] {
  if (currentPrice >= wave5Target) return 'WAVE_5'
  if (currentPrice > lastHighPrice) return 'WAVE_3'
  if (currentPrice <= lastHighPrice && currentPrice >= fib382) return 'WAVE_4'
  if (currentPrice < fib382 && currentPrice >= fib618) return 'WAVE_2'
  return 'CONSOLIDATION'
}

function resolveIsBearishSequence(
  lows: SwingPoint[],
  highs: SwingPoint[],
  lastLow: SwingPoint,
  lastHigh: SwingPoint,
  currentPrice: number
): boolean {
  if (currentPrice < lastLow.price) return true
  if (currentPrice > lastHigh.price) return false

  const prevLow = lows.length >= 2 ? lows[lows.length - 2] : undefined
  const prevHigh = highs.length >= 2 ? highs[highs.length - 2] : undefined

  // Higher High + Higher Low progression is a bullish structure even when the latest swing was a pullback LOW
  if (prevLow && prevHigh) {
    if (lastHigh.price > prevHigh.price && lastLow.price >= prevLow.price) return false
    if (lastHigh.price <= prevHigh.price && lastLow.price < prevLow.price) return true
  }

  const fib618Bullish = lastHigh.price - Math.abs(lastHigh.price - lastLow.price) * 0.618
  return lastHigh.time < lastLow.time && currentPrice < fib618Bullish
}

export function detectWaveStructure(swings: SwingPoint[], currentPrice: number): WaveContext {
  if (swings.length < 2) return { currentPhase: 'CONSOLIDATION' }

  const recentSwings = swings.slice(-10)
  const lows = recentSwings.filter((s) => s.type === 'LOW')
  const highs = recentSwings.filter((s) => s.type === 'HIGH')
  const lastLow = lows[lows.length - 1]
  const lastHigh = highs[highs.length - 1]

  if (!lastLow || !lastHigh) return { currentPhase: 'CONSOLIDATION' }

  const fibRange = Math.abs(lastHigh.price - lastLow.price)
  if (fibRange <= 0) return { currentPhase: 'CONSOLIDATION' }

  const isBearishSequence = resolveIsBearishSequence(lows, highs, lastLow, lastHigh, currentPrice)

  if (isBearishSequence) {
    const fibZones = {
      fib382: Number((lastLow.price + fibRange * 0.382).toFixed(2)),
      fib500: Number((lastLow.price + fibRange * 0.5).toFixed(2)),
      fib618: Number((lastLow.price + fibRange * 0.618).toFixed(2)),
    }
    const wave5Target = Math.max(0, Number((lastLow.price - fibRange * 0.618).toFixed(2)))
    return {
      wave1Low: lastLow.price,
      wave1High: lastHigh.price,
      fibZones,
      currentPhase: getBearishPhase(currentPrice, lastLow.price, fibZones.fib382, fibZones.fib618, wave5Target),
      wave5Target,
    }
  }

  const fibZones = {
    fib382: Number((lastHigh.price - fibRange * 0.382).toFixed(2)),
    fib500: Number((lastHigh.price - fibRange * 0.5).toFixed(2)),
    fib618: Number((lastHigh.price - fibRange * 0.618).toFixed(2)),
  }
  const wave5Target = Number((lastHigh.price + fibRange * 0.618).toFixed(2))

  return {
    wave1Low: lastLow.price,
    wave1High: lastHigh.price,
    fibZones,
    currentPhase: getBullishPhase(currentPrice, lastHigh.price, fibZones.fib382, fibZones.fib618, wave5Target),
    wave5Target,
  }
}

function round2(val: number): number {
  return Number(val.toFixed(2))
}

function resolveV2Direction(
  lows: readonly SwingPointWithRsi[],
  highs: readonly SwingPointWithRsi[],
  currentPrice: number
): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
  if (lows.length === 0 || highs.length === 0) return 'NEUTRAL'
  const lastLow = lows[lows.length - 1]!
  const lastHigh = highs[highs.length - 1]!
  if (currentPrice > lastHigh.price) return 'BULLISH'
  if (currentPrice < lastLow.price) return 'BEARISH'

  const prevLow = lows.length >= 2 ? lows[lows.length - 2] : undefined
  const prevHigh = highs.length >= 2 ? highs[highs.length - 2] : undefined
  if (prevLow && prevHigh) {
    if (lastHigh.price > prevHigh.price && lastLow.price >= prevLow.price) return 'BULLISH'
    if (lastHigh.price <= prevHigh.price && lastLow.price < prevLow.price) return 'BEARISH'
  }
  return lastHigh.time > lastLow.time ? 'BULLISH' : 'BEARISH'
}

function extractAlternatingPivots(swings: readonly SwingPointWithRsi[]): SwingPointWithRsi[] {
  const alternating: SwingPointWithRsi[] = []
  for (const sw of swings) {
    const prev = alternating[alternating.length - 1]
    if (!prev) {
      alternating.push(sw)
      continue
    }
    if (prev.type === sw.type) {
      if ((sw.type === 'HIGH' && sw.price >= prev.price) || (sw.type === 'LOW' && sw.price <= prev.price)) {
        alternating[alternating.length - 1] = sw
      }
    } else {
      alternating.push(sw)
    }
  }
  return alternating
}

function detectRsiDivergence(
  lows: readonly SwingPointWithRsi[],
  highs: readonly SwingPointWithRsi[],
  currentRsi: number,
  currentPrice: number
): RsiDivergenceSignal {
  if (highs.length >= 2) {
    const hPrev = highs[highs.length - 2]!
    const hCurr = highs[highs.length - 1]!
    if (hCurr.price > hPrev.price && hCurr.rsi14 < hPrev.rsi14 - 1.5) {
      return {
        type: 'REGULAR_BEARISH',
        detail: `Price HH (${hPrev.price}->${hCurr.price}) vs RSI LH (${hPrev.rsi14}->${hCurr.rsi14})`,
      }
    }
    if (hCurr.price < hPrev.price && hCurr.rsi14 > hPrev.rsi14 + 1.5) {
      return {
        type: 'HIDDEN_BEARISH',
        detail: `Price LH (${hPrev.price}->${hCurr.price}) vs RSI HH (${hPrev.rsi14}->${hCurr.rsi14})`,
      }
    }
  }

  if (lows.length >= 2) {
    const lPrev = lows[lows.length - 2]!
    const lCurr = lows[lows.length - 1]!
    if (lCurr.price < lPrev.price && lCurr.rsi14 > lPrev.rsi14 + 1.5) {
      return {
        type: 'REGULAR_BULLISH',
        detail: `Price LL (${lPrev.price}->${lCurr.price}) vs RSI HL (${lPrev.rsi14}->${lCurr.rsi14})`,
      }
    }
    if (lCurr.price > lPrev.price && lCurr.rsi14 < lPrev.rsi14 - 1.5) {
      return {
        type: 'HIDDEN_BULLISH',
        detail: `Price HL (${lPrev.price}->${lCurr.price}) vs RSI LL (${lPrev.rsi14}->${lCurr.rsi14})`,
      }
    }
  }

  if (highs.length >= 1) {
    const hLast = highs[highs.length - 1]!
    if (currentPrice > hLast.price && currentRsi < hLast.rsi14 - 3) {
      return {
        type: 'REGULAR_BEARISH',
        detail: `Live price break (${currentPrice} > ${hLast.price}) with weaker RSI (${currentRsi} < ${hLast.rsi14})`,
      }
    }
  }
  if (lows.length >= 1) {
    const lLast = lows[lows.length - 1]!
    if (currentPrice < lLast.price && currentRsi > lLast.rsi14 + 3) {
      return {
        type: 'REGULAR_BULLISH',
        detail: `Live price break (${currentPrice} < ${lLast.price}) with stronger RSI (${currentRsi} > ${lLast.rsi14})`,
      }
    }
  }

  return { type: 'NONE', detail: 'No price/RSI divergence across recent pivots' }
}

function resolveCenterlineState(rsi: number): WaveConfluenceV2['rsiCenterlineState'] {
  if (rsi >= 70) return 'OVERBOUGHT_GT70'
  if (rsi <= 30) return 'OVERSOLD_LT30'
  if (rsi >= 40 && rsi <= 50) return 'BULL_RESET_40_50'
  if (rsi > 50 && rsi <= 60) return 'BEAR_RESET_50_60'
  return 'NEUTRAL'
}

function assignChronologicalPivots(
  alternating: readonly SwingPointWithRsi[],
  direction: 'BULLISH' | 'BEARISH'
) {
  const startType = direction === 'BULLISH' ? 'LOW' : 'HIGH'
  const startIndices = alternating.map((s, idx) => (s.type === startType ? idx : -1)).filter((idx) => idx >= 0)

  for (let k = startIndices.length - 1; k >= 0; k--) {
    const startIdx = startIndices[k]!
    const tail = alternating.slice(startIdx)
    const validImpulse =
      direction === 'BULLISH'
        ? tail.length >= 4 && tail[1]!.price > tail[0]!.price && tail[2]!.price > tail[0]!.price
        : tail.length >= 4 && tail[1]!.price < tail[0]!.price && tail[2]!.price < tail[0]!.price
    if (validImpulse) {
      return {
        w0: tail[0]!,
        w1: tail[1]!,
        w2: tail[2]!,
        w3: tail[3]!,
        w4: tail[4] ?? null,
      }
    }
  }

  const lastIdx = startIndices[startIndices.length - 1]
  if (lastIdx !== undefined && lastIdx + 1 < alternating.length) {
    return {
      w0: alternating[lastIdx]!,
      w1: alternating[lastIdx + 1]!,
      w2: alternating[lastIdx + 2] ?? null,
      w3: null,
      w4: null,
    }
  }
  return null
}

/**
 * Computes MTF-ready Wave+Fib+RSI confluence telemetry (5-wave pivots, 23.6-78.6% Fibs +
 * 161.8-261.8% W3 ext, W5 cluster, Wave 4 overlap guard, Wave 3 RSI Rule, Wave 2 RSI invalidation,
 * and regular/hidden RSI divergence).
 */
export function detectWaveConfluenceV2(params: {
  timeframe: string
  candles: readonly Candle[]
  currentPrice: number
  lookback?: number
}): WaveConfluenceV2 {
  const { timeframe, candles, currentPrice, lookback = 2 } = params
  const rsiSeries = calculateRsiSeries(candles, 14)
  const currentRsi14 = Number((rsiSeries[rsiSeries.length - 1] ?? 50).toFixed(2))
  const rawSwings = calculateSwingsWithRsi(candles, rsiSeries, lookback, 10)
  const alternating = extractAlternatingPivots(rawSwings)
  const lows = alternating.filter((s) => s.type === 'LOW')
  const highs = alternating.filter((s) => s.type === 'HIGH')
  const direction = resolveV2Direction(lows, highs, currentPrice)
  const rsiDivergence = detectRsiDivergence(lows, highs, currentRsi14, currentPrice)
  const rsiCenterlineState = resolveCenterlineState(currentRsi14)

  const emptyFibs: WaveFibMap = {
    impulseDirection: 'NEUTRAL',
    w0Origin: null,
    w1End: null,
    w2End: null,
    w3End: null,
    w4End: null,
    fib236: null,
    fib382: null,
    fib500: null,
    fib618: null,
    fib786: null,
    w3Ext1618: null,
    w3Ext2618: null,
    w5ClusterLow: null,
    w5ClusterHigh: null,
  }

  if (lows.length === 0 || highs.length === 0 || direction === 'NEUTRAL') {
    return {
      timeframe,
      currentPrice,
      currentRsi14,
      wavePhase: 'CONSOLIDATION',
      fibs: emptyFibs,
      wave2OriginViolated: false,
      wave2RsiInvalidated: false,
      wave4OverlapViolated: false,
      wave3RsiRule: { status: 'INSUFFICIENT_PIVOTS', w1PeakRsi: null, w3PeakRsi: null },
      rsiDivergence,
      rsiCenterlineState,
      confluenceSetup: 'INVALID_COUNT_OR_CHOP',
      recentSwingsWithRsi: rawSwings.slice(-8),
    }
  }

  const pivots = assignChronologicalPivots(alternating, direction)
  const w0 = pivots?.w0 ?? (direction === 'BULLISH' ? lows[lows.length - 1]! : highs[highs.length - 1]!)
  const w1 = pivots?.w1 ?? (direction === 'BULLISH' ? highs[highs.length - 1]! : lows[lows.length - 1]!)
  const w2 = pivots?.w2 ?? null
  const w3 = pivots?.w3 ?? null
  const w4 = pivots?.w4 ?? null
  const isBull = direction === 'BULLISH'
  const w1Len = Math.max(0.01, Math.abs(w1.price - w0.price))

  const w2Anchor = w2 ? w2.price : isBull ? w1.price - w1Len * 0.5 : w1.price + w1Len * 0.5
  const w3Ext1618 = isBull ? round2(w2Anchor + w1Len * 1.618) : Math.max(0, round2(w2Anchor - w1Len * 1.618))
  const w3Ext2618 = isBull ? round2(w2Anchor + w1Len * 2.618) : Math.max(0, round2(w2Anchor - w1Len * 2.618))

  const activeLegHigh = isBull ? (w3 ? w3.price : w1.price) : w3 && w2 ? w2.price : w0.price
  const activeLegLow = isBull ? (w3 && w2 ? w2.price : w0.price) : w3 ? w3.price : w1.price
  const activeRange = Math.max(0.01, activeLegHigh - activeLegLow)

  const fib236 = isBull ? round2(activeLegHigh - activeRange * 0.236) : round2(activeLegLow + activeRange * 0.236)
  const fib382 = isBull ? round2(activeLegHigh - activeRange * 0.382) : round2(activeLegLow + activeRange * 0.382)
  const fib500 = isBull ? round2(activeLegHigh - activeRange * 0.5) : round2(activeLegLow + activeRange * 0.5)
  const fib618 = isBull ? round2(activeLegHigh - activeRange * 0.618) : round2(activeLegLow + activeRange * 0.618)
  const fib786 = isBull ? round2(activeLegHigh - activeRange * 0.786) : round2(activeLegLow + activeRange * 0.786)

  const w4Ref = w4 ? w4.price : currentPrice
  const w5ClusterLow = isBull ? round2(w4Ref + w1Len * 0.618) : Math.max(0, round2(w4Ref - w1Len * 1.0))
  const w5ClusterHigh = isBull ? round2(w4Ref + w1Len * 1.0) : Math.max(0, round2(w4Ref - w1Len * 0.618))

  const wave2OriginViolated = isBull
    ? currentPrice < w0.price || (w2 !== null && w2.price <= w0.price)
    : currentPrice > w0.price || (w2 !== null && w2.price >= w0.price)
  const wave2RsiInvalidated = isBull
    ? currentRsi14 < 30 && currentPrice < fib618
    : currentRsi14 > 70 && currentPrice > fib618
  const wave4OverlapViolated =
    w3 !== null && (isBull ? w4Ref < w1.price && (w4 !== null || currentPrice < w1.price) : w4Ref > w1.price && (w4 !== null || currentPrice > w1.price))

  const wave3RsiRule: Wave3RsiRuleCheck =
    w3 !== null
      ? {
          status: (isBull ? w3.rsi14 >= w1.rsi14 : w3.rsi14 <= w1.rsi14) ? 'PASS' : 'FAIL_SUSPECTED_WAVE_C',
          w1PeakRsi: w1.rsi14,
          w3PeakRsi: w3.rsi14,
        }
      : { status: 'INSUFFICIENT_PIVOTS', w1PeakRsi: w1.rsi14, w3PeakRsi: null }

  const liveBreakoutPastW3 = w3 !== null && (isBull ? currentPrice > w3.price : currentPrice < w3.price)
  const adverseDivType = isBull ? 'REGULAR_BEARISH' : 'REGULAR_BULLISH'
  let wavePhase: WaveConfluenceV2['wavePhase'] = 'CONSOLIDATION'
  if (wave2OriginViolated || (wave4OverlapViolated && !liveBreakoutPastW3)) {
    wavePhase = 'ABC_CORRECTION'
  } else if (
    w3 &&
    rsiDivergence.type === adverseDivType &&
    (isBull ? currentPrice > w3.price || currentPrice >= w5ClusterLow : currentPrice < w3.price || currentPrice <= w5ClusterHigh)
  ) {
    wavePhase = 'WAVE_5'
  } else if (w3 && (isBull ? currentPrice > w3.price && currentPrice >= w3Ext1618 : currentPrice < w3.price && currentPrice <= w3Ext1618)) {
    wavePhase = rsiDivergence.type === adverseDivType ? 'WAVE_5' : 'WAVE_3'
  } else if (w3 && (isBull ? currentPrice <= w3.price && currentPrice >= fib382 && currentPrice >= w1.price : currentPrice >= w3.price && currentPrice <= fib382 && currentPrice <= w1.price)) {
    wavePhase = 'WAVE_4'
  } else if (isBull ? currentPrice > activeLegHigh : currentPrice < activeLegLow) {
    wavePhase = 'WAVE_3'
  } else if (isBull ? currentPrice <= fib382 && currentPrice >= fib786 : currentPrice >= fib382 && currentPrice <= fib786) {
    wavePhase = 'WAVE_2'
  } else if (isBull ? currentPrice > fib382 : currentPrice < fib382) {
    wavePhase = 'WAVE_1'
  }

  let confluenceSetup: WaveConfluenceSetup = 'INVALID_COUNT_OR_CHOP'
  if (wavePhase === 'WAVE_5' && rsiDivergence.type === adverseDivType) {
    confluenceSetup = 'SETUP_B_W5_REVERSAL'
  } else if (wavePhase === 'WAVE_2' && !wave2OriginViolated && !wave2RsiInvalidated) {
    confluenceSetup = 'SETUP_A_W3_IMPULSE'
  } else if (wavePhase === 'WAVE_3' && wave3RsiRule.status !== 'FAIL_SUSPECTED_WAVE_C') {
    confluenceSetup = 'W3_MOMENTUM_RIDE'
  } else if (wavePhase === 'WAVE_4' && !wave4OverlapViolated && (isBull ? currentRsi14 >= 40 : currentRsi14 <= 60)) {
    confluenceSetup = 'W4_TO_W5_CONTINUATION'
  }

  return {
    timeframe,
    currentPrice,
    currentRsi14,
    wavePhase,
    fibs: {
      impulseDirection: direction,
      w0Origin: w0.price,
      w1End: w1.price,
      w2End: w2?.price ?? null,
      w3End: w3?.price ?? null,
      w4End: w4?.price ?? null,
      fib236,
      fib382,
      fib500,
      fib618,
      fib786,
      w3Ext1618,
      w3Ext2618,
      w5ClusterLow,
      w5ClusterHigh,
    },
    wave2OriginViolated,
    wave2RsiInvalidated,
    wave4OverlapViolated,
    wave3RsiRule,
    rsiDivergence,
    rsiCenterlineState,
    confluenceSetup,
    recentSwingsWithRsi: rawSwings.slice(-8),
  }
}

/**
 * Compresses MTF Wave+Fib+RSI confluence into a token-lean bundle per the LLM Payload
 * Optimization Rule (strips 5m swings, truncates 15m swings to 6, extracts 60m summary + booleans).
 */
export function compressWaveBundle(params: {
  tf15m: WaveConfluenceV2
  tf5m: WaveConfluenceV2
  tf1h: WaveConfluenceV2
}): CompactWaveTelemetryBundle {
  const { recentSwingsWithRsi: _sw5, ...tf5mCompact } = params.tf5m
  return {
    tf15m: {
      ...params.tf15m,
      recentSwingsWithRsi: params.tf15m.recentSwingsWithRsi.slice(-6),
    },
    tf5m: tf5mCompact,
    tf1h: {
      timeframe: params.tf1h.timeframe,
      wavePhase: params.tf1h.wavePhase,
      currentRsi14: params.tf1h.currentRsi14,
      rsiDivergence: params.tf1h.rsiDivergence,
      confluenceSetup: params.tf1h.confluenceSetup,
      impulseDirection: params.tf1h.fibs.impulseDirection,
      fib382: params.tf1h.fibs.fib382,
      fib618: params.tf1h.fibs.fib618,
    },
    armCGuardrails: {
      w3RsiFail15m: params.tf15m.wave3RsiRule.status === 'FAIL_SUSPECTED_WAVE_C',
      htf60mDirection: params.tf1h.fibs.impulseDirection,
      rsi15mOverboughtGt70: params.tf15m.currentRsi14 > 70,
      rsi15mOversoldLt30: params.tf15m.currentRsi14 < 30,
      dualTfOverlap: params.tf15m.wave4OverlapViolated && params.tf5m.wave4OverlapViolated,
      inCorrectivePhase15mOr5m:
        params.tf15m.wavePhase === 'ABC_CORRECTION' ||
        params.tf15m.wavePhase === 'WAVE_4' ||
        params.tf5m.wavePhase === 'ABC_CORRECTION' ||
        params.tf5m.wavePhase === 'WAVE_4',
    },
  }
}
