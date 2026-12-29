import type {
  MessageCenterCategory,
  MessageCenterErrorCode,
  MessageCenterEvent,
  MessageCenterItem,
  MessageCenterSnapshot,
  MessagesDomainService,
  MessageSource,
  MessageTarget,
} from '../ui-bridge/core/messages-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import { isMessageId, toMessageId } from './message-id'
import { mergeReadIds, type MessageOwner, type MessageReadStore } from './read-store'
import type { SourceMessage, SourceMessages } from './types'

/** 等客户处理的一条不少，其余只留最近的。 */
const maximumPastMessages = 100
const coalesceMs = 500
/** 有一块迟迟不回时，先把别的给客户看。 */
const firstReadMs = 5_000
const retryDelaysMs = [2_000, 10_000, 60_000]
/** 只有打开邮件记录时才能发现，第一次读到也可能是刚出的故障。 */
const mailReadFailures = new Set(['records-unavailable', 'settings-lost', 'storage-unavailable'])

export interface MessageCenterTicket {
  readonly lease: UiAccountLease
  isCurrent(): boolean
}

export interface MessageCenterOptions {
  readonly store: MessageReadStore
  readonly captureAccount: () => MessageCenterTicket | null
  /** 现在接上了的几块。各块都建好以后才问。 */
  readonly sources: () => ReadonlyMap<MessageSource, SourceMessages>
  readonly onError: (step: string, error: unknown) => void
  /** 新来的、还没读过的，一次读到几条就一起给。首读只报这次才发现的邮件读取故障。 */
  readonly onArrived?: (source: MessageSource, messages: readonly SourceMessage[]) => void
}

export interface MessageCenter {
  readonly service: MessagesDomainService
  /** 客户点了桌面通知：告诉界面来取要看的那一条。`keys` 是消息中心里那几条的，不在消息中心里的不给。 */
  requestOpen(target: MessageTarget, from?: { readonly source: MessageSource; readonly keys: readonly string[] }): void
  /** 登录恢复了、换好账号了、没换成：按现在是谁来。 */
  follow(): void
  /** 换了人，上一个人的马上丢掉。 */
  reset(): void
  dispose(): void
}

interface SourceState {
  messages: readonly SourceMessage[] | null
  /** 这次打开以后见过的，只多不少：处理完又冒出来的同一条不算新来的。 */
  known: Set<string> | null
  failed: boolean
  attempts: number
  /** 读到一半又有新的来了，先读的那份作废。 */
  version: number
  timer: NodeJS.Timeout | null
  /** 那个计时器什么时候到。 */
  dueAt: number
}

interface AccountState {
  readonly account: MessageCenterTicket
  readonly sources: Map<MessageSource, SourceState>
  readonly firstRead: Promise<void>
  readIds: readonly string[]
  firstSeen: Readonly<Record<string, string>>
  /** 记录文件坏了：照样能看、能标已读，只记在内存里，不盖掉原文件。 */
  storeBroken: boolean
  recordRead: boolean
  published: string
  requested: { readonly target: MessageTarget; readonly ids: readonly string[] } | null
}

export function selectMessages(items: readonly MessageCenterItem[]): readonly MessageCenterItem[] {
  // 自动任务的对话在历史对话里也有，同一件事只说一次。
  const reported = new Set(items.flatMap(({ source, category, target }) => (
    source !== 'chat' && category === 'waiting' && target.kind === 'conversation' ? [target.conversationId] : []
  )))
  const sorted = items
    .filter(({ source, target }) => source !== 'chat' || target.kind !== 'conversation' || !reported.has(target.conversationId))
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
  const past = new Set(sorted.filter(({ category }) => category !== 'waiting').slice(0, maximumPastMessages))
  return sorted.filter((item) => item.category === 'waiting' || past.has(item))
}

export function resolveCategories(sources: Iterable<MessageSource>): readonly MessageCenterCategory[] {
  const connected = new Set(sources)
  const works = connected.has('automations') || connected.has('bots') || connected.has('teamwork') || connected.has('groupChat') || connected.has('mail')
  return [
    ...(works || connected.has('chat') ? ['waiting' as const] : []),
    ...(works ? ['task' as const] : []),
    ...(connected.has('announcements') ? ['announcement' as const] : []),
  ]
}

function ownerOf({ lease: { siteId, userId } }: MessageCenterTicket): MessageOwner {
  return { siteId, userId }
}

function failed(code: MessageCenterErrorCode, customerMessage: string) {
  return { ok: false as const, error: { code, customerMessage, retryable: true } }
}

export function createMessageCenter({ store, captureAccount, sources, onError, onArrived }: MessageCenterOptions): MessageCenter {
  const listeners = new Set<(event: MessageCenterEvent) => void>()
  let connected: ReadonlyMap<MessageSource, SourceMessages> | null = null
  let unsubscribes: (() => void)[] = []
  let active: AccountState | null = null
  let disposed = false
  let writes: Promise<unknown> = Promise.resolve()

  function isLive(state: AccountState): boolean {
    return !disposed && active === state && state.account.isCurrent()
  }

  function snapshotOf(state: AccountState): MessageCenterSnapshot {
    const read = new Set(state.readIds)
    const items = selectMessages([...state.sources].flatMap(([source, { messages }]) => (messages ?? []).flatMap((message): MessageCenterItem[] => {
      const { key, category, title, detail, at, target } = message
      const id = toMessageId(source, key)
      const shownAt = at ?? state.firstSeen[id]
      if (!isMessageId(id) || !shownAt || Number.isNaN(Date.parse(shownAt))) return []
      return [{ id, source, category, title, detail, at: shownAt, unread: !(message.read ?? read.has(id)), target }]
    })))
    return { categories: resolveCategories(state.sources.keys()), items, unreadCount: items.filter(({ unread }) => unread).length }
  }

  /** 来源没给时间的，记下第一次看见的时候；不在了的去掉，下次再来算新的。 */
  function noteFirstSeen(state: AccountState, source: MessageSource, messages: readonly SourceMessage[]): void {
    const prefix = toMessageId(source, '')
    const seenAt = new Date().toISOString()
    const undated = messages.filter(({ at }) => at === null).map(({ key }) => toMessageId(source, key)).filter(isMessageId)
    const next = Object.fromEntries([
      ...Object.entries(state.firstSeen).filter(([id]) => !id.startsWith(prefix)),
      ...undated.map((id) => [id, state.firstSeen[id] ?? seenAt] as const),
    ])
    const before = Object.keys(state.firstSeen)
    if (before.length === Object.keys(next).length && before.every((id) => id in next)) return
    state.firstSeen = next
    void saveRead(state, []).catch((error: unknown) => onError('record-write', error))
  }

  function publish(state: AccountState): void {
    if (!isLive(state)) return
    const snapshot = snapshotOf(state)
    const serialized = JSON.stringify(snapshot)
    if (serialized === state.published) return
    state.published = serialized
    const { sessionRevision } = state.account.lease
    for (const listener of listeners) listener({ type: 'changed', sessionRevision, snapshot })
  }

  function schedule(state: AccountState, id: MessageSource, delayMs: number): void {
    const source = state.sources.get(id)!
    const dueAt = Date.now() + delayMs
    // 读失败后要等一分钟再试，这时有了新变化不能跟着等。
    if (source.timer && source.dueAt <= dueAt) return
    if (source.timer) clearTimeout(source.timer)
    source.dueAt = dueAt
    source.timer = setTimeout(() => {
      source.timer = null
      void readSource(state, id)
    }, delayMs)
    source.timer.unref?.()
  }

  function accept(state: AccountState, id: MessageSource, messages: readonly SourceMessage[]): void {
    const source = state.sources.get(id)!
    const { known } = source
    // 此前见过但没读的也不重弹。要在 noteFirstSeen 把本次的时间写进去之前判断。
    const arrived = known ? messages.filter(({ key }) => !known.has(key))
      : id === 'mail' && !state.storeBroken ? messages.filter(({ key, category, at }) => (
        category === 'waiting' && at === null && mailReadFailures.has(key) && !state.firstSeen[toMessageId(id, key)]
      )) : []
    source.known = known ?? new Set()
    for (const { key } of messages) source.known.add(key)
    Object.assign(source, { messages, failed: false, attempts: 0 })
    noteFirstSeen(state, id, messages)
    publish(state)
    const unread = arrived.filter(({ key, read }) => !(read ?? state.readIds.includes(toMessageId(id, key))))
    if (unread.length === 0 || !isLive(state)) return
    try {
      onArrived?.(id, unread)
    } catch (error) {
      onError('arrived', error)
    }
  }

  async function readSource(state: AccountState, id: MessageSource): Promise<void> {
    const source = state.sources.get(id)!
    if (!isLive(state)) return
    source.version += 1
    const { version } = source
    try {
      const messages = await connected!.get(id)!.read()
      if (!isLive(state) || version !== source.version) return
      accept(state, id, messages)
    } catch (error) {
      if (!isLive(state) || version !== source.version) return
      // 手上原来的留着，别让客户看着消息忽然没了。
      source.failed = true
      const delay = retryDelaysMs[source.attempts]
      source.attempts += 1
      // 刚登录时有的还没准备好，过一会儿就读得到；一直读不到才记日志，只记一次。
      if (delay !== undefined) schedule(state, id, delay)
      else if (source.attempts === retryDelaysMs.length + 1) onError(`read-${id}`, error)
    }
  }

  function receive(id: MessageSource, messages: readonly SourceMessage[] | null): void {
    const state = active
    if (!state || !isLive(state)) return
    // 记录还没读回来时先不收，不然不知道哪些读过、哪些早就看见了；读回来以后每一块都会读一遍。
    if (!state.recordRead) return undefined
    if (messages === null) return schedule(state, id, coalesceMs)
    state.sources.get(id)!.version += 1
    accept(state, id, messages)
  }

  function connect(): ReadonlyMap<MessageSource, SourceMessages> {
    if (!connected) {
      connected = sources()
      unsubscribes = [...connected].map(([id, source]) => source.subscribe((messages) => receive(id, messages)))
    }
    return connected
  }

  async function readFirst(state: AccountState): Promise<void> {
    try {
      const { read, firstSeen } = await store.read(ownerOf(state.account))
      state.readIds = mergeReadIds(read, state.readIds)
      state.firstSeen = firstSeen
    } catch (error) {
      state.storeBroken = true
      onError('record-read', error)
    }
    state.recordRead = true
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all([...state.sources.keys()].map((id) => readSource(state, id))),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, firstReadMs) }),
    ])
    clearTimeout(timer)
  }

  function reset(): void {
    for (const { timer } of active?.sources.values() ?? []) if (timer) clearTimeout(timer)
    active = null
  }

  /** 当前账号那一份；没登录、正在换账号给 null。同一个人续期时接着用。 */
  function currentState(): AccountState | null {
    if (disposed) return null
    if (active?.account.isCurrent()) return active
    const account = captureAccount()
    if (!account) return null
    reset()
    const known = new Map([...connect().keys()].map((id): [MessageSource, SourceState] => [id, { messages: null, known: null, failed: false, attempts: 0, version: 0, timer: null, dueAt: 0 }]))
    let begin: () => void = () => undefined
    const state: AccountState = {
      account, sources: known, readIds: [], firstSeen: {}, storeBroken: false, recordRead: false, published: '', requested: null,
      firstRead: new Promise<void>((resolve) => { begin = resolve }).then(() => readFirst(state)),
    }
    active = state
    begin()
    return state
  }

  async function withState(run: (state: AccountState) => Promise<UiResult<MessageCenterSnapshot, MessageCenterErrorCode>>) {
    const state = currentState()
    if (!state) return failed('READ_FAILED', '暂时读不到消息，请稍后再试。')
    await state.firstRead
    return run(state)
  }

  /** 一次一件，不然后写的会盖掉先写的。先写文件再改内存，写不下来不说读过了。 */
  function saveRead(state: AccountState, ids: readonly string[]): Promise<void> {
    const saving = writes.then(async () => {
      const next = mergeReadIds(state.readIds, ids)
      if (!isLive(state)) return
      if (!state.storeBroken) await store.write(ownerOf(state.account), { read: next, firstSeen: state.firstSeen })
      state.readIds = next
    })
    writes = saving.catch(() => undefined)
    return saving
  }

  async function markItems(state: AccountState, items: readonly MessageCenterItem[]) {
    const ownIds: string[] = []
    try {
      for (const [id, source] of connected!) {
        const ids = items.filter((item) => item.source === id && item.unread).map((item) => item.id)
        if (ids.length === 0) continue
        if (source.markRead) {
          await source.markRead(ids.map((messageId) => messageId.slice(toMessageId(id, '').length)))
          await readSource(state, id)
        } else ownIds.push(...ids)
      }
      if (ownIds.length > 0) await saveRead(state, ownIds)
    } catch (error) {
      onError('mark-read', error)
      return failed('WRITE_FAILED', '没有保存成功，请稍后再试。')
    }
    publish(state)
    return { ok: true as const, data: snapshotOf(state) }
  }

  return {
    service: {
      getSnapshot: () => withState(async (state) => {
        const failures = [...state.sources].filter(([, source]) => source.failed).map(([id]) => id)
        await Promise.all(failures.map((id) => readSource(state, id)))
        const known = [...state.sources.values()]
        if (known.length > 0 && known.every(({ messages }) => messages === null)) return failed('READ_FAILED', '消息没有读到，请重新读取。')
        return { ok: true as const, data: snapshotOf(state) }
      }),
      markRead: ({ id }) => withState((state) => markItems(state, snapshotOf(state).items.filter((item) => item.id === id))),
      markAllRead: () => withState((state) => markItems(state, snapshotOf(state).items)),
      async takeRequested() {
        const state = currentState()
        const requested = state?.requested
        if (!state || !requested) return { ok: true, data: { target: null } }
        state.requested = null
        // 没记上不挡客户去看，下次还显示未读而已；没记上的原因 markItems 已经报过。
        if (requested.ids.length > 0) void markItems(state, snapshotOf(state).items.filter(({ id }) => requested.ids.includes(id)))
        return { ok: true, data: { target: requested.target } }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    requestOpen(target, from) {
      const state = currentState()
      if (!state) return
      state.requested = { target, ids: from ? from.keys.map((key) => toMessageId(from.source, key)) : [] }
      const { sessionRevision } = state.account.lease
      for (const listener of listeners) listener({ type: 'open-requested', sessionRevision })
    },
    follow() {
      const state = active
      const next = currentState()
      // 换账号那几秒里的变化没收，还是同一个人时补读一遍。
      // 已读记录没回来时，readFirst 随后就会读，提前读会把已知故障当作新消息。
      if (next && next === state && next.recordRead) for (const id of next.sources.keys()) schedule(next, id, 0)
    },
    reset,
    dispose() {
      disposed = true
      reset()
      for (const unsubscribe of unsubscribes) unsubscribe()
      listeners.clear()
    },
  }
}
