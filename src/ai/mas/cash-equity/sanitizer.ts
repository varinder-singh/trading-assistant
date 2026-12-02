import type { AISuccessResponse } from '../../types.js'

function sanitizeEquityStopLoss(result: AISuccessResponse, stockPrice: number, isShort: boolean): void {
  const isDirectionInvalid = isShort ? result.stopLoss <= stockPrice : result.stopLoss >= stockPrice
  const distPct = Math.abs(result.stopLoss - stockPrice) / stockPrice
  const isDistanceInvalid = distPct < 0.004 || distPct > 0.035
  const isOutOfRange = result.stopLoss < stockPrice * 0.85 || result.stopLoss > stockPrice * 1.15

  if (isDirectionInvalid || isDistanceInvalid || isOutOfRange || !result.stopLoss || Number.isNaN(result.stopLoss)) {
    result.stopLoss = Number((isShort ? stockPrice * 1.015 : stockPrice * 0.985).toFixed(2))
  }
}

function isTargetValid(target: number, stockPrice: number, isShort: boolean, maxTargetPct: number): boolean {
  if (!target || Number.isNaN(target)) return false
  const isRightSide = isShort ? target < stockPrice : target > stockPrice
  const isWithinBounds = Math.abs(target - stockPrice) / stockPrice <= maxTargetPct
  return isRightSide && isWithinBounds
}

function sanitizeEquityTargets(
  result: AISuccessResponse,
  stockPrice: number,
  isShort: boolean,
  maxTargetPct: number
): void {
  const rawTargets = Array.isArray(result.targets) ? result.targets : []
  const validTargets = rawTargets.filter((t) => isTargetValid(t, stockPrice, isShort, maxTargetPct))

  if (validTargets.length === 0) {
    result.targets = [
      Number((isShort ? stockPrice * 0.985 : stockPrice * 1.015).toFixed(2)),
      Number((isShort ? stockPrice * 0.975 : stockPrice * 1.025).toFixed(2)),
    ]
    return
  }

  result.targets = [...validTargets].sort((a, b) => (isShort ? b - a : a - b))
}

/**
 * Sanitizes raw Cash Equity Judge outputs against spot-equity constraints (BUY/SELL/HOLD,
 * shortability enforcement, valid SL/target geometry) while stripping option-only artifacts.
 */
export function sanitizeCashEquityDecision(
  result: AISuccessResponse,
  rawInput: Record<string, unknown>,
  mode: string = 'intraday'
): AISuccessResponse {
  result.instrument = 'EQUITY'
  result.assetClass = 'EQUITY'
  result.strike = null

  if (result.decision === 'NO_TRADE' || result.decision === 'HOLD' || result.optionAction === 'NONE') {
    result.decision = 'NO_TRADE'
    result.optionAction = 'NONE'
    result.action = 'NONE'
    return result
  }

  const isShort = result.decision === 'SELL' || result.optionAction === 'SELL_EQUITY'
  result.decision = isShort ? 'SELL' : 'BUY'
  result.optionAction = isShort ? 'SELL_EQUITY' : 'BUY_EQUITY'
  result.action = result.optionAction

  if (result.confidence < 0 || result.confidence > 100 || Number.isNaN(result.confidence)) {
    result.confidence = Math.min(Math.max(result.confidence || 0, 0), 100)
  }

  const tf15m = (rawInput.tf15m as Record<string, unknown> | undefined) ?? {}
  const stockPrice = result.entry || Number(tf15m.price || rawInput.price || 0)
  if (stockPrice <= 0) return result

  if (!result.entry) {
    result.entry = stockPrice
  }

  const maxTargetPct = mode === 'swing' ? 0.12 : 0.05
  sanitizeEquityStopLoss(result, stockPrice, isShort)
  sanitizeEquityTargets(result, stockPrice, isShort, maxTargetPct)

  return result
}
