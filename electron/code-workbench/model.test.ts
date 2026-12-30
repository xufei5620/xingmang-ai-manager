import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CODE_WORKBENCH_LIMITS as limits } from '../ui-bridge/core/code-workbench-contract'
import { deriveTitle, labelFolder, parseWorkbench, serializeWorkbench, settleLayout, toSnapshot, type WorkbenchData } from './model'

const time = '2026-12-26T00:00:00.000Z'
const folder = path.resolve('/work/小店')

function workbench(): WorkbenchData {
  return {
    projects: [{
      projectId: 'p1', path: folder, lastUsedAt: time, viewedChangeIds: ['c1'],
      layout: { windowIds: ['chat-1'], focusedId: 'chat-1', panel: 'changes', panelWidth: 400 },
      conversations: [{
        conversationId: 'chat-1', providerId: 'codex', title: '改首页', untitled: false, state: 'awaiting-approval',
        detail: '一步', approval: { requestId: 'r1', runsCommand: true }, createdAt: time, updatedAt: time,
      }],
    }],
    tasks: [{ taskId: 't1', projectId: 'p1', title: '改颜色', done: false, updatedAt: time }],
  }
}

function reread(data: WorkbenchData, change: (stored: { projects: Array<Record<string, unknown>>; tasks: Array<Record<string, unknown>> }) => void = () => undefined) {
  const stored = JSON.parse(JSON.stringify(serializeWorkbench(data)))
  change(stored)
  return parseWorkbench(stored)
}

describe('code workbench file', () => {
  it('reads back what it wrote, without the step and the command that were on screen', () => {
    const data = reread(workbench())!
    expect(data.projects[0]).toMatchObject({ path: folder, layout: { windowIds: ['chat-1'], panel: 'changes' }, viewedChangeIds: ['c1'] })
    expect(data.projects[0].conversations[0]).toEqual({
      conversationId: 'chat-1', providerId: 'codex', title: '改首页', untitled: false, state: 'awaiting-approval', createdAt: time, updatedAt: time,
    })
    expect(data.tasks).toEqual(workbench().tasks)
  })

  it('treats a file with anything unreadable in it as damaged', () => {
    const changes: Array<Parameters<typeof reread>[1]> = [
      ({ projects }) => { projects[0].path = 'relative/folder' },
      ({ projects }) => { projects[0].path = `${folder}\0` },
      ({ projects }) => { projects[0].projectId = '../p1' },
      ({ projects }) => { projects.push(projects[0]) },
      ({ projects }) => { projects[0].conversations = [{}] },
      ({ projects }) => { projects[0].viewedChangeIds = [1] },
      ({ projects }) => { projects[0].removed = 'yes' },
      ({ projects }) => { (projects[0].conversations as Array<Record<string, unknown>>)[0].hasProgress = 1 },
      ({ tasks }) => { tasks[0].projectId = 'nobody' },
      ({ tasks }) => { tasks.push(tasks[0]) },
      ({ tasks }) => { tasks[0].title = 'x'.repeat(limits.maxTaskTitleLength + 1) },
    ]
    for (const change of changes) expect(reread(workbench(), change)).toBeNull()
  })

  it.each(['part@name', 'a..b', ' c1', 'c1 ', 'a'.repeat(129)])('refuses to read or write an invalid change identifier %s', (changeId) => {
    const data = workbench()
    expect(reread(data, ({ projects }) => { projects[0].viewedChangeIds = [changeId] })).toBeNull()
    data.projects[0].viewedChangeIds = [changeId]
    expect(() => serializeWorkbench(data)).toThrow('改动')
  })

  it('keeps the projects of a newer version that had other panels', () => {
    expect(reread(workbench(), ({ projects }) => { projects[0].layout = { windowIds: [], panel: 'terminal' } })?.projects[0].layout).toEqual({ windowIds: [] })
  })
})

describe('code workbench layout', () => {
  it('drops windows of conversations that are gone, repeated or too many', () => {
    const ids = Array.from({ length: limits.maxWindows + 3 }, (_, index) => `chat-${index}`)
    expect(settleLayout({ windowIds: ['gone', 'chat-1', 'chat-1'], focusedId: 'gone', maximizedId: 'chat-1' }, new Set(ids))).toEqual({
      windowIds: ['chat-1'], maximizedId: 'chat-1',
    })
    expect(settleLayout({ windowIds: ids }, new Set(ids)).windowIds).toHaveLength(limits.maxWindows)
  })
})

describe('what the customer sees', () => {
  it('names a conversation after the first line and never after a secret', () => {
    expect(deriveTitle('\n\n  把  首页\t改成蓝色 \n第二行')).toBe('把 首页 改成蓝色')
    expect([...deriveTitle('字'.repeat(100))!]).toHaveLength(40)
    expect(deriveTitle(' \n ')).toBeNull()
    expect(deriveTitle(`用 sk-${'a1B2'.repeat(10)} 试一下`)).toBeNull()
  })

  it('labels a folder with its last two levels and leaves the user name out', () => {
    const home = path.resolve('/users/someone')
    expect(labelFolder(path.join(home, 'shop'), home)).toBe(`个人文件夹${path.sep}shop`)
    expect(labelFolder(path.join(home.toUpperCase(), 'shop'), home)).toBe(`个人文件夹${path.sep}shop`)
    expect(labelFolder(path.join(home, 'Documents', 'shop'), home)).toBe(`文档${path.sep}shop`)
    expect(labelFolder(path.resolve('/shop'), home)).toBe(`${path.parse(path.resolve('/')).root}shop`)
  })

  it('puts the latest project first and gives no full path', () => {
    const data = workbench()
    data.projects.push({ ...data.projects[0], projectId: 'p2', path: path.resolve('/work/官网'), lastUsedAt: '2026-12-27T00:00:00.000Z' })
    const snapshot = toSnapshot(data, path.resolve('/users/someone'))
    expect(snapshot.projects.map(({ name }) => name)).toEqual(['官网', '小店'])
    expect(snapshot.projects[0]).not.toHaveProperty('path')
    expect(snapshot.projects[0]).not.toHaveProperty('viewedChangeIds')
    expect(snapshot.projects[0].conversations[0]).not.toHaveProperty('untitled')
  })
})
