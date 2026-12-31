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

type ChangeList = (change: (known: ReadonlyArray<TeamworkListItem>) => ReadonlyArray<TeamworkListItem>) => void

export function followTeamworks(teamwork: Pick<UiDomainApis['teamwork'], 'list' | 'subscribe'>, change: ChangeList): () => void {
  let reading = 0

  async function read(): Promise<void> {
    const own = reading += 1
    const reply = await teamwork.list().catch(() => null)
    if (own !== reading || !reply?.ok) return
    change((known) => [...known, ...reply.data.filter(({ teamworkId }) => !known.some((item) => item.teamworkId === teamworkId))])
  }

  // 事件里带着整份快照，拿它改那一条，不用每动一下就重读一遍。
  const stop = teamwork.subscribe((event) => {
    if (event.type !== 'teamwork-updated') {
      // 电脑慢的时候，刚打开的这一声会晚到，说的就是眼前这个账号。只清不读，以前的分工要到下次打开才看得见。
      // 换了账号的话，这一次登录的接口读不到别人的，照样是空的。
      change(() => noItems)
      void read()
      return
    }
    const { teamworkId, conversationId, title, coordinatorProviderId, coordinatorRejected, rejectedCoordinatorIds, folderName, updatedAt } = event.snapshot
    const status = event.snapshot.savePending ? 'awaiting-customer' : event.snapshot.status
    change((known) => [{ teamworkId, conversationId, title, status, coordinatorProviderId, coordinatorRejected, rejectedCoordinatorIds, folderName, updatedAt }, ...known.filter((item) => item.teamworkId !== teamworkId)])
  })
  void read()

  return () => {
    reading = 0
    stop()
    change(() => noItems)
  }
}

/** 历史对话、搜索里的那几条分工。没接上就是空的；读不到也不挡着别的对话。 */
export function useTeamworkList(teamwork: UiDomainApis['teamwork'] | undefined): ReadonlyArray<TeamworkListItem> {
  const [items, setItems] = useState(noItems)
  useEffect(() => teamwork ? followTeamworks(teamwork, setItems) : undefined, [teamwork])
  return items
}
