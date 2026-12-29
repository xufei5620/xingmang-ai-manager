import { describe, expect, it, vi } from 'vitest'
import type { AppSettings, AppSettingsUpdate } from '../../app-settings'
import { createSettingsMessages, describePayload, describeRestart } from './settings-messages'

const restartHint = { id: 1_798_000_000_000, codex: { cli: true, desktop: null, canRestartDesktop: false } } as const

function createFixture(initial: Partial<AppSettings> = {}, usage: boolean | null = true) {
  let stored = { version: 2, ...initial } as AppSettings
  const state = { usage }
  const updateStored = vi.fn(async (update: AppSettingsUpdate) => { stored = { ...stored, ...update } as AppSettings })
  const messages = createSettingsMessages({ readStored: () => stored, updateStored, readUsageSharing: () => state.usage })
  return {
    messages, updateStored, state,
    change(next: Partial<AppSettings>) { stored = { ...stored, ...next } },
    keys: async () => (await messages.read()).map(({ key, read }) => `${key}${read ? ' read' : ''}`),
  }
}

const told = { crashReportingNoticeShown: true, usageStatsNoticeShown: true } as const

describe('the remote pause notice', () => {
  it('shares an in-flight read and keeps other reminders when the disk is busy', async () => {
    const pending = vi.fn(async () => true).mockRejectedValueOnce(new Error('busy'))
    const markRead = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('disk full'))
    const messages = createSettingsMessages({
      readStored: () => ({ version: 2, ...told, toolRouteRestartHint: restartHint } as AppSettings),
      readUsageSharing: () => true, updateStored: vi.fn(), remoteNotice: { pending, markRead },
    })
    const updates = vi.fn()
    messages.subscribe(updates)
    const keys = async () => (await messages.read()).map(({ key }) => key)
    const restart = 'restart:1798000000000'
    expect(await keys()).toEqual([restart])
    const retry = Promise.all([keys(), keys()])
    messages.refresh()
    expect(updates).toHaveBeenLastCalledWith(null)
    const both = ['remote-paused', restart]
    expect(await retry).toEqual([both, both])
    expect(pending).toHaveBeenCalledTimes(2)
    await expect(messages.markRead!(both)).rejects.toThrow('disk full')
    expect(await keys()).toEqual(both)
    await messages.markRead!(both)
    messages.forget()
    expect(await keys()).toEqual([])
    messages.refresh()
    expect(updates).toHaveBeenLastCalledWith([])
    expect(markRead).toHaveBeenCalledTimes(2)
  })
})

describe('telling the customer what is sent', () => {
  it.each([
    [true, true, '会自动发送错误报告和匿名使用统计'],
    [true, false, '出错时会自动发送错误报告'],
    [false, true, '会自动发送匿名使用统计'],
  ] as const)('names enabled privacy choices and their exclusions when errors=%s and usage=%s', async (crashReporting, usage, title) => {
    const f = createFixture({ crashReporting }, usage)
    await expect(f.messages.read()).resolves.toMatchObject([{ title, detail: '不含对话、文件、账号和 API Key，可在设置中关闭' }])
  })

  it('says it once, leads to the page with the switches, and stays readable until the app closes', async () => {
    const f = createFixture()
    const [message] = await f.messages.read()
    expect(message).toMatchObject({ key: 'sending:both', category: 'announcement', read: false, target: { kind: 'settings', section: 'privacy' } })
    await f.messages.markRead!([message!.key])
    expect(f.updateStored).toHaveBeenCalledExactlyOnceWith({ version: 2, ...told })
    await expect(f.keys()).resolves.toEqual(['sending:both read'])
    await expect(createFixture(told).messages.read()).resolves.toEqual([])
  })

  it('leaves out what is off, already told, or not known yet', async () => {
    await expect(createFixture({ crashReporting: false }).keys()).resolves.toEqual(['sending:usage'])
    await expect(createFixture({}, false).keys()).resolves.toEqual(['sending:errors'])
    await expect(createFixture({ crashReportingNoticeShown: true }, false).keys()).resolves.toEqual([])
    const f = createFixture({ crashReportingNoticeShown: true }, null)
    await expect(f.keys()).resolves.toEqual([])
    f.state.usage = true
    await expect(f.keys()).resolves.toEqual(['sending:usage'])
  })

  it('does not count as told when it could not be written down, or when something else was read', async () => {
    const f = createFixture()
    await f.messages.markRead!(['restart:1'])
    expect(f.updateStored).not.toHaveBeenCalled()
    f.updateStored.mockRejectedValueOnce(new Error('disk full'))
    await expect(f.messages.markRead!(['sending:both'])).rejects.toThrow('disk full')
    await expect(f.keys()).resolves.toEqual(['sending:both'])
  })
})

describe('telling the customer to open tools again', () => {
  it('keeps the message after the main process drops it, until the customer has seen it', async () => {
    const f = createFixture(told)
    const seen = vi.fn()
    f.messages.subscribe(seen)
    f.change({ toolRouteRestartHint: restartHint })
    f.messages.refresh()
    expect(seen).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'restart:1798000000000', category: 'waiting', read: false, target: { kind: 'page', page: 'agents' } })])
    f.change({ toolRouteRestartHint: undefined })
    await expect(f.keys()).resolves.toEqual(['restart:1798000000000'])
    f.change({ toolRouteRestartHint: restartHint })
    await f.messages.markRead!(['restart:1798000000000'])
    await expect(f.keys()).resolves.toEqual([])
    f.change({ toolRouteRestartHint: { ...restartHint, id: restartHint.id + 1 } })
    await expect(f.keys()).resolves.toEqual(['restart:1798000000001'])
  })

  it('does not hand it to the next person', async () => {
    const f = createFixture({ ...told, toolRouteRestartHint: restartHint })
    await f.messages.read()
    f.change({ toolRouteRestartHint: undefined })
    f.messages.forget()
    await expect(f.messages.read()).resolves.toEqual([])
  })

  it('does not hand a chat that was too large to the next person either, though the main process still has it', async () => {
    const f = createFixture({ ...told, codexPayloadNotice: { id: 1_798_000_000_005, kind: 'locked' } })
    await expect(f.keys()).resolves.toEqual(['payload:1798000000005'])
    f.messages.forget()
    await expect(f.keys()).resolves.toEqual([])
    f.change({ codexPayloadNotice: { id: 1_798_000_000_006, kind: 'locked' } })
    await expect(f.keys()).resolves.toEqual(['payload:1798000000006'])
  })

  it('takes the reminder away when the customer turns it off, but not the one about a chat that was too large', async () => {
    const f = createFixture({ ...told, toolRouteRestartHint: restartHint })
    await expect(f.keys()).resolves.toHaveLength(1)
    f.change({ toolRouteRestartHints: false, toolRouteRestartHint: undefined })
    await expect(f.keys()).resolves.toEqual([])
    f.change({ toolRouteRestartHint: { ...restartHint, id: restartHint.id + 2, cause: 'payload-too-large' } })
    await expect(f.keys()).resolves.toEqual(['restart:1798000000002'])
  })

  it('names what is open, and only interrupts the customer for that', () => {
    const { id } = restartHint
    expect(describeRestart({ id, codex: { cli: true, desktop: 'darwin', canRestartDesktop: false }, grok: 'running' })).toMatchObject({ detail: '请退出并重新打开 Codex（命令行）、Codex 桌面端（按 ⌘Q 退出）、Grok' })
    expect(describeRestart(restartHint)?.quiet).toBeUndefined()
    for (const hint of [
      { id, codex: { cli: false, desktop: null, canRestartDesktop: false } },
      { id, grok: 'unknown' as const },
      { ...restartHint, cause: 'payload-too-large' as const },
    ]) expect(describeRestart(hint)?.quiet).toBe(true)
    expect(describeRestart({ id, gemini: 'unknown' })).toBeNull()
  })

  it('says a Codex conversation is too large without a second notice', async () => {
    const f = createFixture({ ...told, codexPayloadNotice: { id: 5, kind: 'locked' } })
    await expect(f.messages.read()).resolves.toMatchObject([{ key: 'payload:5', quiet: true, read: false, target: { kind: 'settings', section: 'network' } }])
    await f.messages.markRead!(['payload:5'])
    await expect(f.messages.read()).resolves.toEqual([])
    expect(describePayload({ id: 6, kind: 'nearing' }).title).toContain('快到')
  })
})
