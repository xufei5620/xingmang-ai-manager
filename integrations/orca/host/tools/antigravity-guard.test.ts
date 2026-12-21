import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import {
  antigravityConfigMalformedMessage, parseAntigravityConfig, type AntigravityConfigBlocks,
} from '../../../../electron/antigravity-config-file'
import { guardAntigravityInstall } from './antigravity-guard'

const userHome = '/isolated-tool-home'
const key = { key: 'fixture-only', group: 'gemini', models: ['test'] }
const gateway = { enabled: true, url: 'https://xm.solov.cc', wireProtocol: 'genai', apiKey: key.key }
const models = { list: [{ modelId: 'test' }] }

describe('Antigravity shared gateway protection during installation', () => {
  it('accepts an empty profile', async () => {
    const resolve = vi.fn(async () => key)
    const guarded = await guardAntigravityInstall(userHome, () => false, resolve, async () => ({}))
    await expect(guarded()).resolves.toBe(key)
    expect(resolve).toHaveBeenCalledOnce()
  })

  it.each([true, false])('never treats a known relay as consent to replace an account (present at start: %s)', async (initiallyPresent) => {
    const resolve = vi.fn(async () => key)
    const existing = { gateway, models }
    const read = vi.fn().mockResolvedValueOnce(initiallyPresent ? existing : {}).mockResolvedValue(initiallyPresent ? {} : existing)
    const guarded = await guardAntigravityInstall(userHome, () => false, resolve, read)
    await expect(guarded()).rejects.toThrow('已保留')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('lets a Google-only install proceed without accessing gateway data or asking for a key', async () => {
    const read = vi.fn()
    const resolve = vi.fn()
    let official = true
    const guarded = await guardAntigravityInstall(userHome, () => official, resolve, read)
    official = false
    await expect(guarded()).rejects.toThrow('Google')
    expect(read).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('keeps damaged files and never exposes a raw read error', async () => {
    const check = (read: () => Promise<AntigravityConfigBlocks>) => guardAntigravityInstall(userHome, () => false, vi.fn(), read)
    await expect(check(async () => { parseAntigravityConfig('{bad'); return {} })).rejects.toThrow(antigravityConfigMalformedMessage)
    await expect(check(async () => { throw new Error('private file path') })).rejects.toThrow(/^无法读取 Antigravity 的设置，已保留原配置。请检查后重试。$/)
  })

  it('refuses a custom gateway added during download before requesting a key', async () => {
    const resolve = vi.fn(async () => key)
    const read = vi.fn().mockResolvedValueOnce({}).mockResolvedValue({ gateway: { ...gateway, url: 'https://other.invalid' }, models })
    const guarded = await guardAntigravityInstall(userHome, () => false, resolve, read)
    await expect(guarded()).rejects.toThrow('已保留')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('refuses a new model list added during key lookup', async () => {
    let blocks: AntigravityConfigBlocks = {}
    const guarded = await guardAntigravityInstall(userHome, () => false, async () => {
      blocks = { models }
      return key
    }, async () => blocks)
    await expect(guarded()).rejects.toThrow('已保留')
  })

  it('keeps any custom model block without a recognized gateway', async () => {
    await fc.assert(fc.asyncProperty(fc.jsonValue(), async (custom) => {
      await expect(guardAntigravityInstall(userHome, () => false, vi.fn(), async () => ({ models: custom }))).rejects.toThrow('已保留')
    }))
  })
})
