import type { Connect as KiteConnectInstance, Instrument } from 'kiteconnect'
import { getMultiTimeframeCandles } from '../data/yahoo.js'
import { analyzeDailyContext, analyzeMultiTimeframe } from './technical.js'
import { analyzeOptions, type KiteOptionInstrumentForAnalysis, type KiteOptionQuote } from './kite-options.js'
import { globalKiteScanner } from '../data/kite-scanner.js'
import { getCachedInstruments, isNearMonthlyExpiry } from '../data/instrument-classifier.js'
import { getOptionToken } from '../data/kite.js'
import { getIndiaVix, type VixData } from '../data/vix.js'
import { LLMService } from '../ai/llm.js'
import type { AISuccessResponse } from '../ai/types.js'
import type { EquityAgentDecision } from '../ai/equity-agent.js'
import { computeBidAskSpreadPct } from '../ai/mas/stock-options/blackboard.js'
import { STOCK_OPTION_MAX_PREMIUM_RISK_PCT } from '../execution/expiry-risk-profile.js'
import { resolveAssetRiskBudget } from '../execution/risk-budget.js'
import type { MarketId } from '../markets/types.js'
import type { Candle, Wave2CandidatePayload } from '../types/analysis.js'
import type { EquityAnalysisPipelineResult, UserEquityPreferences } from './equity-analysis.js'

export interface StockOptionsCandleSet {
  readonly candles1d: Candle[]
  readonly candles1h: Candle[]
  readonly candles30m?: Candle[] | undefined
  readonly candles15m: Candle[]
  readonly candles5m?: Candle[] | undefined
}

export interface StockOptionsChainSnapshotInput {
  readonly atmStrike?: number | undefined
  readonly lotSize?: number | undefined
  readonly nearestExpiry?: string | undefined
  readonly daysToExpiry?: number | undefined
  readonly minDaysToExpiry?: number | undefined
  readonly isNearPhysicalSettlement?: boolean | undefined
  readonly isInFnoBan?: boolean | undefined
  readonly maxOptionRiskPerTrade?: number | null | undefined
  readonly optionStopLossPct?: number | undefined
  readonly pcr?: number | undefined
  readonly marketFlow?: string | undefined
  readonly supportWall?: number | undefined
  readonly resistanceWall?: number | undefined
  readonly ivRank?: number | undefined
  readonly rows: readonly Record<string, unknown>[]
}

export interface StockOptionsMarketCandidateInput {
  readonly symbol: string
  readonly marketId: MarketId
  readonly stockCandles: StockOptionsCandleSet
  readonly benchmarkCandles?: StockOptionsCandleSet | null | undefined
  readonly benchmarkSymbol?: string | undefined
  readonly volatility?: VixData | undefined
  readonly optionChain?: StockOptionsChainSnapshotInput | undefined
  readonly optionDetails?: EquityAnalysisPipelineResult['optionDetails'] | undefined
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
  readonly isInFnoBan?: boolean | undefined
  readonly mode?: 'intraday' | 'swing' | undefined
  readonly triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined
  readonly wave2Context?: Wave2CandidatePayload | undefined
  readonly userId?: string | undefined
  readonly userPreferences?: UserEquityPreferences | undefined
}

type KiteQuoteWithDepth = KiteOptionQuote & {
  depth?: {
    buy?: Array<{ price?: number }>
    sell?: Array<{ price?: number }>
  }
}

/**
 * Checks whether at least one liquid option strike around ATM satisfies the user's
 * 1-lot option risk cap before running the Stock Options MAS pipeline.
 */
export function hasAffordableLiquidOptionStrike(
  optionChain: StockOptionsChainSnapshotInput | undefined,
  maxOptionRiskPerTrade: number | null,
  optionStopLossPct: number,
  maxBidAskSpreadPct = 12
): boolean {
  if (maxOptionRiskPerTrade === null || !optionChain || optionChain.rows.length === 0) {
    return true
  }
  const lotSize = optionChain.lotSize || 1
  const slPct = optionChain.optionStopLossPct ?? optionStopLossPct
  return optionChain.rows.some((row) => {
    const ltp = Number(row.ltp ?? row.last_price ?? 0)
    const spreadPct = Number(row.spreadPct ?? 0)
    if (ltp <= 0 || spreadPct > maxBidAskSpreadPct) return false
    return lotSize * ltp * slPct <= maxOptionRiskPerTrade
  })
}

/**
 * Dedicated Stock F&O Options analysis service decoupled from Index Options and Cash Equity
 * flows so SEBI physical settlement rules, lot risk caps, and option spreads stay isolated.
 */
export class StockOptionsAnalysisService {
  constructor(private readonly llmService: LLMService = new LLMService()) {}

  /**
   * Reads the nearest monthly NFO option expiry and lot size from the cached Kite instrument
   * list so upfront pre-routing avoids costly full option-chain downloads near expiry.
   */
  public async inspectNseNearestOptionExpiry(
    kc: KiteConnectInstance,
    symbol: string
  ): Promise<{ nearestExpiry: Date | null; lotSize: number }> {
    const s = symbol.toUpperCase().trim()
    try {
      const nfo = await getCachedInstruments(kc, 'NFO')
      const matches = nfo
        .filter(
          (i): i is Instrument =>
            i.name === s && i.segment === 'NFO-OPT' && (i.instrument_type === 'CE' || i.instrument_type === 'PE')
        )
        .filter((i) => i.expiry instanceof Date && !Number.isNaN(i.expiry.getTime()))
        .sort((a, b) => a.expiry.getTime() - b.expiry.getTime())

      const first = matches[0]
      if (!first) return { nearestExpiry: null, lotSize: 1 }
      return { nearestExpiry: first.expiry, lotSize: Number(first.lot_size) || 1 }
    } catch {
      return { nearestExpiry: null, lotSize: 1 }
    }
  }

  /**
   * Builds a focused ±5-strike NSE stock option chain snapshot with live bid-ask spreads,
   * OI buildup, and lot size metrics using cached NFO metadata and live quotes.
   */
  public async fetchNseStockOptionChainSnapshot(
    kc: KiteConnectInstance,
    symbol: string,
    spotPrice: number
  ): Promise<StockOptionsChainSnapshotInput | undefined> {
    const s = symbol.toUpperCase().trim()
    try {
      const nfo = await getCachedInstruments(kc, 'NFO')
      const symbolOptions = nfo.filter(
        (i): i is Instrument & { instrument_type: 'CE' | 'PE' } =>
          i.name === s && i.segment === 'NFO-OPT' && (i.instrument_type === 'CE' || i.instrument_type === 'PE')
      )
      if (symbolOptions.length === 0) return undefined

      const sortedByExpiry = [...symbolOptions].sort((a, b) => a.expiry.getTime() - b.expiry.getTime())
      const nearestDate = sortedByExpiry[0]!.expiry
      const nearestKey = nearestDate.toISOString().slice(0, 10)
      const nearestContracts = sortedByExpiry.filter((i) => i.expiry.toISOString().slice(0, 10) === nearestKey)
      const strikes = [...new Set(nearestContracts.map((i) => Number(i.strike)))].sort((a, b) => a - b)
      const selectedStrikes = this.selectFocusedStrikes(strikes, spotPrice)

      const instrumentsForAnalysis: KiteOptionInstrumentForAnalysis[] = nearestContracts
        .filter((i) => selectedStrikes.includes(Number(i.strike)))
        .map((i) => ({
          instrument_type: i.instrument_type,
          strike: Number(i.strike),
          tradingsymbol: i.tradingsymbol,
          instrument_token: Number(i.instrument_token),
          expiry: nearestKey,
        }))

      const nfoSymbols = instrumentsForAnalysis.map((i) => `NFO:${i.tradingsymbol}`)
      const quotes =
        nfoSymbols.length > 0
          ? ((await kc.getQuote(nfoSymbols).catch(() => ({}))) as Record<string, KiteQuoteWithDepth>)
          : ({} as Record<string, KiteQuoteWithDepth>)

      const analysis = analyzeOptions(quotes, instrumentsForAnalysis, spotPrice)
      const lotSize = Number(nearestContracts[0]?.lot_size) || 1
      const daysToExpiry = Math.max(
        0,
        Number(((nearestDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24)).toFixed(2))
      )

      const enrichedRows = analysis.rows.map((row) => {
        const q = quotes[`NFO:${row.symbol}`]
        const bid = Number(q?.depth?.buy?.[0]?.price ?? 0)
        const ask = Number(q?.depth?.sell?.[0]?.price ?? 0)
        return {
          ...row,
          bid,
          ask,
          spreadPct: computeBidAskSpreadPct(bid, ask),
        }
      })

      return {
        atmStrike: analysis.atmStrike,
        lotSize,
        nearestExpiry: nearestKey,
        daysToExpiry,
        minDaysToExpiry: 4,
        isNearPhysicalSettlement: isNearMonthlyExpiry(nearestDate),
        pcr: analysis.pcr,
        marketFlow: analysis.marketFlow,
        supportWall: analysis.support,
        resistanceWall: analysis.resistance,
        ivRank: analysis.ivRank ?? 50,
        rows: enrichedRows,
      }
    } catch {
      return undefined
    }
  }

  /**
   * Market-agnostic Stock Options deliberation pipeline shared by NSE NFO and US Alpaca
   * options, routing compressed candle, benchmark, and option-chain slices to StockOptionsMAS.
   */
  public async analyzeMarketCandidate(input: StockOptionsMarketCandidateInput): Promise<EquityAnalysisPipelineResult> {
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

    const stockOptionBudget = resolveAssetRiskBudget(input.userPreferences, 'STOCK_OPTION')
    const masInput: Record<string, unknown> = {
      symbol: input.symbol,
      marketId: input.marketId,
      mode: input.mode ?? 'intraday',
      isInFnoBan: input.isInFnoBan ?? input.optionChain?.isInFnoBan ?? false,
      maxOptionRiskPerTrade:
        input.optionChain?.maxOptionRiskPerTrade !== undefined
          ? input.optionChain.maxOptionRiskPerTrade
          : stockOptionBudget.maxRiskPerTrade,
      optionStopLossPct:
        input.optionChain?.optionStopLossPct ??
        Number(process.env.STOCK_OPTION_RISK_PCT || STOCK_OPTION_MAX_PREMIUM_RISK_PCT),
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
      ...(input.optionChain ? { stockOptionChain: input.optionChain } : {}),
      userPreferences: input.userPreferences,
    }

    const aiRes = await this.llmService.analyzeStockOptionsWithMAS(masInput, 'SCALPER', input.userId ?? '')
    const holdingMode = input.userPreferences?.equityHoldingMode ?? 'MIS'
    const decision = this.toStockOptionDecision(input.symbol, aiRes, currentPrice, holdingMode)

    return {
      decision,
      assetClass: 'STOCK_OPTION',
      vix,
      ...(input.optionDetails ? { optionDetails: input.optionDetails } : {}),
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
        isFnoListed: true,
        ...(input.userPreferences?.stockOptionPreference
          ? { stockOptionPreference: input.userPreferences.stockOptionPreference }
          : {}),
        equityHoldingMode: holdingMode,
      },
    }
  }

  /**
   * Inspects NSE option chain affordability against `maxRiskPerTrade` so F&O stocks whose
   * strikes all exceed the user's option risk cap can pre-route cleanly to Cash Equity.
   */
  public async inspectNseOptionAffordability(
    kc: KiteConnectInstance,
    symbol: string,
    maxRiskPerTrade: number | null,
    optionStopLossPct: number
  ): Promise<{ optionChain?: StockOptionsChainSnapshotInput | undefined; hasAffordableStrike: boolean }> {
    if (maxRiskPerTrade === null) {
      return { hasAffordableStrike: true }
    }
    const s = symbol.toUpperCase().trim()
    let spot = globalKiteScanner.getStockState(s)?.lastPrice ?? 0
    if (spot <= 0 && typeof (kc as { getQuote?: unknown }).getQuote === 'function') {
      const qMap = (await kc.getQuote([`NSE:${s}`]).catch(() => ({}))) as Record<string, { last_price?: number }>
      spot = Number(qMap[`NSE:${s}`]?.last_price ?? 0)
    }
    if (spot <= 0) {
      return { hasAffordableStrike: true }
    }
    const optionChain = await this.fetchNseStockOptionChainSnapshot(kc, s, spot)
    return {
      optionChain,
      hasAffordableStrike: hasAffordableLiquidOptionStrike(optionChain, maxRiskPerTrade, optionStopLossPct),
    }
  }

  /**
   * NSE Kite adapter fetching stock/NIFTY candles, VIX, and NFO chain depth before resolving
   * exact NFO contract details and guarding against silent Put-to-Cash-Short conversions.
   */
  public async analyzeNseCandidate(
    kc: KiteConnectInstance,
    symbol: string,
    userPreferences?: UserEquityPreferences,
    preloadedOptionChain?: StockOptionsChainSnapshotInput,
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

    const approxSpot = scanState?.lastPrice || stockCandles.candles15m[stockCandles.candles15m.length - 1]!.close
    const optionChain = preloadedOptionChain ?? (await this.fetchNseStockOptionChainSnapshot(kc, s, approxSpot))

    const result = await this.analyzeMarketCandidate({
      symbol: s,
      marketId: 'NSE',
      stockCandles,
      benchmarkCandles: niftyCandles,
      benchmarkSymbol: 'NIFTY',
      volatility: vix,
      optionChain,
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
      triggerMode: triggerMeta?.triggerMode,
      wave2Context: triggerMeta?.wave2Context,
      userPreferences,
    })

    return this.resolveNseContractOrAbstain(kc, s, result, userPreferences, optionChain)
  }

  private async resolveNseContractOrAbstain(
    kc: KiteConnectInstance,
    symbol: string,
    result: EquityAnalysisPipelineResult,
    userPreferences?: UserEquityPreferences,
    optionChain?: StockOptionsChainSnapshotInput
  ): Promise<EquityAnalysisPipelineResult> {
    const { decision } = result
    const isDirectional = decision.decision === 'BUY' || decision.decision === 'SELL'
    if (!isDirectional || (decision.action !== 'BUY_CE' && decision.action !== 'BUY_PE') || !decision.strike) {
      return result
    }

    const optType = decision.action === 'BUY_PE' ? 'PE' : 'CE'
    const option = await getOptionToken(kc, symbol, decision.strike, optType)
    if (option && !isNearMonthlyExpiry(option.expiry)) {
      const matchedRow = optionChain?.rows.find(
        (row) => Number(row.strike) === Number(decision.strike) && String(row.type || '').toUpperCase() === optType
      )
      const preLlmLtp = Number(matchedRow?.ltp ?? matchedRow?.last_price ?? 0)
      return {
        ...result,
        assetClass: 'STOCK_OPTION',
        optionDetails: {
          ...option,
          ...(preLlmLtp > 0 ? { preLlmLtp } : {}),
        },
      }
    }

    if (decision.action === 'BUY_PE') {
      console.warn(
        `[StockOptionsAnalysis] Option contract unavailable near expiry for bearish ${symbol}. Silent Put-to-Cash-Short conversion PROHIBITED.`
      )
      return {
        ...result,
        assetClass: 'STOCK_OPTION',
        decision: {
          ...decision,
          decision: 'NO_TRADE',
          action: 'NONE',
          reason: `${decision.reason} [ABSTAIN: Stock option unavailable near expiry; silent cash short conversion prohibited]`,
        },
      }
    }

    if (userPreferences?.stockOptionPreference === 'OPTIONS_ONLY') {
      return {
        ...result,
        assetClass: 'STOCK_OPTION',
        decision: {
          ...decision,
          decision: 'NO_TRADE',
          action: 'NONE',
          reason: `${decision.reason} [ABSTAIN: Eligible stock CE contract unavailable under OPTIONS_ONLY mandate]`,
        },
      }
    }

    return {
      ...result,
      assetClass: 'EQUITY',
      decision: {
        ...decision,
        action: 'BUY_EQUITY',
        strike: null,
      },
    }
  }

  private selectFocusedStrikes(strikes: readonly number[], spotPrice: number): number[] {
    if (strikes.length === 0) return []
    const atmIdx =
      spotPrice > 0
        ? strikes.reduce(
            (bestIdx, strike, idx) =>
              Math.abs(strike - spotPrice) < Math.abs((strikes[bestIdx] ?? Infinity) - spotPrice) ? idx : bestIdx,
            0
          )
        : Math.floor(strikes.length / 2)
    return strikes.slice(Math.max(0, atmIdx - 5), Math.min(strikes.length, atmIdx + 6))
  }

  private buildBenchmarkPayload(input: StockOptionsMarketCandidateInput) {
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

    return {
      symbol: input.benchmarkSymbol ?? (input.marketId === 'US_EQUITIES' ? 'SPY' : 'NIFTY'),
      trend15m: benchMtf.tf15m.trend || 'SIDEWAYS',
      rsi15m: benchMtf.tf15m.rsi || 50,
      relativeStrength,
    }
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

  private toStockOptionDecision(
    symbol: string,
    aiRes: AISuccessResponse | undefined,
    currentPrice: number,
    holdingMode: 'MIS' | 'CNC'
  ): EquityAgentDecision {
    const isValidOptionAction = aiRes?.optionAction === 'BUY_CE' || aiRes?.optionAction === 'BUY_PE'
    const hasStrike = Boolean(aiRes?.strike && aiRes.strike > 0)
    const isValid = Boolean(
      aiRes && aiRes.decision === 'BUY' && isValidOptionAction && hasStrike && aiRes.confidence >= 75
    )

    if (!isValid || !aiRes) {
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
        reason: aiRes?.reason || 'Stock Options MAS rejected setup due to settlement, liquidity, or regime gates.',
      }
    }

    const optAction = aiRes.optionAction as 'BUY_CE' | 'BUY_PE'
    return {
      symbol,
      decision: optAction === 'BUY_PE' ? 'SELL' : 'BUY',
      action: optAction,
      strike: aiRes.strike,
      entryPrice: aiRes.entry || currentPrice,
      stopLoss: aiRes.stopLoss || (optAction === 'BUY_PE' ? currentPrice * 1.01 : currentPrice * 0.99),
      targets:
        Array.isArray(aiRes.targets) && aiRes.targets.length > 0
          ? aiRes.targets
          : [optAction === 'BUY_PE' ? currentPrice * 0.98 : currentPrice * 1.02],
      riskRewardRatio: aiRes.riskRewardRatio || 1.5,
      confidence: aiRes.confidence,
      holdingMode,
      reason: aiRes.reason || 'Synthesized by Isolated Stock Options MAS Orchestrator.',
    }
  }
}
