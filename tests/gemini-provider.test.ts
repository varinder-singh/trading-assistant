import { describe, it, expect, vi } from 'vitest'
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
    const getGenerativeModel = vi.fn().mockReturnValue({
      startChat: vi.fn().mockReturnValue({
        sendMessage: vi.fn().mockResolvedValue({
          response: {
            functionCalls: () => undefined,
            text: () => '{"bias":"NEUTRAL"}',
          },
        }),
      }),
    })

    const provider = new GeminiProvider({ getGenerativeModel } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL, PARAM_TOOL])

    expect(result.text).toBe('{"bias":"NEUTRAL"}')
    const declared = getGenerativeModel.mock.calls[0]?.[0]?.tools?.[0]?.functionDeclarations
    expect(declared).toHaveLength(2)
    expect(declared[0]).toEqual({ name: 'inspectGtiComponents', description: 'Returns GTI components.' })
    expect(declared[0]).not.toHaveProperty('parameters')
    expect(declared[1]).toHaveProperty('parameters.properties.limit')
  })

  it('synthesizes final JSON without tools when maxToolRoundtrips ends on a pending function call with empty text', async () => {
    const sendMessageWithTools = vi
      .fn()
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [{ name: 'inspectGtiComponents', args: {} }],
          text: () => '',
        },
      })
      .mockResolvedValueOnce({
        response: {
          functionCalls: () => [{ name: 'inspectGtiComponents', args: {} }],
          text: () => '',
        },
      })

    const sendMessageJsonOnly = vi.fn().mockResolvedValue({
      response: {
        text: () => '{"bias":"NEUTRAL","confidence":55,"vixRegime":"CALM"}',
      },
    })

    const startChatJsonOnly = vi.fn().mockReturnValue({ sendMessage: sendMessageJsonOnly })
    const getGenerativeModel = vi.fn((params: any) =>
      params.tools
        ? { startChat: vi.fn().mockReturnValue({ sendMessage: sendMessageWithTools }) }
        : { startChat: startChatJsonOnly }
    )

    const provider = new GeminiProvider({ getGenerativeModel } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL], { maxToolRoundtrips: 1 })

    expect(result.toolCalls).toHaveLength(1)
    expect(JSON.parse(result.text)).toEqual({ bias: 'NEUTRAL', confidence: 55, vixRegime: 'CALM' })
    expect(startChatJsonOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        generationConfig: expect.objectContaining({ responseMimeType: 'application/json' }),
      })
    )
    expect(sendMessageJsonOnly.mock.calls[0]?.[0]).toContain('inspectGtiComponents')
  })

  it('synthesizes final JSON without tools when Gemini returns empty text with MALFORMED_FUNCTION_CALL', async () => {
    const sendMessageWithTools = vi.fn().mockResolvedValue({
      response: {
        functionCalls: () => undefined,
        candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }],
        text: () => '',
      },
    })

    const sendMessageJsonOnly = vi.fn().mockResolvedValue({
      response: {
        text: () => '{"verdict":"HARD_VETO","flowContradictionDetected":true}',
      },
    })

    const getGenerativeModel = vi.fn((params: any) =>
      params.tools
        ? { startChat: vi.fn().mockReturnValue({ sendMessage: sendMessageWithTools }) }
        : { startChat: vi.fn().mockReturnValue({ sendMessage: sendMessageJsonOnly }) }
    )

    const provider = new GeminiProvider({ getGenerativeModel } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL])

    expect(result.toolCalls).toHaveLength(0)
    expect(JSON.parse(result.text)).toEqual({ verdict: 'HARD_VETO', flowContradictionDetected: true })
  })

  it('synthesizes final JSON without tools when tool-mode model returns conversational prose instead of JSON', async () => {
    const sendMessageWithTools = vi.fn().mockResolvedValue({
      response: {
        functionCalls: () => undefined,
        candidates: [{ finishReason: 'STOP' }],
        text: () =>
          'I need more information to perform the adversarial pre-mortem. Please provide optionType and strike.',
      },
    })

    const sendMessageJsonOnly = vi.fn().mockResolvedValue({
      response: {
        text: () => '{"verdict":"APPROVE","flowContradictionDetected":false}',
      },
    })

    const getGenerativeModel = vi.fn((params: any) =>
      params.tools
        ? { startChat: vi.fn().mockReturnValue({ sendMessage: sendMessageWithTools }) }
        : { startChat: vi.fn().mockReturnValue({ sendMessage: sendMessageJsonOnly }) }
    )

    const provider = new GeminiProvider({ getGenerativeModel } as any)
    const result = await provider.chatWithTools(BASE_MESSAGES, [ZERO_ARG_TOOL])

    expect(JSON.parse(result.text)).toEqual({ verdict: 'APPROVE', flowContradictionDetected: false })
  })
})
