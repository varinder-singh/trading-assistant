import type { Connect as KiteConnectInstance } from 'kiteconnect'
import { classifyInstrument, isNearMonthlyExpiry } from '../data/instrument-classifier.js'
import { EquityAnalystAgent, type EquityAnalysisContext, type EquityAgentDecision } from '../ai/equity-agent.js'
import { LLMService } from '../ai/llm.js'
import type { VixData } from '../data/vix.js'
import { CashEquityAnalysisService } from './cash-equity-analysis.js'
import { StockOptionsAnalysisService } from './stock-options-analysis.js'
import { STOCK_OPTION_MAX_PREMIUM_RISK_PCT } from '../execution/expiry-risk-profile.js'
import { resolveAssetRiskBudget } from '../execution/risk-budget.js'
import type { Wave2CandidatePayload } from '../types/analysis.js'

export interface EquityAnalysisPipelineResult {
  decision: EquityAgentDecision
  assetClass: 'EQUITY' | 'STOCK_OPTION'
  context?: EquityAnalysisContext
  vix?: VixData
  optionDetails?: {
    symbol: string
    token: number
    expiry: Date
    lotSize: number
    preLlmLtp?: number | undefined
  }
}

export interface UserEquityPreferences {
  stockOptionPreference?: string
  equityHoldingMode?: 'MIS' | 'CNC'
  equityCapital?: number | null
  equityRiskPerTrade?: number | null
  stockOptionsCapital?: number | null
  stockOptionsRiskPerTrade?: number | null
}

/**
 * Top-level equity router enforcing deterministic upfront domain separation: non-F&O,
 * EQUITY_ONLY, and near-expiry F&O stocks pre-route cleanly to CashEquityAnalysisService,
 * while eligible F&O stocks outside SEBI physical settlement route to StockOptionsAnalysisService.
 */
export class EquityAnalysisService {
  constructor(
    _agent: EquityAnalystAgent = new EquityAnalystAgent(),
    llmService: LLMService = new LLMService(),
    private readonly cashEquityService: CashEquityAnalysisService = new CashEquityAnalysisService(llmService),
    private readonly stockOptionsService: StockOptionsAnalysisService = new StockOptionsAnalysisService(llmService)
  ) {}

  /**
   * Executes upfront pre-routing for an NSE stock candidate so Cash Equity MAS and Stock F&O
   * Options MAS run in complete isolation without leaking options chains or cash shorts.
   */
  public async analyzeCandidate(
    kc: KiteConnectInstance,
    symbol: string,
    userPreferences?: UserEquityPreferences,
    triggerMeta?: {
      triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK' | undefined
      wave2Context?: Wave2CandidatePayload | undefined
    }
  ): Promise<EquityAnalysisPipelineResult> {
    const s = symbol.toUpperCase().trim()
    const classification = await classifyInstrument(kc, s)
    if (!classification.isFnoListed || userPreferences?.stockOptionPreference === 'EQUITY_ONLY') {
      return this.cashEquityService.analyzeNseCandidate(kc, s, userPreferences, triggerMeta)
    }

    const expiryInfo = await this.stockOptionsService.inspectNseNearestOptionExpiry(kc, s)
    if (!expiryInfo.nearestExpiry || isNearMonthlyExpiry(expiryInfo.nearestExpiry)) {
      if (userPreferences?.stockOptionPreference === 'OPTIONS_ONLY') {
        return {
          assetClass: 'STOCK_OPTION',
          decision: {
            symbol: s,
            decision: 'NO_TRADE',
            action: 'NONE',
            strike: null,
            entryPrice: 0,
            stopLoss: 0,
            targets: [],
            riskRewardRatio: 0,
            confidence: 0,
            holdingMode: userPreferences?.equityHoldingMode ?? 'MIS',
            reason:
              'Option contract unavailable or within SEBI 4-day physical settlement window under OPTIONS_ONLY mandate.',
          },
        }
      }

      return this.cashEquityService.analyzeNseCandidate(kc, s, userPreferences, triggerMeta)
    }

    const stockOptionBudget = resolveAssetRiskBudget(userPreferences, 'STOCK_OPTION')
    let preloadedChain: Parameters<StockOptionsAnalysisService['analyzeNseCandidate']>[3] = undefined
    if (
      userPreferences?.stockOptionPreference !== 'OPTIONS_ONLY' &&
      stockOptionBudget.maxRiskPerTrade !== null &&
      typeof this.stockOptionsService.inspectNseOptionAffordability === 'function'
    ) {
      const affordability = await this.stockOptionsService.inspectNseOptionAffordability(
        kc,
        s,
        stockOptionBudget.maxRiskPerTrade,
        Number(process.env.STOCK_OPTION_RISK_PCT || STOCK_OPTION_MAX_PREMIUM_RISK_PCT)
      )
      if (!affordability.hasAffordableStrike) {
        return this.cashEquityService.analyzeNseCandidate(kc, s, userPreferences, triggerMeta)
      }
      preloadedChain = affordability.optionChain
    }

    const optionResult = await this.stockOptionsService.analyzeNseCandidate(
      kc,
      s,
      userPreferences,
      preloadedChain,
      triggerMeta
    )
    const shouldFallbackWave2ToEquity =
      triggerMeta?.triggerMode === 'WAVE2_PULLBACK' &&
      userPreferences?.stockOptionPreference !== 'OPTIONS_ONLY' &&
      optionResult.decision.decision === 'NO_TRADE' &&
      String(optionResult.decision.reason || '').includes('WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY')

    if (shouldFallbackWave2ToEquity) {
      return this.cashEquityService.analyzeNseCandidate(kc, s, userPreferences, triggerMeta)
    }

    return optionResult
  }

  /**
   * Safety guard prohibiting silent conversion of bearish Put Option signals into naked
   * cash equity shorts when stock option contracts become unavailable near expiry.
   */
  private applyCashEquityFallback(decision: EquityAgentDecision): EquityAgentDecision {
    const isBearish = decision.action === 'BUY_PE' || decision.decision === 'SELL'
    if (!isBearish) {
      return { ...decision, action: 'BUY_EQUITY' }
    }

    // Strict institutional rule: Do not silently convert a Put Option intent into a naked intraday cash short!
    // A Put option has strictly capped downside risk, whereas a short equity position has uncapped upside risk.
    console.warn(
      `[EquityAnalysis] Stock option unavailable for bearish setup ${decision.symbol}. Silent conversion of Put Option to Cash Short is PROHIBITED. Abstaining.`
    )
    return {
      ...decision,
      action: 'NONE',
      decision: 'NO_TRADE',
      reason: `${decision.reason} [ABSTAIN: Stock option unavailable near expiry; silent cash short conversion prohibited]`,
    }
  }
}

export const equityAnalysisService = new EquityAnalysisService()
