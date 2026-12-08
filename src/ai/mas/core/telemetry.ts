import type { AgentUpdate, LLMChatWithToolsResult } from '../../types.js'
import type { AgentTraceSpan, OTelMasSpanAttributes, TaskLifecycleState } from './types.js'
import { eventHub } from '../../../utils/event-hub.js'

/**
 * Creates structured observability spans for each MAS stage so latency bottlenecks,
 * tool churn, and consensus failures can be traced per asset orchestrator.
 */
export function buildTraceSpan(params: {
  nodeId: string
  agentName: string
  startedAtMs: number
  status: AgentTraceSpan['status']
  summary: string
  llmResult: LLMChatWithToolsResult
  workflowId: string
  stepIndex: number
  pattern: OTelMasSpanAttributes['mas.pattern']
  target: string
  lifecycleState: TaskLifecycleState
}): AgentTraceSpan {
  const durationMs = Math.max(1, Date.now() - params.startedAtMs)
  const otelAttributes: OTelMasSpanAttributes = Object.freeze({
    'gen_ai.system': 'trading-mas-v3',
    'gen_ai.request.model':
      params.llmResult.model || process.env.AI_MODEL_FAST || process.env.AI_MODEL || 'gemini-2.5-flash-lite',
    'gen_ai.agent.name': params.agentName,
    'gen_ai.usage.input_tokens': params.llmResult.estimatedInputTokens,
    'gen_ai.usage.output_tokens': params.llmResult.estimatedOutputTokens,
    'gen_ai.usage.cached_tokens': 0,
    'mas.workflow.id': params.workflowId,
    'mas.step.index': params.stepIndex,
    'mas.pattern': params.pattern,
    'mas.handoff.source': params.agentName,
    'mas.handoff.target': params.target,
    'mas.termination_reason': params.lifecycleState,
  })

  return Object.freeze({
    nodeId: params.nodeId,
    agentName: params.agentName,
    startedAtMs: params.startedAtMs,
    durationMs,
    status: params.status,
    summary: params.summary,
    toolCalls: params.llmResult.toolCalls,
    otelAttributes,
  })
}

/**
 * Broadcasts incremental agent state transitions to the UI stream while decoupling
 * domain agents from transport or logging implementation details.
 */
export function emitMasAgentUpdate(update: AgentUpdate): void {
  eventHub.emit('agent_update', update)
}
