import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as localData from '../safe-local-data'
import { commitDataTransfer } from '../app-settings'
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
  it('keeps the old theme until the transfer commits and carries the new one through unrelated saves', async () => {
    const file = target()
    const store = new PlatformSettingsStore(file)
    const other = new PlatformSettingsStore(file)
    await store.update({ themePreference: 'light', privacy: { anonymousUsage: false } })
    const abort = async () => { throw new Error('interrupted') }
    await expect(store.commitTransferTheme('light', 'dark', abort)).rejects.toThrow('interrupted')
    expect(other.read().themePreference).toBe('light')
    await store.commitTransferTheme('light', 'dark', async (themeBatch) => {
      expect(other.read().themePreference).toBe('light')
      await commitDataTransfer(path.join(path.dirname(file), 'settings.json'), {
        themeBatch, owner: 'c'.repeat(64), previous: undefined, archive: undefined, update: { version: 2, theme: 'dark' }, check() {},
      })
    })
    expect(other.read().themePreference).toBe('dark')
    await other.update({ highContrast: true })
    expect(store.read()).toMatchObject({ themePreference: 'dark', highContrast: true, privacy: { anonymousUsage: false } })
    await expect(store.commitTransferTheme('light', 'dark', vi.fn())).rejects.toThrow()
  })

  it('commits the usage batch with the switch without exposing it in public preferences', async () => {
    const file = target()
    const store = new PlatformSettingsStore(file)
    const other = new PlatformSettingsStore(file)
    const write = vi.spyOn(localData, 'writeAtomicSafeUtf8File')
    try {
      const prefs = await store.update({ privacy: { anonymousUsage: true } })
      const initial = JSON.parse(fs.readFileSync(file, 'utf8')).usageBatch
      expect(initial).toEqual(expect.any(String))
      expect(write).toHaveBeenCalledTimes(1)
      expect(store.readUsageBatch()).toBe(initial)
      expect(JSON.stringify([prefs, other.read()])).not.toContain(initial)
      await Promise.all([store.update({ privacy: { anonymousUsage: false } }), other.update({ themePreference: 'dark' })])
      expect(write).toHaveBeenCalledTimes(3)
      expect(store.readUsageBatch()).toBeNull()
      expect(fs.readFileSync(file, 'utf8')).not.toContain(initial)
      expect(other.read().privacy?.anonymousUsage).toBe(false)
      await other.update({ privacy: { anonymousUsage: true } })
      const fresh = store.readUsageBatch()
      expect(fresh).toEqual(expect.any(String))
      expect(fresh).not.toBe(initial)
      await store.update({ highContrast: true })
      expect(other.readUsageBatch()).toBe(fresh)
    } finally {
      write.mockRestore()
    }
  })

  it('initializes untouched and legacy preferences once and never repairs unreadable consent to on', async () => {
    for (const enabled of [undefined, true, false]) {
      const file = target()
      const store = new PlatformSettingsStore(file, 'dark')
      if (enabled !== undefined) {
        fs.writeFileSync(file, JSON.stringify({ version: 1, themePreference: 'dark', highContrast: false, privacy: { anonymousUsage: enabled } }))
      }
      await store.initializeUsageBatch()
      const batch = store.readUsageBatch()
      if (enabled === false) expect(batch).toBeNull()
      else expect(batch).toEqual(expect.any(String))
      await store.initializeUsageBatch()
      expect(store.readUsageBatch()).toBe(batch)
      expect(store.read().themePreference).toBe('dark')
      const valid = JSON.parse(fs.readFileSync(file, 'utf8'))
      for (const invalid of [{ usageBatch: 'invalid' }, { privacy: {} }, { privacy: { anonymousUsage: 1 } }]) {
        if (enabled === false && 'privacy' in invalid) continue
        fs.writeFileSync(file, JSON.stringify({ ...valid, ...invalid }))
        await store.initializeUsageBatch().catch(() => undefined)
        expect(store.readUsageBatch()).toBeNull()
      }
    }
  })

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
})
