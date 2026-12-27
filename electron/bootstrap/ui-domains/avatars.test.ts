import { describe, expect, it, vi } from 'vitest'
import { AvatarError, type AvatarStore } from '../../adapters/account-avatar'
import { savedAccountId } from '../../saved-accounts'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { avatarsDomain } from '../../ui-bridge/domains/avatars'
import { createAvatarsRuntime } from './avatars'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, nativeImage: { createFromBuffer: vi.fn() } }))

const linId = savedAccountId('https://xm.solov.cc', 7)

function createFixture(store: Partial<AvatarStore> = {}) {
  const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 3 }
  let current = true
  const given: AvatarStore = {
    read: vi.fn(async () => ({ kind: 'initial' as const })),
    write: vi.fn(async (_owner, avatar) => avatar),
    importLegacy: vi.fn(async (entries) => ({ imported: 0, skipped: entries.length })),
    ...store,
  }
  const executeJavaScript = vi.fn(async (): Promise<unknown> => [])
  const environment = {
    captureAccount: () => (current ? { lease, isCurrent: () => current } : null),
    mainWindow: () => ({ isDestroyed: () => false, webContents: { executeJavaScript } }),
    runtimeLog: { exception: vi.fn() },
  } as unknown as UiDomainEnvironment
  const runtime = createAvatarsRuntime(environment, given)
  const events = vi.fn()
  runtime.service.subscribe(events)
  return { ...runtime, store: given, events, executeJavaScript, switchAway() { current = false } }
}

describe('avatars domain', () => {
  it('reads and saves for the signed-in account and tells the interface', async () => {
    const f = createFixture()
    await expect(f.service.getAvatar()).resolves.toEqual({ ok: true, data: { kind: 'initial' } })
    expect(f.store.read).toHaveBeenCalledExactlyOnceWith(linId)
    await expect(f.service.setAvatar({ kind: 'preset', id: 'owl' })).resolves.toEqual({ ok: true, data: { kind: 'preset', id: 'owl' } })
    expect(f.store.write).toHaveBeenCalledExactlyOnceWith({ origin: 'https://xm.solov.cc', userId: 7 }, { kind: 'preset', id: 'owl' })
    expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'avatar-changed', sessionRevision: 3, avatar: { kind: 'preset', id: 'owl' } })
  })

  it('brings the avatars of the old interface along before the first read, once, and tries again after a failure', async () => {
    const entries = [{ name: 'xingmang-v2-avatar:a:7', value: 'owl' }]
    const f = createFixture()
    f.executeJavaScript.mockRejectedValueOnce(new Error('page is gone')).mockResolvedValue(entries)
    await expect(f.service.getAvatar()).resolves.toMatchObject({ ok: true })
    expect(f.store.importLegacy).not.toHaveBeenCalled()
    await f.service.getAvatar()
    await f.service.getAvatar()
    expect(f.store.importLegacy).toHaveBeenCalledExactlyOnceWith(entries)
    expect(vi.mocked(f.store.importLegacy).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.store.read).mock.invocationCallOrder[1])
  })

  it('sends no event once the account has changed or the domain is gone', async () => {
    const switched = createFixture({ write: async (_owner, avatar) => { switched.switchAway(); return avatar } })
    await expect(switched.service.setAvatar({ kind: 'initial' })).resolves.toMatchObject({ ok: true })
    expect(switched.events).not.toHaveBeenCalled()
    await expect(switched.service.getAvatar()).resolves.toMatchObject({ ok: false })
    const disposed = createFixture()
    disposed.dispose?.()
    await disposed.service.setAvatar({ kind: 'initial' })
    expect(disposed.events).not.toHaveBeenCalled()
  })

  it('keeps the account list usable when one avatar cannot be read', async () => {
    const f = createFixture({ read: async (id) => {
      if (id === linId) throw new AvatarError('UNREADABLE', '头像读取失败，可重新设置')
      return { kind: 'preset', id: 'crane' }
    } })
    await expect(f.service.getAvatar()).resolves.toMatchObject({ ok: false, error: { code: 'UNREADABLE', retryable: false } })
    const other = 'b'.repeat(64)
    await expect(f.service.listSavedAvatars({ savedAccountIds: [linId, other] })).resolves.toEqual({
      ok: true,
      data: [{ savedAccountId: linId, avatar: { kind: 'initial' } }, { savedAccountId: other, avatar: { kind: 'preset', id: 'crane' } }],
    })
  })

  it('leaves unexpected failures to the shared error reply', async () => {
    const f = createFixture({ read: async () => { throw new Error('/home/lin/secret') } })
    await expect(f.service.getAvatar()).rejects.toThrow()
  })

  it('refuses missing, extra and oversized fields', () => {
    const { setAvatar, listSavedAvatars, importLegacyAvatars } = avatarsDomain.methods
    const entry = { name: 'k', value: 'v' }
    expect(setAvatar.input({ kind: 'initial' })).toEqual({ kind: 'initial' })
    expect(listSavedAvatars.input({ savedAccountIds: [linId] })).toEqual({ savedAccountIds: [linId] })
    expect(importLegacyAvatars.input({ entries: [entry] })).toEqual({ entries: [entry] })
    for (const refused of [
      () => setAvatar.input({ kind: 'initial', extra: 1 }),
      () => setAvatar.input({}),
      () => listSavedAvatars.input({}),
      () => listSavedAvatars.input({ savedAccountIds: ['../x'] }),
      () => listSavedAvatars.input({ savedAccountIds: Array(17).fill(linId) }),
      () => listSavedAvatars.input({ savedAccountIds: [], extra: 1 }),
      () => importLegacyAvatars.input({}),
      () => importLegacyAvatars.input({ entries: [{ name: 'k' }] }),
      () => importLegacyAvatars.input({ entries: [{ ...entry, path: '/' }] }),
      () => importLegacyAvatars.input({ entries: Array(65).fill(entry) }),
      () => importLegacyAvatars.input({ entries: [{ name: 'k', value: 'v'.repeat(600 * 1024) }] }),
    ]) expect(refused).toThrow()
  })
})
