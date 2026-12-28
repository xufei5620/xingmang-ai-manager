import {
  CHAT_BUILTIN_DEFAULT_PROVIDER_ID,
  type ChatBillingSourceKind,
  type ChatInteractionMode,
  type ChatPermissionMode,
  type ChatProviderAvailability,
  type ChatProviderOption,
} from '../chat-contract'
import { uiErr, uiOk, type UiAccountLease, type UiActionHint, type UiResult, type UiSiteId, type UiUnsubscribe } from '../common'
import type {
  FirstRunArtifactRef,
  FirstRunCommitEditPendingSendInput,
  FirstRunCustomerKind,
  FirstRunDefaultToolResolution,
  FirstRunDiskSpace,
  FirstRunDismissUpgradeNoticeInput,
  FirstRunDomainEvent,
  FirstRunDomainService,
  FirstRunEnqueuePendingSendInput,
  FirstRunErrorCode,
  FirstRunInstallFailureKind,
  FirstRunInstallPhase,
  FirstRunInstallState,
  FirstRunOpenArtifactInput,
  FirstRunOpenArtifactResult,
  FirstRunPendingSendDraft,
  FirstRunPendingSendPhase,
  FirstRunPendingSendSnapshot,
  FirstRunRelocationLink,
  FirstRunRetryInstallInput,
  FirstRunSnapshot,
  FirstRunUpgradeNoticeSnapshot,
  FirstRunWithdrawPendingSendResult,
} from '../first-run-contract'

export type FirstRunMockGateHook = (methodName: string) => Promise<void> | void

export interface FirstRunCustomerProfileConfig {
  readonly customerKind: FirstRunCustomerKind
  readonly explicitDefaultProviderId?: string | null
  readonly lastUsedProviderId?: string | null
  readonly providerAvailabilityOverrides?: Readonly<Record<string, ChatProviderAvailability>>
  readonly upgradedFromVersion?: '0.2.19' | '0.2.27' | null
  readonly rollbackTargetVersion?: string | null
}

export type FirstRunDispatchOutcome =
  | {
      readonly ok: true
      readonly conversationId: string
      readonly turnId: string
    }
  | {
      readonly ok: false
      readonly code: string
      readonly customerMessage: string
      readonly actionHint: UiActionHint
    }

export interface MockFirstRunStateReader {
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getSessionRevision(): number
  listProvidersSnapshot(lease: UiAccountLease): readonly ChatProviderOption[]
  dispatchApprovedPendingSend(draft: FirstRunPendingSendDraft): Promise<FirstRunDispatchOutcome>
  getProviderOptionsSnapshot?(
    lease: UiAccountLease,
    providerId: string,
  ): {
    readonly modelId: string | null
    readonly reasoningEffort: string | null
    readonly permissionMode: ChatPermissionMode | null
    readonly interactionMode: ChatInteractionMode | null
    readonly fastMode: boolean | null
  } | null
  onExplicitProviderSelected?(providerId: string): void
  now?(): Date
}

export interface MockFirstRunController {
  readonly service: FirstRunDomainService
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  syncDefaultToolChanged(nextProviderId: string): void
  configureCustomerProfile(config: FirstRunCustomerProfileConfig): void
  setInstallState(patch: Partial<FirstRunInstallState>): void
  requireElevationBeforeInstall(reason?: string, declineImpact?: string): void
  completeInstall(): Promise<void>
  failInstall(failureKind: FirstRunInstallFailureKind, options?: { readonly needsRestart?: boolean; readonly customerMessage?: string; readonly diskSpace?: FirstRunDiskSpace }): void
  registerArtifact(
    artifact: FirstRunArtifactRef,
    options?: { readonly ownerSiteId?: UiSiteId; readonly ownerUserId?: number; readonly unsafeLink?: boolean },
  ): void
  getDispatchCount(): number
  getPendingSendPhase(): FirstRunPendingSendPhase
  setAsyncGate(gate: FirstRunMockGateHook | null): void
  setNextFailure(methodName: string | null, errorCode?: FirstRunErrorCode): void
}

interface StoredPendingSendState {
  pendingSendId: string
  ownerSiteId: UiSiteId
  ownerUserId: number
  sessionRevision: number
  phase: FirstRunPendingSendPhase
  draft: FirstRunPendingSendDraft
  dispatchedConversationId: string | null
  dispatchedTurnId: string | null
  failureCode: string | null
  failureMessage: string | null
  actionHint: UiActionHint
  restoreToComposer: boolean
  customerMessage: string
}

const ACTIVELY_INSTALLING_PHASES = new Set<FirstRunInstallPhase>([
  'checking',
  'queued',
  'installing-runtime',
  'installing-tool',
  'verifying',
])

function cloneDraft(draft: FirstRunPendingSendDraft): FirstRunPendingSendDraft {
  return {
    ...draft,
    attachmentIds: [...draft.attachmentIds],
    skillIds: [...draft.skillIds],
  }
}

interface StoredArtifactRecord {
  readonly ref: FirstRunArtifactRef
  readonly ownerSiteId: UiSiteId
  readonly ownerUserId: number
  readonly unsafeLink: boolean
}

const UNSAFE_REF_RE = /(?:[\\/]|\.\.|[A-Za-z]:|[\u0000-\u0020])/

const DEFAULT_RELOCATION_LINKS: readonly FirstRunRelocationLink[] = [
  {
    linkId: 'reloc-vault',
    kind: 'legacy-vault',
    label: '查看原有历史作品（只读）',
    displayLocation: '历史保险箱（仅查看，不改原文件）',
  },
  {
    linkId: 'reloc-cli',
    kind: 'legacy-cli-config',
    label: '查看原有工具与密钥配置',
    displayLocation: '配置记录（原手动配置原样保留）',
  },
  {
    linkId: 'reloc-rollback',
    kind: 'rollback-guide',
    label: '7 天内无损退回经典版说明',
    displayLocation: '版本回退入口（7 天保留）',
  },
]

function buildFailureCopy(failureKind: FirstRunInstallFailureKind): {
  readonly actionHint: UiActionHint
  readonly customerMessage: string
} {
  switch (failureKind) {
    case 'network':
      return {
        actionHint: 'retry',
        customerMessage: '网络连接失败或暂时无法下载，请检查网络或代理设置后点击再试一次。',
      }
    case 'antivirus-or-permission':
      return {
        actionHint: 'retry',
        customerMessage: '安装被安全软件或系统权限拦截，文件未能正常写入或核验未通过；放行后再试即可。',
      }
    case 'file-busy':
      return { actionHint: 'retry', customerMessage: '安装文件被占用，请关闭正在使用它的程序后重试。' }
    case 'file-access':
      return { actionHint: 'retry', customerMessage: '无法访问安装文件，请检查文件夹权限后重试。' }
    case 'permission-check':
      return { actionHint: 'retry', customerMessage: '无法确认安装目录权限，请检查文件夹权限后重试。' }
    case 'permission-timeout':
      return { actionHint: 'retry', customerMessage: '核对安装权限超时，请稍后重试。' }
    case 'runtime-timeout':
      return { actionHint: 'retry', customerMessage: '检查运行环境超时，请稍后重试。' }
    case 'disk-space':
      return {
        actionHint: 'retry',
        customerMessage: '当前磁盘可用空间不足（安装需约 1.0 GB），清理空间后点击再试一次即可。',
      }
    case 'elevation-declined':
      return {
        actionHint: 'retry',
        customerMessage: '你刚才取消了系统授权弹窗，运行环境还没装上；点击再试一次并同意授权即可继续。',
      }
    case 'integrity-or-trust':
      return {
        actionHint: 'retry',
        customerMessage: '下载的安装包完整性核验未通过，为保障安全已清理临时文件，请更换网络后重试。',
      }
    case 'unknown':
      return {
        actionHint: 'retry',
        customerMessage: '准备运行环境时遇到意外中断，请点击再试一次或先换用其他已安装工具。',
      }
  }
}

export function createMockFirstRunService(reader: MockFirstRunStateReader): MockFirstRunController {
  const listeners = new Set<(event: FirstRunDomainEvent) => void>()
  const dispatchedPendingIds = new Set<string>()
  const artifactsByKey = new Map<string, StoredArtifactRecord>()

  let customerProfile: FirstRunCustomerProfileConfig = {
    customerKind: 'new',
    explicitDefaultProviderId: null,
    lastUsedProviderId: null,
    providerAvailabilityOverrides: {},
    upgradedFromVersion: null,
    rollbackTargetVersion: null,
  }
  let requiresElevationConfirmation = false
  let elevationReason = '需要先安装默认工具所需的系统运行环境。'
  let elevationDeclineImpact = '若暂不授权，不影响留在首页输入或换用本机其他已安装工具。'
  let installOverride: Partial<FirstRunInstallState> | null = null
  let activePendingSend: StoredPendingSendState | null = null
  let pendingComposerRestore: {
    readonly pendingSendId: string
    readonly draft: FirstRunPendingSendDraft
    readonly customerMessage: string
  } | null = null
  let pendingSeq = 0
  let dispatchCount = 0
  let machineUpgradeSeen = false
  let machineUpgradeSeenAt: string | null = null
  let machineRestartRequired = false
  let asyncGate: FirstRunMockGateHook | null = null
  let nextFailureMethod: string | null = null
  let nextFailureCode: FirstRunErrorCode = 'SERVER_ERROR'

  function nowIso(): string {
    return (reader.now ? reader.now() : new Date()).toISOString()
  }

  function currentRevision(): number {
    return reader.getSessionRevision()
  }

  function effectiveProviders(lease: UiAccountLease): readonly ChatProviderOption[] {
    const base = reader.listProvidersSnapshot(lease)
    const overrides = customerProfile.providerAvailabilityOverrides ?? {}
    return base.map((provider) => {
      const nextAvailability = overrides[provider.id]
      return nextAvailability ? { ...provider, availability: nextAvailability } : provider
    })
  }

  function resolveBillingSourceFor(provider: ChatProviderOption): ChatBillingSourceKind {
    return provider.billingSource.activeSource ?? 'xingmang-account'
  }

  function resolveNewCustomerOrder(
    providers: readonly ChatProviderOption[],
    skipExplicit: boolean,
  ): FirstRunDefaultToolResolution {
    if (!skipExplicit && customerProfile.explicitDefaultProviderId) {
      const explicit = providers.find((p) => p.id === customerProfile.explicitDefaultProviderId)
      if (explicit && (explicit.availability === 'ready' || explicit.availability === 'not-installed')) {
        return {
          customerKind: customerProfile.customerKind,
          effectiveProviderId: explicit.id,
          billingSourceKind: resolveBillingSourceFor(explicit),
          resolutionTier: explicit.id === CHAT_BUILTIN_DEFAULT_PROVIDER_ID ? 'new-builtin-dsh' : 'new-fallback-ready',
          autoInstallAllowed: explicit.availability === 'not-installed',
          showInstallAction: false,
          notice: null,
        }
      }
    }

    const featured = providers.filter((p) => p.homepageFeatured)
    const dsh = featured.find((p) => p.id === CHAT_BUILTIN_DEFAULT_PROVIDER_ID) ?? providers.find((p) => p.id === CHAT_BUILTIN_DEFAULT_PROVIDER_ID)
    if (dsh && (dsh.availability === 'ready' || dsh.availability === 'not-installed')) {
      return {
        customerKind: customerProfile.customerKind,
        effectiveProviderId: dsh.id,
        billingSourceKind: resolveBillingSourceFor(dsh),
        resolutionTier: 'new-builtin-dsh',
        autoInstallAllowed: dsh.availability === 'not-installed',
        showInstallAction: false,
        notice: null,
      }
    }

    const firstReady = featured.find((p) => p.id !== CHAT_BUILTIN_DEFAULT_PROVIDER_ID && p.availability === 'ready')
    if (firstReady) {
      return {
        customerKind: customerProfile.customerKind,
        effectiveProviderId: firstReady.id,
        billingSourceKind: resolveBillingSourceFor(firstReady),
        resolutionTier: 'new-fallback-ready',
        autoInstallAllowed: false,
        showInstallAction: false,
        notice: `当前账号暂不支持 DeepSeek，已为你切换为「${firstReady.displayName}」。`,
      }
    }

    const firstInstallable = featured.find((p) => p.availability === 'not-installed')
    if (firstInstallable) {
      return {
        customerKind: customerProfile.customerKind,
        effectiveProviderId: firstInstallable.id,
        billingSourceKind: resolveBillingSourceFor(firstInstallable),
        resolutionTier: 'new-fallback-installable',
        autoInstallAllowed: true,
        showInstallAction: false,
        notice: `当前账号暂不支持 DeepSeek 且本机尚无可用工具，已为你自动改用「${firstInstallable.displayName}」并准备运行环境。`,
      }
    }

    return {
      customerKind: customerProfile.customerKind,
      effectiveProviderId: null,
      billingSourceKind: null,
      resolutionTier: 'none-available',
      autoInstallAllowed: false,
      showInstallAction: false,
      notice: '当前账号暂无可用或可安装的首页工具，请检查配置或联系支持。',
    }
  }

  function resolveDefaultTool(lease: UiAccountLease): FirstRunDefaultToolResolution {
    const providers = effectiveProviders(lease)
    if (customerProfile.customerKind === 'new') {
      return resolveNewCustomerOrder(providers, false)
    }

    // 老客户四级顺序（对齐 16-first-run.md §4.1 及 2655 裁定）
    if (customerProfile.explicitDefaultProviderId) {
      const explicit = providers.find((p) => p.id === customerProfile.explicitDefaultProviderId)
      if (explicit) {
        if (explicit.availability === 'ready') {
          return {
            customerKind: 'returning',
            effectiveProviderId: explicit.id,
            billingSourceKind: resolveBillingSourceFor(explicit),
            resolutionTier: 'returning-explicit-ready',
            autoInstallAllowed: false,
            showInstallAction: false,
            notice: null,
          }
        }
        // 自己选过但已被客户卸载：保留选择、绝不自动装回，在旁展示「安装」按钮等客户点
        if (explicit.availability === 'not-installed') {
          return {
            customerKind: 'returning',
            effectiveProviderId: explicit.id,
            billingSourceKind: resolveBillingSourceFor(explicit),
            resolutionTier: 'returning-explicit-uninstalled-awaiting-install',
            autoInstallAllowed: false,
            showInstallAction: true,
            notice: `你选定的默认工具「${explicit.displayName}」当前尚未安装，点击旁边「安装」即可安装使用。`,
          }
        }
      }
    }

    // 第 2 级：最近用过且仍就绪（若最近用过但已被卸载，不自动装回也不停留，直接往下走第 3 级）
    if (customerProfile.lastUsedProviderId) {
      const recent = providers.find((p) => p.id === customerProfile.lastUsedProviderId)
      if (recent && recent.availability === 'ready') {
        return {
          customerKind: 'returning',
          effectiveProviderId: recent.id,
          billingSourceKind: resolveBillingSourceFor(recent),
          resolutionTier: 'returning-recent-ready',
          autoInstallAllowed: false,
          showInstallAction: false,
          notice: null,
        }
      }
    }

    // 第 3 级：本机已装好且当前账号能用的第一家工具（0 自动下载）
    const installedReady = providers.find((p) => p.homepageFeatured && p.availability === 'ready')
    if (installedReady) {
      return {
        customerKind: 'returning',
        effectiveProviderId: installedReady.id,
        billingSourceKind: resolveBillingSourceFor(installedReady),
        resolutionTier: 'returning-installed-ready',
        autoInstallAllowed: false,
        showInstallAction: false,
        notice: null,
      }
    }

    // 第 4 级：前三项全无，才按新客户走 DeepSeek 及其回落顺序
    return resolveNewCustomerOrder(providers, true)
  }

  function buildInstallState(lease: UiAccountLease): FirstRunInstallState {
    const resolution = resolveDefaultTool(lease)
    const providers = effectiveProviders(lease)
    const target = resolution.effectiveProviderId
      ? providers.find((p) => p.id === resolution.effectiveProviderId) ?? null
      : null

    let phase: FirstRunInstallPhase = 'idle'
    let customerMessage = '当前首页可直接输入对话。'
    if (target?.availability === 'ready') {
      phase = 'ready'
      customerMessage = `${target.displayName} 已就绪，可以直接发送消息。`
    } else if (requiresElevationConfirmation) {
      phase = 'waiting-elevation'
      customerMessage = `${elevationReason}${elevationDeclineImpact}`
    } else if (machineRestartRequired) {
      phase = 'needs-restart'
      customerMessage = '运行环境主文件已安装，需要重启电脑后生效。'
    } else if (target?.availability === 'not-installed') {
      if (resolution.resolutionTier === 'returning-explicit-uninstalled-awaiting-install') {
        phase = 'idle'
        customerMessage = `${target.displayName} 当前未安装，等待你点击「安装」后开始准备。`
      } else {
        phase = 'installing-tool'
        customerMessage = `正在准备 ${target.displayName}，现在就可以先在输入框打字。`
      }
    }

    const base: FirstRunInstallState = {
      providerId: resolution.effectiveProviderId,
      phase,
      failureKind: null,
      requiresElevationConfirmation,
      elevationPrompt: requiresElevationConfirmation
        ? { reason: elevationReason, declineImpact: elevationDeclineImpact }
        : null,
      restartRequired: machineRestartRequired,
      retryable: false,
      actionHint: 'none',
      customerMessage,
      updatedAt: nowIso(),
    }
    if (!installOverride) return base
    if (installOverride.providerId && installOverride.providerId !== resolution.effectiveProviderId) {
      return base
    }
    return {
      ...base,
      ...installOverride,
      restartRequired: machineRestartRequired || installOverride.restartRequired === true,
    }
  }

  function buildPendingSendSnapshot(): FirstRunPendingSendSnapshot {
    if (!activePendingSend) {
      if (pendingComposerRestore) {
        return {
          pendingSendId: pendingComposerRestore.pendingSendId,
          phase: 'withdrawn',
          draft: cloneDraft(pendingComposerRestore.draft),
          dispatchedConversationId: null,
          dispatchedTurnId: null,
          canEdit: false,
          canWithdraw: false,
          canRetryInstall: false,
          canRetryDispatch: false,
          failureCode: null,
          failureMessage: null,
          actionHint: 'none',
          restoreToComposer: true,
          customerMessage: pendingComposerRestore.customerMessage,
        }
      }
      return {
        pendingSendId: null,
        phase: 'none',
        draft: null,
        dispatchedConversationId: null,
        dispatchedTurnId: null,
        canEdit: false,
        canWithdraw: false,
        canRetryInstall: false,
        canRetryDispatch: false,
        failureCode: null,
        failureMessage: null,
        actionHint: 'none',
        restoreToComposer: false,
        customerMessage: '',
      }
    }
    const phase = activePendingSend.phase
    const mutable =
      phase === 'queued-for-install' ||
      phase === 'paused-on-install-failed' ||
      phase === 'dispatch-failed'
    return {
      pendingSendId: activePendingSend.pendingSendId,
      phase,
      draft: cloneDraft(activePendingSend.draft),
      dispatchedConversationId: activePendingSend.dispatchedConversationId,
      dispatchedTurnId: activePendingSend.dispatchedTurnId,
      canEdit: mutable,
      canWithdraw: mutable || phase === 'editing',
      canRetryInstall: phase === 'paused-on-install-failed',
      canRetryDispatch: phase === 'dispatch-failed',
      failureCode: activePendingSend.failureCode,
      failureMessage: activePendingSend.failureMessage,
      actionHint: activePendingSend.actionHint,
      restoreToComposer: activePendingSend.restoreToComposer,
      customerMessage: activePendingSend.customerMessage,
    }
  }

  function buildUpgradeNoticeSnapshot(): FirstRunUpgradeNoticeSnapshot {
    const prevVersion = customerProfile.upgradedFromVersion ?? null
    const rollbackTargetVersion = prevVersion ? (customerProfile.rollbackTargetVersion ?? '0.2.28') : null
    const rollbackWindowDays = 7
    const visible = Boolean(prevVersion && !machineUpgradeSeen)
    return {
      visible,
      previousVersion: prevVersion,
      upgradedForMajor: '1.0',
      seen: machineUpgradeSeen,
      seenAt: machineUpgradeSeenAt,
      relocationLinks: prevVersion ? DEFAULT_RELOCATION_LINKS : [],
      rollbackWindowDays,
      rollbackTargetVersion,
      customerMessage: visible && rollbackTargetVersion
        ? `你原来的工具配置、登录与历史作品（来自 ${prevVersion}）均已完整保留未删；如需退回，${rollbackWindowDays} 天内仍可无损回到经典版 ${rollbackTargetVersion}。`
        : '',
    }
  }

  function buildFullSnapshot(lease: UiAccountLease): FirstRunSnapshot {
    const rev = currentRevision()
    const visibleArtifacts: FirstRunArtifactRef[] = []
    for (const item of artifactsByKey.values()) {
      if (item.ownerSiteId === lease.siteId && item.ownerUserId === lease.userId) {
        visibleArtifacts.push(item.ref)
      }
    }
    return {
      sessionRevision: rev,
      homeInputReady: true,
      defaultTool: resolveDefaultTool(lease),
      installState: buildInstallState(lease),
      pendingSend: buildPendingSendSnapshot(),
      upgradeNotice: buildUpgradeNoticeSnapshot(),
      artifacts: visibleArtifacts,
    }
  }

  function emit(event: FirstRunDomainEvent): void {
    const targetRev = event.sessionRevision
    for (const listener of [...listeners]) {
      if (currentRevision() !== targetRev) break
      listener(event)
    }
  }

  async function waitGate(methodName: string): Promise<void> {
    if (asyncGate) {
      await asyncGate(methodName)
    }
  }

  function requireLease(): UiAccountLease | null {
    return reader.getLease()
  }

  function unauthenticatedErr(): UiResult<never, FirstRunErrorCode> {
    return uiErr('UNAUTHENTICATED', '请先登录后再使用首页工具与任务功能。', { actionHint: 'sign-in' })
  }

  function switchedErr(): UiResult<never, FirstRunErrorCode> {
    return uiErr('ACCOUNT_SWITCHED', '账号状态已变化，旧请求结果已作废。')
  }

  function consumeInjectedFailure(methodName: string): UiResult<never, FirstRunErrorCode> | null {
    if (nextFailureMethod !== methodName) return null
    const code = nextFailureCode
    nextFailureMethod = null
    return uiErr(code, '首次启动状态操作失败，请稍后重试。', { retryable: true, actionHint: 'retry' })
  }

  function withdrawActivePendingSendForToolSwitch(reasonMessage: string): void {
    if (!activePendingSend) return
    const p = activePendingSend.phase
    if (
      p !== 'queued-for-install' &&
      p !== 'editing' &&
      p !== 'paused-on-install-failed' &&
      p !== 'dispatch-failed'
    ) {
      return
    }
    const restoredDraft = cloneDraft(activePendingSend.draft)
    const id = activePendingSend.pendingSendId
    const rev = currentRevision()
    activePendingSend = null
    pendingComposerRestore = {
      pendingSendId: id,
      draft: restoredDraft,
      customerMessage: reasonMessage,
    }
    emit({
      type: 'pending-send-changed',
      sessionRevision: rev,
      pendingSend: buildPendingSendSnapshot(),
    })
  }

  async function executeDispatch(pending: StoredPendingSendState, lease: UiAccountLease): Promise<void> {
    const rev = currentRevision()
    if (
      pending.ownerSiteId !== lease.siteId ||
      pending.ownerUserId !== lease.userId ||
      pending.sessionRevision !== rev
    ) {
      return
    }
    if (dispatchedPendingIds.has(pending.pendingSendId) || pending.phase === 'auto-dispatching') {
      return
    }

    pending.phase = 'auto-dispatching'
    pending.failureCode = null
    pending.failureMessage = null
    pending.actionHint = 'none'
    pending.restoreToComposer = false
    pending.customerMessage = '工具已就绪，正在为你发出消息…'
    emit({
      type: 'pending-send-changed',
      sessionRevision: rev,
      pendingSend: buildPendingSendSnapshot(),
    })

    let outcome: FirstRunDispatchOutcome
    try {
      outcome = await reader.dispatchApprovedPendingSend(pending.draft)
    } catch {
      outcome = {
        ok: false,
        code: 'DISPATCH_FAILED',
        customerMessage: '消息未能发出，原内容与选项已完整保留，请检查后手动点击重试发送。',
        actionHint: 'retry',
      }
    }

    if (currentRevision() !== rev || activePendingSend !== pending) {
      return
    }

    if (!outcome.ok) {
      pending.phase = 'dispatch-failed'
      pending.dispatchedConversationId = null
      pending.dispatchedTurnId = null
      pending.failureCode = outcome.code
      pending.failureMessage = outcome.customerMessage
      pending.actionHint = outcome.actionHint
      pending.customerMessage = outcome.customerMessage
      emit({
        type: 'pending-send-changed',
        sessionRevision: rev,
        pendingSend: buildPendingSendSnapshot(),
      })
      return
    }

    dispatchedPendingIds.add(pending.pendingSendId)
    dispatchCount += 1
    pending.phase = 'dispatched'
    pending.dispatchedConversationId = outcome.conversationId
    pending.dispatchedTurnId = outcome.turnId
    pending.failureCode = null
    pending.failureMessage = null
    pending.actionHint = 'none'
    pending.customerMessage = '已自动发出。'
    emit({
      type: 'pending-send-changed',
      sessionRevision: rev,
      pendingSend: buildPendingSendSnapshot(),
    })
  }

  async function dispatchPendingIfAllChecksPass(lease: UiAccountLease): Promise<void> {
    if (!activePendingSend) return
    const pending = activePendingSend
    const rev = currentRevision()
    // 第 1 道：租约完全一致
    if (
      pending.ownerSiteId !== lease.siteId ||
      pending.ownerUserId !== lease.userId ||
      pending.sessionRevision !== rev
    ) {
      return
    }
    // 第 2 道：必须处于 queued-for-install（editing / withdrawn / paused-on-install-failed / dispatch-failed 绝不抢发）
    if (pending.phase !== 'queued-for-install') {
      return
    }
    // 第 3 道：默认工具仍指向目标厂商且当前已就绪
    const install = buildInstallState(lease)
    if (install.phase !== 'ready' || install.providerId !== pending.draft.providerId) {
      return
    }
    // 第 4 道：内存幂等锁防双发
    if (dispatchedPendingIds.has(pending.pendingSendId)) {
      return
    }

    await executeDispatch(pending, lease)
  }

  const service: FirstRunDomainService = {
    async getState() {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      const startRev = currentRevision()
      await waitGate('getState')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('getState')
      if (injected) return injected
      return uiOk(buildFullSnapshot(lease))
    },

    async getDefaultToolResolution() {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      const startRev = currentRevision()
      await waitGate('getDefaultToolResolution')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('getDefaultToolResolution')
      if (injected) return injected
      return uiOk(resolveDefaultTool(lease))
    },

    async retryDefaultToolInstall(input?: FirstRunRetryInstallInput) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      if (input?.providerId !== undefined && (typeof input.providerId !== 'string' || !input.providerId.trim())) {
        return uiErr('INVALID_INPUT', '指定的目标工具标识格式不正确。')
      }
      const startRev = currentRevision()
      await waitGate('retryDefaultToolInstall')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('retryDefaultToolInstall')
      if (injected) return injected

      const requestedProviderId = input?.providerId?.trim()
      if (requestedProviderId) {
        const providers = effectiveProviders(lease)
        const target = providers.find((p) => p.id === requestedProviderId)
        if (!target || target.availability === 'unavailable' || target.availability === 'unsupported-on-platform' || target.availability === 'not-configured') {
          return uiErr('NO_DEFAULT_TOOL', '指定工具当前不可安装或暂不可用，请换选其他工具。')
        }
        const currentResolution = resolveDefaultTool(lease)
        if (currentResolution.effectiveProviderId !== target.id) {
          withdrawActivePendingSendForToolSwitch('你已准备其他工具，原待发消息已自动撤回并退回输入框保留。')
          customerProfile = {
            ...customerProfile,
            explicitDefaultProviderId: target.id,
          }
          installOverride = null
          requiresElevationConfirmation = false
          reader.onExplicitProviderSelected?.(target.id)
          emit({
            type: 'default-tool-changed',
            sessionRevision: currentRevision(),
            defaultTool: resolveDefaultTool(lease),
          })
        }
      }

      const resolution = resolveDefaultTool(lease)
      if (!resolution.effectiveProviderId) {
        return uiErr('NO_DEFAULT_TOOL', '当前暂无可安装的默认工具，请先在设置或列表中选择可用工具。')
      }
      const currentInstall = buildInstallState(lease)
      if (currentInstall.phase === 'ready') {
        return uiErr('TOOL_ALREADY_READY', '默认工具已经就绪，可直接开始对话。')
      }
      if (requiresElevationConfirmation && input?.elevationConfirmed !== true) {
        return uiErr(
          'ELEVATION_CONFIRMATION_REQUIRED',
          `${elevationReason} ${elevationDeclineImpact} 请确认后再开始系统授权安装。`,
          { retryable: true, actionHint: 'install-tool' },
        )
      }
      if (ACTIVELY_INSTALLING_PHASES.has(currentInstall.phase)) {
        return uiErr('INSTALL_ALREADY_RUNNING', '默认工具正在准备中，无需重复点击安装。')
      }

      requiresElevationConfirmation = false
      installOverride = {
        providerId: resolution.effectiveProviderId,
        phase: 'installing-tool',
        failureKind: null,
        requiresElevationConfirmation: false,
        elevationPrompt: null,
        restartRequired: machineRestartRequired,
        retryable: false,
        actionHint: 'none',
        customerMessage: '正在重新准备默认工具…（现在就可以先在输入框打字）',
        updatedAt: nowIso(),
      }
      const rev = currentRevision()
      const snapshot = buildInstallState(lease)
      emit({
        type: 'install-state-changed',
        sessionRevision: rev,
        installState: snapshot,
      })

      if (activePendingSend && activePendingSend.phase === 'paused-on-install-failed' && activePendingSend.sessionRevision === rev) {
        activePendingSend.phase = 'queued-for-install'
        activePendingSend.customerMessage = '已重新开始安装，装好后将自动发送这条消息。'
        emit({
          type: 'pending-send-changed',
          sessionRevision: rev,
          pendingSend: buildPendingSendSnapshot(),
        })
      }

      return uiOk(snapshot)
    },

    async enqueuePendingSend(input: FirstRunEnqueuePendingSendInput) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      if (!input || typeof input.text !== 'string') {
        return uiErr('INVALID_INPUT', '请输入要发送的消息内容。')
      }
      if (input.providerId !== undefined && (typeof input.providerId !== 'string' || !input.providerId.trim())) {
        return uiErr('INVALID_INPUT', '目标工具标识格式不正确。')
      }
      const trimmed = input.text.trim()
      const attachmentIds = input.attachmentIds ? [...input.attachmentIds] : []
      if (!trimmed && attachmentIds.length === 0) {
        return uiErr('INVALID_INPUT', '消息内容与附件不能同时为空。')
      }

      const startRev = currentRevision()
      await waitGate('enqueuePendingSend')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('enqueuePendingSend')
      if (injected) return injected

      const resolution = resolveDefaultTool(lease)
      if (!resolution.effectiveProviderId || !resolution.billingSourceKind) {
        return uiErr('NO_DEFAULT_TOOL', '当前暂无可用工具，请先选择或配置默认工具。')
      }
      const install = buildInstallState(lease)
      const requestedProviderId = input.providerId?.trim()
      if (requestedProviderId && requestedProviderId !== install.providerId) {
        return uiErr(
          'TOOL_NOT_INSTALLING',
          '所选工具不是当前正在安装的工具，只有正在安装中的工具才能排队待发（文案已保留在输入框）。',
          { actionHint: 'install-tool' },
        )
      }
      if (install.phase === 'ready') {
        return uiErr('TOOL_ALREADY_READY', '默认工具已经就绪，请直接发送消息。')
      }
      if (install.phase === 'failed' || install.phase === 'needs-restart') {
        return uiErr('INSTALL_FAILED', '默认工具当前安装未成功，请先点击再试一次或切换其他已安装工具。', {
          actionHint: 'install-tool',
        })
      }
      if (!ACTIVELY_INSTALLING_PHASES.has(install.phase) || install.requiresElevationConfirmation) {
        return uiErr(
          'TOOL_NOT_INSTALLING',
          '当前工具尚未开始安装，请先点击安装后再发送（已输入内容保留在输入框中）。',
          { actionHint: 'install-tool' },
        )
      }

      if (
        activePendingSend &&
        (activePendingSend.phase === 'queued-for-install' ||
          activePendingSend.phase === 'editing' ||
          activePendingSend.phase === 'paused-on-install-failed' ||
          activePendingSend.phase === 'dispatch-failed')
      ) {
        return uiErr('PENDING_SEND_SLOT_OCCUPIED', '已有一条消息正在等待安装完成后自动发出，可先「修改」或「撤回」。')
      }

      pendingSeq += 1
      pendingComposerRestore = null
      const rev = currentRevision()
      const pendingSendId = `pending-send-r${rev}-${pendingSeq}`
      const targetProviderId = requestedProviderId ?? resolution.effectiveProviderId
      const currentOptions = reader.getProviderOptionsSnapshot?.(lease, targetProviderId) ?? null
      activePendingSend = {
        pendingSendId,
        ownerSiteId: lease.siteId,
        ownerUserId: lease.userId,
        sessionRevision: rev,
        phase: 'queued-for-install',
        draft: {
          providerId: targetProviderId,
          billingSourceKind: input.billingSourceKind ?? resolution.billingSourceKind,
          text: input.text,
          attachmentIds,
          skillIds: input.skillIds ? [...input.skillIds] : [],
          folderId: input.folderId ?? null,
          modelId: input.modelId !== undefined ? input.modelId : (currentOptions?.modelId ?? null),
          reasoningEffort:
            input.reasoningEffort !== undefined ? input.reasoningEffort : (currentOptions?.reasoningEffort ?? null),
          permissionMode:
            input.permissionMode !== undefined ? input.permissionMode : (currentOptions?.permissionMode ?? null),
          interactionMode:
            input.interactionMode !== undefined ? input.interactionMode : (currentOptions?.interactionMode ?? null),
          fastMode: input.fastMode !== undefined ? input.fastMode : (currentOptions?.fastMode ?? null),
        },
        dispatchedConversationId: null,
        dispatchedTurnId: null,
        failureCode: null,
        failureMessage: null,
        actionHint: 'none',
        restoreToComposer: false,
        customerMessage: '默认工具安装中，装好后将自动发送；在此期间可以随时修改或撤回。',
      }

      const snap = buildPendingSendSnapshot()
      emit({
        type: 'pending-send-changed',
        sessionRevision: rev,
        pendingSend: snap,
      })
      return uiOk(snap)
    },

    async beginEditPendingSend(input: { readonly pendingSendId: string }) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      if (!input || typeof input.pendingSendId !== 'string' || !input.pendingSendId.trim()) {
        return uiErr('INVALID_INPUT', '缺少待发消息编号。')
      }
      const startRev = currentRevision()
      await waitGate('beginEditPendingSend')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('beginEditPendingSend')
      if (injected) return injected

      if (!activePendingSend || activePendingSend.pendingSendId !== input.pendingSendId.trim()) {
        return uiErr('PENDING_SEND_NOT_FOUND', '未找到对应的待发消息。')
      }
      if (
        activePendingSend.phase !== 'queued-for-install' &&
        activePendingSend.phase !== 'paused-on-install-failed' &&
        activePendingSend.phase !== 'dispatch-failed'
      ) {
        return uiErr('PENDING_SEND_INVALID_STATE', '当前状态的待发消息无法进入修改模式。')
      }

      activePendingSend.phase = 'editing'
      activePendingSend.failureCode = null
      activePendingSend.failureMessage = null
      activePendingSend.actionHint = 'none'
      activePendingSend.customerMessage = '正在修改待发内容；修改完成前即使后台安装好也不会提前发出。'
      const snap = buildPendingSendSnapshot()
      emit({
        type: 'pending-send-changed',
        sessionRevision: currentRevision(),
        pendingSend: snap,
      })
      return uiOk(snap)
    },

    async commitEditPendingSend(input: FirstRunCommitEditPendingSendInput) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      if (!input || typeof input.pendingSendId !== 'string' || typeof input.text !== 'string') {
        return uiErr('INVALID_INPUT', '请提供修改后的有效消息内容。')
      }

      const startRev = currentRevision()
      await waitGate('commitEditPendingSend')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('commitEditPendingSend')
      if (injected) return injected

      if (!activePendingSend || activePendingSend.pendingSendId !== input.pendingSendId.trim()) {
        return uiErr('PENDING_SEND_NOT_FOUND', '未找到对应的待发消息。')
      }
      if (activePendingSend.phase !== 'editing') {
        return uiErr('PENDING_SEND_INVALID_STATE', '请先点击「修改」再确认保存。')
      }

      const trimmed = input.text.trim()
      const attachmentIds =
        input.attachmentIds !== undefined ? [...input.attachmentIds] : [...activePendingSend.draft.attachmentIds]
      if (!trimmed && attachmentIds.length === 0) {
        return uiErr('INVALID_INPUT', '消息内容与附件不能同时为空。')
      }

      activePendingSend.draft = {
        ...activePendingSend.draft,
        text: input.text,
        ...(input.attachmentIds !== undefined ? { attachmentIds } : {}),
        ...(input.skillIds !== undefined ? { skillIds: [...input.skillIds] } : {}),
        ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
        ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
        ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
      }

      const install = buildInstallState(lease)
      if (install.phase === 'failed' || install.phase === 'needs-restart') {
        activePendingSend.phase = 'paused-on-install-failed'
        activePendingSend.customerMessage = '已保存修改后的消息；请先重新完成安装再继续发送。'
        const snap = buildPendingSendSnapshot()
        emit({
          type: 'pending-send-changed',
          sessionRevision: currentRevision(),
          pendingSend: snap,
        })
        return uiOk(snap)
      }

      activePendingSend.phase = 'queued-for-install'
      activePendingSend.customerMessage = '已保存修改，装好后将自动发出。'
      emit({
        type: 'pending-send-changed',
        sessionRevision: currentRevision(),
        pendingSend: buildPendingSendSnapshot(),
      })

      if (install.phase === 'ready') {
        await dispatchPendingIfAllChecksPass(lease)
        if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      }

      return uiOk(buildPendingSendSnapshot())
    },

    async retryDispatchPendingSend(input?: { readonly pendingSendId?: string }) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      if (input?.pendingSendId !== undefined && (typeof input.pendingSendId !== 'string' || !input.pendingSendId.trim())) {
        return uiErr('INVALID_INPUT', '待发消息编号格式不正确。')
      }
      const startRev = currentRevision()
      await waitGate('retryDispatchPendingSend')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('retryDispatchPendingSend')
      if (injected) return injected

      if (!activePendingSend) {
        return uiErr('PENDING_SEND_NOT_FOUND', '未找到需要重试发送的待发消息。')
      }
      if (input?.pendingSendId && activePendingSend.pendingSendId !== input.pendingSendId.trim()) {
        return uiErr('PENDING_SEND_NOT_FOUND', '未找到对应的待发消息。')
      }
      if (activePendingSend.phase !== 'dispatch-failed') {
        return uiErr('PENDING_SEND_INVALID_STATE', '只有发送失败的待发消息才可以手动重试发送。')
      }
      const install = buildInstallState(lease)
      if (install.phase !== 'ready' || install.providerId !== activePendingSend.draft.providerId) {
        return uiErr('INSTALL_FAILED', '目标工具当前尚未就绪，请先完成安装后再试。', {
          actionHint: 'install-tool',
        })
      }

      await executeDispatch(activePendingSend, lease)
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      return uiOk(buildPendingSendSnapshot())
    },

    async withdrawPendingSend(input: { readonly pendingSendId: string }) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      if (!input || typeof input.pendingSendId !== 'string' || !input.pendingSendId.trim()) {
        return uiErr('INVALID_INPUT', '缺少需要撤回的待发消息编号。')
      }
      const startRev = currentRevision()
      await waitGate('withdrawPendingSend')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('withdrawPendingSend')
      if (injected) return injected

      if (!activePendingSend || activePendingSend.pendingSendId !== input.pendingSendId.trim()) {
        return uiErr('PENDING_SEND_NOT_FOUND', '未找到需要撤回的待发消息。')
      }
      if (
        activePendingSend.phase !== 'queued-for-install' &&
        activePendingSend.phase !== 'editing' &&
        activePendingSend.phase !== 'paused-on-install-failed' &&
        activePendingSend.phase !== 'dispatch-failed'
      ) {
        return uiErr('PENDING_SEND_INVALID_STATE', '当前消息已发出或已作废，无法撤回。')
      }

      const returnedDraft = cloneDraft(activePendingSend.draft)
      const id = activePendingSend.pendingSendId
      activePendingSend.phase = 'withdrawn'
      activePendingSend.restoreToComposer = true
      activePendingSend.failureCode = null
      activePendingSend.failureMessage = null
      activePendingSend.actionHint = 'none'
      activePendingSend.customerMessage = '已撤回自动发送，原内容已退回输入框保留。'
      const snap = buildPendingSendSnapshot()
      activePendingSend = null
      pendingComposerRestore = null

      emit({
        type: 'pending-send-changed',
        sessionRevision: currentRevision(),
        pendingSend: snap,
      })

      return uiOk<FirstRunWithdrawPendingSendResult>({
        pendingSendId: id,
        snapshot: snap,
        returnedDraft,
      })
    },

    async dismissUpgradeNotice(input?: FirstRunDismissUpgradeNoticeInput) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      const startRev = currentRevision()
      await waitGate('dismissUpgradeNotice')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('dismissUpgradeNotice')
      if (injected) return injected

      if (!customerProfile.upgradedFromVersion || machineUpgradeSeen) {
        return uiErr('UPGRADE_NOTICE_NOT_AVAILABLE', '当前没有未读的升级提示卡片。')
      }
      if (
        input?.linkId !== undefined &&
        !DEFAULT_RELOCATION_LINKS.some((link) => link.linkId === input.linkId)
      ) {
        return uiErr('INVALID_INPUT', '指定的迁址查看入口不存在。')
      }

      machineUpgradeSeen = true
      machineUpgradeSeenAt = nowIso()
      const snap = buildUpgradeNoticeSnapshot()
      emit({
        type: 'upgrade-notice-changed',
        sessionRevision: currentRevision(),
        upgradeNotice: snap,
      })
      return uiOk(snap)
    },

    async openArtifact(input: FirstRunOpenArtifactInput) {
      const lease = requireLease()
      if (!lease) return unauthenticatedErr()
      if (
        !input ||
        typeof input.conversationId !== 'string' ||
        typeof input.fileRefId !== 'string' ||
        (input.action !== 'open-file' && input.action !== 'reveal-in-folder')
      ) {
        return uiErr('INVALID_INPUT', '打开成果参数格式不正确。')
      }
      if (
        !input.conversationId.trim() ||
        !input.fileRefId.trim() ||
        UNSAFE_REF_RE.test(input.conversationId) ||
        UNSAFE_REF_RE.test(input.fileRefId)
      ) {
        return uiErr('INVALID_INPUT', '成果打开接口仅接收不透明编号，不接受任何目录或路径参数。')
      }

      const startRev = currentRevision()
      await waitGate('openArtifact')
      if (currentRevision() !== startRev || !requireLease()) return switchedErr()
      const injected = consumeInjectedFailure('openArtifact')
      if (injected) return injected

      const artifactSlot = `${input.conversationId}:${input.fileRefId}`
      const stored = artifactsByKey.get(artifactSlot)
      if (!stored || stored.ownerSiteId !== lease.siteId || stored.ownerUserId !== lease.userId) {
        return uiErr('ARTIFACT_NOT_FOUND', '未找到对应的成果文件记录（可能已被移走、删除或属于其他账号）。')
      }
      if (stored.unsafeLink) {
        return uiErr('ARTIFACT_UNSAFE_LINK', '检测到目标位置包含不安全的链接或重定向组件，已拦截直接打开。')
      }

      const downgradedToReveal = stored.ref.isExecutableScript && input.action === 'open-file'
      const executedAction = downgradedToReveal ? 'reveal-in-folder' : input.action
      return uiOk<FirstRunOpenArtifactResult>({
        opened: true,
        fileRefId: stored.ref.fileRefId,
        executedAction,
        downgradedToReveal,
        customerMessage: downgradedToReveal
          ? `为防误运行脚本文件（${stored.ref.displayName}），已自动改为在文件夹中高亮显示，请核对后再运行。`
          : executedAction === 'reveal-in-folder'
            ? `已在所在文件夹中定位到「${stored.ref.displayName}」。`
            : `已打开成果文件「${stored.ref.displayName}」。`,
      })
    },

    subscribe(listener): UiUnsubscribe {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return {
    service,
    resetStateForAccountSwitch(_previousRevision) {
      if (activePendingSend) {
        activePendingSend = null
      }
      pendingComposerRestore = null
      installOverride = null
      requiresElevationConfirmation = false
      // machineRestartRequired 与 machineUpgradeSeen 均为整机级状态，切换账号不得清除。
    },
    broadcastAccountReset(lease, targetRevision) {
      if (currentRevision() !== targetRevision) return
      emit({
        type: 'account-scope-reset',
        sessionRevision: targetRevision,
        lease: lease ? { ...lease } : null,
      })
    },
    syncDefaultToolChanged(nextProviderId) {
      const lease = requireLease()
      if (!lease) return
      if (activePendingSend && activePendingSend.draft.providerId !== nextProviderId) {
        withdrawActivePendingSendForToolSwitch('你已切换首页默认工具，原待发消息已自动撤回并退回输入框保留。')
      }
      customerProfile = {
        ...customerProfile,
        explicitDefaultProviderId: nextProviderId,
      }
      if (installOverride && installOverride.providerId !== nextProviderId) {
        installOverride = null
        requiresElevationConfirmation = false
      }
      const rev = currentRevision()
      emit({
        type: 'default-tool-changed',
        sessionRevision: rev,
        defaultTool: resolveDefaultTool(lease),
      })
      emit({
        type: 'install-state-changed',
        sessionRevision: rev,
        installState: buildInstallState(lease),
      })
    },
    configureCustomerProfile(config) {
      const previousLease = requireLease()
      const previousEffective = previousLease ? resolveDefaultTool(previousLease).effectiveProviderId : null
      installOverride = null
      requiresElevationConfirmation = false
      customerProfile = {
        customerKind: config.customerKind,
        explicitDefaultProviderId: config.explicitDefaultProviderId ?? null,
        lastUsedProviderId: config.lastUsedProviderId ?? null,
        providerAvailabilityOverrides: config.providerAvailabilityOverrides ? { ...config.providerAvailabilityOverrides } : {},
        upgradedFromVersion: config.upgradedFromVersion ?? null,
        rollbackTargetVersion: config.rollbackTargetVersion ?? null,
      }
      if (config.upgradedFromVersion) {
        machineUpgradeSeen = false
        machineUpgradeSeenAt = null
      }
      const lease = requireLease()
      if (lease) {
        const nextResolution = resolveDefaultTool(lease)
        if (
          activePendingSend &&
          nextResolution.effectiveProviderId &&
          previousEffective !== nextResolution.effectiveProviderId &&
          activePendingSend.draft.providerId !== nextResolution.effectiveProviderId
        ) {
          withdrawActivePendingSendForToolSwitch('默认工具已切换，原待发消息已自动撤回并退回输入框保留。')
        }
        emit({
          type: 'default-tool-changed',
          sessionRevision: currentRevision(),
          defaultTool: nextResolution,
        })
      }
    },
    setInstallState(patch) {
      const lease = requireLease()
      const current = lease ? buildInstallState(lease) : null
      if (patch.restartRequired !== undefined) {
        machineRestartRequired = patch.restartRequired
      }
      installOverride = {
        ...(current ?? {}),
        ...patch,
        restartRequired: machineRestartRequired,
        updatedAt: nowIso(),
      }
      if (lease) {
        emit({
          type: 'install-state-changed',
          sessionRevision: currentRevision(),
          installState: buildInstallState(lease),
        })
      }
    },
    requireElevationBeforeInstall(
      reason = '本机缺少运行默认工具所需的系统组件，需要一次管理员权限安装。',
      declineImpact = '若暂不授权，不影响留在首页继续输入或改用其他已安装工具。',
    ) {
      requiresElevationConfirmation = true
      elevationReason = reason
      elevationDeclineImpact = declineImpact
      installOverride = {
        phase: 'waiting-elevation',
        requiresElevationConfirmation: true,
        elevationPrompt: { reason, declineImpact },
        failureKind: null,
        retryable: true,
        actionHint: 'install-tool',
        customerMessage: `${reason}${declineImpact}`,
        updatedAt: nowIso(),
      }
      const lease = requireLease()
      if (lease) {
        emit({
          type: 'install-state-changed',
          sessionRevision: currentRevision(),
          installState: buildInstallState(lease),
        })
      }
    },
    async completeInstall() {
      const lease = requireLease()
      if (!lease) return
      const resolution = resolveDefaultTool(lease)
      if (resolution.effectiveProviderId) {
        customerProfile = {
          ...customerProfile,
          providerAvailabilityOverrides: {
            ...(customerProfile.providerAvailabilityOverrides ?? {}),
            [resolution.effectiveProviderId]: 'ready',
          },
        }
      }
      requiresElevationConfirmation = false
      installOverride = {
        providerId: resolution.effectiveProviderId,
        phase: 'ready',
        failureKind: null,
        requiresElevationConfirmation: false,
        elevationPrompt: null,
        restartRequired: machineRestartRequired,
        retryable: false,
        actionHint: 'none',
        customerMessage: '默认工具已就绪，可以直接发送消息。',
        updatedAt: nowIso(),
      }
      const rev = currentRevision()
      emit({
        type: 'install-state-changed',
        sessionRevision: rev,
        installState: buildInstallState(lease),
      })
      await dispatchPendingIfAllChecksPass(lease)
    },
    failInstall(failureKind, options) {
      const lease = requireLease()
      if (!lease) return
      const rev = currentRevision()
      const copy = buildFailureCopy(failureKind)
      const needsRestart = options?.needsRestart === true
      if (needsRestart) {
        machineRestartRequired = true
      }
      installOverride = {
        phase: needsRestart ? 'needs-restart' : 'failed',
        failureKind: needsRestart ? null : failureKind,
        restartRequired: machineRestartRequired,
        retryable: !needsRestart,
        actionHint: copy.actionHint,
        ...(options?.diskSpace && failureKind === 'disk-space' && !needsRestart ? { diskSpace: options.diskSpace } : {}),
        customerMessage:
          options?.customerMessage ??
          (needsRestart ? '运行环境主文件已安装，需要重启电脑后生效。' : copy.customerMessage),
        updatedAt: nowIso(),
      }
      emit({
        type: 'install-state-changed',
        sessionRevision: rev,
        installState: buildInstallState(lease),
      })
      if (activePendingSend && activePendingSend.phase === 'queued-for-install') {
        activePendingSend.phase = 'paused-on-install-failed'
        activePendingSend.customerMessage = '因默认工具未能成功就绪，本条消息暂未发出，原文与附件已为你保留。'
        emit({
          type: 'pending-send-changed',
          sessionRevision: rev,
          pendingSend: buildPendingSendSnapshot(),
        })
      }
    },
    registerArtifact(artifact, options) {
      const lease = requireLease()
      const ownerSiteId = options?.ownerSiteId ?? lease?.siteId ?? reader.getSiteId()
      const ownerUserId = options?.ownerUserId ?? lease?.userId ?? 10001
      artifactsByKey.set(`${artifact.conversationId}:${artifact.fileRefId}`, {
        ref: { ...artifact },
        ownerSiteId,
        ownerUserId,
        unsafeLink: options?.unsafeLink === true,
      })
    },
    getDispatchCount: () => dispatchCount,
    getPendingSendPhase: () => activePendingSend?.phase ?? (pendingComposerRestore ? 'withdrawn' : 'none'),
    setAsyncGate(gate) {
      asyncGate = gate
    },
    setNextFailure(methodName, errorCode = 'SERVER_ERROR') {
      nextFailureMethod = methodName
      nextFailureCode = errorCode
    },
  }
}
