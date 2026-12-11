import { compressWaveBundle } from '../../../indicators/waves.js'
import type { CompactWaveTelemetryBundle, WaveConfluenceV2 } from '../../../types/analysis.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function isWaveConfluenceV2(value: unknown): value is WaveConfluenceV2 {
  const rec = asRecord(value)
  return (
    typeof rec.wavePhase === 'string' &&
    typeof rec.currentRsi14 === 'number' &&
    typeof rec.confluenceSetup === 'string' &&
    typeof asRecord(rec.wave3RsiRule).status === 'string' &&
    typeof asRecord(rec.fibs).impulseDirection === 'string'
  )
}

function isMorningSessionClock(sessionTime?: string): boolean {
  if (!sessionTime) return false
  const m = sessionTime.match(/^(\d{1,2}):(\d{2})/)
  if (!m) return false
  const mins = Number(m[1]) * 60 + Number(m[2])
  return mins >= 9 * 60 + 45 && mins <= 11 * 60 + 30
}

/**
 * Extracts a compact Wave+Fib+RSI V2 bundle from raw MAS input (`input.waveBundle` or
 * pre-computed `tf15m`/`tf5m`/`tf1h.waveConfluence`), returning null cleanly on legacy inputs.
 */
export function extractWaveBundleFromInput(input: Record<string, unknown>): CompactWaveTelemetryBundle | null {
  const direct = asRecord(input.waveBundle)
  if (isWaveConfluenceV2(direct.tf15m) && asRecord(direct.armCGuardrails).htf60mDirection !== undefined) {
    return direct as unknown as CompactWaveTelemetryBundle
  }

  const tf15mWave = asRecord(input.tf15m).waveConfluence
  if (!isWaveConfluenceV2(tf15mWave)) {
    return null
  }
  const tf5mWave = asRecord(input.tf5m).waveConfluence
  const tf1hWave = asRecord(input.tf1h).waveConfluence
  return compressWaveBundle({
    tf15m: tf15mWave,
    tf5m: isWaveConfluenceV2(tf5mWave) ? tf5mWave : tf15mWave,
    tf1h: isWaveConfluenceV2(tf1hWave) ? tf1hWave : tf15mWave,
  })
}

export interface ArmCOption1EvalResult {
  readonly blockLongReasons: readonly string[]
  readonly blockShortReasons: readonly string[]
  readonly advisoryNotes: readonly string[]
}

/**
 * Evaluates deterministic Arm C (Option 1) entry gates for Equity & Stock Options:
 * 1) 15m Wave 3 RSI Rule failure (`w3RsiFail15m`) blocks continuation entries
 * 2) Counter-60m primary wave direction blocked unless confirmed Setup B reversal
 *    (or Cash Equity Morning Wave 2 Golden Zone pullback where 60m fractals lag reversals)
 * 3) 15m RSI exhaustion chasing (`> 70` Long / `< 30` Short) blocked
 * Explicitly ignores noisy 5m `w3Fail5` and single-timeframe Wave 4 overlap.
 */
export function evaluateArmCOption1Blocks(
  bundle: CompactWaveTelemetryBundle,
  options: {
    triggerMode?: string | undefined
    sessionTime?: string | undefined
    allowMorningWave2Counter60Advisory?: boolean | undefined
  } = {}
): ArmCOption1EvalResult {
  const g = bundle.armCGuardrails
  const isSetupBReversal = bundle.tf15m.confluenceSetup === 'SETUP_B_W5_REVERSAL'
  const morningWave2Advisory =
    Boolean(options.allowMorningWave2Counter60Advisory) &&
    options.triggerMode === 'WAVE2_PULLBACK' &&
    isMorningSessionClock(options.sessionTime)

  const blockLongReasons: string[] = []
  const blockShortReasons: string[] = []
  const advisoryNotes: string[] = []

  if (g.w3RsiFail15m && !isSetupBReversal) {
    const msg = 'Arm C Guardrail: 15m Wave 3 RSI Rule failed (weaker RSI than W1 — suspected corrective Wave C trap).'
    blockLongReasons.push(msg)
    blockShortReasons.push(msg)
  }

  if (g.htf60mDirection === 'BEARISH' && !isSetupBReversal) {
    if (morningWave2Advisory) {
      advisoryNotes.push('Advisory: Morning Wave 2 Long runs ahead of lagging 60m BEARISH pivots — size conservatively.')
    } else {
      blockLongReasons.push('Arm C Guardrail: Counter-60m Long blocked (60m primary wave is BEARISH).')
    }
  } else if (g.htf60mDirection === 'BULLISH' && !isSetupBReversal) {
    if (morningWave2Advisory) {
      advisoryNotes.push('Advisory: Morning Wave 2 Short runs ahead of lagging 60m BULLISH pivots — size conservatively.')
    } else {
      blockShortReasons.push('Arm C Guardrail: Counter-60m Short blocked (60m primary wave is BULLISH).')
    }
  }

  if (g.rsi15mOverboughtGt70) {
    blockLongReasons.push(
      `Arm C Guardrail: 15m RSI (${bundle.tf15m.currentRsi14.toFixed(1)} > 70) overextended; wait for Wave 2/4 reset before Long.`
    )
  }

  if (g.rsi15mOversoldLt30) {
    blockShortReasons.push(
      `Arm C Guardrail: 15m RSI (${bundle.tf15m.currentRsi14.toFixed(1)} < 30) oversold chasing blocked; wait for Wave 2/4 reset before Short.`
    )
  }

  if (g.dualTfOverlap) {
    advisoryNotes.push('Advisory: Dual-TF (15m + 5m) Wave 4 overlap present; reduce size/confidence.')
  }

  return Object.freeze({
    blockLongReasons: Object.freeze(blockLongReasons),
    blockShortReasons: Object.freeze(blockShortReasons),
    advisoryNotes: Object.freeze(advisoryNotes),
  })
}

export interface GuardianWaveTrailGuidance {
  readonly available: boolean
  readonly wavePhase: string | null
  readonly inCorrectivePhase15mOr5m: boolean
  readonly w3RsiFail15m: boolean
  readonly rsiDivergence15m: string | null
  readonly w3Ext1618: number | null
  readonly recommendedTrailingStyle: 'LOOSE' | 'TIGHT' | 'EXTREME' | null
  readonly rationale: string
}

/**
 * Translates live MTF Wave phase + unrealized MFE into Guardian trailing guidance:
 * holds clean WAVE_1/WAVE_3 LOOSE toward 161.8%, tightens corrective ABC/W4 bounces
 * once >= +0.30% underlying MFE is reached, and shifts to EXTREME on Wave 5 divergence.
 */
export function computeGuardianWaveTrailGuidance(
  bundle: CompactWaveTelemetryBundle | null,
  unrealizedSpotMovePct: number
): GuardianWaveTrailGuidance {
  if (!bundle) {
    return {
      available: false,
      wavePhase: null,
      inCorrectivePhase15mOr5m: false,
      w3RsiFail15m: false,
      rsiDivergence15m: null,
      w3Ext1618: null,
      recommendedTrailingStyle: null,
      rationale: 'No MTF Wave V2 telemetry attached to open position snapshot.',
    }
  }

  const phase = bundle.tf15m.wavePhase
  const divType = bundle.tf15m.rsiDivergence.type
  const inCorrective = bundle.armCGuardrails.inCorrectivePhase15mOr5m
  const w3Fail15 = bundle.armCGuardrails.w3RsiFail15m
  const w3Ext1618 = bundle.tf15m.fibs.w3Ext1618

  if (phase === 'WAVE_5' && (divType === 'REGULAR_BEARISH' || divType === 'REGULAR_BULLISH')) {
    return {
      available: true,
      wavePhase: phase,
      inCorrectivePhase15mOr5m: inCorrective,
      w3RsiFail15m: w3Fail15,
      rsiDivergence15m: divType,
      w3Ext1618,
      recommendedTrailingStyle: 'EXTREME',
      rationale: `Wave 5 exhaustion (${divType}): lock profits tightly or exit on 5m structure break.`,
    }
  }

  if (inCorrective && unrealizedSpotMovePct >= 0.003) {
    return {
      available: true,
      wavePhase: phase,
      inCorrectivePhase15mOr5m: true,
      w3RsiFail15m: w3Fail15,
      rsiDivergence15m: divType,
      w3Ext1618,
      recommendedTrailingStyle: 'TIGHT',
      rationale: `Corrective bounce (${phase}) with +${(unrealizedSpotMovePct * 100).toFixed(2)}% move: tighten trail immediately to prevent round-trip loss.`,
    }
  }

  if ((phase === 'WAVE_1' || phase === 'WAVE_3') && !inCorrective && !w3Fail15) {
    return {
      available: true,
      wavePhase: phase,
      inCorrectivePhase15mOr5m: false,
      w3RsiFail15m: false,
      rsiDivergence15m: divType,
      w3Ext1618,
      recommendedTrailingStyle: 'LOOSE',
      rationale: `Clean ${phase} impulse (${w3Ext1618 ? `161.8% target ${w3Ext1618}` : 'active'}): keep LOOSE trail to let expansion run.`,
    }
  }

  return {
    available: true,
    wavePhase: phase,
    inCorrectivePhase15mOr5m: inCorrective,
    w3RsiFail15m: w3Fail15,
    rsiDivergence15m: divType,
    w3Ext1618,
    recommendedTrailingStyle: 'TIGHT',
    rationale: `Phase ${phase} (w3Fail15=${w3Fail15}, corrective=${inCorrective}): default to TIGHT capital protection.`,
  }
}
