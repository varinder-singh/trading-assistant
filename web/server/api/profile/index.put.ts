import { serverSupabaseUser } from '#supabase/server'
import { db } from '@core/db/database.js'
import { parseOptionalPositiveNumber } from '@core/execution/risk-budget.js'
import { encryptSecret } from '@core/utils/crypto.js'
import { sessionManager } from '@core/execution/session-manager.js'

export default defineEventHandler(async (event) => {
  const user = await serverSupabaseUser(event)
  if (!user) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }

  const userId = user.id || user.sub

  if (!userId) {
    throw createError({ statusCode: 400, statusMessage: 'User ID is missing from session' })
  }

  const body = await readBody(event)
  const {
    fullName,
    kiteApiKey,
    kiteApiSecret,
    allowedUniverses,
    stockOptionPreference,
    equityHoldingMode,
    indexOptionsCapital,
    equityCapital,
    stockOptionsCapital,
    indexOptionsRiskPerTrade,
    equityRiskPerTrade,
    stockOptionsRiskPerTrade,
    maxActivePositions,
    maxIndexPositions,
    maxDailyTrades,
    maxDailyLoss,
    enablePullbackEntry,
    enableUsMarket,
    alpacaTradingMode,
    alpacaApiKey,
    alpacaApiSecret,
    removeAlpaca,
  } = body

  if (fullName !== undefined && fullName !== null && typeof fullName !== 'string') {
    throw createError({ statusCode: 400, statusMessage: 'Invalid full name' })
  }

  if ((kiteApiKey && !kiteApiSecret) || (!kiteApiKey && kiteApiSecret)) {
    throw createError({ statusCode: 400, statusMessage: 'Both API Key and API Secret must be provided together' })
  }

  try {
    // Upsert logic for profile: allow saving trading/pool preferences even when fullName is empty
    const profileUpdates: any = {}
    if (typeof fullName === 'string' && fullName.trim().length > 0) {
      profileUpdates.fullName = fullName.trim()
    }
    const serializeOptNumber = (val: unknown) => {
      const parsed = parseOptionalPositiveNumber(val)
      return parsed === null ? null : String(parsed)
    }

    if (allowedUniverses !== undefined) profileUpdates.allowedUniverses = allowedUniverses
    if (stockOptionPreference !== undefined) profileUpdates.stockOptionPreference = stockOptionPreference
    if (equityHoldingMode !== undefined) profileUpdates.equityHoldingMode = equityHoldingMode
    if (indexOptionsCapital !== undefined) profileUpdates.indexOptionsCapital = serializeOptNumber(indexOptionsCapital)
    if (equityCapital !== undefined) profileUpdates.equityCapital = serializeOptNumber(equityCapital)
    if (stockOptionsCapital !== undefined) profileUpdates.stockOptionsCapital = serializeOptNumber(stockOptionsCapital)
    if (indexOptionsRiskPerTrade !== undefined) {
      profileUpdates.indexOptionsRiskPerTrade = serializeOptNumber(indexOptionsRiskPerTrade)
    }
    if (equityRiskPerTrade !== undefined) profileUpdates.equityRiskPerTrade = serializeOptNumber(equityRiskPerTrade)
    if (stockOptionsRiskPerTrade !== undefined) {
      profileUpdates.stockOptionsRiskPerTrade = serializeOptNumber(stockOptionsRiskPerTrade)
    }
    if (maxActivePositions !== undefined) profileUpdates.maxActivePositions = Number(maxActivePositions)
    if (maxIndexPositions !== undefined) profileUpdates.maxIndexPositions = Number(maxIndexPositions)
    if (maxDailyTrades !== undefined) profileUpdates.maxDailyTrades = Number(maxDailyTrades)
    if (maxDailyLoss !== undefined) profileUpdates.maxDailyLoss = serializeOptNumber(maxDailyLoss)
    if (enablePullbackEntry !== undefined) profileUpdates.enablePullbackEntry = Boolean(enablePullbackEntry)
    if (enableUsMarket !== undefined) profileUpdates.enableUsMarket = Boolean(enableUsMarket)
    if (alpacaTradingMode !== undefined) {
      profileUpdates.alpacaTradingMode = alpacaTradingMode === 'LIVE' ? 'LIVE' : 'PAPER'
    }

    if (Object.keys(profileUpdates).length > 0) {
      const existing = await db.selectFrom('profiles').select('id').where('id', '=', userId).executeTakeFirst()

      if (existing) {
        await db
          .updateTable('profiles')
          .set({
            ...profileUpdates,
            updatedAt: new Date().toISOString(),
          })
          .where('id', '=', userId)
          .execute()
      } else {
        await db
          .insertInto('profiles')
          .values({
            id: userId,
            fullName: fullName ? fullName.trim() : 'Trader',
            ...profileUpdates,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          })
          .execute()
      }

      const activeSession = sessionManager.getExistingSession(userId)
      if (activeSession) {
        activeSession.paperTrader.configurePool({
          maxActivePositions: profileUpdates.maxActivePositions,
          maxIndexPositions: profileUpdates.maxIndexPositions,
          maxDailyTrades: profileUpdates.maxDailyTrades,
          maxDailyLoss: profileUpdates.maxDailyLoss,
          indexOptionsCapital: profileUpdates.indexOptionsCapital,
          equityCapital: profileUpdates.equityCapital,
          stockOptionsCapital: profileUpdates.stockOptionsCapital,
          indexOptionsRiskPerTrade: profileUpdates.indexOptionsRiskPerTrade,
          equityRiskPerTrade: profileUpdates.equityRiskPerTrade,
          stockOptionsRiskPerTrade: profileUpdates.stockOptionsRiskPerTrade,
        })
      }
    }

    // Upsert logic for broker credentials
    if (kiteApiKey && kiteApiSecret) {
      const existingBroker = await db
        .selectFrom('brokerAccounts')
        .select('id')
        .where('userId', '=', userId)
        .where('brokerName', '=', 'zerodha')
        .executeTakeFirst()

      const encryptedSecret = encryptSecret(kiteApiSecret)

      if (existingBroker) {
        await db
          .updateTable('brokerAccounts')
          .set({
            apiKey: kiteApiKey,
            apiSecretEncrypted: encryptedSecret,
            updatedAt: new Date().toISOString(),
          })
          .where('id', '=', existingBroker.id)
          .execute()
      } else {
        await db
          .insertInto('brokerAccounts')
          .values({
            id: crypto.randomUUID(),
            userId: userId,
            brokerName: 'zerodha',
            brokerUserId: '', // Will be filled upon successful OAuth login
            accessToken: '', // Will be filled upon successful OAuth login
            apiKey: kiteApiKey,
            apiSecretEncrypted: encryptedSecret,
            isActive: false, // Remains false until successful OAuth login
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          })
          .execute()
      }
    }

    // Upsert or remove logic for Alpaca broker credentials
    if (removeAlpaca) {
      await db.deleteFrom('brokerAccounts').where('userId', '=', userId).where('brokerName', '=', 'alpaca').execute()
    } else if (alpacaApiKey && alpacaApiKey.trim().length > 0) {
      const existingAlpaca = await db
        .selectFrom('brokerAccounts')
        .select(['id', 'apiSecretEncrypted'])
        .where('userId', '=', userId)
        .where('brokerName', '=', 'alpaca')
        .executeTakeFirst()

      if (!alpacaApiSecret && !existingAlpaca?.apiSecretEncrypted) {
        throw createError({
          statusCode: 400,
          statusMessage: 'Both Alpaca API Key and API Secret must be provided together',
        })
      }

      const encryptedAlpacaSecret = alpacaApiSecret
        ? encryptSecret(alpacaApiSecret)
        : existingAlpaca?.apiSecretEncrypted

      const mode = alpacaTradingMode === 'LIVE' ? 'LIVE' : 'PAPER'

      if (existingAlpaca) {
        await db
          .updateTable('brokerAccounts')
          .set({
            apiKey: alpacaApiKey.trim(),
            apiSecretEncrypted: encryptedAlpacaSecret,
            accessToken: mode,
            isActive: true,
            updatedAt: new Date().toISOString(),
          })
          .where('id', '=', existingAlpaca.id)
          .execute()
      } else {
        await db
          .insertInto('brokerAccounts')
          .values({
            id: crypto.randomUUID(),
            userId: userId,
            brokerName: 'alpaca',
            brokerUserId: 'alpaca-user',
            accessToken: mode,
            apiKey: alpacaApiKey.trim(),
            apiSecretEncrypted: encryptedAlpacaSecret,
            publicToken: null,
            isActive: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          })
          .execute()
      }
    }

    const updatedProfile = await db.selectFrom('profiles').selectAll().where('id', '=', userId).executeTakeFirst()
    return { success: true, message: 'Profile updated successfully', profile: updatedProfile }
  } catch (error: any) {
    console.error('Error updating profile:', error)
    throw createError({
      statusCode: 500,
      statusMessage: `Failed to update profile: ${error.message || error}`,
    })
  }
})
