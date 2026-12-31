import { useEffect, useMemo, useRef } from 'react'
import type { DeviceNoticesDomainService } from '../../../core/device-notices-contract'
import type { FirstRunDomainService, FirstRunSnapshot } from '../../../core/first-run-contract'
import { installAccountAction, readInstallView } from '../../pages/first-run/install-copy'
import type { InstallActions, InstallTarget, InstallView, PendingBalance } from '../../pages/first-run/types'
import { useInstallNotice } from '../../pages/first-run/use-install-notice'
import type { ComposerProvider } from '../../pages/home/types'
import type { UiDomainApi } from '../bridge'
import type { ChatSession, ChatSessionState } from '../chat/chat-session'
import { describeMissingProvider } from '../chat/provider-options'
import { useFirstRunSnapshot } from './first-run-session'
import type { InstallAccountActions } from './use-install-account'
import { createPendingControl, type PendingControl, type PendingControlOptions } from './pending-control'

declare module '../bridge' {
  interface UiDomainApis { readonly deviceNotices: UiDomainApi<DeviceNoticesDomainService> }
}

/** 装完要重启电脑才能用的那颗按钮。有事没做完时由主进程先问。 */
export async function restartComputer(api: Pick<UiDomainApi<DeviceNoticesDomainService>, 'restartComputer'>, notify: (text: string) => void): Promise<void> {
  const result = await api.restartComputer().catch(() => null)
  if (!result?.ok) notify(result?.error.customerMessage ?? '没能重启电脑，请从系统菜单里重启')
}

export interface FirstRunHome {
  readonly snapshot: FirstRunSnapshot
  readonly control: PendingControl
  /** 默认那一家，和它装到哪了。“已就绪”只出现一小会儿。 */
  readonly target: InstallTarget
  readonly notice: InstallView | undefined
  readonly install: InstallView
  readonly actions: InstallActions
  readonly balance: PendingBalance | undefined
  /** 被余额拦下的这一家，现在有余额了。 */
  credited?(providerId: string): boolean
}

export function toTarget({ id, name, logo }: ComposerProvider): InstallTarget {
  return { id, name, logo }
}

function markCredited(view: InstallView | undefined, credited = false): InstallView | undefined {
  return credited && view?.status === 'failed' && view.actionHint === 'topup' ? { ...view, credited } : view
}

/** 首页选着的那一家要不要在输入框底边说一句。选的是没装的别家，正在装就说装到哪了，不然给一个“安装”。 */
export function pickHomeInstall(home: Pick<FirstRunHome, 'snapshot' | 'target' | 'notice' | 'credited'>, provider: ComposerProvider): { target: InstallTarget; view: InstallView; providerId?: string } | undefined {
  if (provider.id === home.snapshot.defaultTool.effectiveProviderId) return home.notice && { target: home.target, view: home.notice }
  const other = home.snapshot.otherInstalls?.find(({ providerId }) => providerId === provider.id)
  // 断网时读不到它装没装，可「AI 智能体」那一页正装着、没装成是知道的，照着说。
  if (!provider.installable && !(provider.unavailable && other)) return undefined
  return { target: toTarget(provider), view: markCredited(other && readInstallView(other, true), home.credited?.(provider.id)) ?? { status: 'missing' }, providerId: provider.id }
}

/** 名单还没刷新或断着网时，菜单和发送按钮也要说清楚是没登录、余额不足、安装还是配置没完成。 */
export function markUnfinishedInstall(home: Pick<FirstRunHome, 'snapshot' | 'credited'>, provider: ComposerProvider): ComposerProvider {
  const { installState, otherInstalls = [] } = home.snapshot
  // 工具列表比配置先就绪时，暂时不提供可发送的型号，保留会话里原来的选择。
  if (installState.providerId === provider.id && installState.phase === 'failed' && installState.actionHint === 'configure-tool') {
    const stateLabel = installState.catalogUnavailable ? '模型列表未就绪' : '配置未完成'
    return { ...provider, models: [], unavailable: true, installable: true, stateLabel }
  }
  if (!provider.unavailable) return provider
  if (installState.providerId === provider.id && installState.phase === 'verifying' && installState.step === 'configure') {
    return { ...provider, stateLabel: '正在配置' }
  }
  const failed = [installState, ...otherInstalls].find(({ providerId, phase }) => providerId === provider.id && phase === 'failed')
  if (!failed) return provider
  const hint = failed.actionHint
  const stateLabel = hint === 'sign-in' || hint === 'topup' ? installAccountAction(hint, home.credited?.(provider.id)).title : '安装未完成'
  return { ...provider, stateLabel, installable: true }
}

interface FirstRunHomeOptions extends Pick<PendingControlOptions, 'notify' | 'onOpenConversation' | 'onOpenPending' | 'onLeavePending'> {
  onCheckNetwork?(): void
  readonly installAccount?: InstallAccountActions
  readonly owner: string | null
  readonly firstRun: UiDomainApi<FirstRunDomainService> | undefined
  readonly deviceNotices: UiDomainApi<DeviceNoticesDomainService> | undefined
  readonly chat: ChatSession | null
  readonly chatState: ChatSessionState
  /** 读不到就是 null，不能当成 0。 */
  readonly balance: string | null
}

/** 第一次打开这一段在首页的样子。`firstRun` 没接通、还没读到时是 null，首页照平常那样用。 */
export function useFirstRunHome(options: FirstRunHomeOptions): FirstRunHome | null {
  const { firstRun, deviceNotices, chat, chatState, balance, notify, owner, installAccount } = options
  const { snapshot, canRetry } = useFirstRunSnapshot(firstRun, owner, balance)
  const latest = useRef({ options, snapshot })
  latest.current = { options, snapshot }

  // 和安装后打开首句一样，接续也交给宿主按真实编号切页。即使没有启用首次安装，也要接上。
  useEffect(() => chat?.onOpenCopy(id => latest.current.options.onOpenConversation(id)), [chat])

  const control = useMemo(() => firstRun && chat && createPendingControl({
    firstRun,
    chat,
    isCurrentOwner: () => owner !== null && latest.current.options.owner === owner,
    getSnapshot: () => latest.current.snapshot,
    notify: (text) => latest.current.options.notify(text),
    onOpenConversation: (id) => latest.current.options.onOpenConversation(id),
    onOpenPending: () => latest.current.options.onOpenPending(),
    onLeavePending: () => latest.current.options.onLeavePending(),
  }), [firstRun, chat, owner])

  const effectiveProviderId = snapshot?.defaultTool.effectiveProviderId ?? null
  const phase = snapshot?.installState.phase
  const pending = snapshot?.pendingSend

  useEffect(() => {
    if (chat && effectiveProviderId !== null && chatState.catalog === 'ready') chat.followDefaultProvider(effectiveProviderId)
  }, [chat, chatState.catalog, effectiveProviderId])

  const previousPhase = useRef(phase)
  useEffect(() => {
    const before = previousPhase.current
    previousPhase.current = phase
    // 装好以后才有型号和权限可选。
    const needsChoice = phase === 'failed' && snapshot?.installState.actionHint === 'configure-tool'
    if ((phase === 'ready' || needsChoice) && before !== undefined && before !== phase) void chat?.reloadCatalog()
  }, [chat, phase, snapshot?.installState.actionHint])

  useEffect(() => {
    if (!pending) return
    if (pending.restoreToComposer) void control?.takeReturned(pending)
    // 选一次文件夹只够开一段对话。
    if (pending.phase === 'dispatched') chat?.dropFolder(pending.draft?.folderId ?? null)
  }, [chat, control, pending])

  const view = snapshot ? markCredited(readInstallView(snapshot.installState, snapshot.defaultTool.showInstallAction), installAccount?.credited(snapshot.installState.providerId ?? '')) : undefined
  const notice = useInstallNotice(view)
  if (!snapshot || !control) return null
  const provider = chatState.providers.find(({ id }) => id === effectiveProviderId) ?? describeMissingProvider(effectiveProviderId ?? '')
  return {
    snapshot,
    control,
    target: toTarget(provider),
    notice,
    install: view ?? { status: 'missing' },
    actions: {
      onInstall: () => control.install(),
      onCheckNetwork: options.onCheckNetwork,
      onSignIn: installAccount?.signIn,
      onTopup: installAccount && ((providerId = effectiveProviderId ?? undefined) => {
        if (providerId) installAccount.topup({ providerId, defaultProviderId: effectiveProviderId })
      }),
      ...(deviceNotices && { onRestart: () => restartComputer(deviceNotices, notify) }),
    },
    credited: installAccount?.credited,
    balance: balance === null ? undefined : { amount: balance, state: canRetry ? 'recharged' : 'empty' },
  }
}
