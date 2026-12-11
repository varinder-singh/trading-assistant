import type { KiteOptionsAnalysis } from '../analysis/kite-options.js'
import type { VixData } from '../data/vix.js'
import type { CompactWaveTelemetryBundle, GTIScore, TechnicalAnalysis } from '../types/analysis.js'
import type { MarketMode } from '../types/mode.js'
import type { DailyContext } from '../types/technical-analysis.js'

export type LLMTier = 'fast' | 'judge'
export type LLMThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high'

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LLMOptions {
  model?: string
  temperature?: number
  tier?: LLMTier
  thinkingLevel?: LLMThinkingLevel
}

export interface LLMToolParameterProperty {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array'
  description: string
  enum?: string[]
}

export interface LLMToolDefinition {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, LLMToolParameterProperty>
    required?: string[]
  }
  execute: (args: Record<string, unknown>) => Promise<unknown> | unknown
}

export interface LLMToolCallRecord {
  toolName: string
  args: Record<string, unknown>
  result: unknown
  durationMs: number
}

export interface LLMChatWithToolsResult {
  text: string
  toolCalls: LLMToolCallRecord[]
  estimatedInputTokens: number
  estimatedOutputTokens: number
  stepsUsed: number
  model?: string
}

export interface LLMToolOptions extends LLMOptions {
  maxToolRoundtrips?: number
  maxWallTimeMs?: number
}

export interface LLMProvider {
  name: string
  chat(messages: LLMMessage[], options?: LLMOptions): Promise<string>
  chatWithTools?(
    messages: LLMMessage[],
    tools: LLMToolDefinition[],
    options?: LLMToolOptions
  ): Promise<LLMChatWithToolsResult>
}

export type TradingAgentType = 'SCALPER' | 'TREND'

export type AgentStatus = 'thinking' | 'decided' | 'idle' | 'error'

export interface AgentUpdate {
  agent: string
  status: AgentStatus
  message: string
  data?: any
}

export interface OrchestratorResponse {
  activeAgent: TradingAgentType
  confidence: number
  rationale: string
}

export type MarketContext = {
  tf1h: TechnicalAnalysis
  tf30m: TechnicalAnalysis
  tf15m: TechnicalAnalysis
  tf5m: TechnicalAnalysis
  dailyContext: DailyContext | null
  optionsAnalysisZerodha: KiteOptionsAnalysis
  vix: VixData
  mode: MarketMode
  time: string
  gtiScore?: GTIScore
  waveBundle?: CompactWaveTelemetryBundle | undefined
}
export type AIDecision = 'BUY' | 'SELL' | 'NO_TRADE' | 'HOLD'
export type AIMarketActivitySetup = 'TRUE_BREAKOUT' | 'INSTITUTIONAL_TRAP' | 'TREND_CONTINUATION' | 'NONE'
export type AIMacroTrend = 'COMPRESSION_BULLISH' | 'EXPANDING_BEARISH' | 'SIDEWAYS'
export type AIInstrument = 'OPTIONS' | 'EQUITY'
export type AIOptionAction = 'BUY_CE' | 'BUY_PE' | 'BUY_EQUITY' | 'SELL_EQUITY' | 'NONE'

export interface AISuccessResponse {
  decision: AIDecision
  setup: AIMarketActivitySetup
  macroTrend: AIMacroTrend | string
  instrument: AIInstrument
  optionAction: AIOptionAction
  action?: 'BUY_EQUITY' | 'SELL_EQUITY' | 'BUY_CE' | 'BUY_PE' | 'NONE'
  assetClass?: 'INDEX_OPTION' | 'STOCK_OPTION' | 'EQUITY'
  holdingMode?: 'MIS' | 'CNC'
  strike: number | null
  reason: string // "<2-3 sentences citing technicals AND specific OI/buildup signals>",
  confidence: number // <0-100>,
  entry: number // - Current Index Price or Breakout Level>,
  stopLoss: number // - ACTUAL INDEX LEVEL FOR INVALIDATION>,
  targets: number[]
  riskRewardRatio: number //<e.g. 1.5 or 2.0>
  reducedPosition?: boolean // Set by confidence tier system: 60-75% confidence = reduced sizing (1 lot)
}

export interface TechnicalAgentResponse {
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  setup: AIMarketActivitySetup
  waveContext: {
    currentWave: string
    description: string
  }
  confidence: number
  keyLevels: {
    support: number
    resistance: number
  }
  reason: string
}

export interface OptionsAgentResponse {
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  confidence: number
  signals: string[]
  pcr: number
  oiWall: {
    resistance: number
    support: number
  }
  reason: string
}

export interface AIFailureResponse {
  decision: string
  reason: string
  confidence: number
}

// AI Sentiment
export type AISentimentSetup = 'positive' | 'negative' | 'neutral'
export type AISentimentResponse = {
  sentiment: AISentimentSetup
  confidence: number //<0.0 to 1.0>,
  reason: string // "<1-2 sentences citing the key headline(s) that drove the assessment>";
}
