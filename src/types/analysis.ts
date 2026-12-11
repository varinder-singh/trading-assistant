import type { AISentimentResponse, AISuccessResponse, TradingAgentType } from '../ai/types.js'
import type { KiteOptionsAnalysis } from '../analysis/kite-options.js'
import type { VixData } from '../data/vix.js'
import type { DailyContext } from './technical-analysis.js'

export type Analysis = {
  trend: string
  support: number
  resistance: number
  vwap: number
  vwapPosition: string
  price: number
}

export type TradePlan = {
  decision: 'BUY' | 'SELL' | 'NO_TRADE' | 'NEUTRAL'
  reason?: string
  entry?: number
  stopLoss?: number
  targets?: number[]
  riskReward?: number
}

export interface Candle {
  open: number
  high: number
  low: number
  close: number
  volume: number
  time: number
}

export interface SwingPoint {
  type: 'HIGH' | 'LOW'
  price: number
  time: number
  rsi14?: number
}

export interface SwingPointWithRsi extends SwingPoint {
  readonly rsi14: number
}

export interface WaveFibMap {
  readonly impulseDirection: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  readonly w0Origin: number | null
  readonly w1End: number | null
  readonly w2End: number | null
  readonly w3End: number | null
  readonly w4End: number | null
  readonly fib236: number | null
  readonly fib382: number | null
  readonly fib500: number | null
  readonly fib618: number | null
  readonly fib786: number | null
  readonly w3Ext1618: number | null
  readonly w3Ext2618: number | null
  readonly w5ClusterLow: number | null
  readonly w5ClusterHigh: number | null
}

export interface Wave3RsiRuleCheck {
  readonly status: 'PASS' | 'FAIL_SUSPECTED_WAVE_C' | 'INSUFFICIENT_PIVOTS'
  readonly w1PeakRsi: number | null
  readonly w3PeakRsi: number | null
}

export interface RsiDivergenceSignal {
  readonly type: 'REGULAR_BEARISH' | 'REGULAR_BULLISH' | 'HIDDEN_BULLISH' | 'HIDDEN_BEARISH' | 'NONE'
  readonly detail: string
}

export type WaveConfluenceSetup =
  | 'SETUP_A_W3_IMPULSE'
  | 'W3_MOMENTUM_RIDE'
  | 'W4_TO_W5_CONTINUATION'
  | 'SETUP_B_W5_REVERSAL'
  | 'INVALID_COUNT_OR_CHOP'

export interface WaveConfluenceV2 {
  readonly timeframe: string
  readonly currentPrice: number
  readonly currentRsi14: number
  readonly wavePhase:
    | 'WAVE_1'
    | 'WAVE_2'
    | 'WAVE_3'
    | 'WAVE_4'
    | 'WAVE_5'
    | 'ABC_CORRECTION'
    | 'CONSOLIDATION'
  readonly fibs: WaveFibMap
  readonly wave2OriginViolated: boolean
  readonly wave2RsiInvalidated: boolean
  readonly wave4OverlapViolated: boolean
  readonly wave3RsiRule: Wave3RsiRuleCheck
  readonly rsiDivergence: RsiDivergenceSignal
  readonly rsiCenterlineState:
    | 'BULL_RESET_40_50'
    | 'BEAR_RESET_50_60'
    | 'OVERBOUGHT_GT70'
    | 'OVERSOLD_LT30'
    | 'NEUTRAL'
  readonly confluenceSetup: WaveConfluenceSetup
  readonly recentSwingsWithRsi: readonly SwingPointWithRsi[]
}

export interface ArmCGuardrailFlags {
  readonly w3RsiFail15m: boolean
  readonly htf60mDirection: WaveFibMap['impulseDirection']
  readonly rsi15mOverboughtGt70: boolean
  readonly rsi15mOversoldLt30: boolean
  readonly dualTfOverlap: boolean
  readonly inCorrectivePhase15mOr5m: boolean
}

export interface CompactWaveTelemetryBundle {
  readonly tf15m: Omit<WaveConfluenceV2, 'recentSwingsWithRsi'> & {
    readonly recentSwingsWithRsi: readonly SwingPointWithRsi[]
  }
  readonly tf5m: Omit<WaveConfluenceV2, 'recentSwingsWithRsi'>
  readonly tf1h: Pick<
    WaveConfluenceV2,
    'timeframe' | 'wavePhase' | 'currentRsi14' | 'rsiDivergence' | 'confluenceSetup'
  > & {
    readonly impulseDirection: WaveFibMap['impulseDirection']
    readonly fib382: number | null
    readonly fib618: number | null
  }
  readonly armCGuardrails: ArmCGuardrailFlags
}

export interface Wave2CandidatePayload {
  readonly direction: 'BULLISH' | 'BEARISH'
  readonly w0: number
  readonly w1: number
  readonly w2: number
  readonly retracePct: number
  readonly rsi5: number
  readonly volSurge12x: boolean
  readonly inGoldenZone: boolean
  readonly sessionWindow: 'MORNING' | 'AFTERNOON'
}

export interface WaveContext {
  wave1High?: number
  wave1Low?: number
  wave2Low?: number
  wave3High?: number
  wave4Low?: number
  wave5Target?: number
  currentPhase: 'WAVE_1' | 'WAVE_2' | 'WAVE_3' | 'WAVE_4' | 'WAVE_5' | 'ABC_CORRECTION' | 'CONSOLIDATION'
  fibZones?: {
    fib382: number
    fib500: number
    fib618: number
  }
}

export interface OpeningRange {
  high: number
  low: number
  broken?: 'UP' | 'DOWN' | 'INSIDE'
}

export interface VolumeNode {
  price: number
  volume: number
}

export type ProfileType = 'D' | 'B' | 'P' | 'I' | 'UNKNOWN'

export interface VolumeProfile {
  poc: number
  vah: number
  val: number
  profileType: ProfileType
  nodes: VolumeNode[]
}

export type TechnicalAnalysis = {
  trend: string
  support: number
  resistance: number
  vwap: number
  vwapPosition: string
  price: number
  rsi: number
  timeframe?: string
  ema?: Record<string, number>
  swings?: SwingPoint[] | undefined
  waveContext?: WaveContext | undefined
  waveConfluence?: WaveConfluenceV2 | undefined
  openingRange?: OpeningRange | undefined
  gtiScore?: GTIScore
  vwapZScore?: number
  emaSlope?: Record<string, number>
  adx?: { adx: number; plusDI: number; minusDI: number }
  atr14?: number | undefined
}

export type TradeTechnicalAnalysis = {
  tf1h: TechnicalAnalysis
  tf30m: TechnicalAnalysis
  tf15m: TechnicalAnalysis
  tf5m: TechnicalAnalysis
  dailyContext: DailyContext | null
  aiDecision: AISuccessResponse | undefined
  vix: VixData
  sentiment: AISentimentResponse
  optionsAnalysis: KiteOptionsAnalysis
  candles1h: Candle[]
  candles30m: Candle[]
  candles15m: Candle[]
  candles5m: Candle[]
  agentType: TradingAgentType
  gtiHistory?: GTICandleData[]
  reversalScore?: {
    bullish: number
    bearish: number
  }
  lotSize?: number
}

export interface GTIScore {
  composite: number
  classification: string
  confidence: number
  components: Record<string, number>
}

export interface GTICandleData {
  candle: Candle
  gtiScore: GTIScore
}
