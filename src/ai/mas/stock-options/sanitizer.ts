import type { AISuccessResponse } from '../../types.js'
import type { StockOptionsBlackboard } from './types.js'

function forceAbstain(result: AISuccessResponse, reasonNote: string): AISuccessResponse {
  result.decision = 'NO_TRADE'
  result.optionAction = 'NONE'
  result.action = 'NONE'
  result.strike = null
  result.instrument = 'OPTIONS'
  result.assetClass = 'STOCK_OPTION'
  if (!result.reason.includes(reasonNote)) {
    result.reason = `${result.reason} [${reasonNote}]`.trim()
  }
  return result
}

function sanitizeStopLoss(
  result: AISuccessResponse,
  spotPrice: number,
  isPut: boolean,
  minSlPct: number,
  maxSlPct: number
): void {
  const sl = result.stopLoss
  const isWrongSide = isPut ? sl <= spotPrice : sl >= spotPrice
  const distPct = spotPrice > 0 ? Math.abs(sl - spotPrice) / spotPrice : 0
  if (!sl || Number.isNaN(sl) || isWrongSide || distPct < minSlPct || distPct > maxSlPct) {
    const safePct = Math.min(Math.max(0.01, minSlPct), maxSlPct)
    result.stopLoss = Number((isPut ? spotPrice * (1 + safePct) : spotPrice * (1 - safePct)).toFixed(2))
  }
}

function sanitizeTargets(result: AISuccessResponse, spotPrice: number, isPut: boolean, maxTargetPct: number): void {
  const rawTargets = Array.isArray(result.targets) ? result.targets : []
  const valid = rawTargets.filter((target) => {
    if (!target || Number.isNaN(target)) return false
    const isRightSide = isPut ? target < spotPrice : target > spotPrice
    const withinMax = Math.abs(target - spotPrice) / spotPrice <= maxTargetPct
    return isRightSide && withinMax
  })

  if (valid.length === 0) {
    const fallbackPct = Math.min(0.02, maxTargetPct)
    result.targets = [Number((isPut ? spotPrice * (1 - fallbackPct) : spotPrice * (1 + fallbackPct)).toFixed(2))]
    return
  }

  result.targets = [...valid].sort((a, b) => (isPut ? b - a : a - b))
}

/**
 * Normalizes and validates raw Stock F&O Option Judge outputs, rejecting cash equity actions
 * (`BUY_EQUITY`/`SELL_EQUITY`), enforcing valid strikes, and clamping spot SL/target bounds.
 */
export function sanitizeStockOptionsDecision(
  raw: AISuccessResponse,
  blackboard: StockOptionsBlackboard
): AISuccessResponse {
  const result: AISuccessResponse = { ...raw }
  result.instrument = 'OPTIONS'
  result.assetClass = 'STOCK_OPTION'

  if ((result.optionAction as string) === 'BUY_EQUITY' || (result.optionAction as string) === 'SELL_EQUITY') {
    return forceAbstain(result, 'SANITIZER_VETO: Cash equity actions prohibited inside Stock Options MAS')
  }

  // Buying a PE contract represents an option BUY order on the Put leg
  if (
    (result.decision as string) === 'SELL' &&
    (result.optionAction === 'BUY_PE' || result.optionAction === 'BUY_CE')
  ) {
    result.decision = 'BUY'
  }

  if (result.decision !== 'BUY') {
    result.decision = 'NO_TRADE'
    result.optionAction = 'NONE'
    result.action = 'NONE'
    result.strike = null
    return result
  }

  if (result.optionAction !== 'BUY_CE' && result.optionAction !== 'BUY_PE') {
    return forceAbstain(result, `SANITIZER_VETO: Invalid stock option action "${result.optionAction}"`)
  }

  if (!blackboard.preFlightGates.allowedActions.includes(result.optionAction)) {
    return forceAbstain(result, `SANITIZER_VETO: ${result.optionAction} blocked by Stock Options pre-flight gates`)
  }

  if (!result.strike || result.strike <= 0 || Number.isNaN(result.strike)) {
    if (blackboard.chainSlice.atmStrike > 0) {
      result.strike = blackboard.chainSlice.atmStrike
    } else {
      return forceAbstain(result, 'SANITIZER_VETO: Missing valid strike for Stock Option order')
    }
  }

  result.confidence = Math.min(Math.max(Number(result.confidence || 0), 0), 100)
  result.action = result.optionAction

  const spotPrice = result.entry || blackboard.structureSlice.tf15m.price || 0
  if (spotPrice <= 0) return forceAbstain(result, 'SANITIZER_VETO: Missing underlying spot price')
  if (!result.entry || result.entry <= 0) result.entry = spotPrice

  const isPut = result.optionAction === 'BUY_PE'
  const bounds =
    blackboard.structureSlice.mode === 'swing' ? blackboard.policy.swingBounds : blackboard.policy.intradayBounds
  sanitizeStopLoss(result, spotPrice, isPut, bounds.minSlPct, bounds.maxSlPct)
  sanitizeTargets(result, spotPrice, isPut, bounds.maxTargetPct)
  return result
}
