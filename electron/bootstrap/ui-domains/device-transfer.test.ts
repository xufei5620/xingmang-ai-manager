import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppSettingsStore, defaultAppSettings, readTransferIndex } from '../../app-settings'
import { buildDataTransferFile, parseDataTransferFile } from '../../data-transfer'
import { PlatformSettingsStore } from '../../platform/settings-store'
import * as localData from '../../safe-local-data'
import { deviceDataDomain } from '../../ui-bridge/domains/device-data'
import { createDeviceDataRuntime } from './device-data'
import { transferOwner } from './device-transfer-archive'
import type { UiDomainEnvironment } from './types'

const dialogs = vi.hoisted(() => ({ showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }))
vi.mock('electron', () => ({ dialog: dialogs, shell: {} }))

const folders: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

const oldFile = {
  format: 'xingmang-data-transfer', version: 1, exportedAt: '2026-12-01T00:00:00.000Z',
  settings: { uiScale: '110', workspace: 'ignore' },
  conversations: [{ id: 'past', title: '旧对话', messages: [{ role: 'user', content: '旧电脑上的一句话' }] }],
}

async function fixture() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'xm-device-transfer-'))
  folders.push(root)
  const source = path.join(root, 'from-classic.json')
  const target = path.join(root, 'on-this-computer.json')
  await writeFile(source, JSON.stringify(oldFile))
  const data = path.join(root, 'private')
  await mkdir(data)
  const file = path.join(data, 'settings.json')
  const store = new AppSettingsStore(file, root)
  await store.write({ ...defaultAppSettings(root), uiScale: '90' })
  let lease = { siteId: 'xm' as 'xm' | 'api', userId: 11, sessionRevision: 1 }
  dialogs.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] })
  dialogs.showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })
  const environment = {
    userDataDirectory: data, runtimeLog: { exception: vi.fn(), log: vi.fn() },
    systemService: { readStoredConfig: () => store.read() },
    hostOptions: {
      storageUsage: {}, accountService: {}, externalShell: {}, onSettingsChanged: vi.fn(),
      chatHistory: { read: async () => ({ index: null, conversations: [] }) },
    },
    mainWindow: () => null,
    readAccountLease: () => lease,
    captureAccount: () => {
      const current = lease
      return { lease: current, isCurrent: () => current === lease }
    },
    nativeChat: { listConversations: async () => ({ ok: true, data: { items: [], hasMore: false, nextCursor: null } }) },
  } as unknown as UiDomainEnvironment
  const open = () => createDeviceDataRuntime(environment)!
  const runtime = open()
  async function choose() {
    const result = await runtime.service.chooseTransfer()
    if (!result.ok || !result.data) throw new Error(JSON.stringify(result))
    return result.data
  }
  async function importChat(title: string) {
    await writeFile(source, JSON.stringify({ ...oldFile, conversations: [{ ...oldFile.conversations[0], title }] }))
    const result = await runtime.service.importTransfer({ token: (await choose()).token, replaceSettings: false })
    expect(result).toMatchObject({ ok: true, data: { added: 1 } })
    const owner = transferOwner(lease)
    return path.join(data, 'transferred-chats', owner, readTransferIndex(file).archives[owner] + '.json')
  }
  return { root, data, file, store, source, target, open, runtime, service: runtime.service, choose, importChat, environment,
    switchAccount(siteId: 'xm' | 'api') { lease = { ...lease, siteId, sessionRevision: lease.sessionRevision + 1 } },
  }
}

describe('device data migration', () => {
  it('previews a 0.2.27 file without writing, keeps local settings by default and re-exports the imported text', async () => {
    const f = await fixture()
    const before = await readFile(f.file)
    const preview = await f.choose()
    expect(preview).toMatchObject({ conversations: 1, settings: ['界面缩放'] })
    expect(JSON.stringify(preview)).not.toContain(f.root)
    expect(JSON.stringify(preview)).not.toContain('旧电脑上的一句话')
    expect(await readFile(f.file)).toEqual(before)
    await expect(f.service.importTransfer({ token: preview.token, replaceSettings: false })).resolves.toMatchObject({ ok: true, data: { added: 1, settings: 0 } })
    expect(f.store.read().uiScale).toBe('90')
    const next = f.open().service
    const list = await next.listTransferred()
    if (!list.ok) throw new Error('missing archive')
    expect(list.data.items).toEqual([{ id: expect.any(String), title: '旧对话' }])
    await expect(next.readTransferred({ id: list.data.items[0].id })).resolves.toMatchObject({ ok: true, data: { messages: oldFile.conversations[0].messages } })
    await expect(next.exportTransfer({ settings: true, conversations: true })).resolves.toMatchObject({ ok: true, data: { conversations: 1 } })
    expect(parseDataTransferFile(await readFile(f.target, 'utf8'))).toMatchObject({
      settings: { uiScale: '90' },
      conversations: [{ title: '旧对话', messages: [{ id: expect.any(String), status: 'complete' }] }],
    })
  })

  it('never accepts a renderer path or an unconfirmed replacement value', () => {
    const { importTransfer, chooseTransfer, exportTransfer, cancelTransfer, readTransferred } = deviceDataDomain.methods
    expect(chooseTransfer.input).toBe('none')
    const token = '19ebde45-8888-4333-8222-112233445566'
    expect(() => importTransfer.input({ token, replaceSettings: 'false' })).toThrow()
    expect(() => importTransfer.input({ token, replaceSettings: true, settings: {} })).toThrow()
    expect(importTransfer.input({ token, replaceSettings: false })).toEqual({ token, replaceSettings: false })
    expect(() => cancelTransfer.input({ token: '../file' })).toThrow()
    expect(() => readTransferred.input({ id: '../file' })).toThrow()
    expect(() => exportTransfer.input({ settings: false, conversations: false })).toThrow()
    expect(() => exportTransfer.input({ settings: true, conversations: true, filePath: 'other' })).toThrow()
  })

  it('transfers the classic allowlist only after confirmation and fails closed on reuse', async () => {
    const f = await fixture()
    const platform = new PlatformSettingsStore(path.join(f.data, 'platform-settings.json'))
    await platform.update({ themePreference: 'light', privacy: { anonymousUsage: false } })
    await f.store.update({ version: 2, crashReporting: false, standingInstructions: '本机嘱咐' })
    const file = buildDataTransferFile(
      { ...defaultAppSettings('other-home'), theme: 'dark', largeText: true, standingInstructions: '别的嘱咐' },
      { conversations: oldFile.conversations, phrases: ['常用'] }, new Date(), true,
    )
    await writeFile(f.source, '\ufeff' + file)
    const { token, settings, excluded } = await f.choose()
    expect(settings).toEqual(['主题', '界面缩放', '大字'])
    expect(excluded).toEqual(expect.arrayContaining(['长期嘱咐', '匿名使用统计', '自动发送错误报告', '常用的话']))
    await writeFile(f.source, JSON.stringify(oldFile))
    await expect(f.service.importTransfer({ token, replaceSettings: true })).resolves.toMatchObject({ ok: true, data: { added: 1, settings: 3 } })
    expect(f.store.read()).toMatchObject({ workspace: f.root, largeText: true, crashReporting: false, standingInstructions: '本机嘱咐' })
    expect(platform.read()).toMatchObject({ themePreference: 'dark', privacy: { anonymousUsage: false } })
    await expect(f.service.importTransfer({ token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    const again = await f.choose()
    await expect(f.service.importTransfer({ token: again.token, replaceSettings: false })).resolves.toMatchObject({ ok: true, data: { added: 0, existing: 1 } })
    expect(f.environment.hostOptions.onSettingsChanged).toHaveBeenCalledOnce()
  })

  it('ignores canceled pickers, replaced previews, canceled previews and late confirmations', async () => {
    const f = await fixture()
    const before = await readFile(f.file)
    dialogs.showOpenDialog.mockResolvedValueOnce({ canceled: true })
    dialogs.showSaveDialog.mockResolvedValueOnce({ canceled: true })
    await expect(f.service.chooseTransfer()).resolves.toEqual({ ok: true, data: null })
    await expect(f.service.exportTransfer({ conversations: true, settings: true })).resolves.toEqual({ ok: true, data: null })
    const old = await f.choose()
    const next = await f.choose()
    await expect(f.service.cancelTransfer({ token: old.token })).resolves.toMatchObject({ data: { canceled: false } })
    await expect(f.service.importTransfer({ token: old.token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    await expect(f.service.cancelTransfer({ token: next.token })).resolves.toMatchObject({ data: { canceled: true } })
    await expect(f.service.importTransfer({ token: next.token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const expired = await f.choose()
    vi.advanceTimersByTime(10 * 60_000)
    vi.useRealTimers()
    await expect(f.service.importTransfer({ token: expired.token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    expect(await readFile(f.file)).toEqual(before)
    await expect(readFile(f.target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('checks login and preview lifetime even when the native picker returns late', async () => {
    const f = await fixture()
    dialogs.showOpenDialog.mockImplementationOnce(async () => {
      f.switchAccount('api')
      return { canceled: false, filePaths: [f.source] }
    })
    await expect(f.service.chooseTransfer()).resolves.toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    const preview = await f.choose()
    f.runtime.rendererReleased?.()
    await expect(f.service.importTransfer({ token: preview.token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    const switched = await f.choose()
    f.switchAccount('xm')
    await expect(f.service.importTransfer({ token: switched.token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    expect(f.store.read().uiScale).toBe('90')
  })

  it('isolates accounts with the same number across sites and keeps both histories through repeated imports', async () => {
    const f = await fixture()
    await f.service.importTransfer({ token: (await f.choose()).token, replaceSettings: false })
    const listing = await f.service.listTransferred()
    if (!listing.ok) throw new Error('missing first account')
    f.switchAccount('api')
    await expect(f.service.listTransferred()).resolves.toEqual({ ok: true, data: { items: [] } })
    await expect(f.service.readTransferred({ id: listing.data.items[0].id })).resolves.toMatchObject({ ok: false })
    await writeFile(f.source, JSON.stringify({ ...oldFile, conversations: [{ ...oldFile.conversations[0], title: '另一个账号' }] }))
    await expect(f.service.importTransfer({ token: (await f.choose()).token, replaceSettings: false })).resolves.toMatchObject({ ok: true, data: { added: 1 } })
    f.switchAccount('xm')
    await expect(f.open().service.listTransferred()).resolves.toEqual(listing)
  })

  it('keeps only the live and recoverable generations after incremental imports', async () => {
    const f = await fixture()
    const first = await f.importChat('第一段')
    await f.importChat('第二段')
    await f.importChat('第三段')
    await expect(readFile(first)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(f.open().service.listTransferred()).resolves.toMatchObject({
      ok: true, data: { items: [{ title: '第一段' }, { title: '第二段' }, { title: '第三段' }] },
    })
    await writeFile(f.file, await readFile(f.file + '.bak'))
    await expect(f.open().service.listTransferred()).resolves.toMatchObject({
      ok: true, data: { items: [{ title: '第一段' }, { title: '第二段' }] },
    })
  })

  it('retires old copies even after a settings write rotates the backup, without touching another site', async () => {
    const f = await fixture()
    const first = await f.importChat('第一段')
    const second = await f.importChat('第二段')
    f.switchAccount('api')
    const other = await f.importChat('另一个站')
    const otherBytes = await readFile(other)
    f.switchAccount('xm')
    await f.store.update({ version: 2, uiScale: '125' })
    const third = await f.importChat('第三段')
    expect(await readFile(other)).toEqual(otherBytes)
    await expect(readFile(first)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(Object.values(readTransferIndex(f.file + '.bak').archives)).toContain(path.basename(second, '.json'))
    expect(await readFile(second, 'utf8')).toContain('第二段')
    expect(await readFile(third, 'utf8')).toContain('第三段')
  })

  it('keeps a different history after restoring settings and importing new conversations', async () => {
    const f = await fixture()
    const first = await f.importChat('第一段')
    const fork = await f.importChat('回退前才有的对话')
    const original = await readFile(fork)
    await writeFile(f.file, await readFile(f.file + '.bak'))
    await f.importChat('回退后的第二段')
    await f.importChat('回退后的第三段')
    expect(await readFile(fork)).toEqual(original)
    await expect(readFile(first)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('leaves prior copies alone if the settings rename fails and prunes them on retry', async () => {
    const f = await fixture()
    const first = await f.importChat('第一段')
    const second = await f.importChat('第二段')
    const rename = localData.renameWithTransientRetry
    const blocked = vi.spyOn(localData, 'renameWithTransientRetry').mockImplementation(async (source, target, guard) => {
      if (target === f.file) throw new Error('interrupted')
      await rename(source, target, guard)
    })
    await writeFile(f.source, JSON.stringify(oldFile))
    await expect(f.service.importTransfer({ token: (await f.choose()).token, replaceSettings: false })).resolves.toMatchObject({ ok: false })
    blocked.mockRestore()
    expect(await readFile(first, 'utf8')).toContain('第一段')
    expect(await readFile(second, 'utf8')).toContain('第二段')
    await f.importChat('第三段')
    await expect(readFile(first)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['backup', 'modified', 'unreadable backup'])('checks the actual files after publishing before cleanup: %s', async (change) => {
    const f = await fixture()
    const first = await f.importChat('第一段')
    const saved = await readFile(f.file)
    await f.importChat('第二段')
    const rename = localData.renameWithTransientRetry
    vi.spyOn(localData, 'renameWithTransientRetry').mockImplementation(async (source, target, guard) => {
      await rename(source, target, guard)
      if (target !== f.file) return
      if (change === 'modified') await writeFile(first, 'modified')
      else await writeFile(f.file + '.bak', change === 'backup' ? saved : '{')
    })
    await f.importChat('第三段')
    expect(await readFile(first, 'utf8')).toContain(change === 'modified' ? 'modified' : '第一段')
  })

  it('leaves hard links alone without blocking removal of other obsolete copies', async () => {
    const f = await fixture()
    const first = await f.importChat('第一段')
    const second = await f.importChat('第二段')
    const saved = await readFile(first)
    await link(first, path.join(f.root, 'copy.json'))
    await f.importChat('第三段')
    await f.importChat('第四段')
    expect(await readFile(first)).toEqual(saved)
    await expect(readFile(second)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves unrelated bytes even at the exact name of an obsolete archive', async () => {
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 64 }), async (bytes) => {
      const f = await fixture()
      const first = await f.importChat('第一段')
      await f.importChat('第二段')
      await writeFile(first, bytes)
      await f.importChat('第三段')
      expect(await readFile(first)).toEqual(Buffer.from(bytes))
    }), { numRuns: 4 })
  })

  it('does not fail a committed import when cleanup fails and catches up on the next import', async () => {
    const f = await fixture()
    const first = await f.importChat('第一段')
    const second = await f.importChat('第二段')
    const busy = vi.spyOn(localData, 'removeSafeDataFileSync').mockImplementationOnce(() => { throw new Error('busy') })
    const third = await f.importChat('第三段')
    expect(busy).toHaveBeenCalledWith(first, expect.any(String))
    expect(await readFile(first, 'utf8')).toContain('第一段')
    await f.importChat('第四段')
    await expect(readFile(first)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(second)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(third, 'utf8')).toContain('第三段')
  })

  it.each(['switch', 'interrupt'])('keeps both sides of a migration unpublished at the last rename on %s', async (failure) => {
    const f = await fixture()
    const before = await readFile(f.file)
    const platform = new PlatformSettingsStore(path.join(f.data, 'platform-settings.json'))
    await platform.update({ themePreference: 'light' })
    await writeFile(f.source, JSON.stringify({ ...oldFile, settings: { theme: 'dark', uiScale: '110' } }))
    const { token } = await f.choose()
    const staged = vi.spyOn(localData, 'writeAtomicSafeUtf8File')
    const rename = localData.renameWithTransientRetry
    let reached = false
    vi.spyOn(localData, 'renameWithTransientRetry').mockImplementation(async (source, target, guard) => {
      if (target === f.file) {
        reached = true
        expect(platform.read().themePreference).toBe('light')
        if (failure === 'interrupt') throw new Error('simulated stop')
        f.switchAccount('api')
      }
      return rename(source, target, guard)
    })
    const result = await f.service.importTransfer({ token, replaceSettings: true })
    expect(reached).toBe(true)
    expect(result.ok).toBe(false)
    expect(await readFile(f.file)).toEqual(before)
    const pendingFile = staged.mock.calls.find(([target]) => target.includes('transferred-chats'))![0]
    await expect(readFile(pendingFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(platform.read().themePreference).toBe('light')
    f.switchAccount('xm')
    await expect(f.open().service.listTransferred()).resolves.toMatchObject({ data: { items: [] } })
  })

  it.each(['archive', 'theme'])('does not publish changed %s data during the final rename', async (part) => {
    const f = await fixture()
    await writeFile(f.source, JSON.stringify({ ...oldFile, settings: { theme: 'dark', uiScale: '110' } }))
    const { token } = await f.choose()
    const before = await readFile(f.file)
    const staged = vi.spyOn(localData, 'writeAtomicSafeUtf8File')
    const rename = localData.renameWithTransientRetry
    let changed = ''
    vi.spyOn(localData, 'renameWithTransientRetry').mockImplementation(async (source, target, guard) => {
      if (target === f.file) {
        const match = part === 'archive' ? 'transferred-chats' : 'platform-settings.json'
        changed = staged.mock.calls.find(([file]) => file.includes(match))![0]
        await writeFile(changed, 'changed')
      }
      return rename(source, target, guard)
    })
    const result = await f.service.importTransfer({ token, replaceSettings: true })
    expect(changed).toBeTruthy()
    expect(result.ok).toBe(false)
    expect(await readFile(f.file)).toEqual(before)
    expect(await readFile(changed, 'utf8')).toBe('changed')
  })

  it('does not replace choices changed after preview or import twice on a double click', async () => {
    const f = await fixture()
    const { token } = await f.choose()
    await f.store.update({ version: 2, uiScale: '125' })
    await expect(f.service.importTransfer({ token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    expect(f.store.read().uiScale).toBe('125')
    await expect(f.service.listTransferred()).resolves.toMatchObject({ data: { items: [] } })
    const input = { token: (await f.choose()).token, replaceSettings: true }
    const [first, second] = await Promise.all([f.service.importTransfer(input), f.service.importTransfer(input)])
    expect(second).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(first).toMatchObject({ ok: true, data: { added: 1, settings: 1 } })
    expect(f.store.read().uiScale).toBe('110')
  })

  it('rejects damaged or newer imports as a whole and never overwrites a damaged archive', async () => {
    const f = await fixture()
    for (const file of [
      Buffer.from([0xff, 0xfe]), JSON.stringify({ ...oldFile, version: 2 }),
      JSON.stringify({ ...oldFile, settings: { uiScale: 'bad' } }),
      JSON.stringify({ ...oldFile, conversations: [...oldFile.conversations, { messages: [null] }] }),
    ]) {
      await writeFile(f.source, file)
      const result = await f.service.chooseTransfer()
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).not.toContain(f.source)
    }
    await writeFile(f.source, JSON.stringify(oldFile))
    await f.service.importTransfer({ token: (await f.choose()).token, replaceSettings: false })
    const [[owner, digest]] = Object.entries(readTransferIndex(f.file).archives)
    const archive = path.join(f.data, 'transferred-chats', owner, digest + '.json')
    await writeFile(archive, '{}')
    await expect(f.service.importTransfer({ token: (await f.choose()).token, replaceSettings: true })).resolves.toMatchObject({ ok: false })
    expect(await readFile(archive, 'utf8')).toBe('{}')
    expect(f.store.read().uiScale).toBe('90')
  })

  it('exports only requested fields and round-trips the system theme without credentials or private preferences', async () => {
    const f = await fixture()
    const platform = new PlatformSettingsStore(path.join(f.data, 'platform-settings.json'))
    await platform.update({ themePreference: 'system' })
    await f.store.update({ version: 2, standingInstructions: '本机嘱咐' })
    await expect(f.service.exportTransfer({ conversations: false, settings: true })).resolves.toMatchObject({ ok: true })
    const raw = await readFile(f.target, 'utf8')
    expect(raw).not.toMatch(/本机嘱咐|workspace|crashReporting|anonymousUsage|transferIndex/)
    expect(parseDataTransferFile(raw)).toMatchObject({ conversations: [], followSystemTheme: true })
    await platform.update({ themePreference: 'light' })
    await writeFile(f.source, raw)
    const { token } = await f.choose()
    await expect(f.service.importTransfer({ token, replaceSettings: true })).resolves.toMatchObject({ ok: true, data: { settings: 1 } })
    expect(platform.read().themePreference).toBe('system')
  })

  it('announces draft-only classic conversations instead of discarding an entire import', async () => {
    const f = await fixture()
    await writeFile(f.source, JSON.stringify({
      ...oldFile, conversations: [...oldFile.conversations, { id: 'draft', title: '未发出', messages: [], draft: '草稿' }],
    }))
    const preview = await f.choose()
    expect(preview.conversations).toBe(1)
    expect(preview.excluded).toContain('未发送的草稿')
    await expect(f.service.importTransfer({ token: preview.token, replaceSettings: false })).resolves.toMatchObject({ ok: true, data: { added: 1 } })
  })
})
