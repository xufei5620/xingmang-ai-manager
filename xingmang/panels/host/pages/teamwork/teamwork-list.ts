import { useEffect, useMemo, useState } from 'react'
import type { TeamworkListItem } from '../../../../core/teamwork-contract'
import type { UiDomainApis } from '../../bridge'
import type { ChatSession, ChatSessionState } from '../../chat/chat-session'

const noItems: ReadonlyArray<TeamworkListItem> = []

/** 只在新建分工时推荐。拒绝之后先前的成功不能再让它排到第一，仍可手动选回来。 */
function suggestCoordinator(items: readonly TeamworkListItem[], providers: ChatSessionState['providers'], homeId: string): string {
  const ready = new Set(providers.filter((item) => !item.unavailable).map(({ id }) => id))
  const rejected = new Set<string>()
  for (const item of items) {
    const id = item.coordinatorProviderId
    for (const refused of item.rejectedCoordinatorIds ?? []) rejected.add(refused)
    if (item.coordinatorRejected) rejected.add(id)
    if (item.status !== 'plan-failed' && item.status !== 'planning' && ready.has(id) && !rejected.has(id)) return id
  }
  if (ready.has(homeId) && !rejected.has(homeId)) return homeId
  return [...ready].find((id) => !rejected.has(id)) ?? (rejected.has(homeId) ? '' : homeId)
}

export function useTeamworkCoordinator(chat: ChatSession, state: Pick<ChatSessionState, 'providerId' | 'providers' | 'catalog'>, items: readonly TeamworkListItem[] = noItems, enabled = true, kept?: { readonly id?: string }) {
  const [picked, choose] = useState<string>()
  // 分工页选的跟着没写完的那份走，切走再回来还是它。
  const chosen = kept ? kept.id : picked
  const { providerId: homeId, providers, catalog } = state
  const recent = useMemo(() => enabled ? [...items].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)) : noItems, [enabled, items])
  const providerId = enabled ? chosen ?? suggestCoordinator(recent, providers, homeId) : homeId
  useEffect(() => {
    if (!enabled) choose(undefined)
    else if (catalog === 'ready' && providerId && providerId !== homeId) void chat.loadDefaults(providerId)
  }, [enabled, chat, catalog, providerId, homeId])
  return { providerId, choose, recent }
}

/** 历史对话、搜索里的那几条分工。没接上就是空的；读不到也不挡着别的对话。 */
export function useTeamworkList(teamwork: UiDomainApis['teamwork'] | undefined): ReadonlyArray<TeamworkListItem> {
  const [items, setItems] = useState(noItems)

  useEffect(() => {
    if (!teamwork) return undefined
    let current = true
    // 事件里带着整份快照，拿它改那一条，不用每动一下就重读一遍。
    const stop = teamwork.subscribe((event) => {
      if (event.type !== 'teamwork-updated') {
        current = false
        setItems(noItems)
        return
      }
      const { teamworkId, conversationId, title, coordinatorProviderId, coordinatorRejected, rejectedCoordinatorIds, folderName, updatedAt } = event.snapshot
      const status = event.snapshot.savePending ? 'awaiting-customer' : event.snapshot.status
      setItems((known) => [{ teamworkId, conversationId, title, status, coordinatorProviderId, coordinatorRejected, rejectedCoordinatorIds, folderName, updatedAt }, ...known.filter((item) => item.teamworkId !== teamworkId)])
    })
    void teamwork.list()
      .then((reply) => {
        if (!current || !reply.ok) return
        setItems((known) => [...known, ...reply.data.filter(({ teamworkId }) => !known.some((item) => item.teamworkId === teamworkId))])
      })
      .catch(() => undefined)
    return () => {
      current = false
      stop()
      setItems(noItems)
    }
  }, [teamwork])

  return items
}
