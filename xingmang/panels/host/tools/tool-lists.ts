import type { ChatBridgeService, ChatConversationSummary, ChatDomainEvent, ChatErrorCode, ChatProjectSummary, ChatUpdateProjectInput, UiResult } from '../../../core/index'
import { createObservable } from '../observable'

/** 一个 AI 工具的全部对话，和它们各在哪个项目里。 */
export interface ToolList {
  readonly status: 'loading' | 'failed' | 'ready'
  /** 最近用过的在前。 */
  readonly conversations: ReadonlyArray<ChatConversationSummary>
  readonly projects: ReadonlyArray<ChatProjectSummary>
  /** 客户从这一栏移除了的项目里的那些，还在历史对话里。 */
  readonly removedIds: ReadonlySet<string>
  /** 最近一次没读成的原因，没说原因是空的。已经 `ready` 的，列着的还是上一次读到的。 */
  readonly problem?: string
}

export type ToolListsState = Readonly<Record<string, ToolList>>

export type ToolListsChat = Pick<ChatBridgeService, 'listProjects' | 'listConversations' | 'updateProject' | 'subscribe'>

/** `NO_ANSWER`：主程序没回话。 */
export type Reply<TData> = UiResult<TData, ChatErrorCode | 'NO_ANSWER'>
type Conversations = ReadonlyArray<ChatConversationSummary>
type Projects = ReadonlyArray<ChatProjectSummary>
/** null 是移除了。 */
type Changes = ReadonlyMap<string, ChatConversationSummary | null>
type ReadPage<TItem> = (cursor?: string) => Promise<Reply<{ readonly items: ReadonlyArray<TItem>; readonly nextCursor: string | null }>>

const blankList: ToolList = { status: 'loading', conversations: [], projects: [], removedIds: new Set() }
const pageSize = 200
const maximumAttempts = 6
const noAnswer: Reply<never> = { ok: false, error: { code: 'NO_ANSWER', customerMessage: '', retryable: true } }

async function readPages<TItem>(read: ReadPage<TItem>): Promise<Reply<{ readonly items: ReadonlyArray<TItem>; readonly paged: boolean }>> {
  const items: TItem[] = []
  let cursor: string | undefined
  while (true) {
    const page = await read(cursor).catch(() => noAnswer)
    if (!page.ok) return page
    items.push(...page.data.items)
    const { nextCursor } = page.data
    if (nextCursor === null || nextCursor === cursor) return { ok: true, data: { items, paged: cursor !== undefined } }
    cursor = nextCursor
  }
}

function byUpdatedAt(left: ChatConversationSummary, right: ChatConversationSummary): number {
  return right.updatedAt.localeCompare(left.updatedAt) || right.conversationId.localeCompare(left.conversationId)
}

/** 同一条翻页时可能碰到两次，只留一次。 */
function merge(conversations: Conversations, changes: Changes = new Map()): Conversations {
  const latest = new Map<string, ChatConversationSummary | null>(conversations.map((summary) => [summary.conversationId, summary]))
  for (const [id, summary] of changes) latest.set(id, summary)
  return [...latest.values()].filter((summary) => summary !== null).sort(byUpdatedAt)
}

interface Check {
  /** 归组里没有的：客户把那个项目移除了，或者是没读到。 */
  readonly unplaced: ReadonlyArray<string>
  /** 归组里有、对话里却没有的：翻页时漏掉了。 */
  readonly skipped: boolean
}

function check(conversations: Conversations, projects: Projects, changes: Changes): Check {
  const placed = new Set(projects.flatMap(({ conversationIds }) => conversationIds))
  const listed = new Set(conversations.map(({ conversationId }) => conversationId))
  return {
    unplaced: [...listed].filter((id) => !placed.has(id)),
    skipped: [...placed].some((id) => !listed.has(id) && changes.get(id) !== null),
  }
}

/** 一个工具正在读的那一次，和这中间听到的。 */
interface Reading {
  turn: number
  active: boolean
  /** 翻了几遍都没读准，下次有动静时再整份读。 */
  unsure: boolean
  /** 这一遍开始以后变过的，以事件为准：读到的那一份可能是变之前的。 */
  heard: Map<string, ChatConversationSummary | null>
  /** 上次读成以后变过的，没读成时靠它补上。 */
  missed: Map<string, ChatConversationSummary | null>
}

export type ToolLists = ReturnType<typeof createToolLists>

/**
 * 每个 AI 工具各一份对话名单，只属于一个账号，换了人整份另建。
 * 离开那一页也留着、接着听事件，再进来时马上就有，不会先空一下。
 */
export function createToolLists(chat: ToolListsChat) {
  const store = createObservable<ToolListsState>({})
  const readings = new Map<string, Reading>()

  function setList(toolId: string, change: (current: ToolList) => ToolList) {
    store.setState((current) => {
      const previous = current[toolId] ?? blankList
      const next = change(previous)
      return next === previous && current[toolId] ? current : { ...current, [toolId]: next }
    })
  }

  function keepAfterFailure(toolId: string, reading: Reading, { code, customerMessage }: { readonly code: string; readonly customerMessage: string }) {
    // 正在换登录时读不到，换完主程序会说一声，到时再读。
    const problem = code === 'ACCOUNT_SWITCHED' ? undefined : customerMessage
    setList(toolId, (current) => current.status === 'ready'
      ? { ...current, conversations: merge(current.conversations, reading.missed), problem }
      : { ...current, status: problem === undefined ? 'loading' : 'failed', problem })
  }

  /**
   * 主程序按“这一页最后一条的后面”往下给，中间有一条移走、置顶、又用了一次，就会漏掉几条。
   * 翻过页的要两边对得上、中间也没有动静才算数，不然项目和对话一起从头再读。
   */
  async function read(toolId: string): Promise<void> {
    const reading = readings.get(toolId) ?? { turn: 0, active: false, unsure: false, heard: new Map(), missed: new Map() }
    readings.set(toolId, reading)
    reading.turn += 1
    reading.active = true
    const { turn } = reading
    setList(toolId, (current) => ({ ...current, status: current.status === 'ready' ? 'ready' : 'loading', problem: undefined }))
    let previouslyUnplaced: string | undefined
    for (let attempt = 1; ; attempt += 1) {
      reading.heard = new Map()
      const [projects, conversations] = await Promise.all([
        readPages<ChatProjectSummary>((cursor) => chat.listProjects({ providerId: toolId, limit: pageSize, cursor })),
        readPages<ChatConversationSummary>((cursor) => chat.listConversations({ providerId: toolId, limit: pageSize, cursor })),
      ])
      if (reading.turn !== turn) return
      const { heard } = reading
      const last = attempt === maximumAttempts
      const refusal = projects.ok ? conversations.ok ? undefined : conversations.error : projects.error
      if (refusal || !projects.ok || !conversations.ok) {
        // 上一页的最后一条刚被移除，主程序不认那个位置了。
        if (refusal?.code === 'INVALID_INPUT' && !last) continue
        reading.active = false
        if (refusal) keepAfterFailure(toolId, reading, refusal)
        return
      }
      const merged = merge(conversations.data.items, heard)
      const { unplaced, skipped } = check(merged, projects.data.items, heard)
      const key = unplaced.join('\n')
      const sure = projects.data.paged || conversations.data.paged
        ? heard.size === 0 && !skipped && (key === '' || key === previouslyUnplaced)
        : !unplaced.some((id) => heard.has(id))
      if (!sure && !last) {
        previouslyUnplaced = heard.size === 0 && !skipped ? key : undefined
        continue
      }
      reading.active = false
      reading.unsure = !sure
      reading.missed = new Map()
      // 没读准时不说哪几条是移除了的，宁可多列，不能悄悄少一条。
      setList(toolId, ({ removedIds }) => ({ status: 'ready', conversations: merged, projects: projects.data.items, removedIds: new Set(sure ? unplaced : unplaced.filter((id) => removedIds.has(id))) }))
      return
    }
  }

  /** 新来的一条要先知道在哪个项目里再放进去，不会先出现在别处又跳走。它刚用过，项目一定在最前面那一页。 */
  async function place(toolId: string, conversationId: string, reading: Reading): Promise<void> {
    const { turn } = reading
    const page = await chat.listProjects({ providerId: toolId, limit: pageSize }).catch(() => noAnswer)
    // 正在整份读的，由那一次放进去。
    if (reading.turn !== turn) return
    const project = page.ok ? page.data.items.find(({ conversationIds }) => conversationIds.includes(conversationId)) : undefined
    if (!page.ok || !project) return read(toolId)
    // 新来的项目跟原来的同名时，原来那个也要补上一层文件夹的名字，不能等重启才分得清。
    const parentNames = new Map(page.data.items.map(({ projectId, parentName }) => [projectId, parentName]))
    setList(toolId, (current) => {
      const others = current.projects.filter(({ projectId }) => projectId !== project.projectId)
      const projects = [project, ...others.map((other) => parentNames.has(other.projectId) ? { ...other, parentName: parentNames.get(other.projectId) } : other)]
      // 移除过的项目里又新建了一条，整组重新列出来。
      const back = new Set(project.conversationIds)
      return { ...current, conversations: merge(current.conversations, reading.missed), projects, removedIds: new Set([...current.removedIds].filter((id) => !back.has(id))) }
    })
  }

  function receive(event: ChatDomainEvent) {
    if (event.type === 'account-scope-reset') {
      if (event.lease) for (const toolId of readings.keys()) void read(toolId)
      return
    }
    if (event.type === 'conversation-removed') {
      const { conversationId } = event
      for (const [toolId, reading] of readings) {
        reading.heard.set(conversationId, null)
        reading.missed.set(conversationId, null)
        setList(toolId, (current) => current.conversations.some((summary) => summary.conversationId === conversationId) ? { ...current, conversations: merge(current.conversations, reading.missed) } : current)
        if (reading.unsure && !reading.active) void read(toolId)
      }
      return
    }
    if (event.type !== 'conversation-created' && event.type !== 'conversation-updated') return
    const { conversationId, providerId } = event.conversation
    const reading = readings.get(providerId)
    if (!reading) return
    reading.heard.set(conversationId, event.conversation)
    reading.missed.set(conversationId, event.conversation)
    const list = store.getState()[providerId]
    if (list?.status !== 'ready') return
    // 移除了的项目里，旧对话接着聊不算数，新建一条才会整组重新列出来。
    const knowsPlace = list.projects.some(({ conversationIds }) => conversationIds.includes(conversationId)) || (event.type === 'conversation-updated' && list.removedIds.has(conversationId))
    if (knowsPlace) setList(providerId, (current) => ({ ...current, conversations: merge(current.conversations, reading.missed) }))
    if (reading.active) return
    if (reading.unsure) void read(providerId)
    else if (!knowsPlace) void place(providerId, conversationId, reading)
  }

  /** 项目的名称、置顶变了主程序不另外说，自己再读一遍。 */
  async function rereadProjects(toolIds: Iterable<string> = readings.keys()): Promise<void> {
    await Promise.all([...toolIds].map(read))
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    /** 要用到这个工具了，没装的也一样：旧对话都在这台电脑上。读过、正在读的不重来。 */
    load(toolId: string) {
      if (!readings.has(toolId)) void read(toolId)
    },

    /** 没读成的，客户点了“重新读取”。 */
    reload(toolId: string) {
      void read(toolId)
    },

    rereadProjects,

    /** 改名、置顶、从这一栏移除。改成了、名单也跟着变了才回来。 */
    async updateProject(input: ChatUpdateProjectInput): Promise<Reply<unknown>> {
      const result: Reply<unknown> = await chat.updateProject(input).catch(() => noAnswer)
      // 名称各个工具共用，别的只算这一个工具的。
      if (result.ok) await rereadProjects(input.action === 'rename' ? undefined : [input.providerId])
      return result
    },

    /** 开始听主程序的事件，返回停下来的办法。 */
    connect() {
      return chat.subscribe(receive)
    },
  }
}
