import { Kysely, PostgresDialect, CamelCasePlugin } from 'kysely'
import pg from 'pg'
import 'dotenv/config'

const { Pool } = pg

export interface ProfilesTable {
  id: string
  fullName: string | null
  tradeMode: 'PAPER' | 'REAL'
  watchedSymbol: string | null
  watchedMode: string | null
  allowedUniverses?: string | null
  stockOptionPreference?: 'PREFER_OPTIONS_IF_LISTED' | 'EQUITY_ONLY' | 'OPTIONS_ONLY' | string | null
  equityHoldingMode?: 'MIS' | 'CNC' | string | null
  indexOptionsCapital?: string | number | null
  equityCapital?: string | number | null
  stockOptionsCapital?: string | number | null
  indexOptionsRiskPerTrade?: string | number | null
  equityRiskPerTrade?: string | number | null
  stockOptionsRiskPerTrade?: string | number | null
  maxActivePositions?: number | null
  maxIndexPositions?: number | null
  maxDailyTrades?: number | null
  maxDailyLoss?: string | number | null
  enablePullbackEntry?: boolean | null
  enableUsMarket?: boolean | null
  alpacaTradingMode?: 'PAPER' | 'LIVE' | string | null
  createdAt: string
  updatedAt: string
}

export interface BrokerAccountsTable {
  id: string
  userId: string
  brokerName: string
  brokerUserId: string
  accessToken: string
  publicToken: string | null
  apiKey: string | null
  apiSecretEncrypted: string | null
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface TradesTable {
  id: string
  userId: string
  brokerAccountId: string | null
  isPaperTrade: boolean
  symbol: string
  instrumentToken: number | null
  strikePrice: string | null // numeric mapped to string in pg by default
  side: 'BUY' | 'SELL'
  quantity: number
  status: 'OPEN' | 'CLOSED' | 'REJECTED'
  entryPrice: string // numeric
  exitPrice: string | null // numeric
  pnl: string | null // numeric
  product?: 'MIS' | 'CNC' | string | null
  assetClass?: 'INDEX_OPTION' | 'EQUITY' | 'STOCK_OPTION' | string | null
  openedAt: string
  closedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface TradeAnalyticsTable {
  id: string
  tradeId: string | null
  eventType: 'ENTRY' | 'EXIT' | 'UPDATE_SL' | 'HOLD' | 'PARTIAL_EXIT'
  agentType: string | null
  symbol: string
  side: 'BUY' | 'SELL'
  metadata: any // JSONB
  createdAt: string
  updatedAt: string
}

export interface MarketEventsTable {
  id: string
  symbol: string
  reason: string
  price: string // numeric
  metadata: any | null // JSONB
  createdAt: string
  updatedAt: string
}

export interface HistoricalCandlesTable {
  id: string
  symbol: string
  instrumentToken: number
  timeframe: number
  candleTime: string // bigint
  open: string // numeric
  high: string // numeric
  low: string // numeric
  close: string // numeric
  volume: string // numeric
  compositeScore: string | null // numeric
  classification: string | null
  confidence: string | null // numeric
  components: any | null // JSONB
  createdAt: string
  updatedAt: string
}

export interface GtiScoresTable {
  id: string
  symbol: string
  token: number
  timeframe: number
  candleTime: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  compositeScore: number
  classification: string
  confidence: number
  components: string | null
  timestamp: string
}

export interface IvHistoryTable {
  id: string
  symbol: string
  date: string
  iv: number
  createdAt: string
}

export interface ScannerAlertsTable {
  id: string
  symbol: string
  token: number
  price: string | number
  atp: string | number
  volumeSurgeRatio: string | number
  changePct: string | number
  obi: string | number
  priorityScore: string | number
  status: 'PENDING' | 'ANALYZED' | 'TRADED' | 'EXPIRED' | string
  tradingDate: string
  createdAt: string
  metadata?: string | null
}

export interface ActiveAnalysisSnapshotsTable {
  id: string
  userId: string
  symbol: string
  timeframe: string
  support: string | number | null
  resistance: string | number | null
  vwap: string | number | null
  atr: string | number | null
  levels: string | null
  decision: string | null
  agentDeliberations: string | null
  tradingDate: string
  updatedAt: string
}

export interface ForensicTradeCandlesTable {
  id: string
  tradingDate: string
  symbol: string
  instrumentToken: number
  instrumentRole: 'OPTION' | 'UNDERLYING' | 'BENCHMARK' | 'FUTURES' | string
  intervalMins: number
  candleTimeMs: string | number
  open: string | number
  high: string | number
  low: string | number
  close: string | number
  volume: string | number
  oi: string | number
  createdAt: string
}

export interface DailyForensicReportsTable {
  id: string
  tradingDate: string
  userId: string
  totalTrades: number
  winCount: number
  lossCount: number
  realizedPnl: string | number
  meanExitDeviationPct: string | number
  meanSlDeviationPct: string | number
  meanTargetDeviationPct: string | number
  reportPayload: unknown
  calibrationPayload: unknown
  createdAt: string
  updatedAt: string
}

export interface Database {
  profiles: ProfilesTable
  brokerAccounts: BrokerAccountsTable
  trades: TradesTable
  tradeAnalytics: TradeAnalyticsTable
  marketEvents: MarketEventsTable
  historicalCandles: HistoricalCandlesTable
  gtiScores: GtiScoresTable
  ivHistory: IvHistoryTable
  scannerAlerts: ScannerAlertsTable
  activeAnalysisSnapshots: ActiveAnalysisSnapshotsTable
  forensicTradeCandles: ForensicTradeCandlesTable
  dailyForensicReports: DailyForensicReportsTable
}

const dbUrl = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL

export const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new Pool({
      connectionString: dbUrl,
    }),
  }),
  plugins: [new CamelCasePlugin()],
})
