import { describe, expect, it, vi } from 'vitest'
import type { TeamworkSnapshot } from '../../../../core/teamwork-contract'
import { hasTeamworkDraft, teamworkDraftsOf } from './drafts'
import type { TeamworkDomains } from './teamwork-session'
import { watchPageDrafts } from '../../page-drafts'

function storage() {
  const listFollowUpDrafts = vi.fn<TeamworkDomains['teamwork']['listFollowUpDrafts']>().mockResolvedValue({ ok: true, data: [] })
  const saveFollowUpDraft = vi.fn<TeamworkDomains['teamwork']['saveFollowUpDraft']>().mockResolvedValue({ ok: true, data: null })
  return { listFollowUpDrafts, saveFollowUpDraft }
}

function fixture() {
  let count = 0
  const session = {}
  return { session, drafts: teamworkDraftsOf(session, () => `id-${count += 1}`) }
}

describe('unsent teamwork messages', () => {
  it('releases the renderer on a save receipt even after the conversation has unmounted', async () => {
    const { session, drafts } = fixture()
    const reports: boolean[] = []
    const stop = watchPageDrafts(session, (busy) => reports.push(busy))
    const close = drafts.connect('a', storage(), () => undefined)
    await vi.waitFor(() => expect(drafts.read('a').loading).toBe(false))
    drafts.change('a', '补充')
    close()
    expect(reports).toEqual([false, true])
    await vi.waitFor(() => expect(reports).toEqual([false, true, false]))
    stop()
  })

  it('warn on leaving only while something this account wrote is not on disk', async () => {
    const { session, drafts } = fixture()
    const { listFollowUpDrafts, saveFollowUpDraft } = storage()
    const connect = (id: string) => drafts.connect(id, { listFollowUpDrafts, saveFollowUpDraft }, () => undefined)
    expect(hasTeamworkDraft({})).toBe(false)
    drafts.change('b', '   ')
    expect(hasTeamworkDraft(session)).toBe(false)

    connect('a')
    await vi.waitFor(() => expect(drafts.read('a').loading).toBe(false))
    drafts.change('a', '再加一张表')
    expect(hasTeamworkDraft(session)).toBe(true)
    expect(hasTeamworkDraft({})).toBe(false)
    await vi.waitFor(() => expect(hasTeamworkDraft(session)).toBe(false))
    expect(teamworkDraftsOf(session).read('a').text).toBe('再加一张表')

    saveFollowUpDraft.mockResolvedValue({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '磁盘已满', retryable: true } })
    drafts.change('a', '再加两张表')
    await vi.waitFor(() => expect(drafts.read('a').saveWarning).toMatch(/未能保存/))
    expect(hasTeamworkDraft(session)).toBe(true)
    drafts.change('a', '')
    expect(hasTeamworkDraft(session)).toBe(false)
  })

  it('stay quiet about a draft read back from this computer', async () => {
    const { session, drafts } = fixture()
    const { listFollowUpDrafts, saveFollowUpDraft } = storage()
    listFollowUpDrafts.mockResolvedValue({ ok: true, data: [{ conversationId: 'a', text: '上次写的', clientRequestId: 'saved' }] })
    drafts.connect('a', { listFollowUpDrafts, saveFollowUpDraft }, () => undefined)
    await vi.waitFor(() => expect(drafts.read('a').text).toBe('上次写的'))
    expect(hasTeamworkDraft(session)).toBe(false)
  })

  it('are still there after leaving and coming back, each with its own teamwork', () => {
    const { session, drafts } = fixture()
    drafts.change('a', '金额保留两位小数')
    expect(teamworkDraftsOf(session).read('a').text).toBe('金额保留两位小数')
    expect(drafts.read('b').text).toBe('')
  })

  it('are not shown to the next account', () => {
    const { drafts } = fixture()
    drafts.change('a', '上一个人写的')
    expect(teamworkDraftsOf({}).read('a').text).toBe('')
  })

  it('keep their id until they change, so that a retry is not a second message', () => {
    const { drafts } = fixture()
    drafts.change('a', '再改一下')
    const { requestId } = drafts.read('a')
    expect(drafts.read('a').requestId).toBe(requestId)
    drafts.change('a', '再改两下')
    expect(drafts.read('a').requestId).not.toBe(requestId)
  })

  it('go away once sent, unless they were edited in the meantime', async () => {
    const { drafts } = fixture()
    const send = async () => ({ ok: true as const, data: { conversationId: 'a', teamworkId: 'team' } as TeamworkSnapshot })
    drafts.change('a', '第一句')
    const first = drafts.read('a')
    await drafts.send('a', 'team', send)
    expect(drafts.read('a').text).toBe('')
    expect(drafts.read('a').requestId).not.toBe(first.requestId)
    drafts.change('a', '第二句')
    const second = drafts.send('a', 'team', send)
    drafts.change('a', '第二句，补充')
    await second
    expect(drafts.read('a').text).toBe('第二句，补充')
  })

  it('restores just this conversation with its id, persists each edit immediately and clears an empty one', async () => {
    const { drafts } = fixture()
    const api = storage()
    api.listFollowUpDrafts.mockResolvedValue({ ok: true, data: [
      { conversationId: 'b', clientRequestId: 'elsewhere', text: '别人那句' },
      { conversationId: 'a', clientRequestId: 'original', text: '  写到一半  ' },
    ] })
    const stop = drafts.connect('a', api, vi.fn())
    await vi.waitFor(() => expect(drafts.read('a')).toMatchObject({ requestId: 'original', text: '  写到一半  ' }))
    expect(api.saveFollowUpDraft).not.toHaveBeenCalled()
    drafts.change('a', '补充一句')
    const { requestId } = drafts.read('a')
    expect(requestId).not.toBe('original')
    expect(api.saveFollowUpDraft).toHaveBeenCalledExactlyOnceWith({ conversationId: 'a', clientRequestId: requestId, text: '补充一句' })
    drafts.change('a', '')
    expect(api.saveFollowUpDraft).toHaveBeenLastCalledWith({ conversationId: 'a', clientRequestId: drafts.read('a').requestId, text: '' })
    stop()
  })

  it('ignores the previous API’s delayed read after renewal and a delayed save failure after a newer edit', async () => {
    const { drafts } = fixture()
    const old = storage()
    let finish!: () => void
    old.listFollowUpDrafts.mockImplementation(async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return { ok: true, data: [{ conversationId: 'a', clientRequestId: 'stale', text: '原来' }] }
    })
    drafts.connect('a', old, vi.fn())()
    const next = storage()
    const stop = drafts.connect('a', next, vi.fn())
    await vi.waitFor(() => expect(drafts.read('a').loading).toBe(false))
    let reject!: (error: Error) => void
    next.saveFollowUpDraft.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    drafts.change('a', '稍早')
    drafts.change('a', '最近')
    finish()
    reject(new Error('gone'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(drafts.read('a').text).toBe('最近')
    expect(drafts.read('a').saveWarning).toBeUndefined()
    stop()
  })

  it('keeps an unsaved edit across navigation, warns and retries saving with the next API', async () => {
    const { drafts } = fixture()
    const old = storage()
    old.saveFollowUpDraft.mockRejectedValueOnce(new Error('gone'))
    const stop = drafts.connect('a', old, vi.fn())
    await vi.waitFor(() => expect(drafts.read('a').loading).toBe(false))
    drafts.change('a', '保留')
    stop()
    await vi.waitFor(() => expect(drafts.read('a').saveWarning).toContain('未能保存'))
    const next = storage()
    drafts.connect('a', next, vi.fn())
    expect(next.saveFollowUpDraft).toHaveBeenCalledExactlyOnceWith({ conversationId: 'a', text: '保留', clientRequestId: drafts.read('a').requestId })
    await vi.waitFor(() => expect(drafts.read('a').saveWarning).toBeUndefined())
  })

  it('does not silently lose a failed save when sending was refused before the write replied', async () => {
    const { drafts } = fixture()
    const api = storage()
    let fail!: (error: Error) => void
    api.saveFollowUpDraft.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
      .mockRejectedValueOnce(new Error('gone'))
    drafts.connect('a', api, vi.fn())
    await vi.waitFor(() => expect(drafts.read('a').loading).toBe(false))
    drafts.change('a', '只统计今天')
    const original = drafts.read('a')
    const pending = drafts.send('a', 'team', async () => ({ ok: false, error: { customerMessage: '任务已停止' } }))
    fail(new Error('gone'))
    expect(await pending).toBe(false)
    await vi.waitFor(() => expect(drafts.read('a').saveWarning).toContain('未能保存'))
    expect(drafts.read('a')).toMatchObject({ text: original.text, requestId: original.requestId })
  })

  it('keeps the editor usable after a bridge throws before returning a promise', async () => {
    const { drafts } = fixture()
    drafts.change('a', '保留原文')
    const original = drafts.read('a')
    expect(await drafts.send('a', 'team', () => { throw new Error('gone') })).toBe(false)
    expect(drafts.read('a')).toMatchObject({ text: original.text, requestId: original.requestId, sending: false })
  })

  it('keeps the check-first notice through an edit and restart when the send was not confirmed', async () => {
    const { drafts } = fixture()
    const api = storage()
    drafts.connect('a', api, vi.fn())
    await vi.waitFor(() => expect(drafts.read('a').loading).toBe(false))
    drafts.change('a', '原话')
    const send = vi.fn(async () => { throw new Error('gone') })
    await drafts.send('a', 'team', send)
    drafts.change('a', '原话。')
    expect(drafts.read('a').notice).toContain('核对')
    const last = api.saveFollowUpDraft.mock.calls.at(-1)![0]
    api.listFollowUpDrafts.mockResolvedValue({ ok: true, data: [last] })
    const restarted = fixture().drafts
    restarted.connect('a', api, vi.fn())
    await vi.waitFor(() => expect(restarted.read('a').text).toBe('原话。'))
    expect(restarted.read('a').notice).toContain('核对')
    restarted.change('a', '')
    expect(restarted.read('a').notice).toBeUndefined()
    expect(send).toHaveBeenCalledOnce()
  })

  it('keeps local text when an initially unreadable draft becomes available', async () => {
    const { drafts } = fixture()
    const api = storage()
    api.listFollowUpDrafts.mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce({ ok: true, data: [{ conversationId: 'a', text: '旧字', clientRequestId: 'old' }] })
    const stop = drafts.connect('a', api, vi.fn())
    await vi.waitFor(() => expect(drafts.read('a').saveWarning).toContain('未能读取'))
    drafts.change('a', '新字')
    expect(api.saveFollowUpDraft).not.toHaveBeenCalled()
    stop()
    drafts.connect('a', api, vi.fn())
    await vi.waitFor(() => expect(drafts.read('a').text).toBe('旧字\n新字'))
    expect(api.saveFollowUpDraft).toHaveBeenCalledExactlyOnceWith({ conversationId: 'a', text: '旧字\n新字', clientRequestId: drafts.read('a').requestId })
  })
})
