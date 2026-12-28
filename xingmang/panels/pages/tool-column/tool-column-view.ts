import { mostUrgent, type MarkStatus } from '../../ui/marks'
import { formatClock } from '../conversation/format'
import { formatUpdatedAt } from '../history/history-list'
import type { ColumnTool, TalkMarks, ToolConversation, ToolConversations, ToolProject } from './types'

const firstCount = 5

/** 先给最近的几条；正看着的那条排在后面时也带上，不然左边找不到自己在哪。 */
export function pickShown({ conversations }: ToolProject, showsAll: boolean, activeId: string | undefined): ReadonlyArray<ToolConversation> {
  return showsAll ? conversations : conversations.filter(({ id }, index) => index < firstCount || id === activeId)
}

/** 正看着的那条，新回答就在右边，不用再提醒。 */
export function readTalkMarks({ id, status, openInNativeApp, unread }: ToolConversation, activeId: string | undefined): TalkMarks {
  return { status, openInNativeApp, unread: unread && id !== activeId }
}

/** 文件夹收着时亮出里面最急的一件。 */
export function readProjectMarks({ status, conversations }: ToolProject, activeId: string | undefined): TalkMarks {
  const marks = conversations.map((conversation) => readTalkMarks(conversation, activeId))
  return {
    status: mostUrgent([status, ...marks.map((each) => each.status)]),
    openInNativeApp: marks.some(({ openInNativeApp }) => openInNativeApp),
    unread: marks.some(({ unread }) => unread),
  }
}

/** 换工具的菜单收着时也要知道别的工具在等：先说等客户处理的，再说有新回答的。只是正在做的不用客户过去，不亮。 */
export function readOtherTools(tools: ReadonlyArray<ColumnTool>, currentId: string): { marks: TalkMarks; label: string } | undefined {
  const others = tools.filter(({ id }) => id !== currentId)
  const waiting = others.filter(({ status }) => status === 'waiting')
  const answered = others.filter(({ unread }) => unread)
  const describe = (found: ReadonlyArray<ColumnTool>, what: string) => `${found.map(({ name }) => name).join('、')} ${what}`
  if (waiting.length > 0) return { marks: { status: 'waiting' }, label: describe(waiting, '待确认') }
  return answered.length > 0 ? { marks: { unread: true }, label: describe(answered, '有新回答') } : undefined
}

/** 正在做的、等客户处理的，移走以后就没地方看、没地方答了。 */
export function readBusy(status: MarkStatus | undefined): 'waiting' | 'running' | undefined {
  return status === 'waiting' || status === 'running' ? status : undefined
}

/** 里面有一条还没完，整个文件夹就先不能移走。 */
export function isProjectBusy({ status, conversations }: ToolProject): boolean {
  return [status, ...conversations.map((conversation) => conversation.status)].some((each) => readBusy(each) !== undefined)
}

export function findProject(list: ToolConversations, conversationId: string | undefined): ToolProject | undefined {
  return list.status === 'ready' ? list.projects.find(({ conversations }) => conversations.some(({ id }) => id === conversationId)) : undefined
}

export function findConversation(list: ToolConversations, found: ReadonlyArray<ToolConversation>, id: string): ToolConversation | undefined {
  const listed = list.status === 'ready' ? [...list.pinned, ...list.projects.flatMap(({ conversations }) => conversations), ...list.recent] : []
  return [...listed, ...found].find((conversation) => conversation.id === id)
}

export interface OpenedProjects {
  /** 上一次照着谁展开的。它没变就不动，客户自己收起来的不会又弹开。 */
  readonly place: string
  readonly ids: ReadonlyArray<string>
}

/**
 * 只有正看着的那个文件夹自己展开。换到别的文件夹时原来展开的不收：收起来下面整列会往上跳。
 * 哪一个都不是（置顶的、刚进来）时，展开最前面那个，只在什么都没展开过的时候。
 */
export function followOpenProjects(opened: OpenedProjects | undefined, list: ToolConversations, activeId: string | undefined, startingIn: string | undefined): OpenedProjects | undefined {
  if (list.status !== 'ready') return opened
  const projectId = startingIn ?? findProject(list, activeId)?.id
  const place = `${projectId ?? ''} ${activeId ?? ''}`
  if (opened?.place === place) return opened
  const next = projectId ?? (opened ? undefined : list.projects[0]?.id)
  const ids = opened?.ids ?? []
  return { place, ids: next === undefined || ids.includes(next) ? ids : [...ids, next] }
}

/** 刚刚、几分钟前就这么写；再早的带上几点几分，同一天里的几条才分得出先后。 */
export function describeTime(updatedAt: string, now: Date): string {
  const day = formatUpdatedAt(updatedAt, now)
  return day === '' || day === '刚刚' || day.endsWith('分钟前') ? day : `${day} ${formatClock(updatedAt)}`
}

export interface TimeGroup {
  label: string
  conversations: ReadonlyArray<ToolConversation>
}

function daysAgo(updatedAt: string, now: Date): number {
  const date = new Date(updatedAt)
  const dayOf = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / 86_400_000
  return Number.isNaN(date.getTime()) ? Infinity : dayOf(now) - dayOf(date)
}

/** 按时间排时分成几段，空的不列。每一段里保持给的先后。 */
export function groupByTime(conversations: ReadonlyArray<ToolConversation>, now: Date): ReadonlyArray<TimeGroup> {
  const spans: ReadonlyArray<readonly [label: string, from: number, to: number]> = [['今天', -Infinity, 0], ['昨天', 1, 1], ['7 天内', 2, 7], ['30 天内', 8, 30], ['更早', 31, Infinity]]
  return spans.flatMap(([label, from, to]) => {
    const inside = conversations.filter(({ updatedAt }) => {
      const days = daysAgo(updatedAt, now)
      return days >= from && days <= to
    })
    return inside.length > 0 ? [{ label, conversations: inside }] : []
  })
}
