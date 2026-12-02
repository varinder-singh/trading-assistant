import crypto from 'node:crypto'
import type {
  AgentMessage,
  AgentTraceSpan,
  CapabilityGrant,
  CoordinationMetrics,
  HandoffPayload,
  TaggedValue,
  TaskLifecycleState,
  TrustLabel,
} from './types.js'

/**
 * Enforces a shared wall-clock deadline across the entire MAS run so stalling
 * LLM calls or retries cannot hold live trading slots past market execution windows.
 */
export class RunDeadline {
  private readonly startPerfMs: number

  constructor(private readonly totalBudgetMs: number = 25000) {
    this.startPerfMs = performance.now()
  }

  public elapsedMs(): number {
    return Math.max(0, Math.round(performance.now() - this.startPerfMs))
  }

  public remainingMs(): number {
    return Math.max(0, Math.round(this.totalBudgetMs - this.elapsedMs()))
  }

  public isExpired(): boolean {
    return this.remainingMs() <= 0
  }
}

/**
 * Bounds per-agent tool turns and token spend so a single specialist cannot loop
 * indefinitely or monopolize the context budget before downstream stages run.
 */
export class AgentBudget {
  private stepsUsed = 0
  private toolCallsUsed = 0
  private tokensUsed = 0
  private readonly startedAtPerfMs = performance.now()

  constructor(
    public readonly maxSteps: number = 4,
    public readonly maxToolCalls: number = 3,
    public readonly maxTokens: number = 12000,
    public readonly maxWallTimeMs: number = 12000
  ) {}

  public recordStep(toolCallsDelta: number, tokensDelta: number): void {
    this.stepsUsed += 1
    this.toolCallsUsed += Math.max(0, toolCallsDelta)
    this.tokensUsed += Math.max(0, tokensDelta)
  }

  public check(): string | null {
    const elapsed = performance.now() - this.startedAtPerfMs
    if (elapsed > this.maxWallTimeMs) {
      return `BUDGET_EXCEEDED: Wall time ${Math.round(elapsed)}ms > ${this.maxWallTimeMs}ms`
    }
    if (this.stepsUsed > this.maxSteps) {
      return `BUDGET_EXCEEDED: Steps ${this.stepsUsed} > ${this.maxSteps}`
    }
    if (this.toolCallsUsed > this.maxToolCalls) {
      return `BUDGET_EXCEEDED: Tool calls ${this.toolCallsUsed} > ${this.maxToolCalls}`
    }
    if (this.tokensUsed > this.maxTokens) {
      return `BUDGET_EXCEEDED: Tokens ${this.tokensUsed} > ${this.maxTokens}`
    }
    return null
  }

  public snapshot() {
    return {
      stepsUsed: this.stepsUsed,
      toolCallsUsed: this.toolCallsUsed,
      tokensUsed: this.tokensUsed,
      elapsedMs: Math.round(performance.now() - this.startedAtPerfMs),
    }
  }
}

/**
 * Tracks concurrency-safe aggregate budget consumption across parallel or sequential
 * agent hops so total MAS cost and latency stay strictly bounded per analysis run.
 */
export class AtomicBudgetLedger {
  private reservedTokens = 0
  private settledTokens = 0

  constructor(private readonly maxWorkflowTokens: number = 48000) {}

  public reserve(estimatedTokens: number): { allowed: boolean; reservationId: string } {
    const safeEstimate = Math.max(0, estimatedTokens)
    if (this.reservedTokens + this.settledTokens + safeEstimate > this.maxWorkflowTokens) {
      return { allowed: false, reservationId: '' }
    }
    this.reservedTokens += safeEstimate
    return { allowed: true, reservationId: `res_${Date.now()}_${safeEstimate}` }
  }

  public settle(reservedEstimate: number, actualTokens: number): void {
    this.reservedTokens = Math.max(0, this.reservedTokens - Math.max(0, reservedEstimate))
    this.settledTokens += Math.max(0, actualTokens)
  }

  public getTotalConsumedTokens(): number {
    return this.settledTokens
  }
}

/**
 * Validates inter-agent blackboard updates against structural and causal contracts,
 * preventing malformed or untrusted payloads from corrupting shared consensus state.
 */
export class MessageBusValidator {
  private readonly secretKey: string

  constructor(secretKey?: string) {
    this.secretKey = secretKey || process.env.MAS_HMAC_SECRET || 'mas-default-hmac-signing-key-2026'
  }

  public createSignedEnvelope<T>(params: {
    correlationId: string
    sender: string
    recipient: string
    claimVersion: number
    deadline: RunDeadline
    lifecycleState: TaskLifecycleState
    handoff: HandoffPayload<T>
  }): AgentMessage<T> {
    const messageId = `msg_${crypto.randomUUID()}`
    const timestampMs = Date.now()
    const deadlineRemainingMs = params.deadline.remainingMs()
    const payloadToSign = JSON.stringify({
      messageId,
      correlationId: params.correlationId,
      sender: params.sender,
      recipient: params.recipient,
      claimVersion: params.claimVersion,
      lifecycleState: params.lifecycleState,
      handoff: params.handoff,
    })
    const hmacSignature = crypto.createHmac('sha256', this.secretKey).update(payloadToSign).digest('hex')

    return Object.freeze({
      messageId,
      correlationId: params.correlationId,
      sender: params.sender,
      recipient: params.recipient,
      claimVersion: params.claimVersion,
      timestampMs,
      deadlineRemainingMs,
      lifecycleState: params.lifecycleState,
      handoff: Object.freeze(params.handoff),
      hmacSignature,
    })
  }

  public verifyEnvelope<T>(
    envelope: AgentMessage<T>,
    expectedClaimVersion: number
  ): { valid: boolean; reason?: string } {
    if (envelope.claimVersion !== expectedClaimVersion) {
      return {
        valid: false,
        reason: `SUPERSEDED_CLAIM_VERSION: message version ${envelope.claimVersion} !== active ${expectedClaimVersion}`,
      }
    }
    if (envelope.deadlineRemainingMs <= 0 || envelope.lifecycleState === 'expired') {
      return { valid: false, reason: 'MESSAGE_DEADLINE_EXPIRED' }
    }

    const payloadToSign = JSON.stringify({
      messageId: envelope.messageId,
      correlationId: envelope.correlationId,
      sender: envelope.sender,
      recipient: envelope.recipient,
      claimVersion: envelope.claimVersion,
      lifecycleState: envelope.lifecycleState,
      handoff: envelope.handoff,
    })
    const expectedHmac = crypto.createHmac('sha256', this.secretKey).update(payloadToSign).digest('hex')
    if (expectedHmac !== envelope.hmacSignature) {
      return { valid: false, reason: 'INVALID_HMAC_SIGNATURE' }
    }

    return { valid: true }
  }
}

/**
 * Weights agent reliability dynamically from verified historical outcomes so agents
 * do not blindly trust peers during dialectic conflict resolution.
 */
export class PeerCredenceRegistry {
  private readonly peerCredenceScores: Map<string, number>
  private totalRuns = 0
  private totalEscalations = 0

  constructor(initialWeights: Readonly<Record<string, number>> = {}) {
    this.peerCredenceScores = new Map(Object.entries(initialWeights))
  }

  public getWeight(agentName: string): number {
    return this.peerCredenceScores.get(agentName) ?? 0.8
  }

  public rewardPeer(agentName: string): number {
    const updated = Math.min(1.25, this.getWeight(agentName) + 0.05)
    const rounded = Number(updated.toFixed(3))
    this.peerCredenceScores.set(agentName, rounded)
    return rounded
  }

  public penalizePeer(agentName: string): number {
    const updated = Math.max(0.3, this.getWeight(agentName) - 0.15)
    const rounded = Number(updated.toFixed(3))
    this.peerCredenceScores.set(agentName, rounded)
    return rounded
  }

  public recordAbstain(): { escalationRate: number; withinHealthyBand: boolean } {
    this.totalRuns += 1
    this.totalEscalations += 1
    return this.buildEscalationSummary()
  }

  public recordExecution(): { escalationRate: number; withinHealthyBand: boolean } {
    this.totalRuns += 1
    return this.buildEscalationSummary()
  }

  private buildEscalationSummary(): { escalationRate: number; withinHealthyBand: boolean } {
    const rate = this.totalRuns > 0 ? this.totalEscalations / this.totalRuns : 0
    return {
      escalationRate: Number(rate.toFixed(4)),
      withinHealthyBand: rate >= 0.02 && rate <= 0.2,
    }
  }
}

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

/**
 * Trips on repeated provider or tool failures to fail fast into safe fallback mode
 * rather than cascading timeouts across an entire trading cycle.
 */
export class CircuitBreaker {
  private state: CircuitState = 'CLOSED'
  private failureTimestamps: number[] = []
  private openedAtMs = 0
  private halfOpenProbeInFlight = false

  constructor(
    private readonly failureThreshold: number = 4,
    private readonly windowMs: number = 60000,
    private readonly cooldownMs: number = 30000
  ) {}

  public getState(): CircuitState {
    if (this.state === 'OPEN' && Date.now() - this.openedAtMs >= this.cooldownMs) {
      this.state = 'HALF_OPEN'
    }
    return this.state
  }

  public async execute<T>(operation: () => Promise<T>): Promise<T> {
    const currentState = this.getState()
    if (currentState === 'OPEN') {
      throw new Error('CIRCUIT_BREAKER_OPEN: Downstream LLM provider temporarily isolated')
    }
    if (currentState === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        throw new Error('CIRCUIT_BREAKER_HALF_OPEN_BUSY: Probe already in flight')
      }
      this.halfOpenProbeInFlight = true
    }

    try {
      const result = await operation()
      this.onSuccess()
      return result
    } catch (error) {
      this.onFailure()
      throw error
    } finally {
      if (currentState === 'HALF_OPEN') {
        this.halfOpenProbeInFlight = false
      }
    }
  }

  private onSuccess(): void {
    this.state = 'CLOSED'
    this.failureTimestamps = []
  }

  private onFailure(): void {
    const now = Date.now()
    this.failureTimestamps = [...this.failureTimestamps.filter((t) => now - t <= this.windowMs), now]
    if (this.state === 'HALF_OPEN' || this.failureTimestamps.length >= this.failureThreshold) {
      this.state = 'OPEN'
      this.openedAtMs = now
    }
  }
}

export type FailureClassification = 'TRANSIENT_NETWORK_OR_RATE_LIMIT' | 'SCHEMA_OR_SEMANTIC_OUTPUT' | 'TERMINAL_AUTH'

/**
 * Encapsulates bounded retry and schema-repair policies for transient LLM failures
 * so recoverable formatting glitches do not abort live trade evaluations.
 */
export class RetryAndRepairPolicy {
  public classifyError(error: unknown): FailureClassification {
    const message = error instanceof Error ? error.message : String(error)
    const lower = message.toLowerCase()
    if (lower.includes('401') || lower.includes('403') || lower.includes('api_key') || lower.includes('unauthorized')) {
      return 'TERMINAL_AUTH'
    }
    if (
      lower.includes('429') ||
      lower.includes('503') ||
      lower.includes('timeout') ||
      lower.includes('econnreset') ||
      lower.includes('rate limit')
    ) {
      return 'TRANSIENT_NETWORK_OR_RATE_LIMIT'
    }
    return 'SCHEMA_OR_SEMANTIC_OUTPUT'
  }

  public async executeWithTransientRetry<T>(
    operation: () => Promise<T>,
    maxRetries: number = 1,
    baseDelayMs: number = 150
  ): Promise<T> {
    return this.attemptOperation(operation, 0, maxRetries, baseDelayMs)
  }

  private async attemptOperation<T>(
    operation: () => Promise<T>,
    attempt: number,
    maxRetries: number,
    baseDelayMs: number
  ): Promise<T> {
    try {
      return await operation()
    } catch (err) {
      const classification = this.classifyError(err)
      if (classification !== 'TRANSIENT_NETWORK_OR_RATE_LIMIT' || attempt >= maxRetries) {
        throw err
      }
      const delayMs = baseDelayMs * Math.pow(2, attempt)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      return this.attemptOperation(operation, attempt + 1, maxRetries, baseDelayMs)
    }
  }
}

/**
 * Scores and audits MAS agent runs post-hoc to surface regressions, veto calibration,
 * and tool-efficiency drift across domain orchestrators.
 */
export class MasEvaluatorService {
  public computeCoordinationMetrics(
    spans: readonly AgentTraceSpan[],
    repairAttempts: number,
    retainedSpecialistCount: number,
    totalSpecialistCount: number = 3,
    singleTrialReliability: number = 0.92,
    kTrials: number = 3
  ): CoordinationMetrics {
    const allToolKeys = spans.flatMap((s) => s.toolCalls.map((tc) => `${tc.toolName}:${JSON.stringify(tc.args)}`))
    const uniqueToolKeys = new Set(allToolKeys)
    const redundancyRatio =
      allToolKeys.length > 0 ? Number(((allToolKeys.length - uniqueToolKeys.size) / allToolKeys.length).toFixed(4)) : 0

    const tokenCounts = spans.map(
      (s) => s.otelAttributes['gen_ai.usage.input_tokens'] + s.otelAttributes['gen_ai.usage.output_tokens']
    )
    const workloadConcentration = this.computeNormalizedGini(tokenCounts)
    const handoffRetention =
      totalSpecialistCount > 0 ? Number((retainedSpecialistCount / totalSpecialistCount).toFixed(4)) : 1
    const convergenceRounds = 1 + Math.max(0, repairAttempts)
    const costPerSuccessfulOutcomeTokens = tokenCounts.reduce((sum, n) => sum + n, 0)
    const passPowerK = Number(Math.pow(Math.max(0, Math.min(1, singleTrialReliability)), kTrials).toFixed(4))

    return {
      redundancyRatio,
      workloadConcentration,
      handoffRetention,
      convergenceRounds,
      costPerSuccessfulOutcomeTokens,
      passPowerK,
    }
  }

  private computeNormalizedGini(values: readonly number[]): number {
    const n = values.length
    if (n <= 1) return 0
    const total = values.reduce((sum, v) => sum + Math.max(0, v), 0)
    if (total <= 0) return 0

    const sorted = [...values].map((v) => Math.max(0, v)).sort((a, b) => a - b)
    const weightedDiffSum = sorted.reduce((acc, xi, i) => acc + (2 * (i + 1) - n - 1) * xi, 0)
    const rawGini = weightedDiffSum / (n * total)
    const normalizedGini = rawGini * (n / (n - 1))
    return Number(Math.max(0, Math.min(1, normalizedGini)).toFixed(4))
  }
}

/**
 * Wraps blackboard facts with provenance and trust labels so downstream Council and
 * Judge agents can distinguish verified broker metrics from unverified hypotheses.
 */
export function createTaggedValue<T>(value: T, trustLabel: TrustLabel, source: string): TaggedValue<T> {
  return Object.freeze({
    value,
    trustLabel,
    source,
    sanitizedAtMs: Date.now(),
  })
}

/**
 * Issues least-privilege tool grants per agent role so specialist boundaries cannot
 * be breached by cross-domain or unauthorized tool invocations at runtime.
 */
export function buildAgentCapabilityGrant(params: {
  agentName: string
  claimVersion: number
  allowedTools: readonly string[]
  readableSlices: readonly string[]
  writableFields: readonly string[]
  maxToolCalls?: number
  maxTokens?: number
  ttlMs?: number
}): CapabilityGrant {
  const now = Date.now()
  return Object.freeze({
    grantId: `grant_${params.agentName}_v${params.claimVersion}_${now}`,
    granteeAgent: params.agentName,
    issuer: 'MASOrchestrator',
    allowedTools: params.allowedTools,
    readableSlices: params.readableSlices,
    writableFields: params.writableFields,
    maxToolCalls: params.maxToolCalls ?? 3,
    maxTokens: params.maxTokens ?? 12000,
    issuedAtMs: now,
    expiresAtMs: now + (params.ttlMs ?? 25000),
    claimVersionBound: params.claimVersion,
    delegationDepth: 1,
  })
}
