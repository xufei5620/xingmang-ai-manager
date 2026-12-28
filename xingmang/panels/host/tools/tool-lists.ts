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
}

export type ToolListsState = Readonly<Record<string, ToolList>>

export type ToolListsChat = Pick<ChatBridgeService, 'listProjects' | 'listConversations' | 'updateProject' | 'subscribe'>

/** `NO_ANSWER`：主程序没回话。 */
export type Reply<TData> = UiResult<TData, ChatErrorCode | 'NO_ANSWER'>
type ReadPage<TItem> = (cursor?: string) => Promise<Reply<{ readonly items: ReadonlyArray<TItem>; readonly nextCursor: string | null }>>

const blankList: ToolList = { status: 'loading', conversations: [], projects: [], removedIds: new Set() }
const pageSize = 200
const maximumAttempts = 3
const noAnswer: Reply<never> = { ok: false, error: { code: 'NO_ANSWER', customerMessage: '', retryable: true } }

async function readPages<TItem>(read: ReadPage<TItem>): Promise<Reply<ReadonlyArray<TItem>>> {
  const items: TItem[] = []
  let cursor: string | undefined
  while (true) {
    const page = await read(cursor)
    if (!page.ok) return page
    items.push(...page.data.items)
    const { nextCursor } = page.data
    if (nextCursor === null || nextCursor === cursor) return { ok: true, data: items }
    cursor = nextCursor
  }
}

/** 接着往下读时，上一页的最后一条可能刚被移除，主程序就不认那个位置了：从头再读一遍。 */
async function readAll<TItem>(read: ReadPage<TItem>): Promise<Reply<ReadonlyArray<TItem>>> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await readPages(read).catch(() => noAnswer)
    if (result.ok || result.error.code !== 'INVALID_INPUT' || attempt === maximumAttempts) return result
  }
}

function byUpdatedAt(left: ChatConversationSummary, right: ChatConversationSummary): number {
  return right.updatedAt.localeCompare(left.updatedAt) || right.conversationId.localeCompare(left.conversationId)
}

/** 归组里没有的：客户把那个项目移除了，或者是归组读完以后才新建的。 */
function findUnplaced(conversations: ReadonlyArray<ChatConversationSummary>, projects: ReadonlyArray<ChatProjectSummary>): ReadonlyArray<string> {
  const placed = new Set(projects.flatMap(({ conversationIds }) => conversationIds))
  return conversations.map(({ conversationId }) => conversationId).filter((id) => !placed.has(id))
}

export type ToolLists = ReturnType<typeof createToolLists>

/**
 * 每个 AI 工具各一份对话名单，只属于一个账号，换了人整份另建。
 * 离开那一页也留着、接着听事件，再进来时马上就有，不会先空一下。
 */
export function createToolLists(chat: ToolListsChat) {
  const store = createObservable<ToolListsState>({})
  const reads = new Map<string, number>()
  const projectReads = new Map<string, number>()
  /** 开始读以后变过的，以事件为准：读到的那一份可能是变之前的。null 是移除了。 */
  const heard = new Map<string, Map<string, ChatConversationSummary | null>>()

  function begin(counts: Map<string, number>, toolId: string): () => boolean {
    const turn = (counts.get(toolId) ?? 0) + 1
    counts.set(toolId, turn)
    return () => counts.get(toolId) === turn
  }

  function setList(toolId: string, change: (current: ToolList) => ToolList) {
    store.setState((current) => {
      const previous = current[toolId] ?? blankList
      const next = change(previous)
      return next === previous && current[toolId] ? current : { ...current, [toolId]: next }
    })
  }

  function withHeard(toolId: string, conversations: ReadonlyArray<ChatConversationSummary>): ReadonlyArray<ChatConversationSummary> {
    const latest = new Map<string, ChatConversationSummary | null>(conversations.map((summary) => [summary.conversationId, summary]))
    for (const [id, summary] of heard.get(toolId) ?? []) latest.set(id, summary)
    return [...latest.values()].filter((summary) => summary !== null).sort(byUpdatedAt)
  }

  const readProjects = (providerId: string) => readAll((cursor) => chat.listProjects({ providerId, limit: pageSize, cursor }))

  async function read(toolId: string): Promise<void> {
    const isCurrent = begin(reads, toolId)
    // 归组跟着这一次一起重读，前面还没回来的不要了。
    begin(projectReads, toolId)
    heard.set(toolId, new Map())
    setList(toolId, (current) => current.status === 'failed' ? { ...current, status: 'loading' } : current)
    const [projects, conversations] = await Promise.all([
      readProjects(toolId),
      readAll((cursor) => chat.listConversations({ providerId: toolId, limit: pageSize, cursor })),
    ])
    if (!isCurrent()) return
    if (projects.ok && conversations.ok) {
      const merged = withHeard(toolId, conversations.data)
      const unplaced = findUnplaced(merged, projects.data)
      // 两份是一起读的，中间新建的那条归组里还没有，不能当成移除了：先列出来，再读一次归组。
      const changes = heard.get(toolId)
      const removedIds = new Set(unplaced.filter((id) => !changes?.has(id)))
      setList(toolId, () => ({ status: 'ready', projects: projects.data, conversations: merged, removedIds }))
      if (removedIds.size < unplaced.length) void placeAgain(toolId)
      return
    }
    const code = projects.ok ? conversations.ok ? undefined : conversations.error.code : projects.error.code
    // 正在换登录时读不到，换完主程序会说一声，到时再读。
    if (code !== 'ACCOUNT_SWITCHED') setList(toolId, (current) => current.status === 'ready' ? current : { ...current, status: 'failed' })
  }

  /** 只重读归组。新来的一条要先知道在哪个项目里，跟着归组一起放进去，不会先出现在别处再跳走。 */
  async function placeAgain(toolId: string): Promise<void> {
    const isCurrent = begin(projectReads, toolId)
    const projects = await readProjects(toolId)
    if (!isCurrent()) return
    setList(toolId, (current) => {
      const conversations = withHeard(toolId, current.conversations)
      return projects.ok ? { ...current, conversations, projects: projects.data, removedIds: new Set(findUnplaced(conversations, projects.data)) } : { ...current, conversations }
    })
  }

  function receive(event: ChatDomainEvent) {
    if (event.type === 'account-scope-reset') {
      if (event.lease) for (const toolId of reads.keys()) void read(toolId)
      return
    }
    if (event.type === 'conversation-removed') {
      const { conversationId } = event
      for (const [toolId, changes] of heard) {
        changes.set(conversationId, null)
        setList(toolId, (current) => current.conversations.some((summary) => summary.conversationId === conversationId) ? { ...current, conversations: withHeard(toolId, current.conversations) } : current)
      }
      return
    }
    if (event.type !== 'conversation-created' && event.type !== 'conversation-updated') return
    const { conversationId, providerId } = event.conversation
    const changes = heard.get(providerId)
    if (!changes) return
    changes.set(conversationId, event.conversation)
    const list = store.getState()[providerId]
    if (list?.status !== 'ready') return
    // 移除了的项目里，旧对话接着聊不算数，新建一条才会整组重新列出来。
    const knowsPlace = list.projects.some(({ conversationIds }) => conversationIds.includes(conversationId)) || (event.type === 'conversation-updated' && list.removedIds.has(conversationId))
    if (knowsPlace) setList(providerId, (current) => ({ ...current, conversations: withHeard(providerId, current.conversations) }))
    else void placeAgain(providerId)
  }

  /** 项目的名称、置顶变了主程序不另外说，自己再读一遍。 */
  async function rereadProjects(toolIds: Iterable<string> = reads.keys()): Promise<void> {
    await Promise.all([...toolIds].map((toolId) => store.getState()[toolId]?.status === 'ready' ? placeAgain(toolId) : read(toolId)))
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,

    /** 要用到这个工具了。读过、正在读的不重来。 */
    load(toolId: string) {
      if (!reads.has(toolId)) void read(toolId)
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
