import type { AIMarketActivitySetup, AISuccessResponse, LLMProvider, TradingAgentType } from '../../types.js'
import type { MarketId } from '../../../markets/types.js'
import { safeJsonParse } from '../../../utils/json-sanitizer.js'
import {
  AgentBudget,
  AtomicBudgetLedger,
  MessageBusValidator,
  RunDeadline,
  buildAgentCapabilityGrant,
} from '../core/contracts.js'
import { ToolCallMediator, invokeProviderWithTools } from '../core/mediator.js'
import { extractWaveBundleFromInput } from '../core/wave-guardrails.js'
import { buildTraceSpan } from '../core/telemetry.js'
import type { AgentMessage, AgentTraceSpan, DeliberationCouncilSynthesis, DeliberationSpeech } from '../core/types.js'
import type { StockOptionsVerifier } from './blackboard.js'
import { StockOptionsMathValidator, StockOptionsToolRegistry } from './tools.js'
import {
  STOCK_OPTIONS_TOOL_GRANTS,
  type StockOptionAction,
  type StockOptionBenchmarkReport,
  type StockOptionChainReport,
  type StockOptionCriticReport,
  type StockOptionPositionEvaluationHistoryEntry,
  type StockOptionPositionGuardianReport,
  type StockOptionStructureReport,
  type StockOptionStructureSlice,
  type StockOptionsBlackboard,
} from './types.js'

type JsonRecord = Record<string, unknown>

function asBias(value: unknown): 'BULLISH' | 'BEARISH' | 'NEUTRAL' {
  return value === 'BULLISH' || value === 'BEARISH' || value === 'NEUTRAL' ? value : 'NEUTRAL'
}

export function resolveStockOptionSpotPrice(structureSlice?: StockOptionStructureSlice): number {
  const spot = structureSlice?.tf15m?.price ?? structureSlice?.tf5m?.price ?? structureSlice?.tf1h?.price
  if (!spot || spot <= 0) {
    throw new Error(`Cannot resolve valid spot price for ${structureSlice?.symbol || 'UNKNOWN'}`)
  }
  return spot
}

/**
 * Underlying stock chart specialist analyzing multi-timeframe VWAP, swings, and tape
 * surge without inspecting option strikes, preventing option spread noise from skewing trend calls.
 */
export class StockOptionStructureAgent {
  public static readonly AGENT_NAME = 'StockOptionStructureAgent' as const

  public async analyze(
    blackboard: StockOptionsBlackboard,
    provider: LLMProvider,
    bus: MessageBusValidator,
    verifier: StockOptionsVerifier,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<{ envelope: AgentMessage<StockOptionStructureReport>; span: AgentTraceSpan }> {
    const startedAtMs = Date.now()
    const agentBudget = new AgentBudget(3, 3, 10000, 10000)
    const allowedTools = STOCK_OPTIONS_TOOL_GRANTS[StockOptionStructureAgent.AGENT_NAME] ?? []
    const grant = buildAgentCapabilityGrant({
      agentName: StockOptionStructureAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      allowedTools,
      readableSlices: ['structureSlice', 'rawSwingPoints15m'],
      writableFields: ['structureEnvelope'],
    })
    const tools = new ToolCallMediator(grant).wrapTools(
      StockOptionsToolRegistry.buildStructureTools(blackboard),
      blackboard.claimVersion
    )

    const reservation = budgetLedger.reserve(2500)
    if (!reservation.allowed) {
      throw new Error('WORKFLOW_TOKEN_BUDGET_EXHAUSTED before StockOptionStructureAgent')
    }

    const llmResult = await invokeProviderWithTools(
      provider,
      [
        { role: 'system', content: this.buildSystemPrompt(blackboard) },
        {
          role: 'user',
          content: `Analyze this scoped StockOptionStructureSlice:\n${JSON.stringify(blackboard.structureSlice, null, 2)}`,
        },
      ],
      tools,
      0.2
    )
    const totalTokens = llmResult.estimatedInputTokens + llmResult.estimatedOutputTokens
    budgetLedger.settle(2500, totalTokens)
    agentBudget.recordStep(llmResult.toolCalls.length, totalTokens)

    const parsed = this.parseReport(llmResult.text, blackboard)
    const selfCheck = verifier.verifySelfModelOutput({
      bias: parsed.bias,
      reason: parsed.reason,
      citedIndicators: parsed.citedIndicators,
      structure: blackboard.structureSlice,
    })
    verifier.updatePeerCredence(StockOptionStructureAgent.AGENT_NAME, selfCheck.valid)

    const adjustedReport: StockOptionStructureReport = selfCheck.valid
      ? parsed
      : {
          ...parsed,
          confidence: Math.max(0, parsed.confidence - 20),
          reason: `${parsed.reason} [Self-Verifier Penalty: ${selfCheck.discrepancies.join('; ')}]`,
        }

    const envelope = bus.createSignedEnvelope<StockOptionStructureReport>({
      correlationId: blackboard.runId,
      sender: StockOptionStructureAgent.AGENT_NAME,
      recipient: StockOptionConsensusJudgeAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      deadline,
      lifecycleState: 'succeeded',
      handoff: {
        claim: adjustedReport,
        provenance: {
          sourceAgent: StockOptionStructureAgent.AGENT_NAME,
          citedFields: ['tf15m.rsi14', 'tf15m.vwap', 'microstructure.volumeSurgeRatio', 'microstructure.obi'],
          toolCallsUsed: llmResult.toolCalls.map((t) => t.toolName),
        },
        uncertainty: selfCheck.discrepancies,
        action: 'PROPOSE',
        permissions: grant.writableFields,
        resultSchema: 'StockOptionStructureReport.v1',
        acceptance: {
          verifiedCitations: selfCheck.valid,
          verifiedReasoningActionMatch: selfCheck.valid,
          withinDeadline: !deadline.isExpired(),
        },
      },
    })

    const span = buildTraceSpan({
      nodeId: 'stock_option_structure_agent',
      agentName: StockOptionStructureAgent.AGENT_NAME,
      startedAtMs,
      status: selfCheck.valid ? 'ok' : 'degraded',
      summary: `Structure (${blackboard.marketId}): ${adjustedReport.bias} (${adjustedReport.confidence}%)`,
      llmResult,
      workflowId: blackboard.runId,
      stepIndex: 0,
      pattern: 'PARALLEL_FANOUT',
      target: StockOptionConsensusJudgeAgent.AGENT_NAME,
      lifecycleState: 'succeeded',
    })

    return { envelope, span }
  }

  private buildSystemPrompt(blackboard: StockOptionsBlackboard): string {
    return `You are the StockOptionStructureAgent inside an institutional Stock F&O Options Multi-Agent System (${blackboard.marketName} | Currency: ${blackboard.currency}).
Analyze ONLY the underlying stock price action and tape microstructure for ${blackboard.symbol}. Never suggest index or cash-equity actions directly.
Use your exclusive tools \`inspectStockOptionSwingsAndVwap\`, \`inspectStockOptionWaveConfluence\`, \`inspectStockOptionMicrostructure\`, and \`inspectStockOptionSessionHorizon\` before deciding.

WAVE + FIB + RSI V2 RULES (ARM C):
- Prefer Setup A (Wave 2 Golden Zone 50%-70% pullback of Wave 1 with 15m/5m RSI resetting without breaking <30 bullish / >70 bearish) or Setup B (Wave 5 exhaustion with clear Regular RSI Divergence).
- Obey 15m Wave 3 RSI Rule (\`w3RsiFail15m\`) and 60m direction alignment when \`waveBundle\` is present; ignore noisy 5m W3 RSI checks and single-TF Wave 4 overlap.

ENTRY-STRUCTURE ALIGNMENT RULES:
- Never recommend BUY_CALL when 15m resistance is < 0.35% overhead without a confirmed 15m candle close above resistance, or when spot is overextended at the Day-0 high (dayRangePosition >= 0.90 and vwapExtensionAtr >= 1.8).
- Never recommend BUY_PUT when 15m support is < 0.35% underneath without a confirmed 15m candle close below support, or when spot is overextended at the Day-0 low (dayRangePosition <= 0.10 and vwapExtensionAtr <= -1.8).
- Use inspectStockOptionSwingsAndVwap.entryAlignment before picking bullish/bearish bias.

CONTINUATION TARGET RULES (CRITICAL FOR BREAKDOWNS & BREAKOUTS):
- On a BEARISH breakdown near intraday lows, NEVER set candidateTargets[0] to nearby intraday \`support\`; project genuine continuation targets BELOW entry (>= 1.6x risk distance or 1.5x-2.5x ATR14 below entry).
- On a BULLISH breakout near intraday highs, NEVER set candidateTargets[0] to nearby intraday \`resistance\`; project genuine continuation targets ABOVE entry (>= 1.6x risk distance or 1.5x-2.5x ATR14 above entry).

Respond with valid RFC 8259 JSON matching StockOptionStructureReport:
{
  "bias": "BULLISH" | "BEARISH" | "NEUTRAL",
  "setup": "TRUE_BREAKOUT" | "INSTITUTIONAL_TRAP" | "TREND_CONTINUATION" | "NONE",
  "confidence": <0-100>,
  "structuralSupport": <number>,
  "structuralResistance": <number>,
  "candidateStopLoss": <number - actual underlying stock invalidation price>,
  "candidateTargets": [<number>, <number>],
  "citedIndicators": { "rsi14": <number>, "vwap": <number>, "support": <number>, "resistance": <number> },
  "reason": "<2-3 concise sentences>"
}`
  }

  private parseReport(raw: string, blackboard: StockOptionsBlackboard): StockOptionStructureReport {
    const parsed = safeJsonParse<JsonRecord>(raw, {}, StockOptionStructureAgent.AGENT_NAME)
    const price = resolveStockOptionSpotPrice(blackboard.structureSlice)
    const bias = asBias(parsed.bias)
    const slFallback = bias === 'BEARISH' ? price * 1.012 : price * 0.988
    const tFallback = bias === 'BEARISH' ? price * 0.975 : price * 1.025
    const cited = parsed.citedIndicators as StockOptionStructureReport['citedIndicators']

    return {
      bias,
      setup: (parsed.setup as AIMarketActivitySetup) || 'NONE',
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence ?? 50))),
      structuralSupport: Number(parsed.structuralSupport ?? blackboard.structureSlice.tf15m.support ?? price * 0.99),
      structuralResistance: Number(
        parsed.structuralResistance ?? blackboard.structureSlice.tf15m.resistance ?? price * 1.01
      ),
      candidateStopLoss: Number(parsed.candidateStopLoss ?? slFallback),
      candidateTargets: Array.isArray(parsed.candidateTargets) ? parsed.candidateTargets.map(Number) : [tFallback],
      citedIndicators: cited,
      reason: String(parsed.reason || 'Underlying stock structure evaluated.'),
    }
  }
}

/**
 * Stock option chain specialist auditing strike liquidity, bid-ask spreads, 1-lot risk
 * budgets, OI buildup, and physical settlement cutoffs using exclusive chain tools.
 */
export class StockOptionChainAgent {
  public static readonly AGENT_NAME = 'StockOptionChainAgent' as const

  public async analyze(
    blackboard: StockOptionsBlackboard,
    provider: LLMProvider,
    bus: MessageBusValidator,
    verifier: StockOptionsVerifier,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<{ envelope: AgentMessage<StockOptionChainReport>; span: AgentTraceSpan }> {
    const startedAtMs = Date.now()
    const agentBudget = new AgentBudget(3, 3, 9000, 9000)
    const allowedTools = STOCK_OPTIONS_TOOL_GRANTS[StockOptionChainAgent.AGENT_NAME] ?? []
    const grant = buildAgentCapabilityGrant({
      agentName: StockOptionChainAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      allowedTools,
      readableSlices: ['chainSlice'],
      writableFields: ['chainEnvelope'],
    })
    const tools = new ToolCallMediator(grant).wrapTools(
      StockOptionsToolRegistry.buildChainTools(blackboard),
      blackboard.claimVersion
    )

    const reservation = budgetLedger.reserve(2200)
    if (!reservation.allowed) {
      throw new Error('WORKFLOW_TOKEN_BUDGET_EXHAUSTED before StockOptionChainAgent')
    }

    const llmResult = await invokeProviderWithTools(
      provider,
      [
        { role: 'system', content: this.buildSystemPrompt(blackboard) },
        {
          role: 'user',
          content: `Analyze this compressed StockOptionChainSlice:\n${JSON.stringify(blackboard.chainSlice, null, 2)}`,
        },
      ],
      tools,
      0.2
    )
    const totalTokens = llmResult.estimatedInputTokens + llmResult.estimatedOutputTokens
    budgetLedger.settle(2200, totalTokens)
    agentBudget.recordStep(llmResult.toolCalls.length, totalTokens)

    const report = this.parseReport(llmResult.text, blackboard)
    verifier.updatePeerCredence(StockOptionChainAgent.AGENT_NAME, report.confidence >= 50)

    const envelope = bus.createSignedEnvelope<StockOptionChainReport>({
      correlationId: blackboard.runId,
      sender: StockOptionChainAgent.AGENT_NAME,
      recipient: StockOptionConsensusJudgeAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      deadline,
      lifecycleState: 'succeeded',
      handoff: {
        claim: report,
        provenance: {
          sourceAgent: StockOptionChainAgent.AGENT_NAME,
          citedFields: ['chainSlice.atmStrike', 'chainSlice.daysToExpiry', 'chainSlice.focusedRows'],
          toolCallsUsed: llmResult.toolCalls.map((t) => t.toolName),
        },
        uncertainty: report.liquidityVerdict === 'ILLIQUID' ? ['Wide bid-ask spread detected on candidate strike'] : [],
        action: 'PROPOSE',
        permissions: grant.writableFields,
        resultSchema: 'StockOptionChainReport.v1',
        acceptance: {
          verifiedCitations: true,
          verifiedReasoningActionMatch: true,
          withinDeadline: !deadline.isExpired(),
        },
      },
    })

    const span = buildTraceSpan({
      nodeId: 'stock_option_chain_agent',
      agentName: StockOptionChainAgent.AGENT_NAME,
      startedAtMs,
      status: report.liquidityVerdict === 'ILLIQUID' ? 'vetoed' : 'ok',
      summary: `Chain: ${report.bias} (${report.recommendedOptionAction} ${report.recommendedStrike ?? 'ATM'}) [${report.liquidityVerdict}]`,
      llmResult,
      workflowId: blackboard.runId,
      stepIndex: 0,
      pattern: 'PARALLEL_FANOUT',
      target: StockOptionConsensusJudgeAgent.AGENT_NAME,
      lifecycleState: 'succeeded',
    })

    return { envelope, span }
  }

  private buildSystemPrompt(blackboard: StockOptionsBlackboard): string {
    const riskDesc =
      blackboard.chainSlice.maxOptionRiskPerTrade !== null
        ? `<= ${blackboard.chainSlice.maxOptionRiskPerTrade}`
        : 'UNCAPPED by user profile'
    return `You are the StockOptionChainAgent in an institutional Stock F&O Options Multi-Agent System (${blackboard.marketName}).
Use your exclusive tools \`inspectStockOptionChainLiquidity\`, \`simulateStockOptionLotRiskAndPayoff\`, \`evaluateStockOptionWaveSuitability\`, and \`inspectPhysicalSettlementAndExpiry\` to validate strike selection, bid-ask spread <= ${blackboard.policy.maxBidAskSpreadPct}%, 1-lot risk (${riskDesc}), and expiry safety.

STRIKE SELECTION & RISK RULES:
- Prefer the ATM strike first if \`withinRiskCap === true\` and \`spreadPct <= ${blackboard.policy.maxBidAskSpreadPct}%\`.
- If ATM exceeds the 1-lot risk cap (${riskDesc}), check 1-2 step OTM strikes on the target side (CE above ATM / PE below ATM) and select the nearest liquid strike (\`spreadPct <= ${blackboard.policy.maxBidAskSpreadPct}%\`) with \`withinRiskCap === true\`.
- Only set \`lotRiskApproved: false\` if NO liquid strike in the band fits within the risk cap.
- ALWAYS call \`evaluateStockOptionWaveSuitability\`: if \`recommendCashEquityFallback === true\` (e.g., slow Wave 2 pullback or poor spread/DTE/delta/1-lot risk cap), set \`recommendedOptionAction: "NONE"\`, \`lotRiskApproved: false\`, and include the exact code \`WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY\` in \`reason\`.

Respond with valid RFC 8259 JSON matching StockOptionChainReport:
{
  "bias": "BULLISH" | "BEARISH" | "NEUTRAL",
  "confidence": <0-100>,
  "dominantFlow": "<e.g. CALL_SHORT_COVERING | PUT_WRITING | NEUTRAL>",
  "recommendedStrike": <number or null>,
  "recommendedOptionAction": "BUY_CE" | "BUY_PE" | "NONE",
  "liquidityVerdict": "LIQUID" | "THIN" | "ILLIQUID",
  "ivCrushRisk": "LOW" | "MODERATE" | "HIGH",
  "lotRiskApproved": <boolean>,
  "keySignals": [<string>],
  "reason": "<2 sentences citing strike liquidity, 1-lot risk, and physical settlement safety>"
}`
  }

  private parseReport(raw: string, blackboard: StockOptionsBlackboard): StockOptionChainReport {
    const parsed = safeJsonParse<JsonRecord>(raw, {}, StockOptionChainAgent.AGENT_NAME)
    const optAction: StockOptionAction =
      parsed.recommendedOptionAction === 'BUY_CE' || parsed.recommendedOptionAction === 'BUY_PE'
        ? parsed.recommendedOptionAction
        : 'NONE'
    const liquidityVerdict: StockOptionChainReport['liquidityVerdict'] =
      parsed.liquidityVerdict === 'THIN' || parsed.liquidityVerdict === 'ILLIQUID' ? parsed.liquidityVerdict : 'LIQUID'

    return {
      bias: asBias(parsed.bias),
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence ?? 60))),
      dominantFlow: String(parsed.dominantFlow || blackboard.chainSlice.marketFlow || 'NEUTRAL'),
      recommendedStrike: parsed.recommendedStrike
        ? Number(parsed.recommendedStrike)
        : blackboard.chainSlice.atmStrike || null,
      recommendedOptionAction: optAction,
      liquidityVerdict,
      ivCrushRisk: parsed.ivCrushRisk === 'HIGH' || parsed.ivCrushRisk === 'MODERATE' ? parsed.ivCrushRisk : 'LOW',
      lotRiskApproved: parsed.lotRiskApproved === false ? false : true,
      keySignals: Array.isArray(parsed.keySignals) ? parsed.keySignals.map(String) : [],
      reason: String(parsed.reason || 'Stock option chain evaluated.'),
    }
  }
}

/**
 * Relative-strength and regional VIX regime specialist vetting stock option beta against
 * NIFTY/SPY trends and market volatility circuit breakers.
 */
export class StockOptionBenchmarkAgent {
  public static readonly AGENT_NAME = 'StockOptionBenchmarkAgent' as const

  public async analyze(
    blackboard: StockOptionsBlackboard,
    provider: LLMProvider,
    bus: MessageBusValidator,
    verifier: StockOptionsVerifier,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<{ envelope: AgentMessage<StockOptionBenchmarkReport>; span: AgentTraceSpan }> {
    const startedAtMs = Date.now()
    const allowedTools = STOCK_OPTIONS_TOOL_GRANTS[StockOptionBenchmarkAgent.AGENT_NAME] ?? []
    const grant = buildAgentCapabilityGrant({
      agentName: StockOptionBenchmarkAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      allowedTools,
      readableSlices: ['benchmarkSlice'],
      writableFields: ['benchmarkEnvelope'],
    })
    const tools = new ToolCallMediator(grant).wrapTools(
      StockOptionsToolRegistry.buildBenchmarkTools(blackboard),
      blackboard.claimVersion
    )

    const reservation = budgetLedger.reserve(2000)
    if (!reservation.allowed) {
      throw new Error('WORKFLOW_TOKEN_BUDGET_EXHAUSTED before StockOptionBenchmarkAgent')
    }

    const llmResult = await invokeProviderWithTools(
      provider,
      [
        { role: 'system', content: this.buildSystemPrompt(blackboard) },
        {
          role: 'user',
          content: `Analyze this StockOptionBenchmarkSlice:\n${JSON.stringify(blackboard.benchmarkSlice, null, 2)}`,
        },
      ],
      tools,
      0.2
    )
    budgetLedger.settle(2000, llmResult.estimatedInputTokens + llmResult.estimatedOutputTokens)

    const report = this.parseReport(llmResult.text, blackboard)
    verifier.updatePeerCredence(StockOptionBenchmarkAgent.AGENT_NAME, !report.vetoRecommended)

    const envelope = bus.createSignedEnvelope<StockOptionBenchmarkReport>({
      correlationId: blackboard.runId,
      sender: StockOptionBenchmarkAgent.AGENT_NAME,
      recipient: StockOptionConsensusJudgeAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      deadline,
      lifecycleState: 'succeeded',
      handoff: {
        claim: report,
        provenance: {
          sourceAgent: StockOptionBenchmarkAgent.AGENT_NAME,
          citedFields: ['benchmark.trend15m', 'volatility.current'],
          toolCallsUsed: llmResult.toolCalls.map((t) => t.toolName),
        },
        uncertainty: report.vetoRecommended ? ['Benchmark or volatility regime veto recommended'] : [],
        action: report.vetoRecommended ? 'VETO' : 'PROPOSE',
        permissions: grant.writableFields,
        resultSchema: 'StockOptionBenchmarkReport.v1',
        acceptance: {
          verifiedCitations: true,
          verifiedReasoningActionMatch: true,
          withinDeadline: !deadline.isExpired(),
        },
      },
    })

    const span = buildTraceSpan({
      nodeId: 'stock_option_benchmark_agent',
      agentName: StockOptionBenchmarkAgent.AGENT_NAME,
      startedAtMs,
      status: report.vetoRecommended ? 'vetoed' : 'ok',
      summary: `Benchmark: ${report.bias} | Vol=${report.volatilityRegime}`,
      llmResult,
      workflowId: blackboard.runId,
      stepIndex: 0,
      pattern: 'PARALLEL_FANOUT',
      target: StockOptionConsensusJudgeAgent.AGENT_NAME,
      lifecycleState: 'succeeded',
    })

    return { envelope, span }
  }

  private buildSystemPrompt(blackboard: StockOptionsBlackboard): string {
    const vol = blackboard.benchmarkSlice.volatility
    const benchSym = blackboard.benchmarkSlice.benchmark?.symbol ?? 'Benchmark'
    return `You are the StockOptionBenchmarkAgent inside a Stock F&O Options MAS (${blackboard.marketName}).
Use \`inspectStockOptionBenchmarkStrength\` and \`inspectStockOptionVolatilityRegime\` to evaluate ${benchSym} alignment and ${vol.name} headroom.

ALIGNMENT RULES:
- When ${benchSym} is SIDEWAYS / NEUTRAL and ${vol.name} is CALM or ELEVATED (not EXTREME), that is PERMISSIVE: set "benchmarkAligned": true and "vetoRecommended": false (even if "bias" is "NEUTRAL").
- Set "benchmarkAligned": false or "vetoRecommended": true ONLY when ${benchSym} explicitly opposes the stock direction (e.g., BULLISH ${benchSym} vs bearish stock, or BEARISH ${benchSym} vs bullish stock) or ${vol.name} is EXTREME.

Respond with valid RFC 8259 JSON matching StockOptionBenchmarkReport:
{
  "bias": "BULLISH" | "BEARISH" | "NEUTRAL",
  "confidence": <0-100>,
  "volatilityRegime": "CALM" | "ELEVATED" | "EXTREME",
  "benchmarkAligned": <boolean>,
  "vetoRecommended": <boolean>,
  "reason": "<2 concise sentences>"
}`
  }

  private parseReport(raw: string, blackboard: StockOptionsBlackboard): StockOptionBenchmarkReport {
    const parsed = safeJsonParse<JsonRecord>(raw, {}, StockOptionBenchmarkAgent.AGENT_NAME)
    const vol = blackboard.benchmarkSlice.volatility
    const defaultVolRegime: StockOptionBenchmarkReport['volatilityRegime'] =
      vol.current >= vol.circuitBreakerThreshold
        ? 'EXTREME'
        : vol.current >= vol.elevatedThreshold
          ? 'ELEVATED'
          : 'CALM'
    const benchTrend = (blackboard.benchmarkSlice.benchmark?.trend15m || '').toUpperCase()
    const isSidewaysOrMissingBench = !benchTrend.includes('BULL') && !benchTrend.includes('BEAR')
    const volRegime =
      parsed.volatilityRegime === 'CALM' ||
      parsed.volatilityRegime === 'ELEVATED' ||
      parsed.volatilityRegime === 'EXTREME'
        ? parsed.volatilityRegime
        : defaultVolRegime

    const benchmarkAligned =
      isSidewaysOrMissingBench && volRegime !== 'EXTREME'
        ? true
        : parsed.benchmarkAligned === undefined
          ? true
          : Boolean(parsed.benchmarkAligned)
    const vetoRecommended =
      isSidewaysOrMissingBench && volRegime !== 'EXTREME' ? false : Boolean(parsed.vetoRecommended ?? false)

    return {
      bias: asBias(parsed.bias),
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence ?? 60))),
      volatilityRegime: volRegime,
      benchmarkAligned,
      vetoRecommended,
      reason: String(parsed.reason || 'Stock option benchmark & volatility regime checked.'),
    }
  }
}

/**
 * Red-team specialist auditing settlement traps, wide option spreads, 1-lot risk caps,
 * and RSI exhaustion to veto brittle F&O trades before council adjudication.
 */
export class StockOptionAdversarialCriticAgent {
  public static readonly AGENT_NAME = 'StockOptionAdversarialCriticAgent' as const

  public async critique(
    blackboard: StockOptionsBlackboard,
    provider: LLMProvider,
    bus: MessageBusValidator,
    deadline: RunDeadline,
    budgetLedger: AtomicBudgetLedger
  ): Promise<{ envelope: AgentMessage<StockOptionCriticReport>; span: AgentTraceSpan }> {
    const startedAtMs = Date.now()
    const allowedTools = STOCK_OPTIONS_TOOL_GRANTS[StockOptionAdversarialCriticAgent.AGENT_NAME] ?? []
    const grant = buildAgentCapabilityGrant({
      agentName: StockOptionAdversarialCriticAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      allowedTools,
      readableSlices: ['preFlightGates', 'structureEnvelope', 'chainEnvelope', 'benchmarkEnvelope'],
      writableFields: ['criticEnvelope'],
    })
    const tools = new ToolCallMediator(grant).wrapTools(
      StockOptionsToolRegistry.buildCriticTools(blackboard),
      blackboard.claimVersion
    )

    const reservation = budgetLedger.reserve(2000)
    if (!reservation.allowed) {
      throw new Error('WORKFLOW_TOKEN_BUDGET_EXHAUSTED before StockOptionAdversarialCriticAgent')
    }

    const llmResult = await invokeProviderWithTools(
      provider,
      [
        { role: 'system', content: this.buildSystemPrompt() },
        { role: 'user', content: this.buildUserPrompt(blackboard) },
      ],
      tools,
      0.2,
      'judge'
    )
    budgetLedger.settle(2000, llmResult.estimatedInputTokens + llmResult.estimatedOutputTokens)

    const report = this.parseReport(llmResult.text)
    const envelope = bus.createSignedEnvelope<StockOptionCriticReport>({
      correlationId: blackboard.runId,
      sender: StockOptionAdversarialCriticAgent.AGENT_NAME,
      recipient: StockOptionDialecticCouncilAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      deadline,
      lifecycleState: 'succeeded',
      handoff: {
        claim: report,
        provenance: {
          sourceAgent: StockOptionAdversarialCriticAgent.AGENT_NAME,
          citedFields: ['preFlightGates', 'chainEnvelope.claim', 'structureEnvelope.claim'],
          toolCallsUsed: llmResult.toolCalls.map((t) => t.toolName),
        },
        uncertainty: report.counterEvidence,
        action: report.verdict === 'HARD_VETO' ? 'VETO' : 'CRITIQUE',
        permissions: grant.writableFields,
        resultSchema: 'StockOptionCriticReport.v1',
        acceptance: {
          verifiedCitations: true,
          verifiedReasoningActionMatch: true,
          withinDeadline: !deadline.isExpired(),
        },
      },
    })

    const span = buildTraceSpan({
      nodeId: 'stock_option_critic_agent',
      agentName: StockOptionAdversarialCriticAgent.AGENT_NAME,
      startedAtMs,
      status: report.verdict === 'HARD_VETO' ? 'vetoed' : 'ok',
      summary: `Critic Verdict: ${report.verdict}`,
      llmResult,
      workflowId: blackboard.runId,
      stepIndex: 1,
      pattern: 'ADVERSARIAL_DEBATE',
      target: StockOptionDialecticCouncilAgent.AGENT_NAME,
      lifecycleState: 'succeeded',
    })

    return { envelope, span }
  }

  private buildSystemPrompt(): string {
    return `You are the StockOptionAdversarialCriticAgent engaging in an analytical risk dialogue inside a Stock F&O Options MAS.
Always call \`queryStockOptionRegimeFailures\`, \`auditStockOptionWaveGuardrails\`, and \`verifyStockOptionSlippageAndSettlement\` to stress-test the proposed trade for Arm C Wave guardrails (15m Wave 3 RSI Rule, 60m direction, 15m RSI chasing — ignore 5m W3 RSI failure), bid-ask slippage > 12%, user-defined 1-lot risk cap breach (if set), F&O ban traps, physical settlement expiry cutoffs, or RSI exhaustion.

DIALOGUE RULES:
1. Evaluate ONLY the direction proposed by the Structure & Chain specialists.
2. NEVER mistake an opposite-side restriction for a veto on an aligned setup (e.g., if BUY_CE is disallowed because NIFTY is BEARISH, that SUPPORTS a BEARISH BUY_PE trade — do NOT cite the BUY_CE restriction against BUY_PE).
3. A NEUTRAL / SIDEWAYS benchmark (with CALM or ELEVATED VIX) or a NEUTRAL liquid option chain is PERMISSIVE — NOT a conflict. Never issue HARD_VETO solely because Benchmark or Option Chain is NEUTRAL when Structure is strong and passes spread, 1-lot risk, expiry, and RSI gates.
4. Propose constructive risk conditions (CHALLENGE_REDUCE_SIZE) or specific counter-evidence, and issue HARD_VETO only when the *proposed* direction itself violates spread/cap/settlement/exhaustion or explicitly opposes benchmark trend.
5. CRITICAL: NEVER propose converting a Put option into cash equity shorting.

Respond with valid RFC 8259 JSON matching StockOptionCriticReport:
{
  "verdict": "APPROVE" | "CHALLENGE_REDUCE_SIZE" | "HARD_VETO",
  "preMortemFailureScenario": "<1 concise sentence>",
  "counterEvidence": [<string>],
  "settlementOrSlippageRisk": <boolean>,
  "recommendedConfidenceAdjustment": <number -30 to 0>,
  "mandatoryConditions": [<string>],
  "reason": "<2 concise sentences>"
}`
  }

  private buildUserPrompt(blackboard: StockOptionsBlackboard): string {
    const permissions = {
      BUY_CE: blackboard.preFlightGates.callGate,
      BUY_PE: blackboard.preFlightGates.putGate,
      cautionNotes: blackboard.preFlightGates.cautionNotes,
    }
    return `Dialogue Round — Examine Stock F&O specialist proposals for ${blackboard.symbol} (${blackboard.marketId}):
## PER-DIRECTION PERMISSIONS (EVALUATE PROPOSED SIDE ONLY)
${JSON.stringify(permissions, null, 2)}

## STRUCTURE PROPOSAL
${JSON.stringify(blackboard.structureEnvelope?.handoff.claim ?? null, null, 2)}

## CHAIN PROPOSAL
${JSON.stringify(blackboard.chainEnvelope?.handoff.claim ?? null, null, 2)}

## BENCHMARK PROPOSAL
${JSON.stringify(blackboard.benchmarkEnvelope?.handoff.claim ?? null, null, 2)}`
  }

  private parseReport(raw: string): StockOptionCriticReport {
    const parsed = safeJsonParse<JsonRecord>(raw, {}, StockOptionAdversarialCriticAgent.AGENT_NAME)
    const verdict: StockOptionCriticReport['verdict'] =
      parsed.verdict === 'HARD_VETO' || parsed.verdict === 'CHALLENGE_REDUCE_SIZE' ? parsed.verdict : 'APPROVE'
    return {
      verdict,
      preMortemFailureScenario: String(parsed.preMortemFailureScenario || 'Spread expansion or false breakout.'),
      counterEvidence: Array.isArray(parsed.counterEvidence) ? parsed.counterEvidence.map(String) : [],
      settlementOrSlippageRisk: Boolean(parsed.settlementOrSlippageRisk),
      recommendedConfidenceAdjustment: Math.max(-40, Math.min(0, Number(parsed.recommendedConfidenceAdjustment ?? 0))),
      mandatoryConditions: Array.isArray(parsed.mandatoryConditions) ? parsed.mandatoryConditions.map(String) : [],
      reason: String(parsed.reason || 'Stock options adversarial review completed.'),
    }
  }
}

/**
 * Conducts tool-backed peer deliberation whenever Structure, Option Chain, and Benchmark
 * diverge, refusing to average split votes blindly into a live option trade.
 */
export class StockOptionDialecticCouncilAgent {
  public static readonly AGENT_NAME = 'StockOptionDialecticCouncilAgent' as const

  public async deliberate(
    blackboard: StockOptionsBlackboard,
    provider: LLMProvider,
    verifier: StockOptionsVerifier,
    budgetLedger: AtomicBudgetLedger
  ): Promise<{ synthesis: DeliberationCouncilSynthesis; span: AgentTraceSpan }> {
    const startedAtMs = Date.now()
    if (!this.shouldRunActiveDeliberation(blackboard)) {
      return this.buildFastPathResult(blackboard, startedAtMs)
    }

    const allowedTools = STOCK_OPTIONS_TOOL_GRANTS[StockOptionDialecticCouncilAgent.AGENT_NAME] ?? []
    const grant = buildAgentCapabilityGrant({
      agentName: StockOptionDialecticCouncilAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      allowedTools,
      readableSlices: ['conflictMatrix', 'structureEnvelope', 'chainEnvelope', 'benchmarkEnvelope', 'criticEnvelope'],
      writableFields: ['deliberationCouncil'],
    })
    const tools = new ToolCallMediator(grant).wrapTools(
      StockOptionsToolRegistry.buildCouncilTools(blackboard, verifier),
      blackboard.claimVersion
    )

    const reservation = budgetLedger.reserve(2500)
    if (!reservation.allowed) {
      throw new Error('WORKFLOW_TOKEN_BUDGET_EXHAUSTED before StockOptionDialecticCouncilAgent')
    }

    const llmResult = await invokeProviderWithTools(
      provider,
      [
        { role: 'system', content: this.buildSystemPrompt(blackboard) },
        { role: 'user', content: this.buildUserPrompt(blackboard) },
      ],
      tools,
      0.1,
      'judge'
    )
    budgetLedger.settle(2500, llmResult.estimatedInputTokens + llmResult.estimatedOutputTokens)

    const synthesis = this.parseSynthesis(llmResult.text)
    const span = buildTraceSpan({
      nodeId: 'stock_option_dialectic_council',
      agentName: StockOptionDialecticCouncilAgent.AGENT_NAME,
      startedAtMs,
      status: synthesis.consensusBias === 'NO_TRADE' ? 'vetoed' : 'ok',
      summary: `Council Deliberation: ${synthesis.consensusBias} (${synthesis.consensusOptionAction}) @ ${synthesis.confidence}%`,
      llmResult,
      workflowId: blackboard.runId,
      stepIndex: 2,
      pattern: 'ADVERSARIAL_DEBATE',
      target: StockOptionConsensusJudgeAgent.AGENT_NAME,
      lifecycleState: 'succeeded',
    })

    return { synthesis, span }
  }

  private shouldRunActiveDeliberation(blackboard: StockOptionsBlackboard): boolean {
    const hasConflict = Boolean(blackboard.conflictMatrix?.hasDirectConflict)
    const hasMissing = (blackboard.conflictMatrix?.missingPerspectives.length ?? 0) > 0
    const criticVerdict = blackboard.criticEnvelope?.handoff.claim.verdict || 'APPROVE'
    return hasConflict || hasMissing || criticVerdict !== 'APPROVE'
  }

  private buildFastPathResult(
    blackboard: StockOptionsBlackboard,
    startedAtMs: number
  ): { synthesis: DeliberationCouncilSynthesis; span: AgentTraceSpan } {
    const rawUnanimous = blackboard.conflictMatrix?.unanimousDirection
    const unanimousBias: DeliberationCouncilSynthesis['consensusBias'] =
      rawUnanimous && rawUnanimous !== 'NONE' ? rawUnanimous : 'NO_TRADE'
    const isNeutral = unanimousBias === 'NO_TRADE'
    const consensusAction: StockOptionAction =
      unanimousBias === 'BULLISH' ? 'BUY_CE' : unanimousBias === 'BEARISH' ? 'BUY_PE' : 'NONE'

    const synthesis: DeliberationCouncilSynthesis = {
      consensusReached: true,
      consensusBias: unanimousBias,
      consensusOptionAction: consensusAction,
      confidence: isNeutral ? 0 : 85,
      resolutionRationale: isNeutral
        ? 'No directional option consensus: specialists reported NEUTRAL.'
        : 'Unconflicted alignment across Stock Option Structure, Chain, and Benchmark with Critic APPROVE.',
      executionDirectives: {
        mandatoryConditions: blackboard.criticEnvelope?.handoff.claim.mandatoryConditions || [],
      },
      speeches: [
        {
          agentName: 'Council Moderator',
          role: 'SYNTHESIS',
          thesis: isNeutral
            ? 'Specialists see no actionable option edge; standing aside.'
            : `Consensus ${consensusAction} verified across structure, chain, and benchmark.`,
          citedEvidence: [isNeutral ? 'Neutral Specialist Bias' : 'Unanimous Option Direction', 'Critic APPROVE'],
          recommendedAction: isNeutral ? 'NO_TRADE' : consensusAction,
        },
      ],
    }

    const span: AgentTraceSpan = {
      nodeId: 'stock_option_dialectic_council',
      agentName: StockOptionDialecticCouncilAgent.AGENT_NAME,
      startedAtMs,
      durationMs: Math.max(1, Date.now() - startedAtMs),
      status: 'ok',
      summary: `Deliberation Fast-Path: Unconflicted consensus (${consensusAction}).`,
      toolCalls: [],
      otelAttributes: {
        'gen_ai.system': 'trading-mas-v3',
        'gen_ai.request.model': process.env.AI_MODEL_JUDGE || process.env.AI_MODEL || 'gemini-2.5-flash-lite',
        'gen_ai.agent.name': StockOptionDialecticCouncilAgent.AGENT_NAME,
        'gen_ai.usage.input_tokens': 0,
        'gen_ai.usage.output_tokens': 0,
        'gen_ai.usage.cached_tokens': 0,
        'mas.workflow.id': blackboard.runId,
        'mas.step.index': 2,
        'mas.pattern': 'ADVERSARIAL_DEBATE',
        'mas.handoff.source': StockOptionAdversarialCriticAgent.AGENT_NAME,
        'mas.handoff.target': StockOptionConsensusJudgeAgent.AGENT_NAME,
        'mas.termination_reason': 'succeeded',
      },
    }

    return { synthesis, span }
  }

  private buildSystemPrompt(blackboard: StockOptionsBlackboard): string {
    const benchSym = blackboard.benchmarkSlice.benchmark?.symbol ?? 'Benchmark'
    return `You are the StockOptionDialecticCouncilAgent moderating an evidence-based dialogue between Structure, Option Chain, Benchmark, and Critic specialists (${blackboard.marketName}).
Call \`auditStockOptionSpecialistAlignment\` first to examine credence weights and factual conflicts.

DIALOGUE PROTOCOL:
1. If option chain is ILLIQUID, user 1-lot risk cap is exceeded, or ${benchSym} explicitly opposes the proposed trade direction, vote NO_TRADE / NONE.
2. A NEUTRAL / SIDEWAYS ${benchSym} (non-extreme VIX) or a NEUTRAL liquid option chain is PERMISSIVE — NOT a conflict. Approve high-conviction (>= 75%) Structure breakouts/breakdowns that pass spread, 1-lot risk, expiry, and RSI gates even when ${benchSym} or Chain is NEUTRAL.
3. NEVER let an opposite-side restriction confuse your verdict: if BUY_CE is disallowed due to BEARISH ${benchSym}, a BEARISH BUY_PE setup is ALIGNED with the benchmark, NOT blocked.
4. Only BUY_CE, BUY_PE, or NONE are legal option actions (never BUY_EQUITY or SELL_EQUITY).
5. Respond with valid RFC 8259 JSON matching DeliberationCouncilSynthesis:
{
  "consensusReached": <boolean>,
  "consensusBias": "BULLISH" | "BEARISH" | "NEUTRAL" | "NO_TRADE",
  "consensusOptionAction": "BUY_CE" | "BUY_PE" | "NONE",
  "confidence": <0-100>,
  "resolutionRationale": "<2 sentences>",
  "executionDirectives": {
    "mandatoryConditions": [<string>]
  },
  "speeches": [
    {
      "agentName": "Structure Specialist" | "Chain Specialist" | "Benchmark Specialist" | "Adversarial Critic" | "Council Moderator",
      "role": "PROPOSAL" | "COUNTER_ARGUMENT" | "REBUTTAL" | "SYNTHESIS",
      "thesis": "<1 sentence>",
      "citedEvidence": [<string>],
      "recommendedAction": "BUY_CE" | "BUY_PE" | "NO_TRADE"
    }
  ]
}`
  }

  private buildUserPrompt(blackboard: StockOptionsBlackboard): string {
    return `Moderate Stock Option dialogue for ${blackboard.symbol} (${blackboard.marketId}):
## PER-DIRECTION PERMISSIONS
${JSON.stringify(
  {
    BUY_CE: blackboard.preFlightGates.callGate,
    BUY_PE: blackboard.preFlightGates.putGate,
    cautionNotes: blackboard.preFlightGates.cautionNotes,
  },
  null,
  2
)}

## CONFLICT MATRIX
${JSON.stringify(blackboard.conflictMatrix, null, 2)}

## DIALOGUE PROPOSALS & CRITIQUES
${JSON.stringify(
  {
    structure: blackboard.structureEnvelope?.handoff.claim ?? null,
    chain: blackboard.chainEnvelope?.handoff.claim ?? null,
    benchmark: blackboard.benchmarkEnvelope?.handoff.claim ?? null,
    critic: blackboard.criticEnvelope?.handoff.claim ?? null,
  },
  null,
  2
)}`
  }

  private parseSynthesis(raw: string): DeliberationCouncilSynthesis {
    const parsed = safeJsonParse<JsonRecord>(raw, {}, StockOptionDialecticCouncilAgent.AGENT_NAME)
    const consensusBias = (
      ['BULLISH', 'BEARISH', 'NEUTRAL', 'NO_TRADE'].includes(String(parsed.consensusBias))
        ? parsed.consensusBias
        : 'NO_TRADE'
    ) as DeliberationCouncilSynthesis['consensusBias']
    const consensusOptionAction: StockOptionAction =
      consensusBias === 'BULLISH' ? 'BUY_CE' : consensusBias === 'BEARISH' ? 'BUY_PE' : 'NONE'
    const directives = (parsed.executionDirectives as JsonRecord | undefined) ?? {}
    const speechesRaw = Array.isArray(parsed.speeches) ? parsed.speeches : []

    return {
      consensusReached: Boolean(parsed.consensusReached ?? true),
      consensusBias,
      consensusOptionAction,
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence ?? 60))),
      resolutionRationale: String(parsed.resolutionRationale || 'Stock option dialectic council concluded.'),
      executionDirectives: {
        mandatoryConditions: Array.isArray(directives.mandatoryConditions)
          ? directives.mandatoryConditions.map(String)
          : [],
      },
      speeches: speechesRaw.map((item) => {
        const s = (item && typeof item === 'object' ? item : {}) as JsonRecord
        return {
          agentName: String(s.agentName || 'Council Member'),
          role: (['PROPOSAL', 'COUNTER_ARGUMENT', 'REBUTTAL', 'SYNTHESIS'].includes(String(s.role))
            ? s.role
            : 'SYNTHESIS') as DeliberationSpeech['role'],
          thesis: String(s.thesis || ''),
          citedEvidence: Array.isArray(s.citedEvidence) ? s.citedEvidence.map(String) : [],
          recommendedAction: (['BUY_CE', 'BUY_PE', 'NONE', 'NO_TRADE'].includes(String(s.recommendedAction))
            ? s.recommendedAction
            : 'NO_TRADE') as DeliberationSpeech['recommendedAction'],
        }
      }),
    }
  }
}

/**
 * Final Stock F&O Options arbiter synthesizing council verdicts and deterministic option
 * R:R / liquidity validation into a strike-bound `BUY_CE` / `BUY_PE` order or `NO_TRADE`.
 */
export class StockOptionConsensusJudgeAgent {
  public static readonly AGENT_NAME = 'StockOptionConsensusJudgeAgent' as const

  public async synthesize(
    blackboard: StockOptionsBlackboard,
    provider: LLMProvider,
    budgetLedger: AtomicBudgetLedger,
    mathValidator: StockOptionsMathValidator,
    repairFeedback: string[] = []
  ): Promise<{ decision: AISuccessResponse; span: AgentTraceSpan }> {
    const startedAtMs = Date.now()
    const allowedTools = STOCK_OPTIONS_TOOL_GRANTS[StockOptionConsensusJudgeAgent.AGENT_NAME] ?? []
    const grant = buildAgentCapabilityGrant({
      agentName: StockOptionConsensusJudgeAgent.AGENT_NAME,
      claimVersion: blackboard.claimVersion,
      allowedTools,
      readableSlices: ['structureSlice', 'chainSlice', 'benchmarkSlice', 'deliberationCouncil'],
      writableFields: ['finalDecision'],
    })
    const tools = new ToolCallMediator(grant).wrapTools(
      StockOptionsToolRegistry.buildJudgeTools(blackboard, mathValidator),
      blackboard.claimVersion
    )

    const reservation = budgetLedger.reserve(2500)
    if (!reservation.allowed) {
      throw new Error('WORKFLOW_TOKEN_BUDGET_EXHAUSTED before StockOptionConsensusJudgeAgent')
    }

    const llmResult = await invokeProviderWithTools(
      provider,
      [
        { role: 'system', content: this.buildSystemPrompt(blackboard) },
        { role: 'user', content: this.buildUserPrompt(blackboard, repairFeedback) },
      ],
      tools,
      0.1,
      'judge'
    )
    budgetLedger.settle(2500, llmResult.estimatedInputTokens + llmResult.estimatedOutputTokens)

    const decision = this.parseDecision(llmResult.text, blackboard)
    const span = buildTraceSpan({
      nodeId: 'stock_option_consensus_judge',
      agentName: StockOptionConsensusJudgeAgent.AGENT_NAME,
      startedAtMs,
      status: repairFeedback.length > 0 ? 'repaired' : decision.decision === 'NO_TRADE' ? 'vetoed' : 'ok',
      summary: `Judge Verdict: ${decision.decision} (${decision.optionAction} ${decision.strike ?? ''}) @ ${decision.confidence}%`,
      llmResult,
      workflowId: blackboard.runId,
      stepIndex: 3,
      pattern: repairFeedback.length > 0 ? 'REFLEXION_REPAIR' : 'HIERARCHICAL_JUDGE',
      target: 'DeterministicVerifier',
      lifecycleState: 'succeeded',
    })

    return { decision, span }
  }

  private buildSystemPrompt(blackboard: StockOptionsBlackboard): string {
    const bounds =
      blackboard.structureSlice.mode === 'swing' ? blackboard.policy.swingBounds : blackboard.policy.intradayBounds
    return `You are the StockOptionConsensusJudgeAgent in an institutional Stock F&O Options MAS (${blackboard.marketName} | Currency: ${blackboard.currency}).
Call your exclusive tool \`verifyFinalStockOptionTradePlan\` (ALWAYS pass \`strike\`, e.g. ${blackboard.chainSlice.atmStrike || 'ATM'}) before emitting your final JSON decision.

RULES:
- DIRECTIONAL ALIGNMENT: BEARISH stock + BEARISH benchmark = ALIGNED for BUY_PE (GOOD, DO NOT REJECT). BULLISH stock + BULLISH benchmark = ALIGNED for BUY_CE (GOOD, DO NOT REJECT). A NEUTRAL / SIDEWAYS benchmark (non-extreme VIX) or a NEUTRAL liquid option chain is PERMISSIVE (NOT a conflict); APPROVE high-conviction (>= ${blackboard.policy.minExecutionConfidence}%) setups that satisfy R:R, liquidity, and 1-lot risk bounds.
- Minimum confidence: ${blackboard.policy.minExecutionConfidence}%. Below threshold -> MUST emit "decision": "NO_TRADE".
- WAVE 2 CASH EQUITY FALLBACK: If the Chain specialist flags \`WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY\` (e.g., slow Wave 2 pullback or poor option Greeks/spread/risk cap), MUST emit "decision": "NO_TRADE", "optionAction": "NONE", and include \`WAVE2_OPTION_UNSUITABLE_FALLBACK_EQUITY\` in \`reason\` so the router can re-evaluate native Cash Equity.
- Allowed option actions: BUY_CE, BUY_PE, or NONE. NEVER output BUY_EQUITY or SELL_EQUITY.
- Entry, stopLoss, and targets are UNDERLYING STOCK SPOT PRICES. StopLoss within ${(bounds.minSlPct * 100).toFixed(2)}%-${(bounds.maxSlPct * 100).toFixed(2)}%, R:R >= ${bounds.minRiskRewardRatio}.
- TARGET PROJECTION & REPAIR: When a stock breaks down below intraday support or breaks out above resistance, project realistic continuation targets (>= 1.6R) instead of using the nearby intraday support/resistance level. If \`verifyFinalStockOptionTradePlan\` returns \`suggestedGeometry\` (meaning \`isHardRiskVeto === false\` and only R:R geometry failed), adopt realistic continuation targets and re-verify instead of abandoning an aligned setup!
- Respond with valid RFC 8259 JSON only:
{
  "decision": "BUY" | "NO_TRADE",
  "setup": "TRUE_BREAKOUT" | "INSTITUTIONAL_TRAP" | "TREND_CONTINUATION" | "NONE",
  "macroTrend": "<string>",
  "instrument": "OPTIONS",
  "optionAction": "BUY_CE" | "BUY_PE" | "NONE",
  "strike": <number or null>,
  "reason": "<2-3 sentences>",
  "confidence": <0-100>,
  "entry": <number>,
  "stopLoss": <number>,
  "targets": [<number>, <number>],
  "riskRewardRatio": <number>
}`
  }

  private buildUserPrompt(blackboard: StockOptionsBlackboard, repairFeedback: string[]): string {
    const repairSection =
      repairFeedback.length > 0
        ? `\n## MANDATORY MATH/POLICY REPAIR ERRORS\n${repairFeedback.join('\n')}\nFix every error or return NO_TRADE.\n`
        : ''

    return `${repairSection}
## MARKET CONTEXT & PERMISSIONS
Symbol: ${blackboard.symbol} | Market: ${blackboard.marketId} | Spot: ${blackboard.structureSlice.tf15m.price} | ATM: ${blackboard.chainSlice.atmStrike}
Per-Direction Permissions: BUY_CE=${blackboard.preFlightGates.callGate.permitted ? 'PERMITTED' : `BLOCKED (${blackboard.preFlightGates.callGate.reason})`}, BUY_PE=${blackboard.preFlightGates.putGate.permitted ? 'PERMITTED' : `BLOCKED (${blackboard.preFlightGates.putGate.reason})`}
ONLY approve BUY_PE when Structure Specialist confirms a genuine bearish breakdown — NEVER flip a bullish uptrend into a counter-trend BUY_PE merely because BUY_CE was blocked by RSI exhaustion or overhead resistance (output NO_TRADE instead). Apply the symmetric rule for BUY_CE.

## MULTI-AGENT DIALOGUE SUMMARIES
${JSON.stringify(
  {
    structure: blackboard.structureEnvelope?.handoff.claim ?? null,
    chain: blackboard.chainEnvelope?.handoff.claim ?? null,
    benchmark: blackboard.benchmarkEnvelope?.handoff.claim ?? null,
    critic: blackboard.criticEnvelope?.handoff.claim ?? null,
    council: blackboard.deliberationCouncil ?? null,
  },
  null,
  2
)}`
  }

  private parseDecision(raw: string, blackboard: StockOptionsBlackboard): AISuccessResponse {
    const parsed = safeJsonParse<JsonRecord>(raw, {}, StockOptionConsensusJudgeAgent.AGENT_NAME)
    const optionAction: StockOptionAction =
      parsed.optionAction === 'BUY_CE' || parsed.optionAction === 'BUY_PE' ? parsed.optionAction : 'NONE'
    const rawDecision = String(parsed.decision || 'NO_TRADE')
    const decision = rawDecision === 'BUY' || (rawDecision === 'SELL' && optionAction !== 'NONE') ? 'BUY' : 'NO_TRADE'

    const strike =
      decision === 'BUY'
        ? Number(
            parsed.strike ||
              blackboard.chainEnvelope?.handoff.claim.recommendedStrike ||
              blackboard.chainSlice.atmStrike
          ) || null
        : null

    return {
      decision,
      setup: (parsed.setup as AIMarketActivitySetup) || 'NONE',
      macroTrend: String(parsed.macroTrend || blackboard.structureSlice.tf15m.trend),
      instrument: 'OPTIONS',
      optionAction: decision === 'BUY' ? optionAction : 'NONE',
      action: decision === 'BUY' ? optionAction : 'NONE',
      assetClass: 'STOCK_OPTION',
      strike,
      reason: String(parsed.reason || 'Stock Options MAS verdict synthesized.'),
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence ?? 0))),
      entry: Number(parsed.entry || blackboard.structureSlice.tf15m.price),
      stopLoss: Number(parsed.stopLoss || 0),
      targets: Array.isArray(parsed.targets) ? parsed.targets.map(Number) : [],
      riskRewardRatio: Number(parsed.riskRewardRatio || 1.5),
    }
  }
}

/**
 * Monitors live Stock F&O Option positions with dedicated decay, VWAP, and SEBI physical
 * settlement cutoffs so open option management remains isolated from entry generation.
 */
export class StockOptionPositionGuardianAgent {
  public static readonly AGENT_NAME = 'StockOptionPositionGuardianAgent' as const
  private readonly historyByPosition = new Map<string, StockOptionPositionEvaluationHistoryEntry[]>()

  public async evaluateOpenPosition(
    input: JsonRecord,
    agentType: TradingAgentType,
    provider: LLMProvider,
    memoryPrompt: string,
    marketId?: MarketId
  ): Promise<StockOptionPositionGuardianReport> {
    const openPosition = (input.openPosition as JsonRecord | undefined) ?? {}
    const posKey = `${String(openPosition.symbol || 'OPT')}_${String(openPosition.entryTime || 'active')}`
    const history = this.historyByPosition.get(posKey) ?? []
    const strippedMarketData = this.stripMarketData(input.marketData as JsonRecord | undefined)
    const effectiveMarketId = marketId ?? (input.marketId as MarketId | undefined) ?? 'NSE'
    const minDaysToExpiry = Number(input.minDaysToExpiry ?? (effectiveMarketId === 'NSE' ? 4 : 1))
    const daysToExpiry = this.resolveDaysToExpiry(openPosition, input)
    const tools = this.buildScopedTools(openPosition, strippedMarketData, daysToExpiry, minDaysToExpiry, history)

    const llmResult = await invokeProviderWithTools(
      provider,
      [
        { role: 'system', content: this.buildSystemPrompt(agentType, effectiveMarketId, minDaysToExpiry) },
        {
          role: 'user',
          content: this.buildUserPrompt(memoryPrompt, history, openPosition, strippedMarketData, daysToExpiry),
        },
      ],
      tools,
      0.1
    )

    const parsed = safeJsonParse<JsonRecord>(llmResult.text, {}, StockOptionPositionGuardianAgent.AGENT_NAME)
    const decision = this.resolveGuardianDecision(
      parsed,
      openPosition,
      strippedMarketData,
      daysToExpiry,
      minDaysToExpiry
    )
    const forcedSettlementExit = daysToExpiry <= minDaysToExpiry

    const report: StockOptionPositionGuardianReport = {
      decision,
      newStopLoss: decision === 'UPDATE_SL' && parsed.newStopLoss ? Number(parsed.newStopLoss) : null,
      riskRewardRatio: parsed.riskRewardRatio ? Number(parsed.riskRewardRatio) : null,
      trailingStyle:
        parsed.trailingStyle === 'EXTREME' || parsed.trailingStyle === 'TIGHT' ? parsed.trailingStyle : 'LOOSE',
      cleanSlateCounterfactual: forcedSettlementExit
        ? 'THESIS_BROKEN'
        : parsed.cleanSlateCounterfactual === 'THESIS_BROKEN' || parsed.cleanSlateCounterfactual === 'WOULD_ENTER_FRESH'
          ? parsed.cleanSlateCounterfactual
          : 'HOLD_ONLY',
      confidence: forcedSettlementExit ? 100 : Math.max(0, Math.min(100, Number(parsed.confidence ?? 70))),
      reason: forcedSettlementExit
        ? `SEBI physical settlement cutoff: ${daysToExpiry.toFixed(1)}d <= ${minDaysToExpiry}d to expiry requires mandatory EXIT.`
        : String(parsed.reason || 'Stock option position evaluated by StockOptionPositionGuardianAgent.'),
    }

    this.historyByPosition.set(
      posKey,
      [
        ...history,
        {
          timestampMs: Date.now(),
          decision: report.decision,
          newStopLoss: report.newStopLoss,
          reason: report.reason,
        },
      ].slice(-3)
    )

    return report
  }

  private resolveDaysToExpiry(openPosition: JsonRecord, input: JsonRecord): number {
    if (typeof input.daysToExpiry === 'number' && Number.isFinite(input.daysToExpiry)) {
      return input.daysToExpiry
    }
    if (typeof openPosition.daysToExpiry === 'number' && Number.isFinite(openPosition.daysToExpiry)) {
      return openPosition.daysToExpiry
    }
    const rawExpiry = openPosition.optionExpiry ?? openPosition.expiry
    if (rawExpiry) {
      const expMs = new Date(String(rawExpiry)).getTime()
      if (!Number.isNaN(expMs)) {
        return Math.max(0, (expMs - Date.now()) / (1000 * 60 * 60 * 24))
      }
    }
    return 14
  }

  private buildScopedTools(
    openPosition: JsonRecord,
    marketData: JsonRecord,
    daysToExpiry: number,
    minDaysToExpiry: number,
    history: readonly StockOptionPositionEvaluationHistoryEntry[]
  ) {
    const allowedTools = STOCK_OPTIONS_TOOL_GRANTS[StockOptionPositionGuardianAgent.AGENT_NAME] ?? []
    const grant = buildAgentCapabilityGrant({
      agentName: StockOptionPositionGuardianAgent.AGENT_NAME,
      claimVersion: 1,
      allowedTools,
      readableSlices: ['openPosition', 'marketData'],
      writableFields: ['guardianReport'],
    })
    return new ToolCallMediator(grant).wrapTools(
      StockOptionsToolRegistry.buildPositionGuardianTools({
        openPosition,
        marketData,
        daysToExpiry,
        minDaysToExpiry,
        history,
      }),
      1
    )
  }

  private stripMarketData(marketData: JsonRecord | undefined): JsonRecord {
    const tf15m = (marketData?.tf15m as JsonRecord | undefined) ?? {}
    const vix = (marketData?.vix as JsonRecord | undefined) ?? {}
    const waveBundle = marketData ? extractWaveBundleFromInput(marketData) : null
    return {
      spotPrice: marketData?.spotPrice ?? marketData?.price ?? tf15m.price,
      vwap: marketData?.vwap ?? tf15m.vwap,
      rsi14: marketData?.rsi ?? tf15m.rsi,
      trend: marketData?.trend ?? tf15m.trend,
      vix: vix.current,
      ...(waveBundle ? { waveBundle } : {}),
    }
  }

  private buildSystemPrompt(agentType: TradingAgentType, marketId: MarketId, minDaysToExpiry: number): string {
    return `You are the StockOptionPositionGuardianAgent inside a Stock F&O Options MAS (Market: ${marketId}).
Use \`inspectOpenStockOptionPositionMetrics\` before deciding on this open ${agentType} stock option contract.

RULES:
1. If daysToExpiry <= ${minDaysToExpiry} (physical settlement cutoff), MUST emit EXIT immediately.
2. Clean-slate counterfactual "THESIS_BROKEN" or underlying VWAP breakdown after gain triggers EXIT or UPDATE_SL.
3. Follow \`waveTrailGuidance\`: use \`trailingStyle: "LOOSE"\` on clean \`WAVE_1\`/\`WAVE_3\` impulses to target 161.8%, \`"TIGHT"\` on \`ABC_CORRECTION\`/\`WAVE_4\` after >= +0.30% spot move, and \`"EXTREME"\` on \`WAVE_5\` with divergence.
4. Respond with valid RFC 8259 JSON only matching StockOptionPositionGuardianReport:
{
  "decision": "HOLD" | "EXIT" | "UPDATE_SL",
  "newStopLoss": <number or null>,
  "riskRewardRatio": <number or null>,
  "trailingStyle": "LOOSE" | "TIGHT" | "EXTREME",
  "cleanSlateCounterfactual": "WOULD_ENTER_FRESH" | "HOLD_ONLY" | "THESIS_BROKEN",
  "confidence": <0-100>,
  "reason": "<1-2 concise sentences>"
}`
  }

  private buildUserPrompt(
    memoryPrompt: string,
    history: readonly StockOptionPositionEvaluationHistoryEntry[],
    openPosition: JsonRecord,
    strippedMarketData: JsonRecord,
    daysToExpiry: number
  ): string {
    return `${memoryPrompt}

## EXPIRY TELEMETRY
daysToExpiry: ${daysToExpiry.toFixed(1)}

## ROLLING EVALUATION HISTORY (LAST ${history.length})
${JSON.stringify(history, null, 2)}

## OPEN STOCK OPTION POSITION
${JSON.stringify(openPosition, null, 2)}

## UNDERLYING MARKET DATA (STRIPPED)
${JSON.stringify(strippedMarketData, null, 2)}`
  }

  /**
   * Overrides LLM hold recommendations whenever physical settlement proximity or broken
   * thesis triggers deterministic protection, preventing delivery defaults on F&O contracts.
   */
  private resolveGuardianDecision(
    parsed: JsonRecord,
    openPosition: JsonRecord,
    marketData: JsonRecord,
    daysToExpiry: number,
    minDaysToExpiry: number
  ): StockOptionPositionGuardianReport['decision'] {
    if (daysToExpiry <= minDaysToExpiry) {
      return 'EXIT'
    }
    if (parsed.cleanSlateCounterfactual === 'THESIS_BROKEN' || parsed.decision === 'EXIT') {
      return 'EXIT'
    }

    const spotPrice = Number(marketData.spotPrice || 0)
    const vwap = Number(marketData.vwap || 0)
    const invalidation = Number(openPosition.indexInvalidation || openPosition.underlyingInvalidation || 0)
    const isPut = String(openPosition.optionAction || openPosition.symbol || '').includes('PE')

    if (invalidation > 0 && spotPrice > 0) {
      if ((isPut && spotPrice > invalidation) || (!isPut && spotPrice < invalidation)) {
        return 'EXIT'
      }
    }

    const entryPrice = Number(openPosition.entryPrice || 0)
    const currentPrice = Number(openPosition.currentPrice || openPosition.ltp || 0)
    const gainPct = entryPrice > 0 ? (currentPrice - entryPrice) / entryPrice : 0
    if ((gainPct >= 0.1 || openPosition.t1Hit) && spotPrice > 0 && vwap > 0) {
      if ((isPut && spotPrice > vwap) || (!isPut && spotPrice < vwap)) {
        return 'UPDATE_SL'
      }
    }

    return parsed.decision === 'UPDATE_SL' ? 'UPDATE_SL' : 'HOLD'
  }
}
