import { describe, expect, it } from 'vitest'
import { describeTime, findConversation, followOpenProjects, groupByTime, isProjectBusy, pickShown, readBusy, readOtherTools, readProjectMarks } from './tool-column-view'
import type { ColumnTool, ToolConversation, ToolConversations, ToolProject } from './types'

const now = new Date(2025, 11, 26, 16, 20)

function conversation(id: string, extra: Partial<ToolConversation> = {}): ToolConversation {
  return { id, title: id, updatedAt: now.toISOString(), ...extra }
}
function project(id: string, conversations: ReadonlyArray<ToolConversation>, extra: Partial<ToolProject> = {}): ToolProject {
  return { id, name: id, conversations, total: conversations.length, ...extra }
}
function ready(projects: ReadonlyArray<ToolProject>, pinned: ReadonlyArray<ToolConversation> = []): ToolConversations {
  return { status: 'ready', pinned, projects, recent: projects.flatMap(({ conversations }) => conversations) }
}
const numbered = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => conversation(`${prefix}${index}`))

describe('which conversations a folder lists first', () => {
  const orders = project('orders', numbered('o', 9))

  it('lists the latest five until the customer asks for the rest', () => {
    expect(pickShown(orders, false, undefined).map(({ id }) => id)).toEqual(['o0', 'o1', 'o2', 'o3', 'o4'])
    expect(pickShown(orders, true, undefined)).toHaveLength(9)
  })

  it('keeps the open conversation in sight even when it is an old one, without listing it twice', () => {
    expect(pickShown(orders, false, 'o7').map(({ id }) => id)).toEqual(['o0', 'o1', 'o2', 'o3', 'o4', 'o7'])
    expect(pickShown(orders, false, 'o2')).toHaveLength(5)
  })
})

describe('what a folded folder says about its conversations', () => {
  it('shows the most urgent one, including those that were not read yet', () => {
    const inside = [conversation('a', { status: 'running' }), conversation('b', { status: 'waiting' })]
    expect(readProjectMarks(project('orders', inside)).status).toBe('waiting')
    expect(readProjectMarks(project('orders', [conversation('a')], { status: 'running' })).status).toBe('running')
    expect(readProjectMarks(project('orders', [conversation('a')])).status).toBeUndefined()
  })

  it('keeps an unseen answer marked until the main process confirms it was read', () => {
    const inside = [conversation('a', { unread: true }), conversation('b', { openInNativeApp: true })]
    expect(readProjectMarks(project('orders', inside))).toEqual({ status: undefined, openInNativeApp: true, unread: true })
    expect(readProjectMarks(project('orders', [inside[0]]))).toMatchObject({ openInNativeApp: false, unread: true })
    expect(readProjectMarks(project('orders', [{ ...inside[0], unread: false }, inside[1]]))).toMatchObject({ openInNativeApp: true, unread: false })
  })

  it('blocks removing while anything inside is still running or waiting for the customer', () => {
    expect(isProjectBusy(project('orders', [conversation('a'), conversation('b', { status: 'running' })]))).toBe(true)
    expect(isProjectBusy(project('orders', [conversation('a')], { status: 'waiting' }))).toBe(true)
    expect(isProjectBusy(project('orders', [conversation('a')]))).toBe(false)
    expect(readBusy(undefined)).toBeUndefined()
  })
})

describe('what the name of the tool on screen says about the others', () => {
  const tools: ReadonlyArray<ColumnTool> = [
    { id: 'codex', name: 'Codex', logo: 'openai', status: 'waiting', unread: true },
    { id: 'claude', name: 'Claude Code', logo: 'claude-code', unread: true },
    { id: 'dsh', name: 'DeepSeek', logo: 'deepseek', unread: true },
  ]

  it('names the tools that wait for the customer first, then those with an answer nobody saw', () => {
    expect(readOtherTools(tools, 'claude')).toEqual({ marks: { status: 'waiting' }, label: 'Codex 待确认' })
    expect(readOtherTools(tools, 'codex')).toEqual({ marks: { unread: true }, label: 'Claude Code、DeepSeek 有新回答' })
  })

  it('stays quiet about its own tool and about others that are only at work', () => {
    expect(readOtherTools([tools[0], { ...tools[1], unread: false, status: 'running' }], 'codex')).toBeUndefined()
  })
})

describe('which folders stand open', () => {
  const list = ready([project('orders', numbered('o', 2)), project('site', numbered('s', 2))])

  it('opens the folder of the conversation on screen, or the first one when there is none', () => {
    expect(followOpenProjects(undefined, list, 's1', undefined)?.ids).toEqual(['site'])
    expect(followOpenProjects(undefined, list, undefined, undefined)?.ids).toEqual(['orders'])
    expect(followOpenProjects(undefined, list, undefined, 'site')?.ids).toEqual(['site'])
  })

  it('leaves earlier folders open when the customer moves to another one, so the list does not jump', () => {
    const first = followOpenProjects(undefined, list, 'o0', undefined)
    expect(followOpenProjects(first, list, 's0', undefined)?.ids).toEqual(['orders', 'site'])
  })

  it('does not reopen a folder the customer closed while the same conversation stays on screen', () => {
    const first = followOpenProjects(undefined, list, 'o0', undefined)
    const closed = first && { ...first, ids: [] }
    expect(followOpenProjects(closed, list, 'o0', undefined)).toBe(closed)
  })

  it('waits for the list instead of deciding on an empty one', () => {
    expect(followOpenProjects(undefined, { status: 'loading' }, 'o0', undefined)).toBeUndefined()
  })
})

describe('finding a conversation for its card', () => {
  it('looks in the pinned ones, the folders and the search results', () => {
    const list = ready([project('orders', [conversation('a')])], [conversation('pinned')])
    expect(findConversation(list, [], 'pinned')?.id).toBe('pinned')
    expect(findConversation(list, [], 'a')?.id).toBe('a')
    expect(findConversation({ status: 'loading' }, [conversation('found')], 'found')?.id).toBe('found')
    expect(findConversation(list, [], 'missing')).toBeUndefined()
  })
})

describe('ordering by time', () => {
  const at = (day: number, hour = 9) => new Date(2025, 11, day, hour).toISOString()

  it('cuts the list at calendar days, leaves out empty spans and keeps the given order inside', () => {
    const groups = groupByTime([conversation('a', { updatedAt: at(26, 0) }), conversation('b', { updatedAt: at(25, 23) }), conversation('c', { updatedAt: at(19) }), conversation('d', { updatedAt: at(18) })], now)
    expect(groups.map(({ label, conversations }) => [label, conversations.map(({ id }) => id)])).toEqual([['今天', ['a']], ['昨天', ['b']], ['7 天内', ['c']], ['30 天内', ['d']]])
  })

  it('never drops a conversation, even with a clock ahead of this computer or an unreadable time', () => {
    const groups = groupByTime([conversation('ahead', { updatedAt: at(28) }), conversation('unreadable', { updatedAt: 'not a time' })], now)
    expect(groups.map(({ label, conversations }) => [label, conversations.length])).toEqual([['今天', 1], ['更早', 1]])
  })

  it('adds the clock to anything older than an hour so rows of one day can be told apart', () => {
    expect(describeTime(new Date(2025, 11, 26, 16, 20).toISOString(), now)).toBe('刚刚')
    expect(describeTime(at(25, 9), now)).toMatch(/09:00$/)
    expect(describeTime('not a time', now)).toBe('')
  })
})
