const MS_PER_DAY = 86_400_000
const IST_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' })
const IST_TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export const ENTRY_STRUCTURE_THRESHOLDS = Object.freeze({
  promptMinBarrierPct: 0.0035,
  preflightMinBarrierPct: 0.0025,
  highRangeChaseMin: 0.9,
  lowRangeChaseMax: 0.1,
  vwapExtensionAtrMax: 1.8,
})

export interface EntryStructureAuditInput {
  readonly price: number
  readonly support: number
  readonly resistance: number
  readonly vwap: number
  readonly atr14: number
  readonly dayHigh: number
  readonly dayLow: number
}

export interface EntryStructureAuditResult {
  readonly resistanceGapPct: number | null
  readonly supportGapPct: number | null
  readonly dayRangePosition: number | null
  readonly vwapExtensionAtr: number | null
  readonly isExtendedAtDayHigh: boolean
  readonly isExtendedAtDayLow: boolean
}

function roundRatio(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

function computeDistancePct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null
  }
  return roundRatio(numerator / denominator, 6)
}

function computeDayRangePosition(price: number, dayHigh: number, dayLow: number): number | null {
  const span = dayHigh - dayLow
  if (!Number.isFinite(price) || !Number.isFinite(span) || span <= 0) {
    return null
  }
  const clamped = Math.min(1, Math.max(0, (price - dayLow) / span))
  return roundRatio(clamped, 4)
}

function computeVwapExtensionAtr(price: number, vwap: number, atr14: number): number | null {
  if (!Number.isFinite(price) || !Number.isFinite(vwap) || !Number.isFinite(atr14) || vwap <= 0 || atr14 <= 0) {
    return null
  }
  return roundRatio((price - vwap) / atr14, 3)
}

/**
 * Evaluates structural proximity to intraday S/R barriers and Day-0 VWAP/range exhaustion.
 */
export function auditEntryStructureProximity(input: EntryStructureAuditInput): EntryStructureAuditResult {
  const resistanceGapPct = input.resistance > 0 ? computeDistancePct(input.resistance - input.price, input.price) : null
  const supportGapPct = input.support > 0 ? computeDistancePct(input.price - input.support, input.price) : null
  const dayRangePosition = computeDayRangePosition(input.price, input.dayHigh, input.dayLow)
  const vwapExtensionAtr = computeVwapExtensionAtr(input.price, input.vwap, input.atr14)

  const isExtendedAtDayHigh =
    dayRangePosition !== null &&
    vwapExtensionAtr !== null &&
    dayRangePosition >= ENTRY_STRUCTURE_THRESHOLDS.highRangeChaseMin &&
    vwapExtensionAtr >= ENTRY_STRUCTURE_THRESHOLDS.vwapExtensionAtrMax
  const isExtendedAtDayLow =
    dayRangePosition !== null &&
    vwapExtensionAtr !== null &&
    dayRangePosition <= ENTRY_STRUCTURE_THRESHOLDS.lowRangeChaseMax &&
    vwapExtensionAtr <= -ENTRY_STRUCTURE_THRESHOLDS.vwapExtensionAtrMax

  return {
    resistanceGapPct,
    supportGapPct,
    dayRangePosition,
    vwapExtensionAtr,
    isExtendedAtDayHigh,
    isExtendedAtDayLow,
  }
}

export function isTrappedUnderResistance(
  audit: EntryStructureAuditResult,
  minBarrierPct = ENTRY_STRUCTURE_THRESHOLDS.preflightMinBarrierPct
): boolean {
  if (audit.resistanceGapPct !== null && audit.resistanceGapPct >= 0 && audit.resistanceGapPct < minBarrierPct) {
    return true
  }
  return audit.isExtendedAtDayHigh
}

export function isTrappedAboveSupport(
  audit: EntryStructureAuditResult,
  minBarrierPct = ENTRY_STRUCTURE_THRESHOLDS.preflightMinBarrierPct
): boolean {
  if (audit.supportGapPct !== null && audit.supportGapPct >= 0 && audit.supportGapPct < minBarrierPct) {
    return true
  }
  return audit.isExtendedAtDayLow
}

export function resolveIstMinuteOfDay(timestamp: Date | string | number = new Date()): number | null {
  const parsed = timestamp instanceof Date ? timestamp : new Date(timestamp)
  if (Number.isNaN(parsed.getTime())) {
    return null
  }
  const parts = IST_TIME_FORMAT.formatToParts(parsed)
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 'NaN')
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 'NaN')
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
    return null
  }
  return (hour % 24) * 60 + minute
}

export function parseSessionMinuteOfDay(timeOrTimestamp?: string | Date | number): number | null {
  if (timeOrTimestamp === undefined || timeOrTimestamp === null || timeOrTimestamp === '') {
    return null
  }
  if (typeof timeOrTimestamp === 'string') {
    const match = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*$/.exec(timeOrTimestamp)
    if (match) {
      return Number(match[1]) * 60 + Number(match[2])
    }
  }
  return resolveIstMinuteOfDay(timeOrTimestamp)
}

function toIstEpochDay(timestamp: Date | string | number): number | null {
  const parsed = timestamp instanceof Date ? timestamp : new Date(timestamp)
  if (Number.isNaN(parsed.getTime())) {
    return null
  }
  const [year, month, day] = IST_DATE_FORMAT.format(parsed).split('-').map(Number)
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day)
  ) {
    return null
  }
  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_DAY)
}

/**
 * Counts elapsed Monday-Friday NSE session days between entry and current IST dates.
 */
export function countElapsedNseTradingDays(
  entryTime: Date | string | number,
  now: Date | string | number = new Date()
): number {
  const entryEpochDay = toIstEpochDay(entryTime)
  const nowEpochDay = toIstEpochDay(now)
  if (entryEpochDay === null || nowEpochDay === null || nowEpochDay <= entryEpochDay) {
    return 0
  }
  const totalCalendarDays = nowEpochDay - entryEpochDay
  const fullWeeks = Math.floor(totalCalendarDays / 7)
  const remainderDays = totalCalendarDays % 7
  const extraWeekdays = Array.from(
    { length: remainderDays },
    (_, offset) => entryEpochDay + fullWeeks * 7 + offset + 1
  ).filter((epochDay) => {
    const dow = new Date(epochDay * MS_PER_DAY).getUTCDay()
    return dow !== 0 && dow !== 6
  }).length
  return fullWeeks * 5 + extraWeekdays
}
