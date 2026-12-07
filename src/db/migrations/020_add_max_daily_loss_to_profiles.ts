import { Kysely } from 'kysely'

/**
 * Migration 020: Add user-configurable Daily Realized Loss Kill-Switch to profiles.
 *
 * Stored as a positive numeric amount (e.g. 3000 halts new entries once today's realized P&L <= -3000).
 * Defaults to NULL so PaperTrader falls back to MAX_DAILY_LOSS / -20000 when unset.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('profiles').addColumn('max_daily_loss', 'numeric').execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('profiles').dropColumn('max_daily_loss').execute()
}
