import { Kysely } from 'kysely'

/**
 * Migration 018: Add per-asset-class Capital Allocation and Max Loss per Trade settings.
 *
 * All columns default to NULL so no artificial hardcoded limit overrides user intent:
 * - When allocated capital is set and per-trade risk is NULL, 100% of allocated capital may be risked.
 * - When both are NULL for an asset class, no silent capital/loss cap blocks entries.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('profiles')
    .addColumn('index_options_capital', 'numeric')
    .addColumn('equity_capital', 'numeric')
    .addColumn('stock_options_capital', 'numeric')
    .addColumn('index_options_risk_per_trade', 'numeric')
    .addColumn('stock_options_risk_per_trade', 'numeric')
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('profiles')
    .dropColumn('index_options_capital')
    .dropColumn('equity_capital')
    .dropColumn('stock_options_capital')
    .dropColumn('index_options_risk_per_trade')
    .dropColumn('stock_options_risk_per_trade')
    .execute()
}
