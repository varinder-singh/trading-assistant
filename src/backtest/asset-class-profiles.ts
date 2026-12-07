import {
  EQUITY_PROFIT_RATCHET_TIERS,
  PEAK_PROFIT_RATCHET_TIERS,
  STOCK_OPTION_PROFIT_RATCHET_TIERS,
} from '../execution/expiry-risk-profile.js'
import type {
  ArchivedTradeRecord,
  BacktestAssetClass,
  IstBlockedWindow,
  ProfitRatchetRule,
  StrategyVariantConfig,
} from './types.js'

export const MIDDAY_CHOP_WINDOWS_IST: readonly IstBlockedWindow[] = [
  { startMinuteOfDay: 11 * 60, endMinuteOfDay: 13 * 60 },
]
export const DEFAULT_DAILY_MAX_LOSS_LIMIT = 3000

export interface AssetClassProfile {
  readonly assetClass: BacktestAssetClass
  readonly label: string
  readonly baselineRatchetTiers: readonly ProfitRatchetRule[]
  readonly widerRatchetTiers: readonly ProfitRatchetRule[]
  readonly defaultHardStopLossPct: number
  readonly tightHardStopLossPct: number
  readonly baselineStagnationMins: number
  readonly tightStagnationMins: number
  readonly stagnationMinGainPct: number
  readonly shakeoutContinuationPct: number
  readonly deadOnArrivalMfePct: number
  readonly stopOutAfterGreenMfePct: number
  readonly calibrationRatchetRange: {
    readonly min: number
    readonly max: number
    readonly defaultArm: number
    readonly wideArm: number
  }
  readonly calibrationStagnationRange: {
    readonly min: number
    readonly max: number
    readonly baseline: number
  }
}

const INDEX_WIDER_RATCHET_TIERS: readonly ProfitRatchetRule[] = [
  { minPeakGainPct: 0.4, lockPeakGainRatio: 0.75 },
  { minPeakGainPct: 0.28, lockPeakGainRatio: 0.65 },
  { minPeakGainPct: 0.18, lockPeakGainRatio: 0.5 },
  { minPeakGainPct: 0.12, lockPeakGainRatio: 0.25 },
]

const STOCK_OPTION_WIDER_RATCHET_TIERS: readonly ProfitRatchetRule[] = [
  { minPeakGainPct: 0.35, lockPeakGainRatio: 0.75 },
  { minPeakGainPct: 0.26, lockPeakGainRatio: 0.65 },
  { minPeakGainPct: 0.18, lockPeakGainRatio: 0.5 },
  { minPeakGainPct: 0.12, lockPeakGainRatio: 0.25 },
]

const EQUITY_WIDER_RATCHET_TIERS: readonly ProfitRatchetRule[] = [
  { minPeakGainPct: 0.025, lockPeakGainRatio: 0.75 },
  { minPeakGainPct: 0.018, lockPeakGainRatio: 0.6 },
  { minPeakGainPct: 0.012, lockPeakGainRatio: 0.45 },
  { minPeakGainPct: 0.008, lockPeakGainRatio: 0.25 },
]

export const ASSET_CLASS_PROFILES: Record<BacktestAssetClass, AssetClassProfile> = {
  INDEX_OPTION: {
    assetClass: 'INDEX_OPTION',
    label: 'NIFTY Index Options',
    baselineRatchetTiers: PEAK_PROFIT_RATCHET_TIERS,
    widerRatchetTiers: INDEX_WIDER_RATCHET_TIERS,
    defaultHardStopLossPct: 0.2,
    tightHardStopLossPct: 0.15,
    baselineStagnationMins: 60,
    tightStagnationMins: 30,
    stagnationMinGainPct: 0.04,
    shakeoutContinuationPct: 10,
    deadOnArrivalMfePct: 1.5,
    stopOutAfterGreenMfePct: 4,
    calibrationRatchetRange: { min: 0.05, max: 0.15, defaultArm: 0.08, wideArm: 0.12 },
    calibrationStagnationRange: { min: 25, max: 60, baseline: 60 },
  },
  STOCK_OPTION: {
    assetClass: 'STOCK_OPTION',
    label: 'Stock Options',
    baselineRatchetTiers: STOCK_OPTION_PROFIT_RATCHET_TIERS,
    widerRatchetTiers: STOCK_OPTION_WIDER_RATCHET_TIERS,
    defaultHardStopLossPct: 0.2,
    tightHardStopLossPct: 0.15,
    baselineStagnationMins: 60,
    tightStagnationMins: 30,
    stagnationMinGainPct: 0.04,
    shakeoutContinuationPct: 10,
    deadOnArrivalMfePct: 1.5,
    stopOutAfterGreenMfePct: 4,
    calibrationRatchetRange: { min: 0.05, max: 0.15, defaultArm: 0.08, wideArm: 0.12 },
    calibrationStagnationRange: { min: 25, max: 60, baseline: 60 },
  },
  EQUITY: {
    assetClass: 'EQUITY',
    label: 'Cash Equities',
    baselineRatchetTiers: EQUITY_PROFIT_RATCHET_TIERS,
    widerRatchetTiers: EQUITY_WIDER_RATCHET_TIERS,
    defaultHardStopLossPct: 0.008,
    tightHardStopLossPct: 0.006,
    baselineStagnationMins: 90,
    tightStagnationMins: 45,
    stagnationMinGainPct: 0.0035,
    shakeoutContinuationPct: 0.8,
    deadOnArrivalMfePct: 0.25,
    stopOutAfterGreenMfePct: 0.5,
    calibrationRatchetRange: { min: 0.004, max: 0.015, defaultArm: 0.005, wideArm: 0.008 },
    calibrationStagnationRange: { min: 35, max: 90, baseline: 90 },
  },
}

export function getAssetClassProfile(assetClass: BacktestAssetClass): AssetClassProfile {
  return ASSET_CLASS_PROFILES[assetClass]
}

export function isShortSideTrade(trade: Pick<ArchivedTradeRecord, 'side'>): boolean {
  return trade.side === 'SELL'
}

export function isBearishTrade(trade: Pick<ArchivedTradeRecord, 'side' | 'setup' | 'symbol'>): boolean {
  return (
    trade.side === 'SELL' || trade.setup === 'SELL_EQUITY' || trade.setup === 'BUY_PE' || trade.symbol.endsWith('PE')
  )
}

export function getVariantsForAssetClass(assetClass: BacktestAssetClass): StrategyVariantConfig[] {
  const p = getAssetClassProfile(assetClass)
  const isEquity = assetClass === 'EQUITY'
  const stagLabel = `${p.tightStagnationMins}m Stagnation Cutoff`
  const stagId = isEquity ? 'STAGNATION_45M' : 'STAGNATION_30M'

  const base: StrategyVariantConfig[] = [
    {
      id: 'BASELINE_LIVE',
      name: 'Baseline Live (Current)',
      description: `${p.label} baseline ratchet, ${(p.defaultHardStopLossPct * 100).toFixed(1)}% SL, ${p.baselineStagnationMins}m stagnation`,
      ratchetTiers: p.baselineRatchetTiers,
      hardStopLossPct: p.defaultHardStopLossPct,
      stagnationCutoffMins: p.baselineStagnationMins,
      stagnationMinGainPct: p.stagnationMinGainPct,
      useUnderlyingInvalidation: false,
      minRsiForPut: 25,
      maxRsiForCall: 75,
      requireBenchmarkAlignment: false,
      minBenchmarkMovePct: 0.2,
    },
    {
      id: 'WIDER_RATCHET',
      name: `Wider Ratchet (+${(p.calibrationRatchetRange.wideArm * 100).toFixed(1)}% Arm)`,
      description: `Delays initial profit ratchet arming to +${(p.calibrationRatchetRange.wideArm * 100).toFixed(1)}%`,
      ratchetTiers: p.widerRatchetTiers,
      hardStopLossPct: p.defaultHardStopLossPct,
      stagnationCutoffMins: p.baselineStagnationMins,
      stagnationMinGainPct: p.stagnationMinGainPct,
      useUnderlyingInvalidation: false,
      minRsiForPut: 25,
      maxRsiForCall: 75,
      requireBenchmarkAlignment: false,
      minBenchmarkMovePct: 0.2,
    },
    isEquity
      ? {
          id: 'TIGHT_SL_0_6PCT',
          name: 'Tighter Equity SL (-0.6%)',
          description: 'Caps equity risk per trade at 0.6% structural stop',
          ratchetTiers: p.baselineRatchetTiers,
          hardStopLossPct: p.tightHardStopLossPct,
          stagnationCutoffMins: p.baselineStagnationMins,
          stagnationMinGainPct: p.stagnationMinGainPct,
          useUnderlyingInvalidation: false,
          minRsiForPut: 25,
          maxRsiForCall: 75,
          requireBenchmarkAlignment: false,
          minBenchmarkMovePct: 0.2,
        }
      : {
          id: 'UNDERLYING_SL_GUARD',
          name: 'Underlying Structural SL',
          description: 'Exit immediately when underlying spot breaks AI stopLoss',
          ratchetTiers: p.baselineRatchetTiers,
          hardStopLossPct: p.defaultHardStopLossPct,
          stagnationCutoffMins: p.baselineStagnationMins,
          stagnationMinGainPct: p.stagnationMinGainPct,
          useUnderlyingInvalidation: true,
          minRsiForPut: 25,
          maxRsiForCall: 75,
          requireBenchmarkAlignment: false,
          minBenchmarkMovePct: 0.2,
        },
    {
      id: stagId,
      name: stagLabel,
      description: `Exit flat trades (< +${(p.stagnationMinGainPct * 100).toFixed(2)}%) at ${p.tightStagnationMins}m`,
      ratchetTiers: p.baselineRatchetTiers,
      hardStopLossPct: p.defaultHardStopLossPct,
      stagnationCutoffMins: p.tightStagnationMins,
      stagnationMinGainPct: p.stagnationMinGainPct,
      useUnderlyingInvalidation: false,
      minRsiForPut: 25,
      maxRsiForCall: 75,
      requireBenchmarkAlignment: false,
      minBenchmarkMovePct: 0.2,
    },
    {
      id: 'STRICT_RSI_35_65',
      name: 'Strict RSI (35/65)',
      description: 'Block oversold bearish (<35) and overbought bullish (>65) entries',
      ratchetTiers: p.baselineRatchetTiers,
      hardStopLossPct: p.defaultHardStopLossPct,
      stagnationCutoffMins: p.baselineStagnationMins,
      stagnationMinGainPct: p.stagnationMinGainPct,
      useUnderlyingInvalidation: false,
      minRsiForPut: 35,
      maxRsiForCall: 65,
      requireBenchmarkAlignment: false,
      minBenchmarkMovePct: 0.2,
    },
  ]

  const extra: StrategyVariantConfig[] =
    assetClass === 'INDEX_OPTION'
      ? []
      : [
          {
            id: 'BENCHMARK_ALIGNED',
            name: 'NIFTY Aligned Only',
            description: 'Block bearish entries when NIFTY > +0.20% and bullish when < -0.20%',
            ratchetTiers: p.baselineRatchetTiers,
            hardStopLossPct: p.defaultHardStopLossPct,
            stagnationCutoffMins: p.baselineStagnationMins,
            stagnationMinGainPct: p.stagnationMinGainPct,
            useUnderlyingInvalidation: false,
            minRsiForPut: 25,
            maxRsiForCall: 75,
            requireBenchmarkAlignment: true,
            minBenchmarkMovePct: 0.2,
          },
        ]

  const combined: StrategyVariantConfig = {
    id: 'COMBINED_DISCIPLINED',
    name: 'Combined Disciplined',
    description: `Tighter ${p.tightStagnationMins}m stagnation + RSI 32/68${assetClass === 'INDEX_OPTION' ? ' + underlying SL' : ' + NIFTY align'}`,
    ratchetTiers: p.baselineRatchetTiers,
    hardStopLossPct: isEquity ? p.tightHardStopLossPct : p.defaultHardStopLossPct,
    stagnationCutoffMins: p.tightStagnationMins,
    stagnationMinGainPct: p.stagnationMinGainPct,
    useUnderlyingInvalidation: !isEquity,
    minRsiForPut: 32,
    maxRsiForCall: 68,
    requireBenchmarkAlignment: assetClass !== 'INDEX_OPTION',
    minBenchmarkMovePct: 0.2,
  }

  return [...base, ...extra, combined, ...buildRiskGuardVariants(p)]
}

function buildRiskGuardVariants(p: AssetClassProfile): StrategyVariantConfig[] {
  const baseConfig = {
    ratchetTiers: p.baselineRatchetTiers,
    hardStopLossPct: p.defaultHardStopLossPct,
    stagnationCutoffMins: p.baselineStagnationMins,
    stagnationMinGainPct: p.stagnationMinGainPct,
    useUnderlyingInvalidation: false,
    minRsiForPut: 25,
    maxRsiForCall: 75,
    requireBenchmarkAlignment: false,
    minBenchmarkMovePct: 0.2,
  }

  return [
    {
      ...baseConfig,
      id: 'MIDDAY_CHOP_FILTER',
      name: 'Midday Chop Filter (11:00–13:00 IST)',
      description: `${p.label} baseline blocking new entries during 11:00–13:00 IST chop`,
      blockEntryWindowsIst: MIDDAY_CHOP_WINDOWS_IST,
    },
    {
      ...baseConfig,
      id: 'DAILY_LOSS_CAP_3K',
      name: 'Daily Loss Kill-Switch (-₹3,000)',
      description: `${p.label} baseline stopping new entries once daily realized P&L <= -₹3,000`,
      dailyMaxLossLimit: DEFAULT_DAILY_MAX_LOSS_LIMIT,
    },
    {
      ...baseConfig,
      id: 'MIDDAY_PLUS_LOSS_CAP',
      name: 'Midday Chop + -₹3K Loss Kill-Switch',
      description: `${p.label} baseline blocking 11:00–13:00 IST entries and capping daily realized loss at -₹3,000`,
      blockEntryWindowsIst: MIDDAY_CHOP_WINDOWS_IST,
      dailyMaxLossLimit: DEFAULT_DAILY_MAX_LOSS_LIMIT,
    },
  ]
}
