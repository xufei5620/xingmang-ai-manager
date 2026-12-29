import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CompanionDomainService } from '../../../core/companion-contract'
import { isPageOpen, type SidebarPageId } from '../../app/features'
import { Button } from '../../ui/controls'
import { createBotsController, type BotsApi } from '../../pages/bots/bots-controller'
import { createMemoryUndo, type MemoryUndo } from '../../pages/bots/memory-undo'
import { BotsPage } from '../../pages/bots/BotsPage'
import { resolveMailEntry } from '../../pages/bots/mail-bot'
import type { BotsActions, BotsPageProps } from '../../pages/bots/types'
import { useLeaveGuard } from '../../pages/shared/unsaved-text'
import { createRequestDraft } from '../bot-request-draft'
import type { UiDomainApi, UiDomainApis } from '../bridge'
import { followHostAccount } from '../host-state'
import { defineHostPage, type HostPageProps } from './define'
import { useMailReading } from './use-mail-reading'

declare module '../bridge' {
  interface UiDomainApis { readonly bots: UiDomainApi<CompanionDomainService> }
}

/** 跨过半夜，“昨天”“今天”要跟着变。 */
const clockMilliseconds = 60_000

// 只留下撤销这件事。页面自己的选中项、草稿和事件订阅仍然随页面走。
const undoByAccount = new WeakMap<object, MemoryUndo>()

function memoryUndoFor({ accountScope, domains, showToast, chat }: HostPageProps<'bots'>): MemoryUndo {
  const known = undoByAccount.get(accountScope)
  if (known) return known
  let service: BotsApi = domains.bots
  const scope = chat ? followHostAccount(chat, (next) => {
    service = next.bots
    undo.recheck()
  }) : AbortSignal.abort()
  const undo = createMemoryUndo(scope, () => service, showToast)
  undoByAccount.set(accountScope, undo)
  return undo
}

/** 描述、记忆写了一半时去看别的，先问一句；还是这一页的不问。 */
function askBeforeLeaving(actions: BotsActions, view: BotsPageProps['view'], leave: ReturnType<typeof useLeaveGuard>): BotsActions {
  const openedId = view.page === 'detail' ? view.bot.companionId : null
  return {
    ...actions,
    onOpenOverview: () => view.page === 'overview' ? actions.onOpenOverview() : leave(actions.onOpenOverview),
    onOpenBot: (companionId) => companionId === openedId ? actions.onOpenBot(companionId) : leave(() => actions.onOpenBot(companionId)),
    onCreate: () => view.page === 'create' ? actions.onCreate() : leave(actions.onCreate),
    onAddSuggested: (kind) => leave(() => actions.onAddSuggested(kind)),
  }
}

function BotsHostPage(props: HostPageProps<'bots'>) {
  const { domains, openFeatures, accountScope, signedIn } = props
  const latest = useRef(props)
  latest.current = props
  // 同一账号续期不重置输入框；下一笔交给续期后的接口。换人时整页会重新挂载。
  const [requestDraft] = useState(() => createRequestDraft(accountScope, () => latest.current.domains.bots))
  const [controller] = useState(() => {
    function open(id: SidebarPageId, missing: string) {
      const { navigate, showToast, openFeatures: opened } = latest.current
      if (isPageOpen(id, opened)) navigate(id)
      else showToast({ text: missing })
    }
    return createBotsController({
      service: () => latest.current.domains.bots,
      memory: () => memoryUndoFor(latest.current),
      newId: () => crypto.randomUUID(),
      showToast: (message) => latest.current.showToast(message),
      onOpenMail: () => open('mail', '邮件汇报暂未开放'),
      onRecharge: () => open('recharge', '暂时无法充值'),
      onChangeStartAtLogin: () => open('settings', '请在设置中更改开机自动启动'),
    })
  })
  const { view, overview, loadFailed, newCompanionId, memoryRetries, describing } = useSyncExternalStore(controller.subscribe, controller.getState)
  const leave = useLeaveGuard()
  const [now, setNow] = useState(() => new Date())
  // 邮件是另一个应用，没接通时 Bot 照样能用，所以不写进 requires。
  const { mail: mailService }: Partial<UiDomainApis> = domains
  const mailReading = useMailReading(signedIn && isPageOpen('mail', openFeatures) ? mailService ?? null : null, accountScope)
  useEffect(() => controller.connect(), [controller, domains])
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), clockMilliseconds)
    return () => window.clearInterval(timer)
  }, [])

  if (overview === null) {
    return loadFailed === null
      ? <div className="bots-page" aria-busy="true" />
      : <div className="bots-page"><div className="bots-load-failed" role="alert"><p>{loadFailed}</p><Button onClick={controller.reload}>重试</Button></div></div>
  }
  const { mail, offersMail } = resolveMailEntry(mailReading, now)
  return (
    <BotsPage
      requestDraft={requestDraft}
      describing={describing}
      view={view}
      memoryRetryIds={new Set(memoryRetries.map(({ companionId }) => companionId))}
      overview={offersMail ? overview : { ...overview, suggestedKinds: overview.suggestedKinds.filter((kind) => kind !== 'mail') }}
      mail={mail}
      mailOpen={offersMail}
      now={now}
      newCompanionId={newCompanionId ?? undefined}
      back={{ label: '首页', onBack: () => latest.current.navigate('home') }}
      actions={askBeforeLeaving(controller.actions, view, leave)}
    />
  )
}

export const botsPage = defineHostPage({
  id: 'bots',
  requires: ['bots'],
  entry: { label: 'Bot', icon: 'bird' },
  insideApp: true,
  Page: BotsHostPage,
})
