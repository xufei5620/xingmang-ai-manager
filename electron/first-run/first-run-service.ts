import { randomUUID } from 'node:crypto'
import type { InstallFinished } from '../agents/agents-service'
import { raceAbort } from '../bounded-response'
import { InstallAccountGateError } from '../install-account-gate'
import { RemoteFeatureOffError } from '../remote-features'
import type { AgentToolFailure } from '../ui-bridge/core/agents-contract'
import { resolveInstallFailureDetail, type InstallDetail, type InstallFailureObserver } from '../usage-stats'
import { isActiveProviderId } from '../catalog'
import type { DiskSpaceReading } from '../disk-space'
import { buildProblemCode } from '../problem-reports/codes'
import type { FirstRunArtifacts } from './artifacts'
import {
  builtinDefaultProviderId,
  providerBillingSource,
  resolveDefaultTool,
  unreachableToolMessage,
  type FirstRunCustomerProfile,
  type FirstRunProvider,
} from './default-tool'
import { canRetryToolSetup, dispatchFailedMessage, unconfirmedCode, type FirstRunDispatchOutcome, type FirstRunDispatchRequest, type FirstRunToolReadiness } from './dispatch'
import { parseDraftFields, parseDraftText, parseFirstRunId, parseOpenArtifact } from './input'
import { classifyInstallFailure, describeInstallAccountFailure, installFailureMessages, measureDiskShortage, resolveInstallDiskShortage, restartMessage, type FirstRunInstallFailure } from './install-failure'
import { toFirstRunProgress, type FirstRunInstaller, type FirstRunInstallProgress } from './installers'
import type { FirstRunMetrics } from './metrics'
import type { FirstRunUnsentStore, UnsentMessage } from './unsent-store'
import type { UpgradeNoticeController } from './upgrade-notice'
import type { ToolInstallCancel, ToolInstallEntry, ToolInstallFailure, ToolInstallPreparation, ToolInstallRun } from '../tool-install-board'
import type { ChatBillingSourceKind } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiActionHint, UiResult } from '../ui-bridge/core/common'
import type {
  FirstRunDefaultToolResolution,
  FirstRunDiskSpace,
  FirstRunDomainEvent,
  FirstRunDomainService,
  FirstRunErrorCode,
  FirstRunInstallFailureKind,
  FirstRunInstallPhase,
  FirstRunInstallState,
  FirstRunOpenArtifactResult,
  FirstRunPendingSendDraft,
  FirstRunPendingSendPhase,
  FirstRunPendingSendSnapshot,
  FirstRunSnapshot,
  FirstRunUpgradeNoticeSnapshot,
  FirstRunWithdrawPendingSendResult,
} from '../ui-bridge/core/first-run-contract'

/** 跟「AI 智能体」合用的那份安装进度，这里按首页的工具编号查。 */
export interface FirstRunSharedInstalls {
  /** 现在哪一页在装、装到哪了。没在装是 null。 */
  current(providerId: string): ToolInstallEntry | null
  /** 上次退出软件时还没装完，这次还没再装过。 */
  interrupted(providerId: string): boolean
  /** 换工具再选回时，仍按发起那一页决定在哪儿重试。 */
  failure(providerId: string): ToolInstallFailure | null
  deepSeekCancelled(): boolean
  /** 已经装着了，或者又开始装了：不用再提上次。 */
  forget(providerId: string): void
  start(providerId: string, cancel: ToolInstallCancel): ToolInstallRun | null
  /** 告诉「AI 智能体」首页还在准备什么；没有就给 null。 */
  prepare(providerId: string, state: ToolInstallPreparation | null): void
  failPreparation?(providerId: string, failure: AgentToolFailure): void
  subscribe(listener: (providerId: string) => void): () => void
}

export interface FirstRunServiceOptions {
  readonly getLease: () => UiAccountLease | null
  readonly listProviders: (lease: UiAccountLease) => Promise<readonly FirstRunProvider[]>
  readonly readProfile: (lease: UiAccountLease) => Promise<FirstRunCustomerProfile>
  /** 客户点了另一家的「安装」：等于自己选了它当默认。 */
  readonly saveExplicitDefault: (lease: UiAccountLease, providerId: string) => Promise<void>
  readonly installerFor: (providerId: string) => FirstRunInstaller | null
  readonly assertInstallAllowed?: (providerId: string, signal: AbortSignal) => Promise<void>
  /** 不给就只认首页自己装的。 */
  readonly installs?: FirstRunSharedInstalls
  /** 这个工具要用的盘。读不到给 null，照样往下装。 */
  readonly readInstallDiskSpace: (providerId: string) => Promise<DiskSpaceReading | null>
  /** 对话服务从换账号里恢复好了没有。没好就读工具、发消息，只会得到「账号已切换」。 */
  readonly whenChatReady: () => Promise<void>
  readonly whenToolReady: (providerId: string) => Promise<FirstRunToolReadiness>
  readonly retryToolSetup: (providerId: string) => Promise<void>
  readonly dispatch: (request: FirstRunDispatchRequest) => Promise<FirstRunDispatchOutcome>
  readonly upgradeNotice: UpgradeNoticeController
  /** 等着发的那条在这台电脑上留一份，退出、关掉以后回到输入框。不给就只在内存里。 */
  readonly unsent?: FirstRunUnsentStore
  /** 带着 linkId 关提示时，先替客户打开那一处。界面自己跳转的不用传。 */
  readonly openRelocationLink?: (linkId: string) => Promise<void>
  readonly artifacts: FirstRunArtifacts
  /** 首页替客户装的有结果了。装好以后接着发他写好的那句话的不叫，等回答出来再说。 */
  readonly onInstallFinished?: (finished: InstallFinished) => void
  readonly onInstallFailure?: InstallFailureObserver
  readonly metrics?: FirstRunMetrics
  readonly log?: (level: 'info' | 'warn' | 'error', event: string, message: string, detail?: Record<string, unknown>) => void
  readonly now?: () => Date
}

export interface FirstRunServiceHost {
  readonly service: FirstRunDomainService
  /** 要换账号了：当场叫停正在装的，等它收尾。还没确定换不换得成，等着发的那条先留着。 */
  quiesce(): Promise<void>
  /** 登录、退出、换账号，或者同一个人续期之后调一次。没换人时会话接着用，换了人整份作废。 */
  onAccountChanged(change: { readonly userChanged: boolean }): void
  /** 这一次登录、切换、退出做完了，成没成都调：没换人的接着装、接着发，新账号这时才开始装。 */
  transitionSettled(): void
  /** 设置里换了默认工具、别处装好或卸掉了工具之后调。 */
  onToolsChanged(): Promise<void>
  /**
   * 退出就没了的那条消息。已经在这台电脑上留了一份的不算：下次打开会回到输入框。`maybe-sent` 是正在发、或者说不准发没发的：
   * 不能叫客户复制了重发，会付两次钱。正在装的由安装队列自己报，这里不算。
   */
  pendingMessage(): 'unsent' | 'maybe-sent' | null
  dispose(): void
}

interface PendingSend {
  readonly id: string
  /** 这条在这台电脑上留的那几份。上次留下的可能不止一份。 */
  readonly heldIds: readonly string[]
  phase: Exclude<FirstRunPendingSendPhase, 'none' | 'discarded-on-account-change'>
  draft: FirstRunPendingSendDraft
  clientRequestId: string
  conversationId: string | null
  turnId: string | null
  failure: { code: string; message: string; actionHint: UiActionHint } | null
  /** 修改待发内容会清掉旧提示，但发送前还是得补上一次没写好的配置。 */
  retrySetup?: boolean
  /**
   * 说不准发没发出去过。一旦是，就一直是，直到对话服务明确回「收下了」：再核对时没问成、
   * 甚至回「这次没发」，都证明不了上一次没发。清掉它，客户就能改一句换个编号再发，付两次钱。
   */
  unconfirmed: boolean
  restoreToComposer: boolean
  message: string
}

interface InstallRun {
  readonly providerId: string
  readonly elevationConfirmed: boolean
  readonly controller: AbortController
  /** 客户在「AI 智能体」那一页点了取消：不算没装成。 */
  cancelled: boolean
}

type InstallMode = 'install' | 'resume' | 'check-setup' | 'retry-setup' | 'follow'

interface Session {
  /** 同一个人续期、或者换账号没换成，只换成新的这一次登录，别的都留着。 */
  lease: UiAccountLease
  providers: readonly FirstRunProvider[]
  resolution: FirstRunDefaultToolResolution
  install: FirstRunInstallState
  pending: PendingSend | null
  /** 首页正在看的那一次。换了工具，前一次的结果不再改首页。 */
  run: InstallRun | null
  /** 换账号期间停下的、或者不该在那时候开始的安装，换完再接着装。 */
  paused: Pick<InstallRun, 'providerId' | 'elevationConfirmed'> | null
  /** 上一次告诉界面的别家安装，没变就不重复说。 */
  others: string
}

type ServiceError = UiResult<never, FirstRunErrorCode>

const installingPhases: ReadonlySet<FirstRunInstallPhase> = new Set(['checking', 'queued', 'installing-runtime', 'installing-tool', 'verifying'])
function waitsForInstall(phase: FirstRunInstallPhase): boolean {
  return phase === 'waiting-elevation' || installingPhases.has(phase)
}

/** 两页共享同一句归类后的提示，安装器的报错原文不传给界面。 */
function buildInstallFailureCard(
  failure: FirstRunInstallFailure, error: unknown, diskSpace: FirstRunDiskSpace | null, networkTimeout: boolean,
): AgentToolFailure {
  if (error instanceof InstallAccountGateError) return describeInstallAccountFailure(error, 'install')
  const card = { kind: 'failed', task: 'install', title: '安装未完成', shortLabel: '安装未完成' } as const
  if (failure.restart) return { ...card, reason: 'needs-restart', detail: restartMessage }
  const detail = networkTimeout ? '网络连接超时，请检查网络后重试。' : failure.message ?? installFailureMessages[failure.kind]
  if (failure.kind === 'unknown') return { ...card, detail }
  const reason = failure.retryable === false ? 'administrator-required' : failure.kind
  return { ...card, reason, detail, ...(networkTimeout ? { networkTimeout: true } : {}), ...(diskSpace ? { diskSpace } : {}) }
}

/** 首页的提示会把几种原因合成一句。只用安装器的判定和实际进度，不能从提示语反推编号。 */
function resolveInstallProblemCode(providerId: string, detail: InstallDetail | null): string | undefined {
  const target = providerId === builtinDefaultProviderId ? 'deepseek' : providerId
  if (!detail || (target !== 'deepseek' && !isActiveProviderId(target))) return
  return buildProblemCode({ kind: 'install', target, ...detail }) ?? undefined
}

function createRelease(): { readonly promise: Promise<void>; release(): void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

const elevationPrompt = {
  reason: '要先装好运行环境，需要系统授权一次。',
  declineImpact: '不安装时，仍可使用其他已安装的 AI。',
}
const maybeSentMessage = '上一条可能已经发出，请先查看对话。'
const recheckFailedMessage = '暂时未能核对，请稍后再试。'
const queuedMessage = '安装完成后自动发送。'
const pausedMessage = '安装未完成，消息尚未发送，内容已保留。'
const restartPausedMessage = '消息尚未发送，重启后会放回输入框。'
const restoredMessage = '上次等待发送的内容已放回输入框，请核对后再发送。'
const switchedToolMessage = '已切换工具，内容已退回输入框。'
const billingChangedMessage = '扣费来源已变化，请核对后再发送。'

function fail(
  code: FirstRunErrorCode,
  customerMessage: string,
  options: { retryable?: boolean; actionHint?: UiActionHint } = {},
): ServiceError {
  return { ok: false, error: { code, customerMessage, retryable: options.retryable ?? false, actionHint: options.actionHint ?? 'none' } }
}

function sameLease(left: UiAccountLease | null, right: UiAccountLease): boolean {
  return left !== null && left.siteId === right.siteId && left.userId === right.userId && left.sessionRevision === right.sessionRevision
}

function sameUser(left: UiAccountLease | null, right: UiAccountLease): boolean {
  return left !== null && left.siteId === right.siteId && left.userId === right.userId
}

function isUnconfirmed(pending: PendingSend): boolean {
  return pending.unconfirmed && pending.phase !== 'dispatched' && pending.phase !== 'withdrawn'
}

function cloneDraft(draft: FirstRunPendingSendDraft): FirstRunPendingSendDraft {
  return { ...draft, attachmentIds: [...draft.attachmentIds], skillIds: [...draft.skillIds] }
}

/**
 * 工具没装好时读不到型号和权限，客户没得选。装好以后没选的用工具报的默认型号；
 * 权限只补「每次都问」，工具没有这一档就留空，由客户自己选。
 */
function fillDraftDefaults(draft: FirstRunPendingSendDraft, provider: FirstRunProvider | null): FirstRunPendingSendDraft {
  const support = provider?.permissionSupport
  return {
    ...draft,
    modelId: draft.modelId ?? provider?.models?.find((model) => model.isDefault)?.id ?? null,
    permissionMode: draft.permissionMode ?? (support?.supported && support.modes.includes('ask') ? 'ask' : null),
  }
}

const emptyPending: FirstRunPendingSendSnapshot = {
  pendingSendId: null, phase: 'none', draft: null, dispatchedConversationId: null, dispatchedTurnId: null,
  canEdit: false, canWithdraw: false, canRetryInstall: false, canRetryDispatch: false,
  failureCode: null, failureMessage: null, actionHint: 'none', restoreToComposer: false, customerMessage: '',
}

function describePending(pending: PendingSend | null, kept: boolean): FirstRunPendingSendSnapshot {
  if (!pending) return emptyPending
  const { phase } = pending
  // 说不准发没发出去的不给「修改」：改了就是另一条，上一条要是真发了，客户会付两次钱。
  const unconfirmed = isUnconfirmed(pending)
  const waiting = phase === 'queued-for-install' || phase === 'paused-on-install-failed' || phase === 'dispatch-failed'
  return {
    pendingSendId: pending.id,
    phase,
    draft: cloneDraft(pending.draft),
    dispatchedConversationId: phase === 'dispatched' || unconfirmed ? pending.conversationId : null,
    dispatchedTurnId: pending.turnId,
    canEdit: waiting && !unconfirmed,
    canWithdraw: waiting || phase === 'editing',
    canRetryInstall: phase === 'paused-on-install-failed',
    canRetryDispatch: phase === 'dispatch-failed',
    failureCode: pending.failure?.code ?? null,
    failureMessage: pending.failure?.message ?? null,
    actionHint: pending.failure?.actionHint ?? 'none',
    restoreToComposer: pending.restoreToComposer,
    ...(kept && !unconfirmed && (waiting || phase === 'editing') ? { savedForReturn: true as const } : {}),
    customerMessage: pending.message,
  }
}

function sameConversationOptions(left: FirstRunPendingSendDraft, right: FirstRunPendingSendDraft): boolean {
  return left.folderId === right.folderId && left.modelId === right.modelId && left.reasoningEffort === right.reasoningEffort
    && left.permissionMode === right.permissionMode && left.interactionMode === right.interactionMode && left.fastMode === right.fastMode
}

/**
 * 第一次打开这一段的主进程状态：默认用哪一家、装到哪了、装好前点的那条消息、旧版升级提示、打开成果文件。
 * 状态只在内存里，跟着登录的那个人走；换了人整份作废，不续发、不留给下一个人。
 * 只有等着发的那条另留一份在这台电脑上，同一个人下次来时回到输入框，由他自己再点发送。
 */
export function createFirstRunService(options: FirstRunServiceOptions): FirstRunServiceHost {
  const listeners = new Set<(event: FirstRunDomainEvent) => void>()
  const now = options.now ?? (() => new Date())
  let session: Session | null = null
  let loading: { lease: UiAccountLease; promise: Promise<Session | null> } | null = null
  // 整机的事，换账号不清；下次启动自动归零。
  let restartRequired = false
  /** 正在替哪一家跟「AI 智能体」说「还在准备」。 */
  let preparedProviderId: string | null = null
  let disposed = false
  // 换账号从开始到做完的这一段：不读工具列表，不开始新的安装。
  let transitioning = false
  // 换账号开始的那一刻放手，做完再换一个新的。
  let leaving = createRelease()
  // 每换一次就加一，之前读到一半的工具列表回来也不认。
  let loadEpoch = 0
  // 取消和重装都会查名单。安装器的复核只更新名单，不作废设置里刚选的默认工具。
  let nextToolRead = 0
  let latestRefresh = 0
  let appliedList = 0
  // 每一家还没收尾的安装。叫停以后系统安装程序可能还在跑，同一家的下一次要等它做完，不能撞上去。
  const settling = new Map<string, Promise<void>>()

  function isCurrent(target: Session): boolean {
    return !disposed && !transitioning && session === target && sameLease(options.getLease(), target.lease)
  }

  function emit(event: FirstRunDomainEvent): void {
    if (disposed || (options.getLease()?.sessionRevision ?? event.sessionRevision) !== event.sessionRevision) return
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error) {
        options.log?.('warn', 'first_run.listener_failed', '第一次打开的状态通知失败', { error })
      }
    }
  }

  function dropHeld(target: Session, pending: PendingSend | null): void {
    for (const id of pending?.heldIds ?? []) void options.unsent?.drop(target.lease, id)
  }

  function describeCurrent(target: Session): FirstRunPendingSendSnapshot {
    const { lease, pending } = target
    return describePending(pending, pending !== null && options.unsent?.isKept(lease, pending.id) === true)
  }

  /** 电脑里留的那一份跟着这条走：还没发的留着，发出去的、说不准发没发的不留。 */
  function hold(target: Session): void | Promise<void> {
    const { pending } = target
    // 正在发的由发送那一步自己拿掉、放回；上次留下的本来就在，等界面收到了再删。
    if (!pending || pending.phase === 'auto-dispatching') return
    if (pending.phase === 'dispatched' || pending.unconfirmed) dropHeld(target, pending)
    else if (pending.heldIds.includes(pending.id)) return options.unsent?.keep(target.lease, pending.id, pending.draft)
  }

  function emitPending(target: Session): void {
    const { pending } = target
    const keeping = hold(target)
    const told = describeCurrent(target)
    emit({ type: 'pending-send-changed', sessionRevision: target.lease.sessionRevision, pendingSend: told })
    // 存盘比通知晚一步。存好了再说一次，离开账号前那一问才不会把已经存好的说成会丢。
    if (!keeping || told.savedForReturn) return
    void keeping.then(() => {
      if (session !== target || target.pending !== pending) return
      const pendingSend = describeCurrent(target)
      if (pendingSend.savedForReturn) emit({ type: 'pending-send-changed', sessionRevision: target.lease.sessionRevision, pendingSend })
    })
  }

  function emitResolution(target: Session): void {
    emit({ type: 'default-tool-changed', sessionRevision: target.lease.sessionRevision, defaultTool: target.resolution })
  }

  function effectiveProvider(target: Session): FirstRunProvider | null {
    return target.providers.find((provider) => provider.id === target.resolution.effectiveProviderId) ?? null
  }

  function buildInstallState(
    providerId: string | null,
    phase: FirstRunInstallPhase,
    customerMessage: string,
    extra: {
      failureKind?: FirstRunInstallFailureKind; problemCode?: string; networkTimeout?: true; retryable?: boolean; actionHint?: UiActionHint
      step?: FirstRunInstallState['step']; progressPercent?: number | null; diskSpace?: FirstRunDiskSpace; interrupted?: boolean
      retryPage?: FirstRunInstallState['retryPage']
    } = {},
  ): FirstRunInstallState {
    const waitingElevation = phase === 'waiting-elevation'
    return {
      providerId,
      phase,
      failureKind: extra.failureKind ?? null,
      ...(extra.networkTimeout ? { networkTimeout: true } : {}),
      ...(extra.problemCode ? { problemCode: extra.problemCode } : {}),
      requiresElevationConfirmation: waitingElevation,
      elevationPrompt: waitingElevation ? elevationPrompt : null,
      restartRequired,
      retryable: extra.retryable ?? (phase === 'failed' || waitingElevation),
      actionHint: extra.actionHint ?? (phase === 'failed' ? 'retry' : waitingElevation ? 'install-tool' : 'none'),
      customerMessage,
      ...(extra.step ? { step: extra.step } : {}),
      ...(extra.interrupted ? { interrupted: true } : {}),
      ...(extra.retryPage ? { retryPage: extra.retryPage } : {}),
      progressPercent: extra.progressPercent ?? null,
      ...(extra.diskSpace ? { diskSpace: extra.diskSpace } : {}),
      updatedAt: now().toISOString(),
    }
  }

  function progressInstallState(providerId: string, { phase, step, percent }: FirstRunInstallProgress): FirstRunInstallState {
    return buildInstallState(providerId, phase, phase === 'queued' ? '前一项安装完成后自动开始。' : '正在安装。', { step, progressPercent: percent })
  }

  function sharedFailureState(providerId: string, { reason, detail, diskSpace, networkTimeout, actionHint, fromHome }: ToolInstallFailure): FirstRunInstallState {
    const retryPage = fromHome ? undefined : 'agents'
    if (reason === 'needs-restart') return buildInstallState(providerId, 'needs-restart', restartMessage, { retryPage })
    const administrator = reason === 'administrator-required'
    return buildInstallState(providerId, 'failed', detail, {
      failureKind: administrator ? 'elevation-declined' : reason ?? 'unknown', retryable: !administrator, retryPage,
      diskSpace, networkTimeout, actionHint,
    })
  }

  /**
   * 还没装的这一家，在别处是不是正装着、没装成，或者上次没装完。都不是就是 null。
   * 断网时对话那边读不到账号，只会说这一家连不上，不说它没装。正装着、没装成是「AI 智能体」亲眼看见的，照它说的写。
   */
  function sharedInstallState(provider: FirstRunProvider): FirstRunInstallState | null {
    if (provider.availability !== 'not-installed' && provider.availability !== 'unavailable') return null
    const entry = options.installs?.current(provider.id)
    if (entry) return progressInstallState(provider.id, toFirstRunProgress(entry))
    const failure = options.installs?.failure(provider.id)
    if (failure) return sharedFailureState(provider.id, failure)
    if (provider.availability !== 'not-installed') return null
    return options.installs?.interrupted(provider.id)
      ? buildInstallState(provider.id, 'idle', `${provider.displayName} 上次没装完。`, { interrupted: true })
      : null
  }

  /** 默认用哪一家。客户自己点了装、没装完就退出的不自己接着装，写明以后等他点「继续安装」；星芒自己装的 DeepSeek 照旧接着装。 */
  function resolveTool(profile: FirstRunCustomerProfile, providers: readonly FirstRunProvider[]): FirstRunDefaultToolResolution {
    const resolution = resolveDefaultTool(profile, providers)
    const { effectiveProviderId: providerId } = resolution
    const chosen = providerId !== null && providerId === profile.explicitDefaultProviderId && providerId !== builtinDefaultProviderId
    const cancelled = providerId === builtinDefaultProviderId && options.installs?.deepSeekCancelled()
    return resolution.autoInstallAllowed && (cancelled || (chosen && options.installs?.interrupted(providerId)))
      ? { ...resolution, autoInstallAllowed: false, showInstallAction: true }
      : resolution
  }

  function forgetInstalled(providers: readonly FirstRunProvider[]): void {
    for (const provider of providers) if (provider.availability === 'ready') options.installs?.forget(provider.id)
  }

  function otherInstalls(target: Session): FirstRunInstallState[] {
    return target.providers.flatMap((provider) => {
      const state = provider.id === target.resolution.effectiveProviderId ? null : sharedInstallState(provider)
      return state ? [state] : []
    })
  }

  function emitOthers(target: Session): void {
    const installs = otherInstalls(target)
    const key = JSON.stringify(installs.map(({ updatedAt, ...state }) => state))
    if (key === target.others) return
    target.others = key
    emit({ type: 'other-installs-changed', sessionRevision: target.lease.sessionRevision, otherInstalls: installs })
  }

  function restingInstallState(providers: readonly FirstRunProvider[], resolution: FirstRunDefaultToolResolution): FirstRunInstallState {
    const provider = providers.find((candidate) => candidate.id === resolution.effectiveProviderId)
    if (provider?.availability === 'ready') return buildInstallState(provider.id, 'ready', `${provider.displayName} 已就绪。`)
    if (provider && restartRequired) return buildInstallState(provider.id, 'needs-restart', restartMessage)
    const shared = provider && sharedInstallState(provider)
    if (shared) return shared
    // 界面据此给「重试」：点了会重新读一遍。
    if (provider?.availability === 'unavailable') {
      return buildInstallState(provider.id, 'idle', unreachableToolMessage(provider), { retryable: true, actionHint: 'retry' })
    }
    return buildInstallState(provider?.id ?? null, 'idle', provider ? `${provider.displayName} 尚未安装。` : resolution.notice ?? '')
  }

  /** 首页在核对、在等授权时，「AI 智能体」那一页也要这么写。 */
  function sharePreparation(install: FirstRunInstallState | null): void {
    const providerId = install?.providerId ?? null
    const state = install?.phase === 'waiting-elevation' ? 'authorization' : install?.phase === 'checking' ? 'checking' : null
    if (preparedProviderId !== null && preparedProviderId !== providerId) options.installs?.prepare(preparedProviderId, null)
    preparedProviderId = state && providerId
    if (providerId !== null) options.installs?.prepare(providerId, state)
  }

  function setInstall(target: Session, install: FirstRunInstallState): void {
    target.install = install
    sharePreparation(install)
    if (install.phase === 'ready') options.metrics?.mark('default_tool_ready')
    emit({ type: 'install-state-changed', sessionRevision: target.lease.sessionRevision, installState: install })
  }

  /** 还是同一个人，只是登录换了一次：会话挪过去，等着发的那条和编号都不变。 */
  function adoptLease(lease: UiAccountLease): boolean {
    if (!session || !sameUser(lease, session.lease)) return false
    session.lease = lease
    return true
  }

  /** 上次没发的只回到输入框，绝不接着自动发：客户这次不一定还想发，发了要付钱。 */
  function restorePending(left: readonly UnsentMessage[], resolution: FirstRunDefaultToolResolution): PendingSend | null {
    if (left.length === 0) return null
    return {
      id: `pending-${randomUUID()}`,
      heldIds: left.map(({ id }) => id),
      phase: 'withdrawn',
      draft: {
        providerId: resolution.effectiveProviderId ?? builtinDefaultProviderId,
        billingSourceKind: resolution.billingSourceKind ?? 'xingmang-account',
        text: left.map(({ text }) => text).join('\n'),
        attachmentIds: [],
        skillIds: [...new Set(left.flatMap(({ skillIds }) => skillIds))],
        folderId: left.find(({ folderId }) => folderId !== null)?.folderId ?? null,
        modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null,
      },
      clientRequestId: randomUUID(),
      conversationId: null,
      turnId: null,
      failure: null,
      unconfirmed: false,
      restoreToComposer: true,
      message: restoredMessage,
    }
  }

  /** 读一次工具列表和客户以前的选择。同一次登录里同时来几个请求，只读一次。 */
  async function ensureSession(): Promise<Session | null> {
    const lease = options.getLease()
    if (!lease || disposed || transitioning) return null
    if (adoptLease(lease)) return session
    if (loading && sameLease(lease, loading.lease)) return loading.promise
    const epoch = loadEpoch
    const promise = (async () => {
      await options.whenChatReady()
      const [providers, profile, left] = await Promise.all([options.listProviders(lease), options.readProfile(lease), options.unsent?.read(lease) ?? []])
      if (disposed || epoch !== loadEpoch || !sameLease(options.getLease(), lease)) return null
      const resolution = resolveTool(profile, providers)
      const created: Session = {
        lease, providers, resolution, install: restingInstallState(providers, resolution), pending: restorePending(left, resolution), run: null, paused: null, others: '[]',
      }
      session = created
      forgetInstalled(providers)
      if (created.install.phase === 'ready') options.metrics?.mark('default_tool_ready')
      if (resolution.autoInstallAllowed && created.install.phase !== 'needs-restart') startInstall(created, false)
      return created
    })()
    const entry = { lease, promise }
    loading = entry
    try {
      return await promise
    } finally {
      if (loading === entry) loading = null
    }
  }

  async function withSession<T>(
    operation: (target: Session) => Promise<UiResult<T, FirstRunErrorCode>> | UiResult<T, FirstRunErrorCode>,
  ): Promise<UiResult<T, FirstRunErrorCode>> {
    const lease = options.getLease()
    if (!lease) return fail('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
    async function run(): Promise<UiResult<T, FirstRunErrorCode>> {
      const target = await ensureSession()
      if (!target || !isCurrent(target) || !sameLease(lease, target.lease)) return switched()
      const result = await operation(target)
      return isCurrent(target) ? result : switched()
    }
    try {
      // 换账号一开始就放手：里面可能正等对话服务恢复、等密钥写好，它们等的又是换账号做完。
      // 只是不让这次请求再等，做到一半的照样做完，结果记在这条消息上。
      return await Promise.race([run(), leaving.promise.then(switched)])
    } catch (error) {
      options.log?.('error', 'first_run.operation_failed', '第一次打开的操作失败', { error })
      return fail('SERVER_ERROR', '暂时无法读取工具状态，请重试。', { retryable: true, actionHint: 'retry' })
    }
  }

  function switched(): ServiceError {
    return fail('ACCOUNT_SWITCHED', '账号已切换，请重试。')
  }

  function pausePending(target: Session): void {
    if (target.pending?.phase !== 'queued-for-install') return
    target.pending.phase = 'paused-on-install-failed'
    target.pending.message = pausedInstallMessage(target.install)
    emitPending(target)
  }

  function pausedInstallMessage(install: FirstRunInstallState): string {
    if (install.catalogUnavailable) return '未能读取模型列表，消息尚未发送，内容已保留。'
    if (install.actionHint === 'configure-tool') return '配置未完成，消息尚未发送，内容已保留。'
    return install.phase === 'needs-restart' ? restartPausedMessage : pausedMessage
  }

  /** 换工具、换收费来源以后，原来那条不能再自动发，退回输入框由客户自己定。 */
  function returnPendingToComposer(target: Session, message: string): void {
    const phase = target.pending?.phase
    if (!target.pending || phase === 'auto-dispatching' || phase === 'dispatched' || phase === 'withdrawn') return
    const note = isUnconfirmed(target.pending) ? `${message}${maybeSentMessage}` : message
    target.pending = { ...target.pending, phase: 'withdrawn', failure: null, restoreToComposer: true, message: note }
    emitPending(target)
  }

  function failInstall(
    target: Session, providerId: string, error: unknown,
    failure: FirstRunInstallFailure, card: AgentToolFailure, details: Pick<FirstRunInstallState, 'diskSpace' | 'problemCode' | 'networkTimeout'>,
  ): void {
    options.log?.('warn', 'first_run.install_failed', '默认工具未能装好', {
      providerId, kind: failure.restart ? 'needs-restart' : failure.kind, error,
    })
    if (failure.restart) {
      restartRequired = true
      setInstall(target, buildInstallState(providerId, 'needs-restart', restartMessage))
    } else {
      setInstall(target, buildInstallState(providerId, 'failed', card.detail, {
        failureKind: failure.kind, retryable: failure.retryable ?? true, actionHint: card.actionHint, ...details,
      }))
    }
    pausePending(target)
    const name = target.providers.find(({ id }) => id === providerId)?.displayName
    if (name) options.onInstallFinished?.({ name, task: 'install', succeeded: false })
  }

  async function reloadProviders(target: Session): Promise<void> {
    const read = ++nextToolRead
    const epoch = loadEpoch
    await options.whenChatReady()
    const providers = await options.listProviders(target.lease)
    if (!isCurrent(target) || epoch !== loadEpoch || read < appliedList) return
    appliedList = read
    target.providers = providers
  }

  async function finishInstall(target: Session, run: InstallRun, mode: InstallMode): Promise<void> {
    const { providerId } = run
    const needsSetup = providerId === 'codex' || providerId === 'claude'
    // 安装器返回时账号配置可能还在排队。保留本次 run，防止并发的工具列表刷新提前报就绪。
    if (needsSetup) {
      setInstall(target, buildInstallState(providerId, 'verifying', '正在配置。', { step: 'configure' }))
      let readiness: FirstRunToolReadiness
      try {
        if (mode === 'retry-setup') {
          await options.retryToolSetup(providerId)
          if (!isCurrent(target) || target.run !== run) return
        }
        readiness = await options.whenToolReady(providerId)
      } catch {
        readiness = { status: 'needs-attention', reason: '请重试配置。', action: 'retry' }
      }
      if (!isCurrent(target) || target.run !== run) return
      if (readiness.status !== 'ready') {
        target.run = null
        const retryable = canRetryToolSetup(readiness)
        setInstall(target, buildInstallState(providerId, 'failed', retryable ? '请重试配置。' : readiness.reason, {
          failureKind: 'unknown', step: 'configure', actionHint: 'configure-tool', retryable,
        }))
        pausePending(target)
        return
      }
    }
    // 配置可能比安装晚完成。等完再读工具列表，不能拿等待前的型号和收费来源发送。
    let readFailed = false
    try {
      await reloadProviders(target)
    } catch (error) {
      if (!needsSetup) throw error
      readFailed = true
    }
    if (!isCurrent(target) || target.run !== run) return
    const provider = effectiveProvider(target)
    if (needsSetup && (readFailed || !provider || provider.availability === 'unavailable'
      || provider.availability === 'not-configured' || (provider.availability === 'ready' && provider.models?.length === 0))) {
      // 安装、配置都已经完成。重新检测只复核配置和模型列表，不再跑安装器。
      target.run = null
      setInstall(target, {
        ...buildInstallState(providerId, 'failed', '暂时未能读取可用模型，请稍后重新检测。', {
          failureKind: 'unknown', actionHint: 'configure-tool', retryable: false,
        }),
        catalogUnavailable: true,
      })
      pausePending(target)
      return
    }
    if (provider?.availability !== 'ready') {
      // 再次检测仍然找不到工具，不足以推断文件被删或操作系统拒绝了访问。
      throw new Error(provider?.availability === 'not-installed' ? '安装后仍未检测到工具' : '安装后仍不可用')
    }
    target.run = null
    target.resolution = { ...target.resolution, autoInstallAllowed: false, showInstallAction: false }
    setInstall(target, buildInstallState(providerId, 'ready', `${provider.displayName} 已就绪。`))
    emitResolution(target)
    // 在「AI 智能体」那一页装的，由发起安装的那一页通知一次。
    if (!target.pending && mode !== 'follow') options.onInstallFinished?.({ name: provider.displayName, task: 'install', succeeded: true })
    await dispatchIfReady(target)
  }

  function startInstall(target: Session, elevationConfirmed: boolean, mode: InstallMode = 'install'): void {
    const providerId = target.resolution.effectiveProviderId
    if (!providerId || target.run?.providerId === providerId) return
    if (options.installs?.current(providerId)?.page === 'agents') {
      // 「AI 智能体」那一页正装着同一个，跟着它走，不另起一份。
      target.paused = null
      setInstall(target, restingInstallState(target.providers, target.resolution))
      return
    }
    // 还没真的开始装，先核对磁盘、要不要授权。界面写「正在检测」，不写「正在安装」。
    setInstall(target, buildInstallState(providerId, 'checking', '正在准备。'))
    if (transitioning) {
      target.paused = { providerId, elevationConfirmed }
      return
    }
    target.paused = null
    const run: InstallRun = { providerId, elevationConfirmed, controller: new AbortController(), cancelled: false }
    target.run = run
    options.installs?.forget(providerId)
    void runInstall(target, run, mode)
  }

  /** 只记安装本身，不含装完以后读列表、发消息：那两步要等对话服务，换账号时不能陪它等。 */
  function trackInstall(providerId: string, installing: Promise<void>): void {
    const finished = installing.then(() => undefined, () => undefined)
    settling.set(providerId, finished)
    void finished.then(() => {
      if (settling.get(providerId) === finished) settling.delete(providerId)
    })
  }

  function resumeInstall(target: Session): void {
    const { paused } = target
    if (!paused) return
    target.paused = null
    if (paused.providerId === target.resolution.effectiveProviderId) startInstall(target, paused.elevationConfirmed, 'resume')
  }

  /** 客户不让装：不算失败，留一个「安装」按钮，写好的那条停在原处，等他点了再装再发。 */
  function declineInstall(target: Session): void {
    target.run = null
    target.resolution = { ...target.resolution, autoInstallAllowed: false, showInstallAction: true }
    emitResolution(target)
    setInstall(target, restingInstallState(target.providers, target.resolution))
    pausePending(target)
  }

  /** 停在「需要授权」以后，装别的工具时把运行环境装好了，就不用再授权：等着的接着装，拒绝过的换回「安装」按钮由客户点。 */
  async function recheckElevation(target: Session): Promise<void> {
    const { install } = target
    const declined = install.phase === 'failed' && install.failureKind === 'elevation-declined'
    if ((install.phase !== 'waiting-elevation' && !declined) || install.providerId === null || target.run || target.paused) return
    const installer = options.installerFor(install.providerId)
    if (!installer || await installer.needsElevation()) return
    // 核对的时候客户自己点了、或者改选了别家，以他的为准。
    if (!isCurrent(target) || target.run || target.paused || target.install !== install) return
    if (declined) declineInstall(target)
    else startInstall(target, false)
  }

  function recordInstallFailure(providerId: string, error: unknown, step: FirstRunInstallProgress['step'] | 'check'): InstallDetail | null {
    const detail = resolveInstallFailureDetail(error, step)
    if (detail) options.onInstallFailure?.(providerId, error, step, 'install', detail)
    return detail
  }

  /** 从不抛错。装的是整台电脑的东西，这里只认「还是不是这一次」，登录续期不影响它。 */
  async function runInstall(target: Session, run: InstallRun, mode: InstallMode): Promise<void> {
    const { providerId, elevationConfirmed } = run
    const previous = settling.get(providerId)
    let inInstaller = false
    let queued = false
    let shared: ToolInstallRun | null | undefined
    let step: FirstRunInstallProgress['step']

    function owns(): boolean {
      return !disposed && session === target && target.run === run
    }

    try {
      if (mode === 'retry-setup' || mode === 'check-setup' || mode === 'follow') {
        await finishInstall(target, run, mode)
        return
      }
      if (previous || mode === 'resume') {
        if (previous) {
          setInstall(target, buildInstallState(providerId, 'queued', '前一项安装完成后自动开始。'))
          await previous
          if (!owns()) return
        }
        // 停下之前可能其实已经装完了，先看一眼，别再装一遍。
        await reloadProviders(target)
        if (!owns()) return
        if (effectiveProvider(target)?.availability === 'ready') {
          await finishInstall(target, run, mode)
          return
        }
      }
      const installer = options.installerFor(providerId)
      if (!installer) throw new Error('该工具暂不支持自动安装。')
      const diskSpace = await measureDiskShortage(() => options.readInstallDiskSpace(providerId))
      if (!owns()) return
      if (diskSpace) {
        const detail = recordInstallFailure(providerId, { code: 'ENOSPC' }, 'check')
        const card = buildInstallFailureCard({ restart: false, kind: 'disk-space' }, null, diskSpace, false)
        options.installs?.failPreparation?.(providerId, card)
        target.run = null
        setInstall(target, buildInstallState(providerId, 'failed', card.detail, {
          failureKind: 'disk-space', diskSpace, problemCode: resolveInstallProblemCode(providerId, detail),
        }))
        pausePending(target)
        return
      }
      if (installer.confirmInstall && !await installer.confirmInstall()) {
        if (!owns()) return
        declineInstall(target)
        return
      }
      if (!owns()) return
      if (!elevationConfirmed && await installer.needsElevation()) {
        if (!owns()) return
        // 不在登录完就弹授权窗口：先说清楚，客户点「继续安装」再往下走。
        target.run = null
        setInstall(target, buildInstallState(providerId, 'waiting-elevation', `${elevationPrompt.reason}${elevationPrompt.declineImpact}`))
        return
      }
      if (!owns()) return
      if (options.installs?.current(providerId)?.page === 'agents') {
        // 刚才核对的时候，客户在「AI 智能体」那一页点了同一个。
        target.run = null
        setInstall(target, restingInstallState(target.providers, target.resolution))
        return
      }
      shared = options.installs?.start(providerId, () => {
        // 核对期间还没有把本次安装交出去，不能去取消别处的安装。
        const outcome = inInstaller && installer.cancel ? installer.cancel() : { cancelled: true, reason: null }
        // 停不下来的接着装完，不能记成客户取消了。
        if (outcome.cancelled) {
          run.cancelled = true
          run.controller.abort(new Error('客户取消了安装'))
          const current = options.installs?.current(providerId)
          if (current?.step === 'runtime' && current.kind === 'running') {
            shared?.report({ step: 'cancelling', percent: null, cancellable: false })
            if (owns()) setInstall(target, progressInstallState(providerId, { phase: 'installing-runtime', step: 'cancelling', percent: null }))
          }
        }
        return outcome
      })
      if (options.assertInstallAllowed) {
        const { signal } = run.controller
        await raceAbort(options.assertInstallAllowed(providerId, signal), signal)
        signal.throwIfAborted()
        if (!owns()) {
          shared?.finish(false)
          return
        }
      }
      inInstaller = true
      const installing = installer.install({
        signal: run.controller.signal,
        onProgress(progress) {
          if (run.cancelled) return
          step = progress.step
          queued = progress.phase === 'queued'
          const { cancellable } = progress
          const percent = progress.percent ?? null
          // 首页改选了别家以后，那一页还看着这一次。
          shared?.report({
            kind: progress.phase === 'queued' ? 'waiting' : 'running', step: progress.step ?? 'runtime', percent,
            ...(cancellable === undefined ? {} : { cancellable }),
          })
          if (!owns()) return
          if (target.install.phase === progress.phase && target.install.step === progress.step && target.install.progressPercent === percent) return
          setInstall(target, progressInstallState(providerId, progress))
        },
      })
      trackInstall(providerId, installing)
      await installing
      inInstaller = false
      shared?.finish()
      shared = null
      if (!owns()) return
      await finishInstall(target, run, mode)
    } catch (error) {
      if (run.cancelled || run.controller.signal.aborted || (!owns() && (!inInstaller || !isCurrent(target)))) {
        shared?.finish(false)
        if (run.cancelled && owns()) declineInstall(target)
        return
      }
      const refused = error instanceof InstallAccountGateError || error instanceof RemoteFeatureOffError
      const failure: FirstRunInstallFailure = refused ? { restart: false, kind: 'unknown', message: error.message } : classifyInstallFailure(error)
      // 授权确认、排队和装好后重新读列表时也可能抛错，不能当成安装器在上一步失败了。
      const detail = inInstaller && !queued && !refused && !failure.restart && step !== 'cancelling'
        ? recordInstallFailure(providerId, error, step)
        : null
      const diskSpace = !failure.restart && failure.kind === 'disk-space'
        ? await resolveInstallDiskShortage(error, providerId === 'dsh' ? undefined : () => options.readInstallDiskSpace(providerId))
        : null
      const problemCode = step && !failure.restart && failure.kind !== 'elevation-declined' && failure.kind !== 'unknown'
        ? resolveInstallProblemCode(providerId, detail)
        : undefined
      // 本机权限和运行环境检查超时也用 time 编号，只有网络故障需要提示检查网络。
      const networkTimeout = !failure.restart && failure.kind === 'network' && detail?.reason === 'timeout'
      // 改选工具后，原安装器的结果仍要交给另一页，不能覆盖现在选的工具。
      const card = buildInstallFailureCard(failure, error, diskSpace, networkTimeout)
      if (shared) shared.finish(false, card)
      else if (owns() && target.install.phase === 'checking') options.installs?.failPreparation?.(providerId, card)
      if (!owns()) return
      target.run = null
      failInstall(target, providerId, error, failure, card, {
        problemCode, ...(networkTimeout ? { networkTimeout: true } : {}), ...(diskSpace ? { diskSpace } : {}),
      })
    }
  }

  /** 自动续发前的四道检查，缺一道都不发（docs/1.0/16-first-run.md §3.2）。 */
  async function dispatchIfReady(target: Session): Promise<void> {
    const pending = target.pending
    if (!isCurrent(target) || !pending || (pending.phase !== 'queued-for-install' && pending.phase !== 'paused-on-install-failed')) return
    const provider = effectiveProvider(target)
    // 没装成停下的那条，客户在别处装好了也算装好：接着发，不然它再也走不动。
    if (target.install.phase !== 'ready' || provider?.id !== pending.draft.providerId) return
    if (providerBillingSource(provider) !== pending.draft.billingSourceKind) {
      returnPendingToComposer(target, billingChangedMessage)
      return
    }
    await sendPending(target, pending)
  }

  /** 进入对话前才发现配置失效。重试期间也可能换工具或收费来源，不能用旧选择直接发送。 */
  async function retryPendingSetup(target: Session, pending: PendingSend, repair: boolean): Promise<void> {
    const { providerId, billingSourceKind } = pending.draft
    if (repair) await options.retryToolSetup(providerId)
    if (!isCurrent(target) || target.pending !== pending) return
    await reloadProviders(target)
    if (!isCurrent(target) || target.pending !== pending) return
    const provider = effectiveProvider(target)
    if (provider?.id === providerId && providerBillingSource(provider) === billingSourceKind) return
    // 此时还没向对话服务交过这条消息。退回后 dispatch 的 isCurrent 也会拦住后续步骤。
    pending.phase = 'dispatch-failed'
    returnPendingToComposer(target, provider?.id === providerId ? billingChangedMessage : switchedToolMessage)
  }

  async function sendPending(target: Session, pending: PendingSend): Promise<void> {
    if (!pending.unconfirmed) pending.draft = fillDraftDefaults(pending.draft, effectiveProvider(target))
    // 先改状态再交出去：同一条再来一次，在上面就被挡住了。
    pending.phase = 'auto-dispatching'
    pending.failure = null
    pending.message = pending.unconfirmed ? '正在核对。' : '正在发送。'
    emitPending(target)
    options.metrics?.mark('first_send_clicked')
    const { lease, unconfirmed } = { lease: target.lease, unconfirmed: pending.unconfirmed }
    const { unsent } = options
    let outcome: FirstRunDispatchOutcome
    try {
      await options.whenChatReady()
      outcome = await options.dispatch({
        draft: cloneDraft(pending.draft),
        clientRequestId: pending.clientRequestId,
        conversationId: pending.conversationId,
        isCurrent: () => isCurrent(target) && target.pending === pending,
        // 配置重试会刷新名单。只有真正创建对话的前一刻才知道原权限还在不在。
        allowsPermission(mode) {
          const { providerId } = pending.draft
          if (providerId !== 'codex' && providerId !== 'claude') return true
          const provider = effectiveProvider(target)
          const support = provider?.permissionSupport
          return provider?.id === providerId && provider.availability === 'ready' && !!support?.supported && support.modes.includes(mode)
        },
        ...(pending.retrySetup && !unconfirmed ? { retryToolSetup: (repair: boolean) => retryPendingSetup(target, pending, repair) } : {}),
        ...(unsent && !unconfirmed ? {
          held: { release: () => unsent.drop(lease, pending.id), restore: () => unsent.keep(lease, pending.id, pending.draft) },
        } : {}),
      })
    } catch (error) {
      options.log?.('error', 'first_run.dispatch_failed', '等待安装的消息未能发出', { error })
      outcome = { ok: false, code: 'SERVER_ERROR', customerMessage: dispatchFailedMessage, actionHint: 'retry', conversationId: pending.conversationId }
    }
    // 交出去以后正好在换账号：换没换成都把结果记下，没换人时客户还要看见它。
    if (disposed || session !== target || target.pending !== pending) return
    pending.conversationId = outcome.conversationId
    if (!outcome.ok && !pending.unconfirmed && outcome.code === 'ACCOUNT_SWITCHED' && !isCurrent(target)) {
      // 确定没发出去，只是碰上了换账号：没换人的话，做完以后接着发，编号不变。
      pending.phase = 'queued-for-install'
      pending.message = queuedMessage
      if (!returnIfToolChanged(target, pending)) emitPending(target)
      return
    }
    if (outcome.ok) {
      pending.phase = 'dispatched'
      pending.unconfirmed = false
      pending.turnId = outcome.turnId
      pending.message = ''
    } else {
      const known = outcome.code !== unconfirmedCode
      const failure = pending.unconfirmed && known
        ? { code: unconfirmedCode, message: recheckFailedMessage, actionHint: 'none' as const }
        : { code: outcome.code, message: outcome.customerMessage, actionHint: outcome.actionHint }
      if (!known) pending.unconfirmed = true
      pending.phase = 'dispatch-failed'
      pending.retrySetup = failure.code === 'TOOL_NOT_CONFIGURED'
      pending.failure = failure
      pending.message = failure.message
    }
    if (!returnIfToolChanged(target, pending)) emitPending(target)
  }

  /** 正在发的时候客户换了工具：没发出去的那条还绑着原来那家，重发也走不动，退回输入框。 */
  function returnIfToolChanged(target: Session, pending: PendingSend): boolean {
    if (pending.phase === 'dispatched' || pending.draft.providerId === target.resolution.effectiveProviderId) return false
    returnPendingToComposer(target, switchedToolMessage)
    return true
  }

  /** 界面换成了这一次登录，把现在的样子整份再说一遍。 */
  function announce(target: Session): void {
    emitResolution(target)
    setInstall(target, target.install)
    emitPending(target)
    emitOthers(target)
  }

  function loadAndAnnounce(): void {
    if (!options.getLease()) return
    void ensureSession().then((target) => {
      if (target && isCurrent(target)) announce(target)
    }, (error: unknown) => {
      // 首页下一次读状态会再试，这里不打扰客户。
      options.log?.('warn', 'first_run.load_failed', '读取首页工具状态失败', { error })
    })
  }

  function findPending(target: Session, input: unknown): PendingSend | null {
    const id = parseFirstRunId((input as { pendingSendId?: unknown } | null | undefined)?.pendingSendId)
    return id !== null && target.pending?.id === id ? target.pending : null
  }

  function pendingNotFound(): ServiceError {
    return fail('PENDING_SEND_NOT_FOUND', '未找到这条消息。')
  }

  /** 换了默认工具：正在排队的那次安装出队，已经在装的让它装完，只是不再显示它的进度。 */
  function applyResolution(target: Session, resolution: FirstRunDefaultToolResolution): void {
    const changed = resolution.effectiveProviderId !== target.resolution.effectiveProviderId
    if (changed) target.paused = null
    if (changed && target.run) {
      if (target.install.phase === 'queued') target.run.controller.abort(new Error('已改用其他工具'))
      target.run = null
    }
    if (changed) returnPendingToComposer(target, switchedToolMessage)
    target.resolution = resolution
    emitResolution(target)
    if (changed) setInstall(target, restingInstallState(target.providers, resolution))
    else refreshInstall(target)
    emitOthers(target)
  }

  /** 别处装好了、或者被卸掉了才改；等授权、没装成的那句留着，客户还要照着做。 */
  function refreshInstall(target: Session): void {
    if (target.run || target.paused) return
    const ready = effectiveProvider(target)?.availability === 'ready'
    // 列表只证明装好了。配置失败后，不能因为一次刷新就把暂停的消息自动发出去。
    if (target.install.actionHint === 'configure-tool' && ready) return
    // 只跟进别处正在装或刚补装的工具。断网前已经装好的，恢复连接仍按原流程发送。
    const completing = waitsForInstall(target.install.phase) || target.install.phase === 'failed'
    if (ready && completing && (target.install.providerId === 'codex' || target.install.providerId === 'claude')) {
      if (options.installs?.current(target.install.providerId)) return
      startInstall(target, false, 'follow')
      return
    }
    const resting = restingInstallState(target.providers, target.resolution)
    // 一时连不上的恢复了，那句「稍后重试」也要跟着换掉。
    const stale = target.install.phase === 'idle' && resting.customerMessage !== target.install.customerMessage
    // 别处开始装、装到了下一步、或者那一次有了结果。
    const followed = installingPhases.has(resting.phase) || installingPhases.has(target.install.phase)
      || resting.retryPage !== target.install.retryPage || (resting.retryPage !== undefined && resting.customerMessage !== target.install.customerMessage)
    if (ready !== (target.install.phase === 'ready') || stale || followed) setInstall(target, resting)
  }

  /** 首页自己没在装这一家时，跟着「AI 智能体」那一页的进度走。 */
  function followSharedInstall(target: Session): void {
    const providerId = target.resolution.effectiveProviderId
    if (!providerId || target.run || target.paused) return
    if (options.installs?.current(providerId) || !installingPhases.has(target.install.phase)) {
      refreshInstall(target)
      return
    }
    // 刚才还跟着，现在没有了：那边有结果了，重新看装没装上。没装上的，等着发的那条停在原处。
    void refreshTools(target).catch((error: unknown) => {
      options.log?.('warn', 'first_run.follow_failed', '重新读取工具状态失败', { error })
      if (isCurrent(target)) refreshInstall(target)
    }).then(() => {
      if (isCurrent(target) && !target.run && !waitsForInstall(target.install.phase) && target.install.phase !== 'ready') pausePending(target)
    })
  }

  const unsubscribeInstalls = options.installs?.subscribe((providerId) => {
    const target = session
    if (!target || !isCurrent(target)) return
    emitOthers(target)
    if (providerId === target.resolution.effectiveProviderId) followSharedInstall(target)
  })

  /** 重新读一遍工具和客户的选择。正在装的时候只认一件事：客户自己换了默认。 */
  async function refreshTools(target: Session): Promise<void> {
    const read = ++nextToolRead
    latestRefresh = read
    const epoch = loadEpoch
    await options.whenChatReady()
    const [listed, profile] = await Promise.all([options.listProviders(target.lease), options.readProfile(target.lease)])
    if (!isCurrent(target) || epoch !== loadEpoch || read !== latestRefresh) return
    const providers = read < appliedList ? target.providers : listed
    const resolution = resolveTool(profile, providers)
    const chosen = profile.explicitDefaultProviderId !== null && profile.explicitDefaultProviderId === resolution.effectiveProviderId
    if ((target.run || target.paused) && (!chosen || resolution.effectiveProviderId === target.resolution.effectiveProviderId)) return
    const unreachable = effectiveProvider(target)?.availability === 'unavailable'
    appliedList = Math.max(appliedList, read)
    target.providers = providers
    const unsent = target.pending !== null && target.pending.phase !== 'withdrawn' && target.pending.phase !== 'dispatched'
    // 第一次读的时候这一家没连上，这才算真正读到。平时别处有变化、或者改成了另一家，都不替客户装，给「安装」按钮。
    const previousId = target.resolution.effectiveProviderId
    const autoInstallAllowed = resolution.autoInstallAllowed && (previousId === null || (unreachable && previousId === resolution.effectiveProviderId))
    // 还有一条等着发的，就守着它那一家，除非客户自己换了默认。
    if (unsent && !chosen) refreshInstall(target)
    else applyResolution(target, { ...resolution, autoInstallAllowed })
    if (target.install.phase === 'idle' && effectiveProvider(target)?.availability === 'not-installed') {
      if (target.resolution.autoInstallAllowed) {
        startInstall(target, false)
      } else if (!target.resolution.showInstallAction) {
        target.resolution = { ...target.resolution, showInstallAction: true }
        emitResolution(target)
      }
    }
    forgetInstalled(providers)
    emitOthers(target)
    await dispatchIfReady(target)
    await recheckElevation(target)
  }

  const service: FirstRunDomainService = {
    getState() {
      return withSession<FirstRunSnapshot>((target) => {
        options.metrics?.mark('home_input_ready')
        const snapshot: FirstRunSnapshot = {
          sessionRevision: target.lease.sessionRevision,
          homeInputReady: true,
          defaultTool: target.resolution,
          installState: target.install,
          otherInstalls: otherInstalls(target),
          pendingSend: describeCurrent(target),
          upgradeNotice: options.upgradeNotice.snapshot(),
          artifacts: options.artifacts.list(target.lease),
        }
        return { ok: true, data: snapshot }
      })
    },

    getDefaultToolResolution() {
      return withSession<FirstRunDefaultToolResolution>((target) => ({ ok: true, data: target.resolution }))
    },

    retryDefaultToolInstall(input) {
      return withSession<FirstRunInstallState>(async (target) => {
        const requested = input?.providerId === undefined ? null : parseFirstRunId(input.providerId)
        if (input?.providerId !== undefined && requested === null) return fail('INVALID_INPUT', '工具信息无效。')
        if (input?.elevationConfirmed !== undefined && typeof input.elevationConfirmed !== 'boolean') return fail('INVALID_INPUT', '授权信息无效。')
        const previousProviderId = target.resolution.effectiveProviderId
        if (requested !== null && requested !== previousProviderId) {
          const provider = target.providers.find((candidate) => candidate.id === requested)
          if (!provider || (provider.availability !== 'ready' && provider.availability !== 'not-installed')) {
            return fail('NO_DEFAULT_TOOL', '该工具暂时无法安装，请选择其他工具。')
          }
          await options.saveExplicitDefault(target.lease, provider.id)
          if (!isCurrent(target)) return switched()
          applyResolution(target, {
            ...target.resolution,
            effectiveProviderId: provider.id,
            billingSourceKind: providerBillingSource(provider),
            resolutionTier: target.resolution.customerKind === 'new'
              ? 'new-fallback-installable'
              : provider.availability === 'ready' ? 'returning-explicit-ready' : 'returning-explicit-uninstalled-awaiting-install',
            autoInstallAllowed: false,
            showInstallAction: provider.availability === 'not-installed',
            notice: null,
          })
        }
        // 换到一家已经装好的，换成了就是成了，没有东西要装。别处正装着的，跟着看就行。
        if (requested !== null && requested !== previousProviderId && (target.install.phase === 'ready' || installingPhases.has(target.install.phase))) {
          return { ok: true, data: target.install }
        }
        const current = effectiveProvider(target)
        if (target.install.phase === 'idle' && (!current || current.availability === 'unavailable')) {
          // 他点的是「重试」，不是「安装」：只重新读一遍。读完要装别家、或者发现没装，停在「安装」按钮等他点。
          await refreshTools(target)
          if (!isCurrent(target)) return switched()
          const provider = effectiveProvider(target)
          if (!provider || provider.availability === 'unavailable') {
            return fail('SERVER_ERROR', target.resolution.notice ?? '工具暂时无法连接，请稍后重试。', { retryable: true, actionHint: 'retry' })
          }
          return { ok: true, data: target.install }
        }
        if (!target.resolution.effectiveProviderId) return fail('NO_DEFAULT_TOOL', target.resolution.notice ?? '当前没有可安装的工具。')
        if (target.install.phase === 'ready') return fail('TOOL_ALREADY_READY', '该工具已就绪。')
        if (target.run || installingPhases.has(target.install.phase)) return fail('INSTALL_ALREADY_RUNNING', '正在安装，请稍候。')
        if (restartRequired) return fail('INSTALL_FAILED', restartMessage)
        if (target.install.phase === 'waiting-elevation' && input?.elevationConfirmed !== true) {
          return fail('ELEVATION_CONFIRMATION_REQUIRED', elevationPrompt.reason, { retryable: true, actionHint: 'install-tool' })
        }
        const mode = target.install.actionHint === 'configure-tool'
          ? target.install.retryable ? 'retry-setup' : 'check-setup'
          : 'install'
        startInstall(target, input?.elevationConfirmed === true, mode)
        if (target.pending?.phase === 'paused-on-install-failed') {
          target.pending.phase = 'queued-for-install'
          target.pending.message = queuedMessage
          emitPending(target)
        }
        return { ok: true, data: target.install }
      })
    },

    enqueuePendingSend(input) {
      return withSession<FirstRunPendingSendSnapshot>(async (target) => {
        const text = parseDraftText(input?.text)
        const fields = parseDraftFields(input)
        const requested = input?.providerId === undefined ? null : parseFirstRunId(input.providerId)
        const billing: ChatBillingSourceKind | undefined = input?.billingSourceKind
        if (text === null || !fields || (input.providerId !== undefined && requested === null)
          || (billing !== undefined && billing !== 'xingmang-account' && billing !== 'customer-own-credential')) {
          return fail('INVALID_INPUT', '消息内容无效，请检查后重试。')
        }
        if (!text.trim() && !fields.attachmentIds?.length) return fail('INVALID_INPUT', '请输入内容或添加附件。')
        // 上一次没连上的先重读一遍：可能早就恢复了，不能一直拿旧的结果挡他。
        const known = effectiveProvider(target)
        if (target.install.phase === 'idle' && (!known || known.availability === 'unavailable')) {
          await refreshTools(target)
          if (!isCurrent(target)) return switched()
        }
        const provider = effectiveProvider(target)
        if (!provider) return fail('NO_DEFAULT_TOOL', target.resolution.notice ?? '当前没有可用的工具。')
        if (requested !== null && requested !== provider.id) {
          return fail('TOOL_NOT_INSTALLING', '该工具没有在安装，请先安装。', { actionHint: 'install-tool' })
        }
        const { phase } = target.install
        if (phase === 'ready') return fail('TOOL_ALREADY_READY', '工具已就绪，请直接发送。')
        if (phase === 'failed' || phase === 'needs-restart') {
          if (target.install.catalogUnavailable) return fail('INSTALL_FAILED', target.install.customerMessage, { actionHint: 'configure-tool' })
          if (target.install.actionHint === 'configure-tool') return fail('INSTALL_FAILED', '配置未完成，请先检查工具配置。', { actionHint: 'configure-tool' })
          return fail('INSTALL_FAILED', '安装未完成，请先重试安装。', { actionHint: 'install-tool' })
        }
        if (provider.availability === 'unavailable') return fail('SERVER_ERROR', unreachableToolMessage(provider), { retryable: true, actionHint: 'retry' })
        // 等客户点授权的时候也收：授权完接着装，装好就发。
        if (!waitsForInstall(phase)) return fail('TOOL_NOT_INSTALLING', '工具尚未开始安装，请先安装。', { actionHint: 'install-tool' })
        // 型号列表读到了却没选的，现在就说，别等装完才告诉客户发不了。
        if (!fields.modelId && provider.models?.length) return fail('INVALID_INPUT', '请先选择模型。')
        if (target.pending && target.pending.phase !== 'withdrawn' && target.pending.phase !== 'dispatched') {
          return fail('PENDING_SEND_SLOT_OCCUPIED', '已有一条消息等待发送，可以修改或撤回。')
        }
        // 退回输入框的上一条，界面早就填好了，留的那份不能下次再出来。
        dropHeld(target, target.pending)
        const id = `pending-${randomUUID()}`
        target.pending = {
          id,
          heldIds: [id],
          phase: 'queued-for-install',
          draft: {
            providerId: provider.id,
            billingSourceKind: billing ?? providerBillingSource(provider),
            text,
            attachmentIds: fields.attachmentIds ?? [],
            skillIds: fields.skillIds ?? [],
            folderId: fields.folderId ?? null,
            modelId: fields.modelId ?? null,
            reasoningEffort: fields.reasoningEffort ?? null,
            permissionMode: fields.permissionMode ?? null,
            interactionMode: fields.interactionMode ?? null,
            fastMode: fields.fastMode ?? null,
          },
          clientRequestId: randomUUID(),
          conversationId: null,
          turnId: null,
          failure: null,
          unconfirmed: false,
          restoreToComposer: false,
          message: queuedMessage,
        }
        options.metrics?.mark('first_send_clicked')
        emitPending(target)
        return { ok: true, data: describeCurrent(target) }
      })
    },

    beginEditPendingSend(input) {
      return withSession<FirstRunPendingSendSnapshot>((target) => {
        const pending = findPending(target, input)
        if (!pending) return pendingNotFound()
        if (isUnconfirmed(pending)) return fail('PENDING_SEND_INVALID_STATE', maybeSentMessage)
        if (!describeCurrent(target).canEdit) return fail('PENDING_SEND_INVALID_STATE', '这条消息现在不能修改。')
        pending.phase = 'editing'
        pending.failure = null
        pending.message = '修改完成前不会发送。'
        emitPending(target)
        return { ok: true, data: describeCurrent(target) }
      })
    },

    commitEditPendingSend(input) {
      return withSession<FirstRunPendingSendSnapshot>(async (target) => {
        const pending = findPending(target, input)
        if (!pending) return pendingNotFound()
        if (pending.phase !== 'editing') return fail('PENDING_SEND_INVALID_STATE', '请先点击「修改」。')
        const text = parseDraftText(input.text)
        const fields = parseDraftFields(input)
        if (text === null || !fields) return fail('INVALID_INPUT', '消息内容无效，请检查后重试。')
        const draft: FirstRunPendingSendDraft = { ...pending.draft, ...fields, text }
        if (!text.trim() && draft.attachmentIds.length === 0) return fail('INVALID_INPUT', '请输入内容或添加附件。')
        if (JSON.stringify(draft) !== JSON.stringify(pending.draft)) {
          // 改过就是另一条消息，沿用旧编号会被当成重复而收不到新内容。
          pending.clientRequestId = randomUUID()
          if (!sameConversationOptions(draft, pending.draft)) pending.conversationId = null
          pending.draft = draft
        }
        const { phase } = target.install
        const waiting = phase === 'ready' || waitsForInstall(phase)
        pending.phase = waiting ? 'queued-for-install' : 'paused-on-install-failed'
        pending.message = waiting ? queuedMessage : pausedInstallMessage(target.install)
        emitPending(target)
        await dispatchIfReady(target)
        return { ok: true, data: describeCurrent(target) }
      })
    },

    retryDispatchPendingSend(input) {
      return withSession<FirstRunPendingSendSnapshot>(async (target) => {
        const pending = input?.pendingSendId === undefined ? target.pending : findPending(target, input)
        if (!pending) return pendingNotFound()
        if (pending.phase !== 'dispatch-failed') return fail('PENDING_SEND_INVALID_STATE', '这条消息现在不能重新发送。')
        const provider = effectiveProvider(target)
        if (target.install.phase !== 'ready' || provider?.id !== pending.draft.providerId) {
          return fail('INSTALL_FAILED', '工具尚未就绪，请先完成安装。', { actionHint: 'install-tool' })
        }
        // 说不准的只是核对，用的还是原来那条对话，不会另外扣一次。
        if (!isUnconfirmed(pending) && providerBillingSource(provider) !== pending.draft.billingSourceKind) {
          returnPendingToComposer(target, billingChangedMessage)
          return { ok: true, data: describeCurrent(target) }
        }
        await sendPending(target, pending)
        return { ok: true, data: describeCurrent(target) }
      })
    },

    withdrawPendingSend(input) {
      return withSession<FirstRunWithdrawPendingSendResult>((target) => {
        const pending = findPending(target, input)
        if (!pending) return pendingNotFound()
        // 换工具时自动退回的那条，界面填回输入框后再撤回一次就算收到，之后不再重复回填。
        const acknowledging = pending.phase === 'withdrawn'
        if (!acknowledging && !describePending(pending, false).canWithdraw) {
          return fail('PENDING_SEND_INVALID_STATE', '这条消息已发送，无法撤回。')
        }
        const withdrawn: PendingSend = {
          ...pending,
          phase: 'withdrawn',
          failure: null,
          restoreToComposer: true,
          message: isUnconfirmed(pending) ? `内容已退回输入框。${maybeSentMessage}` : '已撤回，内容已退回输入框。',
        }
        target.pending = null
        dropHeld(target, pending)
        const snapshot = describePending(withdrawn, false)
        emit({
          type: 'pending-send-changed',
          sessionRevision: target.lease.sessionRevision,
          pendingSend: acknowledging ? emptyPending : snapshot,
        })
        return { ok: true, data: { pendingSendId: pending.id, snapshot, returnedDraft: cloneDraft(pending.draft) } }
      })
    },

    dismissUpgradeNotice(input) {
      return withSession<FirstRunUpgradeNoticeSnapshot>(async (target) => {
        const notice = options.upgradeNotice.snapshot()
        if (!notice.visible) return fail('UPGRADE_NOTICE_NOT_AVAILABLE', '没有未读的升级提示。')
        if (input?.linkId !== undefined) {
          if (!notice.relocationLinks.some((link) => link.linkId === input.linkId)) return fail('INVALID_INPUT', '该入口不存在。')
          await options.openRelocationLink?.(input.linkId)
        }
        const seen = await options.upgradeNotice.markSeen()
        emit({ type: 'upgrade-notice-changed', sessionRevision: target.lease.sessionRevision, upgradeNotice: seen })
        return { ok: true, data: seen }
      })
    },

    openArtifact(input) {
      return withSession<FirstRunOpenArtifactResult>((target) => {
        const request = parseOpenArtifact(input)
        if (!request) return fail('INVALID_INPUT', '文件信息无效。')
        return options.artifacts.open(target.lease, request, () => isCurrent(target))
      })
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    service,
    async quiesce() {
      transitioning = true
      loadEpoch += 1
      loading = null
      leaving.release()
      const run = session?.run
      if (!session || !run) return
      session.run = null
      session.paused = { providerId: run.providerId, elevationConfirmed: run.elevationConfirmed }
      run.controller.abort(new Error('账号正在切换'))
      await settling.get(run.providerId)
    },
    onAccountChanged({ userChanged }) {
      const current = options.getLease()
      if (!userChanged && current && adoptLease(current)) {
        const target = session
        if (target) {
          if (target.install.phase === 'failed' && target.install.actionHint === 'sign-in') declineInstall(target)
          announce(target)
          void dispatchIfReady(target)
        }
        return
      }
      const previous = session
      session = null
      sharePreparation(null)
      loading = null
      loadEpoch += 1
      previous?.run?.controller.abort(new Error('账号已切换'))
      const lease = options.getLease()
      if (lease) options.metrics?.begin()
      emit({ type: 'account-scope-reset', sessionRevision: lease?.sessionRevision ?? previous?.lease.sessionRevision ?? 0, lease })
      if (!lease) return
      // 正在换账号时先不读，等 transitionSettled；打开软件时恢复登录的，没有那一步，现在就读。
      if (!transitioning) loadAndAnnounce()
    },
    transitionSettled() {
      transitioning = false
      leaving = createRelease()
      const lease = options.getLease()
      if (!lease) return
      if (!adoptLease(lease) || !session) {
        loadAndAnnounce()
        return
      }
      announce(session)
      resumeInstall(session)
      followSharedInstall(session)
      void dispatchIfReady(session)
    },
    async onToolsChanged() {
      const target = session
      // 上一次没读到的，趁这次有变化再读。
      if (!target) loadAndAnnounce()
      if (!target || !isCurrent(target)) return
      await refreshTools(target)
    },
    pendingMessage() {
      const pending = session?.pending
      if (!pending || pending.phase === 'dispatched' || pending.phase === 'withdrawn') return null
      if (pending.unconfirmed || pending.phase === 'auto-dispatching') return 'maybe-sent'
      return session && options.unsent?.isKept(session.lease, pending.id) ? null : 'unsent'
    },
    dispose() {
      disposed = true
      unsubscribeInstalls?.()
      session?.run?.controller.abort(new Error('已退出'))
      session = null
      listeners.clear()
    },
  }
}
