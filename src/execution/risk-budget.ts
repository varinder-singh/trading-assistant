export type AssetCapitalClass = 'INDEX_OPTION' | 'EQUITY' | 'STOCK_OPTION'

/**
 * Raw profile fields governing user-allocated capital and maximum per-trade risk per asset class.
 * When per-trade risk is omitted (null/undefined), 100% of allocated class capital may be risked;
 * when both capital and risk are unset, no artificial hardcoded cap blocks the asset class.
 */
export interface UserCapitalProfile {
  readonly indexOptionsCapital?: string | number | null | undefined
  readonly equityCapital?: string | number | null | undefined
  readonly stockOptionsCapital?: string | number | null | undefined
  readonly indexOptionsRiskPerTrade?: string | number | null | undefined
  readonly equityRiskPerTrade?: string | number | null | undefined
  readonly stockOptionsRiskPerTrade?: string | number | null | undefined
}

export interface AssetRiskBudget {
  readonly assetClass: AssetCapitalClass
  readonly allocatedCapital: number | null
  readonly maxRiskPerTrade: number | null
  readonly isUncapped: boolean
}

/**
 * Parses positive finite numbers from DB strings, form payloads, or user settings.
 * Treats null, undefined, empty strings, NaN, and non-positive values as unset (null).
 */
export function parseOptionalPositiveNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return null
  return num
}

/**
 * Resolves live capital and per-trade loss budget for a single asset class from user settings:
 * - Explicit risk set -> min(explicitRisk, allocatedCapital) if capital is set, else explicitRisk.
 * - Explicit risk unset & allocatedCapital set -> 100% of allocatedCapital is at risk.
 * - Both unset -> uncapped (null), eliminating silent hardcoded caps like ₹2,000.
 */
export function resolveAssetRiskBudget(
  profile: UserCapitalProfile | null | undefined,
  assetClass: AssetCapitalClass
): AssetRiskBudget {
  const { rawCapital, rawRisk } = pickClassFields(profile, assetClass)
  const allocatedCapital = parseOptionalPositiveNumber(rawCapital)
  const explicitRisk = parseOptionalPositiveNumber(rawRisk)

  if (explicitRisk !== null) {
    const maxRiskPerTrade = allocatedCapital !== null ? Math.min(explicitRisk, allocatedCapital) : explicitRisk
    return { assetClass, allocatedCapital, maxRiskPerTrade, isUncapped: false }
  }

  if (allocatedCapital !== null) {
    return {
      assetClass,
      allocatedCapital,
      maxRiskPerTrade: allocatedCapital,
      isUncapped: false,
    }
  }

  return { assetClass, allocatedCapital: null, maxRiskPerTrade: null, isUncapped: true }
}

function pickClassFields(profile: UserCapitalProfile | null | undefined, assetClass: AssetCapitalClass) {
  if (!profile) return { rawCapital: null, rawRisk: null }
  if (assetClass === 'INDEX_OPTION') {
    return { rawCapital: profile.indexOptionsCapital, rawRisk: profile.indexOptionsRiskPerTrade }
  }
  if (assetClass === 'EQUITY') {
    return { rawCapital: profile.equityCapital, rawRisk: profile.equityRiskPerTrade }
  }
  return { rawCapital: profile.stockOptionsCapital, rawRisk: profile.stockOptionsRiskPerTrade }
}
