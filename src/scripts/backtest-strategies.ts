import 'dotenv/config'
import { db } from '../db/database.js'
import { forensicRepo } from '../db/repositories/container.js'
import { ForensicPipelineService } from '../backtest/forensic-cli-service.js'
import { resolveIstDateString } from '../backtest/math.js'

function readCliArg(prefix: string): string | undefined {
  const match = process.argv.slice(2).find((arg) => arg.startsWith(prefix))
  return match ? match.slice(prefix.length) : undefined
}

function defaultFromDate(daysBack: number): string {
  const d = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000)
  return resolveIstDateString(d)
}

async function main(): Promise<void> {
  const toDate = readCliArg('--to=') ?? resolveIstDateString()
  const fromDate = readCliArg('--from=') ?? defaultFromDate(30)
  const pipeline = new ForensicPipelineService(forensicRepo)
  const report = await pipeline.backtestDateRange(fromDate, toDate)

  console.log(`\n=== MULTI-DAY STRATEGY BACKTEST (${fromDate} -> ${toDate}) ===`)
  console.log(
    `Trades: ${report.tradeCount} (${report.winCount}W / ${report.lossCount}L) | Realized PnL: ₹${report.realizedPnl} | Archived Candles: ${report.harvestedCandleCount}\n`
  )
  console.table(
    report.backtestSummaries.map((s) => ({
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
  console.log('\n--- Rolling Mean Deviation Calibration ---')
  console.log(JSON.stringify(report.calibration, null, 2))
  await db.destroy()
}

main().catch(async (err) => {
  console.error('❌ [backtest:strategies] Failed:', err)
  await db.destroy()
  process.exit(1)
})
