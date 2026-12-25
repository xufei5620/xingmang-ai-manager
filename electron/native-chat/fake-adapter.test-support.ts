import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  type ChatPermissionMode,
  type ChatQuestionItem,
  type NativeChatAdapterEvent,
  type NativeChatAdapterOpenOrResumeSessionInput,
  type NativeChatAdapterSendMessageInput,
  type NativeChatAdapterSendMessageResult,
  type NativeChatApprovalDecision,
  type NativeChatCloseOptions,
  type NativeChatCloseResult,
  type NativeChatNormalizedError,
  type NativeChatPermissionBoundaryEntry,
  type NativeChatProviderAdapter,
  type NativeChatProviderOptions,
  type NativeChatReadOptionsInput,
  type NativeChatRespondApprovalInput,
  type NativeChatRespondApprovalResult,
  type NativeChatRespondQuestionInput,
  type NativeChatRespondQuestionResult,
  type NativeChatSessionHandle,
  type NativeChatStopTurnInput,
  type NativeChatStopTurnResult,
  type NativeChatTokenUsage,
  type UiUnsubscribe,
} from './types'

export type FakeTurnUsageMode = 'valid' | 'missing' | 'zero-placeholder' | 'partial'

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface FakeTurnScript {
  readonly turnId?: string
  readonly delayMs?: number
  readonly deltas?: readonly string[]
  readonly actions?: readonly {
    readonly actionId: string
    readonly actionType: string
    readonly title: string
    readonly toolName?: string
    readonly server?: string
    readonly arguments?: unknown
    readonly output?: unknown
    readonly error?: string
    readonly status?: 'completed' | 'failed' | 'canceled'
  }[]
  readonly requireApproval?: {
    readonly approvalId: string
    readonly toolName: string
    readonly summary: string
    readonly server?: string
    readonly arguments?: unknown
    readonly allowedDecisions?: readonly NativeChatApprovalDecision[]
  }
  readonly requireQuestion?: {
    readonly questionId: string
    readonly questions: readonly ChatQuestionItem[]
    readonly replyAsMessage?: true
    readonly rawEventExtras?: Readonly<Record<string, unknown>>
  }
  readonly usageMode?: FakeTurnUsageMode
  readonly usage?: NativeChatTokenUsage
  readonly completionText?: string
  readonly stopReason?: string
  readonly emitTurnFailed?: NativeChatNormalizedError
  readonly emitDisconnected?: {
    readonly reason: string
    readonly error?: NativeChatNormalizedError
  }
  readonly rejectWith?: unknown
  /** 若设置，在脚本结束或被 stop 后额外延迟吐出滞后事件，用于测试终态闸门。 */
  readonly postStopLateEvents?: readonly DistributiveOmit<NativeChatAdapterEvent, 'nativeSessionId'>[]
}

export interface FakeNativeChatAdapterConfig {
  readonly providerId?: string
  readonly options?: Partial<NativeChatProviderOptions>
  readonly readOptionsError?: unknown
  readonly openError?: unknown
  readonly openDelayMs?: number
  readonly openPermissionModeOverride?: ChatPermissionMode | null
  readonly stopError?: unknown
  readonly hangStopTurn?: boolean
  readonly stopReturnsFalse?: boolean
  readonly respondApprovalError?: unknown
  readonly respondQuestionError?: unknown
  readonly hangClose?: boolean
  readonly closeDelayMs?: number
  readonly closeError?: unknown
  readonly closeReturnsFalse?: boolean
  readonly hangForceTerminate?: boolean
  readonly forceTerminateDelayMs?: number
  readonly forceTerminateError?: unknown
  readonly defaultScript?: FakeTurnScript
  readonly scriptsByRequestId?: Readonly<Record<string, FakeTurnScript>>
  readonly onSendMessage?: (
    input: NativeChatAdapterSendMessageInput,
    controls: { emit: (event: NativeChatAdapterEvent) => void },
  ) => Promise<NativeChatAdapterSendMessageResult | void> | FakeTurnScript | void
}

export interface FakeNativeChatAdapterCalls {
  readonly readOptions: NativeChatReadOptionsInput[]
  readonly openOrResumeSession: NativeChatAdapterOpenOrResumeSessionInput[]
  readonly sendMessage: NativeChatAdapterSendMessageInput[]
  readonly stopTurn: NativeChatStopTurnInput[]
  readonly respondApproval: NativeChatRespondApprovalInput[]
  readonly respondQuestion: NativeChatRespondQuestionInput[]
  readonly close: NativeChatCloseOptions[]
  readonly forceTerminate: NativeChatCloseOptions[]
}

export interface FakeNativeChatAdapter extends NativeChatProviderAdapter {
  setOptions(next: Partial<NativeChatProviderOptions>): void
  setReadOptionsError(error: unknown | null): void
  setOpenError(error: unknown | null): void
  setOpenPermissionModeOverride(mode: ChatPermissionMode | null): void
  setStopError(error: unknown | null): void
  setHangStopTurn(hang: boolean): void
  setStopReturnsFalse(returnsFalse: boolean): void
  setRespondApprovalError(error: unknown | null): void
  setRespondQuestionError(error: unknown | null): void
  setHangClose(hang: boolean): void
  setCloseError(error: unknown | null): void
  setCloseReturnsFalse(returnsFalse: boolean): void
  setHangForceTerminate(hang: boolean): void
  setForceTerminateError(error: unknown | null): void
  setScriptForRequest(requestId: string, script: FakeTurnScript): void
  getCalls(): FakeNativeChatAdapterCalls
  getAbortedTurns(): readonly { readonly nativeSessionId: string; readonly turnId: string | null; readonly reason?: string }[]
  getOrphanChildProcessCount(): number
  getActiveSessionIds(): readonly string[]
  emitEvent(event: NativeChatAdapterEvent): void
  scheduleLateEvent(delayMs: number, event: NativeChatAdapterEvent): void
  disposeTimers(): void
}

export const DEFAULT_FAKE_PERMISSION_BOUNDARIES: readonly NativeChatPermissionBoundaryEntry[] = [
  {
    mode: 'ask',
    readScope: 'workspace-only',
    readScopeDescription: '读取当前项目目录内文件，读外层或高风险位置前需逐次询问确认',
    writeScope: 'ask-each-time',
    writeScopeDescription: '每次写入文件或执行命令均需客户单次确认',
    evidenceRef: 'fake-adapter:boundary:ask',
    unconstrainedWarning: null,
  },
  {
    mode: 'accept-edits',
    readScope: 'workspace-only',
    readScopeDescription: '仅允许读取当前项目目录内文件',
    writeScope: 'workspace-only',
    writeScopeDescription: '自动允许编辑当前项目目录内文件，外部操作仍询问',
    evidenceRef: 'fake-adapter:boundary:accept-edits',
    unconstrainedWarning: null,
  },
  {
    mode: 'auto',
    readScope: 'unconstrained-machine',
    readScopeDescription: '可读取当前项目目录及部分用户环境路径',
    writeScope: 'workspace-and-approved',
    writeScopeDescription: '自动执行常规开发操作，敏感变更仍受限',
    evidenceRef: 'fake-adapter:boundary:auto',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
  {
    mode: 'full-access',
    readScope: 'unconstrained-machine',
    readScopeDescription: '不受项目目录边界限制',
    writeScope: 'unconstrained-machine',
    writeScopeDescription: '不受项目目录边界限制',
    evidenceRef: 'fake-adapter:boundary:full-access',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
]

function buildDefaultOptions(providerId: string, override?: Partial<NativeChatProviderOptions>): NativeChatProviderOptions {
  const defaultModels = [
    {
      id: 'fake-model-standard',
      displayName: 'Fake Standard',
      isDefault: true,
      supportsImages: true,
      contextWindowTokens: 128_000,
      supportsReasoningEffort: true,
      reasoningEfforts: [
        { id: 'low', displayName: '低' },
        { id: 'medium', displayName: '中', isDefault: true },
        { id: 'high', displayName: '高' },
      ],
      defaultReasoningEffort: 'medium',
    },
    {
      id: 'fake-model-unreadable',
      displayName: 'Fake Unreadable Telemetry',
      isDefault: false,
      supportsImages: false,
      contextWindowTokens: null,
      supportsReasoningEffort: true,
      reasoningEfforts: null,
      defaultReasoningEffort: null,
    },
  ]

  const models = override?.models ?? defaultModels
  const interactionModeSupport = override?.interactionModeSupport ?? {
    supported: true as const,
    modes: ['default', 'plan'] as const,
    defaultMode: 'default' as const,
  }

  return {
    providerId,
    models,
    defaultModelId: override?.defaultModelId !== undefined ? override.defaultModelId : (models[0]?.id ?? null),
    effortOptions: override?.effortOptions !== undefined
      ? override.effortOptions
      : (models[0]?.reasoningEfforts ?? null),
    defaultEffort: override?.defaultEffort !== undefined
      ? override.defaultEffort
      : (models[0]?.defaultReasoningEffort ?? null),
    contextWindowTokens: override?.contextWindowTokens !== undefined
      ? override.contextWindowTokens
      : (models[0]?.contextWindowTokens ?? null),
    permissionModes: override?.permissionModes ?? ['ask', 'accept-edits', 'auto', 'full-access'],
    defaultPermissionMode: override?.defaultPermissionMode !== undefined ? override.defaultPermissionMode : 'ask',
    permissionBoundaries: override?.permissionBoundaries ?? DEFAULT_FAKE_PERMISSION_BOUNDARIES,
    interactionModeSupport,
    supportsPlanMode: override?.supportsPlanMode ?? Boolean(interactionModeSupport.supported && interactionModeSupport.modes.includes('plan')),
  }
}

export function createFakeNativeChatAdapter(
  config: FakeNativeChatAdapterConfig = {},
): FakeNativeChatAdapter {
  const providerId = config.providerId ?? 'fake-provider'
  let currentOptions = buildDefaultOptions(providerId, config.options)
  let readOptionsError: unknown = config.readOptionsError ?? null
  let openError: unknown = config.openError ?? null
  let openPermissionModeOverride: ChatPermissionMode | null = config.openPermissionModeOverride ?? null
  let stopError: unknown = config.stopError ?? null
  let hangStopTurn = Boolean(config.hangStopTurn)
  let stopReturnsFalse = Boolean(config.stopReturnsFalse)
  let respondApprovalError: unknown = config.respondApprovalError ?? null
  let respondQuestionError: unknown = config.respondQuestionError ?? null
  let hangClose = Boolean(config.hangClose)
  let closeError: unknown = config.closeError ?? null
  let closeReturnsFalse = Boolean(config.closeReturnsFalse)
  let hangForceTerminate = Boolean(config.hangForceTerminate)
  let forceTerminateError: unknown = config.forceTerminateError ?? null

  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const sessions = new Map<string, {
    readonly nativeSessionId: string
    readonly projectFolder: string
    readonly childPid: number
    activeTurnId: string | null
    activeRequestId: string | null
    aborted: boolean
  }>()
  const pendingApprovals = new Map<string, {
    readonly nativeSessionId: string
    readonly resolve: (decision: NativeChatApprovalDecision) => void
  }>()
  const pendingQuestions = new Map<string, {
    readonly nativeSessionId: string
    readonly resolve: (outcome: {
      readonly answers: Readonly<Record<string, readonly string[]>>
      readonly freeTextAnswers?: Readonly<Record<string, string>>
      readonly unanswered: boolean
    }) => void
  }>()
  const scriptsByRequestId = new Map<string, FakeTurnScript>(
    Object.entries(config.scriptsByRequestId ?? {}),
  )
  const abortedTurns: Array<{ readonly nativeSessionId: string; readonly turnId: string | null; readonly reason?: string }> = []
  const simulatedChildPids = new Set<number>()

  const calls: FakeNativeChatAdapterCalls = {
    readOptions: [],
    openOrResumeSession: [],
    sendMessage: [],
    stopTurn: [],
    respondApproval: [],
    respondQuestion: [],
    close: [],
    forceTerminate: [],
  }

  let sessionCounter = 0
  let turnCounter = 0
  let childPidCounter = 90_000

  function emitEvent(event: NativeChatAdapterEvent): void {
    for (const listener of [...listeners]) {
      listener(event)
    }
  }

  function scheduleTimer(delayMs: number, fn: () => void): void {
    const timer = setTimeout(() => {
      timers.delete(timer)
      fn()
    }, delayMs)
    timer.unref?.()
    timers.add(timer)
  }

  function scheduleLateEvent(delayMs: number, event: NativeChatAdapterEvent): void {
    scheduleTimer(delayMs, () => {
      emitEvent(event)
    })
  }

  function resolveUsageFromScript(script: FakeTurnScript): NativeChatTokenUsage | undefined {
    const mode = script.usageMode ?? (script.usage ? 'valid' : 'missing')
    if (mode === 'missing') return undefined
    if (mode === 'zero-placeholder') {
      return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    }
    if (mode === 'partial') {
      return script.usage ?? { inputTokens: 64 }
    }
    return script.usage ?? {
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
    }
  }

  async function readOptions(input: NativeChatReadOptionsInput = {}): Promise<NativeChatProviderOptions> {
    calls.readOptions.push(input)
    if (readOptionsError !== null && readOptionsError !== undefined) {
      throw readOptionsError
    }
    if (input.modelId) {
      const matched = currentOptions.models.find((m) => m.id === input.modelId)
      if (matched) {
        return {
          ...currentOptions,
          effortOptions: matched.supportsReasoningEffort ? (matched.reasoningEfforts ?? null) : null,
          defaultEffort: matched.supportsReasoningEffort ? (matched.defaultReasoningEffort ?? null) : null,
          contextWindowTokens: matched.contextWindowTokens ?? null,
        }
      }
    }
    return currentOptions
  }

  async function openOrResumeSession(
    input: NativeChatAdapterOpenOrResumeSessionInput,
  ): Promise<NativeChatSessionHandle> {
    calls.openOrResumeSession.push(input)
    if (config.openDelayMs && config.openDelayMs > 0) {
      await new Promise<void>((resolve) => scheduleTimer(config.openDelayMs!, resolve))
    }
    if (openError !== null && openError !== undefined) {
      throw openError
    }

    const resumed = Boolean(input.nativeSessionId && input.nativeSessionId.trim())
    const nativeSessionId = resumed
      ? input.nativeSessionId!.trim()
      : `${providerId}-session-${++sessionCounter}`

    const existing = sessions.get(nativeSessionId)
    const childPid = existing?.childPid ?? ++childPidCounter
    simulatedChildPids.add(childPid)

    sessions.set(nativeSessionId, {
      nativeSessionId,
      projectFolder: input.projectFolder,
      childPid,
      activeTurnId: null,
      activeRequestId: null,
      aborted: false,
    })

    return {
      nativeSessionId,
      resumed,
      projectFolder: input.projectFolder,
      modelId: input.modelId ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      permissionMode: openPermissionModeOverride ?? input.permissionMode,
      interactionMode: input.interactionMode ?? null,
    }
  }

  async function runTurnScript(
    input: NativeChatAdapterSendMessageInput,
    turnId: string,
    script: FakeTurnScript,
  ): Promise<void> {
    const session = sessions.get(input.nativeSessionId)
    emitEvent({
      type: 'turn-started',
      nativeSessionId: input.nativeSessionId,
      turnId,
      requestId: input.requestId,
      modelId: input.modelId ?? null,
      permissionMode: input.permissionMode,
      interactionMode: input.interactionMode ?? null,
    })

    if (script.delayMs && script.delayMs > 0) {
      await new Promise<void>((resolve) => scheduleTimer(script.delayMs!, resolve))
    }

    if (session?.aborted) {
      if (script.postStopLateEvents) {
        for (const late of script.postStopLateEvents) {
          scheduleLateEvent(5, { ...late, nativeSessionId: input.nativeSessionId } as NativeChatAdapterEvent)
        }
      }
      return
    }

    for (const delta of script.deltas ?? [`ok:${input.text}`]) {
      emitEvent({
        type: 'text-delta',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        delta,
      })
    }

    for (const action of script.actions ?? []) {
      emitEvent({
        type: 'action-started',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        actionId: action.actionId,
        actionType: action.actionType,
        title: action.title,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.server ? { server: action.server } : {}),
        ...(action.arguments !== undefined ? { arguments: action.arguments } : {}),
      })
      emitEvent({
        type: 'action-completed',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        actionId: action.actionId,
        actionType: action.actionType,
        title: action.title,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        status: action.status ?? 'completed',
        ...(action.output !== undefined ? { output: action.output } : {}),
        ...(action.error !== undefined ? { error: action.error } : {}),
      })
    }

    if (script.requireApproval) {
      const approval = script.requireApproval
      const decisionPromise = new Promise<NativeChatApprovalDecision>((resolve) => {
        pendingApprovals.set(approval.approvalId, {
          nativeSessionId: input.nativeSessionId,
          resolve,
        })
      })
      emitEvent({
        type: 'approval-requested',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        approvalId: approval.approvalId,
        toolName: approval.toolName,
        summary: approval.summary,
        ...(approval.server ? { server: approval.server } : {}),
        ...(approval.arguments !== undefined ? { arguments: approval.arguments } : {}),
        allowedDecisions: approval.allowedDecisions ?? ['allow-once', 'deny'],
      })
      const decision = await decisionPromise
      if (decision === 'deny') {
        emitEvent({
          type: 'turn-completed',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          stopReason: 'denied',
        })
        return
      }
    }

    if (script.requireQuestion) {
      const q = script.requireQuestion
      const answerPromise = new Promise<{
        readonly answers: Readonly<Record<string, readonly string[]>>
        readonly freeTextAnswers?: Readonly<Record<string, string>>
        readonly unanswered: boolean
      }>((resolve) => {
        pendingQuestions.set(q.questionId, {
          nativeSessionId: input.nativeSessionId,
          resolve,
        })
      })
      const baseEvent: NativeChatAdapterEvent = {
        type: 'question-requested',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        questionId: q.questionId,
        questions: q.questions,
        ...(q.replyAsMessage ? { replyAsMessage: true } : {}),
      }
      emitEvent(q.rawEventExtras ? ({ ...q.rawEventExtras, ...baseEvent } as NativeChatAdapterEvent) : baseEvent)
      const outcome = await answerPromise
      if (session?.aborted) {
        return
      }
      if (outcome.unanswered) {
        emitEvent({
          type: 'turn-completed',
          nativeSessionId: input.nativeSessionId,
          turnId,
          requestId: input.requestId,
          stopReason: 'unanswered',
        })
        return
      }
    }

    if (script.emitDisconnected) {
      emitEvent({
        type: 'disconnected',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        reason: script.emitDisconnected.reason,
        ...(script.emitDisconnected.error ? { error: script.emitDisconnected.error } : {}),
      })
      return
    }

    if (script.emitTurnFailed) {
      emitEvent({
        type: 'turn-failed',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        error: script.emitTurnFailed,
      })
      return
    }

    const usage = resolveUsageFromScript(script)
    if (usage !== undefined) {
      emitEvent({
        type: 'usage',
        nativeSessionId: input.nativeSessionId,
        turnId,
        requestId: input.requestId,
        usage,
      })
    }

    emitEvent({
      type: 'turn-completed',
      nativeSessionId: input.nativeSessionId,
      turnId,
      requestId: input.requestId,
      ...(script.completionText !== undefined ? { text: script.completionText } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(script.stopReason !== undefined ? { stopReason: script.stopReason } : {}),
    })
  }

  async function sendMessage(
    input: NativeChatAdapterSendMessageInput,
  ): Promise<NativeChatAdapterSendMessageResult> {
    calls.sendMessage.push(input)
    let script = scriptsByRequestId.get(input.requestId) ?? config.defaultScript ?? {}
    if (config.onSendMessage) {
      const hookResult = await config.onSendMessage(input, { emit: emitEvent })
      if (hookResult && 'accepted' in hookResult) {
        const hookedSession = sessions.get(input.nativeSessionId)
        if (hookedSession && hookResult.accepted) {
          hookedSession.activeTurnId = hookResult.turnId
          hookedSession.activeRequestId = hookResult.requestId
          hookedSession.aborted = false
        }
        return hookResult
      }
      if (hookResult && !('accepted' in hookResult)) {
        script = hookResult
      }
    }

    if (script.rejectWith !== undefined) {
      throw script.rejectWith
    }

    const turnId = input.turnId ?? script.turnId ?? `turn-${++turnCounter}`
    const session = sessions.get(input.nativeSessionId)
    if (session) {
      session.activeTurnId = turnId
      session.activeRequestId = input.requestId
      session.aborted = false
    }

    if (script.requireApproval || script.requireQuestion || (script.delayMs && script.delayMs > 0)) {
      void runTurnScript(input, turnId, script)
    } else {
      await runTurnScript(input, turnId, script)
    }

    return {
      requestId: input.requestId,
      nativeSessionId: input.nativeSessionId,
      turnId,
      accepted: true,
    }
  }

  async function stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatStopTurnResult> {
    calls.stopTurn.push(input)
    if (stopError !== null && stopError !== undefined) {
      throw stopError
    }
    if (hangStopTurn) {
      return await new Promise<NativeChatStopTurnResult>(() => undefined)
    }
    if (stopReturnsFalse) {
      return {
        nativeSessionId: input.nativeSessionId,
        stoppedTurnId: input.turnId ?? sessions.get(input.nativeSessionId)?.activeTurnId ?? null,
        abortedUpstream: false,
        stopped: false,
      }
    }
    const session = sessions.get(input.nativeSessionId)
    const matchesFakeActiveTurn =
      (!input.turnId || session?.activeTurnId === input.turnId)
      && (!input.requestId || !session?.activeRequestId || session.activeRequestId === input.requestId)
    const stoppedTurnId = input.turnId ?? (matchesFakeActiveTurn ? (session?.activeTurnId ?? null) : null)
    if (session && matchesFakeActiveTurn) {
      session.aborted = true
      session.activeTurnId = null
      session.activeRequestId = null
    }
    abortedTurns.push({
      nativeSessionId: input.nativeSessionId,
      turnId: stoppedTurnId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    })
    for (const [approvalId, pending] of pendingApprovals.entries()) {
      if (pending.nativeSessionId === input.nativeSessionId) {
        pendingApprovals.delete(approvalId)
        pending.resolve('deny')
      }
    }
    for (const [questionId, pending] of pendingQuestions.entries()) {
      if (pending.nativeSessionId === input.nativeSessionId) {
        pendingQuestions.delete(questionId)
        pending.resolve({ answers: {}, unanswered: true })
      }
    }
    return {
      nativeSessionId: input.nativeSessionId,
      stoppedTurnId,
      abortedUpstream: true,
      stopped: true,
    }
  }

  async function respondApproval(
    input: NativeChatRespondApprovalInput,
  ): Promise<NativeChatRespondApprovalResult> {
    calls.respondApproval.push(input)
    if (respondApprovalError !== null && respondApprovalError !== undefined) {
      throw respondApprovalError
    }
    const pending = pendingApprovals.get(input.approvalId)
    if (pending) {
      pendingApprovals.delete(input.approvalId)
      pending.resolve(input.decision)
    }
    return {
      approvalId: input.approvalId,
      decision: input.decision,
      accepted: true,
    }
  }

  async function respondQuestion(
    input: NativeChatRespondQuestionInput,
  ): Promise<NativeChatRespondQuestionResult> {
    calls.respondQuestion.push(input)
    if (respondQuestionError !== null && respondQuestionError !== undefined) {
      throw respondQuestionError
    }
    const unanswered = Boolean(input.unanswered)
    const pending = pendingQuestions.get(input.questionId)
    if (pending) {
      pendingQuestions.delete(input.questionId)
      pending.resolve({
        answers: input.answers ?? {},
        ...(input.freeTextAnswers !== undefined ? { freeTextAnswers: input.freeTextAnswers } : {}),
        unanswered,
      })
    }
    return {
      questionId: input.questionId,
      accepted: true,
      unanswered,
    }
  }

  async function close(options: NativeChatCloseOptions = {}): Promise<NativeChatCloseResult> {
    calls.close.push(options)
    if (closeError !== null && closeError !== undefined) {
      throw closeError
    }
    if (hangClose) {
      // 模拟上游 close 挂起，等待守卫层的超时强杀清理残留子进程。
      return await new Promise<NativeChatCloseResult>(() => undefined)
    }
    if (config.closeDelayMs && config.closeDelayMs > 0) {
      await new Promise<void>((resolve) => scheduleTimer(config.closeDelayMs!, resolve))
    }
    if (closeReturnsFalse) {
      return {
        closed: false,
        forced: false,
        timedOut: false,
      }
    }
    if (options.nativeSessionId) {
      const target = sessions.get(options.nativeSessionId)
      sessions.delete(options.nativeSessionId)
      if (target) {
        simulatedChildPids.delete(target.childPid)
      }
      for (const [approvalId, pending] of pendingApprovals.entries()) {
        if (pending.nativeSessionId === options.nativeSessionId) {
          pendingApprovals.delete(approvalId)
          pending.resolve('deny')
        }
      }
      for (const [questionId, pending] of pendingQuestions.entries()) {
        if (pending.nativeSessionId === options.nativeSessionId) {
          pendingQuestions.delete(questionId)
          pending.resolve({ answers: {}, unanswered: true })
        }
      }
    } else {
      sessions.clear()
      simulatedChildPids.clear()
      for (const [approvalId, pending] of pendingApprovals.entries()) {
        pendingApprovals.delete(approvalId)
        pending.resolve('deny')
      }
      for (const [questionId, pending] of pendingQuestions.entries()) {
        pendingQuestions.delete(questionId)
        pending.resolve({ answers: {}, unanswered: true })
      }
      disposeTimers()
    }
    return {
      closed: true,
      forced: false,
      timedOut: false,
    }
  }

  async function forceTerminate(options: NativeChatCloseOptions = {}): Promise<void> {
    calls.forceTerminate.push(options)
    if (forceTerminateError !== null && forceTerminateError !== undefined) {
      throw forceTerminateError
    }
    if (hangForceTerminate) {
      return await new Promise<void>(() => undefined)
    }
    if (config.forceTerminateDelayMs && config.forceTerminateDelayMs > 0) {
      await new Promise<void>((resolve) => scheduleTimer(config.forceTerminateDelayMs!, resolve))
    }
    if (options.nativeSessionId) {
      const target = sessions.get(options.nativeSessionId)
      sessions.delete(options.nativeSessionId)
      if (target) {
        simulatedChildPids.delete(target.childPid)
      }
      for (const [approvalId, pending] of pendingApprovals.entries()) {
        if (pending.nativeSessionId === options.nativeSessionId) {
          pendingApprovals.delete(approvalId)
          pending.resolve('deny')
        }
      }
      for (const [questionId, pending] of pendingQuestions.entries()) {
        if (pending.nativeSessionId === options.nativeSessionId) {
          pendingQuestions.delete(questionId)
          pending.resolve({ answers: {}, unanswered: true })
        }
      }
    } else {
      sessions.clear()
      simulatedChildPids.clear()
      for (const [approvalId, pending] of pendingApprovals.entries()) {
        pendingApprovals.delete(approvalId)
        pending.resolve('deny')
      }
      for (const [questionId, pending] of pendingQuestions.entries()) {
        pendingQuestions.delete(questionId)
        pending.resolve({ answers: {}, unanswered: true })
      }
      disposeTimers()
    }
  }

  function subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function disposeTimers(): void {
    for (const timer of timers) {
      clearTimeout(timer)
    }
    timers.clear()
  }

  return {
    providerId,
    readOptions,
    openOrResumeSession,
    sendMessage,
    stopTurn,
    respondApproval,
    respondQuestion,
    close,
    forceTerminate,
    subscribe,
    setOptions(next) {
      currentOptions = buildDefaultOptions(providerId, {
        ...currentOptions,
        ...next,
      })
    },
    setReadOptionsError(error) {
      readOptionsError = error
    },
    setOpenError(error) {
      openError = error
    },
    setOpenPermissionModeOverride(mode) {
      openPermissionModeOverride = mode
    },
    setStopError(error) {
      stopError = error
    },
    setHangStopTurn(hang) {
      hangStopTurn = hang
    },
    setStopReturnsFalse(returnsFalse) {
      stopReturnsFalse = returnsFalse
    },
    setRespondApprovalError(error) {
      respondApprovalError = error
    },
    setRespondQuestionError(error) {
      respondQuestionError = error
    },
    setHangClose(hang) {
      hangClose = hang
    },
    setCloseError(error) {
      closeError = error
    },
    setCloseReturnsFalse(returnsFalse) {
      closeReturnsFalse = returnsFalse
    },
    setHangForceTerminate(hang) {
      hangForceTerminate = hang
    },
    setForceTerminateError(error) {
      forceTerminateError = error
    },
    setScriptForRequest(requestId, script) {
      scriptsByRequestId.set(requestId, script)
    },
    getCalls: () => calls,
    getAbortedTurns: () => [...abortedTurns],
    getOrphanChildProcessCount: () => simulatedChildPids.size,
    getActiveSessionIds: () => [...sessions.keys()],
    emitEvent,
    scheduleLateEvent,
    disposeTimers,
  }
}
