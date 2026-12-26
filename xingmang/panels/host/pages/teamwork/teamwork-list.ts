import { useEffect, useState } from 'react'
import type { TeamworkListItem } from '../../../../core/teamwork-contract'
import type { UiDomainApis } from '../../bridge'

const noItems: ReadonlyArray<TeamworkListItem> = []

/** 历史对话、搜索里的那几条分工。没接上就是空的；读不到也不挡着别的对话。 */
export function useTeamworkList(teamwork: UiDomainApis['teamwork'] | undefined): ReadonlyArray<TeamworkListItem> {
  const [items, setItems] = useState(noItems)

  useEffect(() => {
    if (!teamwork) return undefined
    let current = true
    // 事件里带着整份快照，拿它改那一条，不用每动一下就重读一遍。
    const stop = teamwork.subscribe((event) => {
      if (event.type !== 'teamwork-updated') return
      const { teamworkId, conversationId, title, status, coordinatorProviderId, folderName, updatedAt } = event.snapshot
      setItems((known) => [{ teamworkId, conversationId, title, status, coordinatorProviderId, folderName, updatedAt }, ...known.filter((item) => item.teamworkId !== teamworkId)])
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
