import { GoogleGenerativeAI, HarmBlockThreshold, HarmCategory, SchemaType } from '@google/generative-ai'
import type {
  LLMChatWithToolsResult,
  LLMMessage,
  LLMOptions,
  LLMProvider,
  LLMToolCallRecord,
  LLMToolDefinition,
  LLMToolOptions,
} from '../types.js'

type GeminiModelParams = Parameters<GoogleGenerativeAI['getGenerativeModel']>[0]

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

export class GeminiProvider implements LLMProvider {
  name = 'gemini'

  constructor(private genAI: GoogleGenerativeAI | null = null) {}

  private ensureClient(): GoogleGenerativeAI {
    if (!this.genAI) {
      const apiKey = process.env.GEMINI_API_KEY
      if (!apiKey) {
        throw new Error('GEMINI_API_KEY environment variable is required')
      }
      this.genAI = new GoogleGenerativeAI(apiKey)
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

  public async chat(messages: LLMMessage[], options?: LLMOptions): Promise<string> {
    const client = this.ensureClient()
    const modelName = options?.model || 'gemini-2.5-flash-lite'
    const systemMessage = messages.find((m) => m.role === 'system')
    const userMessages = messages.filter((m) => m.role !== 'system')

    const modelParams: GeminiModelParams = {
      model: modelName,
      ...(systemMessage ? { systemInstruction: systemMessage.content } : {}),
      safetySettings: this.buildSafetySettings(),
    }

    console.log(
      `[Gemini] Starting chat with model: ${modelName} (System Instruction: ${systemMessage?.content.length || 0} chars)`
    )

    try {
      const model = client.getGenerativeModel(modelParams)

      const chat = model.startChat({
        history: userMessages.slice(0, -1).map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: {
          temperature: options?.temperature ?? 0.7,
          responseMimeType: 'application/json',
        },
      })

      const lastMessage = userMessages[userMessages.length - 1]
      if (!lastMessage) {
        throw new Error('No user message provided for Gemini chat')
      }

      const result = await chat.sendMessage(lastMessage.content)
      const response = await result.response
      return response.text()
    } catch (error: any) {
      console.error('[Gemini] API Error:', JSON.stringify(error, null, 2) || error.message || error)
      throw error
    }
  }

  private mapSchemaType(type: string): SchemaType {
    if (type === 'number') return SchemaType.NUMBER
    if (type === 'boolean') return SchemaType.BOOLEAN
    return SchemaType.STRING
  }

  private buildFunctionDeclaration(tool: LLMToolDefinition) {
    const entries = Object.entries(tool.parameters.properties)
    if (entries.length === 0) {
      return { name: tool.name, description: tool.description }
    }
    return {
      name: tool.name,
      description: tool.description,
      parameters: {
        type: SchemaType.OBJECT,
        properties: Object.fromEntries(
          entries.map(([key, prop]) => [key, { type: this.mapSchemaType(prop.type), description: prop.description }])
        ),
        required: tool.parameters.required ?? [],
      },
    }
  }

  private safeExtractText(response: any): string {
    try {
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
    if (tools.length === 0) {
      const text = await this.chat(messages, options)
      const inputTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)
      return {
        text,
        toolCalls: [],
        estimatedInputTokens: inputTokens,
        estimatedOutputTokens: estimateTokens(text),
        stepsUsed: 1,
      }
    }

    const client = this.ensureClient()
    const modelName = options?.model || 'gemini-2.5-flash-lite'
    const systemMessage = messages.find((m) => m.role === 'system')
    const userMessages = messages.filter((m) => m.role !== 'system')
    const maxRoundtrips = options?.maxToolRoundtrips ?? 2
    const lastMessage = userMessages[userMessages.length - 1]
    if (!lastMessage) {
      throw new Error('No user message provided for Gemini chatWithTools')
    }

    const model = client.getGenerativeModel({
      model: modelName,
      ...(systemMessage ? { systemInstruction: systemMessage.content } : {}),
      safetySettings: this.buildSafetySettings(),
      tools: [{ functionDeclarations: tools.map((t) => this.buildFunctionDeclaration(t)) as any }],
    })

    const chatSession = model.startChat({
      history: userMessages.slice(0, -1).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig: { temperature: options?.temperature ?? 0.2 },
    })

    const initialResult = await chatSession.sendMessage(lastMessage.content)
    const initialInputTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)

    return this.resolveToolLoop({
      chatSession,
      response: initialResult.response,
      messages,
      tools,
      options,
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
      currentRound,
      maxRoundtrips,
      recordedCalls,
      inputTokens,
      outputTokens,
    } = params

    const functionCalls = typeof response.functionCalls === 'function' ? response.functionCalls() : undefined
    if (!functionCalls || functionCalls.length === 0 || currentRound >= maxRoundtrips) {
      return this.finalizeToolResponse({
        response,
        functionCalls,
        messages,
        options,
        currentRound,
        recordedCalls,
        inputTokens,
        outputTokens,
      })
    }

    const executedBatch = await this.executeToolBatch(functionCalls, tools)
    const nextResult = await chatSession.sendMessage(executedBatch.map((b) => b.part))
    const batchTokens = executedBatch.reduce((sum, b) => sum + estimateTokens(JSON.stringify(b.record.result)), 0)

    return this.resolveToolLoop({
      ...params,
      response: nextResult.response,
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
    currentRound: number
    recordedCalls: LLMToolCallRecord[]
    inputTokens: number
    outputTokens: number
  }): Promise<LLMChatWithToolsResult> {
    const { response, functionCalls, messages, options, currentRound, recordedCalls, inputTokens, outputTokens } =
      params
    const rawText = this.safeExtractText(response)
    if (rawText.trim().length > 0 && this.hasJsonObject(rawText)) {
      return {
        text: rawText,
        toolCalls: recordedCalls,
        estimatedInputTokens: inputTokens,
        estimatedOutputTokens: outputTokens + estimateTokens(rawText),
        stepsUsed: currentRound + 1,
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
    }
  }

  private async executeToolBatch(
    functionCalls: { name: string; args: Record<string, unknown> }[],
    tools: LLMToolDefinition[]
  ) {
    return Promise.all(
      functionCalls.map(async (call) => {
        const startMs = Date.now()
        const matchingTool = tools.find((t) => t.name === call.name)
        const result = matchingTool
          ? await Promise.resolve(matchingTool.execute(call.args || {}))
          : { error: `Unknown tool ${call.name}`, attempts: 1, suggestion: 'Use a declared tool name.' }
        const record: LLMToolCallRecord = {
          toolName: call.name,
          args: call.args || {},
          result,
          durationMs: Date.now() - startMs,
        }
        return {
          record,
          part: {
            functionResponse: {
              name: call.name,
              response: typeof result === 'object' && result !== null ? result : { value: result },
            },
          },
        }
      })
    )
  }
}
