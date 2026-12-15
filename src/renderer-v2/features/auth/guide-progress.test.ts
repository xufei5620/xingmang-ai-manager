import { describe, expect, it } from 'vitest'
import { clearGuideLoginHandoff, clearGuideProgress, guideProgressKey, readGuideLoginHandoff, readGuideProgress, writeGuideLoginHandoff, writeGuideProgress } from './guide-progress'

function memoryStorage() {
  const entries = new Map<string, string>()
  return { entries, getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value) }, removeItem: (key: string) => { entries.delete(key) } }
}

describe('v2 guide resume ownership', () => {
  it('does not create a default selection while reading a fresh scope', () => {
    const storage = memoryStorage()
    expect(readGuideProgress(storage, 'site:7', 'win')).toBeNull()
    expect(storage.entries.size).toBe(0)
    expect(writeGuideProgress(storage, undefined, { route: 'chat', step: 'choose' })).toBe(true)
    expect(storage.entries.size).toBe(0)
  })
  it('stores a user selection and step under its exact account scope', () => {
    const storage = memoryStorage()
    expect(writeGuideProgress(storage, 'site:7', { route: 'grok', step: 'prepare' })).toBe(true)
    expect(readGuideProgress(storage, 'site:7', 'win')).toEqual({ route: 'grok', step: 'prepare' })
    expect(readGuideProgress(storage, 'site:8', 'win')).toBeNull()
    storage.setItem(guideProgressKey('site:8'), storage.getItem(guideProgressKey('site:7'))!)
    expect(readGuideProgress(storage, 'site:8', 'win')).toBeNull()
    clearGuideProgress(storage, 'site:7')
    expect(readGuideProgress(storage, 'site:7', 'win')).toBeNull()
    expect(storage.getItem(guideProgressKey('site:8'))).not.toBeNull()
  })
  it('ignores malformed and platform-incompatible progress without modifying it', () => {
    const storage = memoryStorage()
    writeGuideProgress(storage, 'site:7', { route: 'codexDesktop', step: 'ready' })
    expect(readGuideProgress(storage, 'site:7', 'linux')).toBeNull()
    const raw = '{invalid json'
    storage.setItem(guideProgressKey('site:7'), raw)
    expect(readGuideProgress(storage, 'site:7', 'win')).toBeNull()
    expect(storage.getItem(guideProgressKey('site:7'))).toBe(raw)
  })
  // 「做图、做视频」点了「下一步」就走完，只可能停在第一步。
  it('resumes the images-and-videos choice only on the first step', () => {
    const storage = memoryStorage()
    writeGuideProgress(storage, 'site:7', { route: 'create', step: 'choose' })
    expect(readGuideProgress(storage, 'site:7', 'linux')).toEqual({ route: 'create', step: 'choose' })
    writeGuideProgress(storage, 'site:7', { route: 'create', step: 'ready' })
    expect(readGuideProgress(storage, 'site:7', 'win')).toBeNull()
  })
  // Gemini CLI 下线（yoyo 2026-10-14）：上次停在它那一条的，引导不能再把它选上，回到推荐项重新开始。
  it('treats progress saved on the retired Gemini route as unreadable on every platform', () => {
    const storage = memoryStorage()
    const raw = JSON.stringify({ version: 1, owner: 'site:7', route: 'gemini', step: 'prepare' })
    storage.setItem(guideProgressKey('site:7'), raw)
    for (const platform of ['win', 'mac', 'linux'] as const) expect(readGuideProgress(storage, 'site:7', platform)).toBeNull()
    expect(storage.getItem(guideProgressKey('site:7'))).toBe(raw)
  })
  it('keeps a guide usable when local storage is unavailable', () => {
    expect(readGuideProgress(null, 'site:7', 'win')).toBeNull()
    expect(writeGuideProgress(null, 'site:7', { route: 'chat', step: 'prepare' })).toBe(false)
    expect(() => clearGuideProgress(null, 'site:7')).not.toThrow()
  })
})

// 「登录后安装」（yoyo 2026-12-13「装前登录字」）：没登录时还不知道是哪个账号，单记一份；登好以后十分钟内回到「准备工具」。
describe('v2 guide login handoff', () => {
  it('brings a tool route back to the prepare step within ten minutes of the login', () => {
    const storage = memoryStorage()
    writeGuideLoginHandoff(storage, { route: 'codexDesktop', step: 'prepare' }, 1_000)
    expect(readGuideLoginHandoff(storage, 'win', 1_000 + 9 * 60_000)).toEqual({ route: 'codexDesktop', step: 'prepare' })
    expect(readGuideLoginHandoff(storage, 'win', 1_000 + 11 * 60_000)).toBeNull()
    expect(readGuideLoginHandoff(storage, 'win', 0)).toBeNull()
    expect(readGuideLoginHandoff(storage, 'linux', 1_000)).toBeNull()
    clearGuideLoginHandoff(storage)
    expect(readGuideLoginHandoff(storage, 'win', 1_000)).toBeNull()
    expect(storage.entries.size).toBe(0)
  })
  it('never resumes a step or route that cannot install anything', () => {
    const storage = memoryStorage()
    for (const progress of [{ route: 'chat', step: 'prepare' }, { route: 'create', step: 'prepare' }, { route: 'claude', step: 'choose' }, { route: 'chat', step: 'connect' }, { route: 'gemini', step: 'prepare' }]) {
      storage.setItem('xingmang-ui-v2:guide-login-handoff', JSON.stringify({ version: 1, at: 1_000, ...progress }))
      expect(readGuideLoginHandoff(storage, 'win', 1_000)).toBeNull()
    }
    storage.setItem('xingmang-ui-v2:guide-login-handoff', '{invalid json')
    expect(readGuideLoginHandoff(storage, 'win', 1_000)).toBeNull()
  })
  // 接手 #2375 的 F1：后两步上的「登录账号」「前往登录」登好以后也回到那个工具、那一步，不再回第一步。
  it('brings a tool route back to the connect or ready step it logged in from', () => {
    const storage = memoryStorage()
    for (const step of ['connect', 'ready'] as const) {
      writeGuideLoginHandoff(storage, { route: 'codex', step }, 1_000)
      expect(readGuideLoginHandoff(storage, 'win', 1_000)).toEqual({ route: 'codex', step })
    }
  })
  it('stays out of the per-account progress and survives having no local storage', () => {
    const storage = memoryStorage()
    writeGuideLoginHandoff(storage, { route: 'grok', step: 'prepare' }, 1_000)
    expect(readGuideProgress(storage, 'site:7', 'win')).toBeNull()
    expect(() => writeGuideLoginHandoff(null, { route: 'grok', step: 'prepare' })).not.toThrow()
    expect(readGuideLoginHandoff(null, 'win')).toBeNull()
    expect(() => clearGuideLoginHandoff(null)).not.toThrow()
  })
})
