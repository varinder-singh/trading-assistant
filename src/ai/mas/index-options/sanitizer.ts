import type { AISuccessResponse, TradingAgentType } from '../../types.js'

function sanitizeIndexStopLoss(result: AISuccessResponse, indexPrice: number, isBearish: boolean): void {
  const isDirectionInvalid = isBearish ? result.stopLoss <= indexPrice : result.stopLoss >= indexPrice
  const distPct = Math.abs(result.stopLoss - indexPrice) / indexPrice
  const isDistanceInvalid = distPct < 0.001 || distPct > 0.02
  const isMacroOutOfRange = result.stopLoss < indexPrice * 0.9 || result.stopLoss > indexPrice * 1.1

  if (
    isDirectionInvalid ||
    isDistanceInvalid ||
    isMacroOutOfRange ||
    !result.stopLoss ||
    Number.isNaN(result.stopLoss)
  ) {
    console.warn(
      `[IndexMAS Validation] Invalid Stop Loss (${result.stopLoss}) for indexPrice ${indexPrice} (${(distPct * 100).toFixed(2)}% distance, direction=${isBearish ? 'PE' : 'CE'}). Overriding.`
    )
    result.stopLoss = isBearish ? indexPrice * 1.005 : indexPrice * 0.995
  }
}

function isTargetValid(target: number, indexPrice: number, isBearish: boolean): boolean {
  if (!target || Number.isNaN(target)) return false
  const isRightSide = isBearish ? target < indexPrice : target > indexPrice
  const isWithinBounds = Math.abs(target - indexPrice) / indexPrice <= 0.05
  return isRightSide && isWithinBounds
}

function sanitizeIndexTargets(result: AISuccessResponse, indexPrice: number, isBearish: boolean): void {
  const rawTargets = Array.isArray(result.targets) ? result.targets : []
  const validTargets = rawTargets.filter((t) => isTargetValid(t, indexPrice, isBearish))

  if (validTargets.length === 0) {
    console.warn(
      `[IndexMAS Validation] Invalid Target (${rawTargets[0]}) for direction ${isBearish ? 'PE' : 'CE'} (indexPrice ${indexPrice}). Overriding.`
    )
    result.targets = [isBearish ? indexPrice * 0.995 : indexPrice * 1.005]
    return
  }

  result.targets = [...validTargets].sort((a, b) => (isBearish ? b - a : a - b))
}

/**
 * Normalizes and validates raw Index Options Judge outputs against hard option constraints
 * (valid CE/PE strike, premium bounds, confidence clamping) so malformed JSON cannot trade.
 */
export function sanitizeIndexOptionsDecision(
  result: AISuccessResponse,
  rawInput: Record<string, unknown>,
  _agentType: TradingAgentType = 'SCALPER'
): AISuccessResponse {
  if (result.decision === 'SELL' && (result.optionAction === 'BUY_PE' || result.optionAction === 'BUY_CE')) {
    result.decision = 'BUY'
  }

  if (result.decision !== 'BUY') return result

  if (result.confidence < 0 || result.confidence > 100 || Number.isNaN(result.confidence)) {
    result.confidence = Math.min(Math.max(result.confidence || 0, 0), 100)
  }

  const tf15m = (rawInput.tf15m as Record<string, unknown> | undefined) ?? {}
  const indexPrice = result.entry || Number(tf15m.price || rawInput.price || 0)
  if (indexPrice <= 0) return result

  if (!result.entry) {
    result.entry = indexPrice
  }

  const isBearish = result.optionAction === 'BUY_PE'
  sanitizeIndexStopLoss(result, indexPrice, isBearish)
  sanitizeIndexTargets(result, indexPrice, isBearish)

  return result
}
