import { describe, expect, it } from 'vitest'
import type { CodeWorkbenchConversation, CodeWorkbenchSnapshot } from '../../../core/code-workbench-contract'
import { shouldReloadChanges, toChangesState, toCodeProject, toCodeTasks, toCodeTools, toProviderId, toRecentWorks, toRunningWorks } from './code-data'

const now = new Date('2026-12-26T12:00:00.000Z')

function conversation(conversationId: string, state: CodeWorkbenchConversation['state'], updatedAt = '2026-12-26T11:59:30.000Z', change: Partial<CodeWorkbenchConversation> = {}): CodeWorkbenchConversation {
  return { conversationId, providerId: 'codex', title: conversationId, state, createdAt: updatedAt, updatedAt, ...change }
}

function snapshot(conversations: readonly CodeWorkbenchConversation[] = [], lastUsedAt = now.toISOString()): CodeWorkbenchSnapshot {
  return { projects: [{ projectId: 'p1', name: '小店', folderLabel: '文档/小店', conversations, layout: null, lastUsedAt }], tasks: [] }
}

describe('coding page data', () => {
  it('uses the same customer names in the tool list and the new window menu', () => {
    expect(toCodeTools([], snapshot()).map(({ name, fullName }) => [name, fullName])).toEqual([
      ['DeepSeek', 'DeepSeek'], ['Codex', 'Codex'], ['Claude Code', 'Claude Code'],
    ])
  })

  it('keeps the reason on an unavailable installed tool only', () => {
    const unavailableReason = '当前账号没有可用模型。'
    const options = [{ id: 'codex', availability: 'not-configured', unavailableReason }, { id: 'claude', availability: 'ready', unavailableReason }] as const
    const tools = toCodeTools(options, snapshot())
    expect(tools[0]).toMatchObject({ id: 'codex', unavailable: true, unavailableReason })
    expect(tools[1]).not.toHaveProperty('unavailableReason')
  })

  it('offers every tool until the list is known, then only those this computer can use', () => {
    expect(toCodeTools([], snapshot()).map(({ id, installed }) => [id, installed])).toEqual([['deepseek', true], ['codex', true], ['claude-code', true]])
    const options = [{ id: 'codex', availability: 'ready' }, { id: 'claude', availability: 'not-installed' }, { id: 'dsh', availability: 'unsupported-on-platform' }] as const
    expect(toCodeTools(options, snapshot()).map(({ id, installed }) => [id, installed])).toEqual([['codex', true], ['claude-code', false]])
    const down = [{ id: 'codex', availability: 'ready' }, { id: 'claude', availability: 'not-configured' }, { id: 'dsh', availability: 'unavailable' }] as const
    expect(toCodeTools(down, snapshot()).map(({ id, installed, unavailable }) => [id, installed, unavailable])).toEqual([['deepseek', true, true], ['codex', true, undefined], ['claude-code', true, true]])
    const used = snapshot([conversation('a', 'done', undefined, { providerId: 'dsh' })])
    expect(toCodeTools(options, used).map(({ id }) => id)).toContain('deepseek')
    expect(['deepseek', 'codex', 'claude-code', 'grok'].map((id) => toProviderId(id as 'codex'))).toEqual(['dsh', 'codex', 'claude', undefined])
  })

  it('puts projects unused for a week below, and newer conversations first', () => {
    expect(toCodeProject(snapshot().projects[0], now)).not.toHaveProperty('older')
    expect(toCodeProject(snapshot([], '2026-12-10T00:00:00.000Z').projects[0], now)).toMatchObject({ older: true })
    const project = toCodeProject(snapshot([conversation('old', 'stopped', '2026-12-20T00:00:00.000Z'), conversation('new', 'awaiting-answer')]).projects[0], now)
    expect(project.conversations.map(({ id, state }) => [id, state])).toEqual([['new', 'answer'], ['old', 'idle']])
  })

  it('lists what is running, waiting or recently stopped, never what was not started', () => {
    const works = toRunningWorks(snapshot([
      conversation('idle', 'idle'), conversation('asks', 'awaiting-answer'), conversation('stopped-long-ago', 'failed', '2026-12-01T00:00:00.000Z'),
      conversation('broke', 'failed', undefined, { detail: '网络中断' }), conversation('wants', 'awaiting-approval', undefined, { approval: { requestId: 'r1', runsCommand: true } }),
      conversation('cut', 'stopped', undefined, { hasProgress: false }),
      ...Array.from({ length: 30 }, (_, index) => conversation(`done-${index}`, 'done')),
    ]), now)
    expect(works.filter(({ state }) => state === 'done')).toHaveLength(20)
    expect(works.filter(({ state }) => state !== 'done')).toMatchObject([
      { id: 'asks', state: 'running', detail: '等待回答' }, { id: 'broke', state: 'failed', detail: '网络中断', hasProgress: undefined }, { id: 'wants', state: 'approval', approval: { requestId: 'r1', runsCommand: true }, projectName: '小店' }, { id: 'cut', state: 'stopped', hasProgress: false },
    ])
    expect(toRecentWorks(snapshot([conversation('idle', 'idle'), conversation('a', 'done')]), now)).toEqual([{ id: 'a', toolId: 'codex', title: 'a', projectName: '小店', timeLabel: '刚刚' }])
  })

  it('names the project of a task and leaves out one whose project is gone', () => {
    const tasks = [
      { taskId: 't1', projectId: 'p1', title: '改颜色', state: 'running', providerId: 'claude', updatedAt: now.toISOString() },
      { taskId: 't2', projectId: 'gone', title: '别的', state: 'todo', updatedAt: now.toISOString() },
    ] as const
    expect(toCodeTasks({ ...snapshot(), tasks }, now)).toEqual([{ id: 't1', title: '改颜色', projectName: '小店', projectIcon: 'folder', state: 'running', toolId: 'claude-code', timeLabel: '刚刚' }])
  })

  it('names the pending tool even before the new conversation exists', () => {
    const task = { taskId: 't1', projectId: 'p1', title: '改颜色', state: 'todo', assigningTo: 'claude', updatedAt: now.toISOString() } as const
    expect(toCodeTasks({ ...snapshot(), tasks: [task] }, now)).toMatchObject([{ state: 'todo', assigningTo: 'Claude Code' }])
  })

  it('says why a changed file has no lines', () => {
    const file = { changeId: 'c1', name: 'a.png', kind: 'modified', added: 0, removed: 0, lines: [], viewed: true } as const
    const state = toChangesState({ status: 'ready', truncated: true, files: [{ ...file, hidden: 'binary' }, { ...file, changeId: 'c2', truncated: true }] })
    expect(state).toMatchObject({ status: 'ready', truncated: true, files: [{ id: 'c1', viewed: true, notice: '该文件不是文本，无法显示改动' }, { id: 'c2', truncated: true }] })
    expect(toChangesState({ status: 'unsupported', reason: 'git-missing' })).toEqual({ status: 'unsupported', reason: 'git-missing' })
  })

  it('keeps the file change kind and hunk boundaries and explains blocked previews', () => {
    const file = { name: 'a.txt', added: 0, removed: 0, lines: [], viewed: false } as const
    const lines = [{ kind: 'added', number: 1, text: 'a' }, { kind: 'context', number: 40, text: 'b', hunkStart: true }] as const
    const state = toChangesState({ status: 'ready', truncated: false, files: [
      { ...file, changeId: 'c1', kind: 'modified', added: 1, lines },
      { ...file, changeId: 'c2', name: 'b.txt', kind: 'deleted', hidden: 'encoding' },
      { ...file, changeId: 'c3', name: 'c.txt', kind: 'added', hidden: 'linked' },
    ] })
    expect(state).toMatchObject({ files: [
      { kind: 'modified', lines },
      { kind: 'deleted', notice: expect.stringContaining('UTF-8') },
      { kind: 'added', notice: expect.stringContaining('硬链接') },
    ] })
  })

  it('reloads when a conversation pauses or ends, even if its timestamp stays the same, but not while it runs', () => {
    const running = conversation('a', 'running')
    const waiting = conversation('a', 'awaiting-approval', undefined, { approval: { requestId: 'r1', runsCommand: true } })
    const done = conversation('other', 'done', now.toISOString())
    for (const state of ['done', 'failed', 'stopped', 'awaiting-answer', 'awaiting-approval'] as const) {
      expect(shouldReloadChanges([done, running], [done, conversation('a', state)])).toBe(true)
    }
    expect(shouldReloadChanges([waiting], [{ ...waiting, approval: { requestId: 'r2', runsCommand: true } }])).toBe(true)
    expect(shouldReloadChanges([waiting], [{ ...waiting, title: '改名了' }])).toBe(false)
    expect(shouldReloadChanges([waiting], [running])).toBe(false)
    expect(shouldReloadChanges([done], [running])).toBe(false)
    expect(shouldReloadChanges([running], [{ ...running, detail: '正在读文件' }])).toBe(false)
  })

  it('explains a full new file preview separately from a single oversized file', () => {
    const file = { changeId: 'c1', name: 'last.txt', kind: 'added', added: 0, removed: 0, lines: [], viewed: false, hidden: 'preview-limit' } as const
    const state = toChangesState({ status: 'ready', truncated: false, files: [file] })
    expect(state).toMatchObject({ status: 'ready', files: [{ previewLimited: true, notice: '新文件合计超过预览上限，本次未显示这个文件的改动' }] })
    if (state.status === 'ready') expect(state.files[0]).not.toHaveProperty('tooLarge')
  })

  it('flags only the oversized file and keeps the neighbouring diff readable', () => {
    const file = { changeId: 'c1', name: 'large.txt', kind: 'modified', added: 0, removed: 0, lines: [], viewed: false } as const
    const lines = [{ kind: 'added', number: 1, text: 'hello' }] as const
    const state = toChangesState({ status: 'ready', truncated: false, files: [{ ...file, hidden: 'too-large' }, { ...file, changeId: 'c2', name: 'small.txt', added: 1, lines }] })
    expect(state).toMatchObject({ status: 'ready', truncated: false, files: [{ id: 'c1', notice: '文件过大，无法显示改动', tooLarge: true }, { id: 'c2', lines }] })
    if (state.status === 'ready') {
      expect(state.files[1]).not.toHaveProperty('notice')
      expect(state.files[1]).not.toHaveProperty('tooLarge')
    }
  })
})
