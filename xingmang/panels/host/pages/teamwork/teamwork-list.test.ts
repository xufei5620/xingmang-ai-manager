import { describe, expect, it, vi } from 'vitest'
import type { TeamworkEvent, TeamworkListItem } from '../../../../core/teamwork-contract'
import type { UiDomainApis } from '../../bridge'
import { followTeamworks } from './teamwork-list'

type TeamworkApi = Pick<UiDomainApis['teamwork'], 'list' | 'subscribe'>

const earlier: TeamworkListItem = {
  teamworkId: 'team-1', conversationId: 'conversation-1', title: '做一个倒计时网页', status: 'completed',
  coordinatorProviderId: 'codex', folderName: '倒计时', updatedAt: '2026-12-31T06:39:00.000Z',
}
const lease = { siteId: 'xm' as const, userId: 7, sessionRevision: 2 }

function follow(list: TeamworkApi['list']) {
  let tell: (event: TeamworkEvent) => void = () => undefined
  let shown: ReadonlyArray<TeamworkListItem> = []
  const stop = followTeamworks({
    list,
    subscribe(listener) {
      tell = listener
      return () => undefined
    },
  }, (change) => { shown = change(shown) })
  return { read: () => shown, tell: (event: TeamworkEvent) => tell(event), stop }
}

describe('the collaborations listed with the conversations', () => {
  it('reads them again when the word about this account comes after the first read', async () => {
    const list = vi.fn<TeamworkApi['list']>(async () => ({ ok: true, data: [earlier] }))
    const { read, tell } = follow(list)
    await vi.waitFor(() => expect(read()).toEqual([earlier]))
    tell({ type: 'account-scope-reset', sessionRevision: 2, lease })
    expect(read()).toEqual([])
    await vi.waitFor(() => expect(read()).toEqual([earlier]))
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('stays empty when this sign-in may no longer read them, and drops an answer that is out of date', async () => {
    let answer: (reply: Awaited<ReturnType<TeamworkApi['list']>>) => void = () => undefined
    const list = vi.fn<TeamworkApi['list']>()
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
      .mockResolvedValue({ ok: false, error: { code: 'ACCOUNT_SWITCHED', customerMessage: '账号已切换。', retryable: false } })
    const { read, tell } = follow(list)
    tell({ type: 'account-scope-reset', sessionRevision: 3, lease: { ...lease, userId: 8, sessionRevision: 3 } })
    answer({ ok: true, data: [earlier] })
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    expect(read()).toEqual([])
  })

  it('leaves nothing behind when the page lets go', async () => {
    const { read, stop } = follow(async () => ({ ok: true, data: [earlier] }))
    await vi.waitFor(() => expect(read()).toHaveLength(1))
    stop()
    expect(read()).toEqual([])
  })
})
