/**
 * Expiry-aware risk profiles for long option positions (Deep Fix 5).
 *
 * Gamma and theta behave very differently on expiry day than earlier in the week,
 * so profit-protection and max-loss rules must tighten as expiry approaches.
 */

export type ExpiryBucket = 'ZERO_DTE' | 'NEAR_DTE' | 'FAR_DTE'

export type ExpiryRiskProfile = {
  bucket: ExpiryBucket
  /** Peak gain (fraction of entry) required before the retract guard arms */
  retractActivationPct: number
  /** Exit when price falls this fraction below the peak */
  maxDropFromPeakPct: number
  /** Exit when this fraction of the peak gain has been given back */
  maxLostGainRatio: number
  /** Maximum premium loss (fraction of entry) tolerated before a hard stop */
  maxPremiumRiskPct: number
}

const PROFILES: Record<ExpiryBucket, ExpiryRiskProfile> = {
  ZERO_DTE: {
    bucket: 'ZERO_DTE',
    retractActivationPct: 0.1,
    maxDropFromPeakPct: 0.08,
    maxLostGainRatio: 0.25,
    maxPremiumRiskPct: 0.2,
  },
  NEAR_DTE: {
    bucket: 'NEAR_DTE',
    retractActivationPct: 0.12,
    maxDropFromPeakPct: 0.12,
    maxLostGainRatio: 0.35,
    maxPremiumRiskPct: 0.3,
  },
  FAR_DTE: {
    bucket: 'FAR_DTE',
    retractActivationPct: 0.2,
    maxDropFromPeakPct: 0.15,
    maxLostGainRatio: 0.4,
    maxPremiumRiskPct: 0.5,
  },
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

function toIstDateKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date)
}

/**
 * Calendar trading days to expiry measured in IST (0 on expiry day, 1 the day before, ...).
 * Wall-clock hours are deliberately ignored: an expiry stamped at midnight would otherwise
 * classify the day before expiry as 0DTE.
 */
export function getCalendarDaysToExpiry(expiry: Date | string | undefined, now: Date = new Date()): number | undefined {
  if (!expiry) return undefined

  const expiryDate = new Date(expiry)
  if (Number.isNaN(expiryDate.getTime())) return undefined

  const diffMs = Date.parse(toIstDateKey(expiryDate)) - Date.parse(toIstDateKey(now))
  return Math.max(0, Math.round(diffMs / MS_PER_DAY))
}

/** Unknown expiry falls back to the NEAR_DTE profile (the historical default behaviour). */
export function getExpiryRiskProfile(daysToExpiry: number | undefined): ExpiryRiskProfile {
  if (daysToExpiry === undefined) return PROFILES.NEAR_DTE
  if (daysToExpiry < 1) return PROFILES.ZERO_DTE
  return daysToExpiry <= 2 ? PROFILES.NEAR_DTE : PROFILES.FAR_DTE
}

const RETRACT_EPSILON = 1e-6

export function isRetractGuardTriggered(
  entryPrice: number,
  peakPrice: number,
  price: number,
  profile: ExpiryRiskProfile
): boolean {
  const peakGain = peakPrice - entryPrice
  const peakGainPct = entryPrice > 0 ? peakGain / entryPrice : 0
  if (entryPrice <= 0 || peakGainPct + RETRACT_EPSILON < profile.retractActivationPct || price >= peakPrice) {
    return false
  }

  const dropFromPeakPct = (peakPrice - price) / peakPrice
  const lostGainRatio = (peakPrice - price) / peakGain
  const dropTriggered = dropFromPeakPct + RETRACT_EPSILON >= profile.maxDropFromPeakPct
  const lostGainTriggered = lostGainRatio + RETRACT_EPSILON >= profile.maxLostGainRatio

  if (profile.bucket !== 'ZERO_DTE' && peakGainPct + RETRACT_EPSILON < 0.2) {
    return dropTriggered && lostGainTriggered
  }

  return dropTriggered || lostGainTriggered
}

/**
 * Hard cap on stock-option premium loss (18%) to stop monthly-DTE tail losses while preserving 16m impulse velocity.
 */
export const STOCK_OPTION_MAX_PREMIUM_RISK_PCT = 0.18

/**
 * Resolves the effective max premium risk fraction per asset class, capping Stock Options
 * at 18% instead of inheriting FAR_DTE's 50% index stop-loss allowance.
 */
export function getAssetMaxPremiumRiskPct(
  assetClass: 'EQUITY' | 'STOCK_OPTION' | 'INDEX_OPTION' | string | undefined,
  profile: ExpiryRiskProfile,
  agentType: string = 'SCALPER'
): number {
  if (assetClass === 'STOCK_OPTION') {
    const envVal = process.env.STOCK_OPTION_RISK_PCT
    const configured = envVal !== undefined ? Number(envVal) : STOCK_OPTION_MAX_PREMIUM_RISK_PCT
    const safePct = Number.isFinite(configured) && configured > 0 ? configured : STOCK_OPTION_MAX_PREMIUM_RISK_PCT
    return Math.min(safePct, profile.maxPremiumRiskPct)
  }
  return agentType === 'SCALPER' ? Math.min(0.2, profile.maxPremiumRiskPct) : profile.maxPremiumRiskPct
}

/** Lowest premium stop allowed for a long option, bounding worst-case loss per trade. */
export function getPremiumStopFloor(entryPrice: number, profile: ExpiryRiskProfile): number {
  return entryPrice * (1 - profile.maxPremiumRiskPct)
}

export type PeakRatchetTier = {
  /** Minimum peak gain (fraction of entry, e.g. 0.08 = +8%) required to activate this tier */
  minPeakGainPct: number
  /** Fraction of peak gain points locked above entry (e.g. 0.55 = entry + 55% of peak gain) */
  lockPeakGainRatio: number
}

/**
 * Declarative Peak Profit Ratchet tiers (ordered highest-to-lowest peak gain).
 * Easy to read and tune in one place alongside the Retract Guard profiles.
 */
export const PEAK_PROFIT_RATCHET_TIERS: readonly PeakRatchetTier[] = [
  { minPeakGainPct: 0.35, lockPeakGainRatio: 0.75 }, // +35%+ peak gain -> lock 75% of peak gain
  { minPeakGainPct: 0.2, lockPeakGainRatio: 0.65 }, // +20%+ peak gain -> lock 65% of peak gain
  { minPeakGainPct: 0.12, lockPeakGainRatio: 0.55 }, // +12%+ peak gain -> lock 55% of peak gain
  { minPeakGainPct: 0.08, lockPeakGainRatio: 0.35 }, // +8%+  peak gain -> lock 35% of peak gain
]

/**
 * Equity Profit Ratchet Tiers:
 * Calibrated specifically for unleveraged cash equities (SEBI 20% max daily price band, typical intraday impulse 0.5% - 2.5%).
 * Starts earlier (+0.5% / +0.8%) to lock in green profits on typical 1R moves (~₹1000-₹1500 on ₹1500 risk budget)
 * and prevent round-trips back to breakeven or loss.
 */
export const EQUITY_PROFIT_RATCHET_TIERS: readonly PeakRatchetTier[] = [
  { minPeakGainPct: 0.020, lockPeakGainRatio: 0.70 }, // +2.0%+ peak gain -> lock 70% of peak gain
  { minPeakGainPct: 0.012, lockPeakGainRatio: 0.55 }, // +1.2%+ peak gain -> lock 55% of peak gain
  { minPeakGainPct: 0.008, lockPeakGainRatio: 0.40 }, // +0.8%+ peak gain -> lock 40% of peak gain
  { minPeakGainPct: 0.005, lockPeakGainRatio: 0.20 }, // +0.5%+ peak gain -> lock 20% of peak gain (locks early green buffer)
  { minPeakGainPct: 0.0035, lockPeakGainRatio: 0.10 }, // +0.35%+ peak gain -> lock 10% early breakeven+ against round-trips
]

/**
 * Stock Option Profit Ratchet Tiers:
 * Calibrated specifically for F&O stock options which typically move 8% to 25% intraday.
 * Locks gains faster than index options to preserve profits on quick momentum spikes.
 */
export const STOCK_OPTION_PROFIT_RATCHET_TIERS: readonly PeakRatchetTier[] = [
  { minPeakGainPct: 0.20, lockPeakGainRatio: 0.80 }, // +20%+ peak gain -> lock 80% of peak gain
  { minPeakGainPct: 0.14, lockPeakGainRatio: 0.70 }, // +14%+ peak gain -> lock 70% of peak gain
  { minPeakGainPct: 0.09, lockPeakGainRatio: 0.55 }, // +9%+  peak gain -> lock 55% of peak gain
  { minPeakGainPct: 0.05, lockPeakGainRatio: 0.20 }, // +5%+  peak gain -> lock breakeven (+20% buffer)
]

/**
 * Computes the ratcheted stop-loss price from the matching PeakRatchetTier,
 * or undefined when the peak gain has not yet reached the lowest tier.
 */
export function getRatchetedStopLoss(
  entryPrice: number,
  peakPrice: number,
  tiers: readonly PeakRatchetTier[] = PEAK_PROFIT_RATCHET_TIERS
): { targetSl: number; peakGainPct: number; tier: PeakRatchetTier } | undefined {
  if (entryPrice <= 0 || peakPrice <= entryPrice) return undefined

  const peakGainPoints = peakPrice - entryPrice
  const peakGainPct = peakGainPoints / entryPrice
  const matchedTier = tiers.find((t) => peakGainPct >= t.minPeakGainPct)
  if (!matchedTier) return undefined

  const targetSl = Number((entryPrice + matchedTier.lockPeakGainRatio * peakGainPoints).toFixed(2))
  return { targetSl, peakGainPct, tier: matchedTier }
}

/**
 * Computes the ratcheted stop-loss price for a Short (SELL) position where profit increases as price falls,
 * locking a percentage of the downward gain below entryPrice.
 */
export function getShortRatchetedStopLoss(
  entryPrice: number,
  peakLowPrice: number,
  tiers: readonly PeakRatchetTier[] = EQUITY_PROFIT_RATCHET_TIERS
): { targetSl: number; peakGainPct: number; tier: PeakRatchetTier } | undefined {
  if (entryPrice <= 0 || peakLowPrice >= entryPrice) return undefined

  const peakGainPoints = entryPrice - peakLowPrice
  const peakGainPct = peakGainPoints / entryPrice
  const matchedTier = tiers.find((t) => peakGainPct >= t.minPeakGainPct)
  if (!matchedTier) return undefined

  const targetSl = Number((entryPrice - matchedTier.lockPeakGainRatio * peakGainPoints).toFixed(2))
  return { targetSl, peakGainPct, tier: matchedTier }
}

export type OptionType = 'CE' | 'PE'

export function getOptionType(symbol: string): OptionType | undefined {
  if (symbol.endsWith('CE')) return 'CE'
  return symbol.endsWith('PE') ? 'PE' : undefined
}

/** A long CE is invalidated when the index falls to its stop; a long PE when it rises to its stop. */
export function isIndexInvalidated(optionType: OptionType, indexPrice: number, invalidationLevel: number): boolean {
  return optionType === 'CE' ? indexPrice <= invalidationLevel : indexPrice >= invalidationLevel
}

/**
 * Accepts the index stop only when it sits on the protective side of the entry index price,
 * so a malformed AI level can never trigger an instant exit.
 */
export function resolveIndexInvalidation(
  optionType: OptionType | undefined,
  indexStop: number | undefined,
  entryIndexPrice: number | undefined
): number | undefined {
  if (!optionType || !indexStop || !entryIndexPrice) return undefined
  return isIndexInvalidated(optionType, entryIndexPrice, indexStop) ? undefined : indexStop
}
