import "dotenv/config"
import type { Connect as KiteConnect } from "kiteconnect"
import type { Candle } from "../types/analysis.js"
import { kiteHistoricalCoordinator, resolveKiteCandleTtlMs } from "./kite-historical-cache.js"

const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * Formats a Date into Kite's expected IST timestamp string (`YYYY-MM-DD HH:mm:ss`).
 */
export function formatKiteIstTimestamp(date: Date): string {
  return new Intl.DateTimeFormat('en-ZA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(date)
    .replace(/\//g, '-')
    .replace(',', '')
}

function getYesterdayTradingDate(): string {
  const candidate = new Date(Date.now() - MS_PER_DAY)
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(candidate)
  const offsetDays = weekday === 'Sun' ? 2 : weekday === 'Sat' ? 1 : 0
  const tradingDay = new Date(candidate.getTime() - offsetDays * MS_PER_DAY)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(tradingDay)
}

/**
 * Fetches the closing Open Interest for the previous trading day.
 */
export async function getYesterdayClosingOI(kc: KiteConnect, tokens: number[]): Promise<Map<number, number>> {
  const dateStr = getYesterdayTradingDate()
  const from = `${dateStr} 09:15:00`
  const to = `${dateStr} 15:30:00`

  console.log(`[Historical] Fetching baseline OI for ${tokens.length} tokens for ${dateStr}...`)

  // Kite allows 3 requests per second for historical data, so we fetch sequentially
  return tokens.reduce(async (accPromise, token) => {
    const acc = await accPromise
    try {
      const data = await kiteHistoricalCoordinator.schedule(() =>
        kc.getHistoricalData(token.toString(), "day", from, to, false, true)
      )
      const lastCandle = data && data.length > 0 ? data[data.length - 1] : undefined
      if (lastCandle && lastCandle.oi !== undefined) {
        acc.set(token, lastCandle.oi)
      }
    } catch (err) {
      console.error(`[Historical] Failed to fetch OI for token ${token}:`, err)
    }
    return acc
  }, Promise.resolve(new Map<number, number>()))
}

/**
 * Fetches historical intraday candles to seed the CandleBuilder.
 */
export async function getIntradayBaseline(
  kc: KiteConnect,
  token: number,
  interval: "minute" | "5minute" | "15minute" | "30minute" | "60minute",
  days: number = 5
): Promise<Candle[]> {
  const now = new Date()
  const from = new Date(now)
  from.setDate(from.getDate() - days)

  const fromStr = formatKiteIstTimestamp(from)
  const toStr = formatKiteIstTimestamp(now)

  const cacheKey = `baseline:${token}:${interval}:${days}`
  const ttlMs = resolveKiteCandleTtlMs(interval)

  try {
    return await kiteHistoricalCoordinator.getOrFetch(cacheKey, ttlMs, async () => {
      const data = await kc.getHistoricalData(token.toString(), interval, fromStr, toStr)
      return data
        .map((d: any) => ({
          time: new Date(d.date).getTime() / 1000,
          open: d.open,
          high: d.high,
          low: d.low,
          close: d.close,
          volume: d.volume,
        }))
        .filter((candle) => Number.isFinite(candle.time))
    })
  } catch (err) {
    console.error(`[Historical] Failed to fetch baseline candles for token ${token}:`, err)
    return []
  }
}
