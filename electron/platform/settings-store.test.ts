import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PlatformSettingsStore } from './settings-store'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true })
})
const target = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-platform-test-'))
  roots.push(root)
  return path.join(root, 'platform-settings.json')
}

describe('isolated platform-settings.json', () => {
  it('serializes independent fields and writes valid UTF-8 without touching legacy settings', async () => {
    const file = target()
    const legacy = path.join(path.dirname(file), 'settings.json')
    fs.writeFileSync(legacy, 'legacy sentinel', 'utf8')
    const store = new PlatformSettingsStore(file, 'dark')
    expect(store.read()).toEqual({
      version: 1,
      themePreference: 'dark',
      highContrast: false,
    })
    await Promise.all([
      store.update({ themePreference: 'system' }),
      store.update({ highContrast: true }),
    ])
    expect(store.read()).toEqual({
      version: 1,
      themePreference: 'system',
      highContrast: true,
    })
    expect(fs.readFileSync(legacy, 'utf8')).toBe('legacy sentinel')
    expect(fs.readFileSync(file).subarray(0, 3)).not.toEqual(
      Buffer.from([239, 187, 191]),
    )
  })
  it('fills in switches a previous build never wrote instead of failing the whole read', async () => {
    const file = target()
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        themePreference: 'dark',
        highContrast: false,
        notifications: { install: true, balance: false, task: true },
      }),
      'utf8',
    )
    const store = new PlatformSettingsStore(file)
    expect(store.read().notifications).toEqual({
      install: true,
      balance: false,
      task: true,
      cliUpdate: true,
      announcement: true,
      spend: true,
      acceleration: true,
      cliTrouble: true,
      cliTurn: true,
    })
  })
  it('leaves the anonymous usage switch on until the customer turns it off', async () => {
    const file = target()
    const store = new PlatformSettingsStore(file)
    // Never touched: nothing is written, and the client reads that as on.
    expect(store.read().privacy).toBeUndefined()
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, themePreference: 'system', highContrast: false, privacy: {} }),
      'utf8',
    )
    expect(store.read().privacy).toEqual({ anonymousUsage: true })
    // An older file that kept the retired crash report switch next to it.
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, themePreference: 'system', highContrast: false, privacy: { anonymousUsage: false, crashReports: true } }),
      'utf8',
    )
    expect(store.read().privacy).toEqual({ anonymousUsage: false })
    await store.update({ highContrast: true })
    expect(store.read().privacy).toEqual({ anonymousUsage: false })
  })
  it('still rejects a switch whose value is not a boolean', () => {
    const file = target()
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        themePreference: 'dark',
        highContrast: false,
        notifications: { install: 'yes' },
      }),
      'utf8',
    )
    expect(() => new PlatformSettingsStore(file).read()).toThrow(
      '系统偏好开关值无法识别。',
    )
  })
  it('preserves malformed and future-version files instead of overwriting them', async () => {
    for (const content of [
      '{not json',
      '{"version":2,"themePreference":"system","highContrast":false}',
    ]) {
      const file = target()
      fs.writeFileSync(file, content, 'utf8')
      const store = new PlatformSettingsStore(file)
      await expect(store.update({ highContrast: true })).rejects.toThrow()
      expect(fs.readFileSync(file, 'utf8')).toBe(content)
    }
  })

  it('returns cached snapshots when file identity is unchanged and refreshes on external write', async () => {
    const file = target()
    const store = new PlatformSettingsStore(file, 'dark')
    await store.update({ themePreference: 'light' })
    const first = store.read()
    const second = store.read()
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, themePreference: 'system', highContrast: true }),
      'utf8',
    )
    expect(store.read()).toEqual({
      version: 1,
      themePreference: 'system',
      highContrast: true,
    })
  })
})
