import { createContext, useContext, useEffect, useState } from 'react'
import type { ChatConversationDetail, ChatDomainService, ChatQuestionItem } from '../../../core/chat-contract'
import type { CompanionDomainService, CompanionOverview } from '../../../core/companion-contract'
import type { UiResult } from '../../../core/common'
import type { GroupChatDomainService } from '../../../core/group-chat-contract'

/** 只活到这次登录结束。预览和没有登录范围的窗口只用组件自己的状态。 */
export const QuestionDraftScope = createContext<object | null>(null)

type Source = 'conversation' | 'late' | 'group' | 'teamwork' | 'bot'

export interface QuestionDraftId {
  source: Source
  owner: string
  key: string
  lateTurnId?: string
}

export function questionDraftId(source: Source, owner: string, ...request: string[]): QuestionDraftId {
  return { source, owner, key: JSON.stringify([source, owner, ...request]), lateTurnId: source === 'late' ? request[0] : undefined }
}

interface DraftStatus {
  active: Map<string, { id: QuestionDraftId; store: Pick<Map<string, unknown>, 'delete'> }>
  listeners: Set<() => void>
}

const statuses = new WeakMap<object, DraftStatus>()

function statusOf(scope: object): DraftStatus {
  let status = statuses.get(scope)
  if (!status) {
    status = { active: new Map(), listeners: new Set() }
    statuses.set(scope, status)
  }
  return status
}

export function hasQuestionDraft(scope: object): boolean {
  return Boolean(statuses.get(scope)?.active.size)
}

export function subscribeQuestionDrafts(scope: object, listener: () => void): () => void {
  const { listeners } = statusOf(scope)
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function discard(scope: object, key: string) {
  const status = statuses.get(scope)
  if (!status) return
  status.active.get(key)?.store.delete(key)
  if (status.active.delete(key) && !status.active.size) for (const listener of status.listeners) listener()
}

interface QuestionOwners {
  chat: Pick<ChatDomainService, 'subscribe'>
  groupChat?: Pick<GroupChatDomainService, 'subscribe'>
  bots?: Pick<CompanionDomainService, 'subscribe'> & { getOverview(): Promise<UiResult<CompanionOverview>> }
}

/** 切页时列表也可能是空的。只认本次登录的删除通知，Bot 则等主程序读完存档再核对。 */
export function watchQuestionOwners(scope: object, revision: number, { chat, groupChat, bots }: QuestionOwners) {
  const { active } = statusOf(scope)
  // 续期后旧草稿对应的 Bot 可能正是读不出来的那份。这次已看到过的，不受其他坏存档影响。
  const unconfirmedBots = new Set<string>()
  for (const { id } of active.values()) if (id.source === 'bot') unconfirmedBots.add(id.owner)

  function remove(matches: (id: QuestionDraftId) => boolean) {
    for (const { id } of active.values()) if (matches(id)) discard(scope, id.key)
  }

  // 没有待答草稿时不必监听每一条对话消息。
  function listen() {
    const stopChat = chat.subscribe((event) => {
      if (event.type !== 'conversation-removed' || event.sessionRevision !== revision) return
      remove(({ source, owner }) => (source === 'conversation' || source === 'late') && owner === event.conversationId)
    })
    const stopGroups = groupChat?.subscribe((event) => {
      if (event.type !== 'group-removed' || event.sessionRevision !== revision) return
      remove(({ source, owner }) => source === 'group' && owner === event.groupId)
    })
    let checking: DraftStatus['active'] | undefined
    const stopBots = bots?.subscribe((event) => {
      if (event.sessionRevision !== revision) return
      if (event.type === 'companion-changed') {
        unconfirmedBots.delete(event.detail.companionId)
        for (const [key, { id }] of checking ?? []) if (id.owner === event.detail.companionId) checking?.delete(key)
      }
      if (event.type !== 'overview-changed' || event.overview.sessionRevision !== revision) return
      const present = new Set(event.overview.companions.map(({ companionId }) => companionId))
      for (const owner of present) unconfirmedBots.delete(owner)
      // 重新登录和退出中止都会逐个恢复 Bot。前一份更新时发出的总览不含后面的存档，
      // 即使没有坏档也不能据此清稿。只有主动读取的总览会等整轮恢复结束。
      const missing = new Map([...active].filter(([, { id }]) => id.source === 'bot' && !present.has(id.owner)))
      if (!missing.size) {
        checking = undefined
        return
      }
      if (checking?.size === missing.size && [...missing].every(([key, draft]) => checking?.get(key) === draft)) return
      checking = missing
      void bots.getOverview().then((result) => {
        if (checking !== missing) return
        checking = undefined
        if (!result.ok || result.data.sessionRevision !== revision) return
        const { companions, unreadable, newerVersion } = result.data
        for (const { companionId } of companions) unconfirmedBots.delete(companionId)
        for (const [key, draft] of missing) {
          const { owner } = draft.id
          if (active.get(key) !== draft || companions.some(bot => bot.companionId === owner)) continue
          if ((unreadable || newerVersion) && unconfirmedBots.has(owner)) continue
          discard(scope, key)
        }
      }, () => { if (checking === missing) checking = undefined })
    })
    return () => {
      checking = undefined
      stopChat()
      stopGroups?.()
      stopBots?.()
    }
  }

  let stop = active.size ? listen() : undefined
  const unsubscribe = subscribeQuestionDrafts(scope, () => {
    stop?.()
    stop = active.size ? listen() : undefined
  })
  return () => {
    unsubscribe()
    stop?.()
  }
}

interface ConversationView {
  detail?: Pick<ChatConversationDetail, 'conversationId' | 'pendingRequest'> & Partial<Pick<ChatConversationDetail, 'messages'>>
  detailStale?: boolean
}

/** 对话切走后也会收到答复结果。只查有草稿的那几段，加载中和重读失败的旧正文不作数。 */
export function reconcileConversationQuestions(scope: object, conversations: Readonly<Record<string, ConversationView>>) {
  const status = statuses.get(scope)
  if (!status) return
  for (const { id } of status.active.values()) {
    if (id.source !== 'conversation' && id.source !== 'late') continue
    const view = conversations[id.owner]
    if (view?.detailStale || view?.detail?.conversationId !== id.owner) continue
    if (id.source === 'late') {
      // 补答不在 pendingRequest 里。发送失败、只在输入框里写了新消息时，旧题仍可补答。
      const latest = view.detail.messages?.at(-1)?.turnId
      if (latest && latest !== id.lateTurnId) discard(scope, id.key)
      continue
    }
    const request = view.detail.pendingRequest
    if (request?.kind !== 'question' || questionDraftId('conversation', id.owner, request.turnId, request.requestId).key !== id.key) discard(scope, id.key)
  }
}

/**
 * 收到这个对象的最新一份待答清单后，才清掉已经答完、停下或过期的题。
 * 切页、加载中、请求失败都不能算答完。群聊和分工还有没显示出来的题，一起核对。
 */
export function useQuestionDraftKeys(source: 'group' | 'teamwork' | 'bot', owner: string | undefined, requests: readonly (readonly string[] | null)[]) {
  const scope = useContext(QuestionDraftScope)
  const ids = requests.map(request => request && owner !== undefined ? questionDraftId(source, owner, ...request) : undefined)
  useEffect(() => {
    if (!scope || owner === undefined) return
    const status = statuses.get(scope)
    if (!status?.active.size) return
    const pending = new Set(ids.map(id => id?.key))
    for (const { id } of status.active.values()) {
      if (id.source === source && id.owner === owner && !pending.has(id.key)) discard(scope, id.key)
    }
  }, [scope, source, owner, ids])
  return ids
}

/** 同一题在别处答完了，题卡上留着的那半截也要一起清掉，不然退出时还说有没存的字。 */
export function useDiscardQuestionDraft(id: QuestionDraftId): () => void {
  const scope = useContext(QuestionDraftScope)
  return () => { if (scope) discard(scope, id.key) }
}

/** 两种题卡的答案结构不同，分别保管。窗口只需要知道还有没有没答完的题。 */
export function createQuestionDraftStore<State>(forStorage: (state: State, questions: readonly ChatQuestionItem[]) => State | undefined) {
  const byScope = new WeakMap<object, Map<string, State>>()

  function read(scope: object, id: QuestionDraftId) {
    return byScope.get(scope)?.get(id.key)
  }

  function write(scope: object, id: QuestionDraftId, state: State, questions: readonly ChatQuestionItem[]) {
    const draft = forStorage(state, questions)
    if (draft === undefined) return discard(scope, id.key)
    const store = byScope.get(scope) ?? new Map<string, State>()
    store.set(id.key, draft)
    byScope.set(scope, store)
    const { active, listeners } = statusOf(scope)
    const first = !active.size
    active.set(id.key, { id, store })
    if (first) for (const listener of listeners) listener()
  }

  function useQuestionDraft(id: QuestionDraftId | undefined, questions: readonly ChatQuestionItem[], initial: State) {
    const scope = useContext(QuestionDraftScope)
    const key = id?.key
    function start() {
      const saved = scope && id ? read(scope, id) : undefined
      return { scope, key, state: saved ?? initial }
    }
    const [current, setCurrent] = useState(start)
    if (current.scope !== scope || current.key !== key) setCurrent(start())

    function change(state: State) {
      setCurrent({ scope, key, state })
      if (scope && id) write(scope, id, state, questions)
    }

    function clear() {
      if (scope && id) discard(scope, id.key)
    }

    return [current.state, change, clear] as const
  }

  return { read, write, useQuestionDraft }
}
