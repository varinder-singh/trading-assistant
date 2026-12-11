import { afterEach, describe, it, expect, vi } from 'vitest'
import { GeminiProvider } from '../src/ai/providers/gemini.js'
import type { LLMMessage, LLMToolDefinition } from '../src/ai/types.js'

const BASE_MESSAGES: LLMMessage[] = [
  { role: 'system', content: 'Respond with valid JSON only.' },
  { role: 'user', content: 'Analyze macro slice.' },
]

const ZERO_ARG_TOOL: LLMToolDefinition = {
  name: 'inspectGtiComponents',
  description: 'Returns GTI components.',
  parameters: {
    type: 'object',
    properties: {},
  },
  execute: () => ({ gtiScore: { composite: 0 } }),
}

const PARAM_TOOL: LLMToolDefinition = {
  name: 'inspectWaveAndSwings',
  description: 'Returns recent swings.',
  parameters: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: 'Number of swings' },
    },
    required: ['limit'],
  },
  execute: (args) => ({ limit: args.limit }),
}

describe('GeminiProvider.chatWithTools', () => {
  it('omits parameters schema for zero-argument tools to avoid Gemini malformed function calls', async () => {
    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        functionCalls: undefined,
        text: '{"bias":"NEUTRAL"}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL, PARAM_TOOL])

    expect(result.text).toBe('{"bias":"NEUTRAL"}')
    const declared = create.mock.calls[0]?.[0]?.config?.tools?.[0]?.functionDeclarations
    expect(declared).toHaveLength(2)
    expect(declared[0]).toEqual({ name: 'inspectGtiComponents', description: 'Returns GTI components.' })
    expect(declared[0]).not.toHaveProperty('parameters')
    expect(declared[1]).toHaveProperty('parameters.properties.limit')
  })

  it('synthesizes final JSON without tools when maxToolRoundtrips ends on a pending function call with empty text', async () => {
    const sendMessageWithTools = vi
      .fn()
      .mockResolvedValueOnce({
        functionCalls: [{ id: 'call-1', name: 'inspectGtiComponents', args: {} }],
        text: '',
      })
      .mockResolvedValueOnce({
        functionCalls: [{ id: 'call-2', name: 'inspectGtiComponents', args: {} }],
        text: '',
      })

    const sendMessageJsonOnly = vi.fn().mockResolvedValue({
      text: '{"bias":"NEUTRAL","confidence":55,"vixRegime":"CALM"}',
    })

    const create = vi.fn((params: any) =>
      params.config?.tools
        ? { sendMessage: sendMessageWithTools }
        : { sendMessage: sendMessageJsonOnly }
    )

    const provider = new GeminiProvider({ chats: { create } } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL], { maxToolRoundtrips: 1 })

    expect(result.toolCalls).toHaveLength(1)
    expect(JSON.parse(result.text)).toEqual({ bias: 'NEUTRAL', confidence: 55, vixRegime: 'CALM' })
    expect(sendMessageWithTools).toHaveBeenNthCalledWith(2, {
      message: [
        {
          functionResponse: {
            id: 'call-1',
            name: 'inspectGtiComponents',
            response: { gtiScore: { composite: 0 } },
          },
        },
      ],
    })
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ responseMimeType: 'application/json' }),
      })
    )
    expect(sendMessageJsonOnly.mock.calls[0]?.[0]?.message).toContain('inspectGtiComponents')
  })

  it('synthesizes final JSON without tools when Gemini returns empty text with MALFORMED_FUNCTION_CALL', async () => {
    const sendMessageWithTools = vi.fn().mockResolvedValue({
      functionCalls: undefined,
      candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }],
      text: '',
    })

    const sendMessageJsonOnly = vi.fn().mockResolvedValue({
      text: '{"verdict":"HARD_VETO","flowContradictionDetected":true}',
    })

    const create = vi.fn((params: any) =>
      params.config?.tools
        ? { sendMessage: sendMessageWithTools }
        : { sendMessage: sendMessageJsonOnly }
    )

    const provider = new GeminiProvider({ chats: { create } } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL])

    expect(result.toolCalls).toHaveLength(0)
    expect(JSON.parse(result.text)).toEqual({ verdict: 'HARD_VETO', flowContradictionDetected: true })
  })

  it('synthesizes final JSON without tools when tool-mode model returns conversational prose instead of JSON', async () => {
    const sendMessageWithTools = vi.fn().mockResolvedValue({
      functionCalls: undefined,
      candidates: [{ finishReason: 'STOP' }],
      text: 'I need more information to perform the adversarial pre-mortem. Please provide optionType and strike.',
    })

    const sendMessageJsonOnly = vi.fn().mockResolvedValue({
      text: '{"verdict":"APPROVE","flowContradictionDetected":false}',
    })

    const create = vi.fn((params: any) =>
      params.config?.tools
        ? { sendMessage: sendMessageWithTools }
        : { sendMessage: sendMessageJsonOnly }
    )

    const provider = new GeminiProvider({ chats: { create } } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL])

    expect(JSON.parse(result.text)).toEqual({ verdict: 'APPROVE', flowContradictionDetected: false })
  })
})

describe('GeminiProvider two-tier routing and Gemini 3 thinkingConfig', () => {
  const savedEnv = {
    AI_MODEL: process.env.AI_MODEL,
    AI_MODEL_FAST: process.env.AI_MODEL_FAST,
    AI_MODEL_JUDGE: process.env.AI_MODEL_JUDGE,
    AI_THINKING_FAST: process.env.AI_THINKING_FAST,
    AI_THINKING_JUDGE: process.env.AI_THINKING_JUDGE,
  }

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })

  it("resolves tier 'fast' to AI_MODEL_FAST with MINIMAL thinkingConfig on Gemini 3", async () => {
    process.env.AI_MODEL_FAST = 'gemini-3.5-flash-lite'
    process.env.AI_MODEL_JUDGE = 'gemini-3.8-flash'

    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        functionCalls: undefined,
        text: '{"bias":"BULLISH"}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL], { tier: 'fast' })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemini-3.5-flash-lite',
        config: expect.objectContaining({
          thinkingConfig: { thinkingLevel: 'MINIMAL' },
        }),
      })
    )
    expect(result.model).toBe('gemini-3.5-flash-lite')
  })

  it("resolves tier 'judge' to AI_MODEL_JUDGE with LOW thinkingConfig on Gemini 3", async () => {
    process.env.AI_MODEL_FAST = 'gemini-3.5-flash-lite'
    process.env.AI_MODEL_JUDGE = 'gemini-3.8-flash'

    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        functionCalls: undefined,
        text: '{"decision":"NO_TRADE"}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL], { tier: 'judge' })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemini-3.8-flash',
        config: expect.objectContaining({
          thinkingConfig: { thinkingLevel: 'LOW' },
        }),
      })
    )
    expect(result.model).toBe('gemini-3.8-flash')
  })

  it('maps Gemini 2.5 models to thinkingBudget=0 when thinking is off/minimal/unset', async () => {
    process.env.AI_MODEL_FAST = 'gemini-2.5-flash-lite'
    process.env.AI_THINKING_FAST = 'minimal'

    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        text: '{"ok":true}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    const text = await provider.chat(BASE_MESSAGES, { tier: 'fast' })

    expect(JSON.parse(text)).toEqual({ ok: true })
    const config = create.mock.calls[0]?.[0]?.config
    expect(config.thinkingConfig).toEqual({ thinkingBudget: 0 })
    expect(config.thinkingConfig).not.toHaveProperty('thinkingLevel')
  })

  it("maps Gemini 2.5 judge tier with AI_THINKING_JUDGE='low' to thinkingBudget=512", async () => {
    process.env.AI_MODEL_JUDGE = 'gemini-2.5-flash-lite'
    process.env.AI_THINKING_JUDGE = 'low'

    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        functionCalls: undefined,
        text: '{"decision":"NO_TRADE"}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL], { tier: 'judge' })

    const config = create.mock.calls[0]?.[0]?.config
    expect(config.thinkingConfig).toEqual({ thinkingBudget: 512 })
    expect(config.thinkingConfig).not.toHaveProperty('thinkingLevel')
  })

  it("omits thinkingConfig for Gemini 3 when AI_THINKING_JUDGE='off'", async () => {
    process.env.AI_MODEL_JUDGE = 'gemini-3.8-flash'
    process.env.AI_THINKING_JUDGE = 'off'

    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        functionCalls: undefined,
        text: '{"decision":"BUY"}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL], { tier: 'judge' })

    const config = create.mock.calls[0]?.[0]?.config
    expect(config).not.toHaveProperty('thinkingConfig')
  })

  it('omits thinkingConfig for non-2.5/non-3 models such as gemini-2.0-flash', async () => {
    process.env.AI_MODEL_FAST = 'gemini-2.0-flash'
    process.env.AI_THINKING_FAST = 'low'

    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        text: '{"ok":true}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    await provider.chat(BASE_MESSAGES, { tier: 'fast' })

    const config = create.mock.calls[0]?.[0]?.config
    expect(config).not.toHaveProperty('thinkingConfig')
  })

  it('filters out thought=true parts when extracting JSON response text', async () => {
    process.env.AI_MODEL_FAST = 'gemini-3.8-flash'

    const create = vi.fn().mockReturnValue({
      sendMessage: vi.fn().mockResolvedValue({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: 'Internal reasoning: considering bullish trap...' },
                { text: '{"verdict":"APPROVE","confidence":82}' },
              ],
            },
          },
        ],
        functionCalls: undefined,
        text: 'Internal reasoning: considering bullish trap...{"verdict":"APPROVE","confidence":82}',
      }),
    })

    const provider = new GeminiProvider({ chats: { create } } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL], { tier: 'judge' })

    expect(result.text).toBe('{"verdict":"APPROVE","confidence":82}')
    expect(JSON.parse(result.text)).toEqual({ verdict: 'APPROVE', confidence: 82 })
  })
})
