import 'dotenv/config'
import { db } from '../db/database.js'
import { forensicRepo } from '../db/repositories/container.js'
import { ForensicPipelineService } from '../backtest/forensic-cli-service.js'
import { resolveIstDateString } from '../backtest/math.js'
import { formatClockIst, parseClassCliArg, printPortfolioBacktestSummary } from '../backtest/report-printer.js'
import type { DailyForensicReportPayload } from '../backtest/types.js'

function readCliArg(prefix: string): string | undefined {
  const match = process.argv.slice(2).find((arg) => arg.startsWith(prefix))
  return match ? match.slice(prefix.length) : undefined
}

function printReport(report: DailyForensicReportPayload): void {
  console.log(`\n=== DAILY FORENSIC & BACKTEST REPORT (${report.tradingDate}) ===`)
  console.log(
    `Trades: ${report.tradeCount} (${report.winCount}W / ${report.lossCount}L) | Realized PnL: ₹${report.realizedPnl} | Archived 1m Candles: ${report.harvestedCandleCount}\n`
  )

  console.log('--- Per-Trade Post-Exit Shakeout & Deviation Replay ---')
  console.table(
    report.replays.map((r) => {
      const w15 = r.postExitWindows.find((w) => w.windowLabel === '15m')
      const w60 = r.postExitWindows.find((w) => w.windowLabel === '60m')
      const wEod = r.postExitWindows.find((w) => w.windowLabel === 'EOD')
      return {
        Class: r.trade.assetClass,
        Symbol: r.trade.symbol,
        Setup: r.trade.setup,
        RSI: r.trade.rsi15m ?? '—',
        PnL: r.trade.realizedPnl,
        'PnL%': r.trade.realizedPnlPct,
        'InMFE%': r.inTradeMfePct,
        'Post15m%': w15?.continuationFromExitPct ?? 0,
        'Post60m%': w60?.continuationFromExitPct ?? 0,
        'PostEOD%': wEod?.continuationFromExitPct ?? 0,
        'UndSL Cross': formatClockIst(r.underlyingStopCrossedAtMs),
        'UndSL PnL': r.simulatedUnderlyingSlPnl,
        'ExitDev%': r.deviations.exitCaptureDeviationPct,
        Verdict: r.outcomeClass,
      }
    })
  )

  printPortfolioBacktestSummary(report)
  console.log('\n--- Combined Mean Deviation Calibration Summary ---')
  console.log(JSON.stringify(report.calibration, null, 2))
}

async function main(): Promise<void> {
  const tradingDate = readCliArg('--date=') ?? resolveIstDateString()
  const mode = readCliArg('--mode=') ?? 'archive-and-replay'
  const assetClassFilter = parseClassCliArg(process.argv.slice(2))
  const pipeline = new ForensicPipelineService(forensicRepo)

  const report =
    mode === 'replay-only'
      ? await pipeline.replayArchivedDate(tradingDate, assetClassFilter)
      : await pipeline.archiveAndAnalyzeDate(tradingDate, assetClassFilter)

  printReport(report)
  await db.destroy()
}

main().catch(async (err) => {
  console.error('❌ [forensic:daily] Failed:', err)
  await db.destroy()
  process.exit(1)
})
