import { Kysely, sql } from 'kysely'

/**
 * Migration 019: Create forensic_trade_candles and daily_forensic_reports tables
 * for post-market 1-minute candle archiving, shakeout replay, and strategy calibration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('forensic_trade_candles')
    .ifNotExists()
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`uuid_generate_v4()`))
    .addColumn('trading_date', 'varchar(10)', (col) => col.notNull())
    .addColumn('symbol', 'text', (col) => col.notNull())
    .addColumn('instrument_token', 'integer', (col) => col.notNull())
    .addColumn('instrument_role', 'varchar(20)', (col) => col.notNull())
    .addColumn('interval_mins', 'integer', (col) => col.notNull().defaultTo(1))
    .addColumn('candle_time_ms', 'bigint', (col) => col.notNull())
    .addColumn('open', 'numeric', (col) => col.notNull())
    .addColumn('high', 'numeric', (col) => col.notNull())
    .addColumn('low', 'numeric', (col) => col.notNull())
    .addColumn('close', 'numeric', (col) => col.notNull())
    .addColumn('volume', 'numeric', (col) => col.notNull().defaultTo(0))
    .addColumn('oi', 'numeric', (col) => col.notNull().defaultTo(0))
    .addColumn('created_at', 'timestamp', (col) => col.defaultTo(sql`now()`).notNull())
    .execute()

  await db.schema
    .createIndex('idx_forensic_candles_unique')
    .ifNotExists()
    .unique()
    .on('forensic_trade_candles')
    .columns(['trading_date', 'instrument_token', 'interval_mins', 'candle_time_ms'])
    .execute()

  await db.schema
    .createIndex('idx_forensic_candles_date_symbol')
    .ifNotExists()
    .on('forensic_trade_candles')
    .columns(['trading_date', 'symbol'])
    .execute()

  await db.schema
    .createTable('daily_forensic_reports')
    .ifNotExists()
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`uuid_generate_v4()`))
    .addColumn('trading_date', 'varchar(10)', (col) => col.notNull())
    .addColumn('user_id', 'uuid', (col) => col.notNull())
    .addColumn('total_trades', 'integer', (col) => col.notNull())
    .addColumn('win_count', 'integer', (col) => col.notNull())
    .addColumn('loss_count', 'integer', (col) => col.notNull())
    .addColumn('realized_pnl', 'numeric', (col) => col.notNull())
    .addColumn('mean_exit_deviation_pct', 'numeric', (col) => col.notNull())
    .addColumn('mean_sl_deviation_pct', 'numeric', (col) => col.notNull())
    .addColumn('mean_target_deviation_pct', 'numeric', (col) => col.notNull())
    .addColumn('report_payload', 'jsonb', (col) => col.notNull())
    .addColumn('calibration_payload', 'jsonb', (col) => col.notNull())
    .addColumn('created_at', 'timestamp', (col) => col.defaultTo(sql`now()`).notNull())
    .addColumn('updated_at', 'timestamp', (col) => col.defaultTo(sql`now()`).notNull())
    .execute()

  await db.schema
    .createIndex('idx_daily_forensic_reports_date_user')
    .ifNotExists()
    .unique()
    .on('daily_forensic_reports')
    .columns(['trading_date', 'user_id'])
    .execute()
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('daily_forensic_reports').ifExists().execute()
  await db.schema.dropTable('forensic_trade_candles').ifExists().execute()
}
