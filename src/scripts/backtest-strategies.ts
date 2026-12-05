import 'dotenv/config'
import { db } from '../db/database.js'
import { forensicRepo } from '../db/repositories/container.js'
import { ForensicPipelineService } from '../backtest/forensic-cli-service.js'
import { resolveIstDateString } from '../backtest/math.js'
import { parseClassCliArg, printPortfolioBacktestSummary } from '../backtest/report-printer.js'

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
  const assetClassFilter = parseClassCliArg(process.argv.slice(2))
  const pipeline = new ForensicPipelineService(forensicRepo)
  const report = await pipeline.backtestDateRange(fromDate, toDate, assetClassFilter)

  console.log(
    `\n=== MULTI-DAY CLASS-WISE STRATEGY BACKTEST (${fromDate} -> ${toDate}${assetClassFilter ? ` | ${assetClassFilter}` : ''}) ===`
  )
  console.log(
    `Trades: ${report.tradeCount} (${report.winCount}W / ${report.lossCount}L) | Realized PnL: ₹${report.realizedPnl} | Archived Candles: ${report.harvestedCandleCount}`
  )
  printPortfolioBacktestSummary(report)
  console.log('\n--- Combined Rolling Mean Deviation Calibration ---')
  console.log(JSON.stringify(report.calibration, null, 2))
  await db.destroy()
}

main().catch(async (err) => {
  console.error('❌ [backtest:strategies] Failed:', err)
  await db.destroy()
  process.exit(1)
})
