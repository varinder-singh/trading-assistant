/**
 * Rounds a finite numeric value cleanly to the specified decimal precision.
 */
export function roundTo(value: number, decimals: number = 2): number {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/**
 * Clamps a numeric value inside inclusive lower and upper bounds.
 */
export function clampValue(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * Computes percentage return relative to a positive reference price.
 */
export function computePctChange(currentPrice: number, referencePrice: number): number {
  if (referencePrice <= 0 || !Number.isFinite(currentPrice)) return 0
  return roundTo(((currentPrice - referencePrice) / referencePrice) * 100, 2)
}

/**
 * Computes the arithmetic mean of a non-empty numeric series.
 */
export function computeMean(values: readonly number[]): number {
  const finite = values.filter((v) => Number.isFinite(v))
  if (finite.length === 0) return 0
  const total = finite.reduce((sum, val) => sum + val, 0)
  return roundTo(total / finite.length, 4)
}

/**
 * Computes a symmetric trimmed mean to prevent single outlier trades from skewing calibration.
 */
export function computeTrimmedMean(values: readonly number[], trimFraction: number = 0.1): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (sorted.length === 0) return 0

  const trimCount = Math.floor(sorted.length * clampValue(trimFraction, 0, 0.25))
  const sliced = sorted.length > trimCount * 2 ? sorted.slice(trimCount, sorted.length - trimCount) : sorted
  return computeMean(sliced)
}

/**
 * Computes sample standard deviation around the mean for stability diagnostics.
 */
export function computeStdDev(values: readonly number[]): number {
  const finite = values.filter((v) => Number.isFinite(v))
  if (finite.length < 2) return 0

  const mean = finite.reduce((sum, val) => sum + val, 0) / finite.length
  const variance = finite.reduce((sum, val) => sum + (val - mean) ** 2, 0) / (finite.length - 1)
  return roundTo(Math.sqrt(variance), 4)
}

/**
 * Resolves the current calendar trading date formatted in IST (YYYY-MM-DD).
 */
export function resolveIstDateString(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date)
}

/**
 * Converts an IST trading date string into inclusive UTC ISO bounds covering the full IST day.
 */
export function resolveIstDayUtcBounds(tradingDate: string): { fromIso: string; toIso: string } {
  const start = new Date(`${tradingDate}T00:00:00.000+05:30`)
  const end = new Date(`${tradingDate}T23:59:59.999+05:30`)
  return { fromIso: start.toISOString(), toIso: end.toISOString() }
}

/**
 * Converts an IST date string + HH:MM:SS clock time into epoch milliseconds.
 */
export function parseIstTimestampMs(tradingDate: string, clockTime: string): number {
  return new Date(`${tradingDate}T${clockTime}+05:30`).getTime()
}

/**
 * Resolves the minute of day (0..1439) in Asia/Kolkata timezone for a given epoch timestamp.
 */
export function resolveIstMinuteOfDay(epochMs: number): number {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(epochMs))
  const [hourStr, minuteStr] = clock.split(':')
  const hour = Number(hourStr ?? 0) % 24
  const minute = Number(minuteStr ?? 0)
  return hour * 60 + minute
}
