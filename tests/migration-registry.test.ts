import fs from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { staticMigrationProvider } from '../src/db/migration-runner.js'

describe('staticMigrationProvider parity with src/db/migrations', () => {
  it('registers every migration file on disk and exposes callable up handlers', async () => {
    const migrationsDir = path.resolve(process.cwd(), 'src/db/migrations')
    const entries = await fs.readdir(migrationsDir)
    const diskMigrationNames = entries
      .filter((file) => file.endsWith('.ts'))
      .map((file) => file.slice(0, -3))
      .sort()

    const registeredMigrations = await staticMigrationProvider.getMigrations()
    const registeredKeys = Object.keys(registeredMigrations).sort()

    expect(registeredKeys).toEqual(diskMigrationNames)

    for (const key of registeredKeys) {
      expect(typeof registeredMigrations[key]?.up).toBe('function')
    }
  })
})
