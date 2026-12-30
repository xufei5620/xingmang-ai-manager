import type { TeamworkSnapshot } from '../../../../core/teamwork-contract'
import type { UiDomainApis } from '../../bridge'
import { createLatestRequest, type LatestRequest } from '../../latest-request'
import { settle } from '../../settings/use-loaded'

export interface TeamworkDraft {
  readonly text: string
  /** 没发成的那一句再发还用原来的编号，不会让主 AI 收到两遍。 */
  readonly requestId: string
  readonly sending: boolean
  readonly loading: boolean
  readonly saveWarning?: string
  readonly notice?: string
  readonly unconfirmed?: true
}

const checkFirst = '未能确认上一条消息是否已发出，请先核对对话。修改后再发会作为新消息。'

type DraftStorage = Pick<UiDomainApis['teamwork'], 'listFollowUpDrafts' | 'saveFollowUpDraft'>
type Send = () => Promise<{ readonly ok: true; readonly data: TeamworkSnapshot } | { readonly ok: false; readonly error: { readonly customerMessage: string; readonly code?: string } }>
// 没带回执是普通编辑。null 表示发送结果不明，当前页面需要重读分工。
type Listener = (draft: TeamworkDraft, receipt?: TeamworkSnapshot | null) => void

interface Conversation {
  changed(): void
  readonly conversationId: string
  readonly listeners: Set<Listener>
  readonly latestRead: LatestRequest
  readonly latestSave: LatestRequest
  storage?: DraftStorage
  loaded: boolean
  /** 眼前这句已经在本机存好，退出以后还能找回。 */
  stored: boolean
  draft: TeamworkDraft
}

function update(entry: Conversation, draft: TeamworkDraft, receipt?: TeamworkSnapshot | null) {
  entry.draft = draft
  entry.changed()
  for (const listener of entry.listeners) listener(draft, receipt)
}

async function save(entry: Conversation, storage: DraftStorage) {
  entry.stored = false
  const current = entry.latestSave.begin()
  const { text, requestId, unconfirmed } = entry.draft
  // 每次编辑立即交给主进程排队，不等切页或退出才动手。只让最后一笔的结果改提示。
  const result = await settle(() => storage.saveFollowUpDraft({ conversationId: entry.conversationId, text, clientRequestId: requestId, ...(unconfirmed && { unconfirmed }) }))
  if (!current()) return
  if (!result.ok && entry.storage && entry.storage !== storage) {
    void save(entry, entry.storage)
    return
  }
  entry.stored = result.ok
  const saveWarning = result.ok ? undefined : text ? '草稿未能保存到本机，请在退出前复制文字。' : '本机草稿未能清空，再次登录后可能还会看到原文。'
  if (saveWarning !== entry.draft.saveWarning) update(entry, { ...entry.draft, saveWarning })
  else entry.changed()
}

async function restore(entry: Conversation, storage: DraftStorage, createId: () => string) {
  const current = entry.latestRead.begin()
  update(entry, { ...entry.draft, loading: true })
  const result = await settle(() => storage.listFollowUpDrafts())
  if (!current()) return
  if (!result.ok) {
    update(entry, { ...entry.draft, loading: false, saveWarning: '未能读取上次的草稿，新输入的内容暂时只在本次登录期间保留。' })
    return
  }
  entry.loaded = true
  const saved = result.data.find((item) => item.conversationId === entry.conversationId)
  const local = entry.draft.text
  // 上次读取失败时写下的字也要留着，不拿磁盘的旧内容直接盖掉。
  if (local) {
    const prepend = saved && saved.text !== local
    update(entry, {
      ...entry.draft, loading: false, saveWarning: undefined,
      ...(prepend && { text: saved.text + '\n' + local, requestId: createId(), notice: '已找回上次的草稿，放在新输入的内容前面，请核对后发送。' }),
    })
    void save(entry, storage)
  } else {
    entry.stored = true
    update(entry, {
      ...entry.draft, loading: false, saveWarning: undefined,
      ...(saved && { text: saved.text, requestId: saved.clientRequestId }),
      ...(saved?.unconfirmed && { unconfirmed: true, notice: checkFirst }),
    })
  }
}

async function requestReceipt(send: Send) {
  try {
    return await send()
  } catch {
    return undefined
  }
}

function createTeamworkDrafts(createId: () => string) {
  const entries = new Map<string, Conversation>()
  const listeners = new Set<() => void>()
  function changed(): void {
    for (const listener of listeners) listener()
  }

  function empty(): TeamworkDraft {
    return { text: '', requestId: createId(), loading: false, sending: false }
  }

  function conversation(conversationId: string): Conversation {
    const known = entries.get(conversationId)
    if (known) return known
    const entry: Conversation = { conversationId, changed, draft: empty(), loaded: false, stored: false, listeners: new Set(), latestRead: createLatestRequest(), latestSave: createLatestRequest() }
    entries.set(conversationId, entry)
    return entry
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** 写了、本机又没存好的。存好的换人、退出都还在，不用拦着问。 */
    hasUnsaved: () => [...entries.values()].some(({ draft, stored }) => draft.text.trim() !== '' && !stored),
    read: (id: string) => conversation(id).draft,
    connect(id: string, storage: DraftStorage, listener: Listener) {
      const entry = conversation(id)
      entry.storage = storage
      entry.listeners.add(listener)
      if (!entry.loaded && !entry.draft.sending) void restore(entry, storage, createId)
      else {
        listener(entry.draft)
        if (entry.loaded && entry.draft.saveWarning) void save(entry, storage)
      }
      return () => { entry.listeners.delete(listener) }
    },
    change(id: string, text: string) {
      const entry = conversation(id)
      if (entry.draft.loading || entry.draft.text === text) return
      const unconfirmed = text ? entry.draft.unconfirmed : undefined
      entry.stored = false
      update(entry, { ...entry.draft, text, requestId: createId(), unconfirmed, notice: unconfirmed ? checkFirst : undefined })
      if (entry.loaded && entry.storage) void save(entry, entry.storage)
    },
    async send(id: string, teamworkId: string, send: Send): Promise<boolean> {
      const entry = conversation(id)
      const submitted = entry.draft
      if (submitted.loading || submitted.sending || !submitted.text.trim()) return false

      // 等回执期间只清掉输入框，磁盘上那句由主进程确认发出后按编号清掉。新写的字从另一个编号开始。
      entry.latestSave.invalidate()
      update(entry, { ...empty(), sending: true, saveWarning: entry.loaded ? undefined : submitted.saveWarning })
      const reply = await requestReceipt(send)
      const next = entry.draft
      if (reply?.ok && reply.data.teamworkId === teamworkId && reply.data.conversationId === id) {
        update(entry, { ...next, sending: false }, reply.data)
        return true
      }

      const unknown = !reply || reply.ok || reply.error.code === 'UNAVAILABLE' || reply.error.code === 'ACCOUNT_SWITCHED'
      const reason = unknown ? checkFirst : reply.error.customerMessage
      const restored = next.text
        ? { ...next, sending: false, requestId: createId(), text: submitted.text + '\n' + next.text, notice: reason + ' 上一句已放回新输入的内容前面。' }
        : { ...submitted, notice: reason }
      entry.stored = false
      update(entry, unknown ? { ...restored, unconfirmed: true } : restored, unknown ? null : undefined)
      // 原文最后一笔保存也可能失败，按原来的编号再存一次草稿，绝不自动重发。
      if (entry.storage && entry.loaded) void save(entry, entry.storage)
      return false
    },
  }
}

// 登录续期会换接口，accountScope 不变。换人或退出后只从当前账号的主进程存档恢复。
type TeamworkDrafts = ReturnType<typeof createTeamworkDrafts>
const kept = new WeakMap<object, TeamworkDrafts>()


export function hasTeamworkDraft(accountScope: object): boolean {
  return kept.get(accountScope)?.hasUnsaved() ?? false
}

export function teamworkDraftsOf(accountScope: object, createId = () => crypto.randomUUID() as string): TeamworkDrafts {
  const known = kept.get(accountScope)
  if (known) return known
  const drafts = createTeamworkDrafts(createId)
  kept.set(accountScope, drafts)
  return drafts
}
