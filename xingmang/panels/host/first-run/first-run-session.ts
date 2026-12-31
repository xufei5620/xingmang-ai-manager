import { useEffect, useRef, useState } from 'react'
import type { FirstRunDomainEvent, FirstRunDomainService, FirstRunSnapshot } from '../../../core/first-run-contract'
import { readSendFailure } from '../../pages/first-run/pending-send'
import type { UiDomainApi } from '../bridge'
import type { ChatSession } from '../chat/chat-session'

declare module '../bridge' {
  interface UiDomainApis { readonly firstRun: UiDomainApi<FirstRunDomainService> }
}

/** 一条事件并进首页手里的那一份。换了账号就整份丢掉，等重新读。 */
export function applyFirstRunEvent(snapshot: FirstRunSnapshot, event: FirstRunDomainEvent): FirstRunSnapshot | null {
  switch (event.type) {
    case 'install-state-changed':
      return { ...snapshot, installState: event.installState }
    case 'other-installs-changed':
      return { ...snapshot, otherInstalls: event.otherInstalls }
    case 'pending-send-changed':
      return { ...snapshot, pendingSend: event.pendingSend }
    case 'default-tool-changed':
      return { ...snapshot, defaultTool: event.defaultTool }
    case 'upgrade-notice-changed':
      return { ...snapshot, upgradeNotice: event.upgradeNotice }
    case 'account-scope-reset':
      return null
  }
}

/** 先订阅再读，读的这段时间里来的事件补在读到的那份上，不会漏掉「装好了」。读不到就给 null，首页照常能用。 */
export function watchFirstRun(
  firstRun: Pick<UiDomainApi<FirstRunDomainService>, 'getState' | 'subscribe'>,
  onChange: (snapshot: FirstRunSnapshot | null) => void,
): () => void {
  let active = true
  let snapshot: FirstRunSnapshot | null = null
  /** 正在读的时候来的事件先记着，读完补上；没在读时是 null。 */
  let early: FirstRunDomainEvent[] | null = null

  function update(next: FirstRunSnapshot | null): void {
    snapshot = next
    onChange(next)
  }

  function read(): void {
    const missed: FirstRunDomainEvent[] = []
    early = missed
    void firstRun.getState().then((result) => {
      if (!active) return
      early = null
      update(result.ok
        ? missed.reduce<FirstRunSnapshot | null>((current, event) => current && applyFirstRunEvent(current, event), result.data)
        : null)
    }, () => {
      if (!active) return
      early = null
      update(null)
    })
  }

  const unsubscribe = firstRun.subscribe((event) => {
    if (!active) return
    if (early) early.push(event)
    else if (snapshot && event.type !== 'account-scope-reset') update(applyFirstRunEvent(snapshot, event))
    else {
      // 换了账号，或者上一次没读到：手里的不作数，重新读一次。
      if (snapshot) update(null)
      read()
    }
  })
  read()
  return () => {
    active = false
    unsubscribe()
  }
}

interface FirstRunView {
  readonly owner: string | null
  readonly snapshot: FirstRunSnapshot | null
  readonly refusal: { id: string; amount: number | null } | null
}

function recheckOtherInstalls(chat: ChatSession, before: FirstRunSnapshot, current: FirstRunSnapshot): void {
  if (before.sessionRevision !== current.sessionRevision || before.otherInstalls === current.otherInstalls) return
  // 进度和名单分两路到。取消也会撤下进度，只重查仍显示未安装的工具，不猜装好了。
  const missing = before.otherInstalls?.some(({ providerId }) => {
    if (providerId === current.defaultTool.effectiveProviderId || current.otherInstalls?.some(next => next.providerId === providerId)) return false
    return chat.getState().options.some(option => option.id === providerId && option.availability === 'not-installed')
  })
  if (missing) void chat.reloadCatalog()
}

export function useFirstRunSnapshot(
  firstRun: UiDomainApi<FirstRunDomainService> | undefined,
  owner: string | null,
  balance: string | null,
  chat: ChatSession | null,
) {
  const amount = balance === null ? null : Number(balance)
  const latestAmount = useRef(amount)
  latestAmount.current = amount
  const [view, setView] = useState<FirstRunView | null>(null)
  useEffect(() => {
    // 同一人续期会重读同一条消息。只记第一次被拒的余额，不把刚到账的金额当作起点。
    setView((previous) => owner && previous?.owner === owner ? { ...previous, snapshot: null } : null)
    let last: FirstRunSnapshot | null = null
    return firstRun && watchFirstRun(firstRun, (snapshot) => {
      // 连点时开始、结束可能在同一帧，按通知顺序看，不能等画面更新。
      if (chat && last && snapshot) recheckOtherInstalls(chat, last, snapshot)
      last = snapshot
      const pending = snapshot?.pendingSend
      const id = pending && readSendFailure(pending) === 'balance' ? pending.pendingSendId : null
      const atEvent = latestAmount.current
      // 按通知顺序处理。重发和再次被拒可能在同一帧，不能漏掉中间的发送状态。
      setView((previous) => ({
        owner, snapshot,
        refusal: !id ? null : previous?.refusal?.id === id ? previous.refusal : { id, amount: atEvent },
      }))
    })
  }, [firstRun, owner, chat])
  const current = view?.owner === owner ? view : null
  const canRetry = !!current?.refusal && amount !== null && amount > (current.refusal.amount ?? 0)
  return { snapshot: current?.snapshot ?? null, canRetry }
}
