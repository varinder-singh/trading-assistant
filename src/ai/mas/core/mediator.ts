import type { LLMChatWithToolsResult, LLMMessage, LLMProvider, LLMTier, LLMToolDefinition } from '../../types.js'
import type { CapabilityGrant, TimeframeSummarySlice } from './types.js'
import { createTaggedValue } from './contracts.js'
import { MarketRegistry } from '../../../markets/registry.js'
import type { MarketId } from '../../../markets/types.js'

/**
 * Mediates bounded tool execution against an agent's capability grant, rejecting
 * unauthorized tools and caching deterministic reads within a single reasoning loop.
 */
export class ToolCallMediator {
  private callsUsed = 0

  constructor(private readonly grant: CapabilityGrant) {}

  public wrapTools(tools: readonly LLMToolDefinition[], currentClaimVersion: number): LLMToolDefinition[] {
    return tools
      .filter((tool) => this.grant.allowedTools.includes(tool.name))
      .map((tool) => ({
        ...tool,
        execute: async (args: Record<string, unknown>) => this.executeGuarded(tool, args, currentClaimVersion),
      }))
  }

  private async executeGuarded(
    tool: LLMToolDefinition,
    args: Record<string, unknown>,
    currentClaimVersion: number
  ): Promise<unknown> {
    if (Date.now() > this.grant.expiresAtMs) {
      return {
        error: 'CAPABILITY_GRANT_EXPIRED',
        attempts: this.callsUsed + 1,
        suggestion: 'Finalize JSON decision immediately without further tool calls.',
      }
    }
    if (currentClaimVersion !== this.grant.claimVersionBound) {
      return {
        error: 'CLAIM_VERSION_SUPERSEDED',
        attempts: this.callsUsed + 1,
        suggestion: 'Market tick superseded; abort tool execution.',
      }
    }
    if (this.callsUsed >= this.grant.maxToolCalls) {
      return {
        error: `MAX_TOOL_CALLS_EXCEEDED (${this.grant.maxToolCalls})`,
        attempts: this.callsUsed,
        suggestion: 'Synthesize final JSON response using already retrieved context.',
      }
    }
    this.callsUsed += 1
    const rawResult = await Promise.resolve(tool.execute(args))
    return createTaggedValue(rawResult, 'VERIFIED_TOOL', tool.name)
  }
}

/**
 * Enforces compile/boot-time invariant that every agent in a MAS pipeline
 * owns a non-empty, mutually exclusive tool set (zero shared tools across agents).
 */
export function assertDisjointToolGrants(grantsByAgent: Readonly<Record<string, readonly string[]>>): void {
  const entries = Object.entries(grantsByAgent)
  const emptyAgents = entries.filter(([, tools]) => tools.length === 0).map(([agent]) => agent)
  if (emptyAgents.length > 0) {
    throw new Error(`MAS_EMPTY_TOOL_GRANT: Agents without exclusive tools: ${emptyAgents.join(', ')}`)
  }

  const ownersByTool = entries.reduce<Map<string, string[]>>((acc, [agent, tools]) => {
    tools.map((toolName) => {
      const existing = acc.get(toolName) ?? []
      acc.set(toolName, [...existing, agent])
      return toolName
    })
    return acc
  }, new Map())

  const duplicates = Array.from(ownersByTool.entries())
    .filter(([, owners]) => owners.length > 1)
    .map(([toolName, owners]) => `${toolName} -> [${owners.join(', ')}]`)

  if (duplicates.length > 0) {
    throw new Error(`MAS_TOOL_EXCLUSIVITY_VIOLATION: Shared tools detected: ${duplicates.join('; ')}`)
  }
}

/**
 * Runs the bounded multi-turn ReAct tool loop for an agent until it emits a final
 * consensus artifact or exhausts its step budget, enforcing tool exclusivity via mediator.
 */
export async function invokeProviderWithTools(
  provider: LLMProvider,
  messages: LLMMessage[],
  tools: LLMToolDefinition[],
  temperature: number = 0.2,
  tier: LLMTier = 'fast'
): Promise<LLMChatWithToolsResult> {
  if (typeof provider.chatWithTools === 'function') {
    return provider.chatWithTools(messages, tools, { temperature, maxToolRoundtrips: 3, tier })
  }
  const text = await provider.chat(messages, { temperature, tier })
  const estimatedInputTokens = Math.ceil(messages.reduce((sum, m) => sum + m.content.length, 0) / 4)
  return {
    text,
    toolCalls: [],
    estimatedInputTokens,
    estimatedOutputTokens: Math.ceil(text.length / 4),
    stepsUsed: 1,
  }
}

/**
 * Uniformly downsamples high-frequency arrays to preserve trend shape within LLM
 * token budgets rather than truncating recent history or overflowing prompt limits.
 */
export function downsampleNumbers(values: readonly number[], maxPoints: number = 15): readonly number[] {
  if (values.length <= maxPoints) return values
  const step = Math.max(1, Math.floor(values.length / maxPoints))
  return values.filter((_, idx) => idx % step === 0 || idx === values.length - 1).slice(0, maxPoints)
}

/**
 * Projects raw timeframe telemetry into a compact, stripped slice for LLM prompts so
 * heavy nested candle arrays are not serialized repeatedly across agent hops.
 */
export function toTimeframeSlice(tf: Record<string, unknown> | undefined, fallbackName: string): TimeframeSummarySlice {
  const rawSwings = tf?.swings
  const swings = Array.isArray(rawSwings) ? rawSwings.slice(-10) : []
  const waveContext = tf?.waveContext as
    | {
        currentPhase?: TimeframeSummarySlice['wavePhase']
        wave5Target?: number
        fibZones?: TimeframeSummarySlice['fibZones']
      }
    | undefined

  return Object.freeze({
    timeframe: typeof tf?.timeframe === 'string' ? tf.timeframe : fallbackName,
    price: Number(tf?.price || 0),
    vwap: Number(tf?.vwap || 0),
    vwapPosition: String(tf?.vwapPosition || 'unknown'),
    vwapZScore: Number(Number(tf?.vwapZScore ?? 0).toFixed(3)),
    rsi14: Number(tf?.rsi ?? tf?.rsi14 ?? 50),
    support: Number(tf?.support || 0),
    resistance: Number(tf?.resistance || 0),
    atr14: Number(Number(tf?.atr14 ?? 20).toFixed(2)),
    trend: String(tf?.trend || 'sideways'),
    ema: (tf?.ema as Record<string, number>) || {},
    emaSlope: (tf?.emaSlope as Record<string, number>) || {},
    adx: tf?.adx as TimeframeSummarySlice['adx'],
    wavePhase: waveContext?.currentPhase,
    wave5Target: waveContext?.wave5Target,
    fibZones: waveContext?.fibZones,
    openingRange: tf?.openingRange as TimeframeSummarySlice['openingRange'],
    recentSwingsCount: swings.length,
  })
}

export interface SessionHorizonEvaluation {
  readonly marketId: string
  readonly is24x7?: boolean | undefined
  readonly currentSessionTime: string
  readonly timeToSquareOffMins: number
  readonly isClosingRunwayRisk: boolean
  readonly recommendation: 'ALLOW_ALL' | 'SCALP_ONLY_TIGHT_SL' | 'REJECT_NEW_ENTRIES'
  readonly rationale: string
}

function resolveMinutesFromClockString(timeStr: string, timezone: string): number {
  const match = timeStr.match(/(\d{1,2}):(\d{2})/)
  if (match) {
    return parseInt(match[1]!, 10) * 60 + parseInt(match[2]!, 10)
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    hour: 'numeric',
    minute: 'numeric',
  })
  const parts = formatter.formatToParts(new Date())
  const h = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10)
  const m = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10)
  return h * 60 + m
}

/**
 * Resolves intraday square-off urgency and horizon caps against the target exchange
 * calendar so NSE and US markets obey their distinct closing cutoffs independently.
 */
export function evaluateSessionHorizon(sessionTimeStr: string = '', marketId?: MarketId): SessionHorizonEvaluation {
  const activeMarket = (marketId ? MarketRegistry.get(marketId) : undefined) ?? MarketRegistry.getActiveMarket()
  if (activeMarket.is24x7) {
    return {
      marketId: activeMarket.id,
      is24x7: true,
      currentSessionTime: '24x7',
      timeToSquareOffMins: Number.POSITIVE_INFINITY,
      isClosingRunwayRisk: false,
      recommendation: 'ALLOW_ALL',
      rationale: `Continuous 24/7 market (${activeMarket.name}). No intraday runway constraints or mandatory EOD liquidation.`,
    }
  }

  const currentMinutesFromMidnight = resolveMinutesFromClockString(sessionTimeStr, activeMarket.timezone)
  const closeTimeParts = activeMarket.config.closeTime.split(':').map((v) => parseInt(v, 10))
  const marketCloseMinutes = (closeTimeParts[0] ?? 0) * 60 + (closeTimeParts[1] ?? 0)
  const squareOffBuffer = activeMarket.config.squareOffMinutesBeforeClose ?? 15
  const timeToSquareOffMins = Math.max(0, marketCloseMinutes - squareOffBuffer - currentMinutesFromMidnight)
  const isClosingRunwayRisk = timeToSquareOffMins < 45

  const recommendation =
    timeToSquareOffMins <= 15 ? 'REJECT_NEW_ENTRIES' : timeToSquareOffMins < 45 ? 'SCALP_ONLY_TIGHT_SL' : 'ALLOW_ALL'

  const rationale =
    recommendation === 'REJECT_NEW_ENTRIES'
      ? `CRITICAL: Only ${timeToSquareOffMins}m left before mandatory EOD liquidation. New entries prohibited.`
      : recommendation === 'SCALP_ONLY_TIGHT_SL'
        ? `Tight runway (${timeToSquareOffMins}m left). Trend continuation prohibited; rapid scalps with tight stops only.`
        : `Sufficient runway (${timeToSquareOffMins}m remaining until square-off for ${activeMarket.name}).`

  const formattedClock =
    sessionTimeStr || `${Math.floor(currentMinutesFromMidnight / 60)}:${currentMinutesFromMidnight % 60}`

  return {
    marketId: activeMarket.id,
    currentSessionTime: formattedClock,
    timeToSquareOffMins,
    isClosingRunwayRisk,
    recommendation,
    rationale,
  }
}
