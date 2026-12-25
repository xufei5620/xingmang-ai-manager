// 本假后端只给界面看样子用，真实调度与业务规则不以它为准；M1-10 落地时换成固定场景。
import {
  ORCHESTRATION_EXTERNAL_EDIT_NOTICE,
  ORCHESTRATION_HANDOFF_BUDGETS,
  ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS,
  ORCHESTRATION_MAX_COORDINATOR_SELF_REMINDERS,
  ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE,
  ORCHESTRATION_WATCHER_IGNORED_DIRS,
  type OrchestrationBillingSourceInfo,
  type OrchestrationBillingSourceKind,
  type OrchestrationComputeSplitLayoutInput,
  type OrchestrationConfirmFreshReopenInput,
  type OrchestrationConfirmFreshReopenResult,
  type OrchestrationConfirmTaskPlanInput,
  type OrchestrationContinueOptionsResult,
  type OrchestrationCustomerStopReason,
  type OrchestrationDecisionAction,
  type OrchestrationDomainEvent,
  type OrchestrationDomainService,
  type OrchestrationErrorCode,
  type OrchestrationFileChangeRecord,
  type OrchestrationFileConflictChoice,
  type OrchestrationFileConflictVersions,
  type OrchestrationFileVersionView,
  type OrchestrationForcedSerialReason,
  type OrchestrationGetContinueOptionsInput,
  type OrchestrationGetFileConflictVersionsInput,
  type OrchestrationHandleSubtaskDecisionInput,
  type OrchestrationHandleSubtaskDecisionResult,
  type OrchestrationHostReceipt,
  type OrchestrationInstallPrecheck,
  type OrchestrationInterruptionKind,
  type OrchestrationInterveneResult,
  type OrchestrationKeepWorkerOpenResult,
  type OrchestrationListRunsInput,
  type OrchestrationMessageDeliveryState,
  type OrchestrationMessageHoldReason,
  type OrchestrationMessageRecord,
  type OrchestrationProgressSnapshot,
  type OrchestrationProjectSummary,
  type OrchestrationProviderSwitchInput,
  type OrchestrationProviderSwitchResult,
  type OrchestrationResolveFileConflictInput,
  type OrchestrationResolveFileConflictResult,
  type OrchestrationRunDetail,
  type OrchestrationRunListPage,
  type OrchestrationRunSummary,
  type OrchestrationSendMessageInput,
  type OrchestrationSessionChannel,
  type OrchestrationSetProjectCollapsedInput,
  type OrchestrationSplitLayoutResult,
  type OrchestrationStopInput,
  type OrchestrationStopResult,
  type OrchestrationSubmitTaskPlanInput,
  type OrchestrationSubmitTaskPlanResult,
  type OrchestrationSwitchCandidate,
  type OrchestrationTargetSession,
  type OrchestrationTaskPlanItemAnalysis,
  type OrchestrationTaskPlanItemInput,
  type OrchestrationWaitActor,
  type OrchestrationWaitKind,
  type OrchestrationWorkerNode,
  type OrchestrationWorkerWait,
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
  readonly createdAt: string
  items: OrchestrationTaskPlanItemAnalysis[]
}

interface InternalFileConflictVersionState {
  readonly fileId: string
  readonly relativeFile: string
  readonly conflictTaskId: string | null
  readonly previousVersionStatus: OrchestrationFileChangeRecord['previousVersionStatus']
  readonly previousVersion: OrchestrationFileVersionView
  readonly incomingVersion: OrchestrationFileVersionView
  resolvedChoice: OrchestrationFileConflictChoice | null
  updatedAt: string
}

interface InternalRunState {
  readonly sessionRevision: number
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
  fileVersions: Map<string, InternalFileConflictVersionState>
  messages: OrchestrationMessageRecord[]
  seenReportIds: Set<string>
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

interface InternalMessageEntry {
  readonly ownerSlot: string
  readonly sessionRevision: number
  record: OrchestrationMessageRecord
}

interface ContinuedSessionMeta {
  projectId: string
  channel: OrchestrationSessionChannel
  effectivePermissionCeiling: ChatPermissionMode
  providerId: string
  billingSourceKind: OrchestrationBillingSourceKind
}

export interface MockSessionInterruptionConfig {
  readonly category: OrchestrationInterruptionKind | null
  readonly detailSummary?: string
  readonly hadHistoricalImages?: boolean
  readonly transcriptTotalChars?: number
  readonly terminalHasTranscript?: boolean
}

interface IssuedSwitchCandidate {
  readonly candidateId: string
  readonly ownerSlot: string
  readonly sessionRevision: number
  readonly sessionHandle: string
  readonly projectId: string
  readonly sourceSegmentIndex: number
  readonly sourceProviderId: string
  readonly sourceChannel: OrchestrationSessionChannel
  readonly targetProviderId: string
  readonly targetChannel: OrchestrationSessionChannel
  readonly targetBillingSourceKind: OrchestrationBillingSourceKind
  consumed: boolean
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
  setSessionInterruptionState(sessionHandle: string, config: MockSessionInterruptionConfig | null): void
  simulateCoordinatorDecision(
    input: OrchestrationHandleSubtaskDecisionInput,
  ): Promise<UiResult<OrchestrationHandleSubtaskDecisionResult, OrchestrationErrorCode>>
  triggerCoordinatorSelfEndOfTurn(runId: string, taskId: string): boolean
  simulateWorkerSubmitResult(
    runId: string,
    taskId: string,
    reportSummary: string,
    options?: {
      readonly formal?: boolean
      readonly reportId?: string
      readonly sameSecondRefusal?: boolean
      readonly dispatchId?: string
      readonly round?: number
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
      readonly previousContent?: string | null
      readonly incomingContent?: string | null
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

const TERMINAL_WORKER_STATUSES = new Set<OrchestrationWorkerNode['status']>([
  'completed',
  'stopped-by-customer',
  'failed',
])

const CUSTOMER_ONLY_STOP_REASONS = new Set<OrchestrationCustomerStopReason>([
  'plan-confirmation',
  'permission-approval',
  'provider-or-billing-switch',
  'fresh-reopen-required',
  'scope-violation-or-collision',
  'rework-limit-reached',
])

function normalizeRelativeFile(raw: string): string {
  const parts = raw.trim().replaceAll('\\', '/').split('/')
  const kept: string[] = []
  for (const seg of parts) {
    if (seg === '' || seg === '.') continue
    kept.push(seg)
  }
  return kept.join('/')
}

function isOutsideProjectScope(raw: string): boolean {
  const normalized = raw.trim().replaceAll('\\', '/')
  if (!normalized) return true
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || /^file:/i.test(normalized)) return true
  const segments = normalized.split('/')
  if (segments.some((seg) => seg === '..')) return true
  return normalizeRelativeFile(raw).length === 0
}

function hitsIgnoredDirectory(relativeFile: string): boolean {
  const clean = normalizeRelativeFile(relativeFile)
  if (!clean) return false
  return clean.split('/').some((seg) => IGNORED_DIR_SET.has(seg.toLowerCase()) || IGNORED_DIR_SET.has(seg))
}

function scopeTouchesIgnoredDir(scope: OrchestrationWriteScope): boolean {
  return scope.mode !== 'readonly' && scope.targetFiles.some((f) => hitsIgnoredDirectory(f))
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

function effectiveWriteScopeForWorker(
  worker: OrchestrationWorkerNode,
  planItem: OrchestrationTaskPlanItemAnalysis,
): OrchestrationWriteScope {
  if (worker.extraUnlistedFiles.length === 0) {
    return planItem.writeScope
  }
  const merged = [...new Set([...planItem.writeScope.targetFiles, ...worker.extraUnlistedFiles])]
  return {
    mode: planItem.writeScope.mode === 'project-wide' ? 'project-wide' : 'targeted',
    targetFiles: merged,
    onlyListedFiles: planItem.writeScope.onlyListedFiles,
  }
}

function minStrictPermission(a: ChatPermissionMode, b: ChatPermissionMode): ChatPermissionMode {
  return PERMISSION_STRICT_RANK[a] <= PERMISSION_STRICT_RANK[b] ? a : b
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

function formatSourceChangedNotice(
  candidateKind: OrchestrationBillingSourceKind,
  currentKind: OrchestrationBillingSourceKind,
): string | null {
  if (candidateKind === currentKind) return null
  switch (candidateKind) {
    case 'xingmang-account':
      return '将改走你的星芒账号（会扣除星芒余额）'
    case 'official-account':
      return '将改走你的官方账号（不扣星芒余额）'
    case 'customer-own-deepseek':
      return '将改走你的 DeepSeek 凭据（不扣星芒余额）'
    case 'more-tools-own-account':
      return '将改走更多工具自己的账号（不扣星芒余额）'
  }
}

function cloneReceipt(r: OrchestrationHostReceipt): OrchestrationHostReceipt {
  return {
    ...r,
    expectedActions: [...r.expectedActions],
  }
}

function cloneWorker(w: OrchestrationWorkerNode): OrchestrationWorkerNode {
  return {
    ...w,
    billingSource: { ...w.billingSource },
    claudeModelFallback: w.claudeModelFallback ? { ...w.claudeModelFallback } : null,
    pendingQuestion: w.pendingQuestion ? { ...w.pendingQuestion } : null,
    pendingReopenConfirm: w.pendingReopenConfirm ? { ...w.pendingReopenConfirm } : null,
    waits: w.waits.map((wt) => ({ ...wt })),
    extraUnlistedFiles: [...w.extraUnlistedFiles],
  }
}

function cloneFileChange(fc: OrchestrationFileChangeRecord): OrchestrationFileChangeRecord {
  return { ...fc }
}

function cloneMessage(m: OrchestrationMessageRecord): OrchestrationMessageRecord {
  return { ...m }
}

function cloneSession(s: OrchestrationTargetSession): OrchestrationTargetSession {
  return {
    ...s,
    billingSource: { ...s.billingSource },
    accountOwner: { ...s.accountOwner },
  }
}

function clonePlanItem(item: OrchestrationTaskPlanItemAnalysis): OrchestrationTaskPlanItemAnalysis {
  return {
    ...item,
    writeScope: {
      ...item.writeScope,
      targetFiles: [...item.writeScope.targetFiles],
    },
    dependsOnTaskIds: item.dependsOnTaskIds ? [...item.dependsOnTaskIds] : undefined,
    installPrecheck: { ...item.installPrecheck },
    billingSource: { ...item.billingSource },
    forcedSerialReasons: [...item.forcedSerialReasons],
  }
}

function cloneSummary(s: OrchestrationRunSummary): OrchestrationRunSummary {
  return {
    ...s,
    owner: { ...s.owner },
  }
}

function hasDependencyCycle(items: readonly OrchestrationTaskPlanItemInput[]): boolean {
  const depsById = new Map<string, readonly string[]>()
  for (const item of items) {
    depsById.set(item.taskId.trim(), item.dependsOnTaskIds ?? [])
  }
  // 三态环检测：0=未访、1=访问中、2=已完成
  const visitState = new Map<string, number>()
  function dfs(id: string): boolean {
    const state = visitState.get(id) ?? 0
    if (state === 1) return true
    if (state === 2) return false
    visitState.set(id, 1)
    for (const dep of depsById.get(id) ?? []) {
      if (dfs(dep.trim())) return true
    }
    visitState.set(id, 2)
    return false
  }
  for (const id of depsById.keys()) {
    if (dfs(id)) return true
  }
  return false
}

export function createMockOrchestrationService(reader: MockOrchestrationStateReader): MockOrchestrationController {
  const listeners = new Set<(event: OrchestrationDomainEvent) => void>()
  const projects = new Map<string, InternalProjectState>()
  const runs = new Map<string, InternalRunState>()
  const standaloneMessages = new Map<string, InternalMessageEntry>()
  const seededSlots = new Set<string>()
  const providerInstallOverrides = new Map<string, 'installed' | 'not-installed' | 'community-uninstalled'>()
  const providerAskVerified = new Map<string, boolean>([
    ['codex', true],
    ['claude', true],
    ['dsh', false],
    ['grok', false],
  ])
  const preflightChangedRuns = new Set<string>()
  const sessionSegmentCounters = new Map<string, number>()
  const continuedSessions = new Map<string, ContinuedSessionMeta>()
  const supersededSwitchHandles = new Set<string>()
  const customerOnlyReceipts = new Set<string>()
  const externalEditPausedTasks = new Set<string>()
  const sessionInterruptionStates = new Map<string, MockSessionInterruptionConfig>()
  const issuedSwitchCandidates = new Map<string, IssuedSwitchCandidate>()

  let seq = 1
  const nextId = (prefix: string) => `${prefix}-${++seq}`

  const nowIso = () => (reader.now ? reader.now() : new Date()).toISOString()

  function makeWait(
    kind: OrchestrationWaitKind,
    waitingFor: OrchestrationWaitActor,
    label: string,
    receiptId: string | null,
    relatedFile?: string,
  ): OrchestrationWorkerWait {
    return {
      waitId: nextId('wait'),
      kind,
      waitingFor,
      label,
      receiptId,
      ...(relatedFile !== undefined ? { relatedFile } : {}),
      createdAt: nowIso(),
    }
  }

  function upsertWait(
    waits: readonly OrchestrationWorkerWait[],
    wait: OrchestrationWorkerWait,
  ): OrchestrationWorkerWait[] {
    const filtered = waits.filter((w) => !(w.kind === wait.kind && w.relatedFile === wait.relatedFile))
    return [...filtered, wait]
  }

  function removeWaits(
    waits: readonly OrchestrationWorkerWait[],
    predicate: (w: OrchestrationWorkerWait) => boolean,
  ): OrchestrationWorkerWait[] {
    return waits.filter((w) => !predicate(w))
  }

  function currentSlot(lease: UiAccountLease | null): string | null {
    return lease ? `${lease.siteId}:${lease.userId}` : null
  }

  function isRunOwnedByCurrentSession(run: InternalRunState): boolean {
    const lease = reader.getLease()
    if (!lease) return false
    return (
      run.summary.owner.siteId === lease.siteId &&
      run.summary.owner.userId === lease.userId &&
      run.sessionRevision === reader.getSessionRevision()
    )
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

  function validateBillingSourceAvailable(
    providerId: string,
    billingKind: OrchestrationBillingSourceKind,
    lease: UiAccountLease,
  ): UiResult<true, OrchestrationErrorCode> {
    if (billingKind === 'customer-own-deepseek') {
      if (providerId !== 'dsh') {
        return uiErr('INVALID_INPUT', '仅 DeepSeek 支持使用客户自有 DeepSeek 凭据，不能与其他工具混配。')
      }
      const ownConfigured = reader.isOwnDeepSeekCredentialConfigured
        ? reader.isOwnDeepSeekCredentialConfigured(lease)
        : false
      if (!ownConfigured) {
        return uiErr(
          'PREFLIGHT_CONTEXT_CHANGED',
          '尚未配置可用的自有 DeepSeek 凭据，无法使用该计费来源继续。',
          { actionHint: 'configure-tool' },
        )
      }
      return uiOk(true)
    }
    if (billingKind === 'xingmang-account') {
      const hasFunds = reader.hasAvailableFunds ? reader.hasAvailableFunds() : true
      if (!hasFunds) {
        return uiErr(
          'PREFLIGHT_CONTEXT_CHANGED',
          '当前星芒账号可用额度不足，无法使用星芒账号启动或继续执行。',
          { actionHint: 'topup' },
        )
      }
    }
    return uiOk(true)
  }

  let activeDispatchRevision: number | null = null
  let sameRevisionQueue: OrchestrationDomainEvent[] = []

  function dispatchSingleEvent(event: OrchestrationDomainEvent): void {
    if (event.sessionRevision !== reader.getSessionRevision()) {
      return
    }
    const snapshotListeners = [...listeners]
    for (const listener of snapshotListeners) {
      if (event.sessionRevision !== reader.getSessionRevision()) {
        break
      }
      if (!listeners.has(listener)) {
        continue
      }
      listener(event)
    }
  }

  function emitSequence(sessionRevision: number, events: readonly OrchestrationDomainEvent[]): void {
    if (events.length === 0 || sessionRevision !== reader.getSessionRevision()) {
      return
    }
    const matching = events.filter((event) => event.sessionRevision === sessionRevision)
    if (matching.length === 0) {
      return
    }
    if (activeDispatchRevision !== null && sessionRevision === activeDispatchRevision) {
      sameRevisionQueue.push(...matching)
      return
    }
    const prevDispatchRevision = activeDispatchRevision
    const prevQueue = sameRevisionQueue
    activeDispatchRevision = sessionRevision
    sameRevisionQueue = [...matching]
    try {
      while (sameRevisionQueue.length > 0) {
        if (reader.getSessionRevision() !== activeDispatchRevision) {
          sameRevisionQueue = []
          break
        }
        const next = sameRevisionQueue.shift()!
        dispatchSingleEvent(next)
      }
    } finally {
      activeDispatchRevision = prevDispatchRevision
      sameRevisionQueue = prevDispatchRevision === reader.getSessionRevision() ? prevQueue : []
    }
  }

  function emit(event: OrchestrationDomainEvent): void {
    emitSequence(event.sessionRevision, [event])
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
      overflowSessionIds: [...overflowSessionIds],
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
      owner: { ...run.summary.owner },
      runningWorkerCount,
      awaitingCustomerCount,
      abnormalWorkerCount,
      updatedAt: nowIso(),
    }
    run.summary = summary
    const paneIds = [summary.coordinatorSessionHandle, ...run.workers.map((w) => w.targetSessionHandle)]
    let pendingPlan: OrchestrationSubmitTaskPlanResult | null = null
    if (run.latestPlan && summary.status === 'awaiting-plan-confirm') {
      const planRcpt = run.receipts.get(run.latestPlan.receiptId)
      if (planRcpt && !planRcpt.consumed) {
        pendingPlan = {
          planId: run.latestPlan.planId,
          runId: run.latestPlan.runId,
          projectId: summary.projectId,
          stopReason: 'plan-confirmation',
          requiresCustomerConfirm: true,
          worktreesEnabled: run.latestPlan.worktreesEnabled,
          items: run.latestPlan.items.map(clonePlanItem),
          pendingReceipt: cloneReceipt(planRcpt),
          createdAt: run.latestPlan.createdAt,
        }
      }
    }
    return {
      ...cloneSummary(summary),
      pendingPlan,
      workers: run.workers.map(cloneWorker),
      pendingReceipts: [...run.receipts.values()].filter((r) => !r.consumed).map(cloneReceipt),
      fileChanges: run.fileChanges.map(cloneFileChange),
      messages: run.messages.map(cloneMessage),
      lastDecisionNotice: run.lastDecisionNotice,
      coordinatorSelfReminderCount: run.coordinatorSelfReminderCount,
      coordinatorSelfNeedsCustomerPrompt: run.coordinatorSelfNeedsCustomerPrompt,
      allWorkersConfirmedStopped: !run.workers.some((w) => w.status === 'stopping-unconfirmed'),
      splitLayout: buildSplitLayoutInternal({ projectId: summary.projectId, paneSessionIds: paneIds }),
    }
  }

  function invalidateReceipts(
    run: InternalRunState,
    predicate?: (receipt: OrchestrationHostReceipt) => boolean,
  ): void {
    for (const [id, receipt] of run.receipts) {
      if (!receipt.consumed && (!predicate || predicate(receipt))) {
        run.receipts.set(id, { ...receipt, consumed: true })
        customerOnlyReceipts.delete(id)
      }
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
    if (
      run.summary.owner.siteId !== lease.siteId ||
      run.summary.owner.userId !== lease.userId ||
      run.sessionRevision !== reader.getSessionRevision()
    ) {
      return null
    }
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
    const slot = currentSlot(lease)
    for (const proj of projects.values()) {
      if (proj.ownerSlot !== slot) continue
      const match = proj.sessions.find((s) => s.dispatchTargetHandle === handle)
      if (match) return { project: proj, session: match }
    }
    return null
  }

  function isSessionOccupiedByOtherWorker(
    targetHandle: string,
    currentRunId: string,
    currentTaskId: string,
    lease: UiAccountLease,
  ): boolean {
    const curRev = reader.getSessionRevision()
    for (const otherRun of runs.values()) {
      if (
        otherRun.summary.owner.siteId !== lease.siteId ||
        otherRun.summary.owner.userId !== lease.userId ||
        otherRun.sessionRevision !== curRev
      ) {
        continue
      }
      if (
        otherRun.summary.status === 'stopped' ||
        otherRun.summary.status === 'completed' ||
        otherRun.summary.status === 'failed'
      ) {
        continue
      }
      for (const w of otherRun.workers) {
        if (otherRun.summary.runId === currentRunId && w.taskId === currentTaskId) continue
        if (TERMINAL_WORKER_STATUSES.has(w.status) || w.status === 'queued') continue
        if (w.targetSessionHandle === targetHandle) return true
      }
    }
    return false
  }

  function collectActiveProjectWorkers(
    projectId: string,
    lease: UiAccountLease,
  ): Array<{
    readonly run: InternalRunState
    readonly worker: OrchestrationWorkerNode
    readonly planItem: OrchestrationTaskPlanItemAnalysis
    readonly effectiveScope: OrchestrationWriteScope
  }> {
    const out: Array<{
      readonly run: InternalRunState
      readonly worker: OrchestrationWorkerNode
      readonly planItem: OrchestrationTaskPlanItemAnalysis
      readonly effectiveScope: OrchestrationWriteScope
    }> = []
    const curRev = reader.getSessionRevision()
    for (const r of runs.values()) {
      if (
        r.summary.owner.siteId !== lease.siteId ||
        r.summary.owner.userId !== lease.userId ||
        r.sessionRevision !== curRev ||
        r.summary.projectId !== projectId
      ) {
        continue
      }
      if (r.summary.status === 'stopped' || r.summary.status === 'completed' || r.summary.status === 'failed') {
        continue
      }
      for (const w of r.workers) {
        if (
          w.writeLockHeld ||
          w.status === 'running' ||
          w.status === 'reworking' ||
          w.status === 'stopping-unconfirmed'
        ) {
          const planItem = r.planItemsByTaskId.get(w.taskId)
          if (!planItem) continue
          out.push({
            run: r,
            worker: w,
            planItem,
            effectiveScope: effectiveWriteScopeForWorker(w, planItem),
          })
        }
      }
    }
    return out
  }

  function validatePlanItems(
    items: readonly OrchestrationTaskPlanItemInput[],
    proj: InternalProjectState,
    lease: UiAccountLease,
  ): UiResult<true, OrchestrationErrorCode> {
    if (!Array.isArray(items) || items.length === 0) {
      return uiErr('PLAN_MISSING_REQUIRED_FIELDS', '请先列出至少一项明确目标、要求和文件范围的任务。')
    }

    const seenTaskIds = new Set<string>()
    for (const item of items) {
      const id = item.taskId.trim()
      if (!id || !item.title.trim() || !item.goal.trim() || !item.requirements.trim()) {
        return uiErr(
          'PLAN_MISSING_REQUIRED_FIELDS',
          `任务「${item.title || item.taskId || '未命名'}」缺少目标或验收要求，请补全后再提交。`,
        )
      }
      if (seenTaskIds.has(id)) {
        return uiErr('INVALID_INPUT', `任务编号「${id}」重复，同一清单内每个任务编号必须唯一。`)
      }
      seenTaskIds.add(id)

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
        const resolved = resolveSessionByHandle(item.targetSessionHandle, lease)
        if (!resolved) {
          return uiErr('SESSION_NOT_FOUND', `未找到指定的目标会话 ${item.targetSessionHandle}。`)
        }
        if (resolved.project.projectId !== proj.projectId) {
          return uiErr('OUTSIDE_PROJECT_SCOPE', `任务「${item.title}」指定了其他项目的会话，禁止跨项目派活。`)
        }
        if (resolved.session.busyState === 'closed') {
          return uiErr('SESSION_NOT_FOUND', `任务「${item.title}」指定的目标会话已关闭，无法接收派活。`)
        }
      }
    }

    for (const item of items) {
      const id = item.taskId.trim()
      for (const dep of item.dependsOnTaskIds ?? []) {
        const depId = dep.trim()
        if (!depId || depId === id || !seenTaskIds.has(depId)) {
          return uiErr('INVALID_INPUT', `任务「${item.title}」存在无效或悬空的前置依赖「${dep}」。`)
        }
      }
    }

    if (hasDependencyCycle(items)) {
      return uiErr('INVALID_INPUT', '任务依赖存在循环引用，请调整顺序后再提交。')
    }

    return uiOk(true)
  }

  function analyzePlanItems(
    items: readonly OrchestrationTaskPlanItemInput[],
    proj: InternalProjectState,
    lease: UiAccountLease,
  ): OrchestrationTaskPlanItemAnalysis[] {
    return items.map((item, idx) => {
      const resolvedNamed = item.targetSessionHandle ? resolveSessionByHandle(item.targetSessionHandle, lease) : null
      // 若点名已有会话，必须以点名会话的真实工具、通道、计费来源与权限上限为准
      const effectiveProviderId = resolvedNamed ? resolvedNamed.session.providerId : item.providerId
      const effectiveChannel: OrchestrationSessionChannel = resolvedNamed
        ? resolvedNamed.session.channel
        : (item.preferredChannel ?? 'native-chat')
      const effectiveBillingKind: OrchestrationBillingSourceKind = resolvedNamed
        ? resolvedNamed.session.billingSource.kind
        : (item.billingSourceKind ?? 'xingmang-account')

      const precheck = installStatusFor(effectiveProviderId, effectiveChannel)
      const billingSource = makeBillingInfo(effectiveBillingKind, lease.siteId)
      const reasons: OrchestrationForcedSerialReason[] = []
      let waitingForDescription: string | null = null

      if (item.dependsOnTaskIds && item.dependsOnTaskIds.length > 0) {
        reasons.push('explicit-dependency')
        waitingForDescription = `等待前置任务（${item.dependsOnTaskIds.join('、')}）完成后开始`
      }
      if (scopeTouchesIgnoredDir(item.writeScope)) {
        reasons.push('ignored-directory')
        waitingForDescription = waitingForDescription ?? '涉及监控忽略目录内文件，按顺序依次执行'
      }
      if (proj.watcherHealth !== 'healthy' && item.writeScope.mode !== 'readonly') {
        reasons.push('watcher-degraded')
        waitingForDescription = waitingForDescription ?? '实时监控暂不可用或处于降级状态，写任务已改为依次执行'
      }
      if (effectiveProviderId === 'dsh' && item.writeScope.mode !== 'readonly') {
        reasons.push('provider-serial-only')
        waitingForDescription = waitingForDescription ?? 'DeepSeek 当前同目录写入默认依次排队执行'
      }

      const overlappingEarlier = items
        .slice(0, idx)
        .find((prev) => scopesOverlap(prev.writeScope, item.writeScope))
      if (overlappingEarlier) {
        reasons.push('file-overlap')
        waitingForDescription = `等待 #${overlappingEarlier.taskId}（${overlappingEarlier.title}）完成并确认后开始`
      }

      let namedLabel: string | null = null
      if (resolvedNamed) {
        namedLabel = `已关联本项目已有对话（${resolvedNamed.session.title}）`
        const duplicatedNamedEarlier = items
          .slice(0, idx)
          .some((prev) => prev.targetSessionHandle === item.targetSessionHandle)
        if (resolvedNamed.session.busyState === 'busy' || duplicatedNamedEarlier) {
          reasons.push('named-session-occupied')
          waitingForDescription = `等待点名会话「${resolvedNamed.session.title}」空闲后开始`
        }
      }

      const baseCeiling = resolvedNamed?.session.effectivePermissionCeiling ?? 'ask'
      const { applied: effectiveCeiling } = clampPermissionCeiling(baseCeiling, effectiveProviderId)
      const askVerified = providerAskVerified.get(effectiveProviderId) ?? false
      const askPermissionBlockedReason =
        !askVerified && item.writeScope.mode !== 'readonly' && effectiveCeiling === 'ask'
          ? `${PROVIDER_DISPLAY_NAMES[effectiveProviderId] ?? effectiveProviderId} 尚未实证普通写入与用户工具必先询问，暂不能接要求每次询问的写任务。`
          : null

      return {
        ...item,
        providerId: effectiveProviderId,
        preferredChannel: effectiveChannel,
        billingSourceKind: effectiveBillingKind,
        writeScope: {
          ...item.writeScope,
          targetFiles: [...item.writeScope.targetFiles],
        },
        dependsOnTaskIds: item.dependsOnTaskIds ? [...item.dependsOnTaskIds] : undefined,
        installPrecheck: precheck,
        billingSource,
        executionMode: reasons.length > 0 ? 'serial' : 'parallel',
        forcedSerialReasons: reasons,
        waitingForDescription,
        namedExistingSessionLabel: namedLabel,
        effectivePermissionCeiling: effectiveCeiling,
        askPermissionBlockedReason,
      }
    })
  }

  function hasLockConflictForTask(
    run: InternalRunState,
    taskId: string,
    candidateScope: OrchestrationWriteScope,
    candidateProviderId: string,
    proj: InternalProjectState,
    lease: UiAccountLease,
  ): string | null {
    const activeEntries = collectActiveProjectWorkers(proj.projectId, lease)
    const touchesIgnored = scopeTouchesIgnoredDir(candidateScope)

    for (const entry of activeEntries) {
      if (entry.run.summary.runId === run.summary.runId && entry.worker.taskId === taskId) {
        continue
      }
      const otherScope = entry.effectiveScope

      if (scopesOverlap(candidateScope, otherScope)) {
        return `等待 #${entry.worker.taskId}（${entry.worker.title}）释放文件写锁`
      }
      if (
        touchesIgnored &&
        candidateScope.mode !== 'readonly' &&
        otherScope.mode !== 'readonly'
      ) {
        return '涉及监控忽略目录，等待在跑写任务完成后再启动'
      }
      if (
        proj.watcherHealth !== 'healthy' &&
        candidateScope.mode !== 'readonly' &&
        otherScope.mode !== 'readonly'
      ) {
        return '实时监控降级中，等待前序写任务完成'
      }
      if (
        candidateProviderId === 'dsh' &&
        candidateScope.mode !== 'readonly' &&
        entry.worker.providerId === 'dsh' &&
        otherScope.mode !== 'readonly'
      ) {
        return 'DeepSeek 同目录写入依次排队执行中'
      }
    }
    return null
  }

  function startRunnableTasks(run: InternalRunState, lease: UiAccountLease): readonly string[] {
    if (
      run.summary.status === 'stopped' ||
      run.summary.status === 'completed' ||
      run.summary.status === 'failed'
    ) {
      return []
    }

    const proj = resolveOwnedProject(run.summary.projectId, lease)
    if (!proj) return []

    if (preflightChangedRuns.has(run.summary.runId)) {
      const hasReadyQueued = run.workers.some((w) => {
        if (w.status !== 'queued') return false
        const item = run.planItemsByTaskId.get(w.taskId)
        if (!item) return false
        return (item.dependsOnTaskIds ?? []).every((depId) => {
          const dep = run.workers.find((d) => d.taskId === depId)
          return dep && dep.status === 'completed' && !dep.writeLockHeld
        })
      })
      if (hasReadyQueued) {
        run.lastDecisionNotice = '账号、工作区、计费来源或权限状态已变化，排队中的后续任务已拦截未启动。'
        const firstQueued = run.workers.find((w) => w.status === 'queued')
        if (firstQueued) {
          emit({
            type: 'customer-attention-required',
            sessionRevision: reader.getSessionRevision(),
            runId: run.summary.runId,
            taskId: firstQueued.taskId,
            stopReason: 'plan-confirmation',
            customerMessage: run.lastDecisionNotice,
          })
        }
      }
      return []
    }

    const started: string[] = []
    for (let idx = 0; idx < run.workers.length; idx += 1) {
      const worker = run.workers[idx]!
      if (worker.status !== 'queued') continue
      const planItem = run.planItemsByTaskId.get(worker.taskId)
      if (!planItem) continue

      const depsOk = (planItem.dependsOnTaskIds ?? []).every((depId) => {
        const dep = run.workers.find((w) => w.taskId === depId)
        return dep && dep.status === 'completed' && !dep.writeLockHeld
      })
      if (!depsOk) continue

      let effectiveProviderId = worker.providerId
      let effectiveChannel = worker.channel
      let effectiveBillingSource = worker.billingSource
      let effectiveCeiling = worker.permissionCeiling

      if (worker.namedExistingSession) {
        const resolved = resolveSessionByHandle(worker.targetSessionHandle, lease)
        if (
          !resolved ||
          resolved.project.projectId !== run.summary.projectId ||
          resolved.session.busyState === 'closed' ||
          !resolved.session.supportsMcpInjection
        ) {
          run.workers[idx] = {
            ...worker,
            waitingForLabel: '点名会话当前不可用或已跨出项目范围',
          }
          continue
        }
        effectiveProviderId = resolved.session.providerId
        effectiveChannel = resolved.session.channel
        effectiveBillingSource = { ...resolved.session.billingSource }
        effectiveCeiling = clampPermissionCeiling(
          resolved.session.effectivePermissionCeiling,
          effectiveProviderId,
        ).applied

        if (
          resolved.session.busyState === 'busy' ||
          isSessionOccupiedByOtherWorker(worker.targetSessionHandle, run.summary.runId, worker.taskId, lease)
        ) {
          run.workers[idx] = {
            ...worker,
            waitingForLabel: `等待点名会话「${resolved.session.title}」空闲后开始`,
          }
          continue
        }
      }

      const livePrecheck = installStatusFor(effectiveProviderId, effectiveChannel)
      if (livePrecheck.installStatus !== 'installed') {
        run.workers[idx] = {
          ...worker,
          waitingForLabel: `${livePrecheck.providerDisplayName} 当前未安装，等待安装完成`,
        }
        continue
      }

      const billingRes = validateBillingSourceAvailable(effectiveProviderId, effectiveBillingSource.kind, lease)
      if (!billingRes.ok) {
        run.workers[idx] = {
          ...worker,
          waitingForLabel: billingRes.error.customerMessage,
        }
        continue
      }

      const effectiveScope = effectiveWriteScopeForWorker(worker, planItem)
      if (
        effectiveScope.mode !== 'readonly' &&
        effectiveCeiling === 'ask' &&
        !(providerAskVerified.get(effectiveProviderId) ?? false)
      ) {
        run.workers[idx] = {
          ...worker,
          waitingForLabel: `${PROVIDER_DISPLAY_NAMES[effectiveProviderId] ?? effectiveProviderId} 询问模式尚未核实，暂不可启动写任务`,
        }
        continue
      }

      const lockBlockReason = hasLockConflictForTask(
        run,
        worker.taskId,
        effectiveScope,
        effectiveProviderId,
        proj,
        lease,
      )
      if (lockBlockReason) {
        run.workers[idx] = {
          ...worker,
          waitingForLabel: lockBlockReason,
        }
        continue
      }

      const startedWorker: OrchestrationWorkerNode = {
        ...worker,
        providerId: effectiveProviderId,
        providerDisplayName: PROVIDER_DISPLAY_NAMES[effectiveProviderId] ?? effectiveProviderId,
        channel: effectiveChannel,
        billingSource: effectiveBillingSource,
        permissionCeiling: effectiveCeiling,
        status: 'running',
        writeLockHeld: effectiveScope.mode !== 'readonly',
        waitingForLabel: null,
        waits: removeWaits(worker.waits, (wt) => wt.kind === 'dependency-or-lock'),
      }
      run.workers[idx] = startedWorker
      started.push(worker.taskId)
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: run.summary.runId,
        worker: cloneWorker(startedWorker),
      })
    }
    return started
  }

  function scheduleProjectQueuedRuns(
    projectId: string,
    primaryRun: InternalRunState,
    lease: UiAccountLease,
    options?: { readonly excludePrimaryRun?: boolean },
  ): readonly string[] {
    const startedInPrimary = options?.excludePrimaryRun ? [] : startRunnableTasks(primaryRun, lease)
    const curRev = reader.getSessionRevision()
    for (const otherRun of runs.values()) {
      if (otherRun.summary.runId === primaryRun.summary.runId) continue
      if (
        otherRun.summary.owner.siteId !== lease.siteId ||
        otherRun.summary.owner.userId !== lease.userId ||
        otherRun.sessionRevision !== curRev ||
        otherRun.summary.projectId !== projectId ||
        otherRun.summary.status !== 'running'
      ) {
        continue
      }
      const woke = startRunnableTasks(otherRun, lease)
      if (woke.length > 0) {
        const otherDetail = toRunDetail(otherRun)
        emit({
          type: 'run-updated',
          sessionRevision: reader.getSessionRevision(),
          run: cloneSummary(otherDetail),
        })
      }
    }
    return startedInPrimary
  }

  function findOwnedWorkerForMessageOrSwitch(
    projectId: string,
    handle: string,
    lease: UiAccountLease,
    runIdHint?: string,
    taskIdHint?: string,
  ): { readonly run: InternalRunState; readonly worker: OrchestrationWorkerNode } | null {
    if (runIdHint) {
      const run = resolveOwnedRun(runIdHint, lease)
      if (!run || run.summary.projectId !== projectId) return null
      const matched = run.workers.find(
        (w) =>
          w.targetSessionHandle === handle &&
          (taskIdHint === undefined || w.taskId === taskIdHint),
      )
      return matched ? { run, worker: matched } : null
    }
    for (const run of runs.values()) {
      if (!isRunOwnedByCurrentSession(run) || run.summary.projectId !== projectId) continue
      const matched = run.workers.find(
        (w) =>
          w.targetSessionHandle === handle &&
          (taskIdHint === undefined || w.taskId === taskIdHint),
      )
      if (matched) return { run, worker: matched }
    }
    return null
  }

  function toProjectSummary(proj: InternalProjectState, lease: UiAccountLease): OrchestrationProjectSummary {
    const curRev = reader.getSessionRevision()
    const activeRunIds = [...runs.values()]
      .filter(
        (r) =>
          r.summary.projectId === proj.projectId &&
          r.summary.owner.userId === lease.userId &&
          r.summary.owner.siteId === lease.siteId &&
          r.sessionRevision === curRev,
      )
      .map((r) => r.summary.runId)
    return {
      projectId: proj.projectId,
      projectName: proj.projectName,
      kind: proj.kind,
      groupId: proj.groupId,
      groupName: proj.groupName,
      collapsed: proj.collapsed,
      supportsGitWorktrees: proj.kind === 'git',
      watcherHealth: proj.watcherHealth,
      sessions: proj.sessions.map((s) => ({
        ...cloneSession(s),
        askModeVerifiedForWriteAndMcp: providerAskVerified.get(s.providerId) ?? false,
      })),
      activeRunIds,
    }
  }

  async function executeSubtaskDecision(
    input: OrchestrationHandleSubtaskDecisionInput,
    callerRole: 'customer-card' | 'coordinator-tool',
  ): Promise<UiResult<OrchestrationHandleSubtaskDecisionResult, OrchestrationErrorCode>> {
    const lease = requireAuth()
    if (!lease) return unauthErr()
    const run = resolveOwnedRun(input.runId, lease)
    if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活任务。')

    if (input.action === 'grant-permission' && callerRole === 'coordinator-tool') {
      return uiErr('COORDINATOR_APPROVAL_FORBIDDEN', '子任务权限只能由客户本人批准，主会话绝不能代同意。')
    }

    if (
      run.summary.status === 'stopped' ||
      run.summary.status === 'completed' ||
      run.summary.status === 'failed' ||
      run.summary.status === 'awaiting-plan-confirm'
    ) {
      return uiErr('RECEIPT_INVALID_OR_EXPIRED', '当前任务已停止或已结束，旧回执已全部作废。')
    }

    const workerIdx = run.workers.findIndex((w) => w.taskId === input.taskId)
    if (workerIdx < 0) return uiErr('TASK_NOT_FOUND', '未找到对应的任务行。')
    const worker = run.workers[workerIdx]!

    if (
      worker.pendingQuestion?.stopReason &&
      CUSTOMER_ONLY_STOP_REASONS.has(worker.pendingQuestion.stopReason) &&
      callerRole === 'coordinator-tool'
    ) {
      return uiErr('COORDINATOR_APPROVAL_FORBIDDEN', '当前任务正等待客户本人拍板，主会话绝不能代为处理或批准。')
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
      worker.dispatchId !== input.dispatchId ||
      worker.currentRound !== input.round ||
      ((input.action === 'reply-question' || input.action === 'grant-permission') &&
        receipt.questionId !== input.questionId) ||
      !receipt.expectedActions.includes(input.action)
    ) {
      return uiErr('RECEIPT_INVALID_OR_EXPIRED', '该审批或验收回执无效、已过期或与当前轮次不匹配，写锁保持锁定。')
    }

    if (
      TERMINAL_WORKER_STATUSES.has(worker.status) ||
      worker.status === 'stopping-unconfirmed' ||
      worker.status === 'queued' ||
      worker.pendingReopenConfirm !== null
    ) {
      return uiErr('RECEIPT_INVALID_OR_EXPIRED', '该任务当前处于已停止、停清未确认或等待新开会话状态，旧回执已失效。')
    }

    const isCustomerLimitReceipt = customerOnlyReceipts.has(receipt.receiptId)
    if (isCustomerLimitReceipt && callerRole !== 'customer-card') {
      return uiErr('COORDINATOR_APPROVAL_FORBIDDEN', '已达自动退回上限，后续重做或放行只能由客户本人决定。')
    }

    const planItem = run.planItemsByTaskId.get(worker.taskId)

    if (input.action === 'grant-permission') {
      if (
        worker.status !== 'awaiting-customer' ||
        !worker.pendingQuestion ||
        worker.pendingQuestion.stopReason !== 'permission-approval' ||
        worker.pendingQuestion.questionId !== input.questionId ||
        worker.pendingQuestion.dispatchId !== worker.dispatchId ||
        worker.pendingQuestion.round !== worker.currentRound
      ) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '当前没有匹配的权限审批等待项，回执无效。')
      }
    } else if (input.action === 'reply-question') {
      if (
        !worker.pendingQuestion ||
        worker.pendingQuestion.stopReason === 'permission-approval' ||
        worker.pendingQuestion.questionId !== input.questionId ||
        worker.pendingQuestion.dispatchId !== worker.dispatchId ||
        worker.pendingQuestion.round !== worker.currentRound
      ) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '当前没有匹配的普通提问等待项，无法用普通答复代替客户审批。')
      }
      if (!input.replyText?.trim()) {
        return uiErr('INVALID_INPUT', '答复提问必须提供明确的答复文本。')
      }
    } else if (
      input.action === 'complete-coordinator-self' ||
      (input.action === 'approve' && worker.ownerRole === 'coordinator-self')
    ) {
      if (worker.ownerRole !== 'coordinator-self') {
        return uiErr('INVALID_INPUT', '该动作仅适用于主会话自己的自改行。')
      }
      const allowedStatus =
        worker.status === 'awaiting-coordinator-review' ||
        worker.status === 'running' ||
        (isCustomerLimitReceipt && worker.status === 'awaiting-customer')
      if (!allowedStatus) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '主会话自改行当前不在可结束状态，旧回执已失效。')
      }
      if (worker.pendingQuestion !== null) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '当前存在未决提问或确认请求，请先处理后再结束自改行。')
      }
      if (run.coordinatorSelfBusy) {
        return uiErr('COORDINATOR_SELF_ROW_BUSY', '主会话仍有未完成的写入或命令正在执行，暂不能结束该行并放行下游。')
      }
      if (
        planItem &&
        !planItem.writeScope.onlyListedFiles &&
        worker.extraUnlistedFiles.length > 0 &&
        !input.extraFilesReason?.trim()
      ) {
        return uiErr('EXTRA_FILES_REASON_REQUIRED', '改了清单以外的空闲文件，结束前必须写明多改原因。')
      }
    } else if (input.action === 'approve') {
      const expectedStatus = isCustomerLimitReceipt ? 'awaiting-customer' : 'awaiting-coordinator-review'
      if (worker.status !== expectedStatus || worker.pendingQuestion !== null) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '该子任务当前不处于对应验收状态，旧验收回执已失效。')
      }
      if (worker.unconfirmedReportHold && callerRole === 'coordinator-tool') {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '正式交回尚在核对保留状态，不能自动放行下游或重跑。')
      }
      if (
        planItem &&
        !planItem.writeScope.onlyListedFiles &&
        worker.extraUnlistedFiles.length > 0 &&
        !input.extraFilesReason?.trim()
      ) {
        return uiErr('EXTRA_FILES_REASON_REQUIRED', '子任务改动了清单外空闲文件，验收通过时必须附带理由说明。')
      }
    } else if (input.action === 'rework') {
      const expectedStatus = isCustomerLimitReceipt ? 'awaiting-customer' : 'awaiting-coordinator-review'
      if (worker.status !== expectedStatus || worker.pendingQuestion !== null) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '该子任务当前不处于可退回验收状态，无法使用旧回执退回重做。')
      }
      if (!input.reason?.trim()) {
        return uiErr('INVALID_INPUT', '退回重做必须写明具体修改要求。')
      }

      // 原会话返工启动前必须同样复查四项预检与实证权限
      if (preflightChangedRuns.has(run.summary.runId)) {
        return uiErr('PREFLIGHT_CONTEXT_CHANGED', '账号、工作区、计费来源或权限状态已变化，已拦截原会话退回重做。')
      }
      const livePrecheck = installStatusFor(worker.providerId, worker.channel)
      if (
        livePrecheck.installStatus === 'not-installed' ||
        livePrecheck.installStatus === 'community-uninstalled'
      ) {
        return uiErr('TOOL_NOT_INSTALLED', `${livePrecheck.providerDisplayName} 当前未安装，无法退回原会话重做。`, {
          actionHint: 'install-tool',
        })
      }
      const billingCheck = validateBillingSourceAvailable(worker.providerId, worker.billingSource.kind, lease)
      if (!billingCheck.ok) return billingCheck

      const effectiveScope = planItem ? effectiveWriteScopeForWorker(worker, planItem) : undefined
      if (
        effectiveScope &&
        effectiveScope.mode !== 'readonly' &&
        worker.permissionCeiling === 'ask' &&
        !(providerAskVerified.get(worker.providerId) ?? false)
      ) {
        return uiErr(
          'PERMISSION_CEILING_UNVERIFIED',
          `${worker.providerDisplayName} 询问模式实证已失效或未核实，无法继续写入返工。`,
        )
      }
      if (worker.namedExistingSession) {
        const resolved = resolveSessionByHandle(worker.targetSessionHandle, lease)
        if (!resolved || resolved.project.projectId !== run.summary.projectId || resolved.session.busyState === 'closed') {
          return uiErr('SESSION_NOT_FOUND', '点名原会话已关闭或不可用，无法在原会话继续重做。')
        }
        if (!resolved.session.supportsMcpInjection) {
          return uiErr('CHANNEL_UNSUPPORTED', resolved.session.mcpUnavailableReason ?? '当前通道不支持编排工具注入。')
        }
      }

      if (callerRole === 'coordinator-tool' && worker.reworkCount >= ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS) {
        invalidateReceipts(run, (r) => r.taskId === worker.taskId)
        const customerRcpt: OrchestrationHostReceipt = {
          receiptId: nextId('rcpt'),
          runId: run.summary.runId,
          taskId: worker.taskId,
          dispatchId: worker.dispatchId,
          round: worker.currentRound,
          coordinatorSessionId: run.summary.coordinatorSessionId,
          expectedActions: ['rework', 'approve'],
          consumed: false,
        }
        run.receipts.set(customerRcpt.receiptId, customerRcpt)
        customerOnlyReceipts.add(customerRcpt.receiptId)
        const baseWaits = removeWaits(worker.waits, (wt) => wt.kind === 'coordinator-review')
        const stalledWorker: OrchestrationWorkerNode = {
          ...worker,
          status: 'awaiting-customer',
          waitingForLabel: '已达 2 次自动退回上限，等待客户决定',
          waits: upsertWait(
            baseWaits,
            makeWait('rework-limit', 'customer', '已达 2 次自动退回上限，等待客户决定', customerRcpt.receiptId),
          ),
        }
        run.workers[workerIdx] = stalledWorker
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
    }

    run.receipts.set(receipt.receiptId, { ...receipt, consumed: true })
    customerOnlyReceipts.delete(receipt.receiptId)
    const actorLabel = callerRole === 'coordinator-tool' ? '主会话' : '客户'

    if (input.action === 'grant-permission') {
      const nextWaits = removeWaits(worker.waits, (wt) => wt.kind === 'permission-approval')
      const stillBlocked = nextWaits.length > 0
      const nextWorker: OrchestrationWorkerNode = {
        ...worker,
        status: stillBlocked ? 'awaiting-customer' : 'running',
        pendingQuestion: null,
        waitingForLabel: stillBlocked ? nextWaits[0]!.label : null,
        waits: nextWaits,
      }
      run.workers[workerIdx] = nextWorker
      run.lastDecisionNotice = `已由客户明确批准 #${worker.taskId} 权限请求并${stillBlocked ? '保持等待其余阻塞条件解除' : '继续执行'}`
      const detail = toRunDetail(run)
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: run.summary.runId,
        worker: cloneWorker(nextWorker),
      })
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

    if (input.action === 'reply-question') {
      const nextWaits = removeWaits(worker.waits, (wt) => wt.kind === 'question')
      const stillBlocked = nextWaits.some((wt) => wt.waitingFor === 'customer')
      const nextWorker: OrchestrationWorkerNode = {
        ...worker,
        status: stillBlocked ? 'awaiting-customer' : 'running',
        pendingQuestion: null,
        waitingForLabel: stillBlocked ? nextWaits[0]!.label : null,
        waits: nextWaits,
      }
      run.workers[workerIdx] = nextWorker
      run.lastDecisionNotice = `已由${actorLabel}答复 #${worker.taskId} 提问：${input.replyText!.trim()}`
      const detail = toRunDetail(run)
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: run.summary.runId,
        worker: cloneWorker(nextWorker),
      })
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
      invalidateReceipts(run, (r) => r.taskId === worker.taskId)
      const nextRework = worker.reworkCount + 1
      const nextDispatchId = nextId('dsp')
      const nextWaits = removeWaits(
        worker.waits,
        (wt) => wt.kind === 'coordinator-review' || wt.kind === 'rework-limit' || wt.kind === 'unconfirmed-report',
      )
      const nextWorker: OrchestrationWorkerNode = {
        ...worker,
        dispatchId: nextDispatchId,
        status: 'reworking',
        reworkCount: nextRework,
        currentRound: worker.currentRound + 1,
        formalReportReceived: false,
        informalFallbackReport: false,
        pendingQuestion: null,
        waitingForLabel: null,
        waits: nextWaits,
      }
      run.workers[workerIdx] = nextWorker
      run.lastDecisionNotice =
        callerRole === 'customer-card' && worker.reworkCount >= ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS
          ? `客户手动放行第 ${nextRework} 轮重做：${input.reason!.trim()}`
          : `第 ${nextRework}/2 轮退回原会话重做（${actorLabel}）：${input.reason!.trim()}`
      const detail = toRunDetail(run)
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: run.summary.runId,
        worker: cloneWorker(nextWorker),
      })
      return uiOk<OrchestrationHandleSubtaskDecisionResult>({
        accepted: true,
        runId: run.summary.runId,
        taskId: worker.taskId,
        dispatchId: nextDispatchId,
        action: input.action,
        decidedByLabel: actorLabel,
        writeLockReleased: false,
        startedNextTaskIds: [],
        reworkCount: nextRework,
        reworkLimitReached: nextRework >= ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS,
        run: detail,
      })
    }

    invalidateReceipts(run, (r) => r.taskId === worker.taskId)
    externalEditPausedTasks.delete(`${run.summary.runId}:${worker.taskId}`)
    run.workers[workerIdx] = {
      ...worker,
      status: 'completed',
      writeLockHeld: false,
      unconfirmedReportHold: false,
      pendingQuestion: null,
      waitingForLabel: null,
      waits: [],
    }
    if (worker.ownerRole === 'coordinator-self') {
      run.coordinatorSelfReminderCount = 0
      run.coordinatorSelfNeedsCustomerPrompt = false
    }
    run.lastDecisionNotice = `已由${actorLabel}验收通过 #${worker.taskId}${input.reason ? ` · ${input.reason}` : ''}`
    const startedNext = scheduleProjectQueuedRuns(run.summary.projectId, run, lease)
    if (run.workers.every((w) => w.status === 'completed')) {
      run.summary = { ...run.summary, status: 'completed' }
    }
    const detail = toRunDetail(run)
    emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: cloneSummary(detail) })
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
        out.push(toProjectSummary(proj, lease))
      }
      return uiOk(out)
    },

    async setProjectCollapsed(input: OrchestrationSetProjectCollapsedInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const proj = resolveOwnedProject(input.projectId, lease)
      if (!proj) return uiErr('PROJECT_NOT_FOUND', '未找到对应的项目工作区。')
      proj.collapsed = Boolean(input.collapsed)
      return uiOk(toProjectSummary(proj, lease))
    },

    async listRuns(input: OrchestrationListRunsInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const proj = resolveOwnedProject(input.projectId, lease)
      if (!proj) return uiErr('PROJECT_NOT_FOUND', '未找到对应的项目工作区。')
      const curRev = reader.getSessionRevision()

      let offset = 0
      if (input.cursor !== undefined) {
        if (!/^\d+$/.test(input.cursor.trim())) {
          return uiErr('INVALID_INPUT', '无效的历史任务单分页游标。')
        }
        offset = Number.parseInt(input.cursor.trim(), 10)
      }
      const rawLimit = input.limit ?? 20
      const pageSize = Math.min(100, Math.max(1, Math.floor(rawLimit)))

      const allRuns = [...runs.values()]
        .filter(
          (r) =>
            r.summary.projectId === proj.projectId &&
            r.summary.owner.siteId === lease.siteId &&
            r.summary.owner.userId === lease.userId &&
            r.sessionRevision === curRev,
        )
        .reverse()

      const slice = allRuns.slice(offset, offset + pageSize)
      const nextOffset = offset + slice.length
      const hasMore = nextOffset < allRuns.length

      return uiOk<OrchestrationRunListPage>({
        projectId: proj.projectId,
        items: slice.map((r) => cloneSummary(r.summary)),
        nextCursor: hasMore ? String(nextOffset) : null,
        hasMore,
      })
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

      if (EXTERNAL_DESKTOP_PREFIXES.some((prefix) => input.coordinatorSessionHandle.startsWith(prefix))) {
        return uiErr('CHANNEL_UNSUPPORTED', '外部独立桌面端无法作为主会话发起派活。')
      }
      const coordMatch = resolveSessionByHandle(input.coordinatorSessionHandle, lease)
      if (!coordMatch) {
        return uiErr('SESSION_NOT_FOUND', '未找到指定的主会话，无法提交派活清单。')
      }
      if (coordMatch.project.projectId !== proj.projectId) {
        return uiErr('OUTSIDE_PROJECT_SCOPE', '所选主会话不属于当前项目工作区，禁止跨项目派活。')
      }
      if (coordMatch.session.busyState === 'closed') {
        return uiErr('SESSION_NOT_FOUND', '所选主会话已关闭，无法提交派活清单。')
      }

      if (input.runId !== undefined) {
        if (!input.runId.trim()) {
          return uiErr('INVALID_INPUT', '任务编号不能为空。')
        }
        const existingRun = runs.get(input.runId)
        if (existingRun) {
          if (
            existingRun.summary.owner.siteId !== lease.siteId ||
            existingRun.summary.owner.userId !== lease.userId ||
            existingRun.sessionRevision !== reader.getSessionRevision()
          ) {
            return uiErr('RUN_NOT_FOUND', '指定的任务编号不属于当前登录账号或已过期，请改用新的任务编号。')
          }
          if (existingRun.summary.projectId !== proj.projectId) {
            return uiErr('OUTSIDE_PROJECT_SCOPE', '指定的任务编号不属于当前项目工作区。')
          }
          if (
            existingRun.summary.status !== 'awaiting-plan-confirm' ||
            existingRun.workers.some((w) => !TERMINAL_WORKER_STATUSES.has(w.status) || w.writeLockHeld) ||
            existingRun.workers.length > 0
          ) {
            return uiErr('INVALID_INPUT', '该任务单已有在跑、已结束或停清未确认的子任务记录，请新建任务单。')
          }
        }
      }

      const validRes = validatePlanItems(input.items, proj, lease)
      if (!validRes.ok) return validRes

      const runId = input.runId ?? nextId('run')
      const planId = nextId('plan')
      const receiptId = nextId('rcpt')
      const coordinatorSessionId = coordMatch.session.sessionId
      const analyses = analyzePlanItems(input.items, proj, lease)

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

      const existingOwned = runs.get(runId)
      const runState: InternalRunState = existingOwned ?? {
        sessionRevision: reader.getSessionRevision(),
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
        fileVersions: new Map(),
        messages: [],
        seenReportIds: new Set(),
      }

      if (existingOwned) {
        invalidateReceipts(existingOwned)
        existingOwned.summary = {
          ...existingOwned.summary,
          coordinatorSessionId,
          coordinatorSessionHandle: input.coordinatorSessionHandle,
          title: analyses[0]?.title ?? existingOwned.summary.title,
          status: 'awaiting-plan-confirm',
          updatedAt: now,
        }
      }

      runState.latestPlan = {
        planId,
        runId,
        coordinatorSessionHandle: input.coordinatorSessionHandle,
        receiptId,
        worktreesEnabled,
        createdAt: now,
        items: analyses,
      }
      runState.receipts.set(receiptId, receipt)
      runState.summary = { ...runState.summary, status: 'awaiting-plan-confirm' }
      runs.set(runId, runState)

      const detail = toRunDetail(runState)
      emit({
        type: 'run-updated',
        sessionRevision: reader.getSessionRevision(),
        run: cloneSummary(detail),
      })

      return uiOk<OrchestrationSubmitTaskPlanResult>({
        planId,
        runId,
        projectId: proj.projectId,
        stopReason: 'plan-confirmation',
        requiresCustomerConfirm: true,
        worktreesEnabled,
        items: analyses.map(clonePlanItem),
        pendingReceipt: cloneReceipt(receipt),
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
      if (run.summary.status !== 'awaiting-plan-confirm') {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '该任务清单已确认或已停止，无法重复操作。')
      }
      if (run.workers.some((w) => !TERMINAL_WORKER_STATUSES.has(w.status) || w.writeLockHeld)) {
        return uiErr('INVALID_INPUT', '当前任务单仍有未停清或持锁子任务，拒绝覆盖创建。')
      }
      if (preflightChangedRuns.has(input.runId)) {
        return uiErr('PREFLIGHT_CONTEXT_CHANGED', '账号、工作区、计费来源或权限状态已变化，已停止本次派活并保留原会话。')
      }
      const receipt = run.receipts.get(input.receiptId)
      if (!receipt || receipt.consumed || receipt.taskId !== input.planId || receipt.dispatchId !== input.planId) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '任务清单确认回执无效或已过期，请刷新清单。')
      }

      if (!input.confirmed) {
        invalidateReceipts(run)
        run.latestPlan = null
        run.workers = []
        run.summary = { ...run.summary, status: 'stopped' }
        run.lastDecisionNotice = '客户已取消本次派活，未创建任何子会话。'
        const detail = toRunDetail(run)
        emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: cloneSummary(detail) })
        return uiOk(detail)
      }

      const proj = resolveOwnedProject(run.summary.projectId, lease)
      if (!proj) {
        return uiErr('PROJECT_NOT_FOUND', '未找到对应的项目工作区。')
      }

      let rawItems: OrchestrationTaskPlanItemInput[] = run.latestPlan.items.map((item) => ({
        taskId: item.taskId,
        title: item.title,
        ownerRole: item.ownerRole,
        providerId: item.providerId,
        preferredChannel: item.preferredChannel,
        billingSourceKind: item.billingSource.kind,
        goal: item.goal,
        requirements: item.requirements,
        writeScope: {
          ...item.writeScope,
          targetFiles: [...item.writeScope.targetFiles],
        },
        dependsOnTaskIds: item.dependsOnTaskIds ? [...item.dependsOnTaskIds] : undefined,
        targetSessionHandle: item.targetSessionHandle,
      }))

      if (input.adjustments) {
        const planTaskIds = new Set(rawItems.map((i) => i.taskId))
        for (const adj of input.adjustments) {
          if (!planTaskIds.has(adj.taskId)) {
            return uiErr('TASK_NOT_FOUND', `调整清单中指定了不存在的任务编号「${adj.taskId}」。`)
          }
        }
        const nextItems: OrchestrationTaskPlanItemInput[] = []
        for (const item of rawItems) {
          const adj = input.adjustments.find((a) => a.taskId === item.taskId)
          if (adj?.removeTask) continue
          const updatedScope: OrchestrationWriteScope =
            adj?.onlyListedFiles !== undefined
              ? { ...item.writeScope, onlyListedFiles: adj.onlyListedFiles }
              : item.writeScope
          const nextHandle =
            adj?.targetSessionHandle === null ? undefined : (adj?.targetSessionHandle ?? item.targetSessionHandle)
          nextItems.push({
            ...item,
            providerId: adj?.providerId ?? item.providerId,
            preferredChannel:
              adj?.targetSessionHandle !== undefined && adj.targetSessionHandle !== item.targetSessionHandle
                ? undefined
                : item.preferredChannel,
            billingSourceKind:
              adj?.targetSessionHandle !== undefined && adj.targetSessionHandle !== item.targetSessionHandle
                ? undefined
                : item.billingSourceKind,
            requirements: adj?.requirements ?? item.requirements,
            targetSessionHandle: nextHandle,
            writeScope: updatedScope,
          })
        }
        rawItems = nextItems
      }

      const validRes = validatePlanItems(rawItems, proj, lease)
      if (!validRes.ok) return validRes

      const refreshedItems = analyzePlanItems(rawItems, proj, lease)

      for (const item of refreshedItems) {
        if (
          item.installPrecheck.installStatus === 'not-installed' ||
          item.installPrecheck.installStatus === 'community-uninstalled'
        ) {
          return uiErr('TOOL_NOT_INSTALLED', `${item.installPrecheck.providerDisplayName} 尚未安装，请先安装或调整清单。`, {
            actionHint: 'install-tool',
          })
        }
        if (item.targetSessionHandle) {
          const resolved = resolveSessionByHandle(item.targetSessionHandle, lease)
          if (!resolved) {
            return uiErr('SESSION_NOT_FOUND', `未找到指定会话 ${item.targetSessionHandle}。`)
          }
          if (resolved.project.projectId !== proj.projectId) {
            return uiErr('OUTSIDE_PROJECT_SCOPE', `指定会话 ${item.targetSessionHandle} 不属于当前项目。`)
          }
          if (resolved.session.busyState === 'closed') {
            return uiErr('SESSION_NOT_FOUND', `指定会话 ${item.targetSessionHandle} 已关闭。`)
          }
          if (!resolved.session.supportsMcpInjection) {
            return uiErr(
              'CHANNEL_UNSUPPORTED',
              resolved.session.mcpUnavailableReason ?? '该终端通道无法注入星芒编排工具且未放开原生对话替代，已拦截本次派活。',
            )
          }
        }
        const billingCheck = validateBillingSourceAvailable(item.providerId, item.billingSource.kind, lease)
        if (!billingCheck.ok) return billingCheck

        if (
          item.writeScope.mode !== 'readonly' &&
          item.effectivePermissionCeiling === 'ask' &&
          !(providerAskVerified.get(item.providerId) ?? false)
        ) {
          return uiErr(
            'PERMISSION_CEILING_UNVERIFIED',
            `${PROVIDER_DISPLAY_NAMES[item.providerId] ?? item.providerId} 询问模式尚未完成实证，不能以每次询问权限启动写入任务。`,
          )
        }
      }

      run.receipts.set(receipt.receiptId, { ...receipt, consumed: true })
      run.latestPlan = null
      run.planItemsByTaskId.clear()

      run.workers = refreshedItems.map((item) => {
        run.planItemsByTaskId.set(item.taskId, clonePlanItem(item))
        const namedExisting = Boolean(item.targetSessionHandle)
        const channel: OrchestrationSessionChannel = item.preferredChannel ?? 'native-chat'
        const handle =
          item.targetSessionHandle ??
          (channel === 'embedded-terminal'
            ? `embedded-terminal-worker-${item.providerId}-${item.taskId}-${++seq}`
            : `structured-agent-session-worker-${item.providerId}-${item.taskId}-${++seq}`)
        return {
          taskId: item.taskId,
          dispatchId: nextId('dsp'),
          title: item.title,
          ownerRole: item.ownerRole,
          providerId: item.providerId,
          providerDisplayName: PROVIDER_DISPLAY_NAMES[item.providerId] ?? item.providerId,
          billingSource: { ...item.billingSource },
          channel,
          permissionCeiling: item.effectivePermissionCeiling,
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
          waits: [
            makeWait(
              'dependency-or-lock',
              'system',
              item.waitingForDescription ?? '等待前置依赖或资源空闲',
              null,
            ),
          ],
          extraUnlistedFiles: [],
        }
      })

      run.summary = { ...run.summary, status: 'running' }
      startRunnableTasks(run, lease)
      const detail = toRunDetail(run)
      emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: cloneSummary(detail) })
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
          const effectiveScope = plan ? effectiveWriteScopeForWorker(w, plan) : undefined
          return {
            taskId: w.taskId,
            targetFiles: effectiveScope ? [...effectiveScope.targetFiles] : [],
            elapsedMs: w.elapsedMs,
          }
        })
      return uiOk<OrchestrationProgressSnapshot>({
        runId: run.summary.runId,
        status: run.summary.status,
        tasks: run.workers.map(cloneWorker),
        activeLocks,
        unlistedProjectFileEdits: run.fileChanges.filter((fc) => fc.unlistedInPlan).map(cloneFileChange),
        externalEdits: run.fileChanges.filter((fc) => fc.attribution === 'external-unknown').map(cloneFileChange),
        coordinatorSelfReminderCount: run.coordinatorSelfReminderCount,
        coordinatorSelfNeedsCustomerPrompt: run.coordinatorSelfNeedsCustomerPrompt,
        snapshotAt: nowIso(),
      })
    },

    async handleSubtaskDecision(input: OrchestrationHandleSubtaskDecisionInput) {
      return executeSubtaskDecision(input, 'customer-card')
    },

    async getFileConflictVersions(input: OrchestrationGetFileConflictVersionsInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活任务。')
      const entry = run.fileVersions.get(input.fileId)
      if (!entry) return uiErr('FILE_CONFLICT_NOT_FOUND', '未找到对应的冲突文件双版记录。')
      return uiOk<OrchestrationFileConflictVersions>({
        runId: run.summary.runId,
        fileId: entry.fileId,
        relativeFile: entry.relativeFile,
        conflictTaskId: entry.conflictTaskId,
        previousVersionStatus: entry.previousVersionStatus,
        previousVersion: { ...entry.previousVersion },
        incomingVersion: { ...entry.incomingVersion },
        resolvedChoice: entry.resolvedChoice,
        updatedAt: entry.updatedAt,
      })
    },

    async resolveFileConflict(input: OrchestrationResolveFileConflictInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      if (input.choice !== 'keep-previous' && input.choice !== 'use-incoming') {
        return uiErr('INVALID_INPUT', '请明确选择保留原来版本或改用新改版本。')
      }
      const run = resolveOwnedRun(input.runId, lease)
      if (!run) return uiErr('RUN_NOT_FOUND', '未找到对应的派活任务。')
      const entry = run.fileVersions.get(input.fileId)
      if (!entry) return uiErr('FILE_CONFLICT_NOT_FOUND', '未找到对应的冲突文件记录。')
      if (input.choice === 'keep-previous' && !entry.previousVersion.available) {
        return uiErr(
          'INVALID_INPUT',
          entry.previousVersion.unavailableNotice ?? ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE,
        )
      }

      entry.resolvedChoice = input.choice
      entry.updatedAt = nowIso()

      if (entry.conflictTaskId) {
        const wIdx = run.workers.findIndex((w) => w.taskId === entry.conflictTaskId)
        if (wIdx >= 0) {
          const w = run.workers[wIdx]!
          const nextWaits = removeWaits(
            w.waits,
            (wt) =>
              (wt.kind === 'external-edit' ||
                wt.kind === 'strict-scope-violation' ||
                wt.kind === 'file-collision') &&
              (!wt.relatedFile || wt.relatedFile === entry.relativeFile),
          )
          if (!nextWaits.some((wt) => wt.kind === 'external-edit')) {
            externalEditPausedTasks.delete(`${run.summary.runId}:${w.taskId}`)
          }
          const shouldResume =
            w.status === 'awaiting-customer' &&
            nextWaits.length === 0 &&
            w.pendingQuestion === null &&
            w.pendingReopenConfirm === null &&
            !w.unconfirmedReportHold
          run.workers[wIdx] = {
            ...w,
            status: shouldResume ? 'running' : w.status,
            waitingForLabel: shouldResume ? null : (nextWaits[0]?.label ?? w.waitingForLabel),
            waits: nextWaits,
          }
        }
      }

      const notice =
        input.choice === 'keep-previous'
          ? `已按客户选择保留 ${entry.relativeFile} 原有版本。`
          : `已按客户选择使用 ${entry.relativeFile} 新改版本。`
      run.lastDecisionNotice = notice
      const detail = toRunDetail(run)
      emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: cloneSummary(detail) })
      return uiOk<OrchestrationResolveFileConflictResult>({
        runId: run.summary.runId,
        fileId: entry.fileId,
        relativeFile: entry.relativeFile,
        choice: input.choice,
        applied: true,
        customerNotice: notice,
        run: detail,
      })
    },

    async sendMessageToSession(input: OrchestrationSendMessageInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const slot = currentSlot(lease)!
      const proj = resolveOwnedProject(input.projectId, lease)
      if (!proj) return uiErr('PROJECT_NOT_FOUND', '未找到对应的项目工作区。')
      if (!input.text.trim()) return uiErr('INVALID_INPUT', '传话内容不能为空。')
      if (EXTERNAL_DESKTOP_PREFIXES.some((prefix) => input.recipientHandle.startsWith(prefix))) {
        return uiErr('CHANNEL_UNSUPPORTED', '外部独立桌面端无法接收传话。')
      }

      const resolved = resolveSessionByHandle(input.recipientHandle, lease)
      let channel: OrchestrationSessionChannel = 'native-chat'
      if (resolved) {
        if (resolved.project.projectId !== proj.projectId) {
          return uiErr('OUTSIDE_PROJECT_SCOPE', '收件会话不属于当前项目工作区，禁止跨项目传话。')
        }
        if (resolved.session.busyState === 'closed') {
          return uiErr('SESSION_NOT_FOUND', '收件会话已关闭，传话未发出。')
        }
        channel = resolved.session.channel
      } else {
        const matched = findOwnedWorkerForMessageOrSwitch(
          proj.projectId,
          input.recipientHandle,
          lease,
          input.runId,
          input.taskId,
        )
        if (matched) {
          channel = matched.worker.channel
        } else {
          const contMeta = continuedSessions.get(`${slot}:${proj.projectId}:${input.recipientHandle}`)
          if (!contMeta) {
            return uiErr('SESSION_NOT_FOUND', '未找到目标会话，传话未发出。')
          }
          channel = contMeta.channel
        }
      }

      const now = nowIso()
      const curRev = reader.getSessionRevision()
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
      standaloneMessages.set(`${msg.messageId}:${msg.recipientHandle}`, {
        ownerSlot: slot,
        sessionRevision: curRev,
        record: cloneMessage(msg),
      })
      if (input.runId) {
        const run = resolveOwnedRun(input.runId, lease)
        if (run && run.summary.projectId === proj.projectId) {
          run.messages.push(cloneMessage(msg))
        }
      }
      emit({
        type: 'message-status-changed',
        sessionRevision: curRev,
        message: cloneMessage(msg),
      })
      return uiOk(cloneMessage(msg))
    },

    async getMessageStatus(input) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const slot = currentSlot(lease)!
      const entry = standaloneMessages.get(`${input.messageId}:${input.recipientHandle}`)
      if (!entry || entry.ownerSlot !== slot || entry.sessionRevision !== reader.getSessionRevision()) {
        return uiErr('MESSAGE_NOT_FOUND', '未找到该条消息对指定收件方的投递状态。')
      }
      return uiOk(cloneMessage(entry.record))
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
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: input.runId,
        worker: cloneWorker(next),
      })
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
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: input.runId,
        worker: cloneWorker(next),
      })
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
      let originalConversationPreserved = false
      let coordinatorNotified = false
      let releasedAnyLock = false

      if (input.taskId) {
        const idx = run.workers.findIndex((w) => w.taskId === input.taskId)
        if (idx < 0) return uiErr('TASK_NOT_FOUND', '未找到要停止的子任务。')
        const worker = run.workers[idx]!
        invalidateReceipts(run, (r) => r.taskId === worker.taskId)
        if (worker.status !== 'stopping-unconfirmed') {
          releasedAnyLock = worker.writeLockHeld || worker.namedExistingSession
          externalEditPausedTasks.delete(`${run.summary.runId}:${worker.taskId}`)
          run.workers[idx] = {
            ...worker,
            status: 'stopped-by-customer',
            writeLockHeld: false,
            pendingQuestion: null,
            pendingReopenConfirm: null,
            unconfirmedReportHold: false,
            waitingForLabel: null,
            waits: [],
          }
          if (worker.ownerRole === 'coordinator-self') {
            run.coordinatorSelfNeedsCustomerPrompt = false
          }
          stoppedTaskIds.push(worker.taskId)
          if (worker.namedExistingSession || input.stopDispatchOnlyForBorrowedSession) {
            originalConversationPreserved = true
          }
          coordinatorNotified = true
          run.lastDecisionNotice = `#${worker.taskId} 子任务已由客户手动停止（保留已有改动/输出）`
        }
      } else {
        if (run.latestPlan) {
          invalidateReceipts(run, (r) => r.taskId === run.latestPlan!.planId)
          run.latestPlan = null
        }
        if (input.includeActiveWorkers) {
          for (let i = 0; i < run.workers.length; i += 1) {
            const w = run.workers[i]!
            invalidateReceipts(run, (r) => r.taskId === w.taskId)
            if (w.status !== 'stopping-unconfirmed' && !TERMINAL_WORKER_STATUSES.has(w.status)) {
              if (w.writeLockHeld || w.namedExistingSession) releasedAnyLock = true
              externalEditPausedTasks.delete(`${run.summary.runId}:${w.taskId}`)
              run.workers[i] = {
                ...w,
                status: 'stopped-by-customer',
                writeLockHeld: false,
                pendingQuestion: null,
                pendingReopenConfirm: null,
                unconfirmedReportHold: false,
                waitingForLabel: null,
                waits: [],
              }
              stoppedTaskIds.push(w.taskId)
              if (w.namedExistingSession || input.stopDispatchOnlyForBorrowedSession) {
                originalConversationPreserved = true
              }
            }
          }
          run.coordinatorSelfNeedsCustomerPrompt = false
        } else {
          for (const w of run.workers) {
            if (w.status === 'stopping-unconfirmed') {
              invalidateReceipts(run, (r) => r.taskId === w.taskId)
            }
          }
        }

        const hasRemainingUnfinishedWorkers = run.workers.some((w) => !TERMINAL_WORKER_STATUSES.has(w.status))
        if (hasRemainingUnfinishedWorkers) {
          run.summary = { ...run.summary, status: 'running' }
        } else {
          invalidateReceipts(run)
          run.summary = { ...run.summary, status: 'stopped' }
        }
      }

      if (releasedAnyLock) {
        scheduleProjectQueuedRuns(run.summary.projectId, run, lease, { excludePrimaryRun: true })
      }

      // 统一以 run 内全部 stopping-unconfirmed 汇总停清状态，保证外层与内嵌 run.allWorkersConfirmedStopped 完全一致
      const unconfirmedTaskIds = run.workers
        .filter((w) => w.status === 'stopping-unconfirmed')
        .map((w) => w.taskId)
      const allConfirmed = unconfirmedTaskIds.length === 0
      const customerStatusNotice = allConfirmed
        ? coordinatorNotified
          ? run.lastDecisionNotice ?? '已停止指定子任务并通知主会话，原有对话与文件改动已保留。'
          : '已确认停止相关任务，已改动文件与对话记录全部保留。'
        : `仍有 ${unconfirmedTaskIds.length} 项子任务处于停清待确认状态，尚未全部停止。`

      const detail = toRunDetail(run)
      emit({ type: 'run-updated', sessionRevision: reader.getSessionRevision(), run: cloneSummary(detail) })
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
      if (
        run.summary.status === 'stopped' ||
        run.summary.status === 'completed' ||
        run.summary.status === 'failed'
      ) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '当前派活任务已停止或已结束，不能再新开子会话。')
      }

      const idx = run.workers.findIndex((w) => w.taskId === input.taskId)
      if (idx < 0) return uiErr('TASK_NOT_FOUND', '未找到对应的子任务。')
      const worker = run.workers[idx]!
      if (worker.status !== 'awaiting-customer' || !worker.pendingReopenConfirm) {
        return uiErr('INVALID_INPUT', '当前没有等待确认的重开新会话请求。')
      }
      if (worker.pendingReopenConfirm.dispatchId !== input.dispatchId || worker.dispatchId !== input.dispatchId) {
        return uiErr('RECEIPT_INVALID_OR_EXPIRED', '该重开确认的派单编号已过期或已被新轮次取代。')
      }

      if (!input.confirmed) {
        invalidateReceipts(run, (r) => r.taskId === worker.taskId)
        externalEditPausedTasks.delete(`${run.summary.runId}:${worker.taskId}`)
        const retiredDispatchId = nextId('dsp')
        const stoppedWorker: OrchestrationWorkerNode = {
          ...worker,
          dispatchId: retiredDispatchId,
          pendingReopenConfirm: null,
          pendingQuestion: null,
          status: 'stopped-by-customer',
          writeLockHeld: false,
          waitingForLabel: null,
          waits: [],
        }
        run.workers[idx] = stoppedWorker
        scheduleProjectQueuedRuns(run.summary.projectId, run, lease, { excludePrimaryRun: true })
        const detail = toRunDetail(run)
        emit({
          type: 'worker-updated',
          sessionRevision: reader.getSessionRevision(),
          runId: input.runId,
          worker: cloneWorker(stoppedWorker),
        })
        return uiOk<OrchestrationConfirmFreshReopenResult>({
          runId: input.runId,
          taskId: input.taskId,
          dispatchId: retiredDispatchId,
          startedNewSession: false,
          preservedOriginalHistory: true,
          labeledAsOriginalConversation: false,
          customerNotice: '已取消新开会话，原会话记录完整保留。',
          run: detail,
        })
      }

      if (preflightChangedRuns.has(run.summary.runId)) {
        return uiErr('PREFLIGHT_CONTEXT_CHANGED', '账号、工作区、计费来源或权限状态已变化，已拦截重开新会话。')
      }

      const proj = resolveOwnedProject(run.summary.projectId, lease)
      if (!proj) return uiErr('PROJECT_NOT_FOUND', '未找到对应的项目工作区。')

      const livePrecheck = installStatusFor(worker.providerId, worker.channel)
      if (
        livePrecheck.installStatus === 'not-installed' ||
        livePrecheck.installStatus === 'community-uninstalled'
      ) {
        return uiErr('TOOL_NOT_INSTALLED', `${livePrecheck.providerDisplayName} 当前未安装，无法重开执行。`, {
          actionHint: 'install-tool',
        })
      }

      const billingRes = validateBillingSourceAvailable(worker.providerId, worker.billingSource.kind, lease)
      if (!billingRes.ok) return billingCheckFail(billingRes)

      const planItem = run.planItemsByTaskId.get(worker.taskId)
      const effectiveScope = planItem ? effectiveWriteScopeForWorker(worker, planItem) : undefined
      if (
        effectiveScope &&
        effectiveScope.mode !== 'readonly' &&
        worker.permissionCeiling === 'ask' &&
        !(providerAskVerified.get(worker.providerId) ?? false)
      ) {
        return uiErr('PERMISSION_CEILING_UNVERIFIED', '询问模式尚未实证，暂不能重开执行写入任务。')
      }

      invalidateReceipts(run, (r) => r.taskId === worker.taskId)

      const nextDispatchId = nextId('dsp')
      const lockConflictReason = effectiveScope
        ? hasLockConflictForTask(run, worker.taskId, effectiveScope, worker.providerId, proj, lease)
        : null

      if (lockConflictReason) {
        const queuedWorker: OrchestrationWorkerNode = {
          ...worker,
          dispatchId: nextDispatchId,
          namedExistingSession: false,
          namedSessionBadge: null,
          pendingReopenConfirm: null,
          pendingQuestion: null,
          unconfirmedReportHold: false,
          formalReportReceived: false,
          informalFallbackReport: false,
          status: 'queued',
          writeLockHeld: false,
          waitingForLabel: lockConflictReason,
          waits: [makeWait('dependency-or-lock', 'system', lockConflictReason, null)],
          currentRound: worker.currentRound + 1,
          reworkCount: worker.reworkCount + 1,
        }
        run.workers[idx] = queuedWorker
        const detail = toRunDetail(run)
        emit({
          type: 'worker-updated',
          sessionRevision: reader.getSessionRevision(),
          runId: input.runId,
          worker: cloneWorker(queuedWorker),
        })
        return uiOk<OrchestrationConfirmFreshReopenResult>({
          runId: input.runId,
          taskId: input.taskId,
          dispatchId: nextDispatchId,
          startedNewSession: false,
          preservedOriginalHistory: true,
          labeledAsOriginalConversation: false,
          customerNotice: '已确认重开需求，因目标文件写锁正被占用，已排入队列等待解锁后再新开会话（非原对话）。',
          run: detail,
        })
      }

      const newSessionHandle =
        worker.channel === 'embedded-terminal'
          ? `embedded-terminal-reopened-${worker.providerId}-${worker.taskId}-${++seq}`
          : `structured-agent-session-reopened-${worker.providerId}-${worker.taskId}-${++seq}`

      const nextWorker: OrchestrationWorkerNode = {
        ...worker,
        dispatchId: nextDispatchId,
        targetSessionHandle: newSessionHandle,
        namedExistingSession: false,
        namedSessionBadge: null,
        pendingReopenConfirm: null,
        pendingQuestion: null,
        unconfirmedReportHold: false,
        formalReportReceived: false,
        informalFallbackReport: false,
        status: 'reworking',
        writeLockHeld: Boolean(effectiveScope && effectiveScope.mode !== 'readonly'),
        waitingForLabel: null,
        waits: [],
        currentRound: worker.currentRound + 1,
        reworkCount: worker.reworkCount + 1,
      }
      run.workers[idx] = nextWorker
      const detail = toRunDetail(run)
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId: input.runId,
        worker: cloneWorker(nextWorker),
      })
      return uiOk<OrchestrationConfirmFreshReopenResult>({
        runId: input.runId,
        taskId: input.taskId,
        dispatchId: nextDispatchId,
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

    async getContinueOptions(input: OrchestrationGetContinueOptionsInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const slot = currentSlot(lease)!
      const curRev = reader.getSessionRevision()
      const handle = input.sessionHandle.trim()
      if (!handle) {
        return uiErr('INVALID_INPUT', '会话标识不能为空。')
      }
      if (EXTERNAL_DESKTOP_PREFIXES.some((prefix) => handle.startsWith(prefix))) {
        return uiErr('CHANNEL_UNSUPPORTED', '外部独立桌面端不支持在星芒内继续或跨 AI 切换。')
      }

      let foundProjectId: string | null = null
      let currentProviderId: string | null = null
      let currentChannel: OrchestrationSessionChannel | null = null
      let currentBillingKind: OrchestrationBillingSourceKind | null = null

      const resolved = resolveSessionByHandle(handle, lease)
      if (resolved) {
        if (resolved.session.busyState === 'closed') {
          return uiErr('SESSION_NOT_FOUND', '原会话已关闭，无法获取继续选项。')
        }
        foundProjectId = resolved.project.projectId
        currentProviderId = resolved.session.providerId
        currentChannel = resolved.session.channel
        currentBillingKind = resolved.session.billingSource.kind
      } else {
        for (const run of runs.values()) {
          if (!isRunOwnedByCurrentSession(run)) continue
          const matchedWorker = run.workers.find((w) => w.targetSessionHandle === handle)
          if (matchedWorker) {
            foundProjectId = run.summary.projectId
            currentProviderId = matchedWorker.providerId
            currentChannel = matchedWorker.channel
            currentBillingKind = matchedWorker.billingSource.kind
            break
          }
        }
        if (!foundProjectId) {
          for (const proj of projects.values()) {
            if (proj.ownerSlot !== slot) continue
            const cont = continuedSessions.get(`${slot}:${proj.projectId}:${handle}`)
            if (cont) {
              foundProjectId = proj.projectId
              currentProviderId = cont.providerId
              currentChannel = cont.channel
              currentBillingKind = cont.billingSourceKind
              break
            }
          }
        }
      }

      if (!foundProjectId || !currentProviderId || !currentChannel || !currentBillingKind) {
        return uiErr('SESSION_NOT_FOUND', '未找到对应的有效会话，无法获取继续选项。')
      }
      const sourceSegSlot = `${slot}:${foundProjectId}:${handle}`
      if (supersededSwitchHandles.has(sourceSegSlot)) {
        return uiErr('PREFLIGHT_CONTEXT_CHANGED', '该会话已通过切换开启了继任会话，请改用新会话标识。')
      }

      // 使同一会话此前尚未消费的旧候选失效，确保 candidateId 一次性且严格匹配当前状态
      for (const existing of issuedSwitchCandidates.values()) {
        if (existing.ownerSlot === slot && existing.sessionHandle === handle && !existing.consumed) {
          existing.consumed = true
        }
      }

      const hasFunds = reader.hasAvailableFunds ? reader.hasAvailableFunds() : true
      const ownDeepSeek = reader.isOwnDeepSeekCredentialConfigured
        ? reader.isOwnDeepSeekCredentialConfigured(lease)
        : false
      const currentSegmentIndex = sessionSegmentCounters.get(sourceSegSlot) ?? 1

      interface RawSwitchPoolItem {
        readonly providerId: string
        readonly displayName: string
        readonly channel: OrchestrationSessionChannel
        readonly billingSource: OrchestrationBillingSourceInfo
      }

      const rawNonXingmangCandidates: RawSwitchPoolItem[] = [
        {
          providerId: 'claude',
          displayName: 'Claude Code',
          channel: 'embedded-terminal',
          billingSource: makeBillingInfo('official-account', lease.siteId),
        },
        {
          providerId: 'codex',
          displayName: 'Codex',
          channel: 'embedded-terminal',
          billingSource: makeBillingInfo('official-account', lease.siteId),
        },
      ]
      if (ownDeepSeek) {
        rawNonXingmangCandidates.push({
          providerId: 'dsh',
          displayName: 'DeepSeek Harness',
          channel: 'native-chat',
          billingSource: makeBillingInfo('customer-own-deepseek', lease.siteId),
        })
      }

      const rawXingmangPool: readonly RawSwitchPoolItem[] = [
        {
          providerId: 'claude',
          displayName: 'Claude Code',
          channel: 'native-chat',
          billingSource: makeBillingInfo('xingmang-account', lease.siteId),
        },
        {
          providerId: 'codex',
          displayName: 'Codex',
          channel: 'native-chat',
          billingSource: makeBillingInfo('xingmang-account', lease.siteId),
        },
        ...rawNonXingmangCandidates,
      ]

      const issueCandidate = (c: RawSwitchPoolItem): OrchestrationSwitchCandidate => {
        const candidateId = nextId('cand')
        issuedSwitchCandidates.set(candidateId, {
          candidateId,
          ownerSlot: slot,
          sessionRevision: curRev,
          sessionHandle: handle,
          projectId: foundProjectId!,
          sourceSegmentIndex: currentSegmentIndex,
          sourceProviderId: currentProviderId!,
          sourceChannel: currentChannel!,
          targetProviderId: c.providerId,
          targetChannel: c.channel,
          targetBillingSourceKind: c.billingSource.kind,
          consumed: false,
        })
        return {
          candidateId,
          providerId: c.providerId,
          displayName: c.displayName,
          channel: c.channel,
          billingSource: { ...c.billingSource },
          sourceChangedNotice: formatSourceChangedNotice(c.billingSource.kind, currentBillingKind!),
        }
      }

      const isInstalledAndDifferent = (c: RawSwitchPoolItem): boolean =>
        c.providerId !== currentProviderId &&
        installStatusFor(c.providerId, c.channel).installStatus === 'installed'

      const nonXingmangCandidates = rawNonXingmangCandidates
        .filter(isInstalledAndDifferent)
        .map(issueCandidate)
      const generalCandidates = (hasFunds ? rawXingmangPool : rawNonXingmangCandidates)
        .filter(isInstalledAndDifferent)
        .map(issueCandidate)

      const providerLabel = PROVIDER_DISPLAY_NAMES[currentProviderId] ?? currentProviderId
      const interruption = sessionInterruptionStates.get(`${slot}:${handle}`) ?? null

      if (!interruption || interruption.category === null) {
        return uiOk<OrchestrationContinueOptionsResult>({
          sessionHandle: handle,
          interruptionKind: null,
          providerId: currentProviderId,
          customerMessage: null,
          lastStepState: null,
          lastStepNotice: null,
          allowRetry: false,
          allowTopup: false,
          allowSwitchProvider: generalCandidates.length > 0,
          switchCandidates: generalCandidates,
          autoSwitched: false,
        })
      }

      if (interruption.category === 'local-network-offline') {
        return uiOk<OrchestrationContinueOptionsResult>({
          sessionHandle: handle,
          interruptionKind: 'local-network-offline',
          providerId: currentProviderId,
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

      if (interruption.category === 'insufficient-balance') {
        const isXingmang = currentBillingKind === 'xingmang-account'
        const nonBalanceCandidates = nonXingmangCandidates.filter((c) => !c.billingSource.deductsXingmangBalance)
        return uiOk<OrchestrationContinueOptionsResult>({
          sessionHandle: handle,
          interruptionKind: 'insufficient-balance',
          providerId: currentProviderId,
          customerMessage: isXingmang
            ? `${providerLabel} 当前星芒账号可用额度不足，可充值后从停下处继续。`
            : `${providerLabel} 当前外部账号或自有凭据额度不足，请检查对应账号后重试，不扣星芒余额。`,
          lastStepState: 'confirmed',
          lastStepNotice: '已完成部分与历史对话已保留。',
          allowRetry: true,
          allowTopup: isXingmang,
          allowSwitchProvider: nonBalanceCandidates.length > 0,
          switchCandidates: nonBalanceCandidates,
          autoSwitched: false,
        })
      }

      if (interruption.category === 'unknown-error') {
        return uiOk<OrchestrationContinueOptionsResult>({
          sessionHandle: handle,
          interruptionKind: 'unknown-error',
          providerId: currentProviderId,
          customerMessage: `${providerLabel} 出错了：${interruption.detailSummary || '请查看当前排障摘要后重试或改选其他已装工具。'}`,
          lastStepState: 'unconfirmed-no-auto-retry',
          lastStepNotice: '最后一步状态未确认，不会自动重做。',
          allowRetry: true,
          allowTopup: false,
          allowSwitchProvider: generalCandidates.length > 0,
          switchCandidates: generalCandidates,
          autoSwitched: false,
        })
      }

      const reasonLabel =
        interruption.category === 'service-unreachable'
          ? `${providerLabel} 当前无法连上对应服务`
          : interruption.category === 'service-busy'
            ? `${providerLabel} 当前服务繁忙`
            : `${providerLabel} 当前没有可用账号`

      return uiOk<OrchestrationContinueOptionsResult>({
        sessionHandle: handle,
        interruptionKind: interruption.category,
        providerId: currentProviderId,
        customerMessage: `${reasonLabel}，可重试或手动改用其他已装 AI 接着做。`,
        lastStepState: 'unconfirmed-no-auto-retry',
        lastStepNotice: '最后一步状态未确认，不会自动补跑。',
        allowRetry: true,
        allowTopup: false,
        allowSwitchProvider: generalCandidates.length > 0,
        switchCandidates: generalCandidates,
        autoSwitched: false,
      })
    },

    async switchProviderContinue(input: OrchestrationProviderSwitchInput) {
      const lease = requireAuth()
      if (!lease) return unauthErr()
      const slot = currentSlot(lease)!
      const curRev = reader.getSessionRevision()
      const handle = input.sessionHandle.trim()
      if (!handle || !input.candidateId.trim()) {
        return uiErr('INVALID_INPUT', '会话标识与切换候选编号均不能为空。')
      }
      if (EXTERNAL_DESKTOP_PREFIXES.some((prefix) => handle.startsWith(prefix))) {
        return uiErr('CHANNEL_UNSUPPORTED', '外部独立桌面端不支持跨 AI 切换续接。')
      }

      const cand = issuedSwitchCandidates.get(input.candidateId)
      if (
        !cand ||
        cand.consumed ||
        cand.ownerSlot !== slot ||
        cand.sessionRevision !== curRev ||
        cand.sessionHandle !== handle
      ) {
        return uiErr('CANDIDATE_INVALID_OR_EXPIRED', '所选切换候选已过期、已使用或与当前会话不匹配，请重新获取继续选项。')
      }

      const proj = resolveOwnedProject(cand.projectId, lease)
      if (!proj) return uiErr('PROJECT_NOT_FOUND', '未找到对应的项目工作区。')

      const sourceSegSlot = `${slot}:${proj.projectId}:${handle}`
      if (supersededSwitchHandles.has(sourceSegSlot)) {
        return uiErr('CANDIDATE_INVALID_OR_EXPIRED', '原会话已开启继任会话，请改用新会话重新获取选项。')
      }

      let sourceChannel: OrchestrationSessionChannel | null = null
      let sourceProviderId: string | null = null
      let sourceCeiling: ChatPermissionMode | null = null
      let matchedProjectSessionIdx = -1
      let matchedWorkerMatch: { readonly run: InternalRunState; readonly workerIdx: number } | null = null
      const matchedContinued = continuedSessions.get(sourceSegSlot)

      const resolved = resolveSessionByHandle(handle, lease)
      if (resolved) {
        if (resolved.project.projectId !== proj.projectId) {
          return uiErr('OUTSIDE_PROJECT_SCOPE', '所选源会话不属于当前项目工作区。')
        }
        if (resolved.session.busyState === 'closed') {
          return uiErr('SESSION_NOT_FOUND', '原会话已关闭，无法在此会话中继续切换。')
        }
        sourceChannel = resolved.session.channel
        sourceProviderId = resolved.session.providerId
        sourceCeiling = resolved.session.effectivePermissionCeiling
        matchedProjectSessionIdx = proj.sessions.findIndex((s) => s.dispatchTargetHandle === handle)
      } else {
        const workerMatch = findOwnedWorkerForMessageOrSwitch(proj.projectId, handle, lease)
        if (workerMatch) {
          const wIdx = workerMatch.run.workers.findIndex((w) => w.taskId === workerMatch.worker.taskId)
          sourceChannel = workerMatch.worker.channel
          sourceProviderId = workerMatch.worker.providerId
          sourceCeiling = workerMatch.worker.permissionCeiling
          matchedWorkerMatch = { run: workerMatch.run, workerIdx: wIdx }
        } else if (matchedContinued) {
          sourceChannel = matchedContinued.channel
          sourceProviderId = matchedContinued.providerId
          sourceCeiling = matchedContinued.effectivePermissionCeiling
        }
      }

      if (!sourceChannel || !sourceCeiling || !sourceProviderId) {
        return uiErr('SESSION_NOT_FOUND', '未找到要换 AI 接着做的原会话，请重新选择有效会话。')
      }
      const liveSegmentIndex = sessionSegmentCounters.get(sourceSegSlot) ?? 1
      if (sourceProviderId !== cand.sourceProviderId || liveSegmentIndex !== cand.sourceSegmentIndex) {
        return uiErr('CANDIDATE_INVALID_OR_EXPIRED', '原会话状态已发生推进或变更，该切换候选已失效，请重新获取继续选项。')
      }

      const billingCheck = validateBillingSourceAvailable(
        cand.targetProviderId,
        cand.targetBillingSourceKind,
        lease,
      )
      if (!billingCheck.ok) return billingCheck

      const targetChannel = cand.targetChannel
      const targetPrecheck = installStatusFor(cand.targetProviderId, targetChannel)
      if (
        targetPrecheck.installStatus === 'not-installed' ||
        targetPrecheck.installStatus === 'community-uninstalled'
      ) {
        return uiErr(
          'TOOL_NOT_INSTALLED',
          `${targetPrecheck.providerDisplayName} 在${targetChannel === 'embedded-terminal' ? '内置终端' : '原生对话'}通道尚未安装，请先安装或改选其他已装 AI 工具。`,
          { actionHint: 'install-tool' },
        )
      }

      // 消费该会话下本次及同批已签发的候选，防止复用
      for (const item of issuedSwitchCandidates.values()) {
        if (item.ownerSlot === slot && item.sessionHandle === handle) {
          item.consumed = true
        }
      }

      const cappedRequested = minStrictPermission(input.requestedPermissionMode, sourceCeiling)
      const { applied } = clampPermissionCeiling(cappedRequested, cand.targetProviderId)
      const downgraded = applied !== input.requestedPermissionMode

      const interruptionCfg = sessionInterruptionStates.get(`${slot}:${handle}`)
      sessionInterruptionStates.delete(`${slot}:${handle}`)

      const continuationMode: OrchestrationProviderSwitchResult['continuationMode'] =
        sourceChannel === 'native-chat' && targetChannel === 'native-chat'
          ? 'same-conversation'
          : 'new-session-with-summary'
      const omittedEarly =
        (interruptionCfg?.transcriptTotalChars ?? 0) > ORCHESTRATION_HANDOFF_BUDGETS.inlineTranscriptMaxChars
      const terminalSource: OrchestrationProviderSwitchResult['terminalContinuationSource'] =
        targetChannel === 'native-chat' && sourceChannel === 'native-chat'
          ? 'none'
          : sourceChannel === 'native-chat'
            ? 'transcript-summary'
            : interruptionCfg?.terminalHasTranscript
              ? 'transcript-summary'
              : 'screen-scrollback-only'

      const droppedItems: string[] = [
        '原 AI 产生的所有思考与推理过程（已 100% 丢弃，不传给新 AI）',
        '进行中的终端进程环境、工具状态与未决交互按钮（仅保留只读记录）',
        '旧工具的专用模型选项与专属参数已各自重置',
      ]
      if (interruptionCfg?.hadHistoricalImages) {
        droppedItems.push('历史图片及对方不支持的内容不会直接传给新 AI，请需要看图时再发送一次')
      }
      if (omittedEarly) {
        droppedItems.push('较早的部分历史对话超出摘要预算，已在上下文中标注省略')
      }

      const targetHandle =
        continuationMode === 'same-conversation'
          ? handle
          : targetChannel === 'embedded-terminal'
            ? `embedded-terminal-${cand.targetProviderId}-continued-${++seq}`
            : `structured-agent-session-${cand.targetProviderId}-continued-${++seq}`
      const toDisplayName = PROVIDER_DISPLAY_NAMES[cand.targetProviderId] ?? cand.targetProviderId
      const billingSource = makeBillingInfo(cand.targetBillingSourceKind, lease.siteId)

      const nextSegmentIndex = liveSegmentIndex + 1
      const targetSegSlot = `${slot}:${proj.projectId}:${targetHandle}`
      sessionSegmentCounters.set(sourceSegSlot, nextSegmentIndex)
      sessionSegmentCounters.set(targetSegSlot, nextSegmentIndex)

      if (continuationMode === 'new-session-with-summary') {
        supersededSwitchHandles.add(sourceSegSlot)
      }

      if (matchedProjectSessionIdx >= 0 && continuationMode === 'same-conversation') {
        const curSession = proj.sessions[matchedProjectSessionIdx]!
        proj.sessions[matchedProjectSessionIdx] = {
          ...curSession,
          providerId: cand.targetProviderId,
          providerDisplayName: toDisplayName,
          billingSource,
          effectivePermissionCeiling: applied,
        }
      }
      if (matchedWorkerMatch && matchedWorkerMatch.workerIdx >= 0) {
        const curWorker = matchedWorkerMatch.run.workers[matchedWorkerMatch.workerIdx]!
        matchedWorkerMatch.run.workers[matchedWorkerMatch.workerIdx] = {
          ...curWorker,
          providerId: cand.targetProviderId,
          providerDisplayName: toDisplayName,
          channel: targetChannel,
          billingSource,
          permissionCeiling: applied,
          targetSessionHandle: targetHandle,
          namedExistingSession: continuationMode === 'same-conversation' ? curWorker.namedExistingSession : false,
          namedSessionBadge: continuationMode === 'same-conversation' ? curWorker.namedSessionBadge : null,
        }
      }
      continuedSessions.set(targetSegSlot, {
        projectId: proj.projectId,
        channel: targetChannel,
        effectivePermissionCeiling: applied,
        providerId: cand.targetProviderId,
        billingSourceKind: cand.targetBillingSourceKind,
      })

      return uiOk<OrchestrationProviderSwitchResult>({
        switched: true,
        sourceSessionHandle: handle,
        targetSessionHandle: targetHandle,
        continuationMode,
        channel: targetChannel,
        permissionModeApplied: applied,
        permissionDowngraded: downgraded,
        billingSegment: {
          segmentIndex: nextSegmentIndex,
          providerId: cand.targetProviderId,
          billingSource,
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
            ? `已在当前对话内切换至 ${toDisplayName} 接着做${downgraded ? '（权限已按原上限与目标工具上限保守收紧）' : ''}。`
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

  function billingCheckFail(res: UiResult<true, OrchestrationErrorCode>): UiResult<never, OrchestrationErrorCode> {
    if (res.ok) {
      return uiErr('PREFLIGHT_CONTEXT_CHANGED', '计费来源状态校验未通过。')
    }
    return res
  }

  return {
    service,
    resetStateForAccountSwitch(_previousRevision: number) {
      for (const run of runs.values()) {
        invalidateReceipts(run)
        run.latestPlan = null
        run.coordinatorSelfReminderCount = 0
        run.coordinatorSelfNeedsCustomerPrompt = false
        run.workers = run.workers.map((w) =>
          TERMINAL_WORKER_STATUSES.has(w.status)
            ? w
            : {
                ...w,
                status: 'stopped-by-customer',
                writeLockHeld: false,
                pendingQuestion: null,
                pendingReopenConfirm: null,
                unconfirmedReportHold: false,
                waitingForLabel: null,
              },
        )
        run.summary = {
          ...run.summary,
          status:
            run.summary.status === 'completed' || run.summary.status === 'failed'
              ? run.summary.status
              : 'stopped',
          updatedAt: nowIso(),
        }
      }
      preflightChangedRuns.clear()
      sessionSegmentCounters.clear()
      continuedSessions.clear()
      supersededSwitchHandles.clear()
      customerOnlyReceipts.clear()
      externalEditPausedTasks.clear()
      sessionInterruptionStates.clear()
      issuedSwitchCandidates.clear()
      activeDispatchRevision = null
      sameRevisionQueue = []
    },
    broadcastAccountReset(lease: UiAccountLease | null, targetRevision: number) {
      if (reader.getSessionRevision() !== targetRevision) return
      emit({
        type: 'account-scope-reset',
        sessionRevision: targetRevision,
        lease: lease ? { ...lease } : null,
      })
    },
    listRunsSnapshot() {
      const lease = reader.getLease()
      if (!lease) return []
      const curRev = reader.getSessionRevision()
      return [...runs.values()]
        .filter(
          (r) =>
            r.summary.owner.siteId === lease.siteId &&
            r.summary.owner.userId === lease.userId &&
            r.sessionRevision === curRev,
        )
        .map((r) => toRunDetail(r))
    },
    setWatcherHealth(projectId, health) {
      const lease = reader.getLease()
      const proj = projects.get(projectId)
      if (proj && (!lease || proj.ownerSlot === currentSlot(lease))) {
        proj.watcherHealth = health
      }
    },
    setProviderInstallStatus(providerId, status, channel) {
      const slot = channel ? `${providerId}:${channel}` : providerId
      providerInstallOverrides.set(slot, status)
    },
    setProviderAskVerified(providerId, verified) {
      providerAskVerified.set(providerId, verified)
    },
    setPreflightContextChanged(runId, changed) {
      const run = runs.get(runId)
      if (changed) {
        if (!run || !isRunOwnedByCurrentSession(run)) return
        preflightChangedRuns.add(runId)
      } else {
        preflightChangedRuns.delete(runId)
      }
    },
    setCoordinatorSelfBusy(runId, busy) {
      const run = runs.get(runId)
      if (!run || !isRunOwnedByCurrentSession(run)) return
      run.coordinatorSelfBusy = busy
    },
    setSessionInterruptionState(sessionHandle, config) {
      const lease = reader.getLease()
      const slot = currentSlot(lease)
      if (!slot) return
      const tag = `${slot}:${sessionHandle.trim()}`
      if (config === null) {
        sessionInterruptionStates.delete(tag)
      } else {
        sessionInterruptionStates.set(tag, { ...config })
      }
    },
    simulateCoordinatorDecision(input) {
      return executeSubtaskDecision(input, 'coordinator-tool')
    },
    triggerCoordinatorSelfEndOfTurn(runId, taskId) {
      const run = runs.get(runId)
      if (!run || !isRunOwnedByCurrentSession(run)) return false
      if (run.summary.status === 'stopped' || run.summary.status === 'completed' || run.summary.status === 'failed') {
        return false
      }
      const worker = run.workers.find((w) => w.taskId === taskId && w.ownerRole === 'coordinator-self')
      if (!worker || TERMINAL_WORKER_STATUSES.has(worker.status)) return false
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
      if (!run || !isRunOwnedByCurrentSession(run)) return null
      if (
        run.summary.status === 'stopped' ||
        run.summary.status === 'completed' ||
        run.summary.status === 'failed' ||
        run.summary.status === 'awaiting-plan-confirm'
      ) {
        return null
      }
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return null
      const worker = run.workers[idx]!
      if (options?.dispatchId !== undefined && options.dispatchId !== worker.dispatchId) {
        return null
      }
      if (options?.round !== undefined && options.round !== worker.currentRound) {
        return null
      }

      const isFormal = options?.formal ?? true
      // 允许接收交回：仅在 running / reworking 且无阻塞等待时接受第一份正式结果，或为仅有非正式兜底的任务补全正式正文
      if (worker.status === 'awaiting-coordinator-review') {
        if (isFormal && worker.informalFallbackReport && !worker.formalReportReceived) {
          const reportId = options?.reportId ?? nextId('rep')
          const dedupId = `${worker.dispatchId}:${reportId}`
          if (run.seenReportIds.has(dedupId)) {
            return null
          }
          run.seenReportIds.add(dedupId)
          run.workers[idx] = {
            ...worker,
            formalReportReceived: true,
            reportSummary,
          }
        }
        return null
      }

      if (
        (worker.status !== 'running' && worker.status !== 'reworking') ||
        worker.pendingReopenConfirm !== null ||
        (worker.pendingQuestion !== null && worker.pendingQuestion.stopReason !== null)
      ) {
        return null
      }

      const reportId = options?.reportId ?? nextId('rep')
      const dedupId = `${worker.dispatchId}:${reportId}`
      if (run.seenReportIds.has(dedupId)) {
        return null
      }
      run.seenReportIds.add(dedupId)

      if (options?.sameSecondRefusal) {
        invalidateReceipts(run, (r) => r.taskId === taskId)
        const nextWorker: OrchestrationWorkerNode = {
          ...worker,
          status: 'awaiting-customer',
          pendingQuestion: null,
          formalReportReceived: false,
          unconfirmedReportHold: true,
          reportSummary,
          waits: upsertWait(
            worker.waits,
            makeWait('unconfirmed-report', 'customer', '同秒交回归属核对保留中，等待客户决定', null),
          ),
        }
        run.workers[idx] = nextWorker
        emit({
          type: 'worker-updated',
          sessionRevision: reader.getSessionRevision(),
          runId,
          worker: cloneWorker(nextWorker),
        })
        return null
      }

      invalidateReceipts(run, (r) => r.taskId === taskId)
      const rcpt: OrchestrationHostReceipt = {
        receiptId: nextId('rcpt'),
        runId,
        taskId,
        dispatchId: worker.dispatchId,
        round: worker.currentRound,
        coordinatorSessionId: run.summary.coordinatorSessionId,
        expectedActions:
          worker.ownerRole === 'coordinator-self' ? ['complete-coordinator-self', 'approve'] : ['approve', 'rework'],
        consumed: false,
      }
      run.receipts.set(rcpt.receiptId, rcpt)
      const clearedQuestionWaits = removeWaits(worker.waits, (wt) => wt.kind === 'question')
      const updatedWorker: OrchestrationWorkerNode = {
        ...worker,
        status: 'awaiting-coordinator-review',
        pendingQuestion: null,
        waitingForLabel: null,
        formalReportReceived: isFormal,
        informalFallbackReport: !isFormal,
        reportSummary: isFormal ? reportSummary : `${reportSummary}（没有正式交回）`,
        waits: upsertWait(
          clearedQuestionWaits,
          makeWait('coordinator-review', 'coordinator', '等待主会话验收', rcpt.receiptId),
        ),
      }
      run.workers[idx] = updatedWorker
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId,
        worker: cloneWorker(updatedWorker),
      })
      return cloneReceipt(rcpt)
    },
    simulateWorkerAskQuestion(runId, taskId, prompt, stopReason = null) {
      const run = runs.get(runId)
      if (!run || !isRunOwnedByCurrentSession(run)) return null
      if (
        run.summary.status === 'stopped' ||
        run.summary.status === 'completed' ||
        run.summary.status === 'failed' ||
        run.summary.status === 'awaiting-plan-confirm'
      ) {
        return null
      }
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return null
      const worker = run.workers[idx]!
      // 正在等待客户拍板、等验收或已停止/排队时，绝不用新提问或普通问题顶掉当前审批
      if (
        (worker.status !== 'running' && worker.status !== 'reworking') ||
        worker.pendingReopenConfirm !== null ||
        (worker.pendingQuestion !== null && worker.pendingQuestion.stopReason !== null)
      ) {
        return null
      }

      invalidateReceipts(run, (r) => r.taskId === taskId)
      const questionId = nextId('q')
      const expectedActions: readonly OrchestrationDecisionAction[] =
        stopReason === 'permission-approval' ? ['grant-permission'] : ['reply-question']
      const rcpt: OrchestrationHostReceipt = {
        receiptId: nextId('rcpt'),
        runId,
        taskId,
        dispatchId: worker.dispatchId,
        round: worker.currentRound,
        coordinatorSessionId: run.summary.coordinatorSessionId,
        questionId,
        expectedActions,
        consumed: false,
      }
      run.receipts.set(rcpt.receiptId, rcpt)
      const waitKind: OrchestrationWaitKind =
        stopReason === 'permission-approval'
          ? 'permission-approval'
          : stopReason === null
            ? 'question'
            : 'preflight-changed'
      const waitActor: OrchestrationWaitActor = stopReason ? 'customer' : 'coordinator'
      const nextWorker: OrchestrationWorkerNode = {
        ...worker,
        status: stopReason ? 'awaiting-customer' : worker.status === 'reworking' ? 'reworking' : 'running',
        pendingQuestion: {
          questionId,
          dispatchId: worker.dispatchId,
          round: worker.currentRound,
          prompt,
          stopReason,
          createdAt: nowIso(),
        },
        waits: upsertWait(worker.waits, makeWait(waitKind, waitActor, prompt, rcpt.receiptId)),
      }
      run.workers[idx] = nextWorker
      if (stopReason) {
        emit({
          type: 'customer-attention-required',
          sessionRevision: reader.getSessionRevision(),
          runId,
          taskId,
          stopReason,
          customerMessage: prompt,
        })
      } else {
        emit({
          type: 'worker-updated',
          sessionRevision: reader.getSessionRevision(),
          runId,
          worker: cloneWorker(nextWorker),
        })
      }
      return cloneReceipt(rcpt)
    },
    simulateFileChange(runId, input) {
      const run = runs.get(runId)
      if (!run || !isRunOwnedByCurrentSession(run)) return null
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

      const updatedStamp = nowIso()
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
        updatedAt: updatedStamp,
      }
      run.fileChanges.push(cloneFileChange(record))

      const previousAvailable = record.previousVersionStatus === 'preserved'
      run.fileVersions.set(record.fileId, {
        fileId: record.fileId,
        relativeFile: normalized,
        conflictTaskId: input.taskId ?? null,
        previousVersionStatus: record.previousVersionStatus,
        previousVersion: {
          available: previousAvailable,
          content: previousAvailable ? (input.previousContent ?? `// 原有版本内容 (${normalized})`) : null,
          sourceLabel: input.attribution === 'external-unknown' ? '客户或外部修改前版本' : '原有版本',
          unavailableNotice: previousAvailable ? null : (record.previousVersionNotice ?? ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE),
        },
        incomingVersion: {
          available: true,
          content: input.incomingContent ?? `// 新近写入版本内容 (${normalized})`,
          sourceLabel: input.attribution === 'external-unknown' ? '外部最新落盘内容' : '本次新改内容',
          unavailableNotice: null,
        },
        resolvedChoice: null,
        updatedAt: updatedStamp,
      })

      if (workerIdx >= 0 && unlistedInPlan) {
        const w = run.workers[workerIdx]!
        const nextFiles = [...new Set([...w.extraUnlistedFiles, normalized])]
        if (planItem?.writeScope.onlyListedFiles && !TERMINAL_WORKER_STATUSES.has(w.status)) {
          invalidateReceipts(run, (r) => r.taskId === w.taskId)
          const violationLabel = `严格范围越界（改动 ${normalized}），等待客户确认`
          run.workers[workerIdx] = {
            ...w,
            status: 'awaiting-customer',
            writeLockHeld: true,
            extraUnlistedFiles: nextFiles,
            waitingForLabel: violationLabel,
            waits: upsertWait(
              w.waits,
              makeWait('strict-scope-violation', 'customer', violationLabel, null, normalized),
            ),
          }
          emit({
            type: 'customer-attention-required',
            sessionRevision: reader.getSessionRevision(),
            runId,
            taskId: w.taskId,
            stopReason: 'scope-violation-or-collision',
            customerMessage: `任务「${w.title}」已勾选只许改列出的文件，试图改动 ${normalized} 已拦停。`,
          })
        } else if (!TERMINAL_WORKER_STATUSES.has(w.status)) {
          // 非严格清单多改了空闲文件：立刻将新增文件纳入实际写锁范围
          run.workers[workerIdx] = { ...w, extraUnlistedFiles: nextFiles, writeLockHeld: true }
        }
      }

      if (input.attribution === 'external-unknown' && workerIdx >= 0) {
        const w = run.workers[workerIdx]!
        const pauseSlot = `${runId}:${w.taskId}`
        if (!input.customerReReadAfterExternalEdit) {
          if (!TERMINAL_WORKER_STATUSES.has(w.status)) {
            invalidateReceipts(run, (r) => r.taskId === w.taskId)
            externalEditPausedTasks.add(pauseSlot)
            const extLabel = `检测到外部修改（${normalized}），等待客户重读确认后继续`
            run.workers[workerIdx] = {
              ...w,
              status: w.status === 'stopping-unconfirmed' ? w.status : 'awaiting-customer',
              waitingForLabel: extLabel,
              waits: upsertWait(w.waits, makeWait('external-edit', 'customer', extLabel, null, normalized)),
            }
            emit({
              type: 'customer-attention-required',
              sessionRevision: reader.getSessionRevision(),
              runId,
              taskId: w.taskId,
              stopReason: 'scope-violation-or-collision',
              customerMessage: `${ORCHESTRATION_EXTERNAL_EDIT_NOTICE}，已先暂停后写任务并保留两版。`,
            })
          }
        } else if (externalEditPausedTasks.has(pauseSlot) && w.status === 'awaiting-customer') {
          const remainingWaits = removeWaits(w.waits, (wt) => wt.kind === 'external-edit')
          externalEditPausedTasks.delete(pauseSlot)
          const canResume =
            remainingWaits.length === 0 &&
            w.pendingQuestion === null &&
            w.pendingReopenConfirm === null &&
            !w.unconfirmedReportHold
          const nextWorkerState: OrchestrationWorkerNode = {
            ...w,
            status: canResume ? 'running' : 'awaiting-customer',
            waitingForLabel: canResume ? null : (remainingWaits[0]?.label ?? w.waitingForLabel),
            waits: remainingWaits,
          }
          run.workers[workerIdx] = nextWorkerState
          emit({
            type: 'worker-updated',
            sessionRevision: reader.getSessionRevision(),
            runId,
            worker: cloneWorker(nextWorkerState),
          })
        }
      }

      emit({
        type: 'file-change-recorded',
        sessionRevision: reader.getSessionRevision(),
        runId,
        record: cloneFileChange(record),
      })
      return cloneFileChange(record)
    },
    simulatePendingFreshReopen(runId, taskId, reason) {
      const run = runs.get(runId)
      if (!run || !isRunOwnedByCurrentSession(run)) return
      if (run.summary.status === 'stopped' || run.summary.status === 'completed' || run.summary.status === 'failed') {
        return
      }
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return
      const w = run.workers[idx]!
      if (TERMINAL_WORKER_STATUSES.has(w.status) || w.status === 'stopping-unconfirmed') return
      invalidateReceipts(run, (r) => r.taskId === taskId)
      const nextWorker: OrchestrationWorkerNode = {
        ...w,
        status: 'awaiting-customer',
        pendingQuestion: null,
        pendingReopenConfirm: {
          dispatchId: w.dispatchId,
          reason,
          effectsApplied: false,
          customerMessage: '原会话已关闭且无法继续原对话，将带上摘要与上次汇报为您新开会话（非原对话），是否继续？',
        },
        waits: upsertWait(
          w.waits,
          makeWait('fresh-reopen', 'customer', '原会话已关闭，等待确认是否新开会话（非原对话）', null),
        ),
      }
      run.workers[idx] = nextWorker
      emit({
        type: 'customer-attention-required',
        sessionRevision: reader.getSessionRevision(),
        runId,
        taskId,
        stopReason: 'fresh-reopen-required',
        customerMessage: nextWorker.pendingReopenConfirm!.customerMessage,
      })
    },
    simulateAutoCloseCountdownElapsed(runId, taskId) {
      const run = runs.get(runId)
      if (!run || !isRunOwnedByCurrentSession(run)) return false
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
      if (!run || !isRunOwnedByCurrentSession(run)) return false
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
      if (!run || !isRunOwnedByCurrentSession(run)) return false
      if (run.summary.status === 'stopped' || run.summary.status === 'completed' || run.summary.status === 'failed') {
        return false
      }
      const idx = run.workers.findIndex((w) => w.taskId === taskId)
      if (idx < 0) return false
      const w = run.workers[idx]!
      if (TERMINAL_WORKER_STATUSES.has(w.status)) return false
      invalidateReceipts(run, (r) => r.taskId === taskId)
      const nextWorker: OrchestrationWorkerNode = {
        ...w,
        status: 'stopping-unconfirmed',
        pendingQuestion: null,
        pendingReopenConfirm: null,
        waits: upsertWait(w.waits, makeWait('stopping-unconfirmed', 'system', '停清待确认', null)),
      }
      run.workers[idx] = nextWorker
      emit({
        type: 'worker-updated',
        sessionRevision: reader.getSessionRevision(),
        runId,
        worker: cloneWorker(nextWorker),
      })
      return true
    },
    updateMessageDeliveryState(messageId, recipientHandle, input) {
      const lease = reader.getLease()
      const slot = currentSlot(lease)
      if (!slot) return null
      const messageSlot = `${messageId}:${recipientHandle}`
      const entry = standaloneMessages.get(messageSlot)
      if (!entry || entry.ownerSlot !== slot || entry.sessionRevision !== reader.getSessionRevision()) {
        return null
      }
      const cur = entry.record
      // 一旦已确认完整送达并回复，迟到的挂起或非终态事件绝不退回 queued 或破坏已回复正文
      if (cur.state === 'replied' && cur.deliveredWholeConfirmed) {
        return cloneMessage(cur)
      }

      // 按单条消息核对：若仍处于任何可恢复挂起态（包含 busy / pointer-only / failed-turn 等）或未确认全文，绝不标成 delivered / replied / failed
      let safeState: OrchestrationMessageDeliveryState = input.state
      const holdReason = input.holdReason !== undefined ? input.holdReason : null
      const wholeConfirmed = input.deliveredWholeConfirmed ?? cur.deliveredWholeConfirmed
      if ((safeState === 'delivered' || safeState === 'replied') && (!wholeConfirmed || holdReason !== null)) {
        safeState = 'queued'
      }
      if (safeState === 'failed' && holdReason !== null) {
        safeState = 'queued'
      }
      const next: OrchestrationMessageRecord = {
        ...cur,
        state: safeState,
        holdReason,
        deliveredWholeConfirmed: wholeConfirmed,
        replyText: safeState === 'replied' ? (input.replyText !== undefined ? input.replyText : cur.replyText) : null,
        customerReason: input.customerReason !== undefined ? input.customerReason : cur.customerReason,
        updatedAt: nowIso(),
      }
      entry.record = cloneMessage(next)
      if (next.runId) {
        const run = runs.get(next.runId)
        if (run && isRunOwnedByCurrentSession(run)) {
          const mIdx = run.messages.findIndex(
            (m) => m.messageId === messageId && m.recipientHandle === recipientHandle,
          )
          if (mIdx >= 0) run.messages[mIdx] = cloneMessage(next)
        }
      }
      emit({
        type: 'message-status-changed',
        sessionRevision: reader.getSessionRevision(),
        message: cloneMessage(next),
      })
      return cloneMessage(next)
    },
  }
}
