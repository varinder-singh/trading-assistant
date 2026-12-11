import type { Connect as KiteConnectInstance } from 'kiteconnect'
import { getMultiTimeframeCandles } from '../data/yahoo.js'
import { analyzeDailyContext, analyzeMultiTimeframe } from './technical.js'
import { globalKiteScanner } from '../data/kite-scanner.js'
import { LLMService } from '../ai/llm.js'
import type { AISuccessResponse } from '../ai/types.js'
import type { EquityAgentDecision } from '../ai/equity-agent.js'
import type { EquityHoldingMode } from '../ai/mas/cash-equity/types.js'
import { getIndiaVix, type VixData } from '../data/vix.js'
import type { MarketId } from '../markets/types.js'
import type { Candle, Wave2CandidatePayload } from '../types/analysis.js'
import type { EquityAnalysisPipelineResult, UserEquityPreferences } from './equity-analysis.js'

export interface CashEquityCandleSet {
  readonly candles1d: Candle[]
  readonly candles1h: Candle[]
  readonly candles30m?: Candle[] | undefined
  readonly candles15m: Candle[]
  readonly candles5m?: Candle[] | undefined
}

export interface CashEquityMarketCandidateInput {
  readonly symbol: string
  readonly marketId: MarketId
  readonly stockCandles: CashEquityCandleSet
  readonly benchmarkCandles?: CashEquityCandleSet | null | undefined
  readonly benchmarkSymbol?: string | undefined
  readonly volatility?: VixData | undefined
  readonly microstructure?:
    | {
        readonly atp?: number | undefined
        readonly changePct?: number | undefined
        readonly volumeSurgeRatio?: number | undefined
        readonly obi?: number | undefined
        readonly minuteBuckets?: readonly number[] | undefined
        readonly dayHigh?: number | undefined
        readonly dayLow?: number | undefined
        readonly lastPrice?: number | undefined
      }
    | undefined
  readonly holdingMode?: EquityHoldingMode | undefined
  readonly shortable?: boolean | undefined
  readonly mode?: 'intraday' | 'swing' | undefined
  readonly triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined
  readonly wave2Context?: Wave2CandidatePayload | undefined
  readonly userId?: string | undefined
  readonly userPreferences?: UserEquityPreferences | undefined
}

/**
 * Dedicated Cash Equity analysis service decoupled from Stock F&O option chains so pure
 * equity setups across NSE and US Alpaca run through an isolated MAS without derivatives leakage.
 */
export class CashEquityAnalysisService {
  constructor(private readonly llmService: LLMService = new LLMService()) {}

  /**
   * Market-agnostic Cash Equity analysis entry point (usable by NSE, US Equities / Alpaca, or DAX).
   */
  /**
   * Market-agnostic cash stock pipeline accepting pre-fetched candles, benchmark metrics,
   * and account rules so NSE and US Alpaca adapters share one deliberation and scoring path.
   */
  public async analyzeMarketCandidate(input: CashEquityMarketCandidateInput): Promise<EquityAnalysisPipelineResult> {
    if (!input.stockCandles || input.stockCandles.candles15m.length === 0) {
      throw new Error(`Insufficient candle data for ${input.symbol}`)
    }

    const candles30m =
      input.stockCandles.candles30m && input.stockCandles.candles30m.length > 0
        ? input.stockCandles.candles30m
        : input.stockCandles.candles15m
    const mtf = analyzeMultiTimeframe(
      input.stockCandles.candles1h,
      candles30m,
      input.stockCandles.candles15m,
      input.stockCandles.candles5m && input.stockCandles.candles5m.length > 0
        ? input.stockCandles.candles5m
        : input.stockCandles.candles15m
    )
    const dailyContext = analyzeDailyContext(input.stockCandles.candles1d, input.stockCandles.candles15m)
    const benchmark = this.buildBenchmarkPayload(input)
    const currentPrice = input.microstructure?.lastPrice || mtf.tf15m.price
    const atp = input.microstructure?.atp || mtf.tf15m.vwap
    const vix = input.volatility ?? { current: 15, change: 0, sentiment: 'normal' as const }

    const masInput: Record<string, unknown> = {
      symbol: input.symbol,
      marketId: input.marketId,
      mode: input.mode ?? 'intraday',
      holdingMode: input.holdingMode ?? (input.marketId === 'NSE' ? 'MIS' : 'MARGIN'),
      shortable: input.shortable ?? true,
      tf1h: mtf.tf1h,
      tf30m: mtf.tf30m,
      tf15m: mtf.tf15m,
      tf5m: mtf.tf5m,
      ...(mtf.waveBundle ? { waveBundle: mtf.waveBundle } : {}),
      ...(input.triggerMode ? { triggerMode: input.triggerMode } : {}),
      ...(input.wave2Context ? { wave2Context: input.wave2Context } : {}),
      dailyContext,
      vix,
      microstructure: {
        atp,
        changePct: input.microstructure?.changePct ?? 0,
        volumeSurgeRatio: input.microstructure?.volumeSurgeRatio ?? 1.0,
        obi: input.microstructure?.obi ?? 0,
        minuteBuckets: input.microstructure?.minuteBuckets ?? [],
        dayHigh: input.microstructure?.dayHigh,
        dayLow: input.microstructure?.dayLow,
      },
      ...(benchmark ? { benchmark } : {}),
      userPreferences: input.userPreferences,
    }

    const aiRes = await this.llmService.analyzeCashEquityWithMAS(masInput, 'SCALPER', input.userId ?? '')
    const legacyMode: 'MIS' | 'CNC' = input.holdingMode === 'CNC' || input.holdingMode === 'CASH' ? 'CNC' : 'MIS'
    const decision = this.toEquityDecision(input.symbol, aiRes, currentPrice, legacyMode)

    return {
      decision,
      assetClass: 'EQUITY',
      vix,
      context: {
        symbol: input.symbol,
        currentPrice,
        atp,
        changePct: input.microstructure?.changePct ?? 0,
        volumeSurgeRatio: input.microstructure?.volumeSurgeRatio ?? 1.0,
        obi: input.microstructure?.obi ?? 0,
        tf5m: {
          price: mtf.tf5m?.price ?? currentPrice,
          rsi: mtf.tf5m?.rsi ?? 50,
          vwap: mtf.tf5m?.vwap ?? atp,
          trend: mtf.tf5m?.trend ?? 'NEUTRAL',
          atr14: mtf.tf5m?.atr14,
        },
        tf15m: {
          price: mtf.tf15m.price,
          rsi: mtf.tf15m.rsi,
          vwap: mtf.tf15m.vwap,
          trend: mtf.tf15m.trend,
          support: mtf.tf15m.support,
          resistance: mtf.tf15m.resistance,
        },
        tf1h: {
          trend: mtf.tf1h.trend,
          support: mtf.tf1h.support,
          resistance: mtf.tf1h.resistance,
        },
        dailyContext,
        relativeStrengthVsNifty: benchmark?.relativeStrength ?? 0,
        isFnoListed: false,
        ...(input.userPreferences?.stockOptionPreference
          ? { stockOptionPreference: input.userPreferences.stockOptionPreference }
          : {}),
        equityHoldingMode: legacyMode,
      },
    }
  }

  /**
   * NSE Kite adapter that fetches equity candles, India VIX, and NIFTY benchmark data
   * while skipping option-chain lookups before delegating to the market-agnostic pipeline.
   */
  public async analyzeNseCandidate(
    kc: KiteConnectInstance,
    symbol: string,
    userPreferences?: UserEquityPreferences,
    triggerMeta?: {
      triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined
      wave2Context?: Wave2CandidatePayload | undefined
    }
  ): Promise<EquityAnalysisPipelineResult> {
    const s = symbol.toUpperCase().trim()
    const scanState = globalKiteScanner.getStockState(s)

    const [stockCandles, niftyCandles, vix] = await Promise.all([
      getMultiTimeframeCandles(s, kc).catch(() => null),
      getMultiTimeframeCandles('NIFTY', kc).catch(() => null),
      getIndiaVix().catch(() => ({ current: 15, change: 0, sentiment: 'normal' as const })),
    ])

    if (!stockCandles || stockCandles.candles15m.length === 0) {
      throw new Error(`Insufficient candle data for ${s}`)
    }

    return this.analyzeMarketCandidate({
      symbol: s,
      marketId: 'NSE',
      stockCandles,
      benchmarkCandles: niftyCandles,
      benchmarkSymbol: 'NIFTY',
      volatility: vix,
      microstructure: scanState
        ? {
            lastPrice: scanState.lastPrice,
            atp: scanState.atp,
            changePct: scanState.changePct,
            volumeSurgeRatio: scanState.volumeSurgeRatio,
            obi: scanState.obi,
            minuteBuckets: scanState.minuteBuckets,
            dayHigh: scanState.high,
            dayLow: scanState.low,
          }
        : undefined,
      holdingMode: userPreferences?.equityHoldingMode ?? 'MIS',
      shortable: true,
      triggerMode: triggerMeta?.triggerMode,
      wave2Context: triggerMeta?.wave2Context,
      userPreferences,
    })
  }

  private buildBenchmarkPayload(input: CashEquityMarketCandidateInput) {
    const benchCandles = input.benchmarkCandles
    if (!benchCandles || benchCandles.candles15m.length === 0) return undefined

    const bench30m =
      benchCandles.candles30m && benchCandles.candles30m.length > 0 ? benchCandles.candles30m : benchCandles.candles15m
    const bench1h =
      benchCandles.candles1h && benchCandles.candles1h.length > 0 ? benchCandles.candles1h : benchCandles.candles15m
    const bench5m =
      benchCandles.candles5m && benchCandles.candles5m.length > 0 ? benchCandles.candles5m : benchCandles.candles15m
    const benchMtf = analyzeMultiTimeframe(bench1h, bench30m, benchCandles.candles15m, bench5m)
    const relativeStrength = this.calculateRelativeStrength(input.stockCandles.candles15m, benchCandles.candles15m)
    const changePct = this.calculateSessionChangePct(benchCandles.candles15m)

    return {
      symbol: input.benchmarkSymbol ?? (input.marketId === 'US_EQUITIES' ? 'SPY' : 'NIFTY'),
      trend15m: benchMtf.tf15m.trend || 'SIDEWAYS',
      rsi15m: benchMtf.tf15m.rsi || 50,
      changePct,
      relativeStrength,
    }
  }

  private calculateSessionChangePct(candles: Candle[]): number {
    if (candles.length === 0) return 0
    const toMs = (t: number) => (t > 1e11 ? t : t * 1000)
    const toDateKey = (t: number) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(toMs(t)))
    const latest = candles[candles.length - 1]!
    const latestDate = toDateKey(latest.time)
    const sessionOpen = candles.find((c) => toDateKey(c.time) === latestDate)?.open ?? candles[0]!.open
    if (sessionOpen <= 0) return 0
    return parseFloat((((latest.close - sessionOpen) / sessionOpen) * 100).toFixed(2))
  }

  private calculateRelativeStrength(stock15m: Candle[], benchmark15m: Candle[]): number {
    if (benchmark15m.length < 2 || stock15m.length < 2) return 0
    const stockLast = stock15m[stock15m.length - 1]!
    const stockPrev = stock15m[stock15m.length - 2]!
    const benchLast = benchmark15m[benchmark15m.length - 1]!
    const benchPrev = benchmark15m[benchmark15m.length - 2]!

    const stockPct = ((stockLast.close - stockPrev.close) / stockPrev.close) * 100
    const benchPct = ((benchLast.close - benchPrev.close) / benchPrev.close) * 100
    return parseFloat((stockPct - benchPct).toFixed(2))
  }

  private toEquityDecision(
    symbol: string,
    aiRes: AISuccessResponse | undefined,
    currentPrice: number,
    holdingMode: 'MIS' | 'CNC'
  ): EquityAgentDecision {
    const isValid = aiRes && aiRes.decision !== 'NO_TRADE' && aiRes.confidence >= 75
    if (!isValid) {
      return {
        symbol,
        decision: 'NO_TRADE',
        action: 'NONE',
        strike: null,
        entryPrice: currentPrice,
        stopLoss: currentPrice,
        targets: [],
        riskRewardRatio: 0,
        confidence: aiRes?.confidence ?? 0,
        holdingMode,
        reason: aiRes?.reason || 'Cash Equity MAS rejected setup due to low confidence or regime gating.',
      }
    }

    const action = aiRes.optionAction === 'SELL_EQUITY' || aiRes.decision === 'SELL' ? 'SELL_EQUITY' : 'BUY_EQUITY'
    return {
      symbol,
      decision: action === 'SELL_EQUITY' ? 'SELL' : 'BUY',
      action,
      strike: null,
      entryPrice: aiRes.entry || currentPrice,
      stopLoss: aiRes.stopLoss || (action === 'SELL_EQUITY' ? currentPrice * 1.015 : currentPrice * 0.985),
      targets: Array.isArray(aiRes.targets) && aiRes.targets.length > 0 ? aiRes.targets : [currentPrice * 1.015],
      riskRewardRatio: aiRes.riskRewardRatio || 1.5,
      confidence: aiRes.confidence,
      holdingMode,
      reason: aiRes.reason || 'Synthesized by Cash Equity MAS Orchestrator.',
    }
  }
}
