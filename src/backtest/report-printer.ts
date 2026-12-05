import { roundTo } from './math.js'
import {
  BACKTEST_ASSET_CLASSES,
  type AssetClassBacktestReport,
  type BacktestAssetClass,
  type DailyForensicReportPayload,
  type StrategyVariantSummary,
} from './types.js'

export function parseClassCliArg(args: readonly string[]): BacktestAssetClass | undefined {
  const raw = args
    .find((arg) => arg.startsWith('--class='))
    ?.slice('--class='.length)
    ?.toUpperCase()
  if (!raw) return undefined
  return BACKTEST_ASSET_CLASSES.find((cls) => cls === raw)
}

export function formatClockIst(epochMs: number | null): string {
  if (!epochMs) return '—'
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(epochMs))
}

export function printAssetClassScorecard(reports: readonly AssetClassBacktestReport[]): void {
  const active = reports.filter((r) => r.tradeCount > 0)
  if (active.length === 0) return

  console.log('\n--- Asset-Class Scorecard (NIFTY Index Options vs Stock Options vs Cash Equities) ---')
  console.table(
    active.map((r) => {
      const base = r.backtestSummaries[0]
      const best = [...r.backtestSummaries].sort((a, b) => b.netPnl - a.netPnl)[0]
      const wrPct = r.tradeCount > 0 ? roundTo((r.winCount / r.tradeCount) * 100, 1) : 0
      return {
        Class: r.assetClass,
        Label: r.label,
        Trades: r.tradeCount,
        'Live1m/Exp': `${r.liveCandleReplayCount}/${r.expiredFallbackCount}`,
        'W/L': `${r.winCount}/${r.lossCount}`,
        'WR%': wrPct,
        'Live PnL': r.realizedPnl,
        'Sim Base': base?.netPnl ?? 0,
        'Top Variant': best?.variantId ?? '—',
        'Top PnL': best?.netPnl ?? 0,
        'Top Edge': best?.pnlDeltaVsBaseline ?? 0,
        'DOA%': r.calibration.deadOnArrivalRatePct,
        'RSI Sug': `${r.calibration.suggestedRsiBounds.minPut}/${r.calibration.suggestedRsiBounds.maxCall}`,
      }
    })
  )
}

export function printVariantTable(summaries: readonly StrategyVariantSummary[]): void {
  console.table(
    summaries.map((s) => ({
      Variant: s.variantId,
      Taken: s.tradesTaken,
      Skipped: s.skippedCount,
      Wins: s.winCount,
      Losses: s.lossCount,
      'WR%': s.winRatePct,
      'Net PnL': s.netPnl,
      Expectancy: s.expectancyPerTrade,
      PF: s.profitFactor,
      MaxDD: s.maxDrawdown,
      'vs Base': s.pnlDeltaVsBaseline,
    }))
  )
}

export function printPerClassDetails(reports: readonly AssetClassBacktestReport[]): void {
  reports
    .filter((r) => r.tradeCount > 0)
    .forEach((cls) => {
      console.log(
        `\n=== CLASS: ${cls.label} (${cls.assetClass}) | Trades: ${cls.tradeCount} (${cls.winCount}W/${cls.lossCount}L) | Live1m: ${cls.liveCandleReplayCount} | ExpiredFallback: ${cls.expiredFallbackCount} | Realized: ₹${cls.realizedPnl} ===`
      )
      printVariantTable(cls.backtestSummaries)
      console.log(`Calibration [${cls.assetClass}]:`, JSON.stringify(cls.calibration, null, 2))
    })
}

export function printPortfolioBacktestSummary(report: DailyForensicReportPayload): void {
  printAssetClassScorecard(report.byAssetClass)
  printPerClassDetails(report.byAssetClass)
  console.log('\n--- Combined Portfolio Variants ---')
  printVariantTable(report.backtestSummaries)
}
