import {
  ORCHESTRATION_EXTERNAL_EDIT_NOTICE,
  ORCHESTRATION_HANDOFF_BUDGETS,
  ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS,
  ORCHESTRATION_MAX_COORDINATOR_SELF_REMINDERS,
  ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE,
  ORCHESTRATION_WATCHER_IGNORED_DIRS,
  type OrchestrationBillingSourceInfo,
  type OrchestrationBillingSourceKind,
  type OrchestrationClassifyInterruptionInput,
  type OrchestrationComputeSplitLayoutInput,
  type OrchestrationConfirmFreshReopenInput,
  type OrchestrationConfirmFreshReopenResult,
  type OrchestrationConfirmTaskPlanInput,
  type OrchestrationCustomerStopReason,
  type OrchestrationDomainEvent,
  type OrchestrationDomainService,
  type OrchestrationErrorCode,
  type OrchestrationFileChangeRecord,
  type OrchestrationForcedSerialReason,
  type OrchestrationHandleSubtaskDecisionInput,
  type OrchestrationHandleSubtaskDecisionResult,
  type OrchestrationHostReceipt,
  type OrchestrationInstallPrecheck,
  type OrchestrationInterruptionGuidance,
  type OrchestrationInterveneResult,
  type OrchestrationKeepWorkerOpenResult,
  type OrchestrationMessageDeliveryState,
  type OrchestrationMessageHoldReason,
  type OrchestrationMessageRecord,
  type OrchestrationProgressSnapshot,
  type OrchestrationProjectSummary,
  type OrchestrationProviderSwitchInput,
  type OrchestrationProviderSwitchResult,
  type OrchestrationRunDetail,
  type OrchestrationRunSummary,
  type OrchestrationSendMessageInput,
  type OrchestrationSessionChannel,
  type OrchestrationSplitLayoutResult,
  type OrchestrationStopInput,
  type OrchestrationStopResult,
  type OrchestrationSubmitTaskPlanInput,
  type OrchestrationSubmitTaskPlanResult,
  type OrchestrationSwitchCandidate,
  type OrchestrationTargetSession,
  type OrchestrationTaskPlanItemAnalysis,
  type OrchestrationTaskPlanItemInput,
  type OrchestrationWorkerNode,
  type OrchestrationWriteScope,
} from '../orchestration-contract'
import type { ChatPermissionMode } from '../chat-contract'
import {
  uiErr,
  uiOk,
  type UiAccountLease,
  type UiPlatformId,
  type UiResult,
  type UiSiteId,
  type UiUnsubscribe,
} from '../common'

export interface MockOrchestrationStateReader {
  getLease(): UiAccountLease | null
  getSiteId(): UiSiteId
  getPlatform(): UiPlatformId
  getSessionRevision(): number
  isOwnDeepSeekCredentialConfigured?(lease: UiAccountLease | null): boolean
  hasAvailableFunds?(): boolean
  now?(): Date
}

interface InternalPlanRecord {
  readonly planId: string
  readonly runId: string
  readonly coordinatorSessionHandle: string
  readonly receiptId: string
  readonly worktreesEnabled: boolean
  items: OrchestrationTaskPlanItemAnalysis[]
}

interface InternalRunState {
  summary: OrchestrationRunSummary
  coordinatorSelfBusy: boolean
  coordinatorSelfReminderCount: number
  coordinatorSelfNeedsCustomerPrompt: boolean
  lastDecisionNotice: string | null
  latestPlan: InternalPlanRecord | null
  workers: OrchestrationWorkerNode[]
  planItemsByTaskId: Map<string, OrchestrationTaskPlanItemAnalysis>
  receipts: Map<string, OrchestrationHostReceipt>
  fileChanges: OrchestrationFileChangeRecord[]
  messages: OrchestrationMessageRecord[]
  seenReportKeys: Set<string>
}

interface InternalProjectState {
  readonly projectId: string
  readonly projectName: string
  readonly kind: 'git' | 'folder'
  readonly groupId: string | null
  readonly groupName: string | null
  collapsed: boolean
  watcherHealth: 'healthy' | 'degraded' | 'unavailable'
  readonly ownerSlot: string
  sessions: OrchestrationTargetSession[]
}

export interface MockOrchestrationController {
  readonly service: OrchestrationDomainService
  resetStateForAccountSwitch(previousRevision: number): void
  broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number): void
  listRunsSnapshot(): readonly OrchestrationRunDetail[]
  setWatcherHealth(projectId: string, health: 'healthy' | 'degraded' | 'unavailable'): void
  setProviderInstallStatus(
    providerId: string,
    status: 'installed' | 'not-installed' | 'community-uninstalled',
    channel?: OrchestrationSessionChannel,
  ): void
  setProviderAskVerified(providerId: string, verified: boolean): void
  setPreflightContextChanged(runId: string, changed: boolean): void
  setCoordinatorSelfBusy(runId: string, busy: boolean): void
  triggerCoordinatorSelfEndOfTurn(runId: string, taskId: string): boolean
  simulateWorkerSubmitResult(
    runId: string,
    taskId: string,
    reportSummary: string,
    options?: {
      readonly formal?: boolean
      readonly reportId?: string
      readonly sameSecondRefusal?: boolean
    },
  ): OrchestrationHostReceipt | null
  simulateWorkerAskQuestion(
    runId: string,
    taskId: string,
    prompt: string,
    stopReason?: OrchestrationCustomerStopReason | null,
  ): OrchestrationHostReceipt | null
  simulateFileChange(
    runId: string,
    input: {
      readonly taskId?: string | null
      readonly relativeFile: string
      readonly attribution: 'task-record' | 'external-unknown'
      readonly customerReReadAfterExternalEdit?: boolean
      readonly previousVersionLost?: boolean
    },
  ): OrchestrationFileChangeRecord | null
  simulatePendingFreshReopen(
    runId: string,
    taskId: string,
    reason: 'started-fresh' | 'missing-terminal-session-id',
  ): void
  simulateAutoCloseCountdownElapsed(runId: string, taskId: string): boolean
  simulateClaudeModelFallback(runId: string, taskId: string, fromModelId: string, toModelId: string): boolean
  simulateWorkerStoppingUnconfirmed(runId: string, taskId: string): boolean
  updateMessageDeliveryState(
    messageId: string,
    recipientHandle: string,
    input: {
      readonly state: OrchestrationMessageDeliveryState
      readonly holdReason?: OrchestrationMessageHoldReason | null
      readonly deliveredWholeConfirmed?: boolean
      readonly replyText?: string | null
      readonly customerReason?: string | null
    },
  ): OrchestrationMessageRecord | null
}

const PERMISSION_STRICT_RANK: Readonly<Record<ChatPermissionMode, number>> = {
  ask: 0,
  'accept-edits': 1,
  auto: 2,
  'full-access': 3,
}

const PROVIDER_SUPPORTED_MODES: Readonly<Record<string, readonly ChatPermissionMode[]>> = {
  codex: ['ask', 'auto', 'full-access'],
  claude: ['ask', 'accept-edits', 'auto', 'full-access'],
  dsh: ['ask', 'full-access'],
  grok: ['ask', 'full-access'],
}

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  dsh: 'DeepSeek Harness',
  grok: 'Grok',
}

const IGNORED_DIR_SET = new Set<string>(ORCHESTRATION_WATCHER_IGNORED_DIRS)
const EXTERNAL_DESKTOP_PREFIXES = ['claude-desktop:', 'codex-desktop:', 'workbuddy:', 'antigravity-desktop:'] as const

function normalizeRelativeFile(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function isOutsideProjectScope(raw: string): boolean {
  const normalized = raw.trim().replaceAll('\\', '/')
  if (!normalized) return true
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || /^file:/i.test(normalized)) return true
  const segments = normalized.split('/')
  return segments.some((seg) => seg === '..' || seg === '')
}

function hitsIgnoredDirectory(relativeFile: string): boolean {
  const clean = normalizeRelativeFile(relativeFile)
  if (!clean) return false
  return clean.split('/').some((seg) => IGNORED_DIR_SET.has(seg.toLowerCase()) || IGNORED_DIR_SET.has(seg))
}

function scopesOverlap(a: OrchestrationWriteScope, b: OrchestrationWriteScope): boolean {
  if (a.mode === 'readonly' || b.mode === 'readonly') return false
  if (a.mode === 'project-wide' || b.mode === 'project-wide') return true
  for (const rawA of a.targetFiles) {
    const fileA = normalizeRelativeFile(rawA).toLowerCase()
    for (const rawB of b.targetFiles) {
      const fileB = normalizeRelativeFile(rawB).toLowerCase()
      if (!fileA || !fileB) continue
      if (fileA === fileB || fileA.startsWith(`${fileB}/`) || fileB.startsWith(`${fileA}/`)) {
        return true
      }
    }
  }
  return false
}

function clampPermissionCeiling(
  requested: ChatPermissionMode,
  providerId: string,
): { readonly applied: ChatPermissionMode; readonly downgraded: boolean } {
  const supported = PROVIDER_SUPPORTED_MODES[providerId] ?? ['ask']
  const reqRank = PERMISSION_STRICT_RANK[requested]
  let chosen: ChatPermissionMode = 'ask'
  for (const candidate of supported) {
    if (PERMISSION_STRICT_RANK[candidate] <= reqRank && PERMISSION_STRICT_RANK[candidate] >= PERMISSION_STRICT_RANK[chosen]) {
      chosen = candidate
    }
  }
  return {
    applied: chosen,
    downgraded: chosen !== requested,
  }
}

export function createMockOrchestrationService(reader: MockOrchestrationStateReader): MockOrchestrationController {
  const listeners = new Set<(event: OrchestrationDomainEvent) => void>()
  const projects = new Map<string, InternalProjectState>()
  const runs = new Map<string, InternalRunState>()
  const standaloneMessages = new Map<string, OrchestrationMessageRecord>()
  const seededSlots = new Set<string>()
  const providerInstallOverrides = new Map<string, 'installed' | 'not-installed' | 'community-uninstalled'>()
  const providerAskVerified = new Map<string, boolean>([
    ['codex', true],
    ['claude', true],
    ['dsh', false],
    ['grok', false],
  ])
  const preflightChangedRuns = new Set<string>()

  let seq = 1
  const nextId = (prefix: string) => `${prefix}-${++seq}`

  const nowIso = () => (reader.now ? reader.now() : new Date()).toISOString()

  function currentSlot(lease: UiAccountLease | null): string | null {
    return lease ? `${lease.siteId}:${lease.userId}` : null
  }

  function makeBillingInfo(kind: OrchestrationBillingSourceKind, siteId: UiSiteId): OrchestrationBillingSourceInfo {
    switch (kind) {
      case 'xingmang-account':
        return {
          kind,
          displayName: siteId === 'xm' ? '星芒当前账号（主服务）' : '星芒当前账号（历史服务）',
          deductsXingmangBalance: true,
          billingNote: '按星芒当前账号独立取用转发授权。',
        }
      case 'official-account':
        return {
          kind,
          displayName: '官方账号',
          deductsXingmangBalance: false,
          billingNote: '不扣星芒余额，不记星芒账单。',
        }
      case 'customer-own-deepseek':
        return {
          kind,
          displayName: '客户自己的 DeepSeek 凭据',
          deductsXingmangBalance: false,
          billingNote: '不扣星芒余额，不记星芒账单。',
        }
      case 'more-tools-own-account':
        return {
          kind,
          displayName: '更多工具自己账号',
          deductsXingmangBalance: false,
          billingNote: '不扣星芒余额，不记星芒账单。',
        }
    }
  }

  function emit(event: OrchestrationDomainEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  function buildSplitLayoutInternal(input: OrchestrationComputeSplitLayoutInput): OrchestrationSplitLayoutResult {
    const uniqueIds = [...new Set(input.paneSessionIds.filter((s) => s.trim().length > 0))]
    const requestedCount = uniqueIds.length
    const visibleIds = uniqueIds.slice(0, 4)
    const overflowSessionIds = uniqueIds.slice(4)
    const visiblePaneCount = visibleIds.length
    const width = input.availableWidthPx ?? 1280

    let presetLabel: OrchestrationSplitLayoutResult['presetLabel'] = '1-full'
    let root: OrchestrationSplitLayoutResult['root'] = null
    let minPaneWidth = width

    if (visiblePaneCount === 1) {
      presetLabel = '1-full'
      root = { kind: 'leaf', paneIndex: 0, sessionId: visibleIds[0]!, widthRatio: 1, heightRatio: 1 }
      minPaneWidth = width
    } else if (visiblePaneCount === 2) {
      presetLabel = '2-even'
      root = {
        kind: 'split',
        direction: 'horizontal',
        ratio: 0.5,
        first: { kind: 'leaf', paneIndex: 0, sessionId: visibleIds[0]!, widthRatio: 0.5, heightRatio: 1 },
        second: { kind: 'leaf', paneIndex: 1, sessionId: visibleIds[1]!, widthRatio: 0.5, heightRatio: 1 },
      }
      minPaneWidth = width * 0.5
    } else if (visiblePaneCount === 3) {
      presetLabel = '3-coordinator-left-two-right'
      root = {
        kind: 'split',
        direction: 'horizontal',
        ratio: 0.5,
        first: { kind: 'leaf', paneIndex: 0, sessionId: visibleIds[0]!, widthRatio: 0.5, heightRatio: 1 },
        second: {
          kind: 'split',
          direction: 'vertical',
          ratio: 0.5,
          first: { kind: 'leaf', paneIndex: 1, sessionId: visibleIds[1]!, widthRatio: 0.5, heightRatio: 0.5 },
          second: { kind: 'leaf', paneIndex: 2, sessionId: visibleIds[2]!, widthRatio: 0.5, heightRatio: 0.5 },
        },
      }
      minPaneWidth = width * 0.5
    } else if (visiblePaneCount === 4) {
      presetLabel = requestedCount > 4 ? 'capped-4-with-tabs' : '4-grid'
      root = {
        kind: 'split',
        direction: 'horizontal',
        ratio: 0.5,
        first: {
          kind: 'split',
          direction: 'vertical',
          ratio: 0.5,
          first: { kind: 'leaf', paneIndex: 0, sessionId: visibleIds[0]!, widthRatio: 0.5, heightRatio: 0.5 },
          second: { kind: 'leaf', paneIndex: 2, sessionId: visibleIds[2]!, widthRatio: 0.5, heightRatio: 0.5 },
        },
        second: {
          kind: 'split',
          direction: 'vertical',
          ratio: 0.5,
          first: { kind: 'leaf', paneIndex: 1, sessionId: visibleIds[1]!, widthRatio: 0.5, heightRatio: 0.5 },
          second: { kind: 'leaf', paneIndex: 3, sessionId: visibleIds[3]!, widthRatio: 0.5, heightRatio: 0.5 },
        },
      }
      minPaneWidth = width * 0.5
    }

    return {
      projectId: input.projectId,
      requestedCount,
      visiblePaneCount,
      presetLabel,
      root,
      overflowSessionIds,
      narrowPaneWarning: visiblePaneCount > 0 && minPaneWidth < 320 ? '窗格过窄，建议改用标签页切换' : null,
    }
  }

  function toRunDetail(run: InternalRunState): OrchestrationRunDetail {
    const runningWorkerCount = run.workers.filter((w) => w.status === 'running' || w.status === 'reworking').length
    const awaitingCustomerCount = run.workers.filter((w) => w.status === 'awaiting-customer').length
    const abnormalWorkerCount = run.workers.filter(
      (w) => w.status === 'failed' || w.status === 'stopping-unconfirmed' || w.unconfirmedReportHold,
    ).length
    const summary: OrchestrationRunSummary = {
      ...run.summary,
      runningWorkerCount,
      awaitingCustomerCount,
      abnormalWorkerCount,
      updatedAt: nowIso(),
    }
    run.summary = summary
    const paneIds = [summary.coordinatorSessionHandle, ...run.workers.map((w) => w.targetSessionHandle)]
    return {
      ...summary,
      workers: run.workers.map((w) => ({ ...w })),
      pendingReceipts: [...run.receipts.values()].filter((r) => !r.consumed),
      fileChanges: [...run.fileChanges],
      messages: [...run.messages],
      lastDecisionNotice: run.lastDecisionNotice,
      coordinatorSelfReminderCount: run.coordinatorSelfReminderCount,
      coordinatorSelfNeedsCustomerPrompt: run.coordinatorSelfNeedsCustomerPrompt,
      allWorkersConfirmedStopped: !run.workers.some((w) => w.status === 'stopping-unconfirmed'),
      splitLayout: buildSplitLayoutInternal({ projectId: summary.projectId, paneSessionIds: paneIds }),
    }
  }

  function ensureSeeded(lease: UiAccountLease): void {
    const slot = currentSlot(lease)
    if (!slot || seededSlots.has(slot)) return
    seededSlots.add(slot)

    const gitProjectId = `proj-git-${lease.siteId}-${lease.userId}`
    const folderProjectId = `proj-folder-${lease.siteId}-${lease.userId}`
    const owner = { siteId: lease.siteId, userId: lease.userId } as const

    const coordHandle = `structured-agent-session-coord-${lease.siteId}-${lease.userId}`
    const namedCodexHandle = `structured-agent-session-codex-${lease.siteId}-${lease.userId}`
    const claudeTermHandle = `embedded-terminal-claude-${lease.siteId}-${lease.userId}`
    const dshChatHandle = `structured-agent-session-dsh-${lease.siteId}-${lease.userId}`

    projects.set(gitProjectId, {
      projectId: gitProjectId,
      projectName: '示例工程仓库',
      kind: 'git',
      groupId: `grp-${lease.siteId}`,
      groupName: '星芒工作区',
      collapsed: false,
      watcherHealth: 'healthy',
      ownerSlot: slot,
      sessions: [
        {
          dispatchTargetHandle: coordHandle,
          sessionId: `coord-${lease.siteId}-${lease.userId}`,
          projectId: gitProjectId,
          title: '主策划会话（Claude）',
          channel: 'native-chat',
          providerId: 'claude',
          providerDisplayName: 'Claude Code',
          billingSource: makeBillingInfo('xingmang-account', lease.siteId),
          effectivePermissionCeiling: 'ask',
          askModeVerifiedForWriteAndMcp: true,
          busyState: 'idle',
          accountOwner: owner,
          supportsMcpInjection: true,
        },
        {
          dispatchTargetHandle: namedCodexHandle,
          sessionId: `codex-${lease.siteId}-${lease.userId}`,
          projectId: gitProjectId,
          title: '已有 Codex 原生对话',
          channel: 'native-chat',
          providerId: 'codex',
          providerDisplayName: 'Codex',
          billingSource: makeBillingInfo('xingmang-account', lease.siteId),
          effectivePermissionCeiling: 'ask',
          askModeVerifiedForWriteAndMcp: true,
          busyState: 'idle',
          accountOwner: owner,
          supportsMcpInjection: true,
        },
        {
          dispatchTargetHandle: claudeTermHandle,
          sessionId: `term-claude-${lease.siteId}-${lease.userId}`,
          projectId: gitProjectId,
          title: 'Claude Code 内置终端',
          channel: 'embedded-terminal',
          providerId: 'claude',
          providerDisplayName: 'Claude Code',
          billingSource: makeBillingInfo('official-account', lease.siteId),
          effectivePermissionCeiling: 'ask',
          askModeVerifiedForWriteAndMcp: true,
          busyState: 'idle',
          accountOwner: owner,
          supportsMcpInjection: true,
        },
        {
          dispatchTargetHandle: dshChatHandle,
          sessionId: `dsh-${lease.siteId}-${lease.userId}`,
          projectId: gitProjectId,
          title: 'DeepSeek 原生对话',
          channel: 'native-chat',
          providerId: 'dsh',
          providerDisplayName: 'DeepSeek Harness',
          billingSource: makeBillingInfo('customer-own-deepseek', lease.siteId),
          effectivePermissionCeiling: 'ask',
          askModeVerifiedForWriteAndMcp: false,
          busyState: 'idle',
          accountOwner: owner,
          supportsMcpInjection: true,
        },
      ],
    })

    projects.set(folderProjectId, {
      projectId: folderProjectId,
      projectName: '普通文档目录（非 Git）',
      kind: 'folder',
      groupId: `grp-${lease.siteId}`,
      groupName: '星芒工作区',
      collapsed: false,
      watcherHealth: 'healthy',
      ownerSlot: slot,
      sessions: [
        {
          dispatchTargetHandle: `structured-agent-session-folder-${lease.siteId}-${lease.userId}`,
          sessionId: `folder-${lease.siteId}-${lease.userId}`,
          projectId: folderProjectId,
          title: '目录主会话（Codex）',
          channel: 'native-chat',
          providerId: 'codex',
          providerDisplayName: 'Codex',
          billingSource: makeBillingInfo('xingmang-account', lease.siteId),
          effectivePermissionCeiling: 'ask',
          askModeVerifiedForWriteAndMcp: true,
          busyState: 'idle',
          accountOwner: owner,
          supportsMcpInjection: true,
        },
      ],
    })
  }

  function requireAuth(): UiAccountLease | null {
    const lease = reader.getLease()
    if (lease) ensureSeeded(lease)
    return lease
  }

  function unauthErr(): UiResult<never, OrchestrationErrorCode> {
    return uiErr('UNAUTHENTICATED', '请先登录星芒账号后使用项目派活功能。', { actionHint: 'sign-in' })
  }

  function resolveOwnedProject(projectId: string, lease: UiAccountLease): InternalProjectState | null {
    const proj = projects.get(projectId)
    if (!proj || proj.ownerSlot !== currentSlot(lease)) return null
    return proj
  }

  function resolveOwnedRun(runId: string, lease: UiAccountLease): InternalRunState | null {
    const run = runs.get(runId)
    if (!run) return null
    if (run.summary.owner.siteId !== lease.siteId || run.summary.owner.userId !== lease.userId) return null
    return run
  }

  function installStatusFor(providerId: string, channel: OrchestrationSessionChannel): OrchestrationInstallPrecheck {
    const displayName = PROVIDER_DISPLAY_NAMES[providerId] ?? providerId
    const override = providerInstallOverrides.get(`${providerId}:${channel}`) ?? providerInstallOverrides.get(providerId)
    if (override === 'not-installed') {
      return {
        providerId,
        providerDisplayName: displayName,
        channel,
        installStatus: 'not-installed',
        customerNotice: `${displayName} 尚未安装，确认清单前可前往安装或改选其他已装工具。`,
      }
    }
    if (override === 'community-uninstalled' || (providerId === 'dsh' && channel === 'embedded-terminal' && !override)) {
      return {
        providerId,
        providerDisplayName: displayName,
        channel,
        installStatus: 'community-uninstalled',
        customerNotice: `${displayName} 终端界面为社区作品，默认不安装，需确认后才安装且暂不开放单次参数注入。`,
      }
    }
    return {
      providerId,
      providerDisplayName: displayName,
      channel,
      installStatus: 'installed',
    }
  }

  function resolveSessionByHandle(
    handle: string,
    lease: UiAccountLease,
  ): { readonly project: InternalProjectState; readonly session: OrchestrationTargetSession } | null {
    for (const proj of projects.values()) {
      if (proj.ownerSlot !== currentSlot(lease)) continue
      const match = proj.sessions.find((s) => s.dispatchTargetHandle === handle)
      if (match) return { project: proj, session: match }
    }
    return null
  }

  function startRunnableTasks(run: InternalRunState, lease: UiAccountLease): readonly string[] {
    const started: string[] = []
    for (const worker of run.workers) {
      if (worker.status !== 'queued') continue
      const planItem = run.planItemsByTaskId.get(worker.taskId)
      if (!planItem) continue
      const depsOk = (planItem.dependsOnTaskIds ?? []).every((depId) => {
        const dep = run.workers.find((w) => w.taskId === depId)
        return dep && dep.status === 'completed' && !dep.writeLockHeld
      })
      if (!depsOk) continue

      const activeOverlap = run.workers.some((other) => {
        if (other.taskId === worker.taskId) return false
        if (!other.writeLockHeld && other.status !== 'running' && other.status !== 'reworking') return false
        const otherPlan = run.planItemsByTaskId.get(other.taskId)
        return otherPlan ? scopesOverlap(planItem.writeScope, otherPlan.writeScope) : false
      })
      if (activeOverlap) continue

      const proj = resolveOwnedProject(run.summary.projectId, lease)
      if (proj && proj.watcherHealth !== 'healthy' && planItem.writeScope.mode !== 'readonly') {
        const anyActiveWrite = run.workers.some((other) => {
          if (other.taskId === worker.taskId) return false
          const op = run.planItemsByTaskId.get(other.taskId)
          return (other.status === 'running' || other.status === 'reworking') && op?.writeScope.mode !== 'readonly'
        })
        if (anyActiveWrite) continue
      }

      if (planItem.providerId === 'dsh' && planItem.writeScope.mode !== 'readonly') {
        const anyOtherDshRunning = run.workers.some(
          (other) => other.taskId !== worker.taskId && (other.status === 'running' || other.status === 'reworking') && other.providerId === 'dsh',
        )
        if (anyOtherDshRunning) continue
      }

      const idx = run.workers.indexOf(worker)
      run.workers[idx] = {
        ...worker,
        status: 'running',
        writeLockHeld: planItem.writeScope.mode !== 'readonly',
        waitingForLabel: null,
      }
      started.push(worker.taskId)
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: run.summary.runId,
        worker: run.workers[idx]!,
      })
    }
    return started
  }

  const service: OrchestrationDomainService = {
    async listProjects(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const slot = currentSlot(lease)!
      const includeCollapsed = input?.includeCollapsed ?? true
      const out: OrchestrationProjectSummary[] = []
      for (const proj of projects.values()) {
        if (proj.ownerSlot !== slot) continue
        if (!includeCollapsed && proj.collapsed) continue
        const activeRunIds = [...runs.values()]
          .filter((r) => r.summary.projectId === proj.projectId && r.summary.owner.userId === lease.userId && r.summary.owner.siteId === lease.siteId)
          .map((r) => r.summary.runId)
        out.push({
          projectId: proj.projectId,
          projectName: proj.projectName,
          kind: proj.kind,
          groupId: proj.groupId,
          groupName: proj.groupName,
          collapsed: proj.collapsed,
          supportsGitWorktrees: proj.kind === 'git',
          watcherHealth: proj.watcherHealth,
          sessions: proj.sessions.map((s) => ({
            ...s,
            askModeVerifiedForWriteAndMcp: providerAskVerified.get(s.providerId) ?? false,
          })),
          activeRunIds,
        })
      }
      return uiOk(out)
    },

    async getRunDetail(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活任务记录。')
      return uiOk(toRunDetail(run))
    },

    async submitTaskPlan(input: OrchestrationSubmitTaskPlanInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const proj = resolveOwnedProject(input.projectId, lease)
      if (!proj) return uiErr('PROJECT_NOT_FOUND', '未找到对应的项目工作区。')
      if (!Array.isArray(input.items) || input.items.length === 0) {
        return uiErr('PLAN_MISSING_REQUIRED_FIELDS', '请先列出至少一项明确目标、要求和文件范围的任务。')
      }

      for (const item of input.items) {
        if (!item.taskId.trim() || !item.title.trim() || !item.goal.trim() || !item.requirements.trim()) {
          return uiErr('PLAN_MISSING_REQUIRED_FIELDS', `任务「${item.title || item.taskId || '未命名'}」缺少目标或验收要求，请补全后再提交。`)
        }
        if (item.writeScope.mode === 'targeted' && item.writeScope.targetFiles.length === 0) {
          return uiErr('PLAN_MISSING_REQUIRED_FIELDS', `任务「${item.title}」未列出目标文件，无法确认改动范围。`)
        }
        for (const f of item.writeScope.targetFiles) {
          if (isOutsideProjectScope(f)) {
            return uiErr('OUTSIDE_PROJECT_SCOPE', `任务「${item.title}」涉及当前项目以外的位置，已被拦截。`)
          }
        }
        if (item.targetSessionHandle) {
          if (EXTERNAL_DESKTOP_PREFIXES.some((prefix) => item.targetSessionHandle!.startsWith(prefix))) {
            return uiErr('CHANNEL_UNSUPPORTED', '外部独立桌面端无法接收派活与传话，请改选星芒内的对话或终端。')
          }
        }
      }

      const runId = input.runId ?? nextId('run')
      const planId = nextId('plan')
      const receiptId = nextId('rcpt')
      const coordMatch = resolveSessionByHandle(input.coordinatorSessionHandle, lease)
      const coordinatorSessionId = coordMatch?.session.sessionId ?? input.coordinatorSessionHandle

      const analyses: OrchestrationTaskPlanItemAnalysis[] = input.items.map((item, idx) => {
        const channel: OrchestrationSessionChannel = item.preferredChannel ?? 'native-chat'
        const precheck = installStatusFor(item.providerId, channel)
        const billingKind: OrchestrationBillingSourceKind = item.billingSourceKind ?? 'xingmang-account'
        const billingSource = makeBillingInfo(billingKind, lease.siteId)
        const reasons: OrchestrationForcedSerialReason[] = []
        let waitingForDescription: string | null = null

        if (item.dependsOnTaskIds && item.dependsOnTaskIds.length > 0) {
          reasons.push('explicit-dependency')
          waitingForDescription = `等待前置任务（${item.dependsOnTaskIds.join('、')}）完成后开始`
        }
        if (item.writeScope.targetFiles.some((f: string) => hitsIgnoredDirectory(f))) {
          reasons.push('ignored-directory')
          waitingForDescription = waitingForDescription ?? '涉及监控忽略目录内文件，按顺序依次执行'
        }
        if (proj.watcherHealth !== 'healthy' && item.writeScope.mode !== 'readonly') {
          reasons.push('watcher-degraded')
          waitingForDescription = waitingForDescription ?? '实时监控暂不可用或处于降级状态，写任务已改为依次执行'
        }
        if (item.providerId === 'dsh' && item.writeScope.mode !== 'readonly') {
          reasons.push('provider-serial-only')
          waitingForDescription = waitingForDescription ?? 'DeepSeek 当前同目录写入默认依次排队执行'
        }

        const overlappingEarlier = input.items.slice(0, idx).find((prev) => scopesOverlap(prev.writeScope, item.writeScope))
        if (overlappingEarlier) {
          reasons.push('file-overlap')
          waitingForDescription = `等待 #${overlappingEarlier.taskId}（${overlappingEarlier.title}）完成并确认后开始`
        }

        let namedLabel: string | null = null
        if (item.targetSessionHandle) {
          const resolved = resolveSessionByHandle(item.targetSessionHandle, lease)
          if (resolved) {
            namedLabel = `已关联本项目已有对话（${resolved.session.title}）`
            if (resolved.session.busyState === 'busy') {
              reasons.push('named-session-occupied')
              waitingForDescription = `等待点名会话「${resolved.session.title}」空闲后开始`
            }
          }
        }

        const askVerified = providerAskVerified.get(item.providerId) ?? false
        const askPermissionBlockedReason =
          !askVerified && item.writeScope.mode !== 'readonly'
            ? `${PROVIDER_DISPLAY_NAMES[item.providerId] ?? item.providerId} 尚未实证普通写入与用户工具必先询问，暂不能接要求每次询问的写任务。`
            : null

        return {
          ...item,
          installPrecheck: precheck,
          billingSource,
          executionMode: reasons.length > 0 ? 'serial' : 'parallel',
          forcedSerialReasons: reasons,
          waitingForDescription,
          namedExistingSessionLabel: namedLabel,
          effectivePermissionCeiling: 'ask',
          askPermissionBlockedReason,
        }
      })

      const receipt: OrchestrationHostReceipt = {
        receiptId,
        runId,
        taskId: planId,
        dispatchId: planId,
        round: 1,
        coordinatorSessionId,
        expectedActions: ['approve'],
        consumed: false,
      }

      const worktreesEnabled = proj.kind === 'git' && Boolean(input.enableGitWorktrees)
      const now = nowIso()

      const runState: InternalRunState = runs.get(runId) ?? {
        summary: {
          runId,
          projectId: proj.projectId,
          owner: { siteId: lease.siteId, userId: lease.userId },
          coordinatorSessionId,
          coordinatorSessionHandle: input.coordinatorSessionHandle,
          title: analyses[0]?.title ?? '主会话派活',
          status: 'awaiting-plan-confirm',
          runningWorkerCount: 0,
          awaitingCustomerCount: 1,
          abnormalWorkerCount: 0,
          expanded: true,
          coordinatorApprovalsEnabled: false,
          automaticAccountSwitching: false,
          createdAt: now,
          updatedAt: now,
        },
        coordinatorSelfBusy: false,
        coordinatorSelfReminderCount: 0,
        coordinatorSelfNeedsCustomerPrompt: false,
        lastDecisionNotice: null,
        latestPlan: null,
        workers: [],
        planItemsByTaskId: new Map(),
        receipts: new Map(),
        fileChanges: [],
        messages: [],
        seenReportKeys: new Set(),
      }

      runState.latestPlan = {
        planId,
        runId,
        coordinatorSessionHandle: input.coordinatorSessionHandle,
        receiptId,
        worktreesEnabled,
        items: analyses,
      }
      runState.receipts.set(receiptId, receipt)
      runState.summary = { ...runState.summary, status: 'awaiting-plan-confirm' }
      runs.set(runId, runState)

      emit({
        type: 'run-updated',
        sessionRevision: reader.getSessionRevision(),
        run: toRunDetail(runState),
      })

      return uiOk<OrchestrationSubmitTaskPlanResult>({
        planId,
        runId,
        projectId: proj.projectId,
        stopReason: 'plan-confirmation',
        requiresCustomerConfirm: true,
        worktreesEnabled,
        items: analyses,
        pendingReceipt: receipt,
        createdAt: now,
      })
    },

    async confirmTaskPlan(input: OrchestrationConfirmTaskPlanInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run || !run.latestPlan || run.latestPlan.planId !== input.planId) {
        return uiErr('RUN_NOT_FOUND', '未找到待确认的任务清单。')
      }
      if (preflightChangedRuns.has(input.runId)) {
        return uiErr('PREFLIGHT_CONTEXT_CHANGED', '账号、工作区、计费来源或权限状态已变化，已停止本次派活并保留原会话。')
      }
      const receipt = run.receipts.get(input.receiptId)
      if (!receipt || receipt.consumed || receipt.taskId !== input.planId) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '任务清单确认回执无效或已过期，请刷新清单。')
      }

      if (!input.confirmed) {
        run.receipts.set(receipt.receiptId, { ...receipt, consumed: true })
        run.workers = []
        run.summary = { ...run.summary, status: 'stopped' }
        run.lastDecisionNotice = '客户已取消本次派活，未创建任何子会话。'
        const detail = toRunDetail(run)
        emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: detail })
        return uiOk(detail)
      }

      let items = [...run.latestPlan.items]
      if (input.adjustments) {
        const nextItems: OrchestrationTaskPlanItemAnalysis[] = []
        for (const item of items) {
          const adj = input.adjustments.find((a) => a.taskId === item.taskId)
          if (adj?.removeTask) continue
          const updatedProvider = adj?.providerId ?? item.providerId
          const updatedChannel: OrchestrationSessionChannel = item.preferredChannel ?? 'native-chat'
          const precheck = installStatusFor(updatedProvider, updatedChannel)
          const updatedScope =
            adj?.onlyListedFiles !== undefined
              ? { ...item.writeScope, onlyListedFiles: adj.onlyListedFiles }
              : item.writeScope
          nextItems.push({
            ...item,
            providerId: updatedProvider,
            requirements: adj?.requirements ?? item.requirements,
            targetSessionHandle:
              adj?.targetSessionHandle === null ? undefined : (adj?.targetSessionHandle ?? item.targetSessionHandle),
            writeScope: updatedScope,
            installPrecheck: precheck,
          })
        }
        items = nextItems
      }

      for (const item of items) {
        if (item.installPrecheck.installStatus === 'not-installed') {
          return uiErr('TOOL_NOT_INSTALLED', `${item.installPrecheck.providerDisplayName} 尚未安装，请先安装或调整清单。`, {
            actionHint: 'install-tool',
          })
        }
        if (item.targetSessionHandle) {
          const resolved = resolveSessionByHandle(item.targetSessionHandle, lease)
          if (!resolved) {
            return uiErr('SESSION_NOT_FOUND', `未找到指定会话 ${item.targetSessionHandle}。`)
          }
          if (!resolved.session.supportsMcpInjection) {
            return uiErr(
              'CHANNEL_UNSUPPORTED',
              resolved.session.mcpUnavailableReason ?? '该终端通道无法注入星芒编排工具且未放开原生对话替代，已拦截本次派活。',
            )
          }
        }
      }

      run.receipts.set(receipt.receiptId, { ...receipt, consumed: true })

      run.planItemsByTaskId.clear()
      run.workers = items.map((item) => {
        run.planItemsByTaskId.set(item.taskId, item)
        const namedExisting = Boolean(item.targetSessionHandle)
        const handle =
          item.targetSessionHandle ?? `structured-agent-session-worker-${item.providerId}-${item.taskId}`
        return {
          taskId: item.taskId,
          dispatchId: nextId('dsp'),
          title: item.title,
          ownerRole: item.ownerRole,
          providerId: item.providerId,
          providerDisplayName: PROVIDER_DISPLAY_NAMES[item.providerId] ?? item.providerId,
          billingSource: item.billingSource,
          channel: item.preferredChannel ?? 'native-chat',
          permissionCeiling: 'ask',
          targetSessionHandle: handle,
          namedExistingSession: namedExisting,
          namedSessionBadge: namedExisting ? '已关联本项目已有对话' : null,
          status: 'queued',
          currentRound: 1,
          reworkCount: 0,
          writeLockHeld: false,
          waitingForLabel: item.waitingForDescription,
          elapsedMs: 0,
          autoCloseState: namedExisting ? 'not-applicable-named-session' : 'active-countdown',
          autoCloseRemainingMs: namedExisting ? null : 120_000,
          retainedReason: namedExisting ? 'named-session' : null,
          formalReportReceived: false,
          informalFallbackReport: false,
          reportSummary: null,
          unconfirmedReportHold: false,
          claudeModelFallback: null,
          pendingQuestion: null,
          pendingReopenConfirm: null,
          extraUnlistedFiles: [],
        }
      })

      run.summary = { ...run.summary, status: 'running' }
      startRunnableTasks(run, lease)
      const detail = toRunDetail(run)
      emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: detail })
      return uiOk(detail)
    },

    async queryProgress(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活任务记录。')
      const activeLocks = run.workers
        .filter((w) => w.writeLockHeld)
        .map((w) => {
          const plan = run.planItemsByTaskId.get(w.taskId)
          return {
            taskId: w.taskId,
            targetFiles: plan ? [...plan.writeScope.targetFiles] : [],
            elapsedMs: w.elapsedMs,
          }
        })
      return uiOk<OrchestrationProgressSnapshot>({
        runId: run.summary.runId,
        status: run.summary.status,
        tasks: run.workers.map((w) => ({ ...w })),
        activeLocks,
        unlistedProjectFileEdits: run.fileChanges.filter((fc) => fc.unlistedInPlan),
        externalEdits: run.fileChanges.filter((fc) => fc.attribution === 'external-unknown'),
        coordinatorSelfReminderCount: run.coordinatorSelfReminderCount,
        coordinatorSelfNeedsCustomerPrompt: run.coordinatorSelfNeedsCustomerPrompt,
        snapshotAt: nowIso(),
      })
    },

    async handleSubtaskDecision(input: OrchestrationHandleSubtaskDecisionInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活任务。')

      if (input.action === 'grant-permission' && input.decisionSource === 'coordinator-tool') {
        return uiErr('COORDINATOR_APPROVAL_FORBIDDEN', '子任务权限只能由客户本人批准，主会话绝不能代同意。')
      }

      const receipt = run.receipts.get(input.receiptId)
      if (
        !receipt ||
        receipt.consumed ||
        receipt.runId !== input.runId ||
        receipt.taskId !== input.taskId ||
        receipt.dispatchId !== input.dispatchId ||
        receipt.round !== input.round ||
        receipt.coordinatorSessionId !== input.coordinatorSessionId ||
        (input.action === 'reply-question' && receipt.questionId !== input.questionId) ||
        !receipt.expectedActions.includes(input.action)
      ) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '该审批或验收回执无效、已使用或与当前等待项不匹配，写锁保持锁定。')
      }

      const workerIdx = run.workers.findIndex((w) => w.taskId === input.taskId)
      if (workerIdx < 0) return uiErr('TASK_NOT_FOUND', '未找到对应的任务行。')
      const worker = run.workers[workerIdx]!
      const planItem = run.planItemsByTaskId.get(worker.taskId)

      if (input.action === 'complete-coordinator-self' || (input.action === 'approve' && worker.ownerRole === 'coordinator-self')) {
        if (worker.ownerRole !== 'coordinator-self') {
          return uiErr('INVALID_INPUT', '该动作仅适用于主会话自己的自改行。')
        }
        if (run.coordinatorSelfBusy) {
          return uiErr('COORDINATOR_SELF_ROW_BUSY', '主会话仍有未完成的写入或命令正在执行，暂不能结束该行并放行下游。')
        }
        if (planItem && !planItem.writeScope.onlyListedFiles && worker.extraUnlistedFiles.length > 0 && !input.extraFilesReason?.trim()) {
          return uiErr('EXTRA_FILES_REASON_REQUIRED', '改了清单以外的空闲文件，结束前必须写明多改原因。')
        }
      } else if (input.action === 'approve') {
        if (worker.unconfirmedReportHold && input.decisionSource === 'coordinator-tool') {
          return uiErr('RECEIPT_INVALID_OR_EXPIRED', '正式交回尚在核对保留状态，不能自动放行下游或重跑。')
        }
        if (planItem && !planItem.writeScope.onlyListedFiles && worker.extraUnlistedFiles.length > 0 && !input.extraFilesReason?.trim()) {
          return uiErr('EXTRA_FILES_REASON_REQUIRED', '子任务改动了清单外空闲文件，验收通过时必须附带理由说明。')
        }
      } else if (input.action === 'rework') {
        if (!input.reason?.trim()) {
          return uiErr('INVALID_INPUT', '退回重做必须写明具体修改要求。')
        }
        if (input.decisionSource === 'coordinator-tool' && worker.reworkCount >= ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS) {
          run.workers[workerIdx] = { ...worker, status: 'awaiting-customer' }
          emit({
            type: 'customer-attention-required',
            sessionRevision: reader.getSessionRevision(),
            runId: run.summary.runId,
            taskId: worker.taskId,
            stopReason: 'rework-limit-reached',
            customerMessage: '连续 2 次未通过，等你决定继续重做或人工接管。',
          })
          return uiErr('REWORK_LIMIT_REACHED', '同一子任务自动退回已达 2 次上限，请由客户决定后续操作。')
        }
      } else if (input.action === 'reply-question') {
        if (!input.replyText?.trim()) {
          return uiErr('INVALID_INPUT', '答复提问必须提供明确的答复文本。')
        }
      }

      run.receipts.set(receipt.receiptId, { ...receipt, consumed: true })
      const actorLabel = input.decisionSource === 'coordinator-tool' ? '主会话' : '客户'

      if (input.action === 'reply-question') {
        run.workers[workerIdx] = {
          ...worker,
          status: 'running',
          pendingQuestion: null,
        }
        run.lastDecisionNotice = `已由${actorLabel}答复 #${worker.taskId} 提问：${input.replyText!.trim()}`
        const detail = toRunDetail(run)
        emit({ type: 'worker-updated', sessionRevision: reader.getSessionRevision(), runId: run.summary.runId, worker: run.workers[workerIdx]! })
        return uiOk<OrchestrationHandleSubtaskDecisionResult>({
          accepted: true,
          runId: run.summary.runId,
          taskId: worker.taskId,
          dispatchId: worker.dispatchId,
          action: input.action,
          decidedByLabel: actorLabel,
          writeLockReleased: false,
          startedNextTaskIds: [],
          reworkCount: worker.reworkCount,
          reworkLimitReached: false,
          run: detail,
        })
      }

      if (input.action === 'rework') {
        const nextRework = worker.reworkCount + 1
        run.workers[workerIdx] = {
          ...worker,
          status: 'reworking',
          reworkCount: nextRework,
          currentRound: worker.currentRound + 1,
          formalReportReceived: false,
          informalFallbackReport: false,
        }
        run.lastDecisionNotice = `第 ${nextRework}/2 轮退回原会话重做（${actorLabel}）：${input.reason!.trim()}`
        const detail = toRunDetail(run)
        emit({ type: 'worker-updated', sessionRevision: reader.getSessionRevision(), runId: run.summary.runId, worker: run.workers[workerIdx]! })
        return uiOk<OrchestrationHandleSubtaskDecisionResult>({
          accepted: true,
          runId: run.summary.runId,
          taskId: worker.taskId,
          dispatchId: worker.dispatchId,
          action: input.action,
          decidedByLabel: actorLabel,
          writeLockReleased: false,
          startedNextTaskIds: [],
          reworkCount: nextRework,
          reworkLimitReached: nextRework >= ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS,
          run: detail,
        })
      }

      // 验收通过或结束主会话自改行：释放写锁并由宿主推进下游任务
      run.workers[workerIdx] = {
        ...worker,
        status: 'completed',
        writeLockHeld: false,
        unconfirmedReportHold: false,
      }
      run.coordinatorSelfReminderCount = 0
      run.coordinatorSelfNeedsCustomerPrompt = false
      run.lastDecisionNotice = `已由${actorLabel}验收通过 #${worker.taskId}${input.reason ? ` · ${input.reason}` : ''}`
      const startedNext = startRunnableTasks(run, lease)
      if (run.workers.every((w) => w.status === 'completed')) {
        run.summary = { ...run.summary, status: 'completed' }
      }
      const detail = toRunDetail(run)
      emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: detail })
      return uiOk<OrchestrationHandleSubtaskDecisionResult>({
        accepted: true,
        runId: run.summary.runId,
        taskId: worker.taskId,
        dispatchId: worker.dispatchId,
        action: input.action,
        decidedByLabel: actorLabel,
        writeLockReleased: true,
        startedNextTaskIds: startedNext,
        reworkCount: worker.reworkCount,
        reworkLimitReached: false,
        run: detail,
      })
    },

    async sendMessageToSession(input: OrchestrationSendMessageInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!input.text.trim()) return uiErr('INVALID_INPUT', '传话内容不能为空。')
      if (EXTERNAL_DESKTOP_PREFIXES.some((prefix) => input.recipientHandle.startsWith(prefix))) {
        return uiErr('CHANNEL_UNSUPPORTED', '外部独立桌面端无法接收传话。')
      }
      const resolved = resolveSessionByHandle(input.recipientHandle, lease)
      let channel: OrchestrationSessionChannel = resolved?.session.channel ?? 'native-chat'
      if (!resolved && input.runId) {
        const run = resolveOwnedRun(input.runId, lease)
        const matchedWorker = run?.workers.find((w) => w.targetSessionHandle === input.recipientHandle)
        if (!matchedWorker) return uiErr('SESSION_NOT_FOUND', '未找到目标会话，传话未发出。')
        channel = matchedWorker.channel
      } else if (!resolved) {
        return uiErr('SESSION_NOT_FOUND', '未找到目标会话，传话未发出。')
      }

      const now = nowIso()
      const msg: OrchestrationMessageRecord = {
        messageId: nextId('msg'),
        runId: input.runId ?? null,
        taskId: input.taskId ?? null,
        recipientHandle: input.recipientHandle,
        recipientChannel: channel,
        state: 'dispatched',
        holdReason: null,
        deliveredWholeConfirmed: false,
        replyText: null,
        customerReason: null,
        createdAt: now,
        updatedAt: now,
      }
      standaloneMessages.set(`${msg.messageId}:${msg.recipientHandle}`, msg)
      if (input.runId) {
        const run = resolveOwnedRun(input.runId, lease)
        if (run) run.messages.push(msg)
      }
      emit({ type: 'message-status-changed', sessionRevision: reader.getSessionRevision(), message: msg })
      return uiOk(msg)
    },

    async getMessageStatus(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const msg = standaloneMessages.get(`${input.messageId}:${input.recipientHandle}`)
      if (!msg) return uiErr('MESSAGE_NOT_FOUND', '未找到该条消息对指定收件方的投递状态。')
      return uiOk({ ...msg })
    },

    async keepWorkerOpen(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活记录。')
      const idx = run.workers.findIndex((w) => w.taskId === input.taskId)
      if (idx < 0) return uiErr('TASK_NOT_FOUND', '未找到对应的子会话任务。')
      const worker = run.workers[idx]!
      if (worker.namedExistingSession) {
        return uiOk<OrchestrationKeepWorkerOpenResult>({
          runId: input.runId,
          taskId: input.taskId,
          autoCloseState: 'not-applicable-named-session',
          retainedReason: 'named-session',
        })
      }
      const next: OrchestrationWorkerNode = input.keepOpen
        ? { ...worker, autoCloseState: 'retained', autoCloseRemainingMs: null, retainedReason: 'customer-kept' }
        : { ...worker, autoCloseState: 'active-countdown', autoCloseRemainingMs: 120_000, retainedReason: null }
      run.workers[idx] = next
      emit({ type: 'worker-updated', sessionRevision: reader.getSessionRevision(), runId: input.runId, worker: next })
      return uiOk<OrchestrationKeepWorkerOpenResult>({
        runId: input.runId,
        taskId: input.taskId,
        autoCloseState: next.autoCloseState,
        retainedReason: next.retainedReason,
      })
    },

    async interveneInWorker(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!input.message.trim()) return uiErr('INVALID_INPUT', '插话内容不能为空。')
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活记录。')
      const idx = run.workers.findIndex((w) => w.taskId === input.taskId)
      if (idx < 0) return uiErr('TASK_NOT_FOUND', '未找到对应的子会话任务。')
      const worker = run.workers[idx]!
      const next: OrchestrationWorkerNode = worker.namedExistingSession
        ? worker
        : { ...worker, autoCloseState: 'retained', autoCloseRemainingMs: null, retainedReason: 'customer-intervened' }
      run.workers[idx] = next
      emit({ type: 'worker-updated', sessionRevision: reader.getSessionRevision(), runId: input.runId, worker: next })
      return uiOk<OrchestrationInterveneResult>({
        runId: input.runId,
        taskId: input.taskId,
        accepted: true,
        autoRetained: !worker.namedExistingSession,
        retainedReason: next.retainedReason,
      })
    },

    async stopRunOrWorker(input: OrchestrationStopInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活任务。')

      const stoppedTaskIds: string[] = []
      const unconfirmedTaskIds: string[] = []
      let originalConversationPreserved = false
      let coordinatorNotified = false

      if (input.taskId) {
        const idx = run.workers.findIndex((w) => w.taskId === input.taskId)
        if (idx < 0) return uiErr('TASK_NOT_FOUND', '未找到要停止的子任务。')
        const worker = run.workers[idx]!
        if (worker.status === 'stopping-unconfirmed') {
          unconfirmedTaskIds.push(worker.taskId)
        } else {
          run.workers[idx] = { ...worker, status: 'stopped-by-customer', writeLockHeld: false }
          stoppedTaskIds.push(worker.taskId)
          if (worker.namedExistingSession || input.stopDispatchOnlyForBorrowedSession) {
            originalConversationPreserved = true
          }
          coordinatorNotified = true
          run.lastDecisionNotice = `#${worker.taskId} 子任务已由客户手动停止（保留已有改动/输出）`
        }
      } else {
        if (input.includeActiveWorkers) {
          for (let i = 0; i < run.workers.length; i += 1) {
            const w = run.workers[i]!
            if (w.status === 'stopping-unconfirmed') {
              unconfirmedTaskIds.push(w.taskId)
            } else if (w.status === 'running' || w.status === 'reworking' || w.status === 'queued' || w.status === 'awaiting-customer') {
              run.workers[i] = { ...w, status: 'stopped-by-customer', writeLockHeld: false }
              stoppedTaskIds.push(w.taskId)
              if (w.namedExistingSession || input.stopDispatchOnlyForBorrowedSession) {
                originalConversationPreserved = true
              }
            }
          }
        }
        run.summary = {
          ...run.summary,
          status: unconfirmedTaskIds.length > 0 ? 'running' : 'stopped',
        }
      }

      const allConfirmed = unconfirmedTaskIds.length === 0
      const customerStatusNotice = allConfirmed
        ? coordinatorNotified
          ? run.lastDecisionNotice ?? '已停止指定子任务并通知主会话，原有对话与文件改动已保留。'
          : '已确认停止相关任务，已改动文件与对话记录全部保留。'
        : `仍有 ${unconfirmedTaskIds.length} 项子任务处于停清待确认状态，尚未全部停止。`

      const detail = toRunDetail(run)
      emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: detail })
      return uiOk<OrchestrationStopResult>({
        runId: run.summary.runId,
        stoppedTaskIds,
        unconfirmedTaskIds,
        allWorkersConfirmedStopped: allConfirmed,
        originalConversationPreserved,
        coordinatorNotifiedOfWorkerStop: coordinatorNotified,
        customerStatusNotice,
        run: detail,
      })
    },

    async confirmFreshReopen(input: OrchestrationConfirmFreshReopenInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活记录。')
      const idx = run.workers.findIndex((w) => w.taskId === input.taskId)
      if (idx < 0) return uiErr('TASK_NOT_FOUND', '未找到对应的子任务。')
      const worker = run.workers[idx]!
      if (!worker.pendingReopenConfirm || worker.pendingReopenConfirm.dispatchId !== input.dispatchId) {
        return uiErr('INVALID_INPUT', '当前没有等待确认的重开新会话请求。')
      }

      if (!input.confirmed) {
        run.workers[idx] = { ...worker, pendingReopenConfirm: null, status: 'stopped-by-customer' }
        const detail = toRunDetail(run)
        return uiOk<OrchestrationConfirmFreshReopenResult>({
          runId: input.runId,
          taskId: input.taskId,
          dispatchId: input.dispatchId,
          startedNewSession: false,
          preservedOriginalHistory: true,
          labeledAsOriginalConversation: false,
          customerNotice: '已取消新开会话，原会话记录完整保留。',
          run: detail,
        })
      }

      run.workers[idx] = {
        ...worker,
        pendingReopenConfirm: null,
        status: 'reworking',
        reworkCount: worker.reworkCount + 1,
      }
      const detail = toRunDetail(run)
      emit({ type: 'worker-updated', sessionRevision: reader.getSessionRevision(), runId: input.runId, worker: run.workers[idx]! })
      return uiOk<OrchestrationConfirmFreshReopenResult>({
        runId: input.runId,
        taskId: input.taskId,
        dispatchId: input.dispatchId,
        startedNewSession: true,
        preservedOriginalHistory: true,
        labeledAsOriginalConversation: false,
        customerNotice: '已带上摘要与上次汇报为您新开会话（非原对话），并延续原任务关联。',
        run: detail,
      })
    },

    async computeSplitLayout(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      return uiOk(buildSplitLayoutInternal(input))
    },

    async classifyInterruption(input: OrchestrationClassifyInterruptionInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const hasFunds = reader.hasAvailableFunds ? reader.hasAvailableFunds() : true
      const ownDeepSeek = reader.isOwnDeepSeekCredentialConfigured ? reader.isOwnDeepSeekCredentialConfigured(lease) : false

      const nonXingmangCandidates: OrchestrationSwitchCandidate[] = [
        {
          providerId: 'claude',
          displayName: 'Claude Code',
          channel: 'embedded-terminal',
          billingSource: makeBillingInfo('official-account', lease.siteId),
          sourceChangedNotice: '将改走你的官方账号（不扣星芒余额）',
        },
      ]
      if (ownDeepSeek) {
        nonXingmangCandidates.push({
          providerId: 'dsh',
          displayName: 'DeepSeek Harness',
          channel: 'native-chat',
          billingSource: makeBillingInfo('customer-own-deepseek', lease.siteId),
          sourceChangedNotice: '将改走你的 DeepSeek 凭据（不扣星芒余额）',
        })
      }

      const xingmangCandidatesPool: readonly OrchestrationSwitchCandidate[] = [
        {
          providerId: 'claude',
          displayName: 'Claude Code',
          channel: 'native-chat',
          billingSource: makeBillingInfo('xingmang-account', lease.siteId),
          sourceChangedNotice: null,
        },
        {
          providerId: 'codex',
          displayName: 'Codex',
          channel: 'native-chat',
          billingSource: makeBillingInfo('xingmang-account', lease.siteId),
          sourceChangedNotice: null,
        },
        ...nonXingmangCandidates,
      ]
      const xingmangSwitchCandidates: OrchestrationSwitchCandidate[] = hasFunds
        ? xingmangCandidatesPool.filter((c) => c.providerId !== input.currentProviderId)
        : nonXingmangCandidates.filter((c) => c.providerId !== input.currentProviderId)

      const providerLabel = PROVIDER_DISPLAY_NAMES[input.currentProviderId] ?? input.currentProviderId

      if (input.category === 'local-network-offline') {
        return uiOk<OrchestrationInterruptionGuidance>({
          kind: 'local-network-offline',
          providerId: input.currentProviderId,
          customerMessage: '当前电脑网络连接已断开，恢复联网后可继续。',
          lastStepState: 'unconfirmed-no-auto-retry',
          lastStepNotice: '最后一步状态未确认，不会自动重复执行或重复提交。',
          allowRetry: true,
          allowTopup: false,
          allowSwitchProvider: false,
          switchCandidates: [],
          autoSwitched: false,
        })
      }

      if (input.category === 'insufficient-balance') {
        const isXingmang = input.currentBillingSourceKind === 'xingmang-account'
        const filtered = isXingmang ? nonXingmangCandidates.filter((c) => c.providerId !== input.currentProviderId) : xingmangSwitchCandidates
        return uiOk<OrchestrationInterruptionGuidance>({
          kind: 'insufficient-balance',
          providerId: input.currentProviderId,
          customerMessage: isXingmang
            ? `${providerLabel} 当前星芒账号可用额度不足，可充值后从停下处继续。`
            : `${providerLabel} 当前外部账号或自有凭据额度不足，请检查对应账号后重试，不扣星芒余额。`,
          lastStepState: 'confirmed',
          lastStepNotice: '已完成部分与历史对话已保留。',
          allowRetry: true,
          allowTopup: isXingmang,
          allowSwitchProvider: filtered.length > 0,
          switchCandidates: filtered,
          autoSwitched: false,
        })
      }

      if (input.category === 'unknown-error') {
        return uiOk<OrchestrationInterruptionGuidance>({
          kind: 'unknown-error',
          providerId: input.currentProviderId,
          customerMessage: `${providerLabel} 出错了：${input.detailSummary || '请查看当前排障摘要后重试或改选其他已装工具。'}`,
          lastStepState: 'unconfirmed-no-auto-retry',
          lastStepNotice: '最后一步状态未确认，不会自动重做。',
          allowRetry: true,
          allowTopup: false,
          allowSwitchProvider: xingmangSwitchCandidates.length > 0,
          switchCandidates: xingmangSwitchCandidates,
          autoSwitched: false,
        })
      }

      const reasonLabel =
        input.category === 'service-unreachable'
          ? `${providerLabel} 当前无法连上对应服务`
          : input.category === 'service-busy'
            ? `${providerLabel} 当前服务繁忙`
            : `${providerLabel} 当前没有可用账号`

      return uiOk<OrchestrationInterruptionGuidance>({
        kind: input.category,
        providerId: input.currentProviderId,
        customerMessage: `${reasonLabel}，可重试或手动改用其他已装 AI 接着做。`,
        lastStepState: 'unconfirmed-no-auto-retry',
        lastStepNotice: '最后一步状态未确认，不会自动补跑。',
        allowRetry: true,
        allowTopup: false,
        allowSwitchProvider: xingmangSwitchCandidates.length > 0,
        switchCandidates: xingmangSwitchCandidates,
        autoSwitched: false,
      })
    },

    async switchProviderContinue(input: OrchestrationProviderSwitchInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (!input.confirmedByCustomer) {
        return uiErr('CUSTOMER_CONFIRMATION_REQUIRED', '必须由客户亲自确认换一家 AI 接着做后才会发起切换。')
      }
      if (input.fromProviderId === input.toProviderId) {
        return uiErr('INVALID_INPUT', '请改选另一家不同的 AI 工具继续执行。')
      }

      const resolved = resolveSessionByHandle(input.sourceSessionHandle, lease)
      const channel: OrchestrationSessionChannel = resolved?.session.channel ?? 'native-chat'
      const { applied, downgraded } = clampPermissionCeiling(input.requestedPermissionMode, input.toProviderId)
      const continuationMode: OrchestrationProviderSwitchResult['continuationMode'] =
        channel === 'native-chat' ? 'same-conversation' : 'new-session-with-summary'
      const omittedEarly = (input.transcriptTotalChars ?? 0) > ORCHESTRATION_HANDOFF_BUDGETS.inlineTranscriptMaxChars
      const terminalSource: OrchestrationProviderSwitchResult['terminalContinuationSource'] =
        channel === 'native-chat' ? 'none' : input.terminalHasTranscript ? 'transcript-summary' : 'screen-scrollback-only'

      const droppedItems: string[] = [
        '原 AI 产生的所有思考与推理过程（已 100% 丢弃，不传给新 AI）',
        '进行中的终端进程环境、工具状态与未决交互按钮（仅保留只读记录）',
        '旧工具的专用模型选项与专属参数已各自重置',
      ]
      if (input.hadHistoricalImages) {
        droppedItems.push('历史图片及对方不支持的内容不会直接传给新 AI，请需要看图时再发送一次')
      }
      if (omittedEarly) {
        droppedItems.push('较早的部分历史对话超出摘要预算，已在上下文中标注省略')
      }

      const targetHandle =
        continuationMode === 'same-conversation'
          ? input.sourceSessionHandle
          : `embedded-terminal-${input.toProviderId}-continued-${++seq}`
      const toDisplayName = PROVIDER_DISPLAY_NAMES[input.toProviderId] ?? input.toProviderId

      return uiOk<OrchestrationProviderSwitchResult>({
        switched: true,
        sourceSessionHandle: input.sourceSessionHandle,
        targetSessionHandle: targetHandle,
        continuationMode,
        channel,
        permissionModeApplied: applied,
        permissionDowngraded: downgraded,
        billingSegment: {
          segmentIndex: 2,
          providerId: input.toProviderId,
          billingSource: makeBillingInfo(input.toBillingSourceKind, lease.siteId),
        },
        budgets: ORCHESTRATION_HANDOFF_BUDGETS,
        omittedEarlyHistory: omittedEarly,
        terminalContinuationSource: terminalSource,
        threeLayerDisclosure: {
          localHistorySummary: '原对话的本地历史记录与已修改文件全部保留，不会因切换而清空。',
          modelContextSummary:
            terminalSource === 'screen-scrollback-only'
              ? '已传给新 AI 有限的终端屏幕回卷文本与摘要，不承诺包含完整只读历史快照。'
              : omittedEarly
                ? '已按预算传给新 AI 目标、任务清单与近期摘录，较早的部分对话已省略。'
                : '已按预算传给新 AI 目标、任务清单与近期文字对话摘录。',
          remoteStateSummary: '已按新厂商冷启动并清理待用绑定；不对远端服务侧缓存状态作不可验证承诺。',
        },
        droppedItems,
        customerNotice:
          continuationMode === 'same-conversation'
            ? `已在当前对话内切换至 ${toDisplayName} 接着做${downgraded ? '（权限已按目标工具上限保守收紧）' : ''}。`
            : `将带上本段摘要为你新开一个 ${toDisplayName} 会话（非原对话）继续执行。`,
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
    resetStateForAccountSwitch(previousRevision: number) {
      for (const run of runs.values()) {
        for (const receipt of run.receipts.values()) {
          run.receipts.set(receipt.receiptId, { ...receipt, consumed: true })
        }
        run.workers = run.workers.map((w) =>
          w.status === 'running' || w.status === 'reworking' || w.status === 'queued' || w.status === 'awaiting-customer'
            ? { ...w, status: 'stopped-by-customer', writeLockHeld: false }
            : w,
        )
        run.summary = {
          ...run.summary,
          status: run.summary.status === 'completed' ? 'completed' : 'stopped',
          updatedAt: nowIso(),
        }
      }
      if (previousRevision >= 0) {
        preflightChangedRuns.clear()
      }
    },
    broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number) {
      if (reader.getSessionRevision() !== targetRevision) return
      emit({
        type: 'account-scope-reset',
        sessionRevision: targetRevision,
        lease,
      })
    },
    listRunsSnapshot() {
      const lease = reader.getLease()
      if (!lease) return []
      return [...runs.values()]
        .filter((r) => r.summary.owner.siteId === lease.siteId && r.summary.owner.userId === lease.userId)
        .map((r) => toRunDetail(r))
    },
    setWatcherHealth(projectId, health) {
      const proj = projects.get(projectId)
      if (proj) proj.watcherHealth = health
    },
    setProviderInstallStatus(providerId, status, channel) {
      const slot = channel ? `${providerId}:${channel}` : providerId
      providerInstallOverrides.set(slot, status)
    },
    setProviderAskVerified(providerId, verified) {
      providerAskVerified.set(providerId, verified)
    },
    setPreflightContextChanged(runId, changed) {
      if (changed) preflightChangedRuns.add(runId)
      else preflightChangedRuns.delete(runId)
    },
    setCoordinatorSelfBusy(runId, busy) {
      const run = runs.get(runId)
      if (run) run.coordinatorSelfBusy = busy
    },
    triggerCoordinatorSelfEndOfTurn(runId, taskId) {
      const run = runs.get(runId)
      if (!run) return false
      const worker = run.workers.find((w) => w.taskId === taskId && w.ownerRole === 'coordinator-self')
      if (!worker || worker.status === 'completed') return false
      if (run.coordinatorSelfReminderCount < ORCHESTRATION_MAX_COORDINATOR_SELF_REMINDERS) {
        run.coordinatorSelfReminderCount += 1
        return true
      }
      run.coordinatorSelfNeedsCustomerPrompt = true
      emit({
        type: 'customer-attention-required',
        sessionRevision: reader.getSessionRevision(),
        runId,
        taskId,
        stopReason: 'plan-confirmation',
        customerMessage: '主会话经 1 次提醒仍未结束自己的改动行，请决定是否继续。',
      })
      return true
    },
    simulateWorkerSubmitResult(runId, taskId, reportSummary, options) {
      const run = runs.get(runId)
      if (!run) return null
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return null
      const worker = run.workers[idx]!
      const reportId = options?.reportId ?? nextId('rep')
      const dedupSlot = `${worker.dispatchId}:${reportId}`
      if (run.seenReportKeys.has(dedupSlot)) {
        return null
      }
      run.seenReportKeys.add(dedupSlot)

      const isFormal = options?.formal ?? true
      const alreadyHadFallback = worker.informalFallbackReport
      if (options?.sameSecondRefusal) {
        run.workers[idx] = {
          ...worker,
          status: 'awaiting-customer',
          formalReportReceived: false,
          unconfirmedReportHold: true,
          reportSummary,
        }
        return null
      }

      if (isFormal && alreadyHadFallback) {
        run.workers[idx] = {
          ...worker,
          formalReportReceived: true,
          reportSummary,
        }
        return null
      }

      const rcpt: OrchestrationHostReceipt = {
        receiptId: nextId('rcpt'),
        runId,
        taskId,
        dispatchId: worker.dispatchId,
        round: worker.currentRound,
        coordinatorSessionId: run.summary.coordinatorSessionId,
        expectedActions: worker.ownerRole === 'coordinator-self' ? ['complete-coordinator-self', 'approve'] : ['approve', 'rework'],
        consumed: false,
      }
      run.receipts.set(rcpt.receiptId, rcpt)
      run.workers[idx] = {
        ...worker,
        status: 'awaiting-coordinator-review',
        formalReportReceived: isFormal,
        informalFallbackReport: !isFormal,
        reportSummary: isFormal ? reportSummary : `${reportSummary}（没有正式交回）`,
      }
      emit({ type: 'worker-updated', sessionRevision: reader.getSessionRevision(), runId, worker: run.workers[idx]! })
      return rcpt
    },
    simulateWorkerAskQuestion(runId, taskId, prompt, stopReason = null) {
      const run = runs.get(runId)
      if (!run) return null
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return null
      const worker = run.workers[idx]!
      const questionId = nextId('q')
      const rcpt: OrchestrationHostReceipt = {
        receiptId: nextId('rcpt'),
        runId,
        taskId,
        dispatchId: worker.dispatchId,
        round: worker.currentRound,
        coordinatorSessionId: run.summary.coordinatorSessionId,
        questionId,
        expectedActions: ['reply-question'],
        consumed: false,
      }
      run.receipts.set(rcpt.receiptId, rcpt)
      run.workers[idx] = {
        ...worker,
        status: stopReason ? 'awaiting-customer' : 'running',
        pendingQuestion: {
          questionId,
          dispatchId: worker.dispatchId,
          round: worker.currentRound,
          prompt,
          stopReason,
          createdAt: nowIso(),
        },
      }
      if (stopReason) {
        emit({
          type: 'customer-attention-required',
          sessionRevision: reader.getSessionRevision(),
          runId,
          taskId,
          stopReason,
          customerMessage: prompt,
        })
      }
      return rcpt
    },
    simulateFileChange(runId, input) {
      const run = runs.get(runId)
      if (!run) return null
      const normalized = normalizeRelativeFile(input.relativeFile)
      const inIgnored = hitsIgnoredDirectory(normalized)
      const workerIdx = input.taskId ? run.workers.findIndex((w) => w.taskId === input.taskId) : -1
      const planItem = input.taskId ? run.planItemsByTaskId.get(input.taskId) : undefined
      const listed = planItem
        ? planItem.writeScope.mode === 'project-wide' ||
          planItem.writeScope.targetFiles.some((f) => {
            const nf = normalizeRelativeFile(f)
            return normalized === nf || normalized.startsWith(`${nf}/`)
          })
        : false
      const unlistedInPlan = Boolean(planItem && !listed)

      const record: OrchestrationFileChangeRecord = {
        fileId: nextId('fc'),
        relativeFile: normalized,
        ownerTaskId: input.attribution === 'task-record' ? (input.taskId ?? null) : null,
        inIgnoredDir: inIgnored,
        unlistedInPlan,
        attribution: input.attribution,
        attributionNotice: input.attribution === 'external-unknown' ? ORCHESTRATION_EXTERNAL_EDIT_NOTICE : null,
        previousVersionStatus: inIgnored
          ? 'not-tracked-ignored-dir'
          : input.previousVersionLost
            ? 'lost'
            : 'preserved',
        previousVersionNotice: inIgnored
          ? '命中监控忽略目录，不能声明已保留前一版'
          : input.previousVersionLost
            ? ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE
            : null,
        customerReReadAfterExternalEdit: Boolean(input.customerReReadAfterExternalEdit),
        updatedAt: nowIso(),
      }
      run.fileChanges.push(record)

      if (workerIdx >= 0 && unlistedInPlan) {
        const w = run.workers[workerIdx]!
        const nextFiles = [...new Set([...w.extraUnlistedFiles, normalized])]
        if (planItem?.writeScope.onlyListedFiles) {
          run.workers[workerIdx] = {
            ...w,
            status: 'awaiting-customer',
            extraUnlistedFiles: nextFiles,
          }
          emit({
            type: 'customer-attention-required',
            sessionRevision: reader.getSessionRevision(),
            runId,
            taskId: w.taskId,
            stopReason: 'scope-violation-or-collision',
            customerMessage: `任务「${w.title}」已勾选只许改列出的文件，试图改动 ${normalized} 已拦停。`,
          })
        } else {
          run.workers[workerIdx] = { ...w, extraUnlistedFiles: nextFiles }
        }
      }

      if (input.attribution === 'external-unknown' && !input.customerReReadAfterExternalEdit && workerIdx >= 0) {
        const w = run.workers[workerIdx]!
        run.workers[workerIdx] = { ...w, status: 'awaiting-customer' }
        emit({
          type: 'customer-attention-required',
          sessionRevision: reader.getSessionRevision(),
          runId,
          taskId: w.taskId,
          stopReason: 'scope-violation-or-collision',
          customerMessage: `${ORCHESTRATION_EXTERNAL_EDIT_NOTICE}，已先暂停后写任务并保留两版。`,
        })
      }

      emit({ type: 'file-change-recorded', sessionRevision: reader.getSessionRevision(), runId, record })
      return record
    },
    simulatePendingFreshReopen(runId, taskId, reason) {
      const run = runs.get(runId)
      if (!run) return
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return
      const w = run.workers[idx]!
      run.workers[idx] = {
        ...w,
        status: 'awaiting-customer',
        pendingReopenConfirm: {
          dispatchId: w.dispatchId,
          reason,
          effectsApplied: false,
          customerMessage: '原会话已关闭且无法继续原对话，将带上摘要与上次汇报为您新开会话（非原对话），是否继续？',
        },
      }
      emit({
        type: 'customer-attention-required',
        sessionRevision: reader.getSessionRevision(),
        runId,
        taskId,
        stopReason: 'fresh-reopen-required',
        customerMessage: run.workers[idx]!.pendingReopenConfirm!.customerMessage,
      })
    },
    simulateAutoCloseCountdownElapsed(runId, taskId) {
      const run = runs.get(runId)
      if (!run) return false
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return false
      const w = run.workers[idx]!
      if (w.namedExistingSession || w.autoCloseState === 'retained') {
        return false
      }
      run.workers[idx] = { ...w, autoCloseState: 'closed', autoCloseRemainingMs: 0 }
      return true
    },
    simulateClaudeModelFallback(runId, taskId, fromModelId, toModelId) {
      const run = runs.get(runId)
      if (!run) return false
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return false
      const w = run.workers[idx]!
      run.workers[idx] = {
        ...w,
        claudeModelFallback: {
          fromModelId,
          toModelId,
          customerNotice: `Claude 因报错自动切换至 ${toModelId} 重试（原 ${fromModelId}）。`,
        },
      }
      return true
    },
    simulateWorkerStoppingUnconfirmed(runId, taskId) {
      const run = runs.get(runId)
      if (!run) return false
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return false
      run.workers[idx] = { ...run.workers[idx]!, status: 'stopping-unconfirmed' }
      return true
    },
    updateMessageDeliveryState(messageId, recipientHandle, input) {
      const slot = `${messageId}:${recipientHandle}`
      const cur = standaloneMessages.get(slot)
      if (!cur) return null
      // 按单条消息核对：若仍处于可恢复挂起态（包括 failed-turn）或仅投递了短指针未确认全文，绝不标成 delivered 或 failed
      let safeState: OrchestrationMessageDeliveryState = input.state
      const holdReason = input.holdReason ?? null
      const wholeConfirmed = input.deliveredWholeConfirmed ?? cur.deliveredWholeConfirmed
      if (safeState === 'delivered' && (!wholeConfirmed || holdReason === 'pointer-only' || holdReason === 'failed-turn')) {
        safeState = 'queued'
      }
      if (safeState === 'failed' && holdReason === 'failed-turn') {
        safeState = 'queued'
      }
      const next: OrchestrationMessageRecord = {
        ...cur,
        state: safeState,
        holdReason,
        deliveredWholeConfirmed: wholeConfirmed,
        replyText: input.replyText !== undefined ? input.replyText : cur.replyText,
        customerReason: input.customerReason !== undefined ? input.customerReason : cur.customerReason,
        updatedAt: nowIso(),
      }
      standaloneMessages.set(slot, next)
      if (next.runId) {
        const run = runs.get(next.runId)
        if (run) {
          const mIdx = run.messages.findIndex((m) => m.messageId === messageId && m.recipientHandle === recipientHandle)
          if (mIdx >= 0) run.messages[mIdx] = next
        }
      }
      emit({ type: 'message-status-changed', sessionRevision: reader.getSessionRevision(), message: next })
      return next
    },
  }
}
