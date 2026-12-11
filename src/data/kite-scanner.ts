import { EventEmitter } from 'node:events'
import type { Candle, Wave2CandidatePayload } from '../types/analysis.js'
import { isClosingBellFilterActive, isOpeningBellFilterActive } from '../utils/market-hours.js'
import { Wave2PullbackScanner, type Wave2PullbackMatch } from './wave2-pullback-scanner.js'

export interface StockScanState {
  token: number
  symbol: string
  lastPrice: number
  open: number
  high: number
  low: number
  close: number
  changePct: number
  atp: number // Average Traded Price (Official Exchange VWAP)
  volumeTraded: number
  lastCumulativeVolume: number
  minuteBuckets: [number, number, number, number, number] // 5 rolling 1-minute volume deltas
  currentBucketIndex: number
  lastBucketMinute: number
  rolling5mAvgVolume: number
  volumeSurgeRatio: number
  obi: number // Order Book Imbalance: -1.0 to +1.0
  isFnoListed: boolean
  lastSurgeAt?: number
}

export interface CandidateAlert {
  id: string
  token: number
  symbol: string
  price: number
  dayHigh: number
  dayLow?: number
  direction?: 'BULLISH' | 'BEARISH'
  atp: number
  volumeSurgeRatio: number
  changePct: number
  obi: number
  priorityScore: number
  timestamp: number
  expiresAt: number
  isFnoListed: boolean
  triggerMode?: 'BREAKOUT' | 'WAVE2_PULLBACK'
  wave2Context?: Wave2CandidatePayload
}

export class BoundedPriorityQueue {
  private queue: CandidateAlert[] = []

  constructor(
    private readonly capacity: number = 10,
    private readonly ttlMs: number = 45000 // 45s TTL
  ) {}

  public push(candidate: CandidateAlert): boolean {
    this.purgeStale()

    const existingIdx = this.queue.findIndex((c) => c.symbol === candidate.symbol)
    if (existingIdx !== -1) {
      return this.updateExistingCandidate(existingIdx, candidate)
    }

    if (this.queue.length < this.capacity) {
      this.queue.push(candidate)
      this.sort()
      return true
    }

    return this.replaceLowestIfBetter(candidate)
  }

  public pop(): CandidateAlert | undefined {
    this.purgeStale()
    return this.queue.shift()
  }

  public peek(): CandidateAlert | undefined {
    this.purgeStale()
    return this.queue[0]
  }

  public getItems(): CandidateAlert[] {
    this.purgeStale()
    return [...this.queue]
  }

  public size(): number {
    this.purgeStale()
    return this.queue.length
  }

  public clear(): void {
    this.queue = []
  }

  private updateExistingCandidate(index: number, candidate: CandidateAlert): boolean {
    const existing = this.queue[index]!
    if (candidate.priorityScore <= existing.priorityScore) return false

    this.queue[index] = candidate
    this.sort()
    return true
  }

  private replaceLowestIfBetter(candidate: CandidateAlert): boolean {
    const lowest = this.queue[this.queue.length - 1]!
    if (candidate.priorityScore <= lowest.priorityScore) return false

    this.queue[this.queue.length - 1] = candidate
    this.sort()
    return true
  }

  private sort(): void {
    this.queue.sort((a, b) => b.priorityScore - a.priorityScore)
  }

  private purgeStale(): void {
    const now = Date.now()
    this.queue = this.queue.filter((item) => item.expiresAt > now)
  }
}

export class KiteScanner extends EventEmitter {
  private stocks: Map<number, StockScanState> = new Map()
  private symbolToToken: Map<string, number> = new Map()
  public readonly priorityQueue: BoundedPriorityQueue

  private surgeThreshold = 3.0
  private cooldownMs = 15 * 60 * 1000 // 15 mins cooldown per symbol
  private symbolCooldowns: Map<string, number> = new Map()
  private minPrice = 50 // Ignore penny stocks under ₹50
  private minMinuteTurnover: number
  private minRollingTurnover: number
  private readonly wave2Scanner = new Wave2PullbackScanner()

  constructor(
    capacity = 10,
    ttlMs = 45000,
    minMinuteTurnover = Number(process.env.SCANNER_MIN_MINUTE_TURNOVER || 2500000),
    minRollingTurnover = Number(process.env.SCANNER_MIN_ROLLING_TURNOVER || 1000000)
  ) {
    super()
    this.priorityQueue = new BoundedPriorityQueue(capacity, ttlMs)
    this.minMinuteTurnover = minMinuteTurnover
    this.minRollingTurnover = minRollingTurnover
  }

  public setTurnoverThresholds(minMinuteTurnover: number, minRollingTurnover: number): void {
    this.minMinuteTurnover = minMinuteTurnover
    this.minRollingTurnover = minRollingTurnover
  }

  public registerFnoStock(token: number, symbol: string): void {
    this.registerStockWithFnoFlag(token, symbol, true)
  }

  public registerStock(token: number, symbol: string, isFnoListed = false): void {
    this.registerStockWithFnoFlag(token, symbol, isFnoListed)
  }

  private registerStockWithFnoFlag(token: number, symbol: string, isFnoListed: boolean): void {
    const upper = symbol.toUpperCase().trim()
    this.symbolToToken.set(upper, token)

    if (this.stocks.has(token)) return

    this.stocks.set(token, this.createInitialStockState(token, upper, isFnoListed))
  }

  public getTokens(): number[] {
    return Array.from(this.stocks.keys())
  }

  public getStockState(tokenOrSymbol: number | string): StockScanState | undefined {
    if (typeof tokenOrSymbol === 'number') {
      return this.stocks.get(tokenOrSymbol)
    }
    const token = this.symbolToToken.get(tokenOrSymbol.toUpperCase())
    return token ? this.stocks.get(token) : undefined
  }

  public getAllStocks(): StockScanState[] {
    return Array.from(this.stocks.values())
  }

  public processTick(tick: any): void {
    const token = tick.instrument_token
    if (!token) return

    const state = this.stocks.get(token)
    if (!state) return

    const price = tick.last_price || state.lastPrice
    if (price <= 0) return

    this.updatePriceAndOhlc(state, tick, price)
    this.updateDepth(state, tick)
    this.updateVolumeIfPresent(state, tick.volume_traded)
    this.evaluateTriggers(state)
    this.evaluateWave2PullbackTrigger(state, tick, price)
  }

  public getScreenerSnapshot(limit = 20): {
    topGainers: StockScanState[]
    topSurges: StockScanState[]
    activeCandidates: CandidateAlert[]
  } {
    const list = Array.from(this.stocks.values()).filter((s) => s.lastPrice > 0)
    const topGainers = [...list].sort((a, b) => b.changePct - a.changePct).slice(0, limit)
    const topSurges = [...list].sort((a, b) => b.volumeSurgeRatio - a.volumeSurgeRatio).slice(0, limit)
    const activeCandidates = this.priorityQueue.getItems()

    return { topGainers, topSurges, activeCandidates }
  }

  public resetCooldown(symbol: string): void {
    this.symbolCooldowns.delete(symbol.toUpperCase())
  }

  public clear(): void {
    this.stocks.clear()
    this.symbolToToken.clear()
    this.priorityQueue.clear()
    this.symbolCooldowns.clear()
    this.wave2Scanner.resetDailyState()
  }

  public seedWave2Candles(symbol: string, candles: readonly Candle[]): void {
    this.wave2Scanner.seed5mCandles(symbol, candles)
  }

  public resetWave2DailyState(): void {
    this.wave2Scanner.resetDailyState()
  }

  private createInitialStockState(token: number, symbol: string, isFnoListed: boolean): StockScanState {
    return {
      token,
      symbol,
      lastPrice: 0,
      open: 0,
      high: 0,
      low: 0,
      close: 0,
      changePct: 0,
      atp: 0,
      volumeTraded: 0,
      lastCumulativeVolume: 0,
      minuteBuckets: [0, 0, 0, 0, 0],
      currentBucketIndex: 0,
      lastBucketMinute: Math.floor(Date.now() / 60000),
      rolling5mAvgVolume: 0,
      volumeSurgeRatio: 1.0,
      obi: 0,
      isFnoListed,
    }
  }

  private updatePriceAndOhlc(state: StockScanState, tick: any, price: number): void {
    state.lastPrice = price
    if (tick.average_traded_price) state.atp = tick.average_traded_price

    if (tick.ohlc) {
      state.open = tick.ohlc.open || state.open
      state.high = Math.max(state.high, tick.ohlc.high || price, price)
      state.low = state.low > 0 ? Math.min(state.low, tick.ohlc.low || price, price) : tick.ohlc.low || price
      state.close = tick.ohlc.close || state.close
    }

    state.changePct = state.close > 0 ? ((price - state.close) / state.close) * 100 : tick.change ?? state.changePct
  }

  private updateDepth(state: StockScanState, tick: any): void {
    if (!tick.depth?.buy || !tick.depth?.sell) return
    state.obi = this.calculateOBI(tick.depth.buy, tick.depth.sell)
  }

  private calculateOBI(buyDepth: any[], sellDepth: any[]): number {
    const totalBid = buyDepth.reduce((acc, level) => acc + (level.quantity || 0), 0)
    const totalAsk = sellDepth.reduce((acc, level) => acc + (level.quantity || 0), 0)
    const sum = totalBid + totalAsk
    return sum === 0 ? 0 : parseFloat(((totalBid - totalAsk) / sum).toFixed(3))
  }

  private updateVolumeIfPresent(state: StockScanState, currentCumVol?: number): void {
    if (!currentCumVol || currentCumVol <= 0) return
    this.updateRollingVolume(state, currentCumVol)
  }

  private updateRollingVolume(state: StockScanState, currentCumVol: number): void {
    if (state.lastCumulativeVolume === 0) {
      state.lastCumulativeVolume = currentCumVol
      state.volumeTraded = currentCumVol
      return
    }

    const deltaVolume = Math.max(0, currentCumVol - state.lastCumulativeVolume)
    state.lastCumulativeVolume = currentCumVol
    state.volumeTraded = currentCumVol

    this.advanceMinuteBuckets(state)
    state.minuteBuckets[state.currentBucketIndex] =
      (state.minuteBuckets[state.currentBucketIndex] || 0) + deltaVolume

    this.calculateVolumeSurgeRatio(state)
  }

  private advanceMinuteBuckets(state: StockScanState): void {
    const currentMinute = Math.floor(Date.now() / 60000)
    if (currentMinute <= state.lastBucketMinute) return

    const minutesPassed = Math.min(5, currentMinute - state.lastBucketMinute)
    Array.from({ length: minutesPassed }).forEach(() => {
      state.currentBucketIndex = (state.currentBucketIndex + 1) % 5
      state.minuteBuckets[state.currentBucketIndex] = 0
    })
    state.lastBucketMinute = currentMinute
  }

  private calculateVolumeSurgeRatio(state: StockScanState): void {
    const sum5m = state.minuteBuckets.reduce((acc, val) => acc + (val || 0), 0)
    state.rolling5mAvgVolume = sum5m / 5

    const rollingTurnover = state.rolling5mAvgVolume * state.lastPrice
    const current1mRate = state.minuteBuckets[state.currentBucketIndex] || 0
    const hasAdequateRollingVolume =
      state.rolling5mAvgVolume > 500 && rollingTurnover >= this.minRollingTurnover

    state.volumeSurgeRatio = hasAdequateRollingVolume
      ? parseFloat((current1mRate / (state.rolling5mAvgVolume || 1)).toFixed(2))
      : 1.0
  }

  /**
   * Evaluates bi-directional institutional volume triggers:
   * - BULLISH: Surging volume near Day High (>= 99.8%) and trading above Exchange VWAP (ATP).
   * - BEARISH: Surging volume near Day Low (<= 100.2%) and trading below Exchange VWAP (ATP).
   */
  private evaluateTriggers(state: StockScanState): void {
    if (isOpeningBellFilterActive() || isClosingBellFilterActive()) return
    if (state.lastPrice < this.minPrice) return
    if (this.isSymbolOnCooldown(state.symbol)) return

    const current1mVolume = state.minuteBuckets[state.currentBucketIndex] || 0
    const current1mTurnover = state.lastPrice * current1mVolume
    if (current1mTurnover < this.minMinuteTurnover) return
    if (state.volumeSurgeRatio < this.surgeThreshold) return

    const direction = this.resolveBreakoutDirection(state)
    if (!direction) return

    this.triggerCandidateAlert(state, direction)
  }

  /**
   * Resolves whether the current price action represents a Bullish Day-High breakout
   * or a Bearish Day-Low breakdown relative to Exchange VWAP (ATP).
   */
  private resolveBreakoutDirection(state: StockScanState): 'BULLISH' | 'BEARISH' | null {
    const isNearDayHigh = state.high > 0 && state.lastPrice >= state.high * 0.998
    const isAboveVwap = state.atp > 0 ? state.lastPrice >= state.atp : true
    if (isNearDayHigh && isAboveVwap) return 'BULLISH'

    const isNearDayLow = state.low > 0 && state.lastPrice <= state.low * 1.002
    const isBelowVwap = state.atp > 0 ? state.lastPrice <= state.atp : true
    if (isNearDayLow && isBelowVwap) return 'BEARISH'

    return null
  }

  private isSymbolOnCooldown(symbol: string): boolean {
    const lastCooldown = this.symbolCooldowns.get(symbol) ?? 0
    return Date.now() - lastCooldown < this.cooldownMs
  }

  private triggerCandidateAlert(state: StockScanState, direction: 'BULLISH' | 'BEARISH' = 'BULLISH'): void {
    const now = Date.now()
    const priorityScore = this.calculatePriorityScore(state, direction)

    const alert: CandidateAlert = {
      id: `cand_${state.symbol}_${now}`,
      token: state.token,
      symbol: state.symbol,
      price: state.lastPrice,
      dayHigh: state.high,
      dayLow: state.low,
      direction,
      atp: state.atp,
      volumeSurgeRatio: state.volumeSurgeRatio,
      changePct: state.changePct,
      obi: state.obi,
      priorityScore,
      timestamp: now,
      expiresAt: now + 45000,
      isFnoListed: state.isFnoListed,
    }

    const pushed = this.priorityQueue.push(alert)
    if (!pushed) return

    state.lastSurgeAt = now
    this.symbolCooldowns.set(state.symbol, now)
    this.emit('candidate_surfaced', alert)
  }

  private evaluateWave2PullbackTrigger(state: StockScanState, tick: any, price: number): void {
    if (!state.isFnoListed) return
    if (process.env.ENABLE_WAVE2_PULLBACK_SCANNER === 'false') return
    if (isOpeningBellFilterActive() || isClosingBellFilterActive()) return

    const match = this.wave2Scanner.ingestTick({
      symbol: state.symbol,
      price,
      cumulativeVolume: typeof tick?.volume_traded === 'number' ? tick.volume_traded : undefined,
      tickVolumeDelta: typeof tick?.last_traded_quantity === 'number' ? tick.last_traded_quantity : undefined,
      timestamp: tick?.exchange_timestamp ?? tick?.timestamp,
      volumeSurgeRatio: state.volumeSurgeRatio,
    })
    if (!match) return
    this.triggerWave2CandidateAlert(state, match)
  }

  private triggerWave2CandidateAlert(state: StockScanState, match: Wave2PullbackMatch): void {
    const now = Date.now()
    const baseScore = this.calculatePriorityScore(state, match.payload.direction)
    const alert: CandidateAlert = {
      id: `wave2_${state.symbol}_${now}`,
      token: state.token,
      symbol: state.symbol,
      price: state.lastPrice,
      dayHigh: state.high,
      dayLow: state.low,
      direction: match.payload.direction,
      atp: state.atp,
      volumeSurgeRatio: state.volumeSurgeRatio,
      changePct: state.changePct,
      obi: state.obi,
      priorityScore: parseFloat((baseScore + match.priorityBoost).toFixed(2)),
      timestamp: now,
      expiresAt: now + 45000,
      isFnoListed: state.isFnoListed,
      triggerMode: 'WAVE2_PULLBACK',
      wave2Context: match.payload,
    }

    const pushed = this.priorityQueue.push(alert)
    if (!pushed) return
    this.emit('candidate_surfaced', alert)
  }

  /**
   * Computes a directional priority score weighting volume surge, price displacement,
   * order book imbalance (positive for Bullish, negative for Bearish), and proximity to day extreme.
   */
  private calculatePriorityScore(state: StockScanState, direction: 'BULLISH' | 'BEARISH' = 'BULLISH'): number {
    if (direction === 'BEARISH') {
      const dayLowProximity = state.low > 0 && state.lastPrice > 0 ? Math.min(1.0, state.low / state.lastPrice) : 1.0
      return parseFloat(
        (
          state.volumeSurgeRatio * 0.5 +
          Math.abs(Math.min(0, state.changePct)) * 0.3 +
          (1 - state.obi) * 0.2 +
          dayLowProximity * 0.5
        ).toFixed(2)
      )
    }

    const dayHighProximity = state.high > 0 ? Math.min(1.0, state.lastPrice / state.high) : 1.0
    return parseFloat(
      (
        state.volumeSurgeRatio * 0.5 +
        Math.max(0, state.changePct) * 0.3 +
        (state.obi + 1) * 0.2 +
        dayHighProximity * 0.5
      ).toFixed(2)
    )
  }
}

export const globalKiteScanner = new KiteScanner()
