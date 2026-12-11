import { GoogleGenAI, HarmBlockThreshold, HarmCategory, ThinkingLevel, Type } from '@google/genai'
import type { FunctionDeclaration, GenerateContentConfig } from '@google/genai'
import type {
  LLMChatWithToolsResult,
  LLMMessage,
  LLMOptions,
  LLMProvider,
  LLMThinkingLevel,
  LLMToolCallRecord,
  LLMToolDefinition,
  LLMToolOptions,
} from '../types.js'

type GeminiThinkingLevel = Exclude<LLMThinkingLevel, 'off'>

const VALID_THINKING_LEVELS: readonly GeminiThinkingLevel[] = ['minimal', 'low', 'medium', 'high']

const SDK_THINKING_LEVEL: Record<GeminiThinkingLevel, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
}

const GEMINI_25_THINKING_BUDGETS: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 0,
  low: 512,
  medium: 1024,
  high: 2048,
}

function parseThinkingLevel(raw: string | undefined): GeminiThinkingLevel | undefined {
  const normalized = raw?.trim().toLowerCase()
  return VALID_THINKING_LEVELS.find((level) => level === normalized)
}

function parseGemini25ThinkingBudget(raw: string | undefined): number {
  const normalized = raw?.trim().toLowerCase()
  if (!normalized) return 0
  if (normalized in GEMINI_25_THINKING_BUDGETS) {
    return GEMINI_25_THINKING_BUDGETS[normalized]!
  }
  const numeric = Number(normalized)
  if (Number.isInteger(numeric) && (numeric === -1 || (numeric >= 0 && numeric <= 24576))) {
    return numeric
  }
  return 0
}

function formatThinkingTag(thinkingLevel?: GeminiThinkingLevel, thinkingBudget?: number): string {
  if (thinkingLevel) return ` (thinking=${thinkingLevel})`
  if (thinkingBudget !== undefined) return ` (thinkingBudget=${thinkingBudget})`
  return ''
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

export class GeminiProvider implements LLMProvider {
  name = 'gemini'

  constructor(private genAI: GoogleGenAI | null = null) {}

  private resolveModelConfig(options?: LLMOptions): {
    modelName: string
    thinkingLevel?: GeminiThinkingLevel
    thinkingBudget?: number
  } {
    const explicitModel = options?.model?.trim()
    const envFast = process.env.AI_MODEL_FAST?.trim()
    const envJudge = process.env.AI_MODEL_JUDGE?.trim()
    const envFallback = process.env.AI_MODEL?.trim()

    const modelName = explicitModel
      ? explicitModel
      : options?.tier === 'judge'
        ? envJudge || envFast || envFallback || 'gemini-2.5-flash-lite'
        : envFast || envFallback || 'gemini-2.5-flash-lite'

    const rawSetting =
      options?.thinkingLevel || (options?.tier === 'judge' ? process.env.AI_THINKING_JUDGE : process.env.AI_THINKING_FAST)

    if (modelName.startsWith('gemini-3')) {
      const normalized = (rawSetting || (options?.tier === 'judge' ? 'low' : 'minimal')).trim().toLowerCase()
      if (normalized === 'off' || normalized === 'none') {
        return { modelName }
      }
      const thinkingLevel = parseThinkingLevel(normalized)
      return thinkingLevel ? { modelName, thinkingLevel } : { modelName }
    }

    if (modelName.startsWith('gemini-2.5')) {
      return { modelName, thinkingBudget: parseGemini25ThinkingBudget(rawSetting) }
    }

    return { modelName }
  }

  private ensureClient(): GoogleGenAI {
    if (!this.genAI) {
      const apiKey = process.env.GEMINI_API_KEY
      if (!apiKey) {
        throw new Error('GEMINI_API_KEY environment variable is required')
      }
      const apiVersion = process.env.GOOGLE_GENAI_API_VERSION?.trim() || 'v1beta'
      this.genAI = new GoogleGenAI({ apiKey, apiVersion })
    }
    return this.genAI
  }

  private buildSafetySettings() {
    return [
      {
        category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
      {
        category: HarmCategory.HARM_CATEGORY_HARASSMENT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
      {
        category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
      {
        category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
    ]
  }

  private buildConfig(params: {
    systemInstruction?: string
    temperature: number
    thinkingLevel?: GeminiThinkingLevel
    thinkingBudget?: number
    jsonMode: boolean
    tools?: LLMToolDefinition[]
  }): GenerateContentConfig {
    const { systemInstruction, temperature, thinkingLevel, thinkingBudget, jsonMode, tools } = params
    const thinkingConfig = thinkingLevel
      ? { thinkingLevel: SDK_THINKING_LEVEL[thinkingLevel] }
      : thinkingBudget !== undefined
        ? { thinkingBudget }
        : undefined
    return {
      ...(systemInstruction ? { systemInstruction } : {}),
      safetySettings: this.buildSafetySettings(),
      temperature,
      ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(tools && tools.length > 0
        ? { tools: [{ functionDeclarations: tools.map((t) => this.buildFunctionDeclaration(t)) }] }
        : {}),
    }
  }

  private buildHistory(userMessages: LLMMessage[]) {
    return userMessages.slice(0, -1).map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }))
  }

  public async chat(messages: LLMMessage[], options?: LLMOptions): Promise<string> {
    const client = this.ensureClient()
    const { modelName, thinkingLevel, thinkingBudget } = this.resolveModelConfig(options)
    const systemMessage = messages.find((m) => m.role === 'system')
    const userMessages = messages.filter((m) => m.role !== 'system')
    const lastMessage = userMessages[userMessages.length - 1]
    if (!lastMessage) {
      throw new Error('No user message provided for Gemini chat')
    }

    console.log(
      `[Gemini] Starting chat with model: ${modelName}${formatThinkingTag(thinkingLevel, thinkingBudget)} (System Instruction: ${systemMessage?.content.length || 0} chars)`
    )

    try {
      const chat = client.chats.create({
        model: modelName,
        history: this.buildHistory(userMessages),
        config: this.buildConfig({
          ...(systemMessage ? { systemInstruction: systemMessage.content } : {}),
          temperature: options?.temperature ?? 0.7,
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
          jsonMode: true,
        }),
      })

      const response = await chat.sendMessage({ message: lastMessage.content })
      return this.safeExtractText(response)
    } catch (error: any) {
      console.error('[Gemini] API Error:', JSON.stringify(error, null, 2) || error.message || error)
      throw error
    }
  }

  private mapSchemaType(type: string): Type {
    if (type === 'number') return Type.NUMBER
    if (type === 'boolean') return Type.BOOLEAN
    return Type.STRING
  }

  private buildFunctionDeclaration(tool: LLMToolDefinition): FunctionDeclaration {
    const entries = Object.entries(tool.parameters.properties)
    if (entries.length === 0) {
      return { name: tool.name, description: tool.description }
    }
    return {
      name: tool.name,
      description: tool.description,
      parameters: {
        type: Type.OBJECT,
        properties: Object.fromEntries(
          entries.map(([key, prop]) => [key, { type: this.mapSchemaType(prop.type), description: prop.description }])
        ),
        required: tool.parameters.required ?? [],
      },
    }
  }

  private safeExtractText(response: any): string {
    try {
      const parts = response?.candidates?.[0]?.content?.parts
      if (Array.isArray(parts) && parts.length > 0) {
        return parts
          .filter((part: any) => !part?.thought && typeof part?.text === 'string')
          .map((part: any) => part.text)
          .join('')
      }
      if (typeof response?.text === 'string') {
        return response.text
      }
      return typeof response?.text === 'function' ? String(response.text() || '') : ''
    } catch {
      return ''
    }
  }

  private async synthesizeFinalJson(
    messages: LLMMessage[],
    recordedCalls: LLMToolCallRecord[],
    options?: LLMToolOptions
  ): Promise<string> {
    if (recordedCalls.length === 0) {
      return this.chat(messages, options)
    }

    const toolSummary = recordedCalls.map((c) => ({ tool: c.toolName, args: c.args, result: c.result }))
    const synthesisMessages: LLMMessage[] = [
      ...messages,
      {
        role: 'user',
        content: `Tool calls already executed:\n${JSON.stringify(toolSummary)}\n\nNow output ONLY the final valid RFC 8259 JSON response matching the required schema.`,
      },
    ]
    return this.chat(synthesisMessages, options)
  }

  public async chatWithTools(
    messages: LLMMessage[],
    tools: LLMToolDefinition[],
    options?: LLMToolOptions
  ): Promise<LLMChatWithToolsResult> {
    const { modelName, thinkingLevel, thinkingBudget } = this.resolveModelConfig(options)
    if (tools.length === 0) {
      const text = await this.chat(messages, options)
      const inputTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)
      return {
        text,
        toolCalls: [],
        estimatedInputTokens: inputTokens,
        estimatedOutputTokens: estimateTokens(text),
        stepsUsed: 1,
        model: modelName,
      }
    }

    const client = this.ensureClient()
    const systemMessage = messages.find((m) => m.role === 'system')
    const userMessages = messages.filter((m) => m.role !== 'system')
    const maxRoundtrips = options?.maxToolRoundtrips ?? 2
    const lastMessage = userMessages[userMessages.length - 1]
    if (!lastMessage) {
      throw new Error('No user message provided for Gemini chatWithTools')
    }

    console.log(
      `[Gemini] Starting tool-chat with model: ${modelName}${formatThinkingTag(thinkingLevel, thinkingBudget)} (tools=${tools.length})`
    )

    const chatSession = client.chats.create({
      model: modelName,
      history: this.buildHistory(userMessages),
      config: this.buildConfig({
        ...(systemMessage ? { systemInstruction: systemMessage.content } : {}),
        temperature: options?.temperature ?? 0.2,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
        jsonMode: false,
        tools,
      }),
    })

    const initialResponse = await chatSession.sendMessage({ message: lastMessage.content })
    const initialInputTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)

    return this.resolveToolLoop({
      chatSession,
      response: initialResponse,
      messages,
      tools,
      options,
      modelName,
      currentRound: 0,
      maxRoundtrips,
      recordedCalls: [],
      inputTokens: initialInputTokens,
      outputTokens: 0,
    })
  }

  private async resolveToolLoop(params: {
    chatSession: any
    response: any
    messages: LLMMessage[]
    tools: LLMToolDefinition[]
    options: LLMToolOptions | undefined
    modelName: string
    currentRound: number
    maxRoundtrips: number
    recordedCalls: LLMToolCallRecord[]
    inputTokens: number
    outputTokens: number
  }): Promise<LLMChatWithToolsResult> {
    const {
      chatSession,
      response,
      messages,
      tools,
      options,
      modelName,
      currentRound,
      maxRoundtrips,
      recordedCalls,
      inputTokens,
      outputTokens,
    } = params

    const functionCalls = Array.isArray(response?.functionCalls) ? response.functionCalls : undefined
    if (!functionCalls || functionCalls.length === 0 || currentRound >= maxRoundtrips) {
      return this.finalizeToolResponse({
        response,
        functionCalls,
        messages,
        options,
        modelName,
        currentRound,
        recordedCalls,
        inputTokens,
        outputTokens,
      })
    }

    const executedBatch = await this.executeToolBatch(functionCalls, tools)
    const nextResponse = await chatSession.sendMessage({ message: executedBatch.map((b) => b.part) })
    const batchTokens = executedBatch.reduce((sum, b) => sum + estimateTokens(JSON.stringify(b.record.result)), 0)

    return this.resolveToolLoop({
      ...params,
      response: nextResponse,
      currentRound: currentRound + 1,
      recordedCalls: [...recordedCalls, ...executedBatch.map((b) => b.record)],
      inputTokens: inputTokens + batchTokens,
    })
  }

  private hasJsonObject(text: string): boolean {
    const firstBrace = text.indexOf('{')
    const lastBrace = text.lastIndexOf('}')
    return firstBrace !== -1 && lastBrace > firstBrace
  }

  private async finalizeToolResponse(params: {
    response: any
    functionCalls: any[] | undefined
    messages: LLMMessage[]
    options: LLMToolOptions | undefined
    modelName: string
    currentRound: number
    recordedCalls: LLMToolCallRecord[]
    inputTokens: number
    outputTokens: number
  }): Promise<LLMChatWithToolsResult> {
    const {
      response,
      functionCalls,
      messages,
      options,
      modelName,
      currentRound,
      recordedCalls,
      inputTokens,
      outputTokens,
    } = params
    const rawText = this.safeExtractText(response)
    if (rawText.trim().length > 0 && this.hasJsonObject(rawText)) {
      return {
        text: rawText,
        toolCalls: recordedCalls,
        estimatedInputTokens: inputTokens,
        estimatedOutputTokens: outputTokens + estimateTokens(rawText),
        stepsUsed: currentRound + 1,
        model: modelName,
      }
    }

    const finishReason = response?.candidates?.[0]?.finishReason ?? 'UNKNOWN'
    const reasonLabel = rawText.trim().length === 0 ? 'Empty text' : 'Non-JSON conversational text'
    console.warn(
      `[Gemini] ${reasonLabel} after ${currentRound} tool round(s) (pendingCalls=${functionCalls?.length ?? 0}, finishReason=${finishReason}); synthesizing final JSON without tools.`
    )
    const synthesized = await this.synthesizeFinalJson(messages, recordedCalls, options)
    return {
      text: synthesized,
      toolCalls: recordedCalls,
      estimatedInputTokens: inputTokens,
      estimatedOutputTokens: outputTokens + estimateTokens(synthesized),
      stepsUsed: currentRound + 2,
      model: modelName,
    }
  }

  private async executeToolBatch(
    functionCalls: { id?: string; name?: string; args?: Record<string, unknown> }[],
    tools: LLMToolDefinition[]
  ) {
    return Promise.all(
      functionCalls.map(async (call) => {
        const callName = call.name || ''
        const startMs = Date.now()
        const matchingTool = tools.find((t) => t.name === callName)
        const result = matchingTool
          ? await Promise.resolve(matchingTool.execute(call.args || {}))
          : { error: `Unknown tool ${callName}`, attempts: 1, suggestion: 'Use a declared tool name.' }
        const record: LLMToolCallRecord = {
          toolName: callName,
          args: call.args || {},
          result,
          durationMs: Date.now() - startMs,
        }
        return {
          record,
          part: {
            functionResponse: {
              ...(call.id ? { id: call.id } : {}),
              name: callName,
              response: (typeof result === 'object' && result !== null ? result : { value: result }) as Record<
                string,
                unknown
              >,
            },
          },
        }
      })
    )
  }
}
