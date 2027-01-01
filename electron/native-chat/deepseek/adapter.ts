import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  CodexhostDeepSeekPermissionMode,
  CodexhostHarnessAccountScope,
  CodexhostHarnessLaunch,
  CodexhostHost,
  CodexhostHostEvent,
  CodexhostQuestionItem,
  CodexhostTurnAttachmentInput,
  CodexhostWorkerModelSpec,
} from '../../codexhost-host'
import { readBoundedFile } from '../../bounded-file'
import { redactDiagnosticText } from '../../diagnostics-redaction'
import { redactSecretShapes } from '../../redaction-patterns'
import { assertNoReparseComponents } from '../../safe-local-data'
import {
  isSupportedNativeChatImageMime,
  validateTrustedAttachmentLocalPath,
  validateTrustedImageDataUrl,
  type NativeChatAttachmentResolver,
  type NativeChatSupportedImageMime,
} from '../attachments'
import {
  createLoopbackTurnGate,
  type LoopbackTurnGate,
} from '../loopback-turn-gate'
import {
  formatNativeChatEffortLabel,
  normalizeNativeChatProviderOptions,
  normalizeNativeChatTokenUsage,
} from '../options'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NativeChatAdapterError,
  mapErrorToNativeChatError,
  type ChatPermissionMode,
  type ChatQuestionItem,
  type ChatQuestionOption,
  type NativeChatAdapterEvent,
  type NativeChatAdapterOpenOrResumeSessionInput,
  type NativeChatAdapterSendMessageInput,
  type NativeChatAdapterSendMessageResult,
  type NativeChatCloseOptions,
  type NativeChatCloseResult,
  type NativeChatEffortOption,
  type NativeChatModelOption,
  type NativeChatPermissionBoundaryEntry,
  type NativeChatProviderAdapter,
  type NativeChatProviderOptions,
  type NativeChatQuotaContext,
  type NativeChatReadOptionsInput,
  type NativeChatRespondApprovalInput,
  type NativeChatRespondApprovalResult,
  type NativeChatRespondQuestionInput,
  type NativeChatRespondQuestionResult,
  type NativeChatSessionHandle,
  type NativeChatStopTurnInput,
  type NativeChatStopTurnResult,
  type UiUnsubscribe,
} from '../types'
import {
  startDeepSeekLoopbackGateway,
  type DeepSeekLoopbackGateway,
  type DeepSeekLoopbackUpstreamError,
  type DeepSeekLoopbackUpstreamTarget,
} from './loopback-gateway'

const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_STOP_TIMEOUT_MS = 3_000
const DEFAULT_CLOSE_TIMEOUT_MS = 8_000
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

export const DEEPSEEK_PERMISSION_BOUNDARIES: readonly NativeChatPermissionBoundaryEntry[] = Object.freeze([
  {
    mode: 'ask',
    readScope: 'unconstrained-machine',
    readScopeDescription: '无目录沙箱读隔离，AI 可读取当前电脑上的其他目录与文件',
    writeScope: 'ask-each-time',
    writeScopeDescription: '对应 DSH read-only（native-workspace）：写文件、删除、补丁与执行命令前均经宿主请求单次审批，拒绝则不落盘',
    evidenceRef: 'docs/1.0/m1-02-permission-boundaries.md#deepseek-harness-read-only',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
  {
    mode: 'accept-edits',
    readScope: 'unconstrained-machine',
    readScopeDescription: '无目录沙箱读隔离，AI 可读取当前电脑上的其他目录与文件',
    writeScope: 'workspace-only',
    writeScopeDescription: '对应 DSH workspace-write（native-workspace）：当前工作区目录内写入与命令直接放行，工作区外或提权操作仍经宿主单次审批',
    evidenceRef: 'docs/1.0/m1-02-permission-boundaries.md#deepseek-harness-workspace-write',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
  {
    mode: 'full-access',
    readScope: 'unconstrained-machine',
    readScopeDescription: '对应 DSH danger-full-access：不受项目目录边界限制，可读取整台电脑文件',
    writeScope: 'unconstrained-machine',
    writeScopeDescription: '对应 DSH danger-full-access：不受项目目录边界限制，可直接写入文件、执行命令与调用工具',
    evidenceRef: 'docs/1.0/m1-02-permission-boundaries.md#deepseek-harness-danger-full-access',
    unconstrainedWarning: DEFAULT_UNCONSTRAINED_READ_WARNING,
  },
])

export interface DeepSeekModelDefinition {
  readonly id: string
  readonly displayName?: string
  readonly supportsImages?: boolean
  readonly contextWindowTokens?: number | null
  readonly maxTokens?: number | null
  readonly reasoningEfforts?: false | Readonly<Record<string, string | null>>
  readonly defaultReasoningEffort?: string | null
}

export type DeepSeekUpstreamResolution = DeepSeekLoopbackUpstreamTarget

export interface DeepSeekRuntimeSpec {
  readonly harnessLaunch?: CodexhostHarnessLaunch | null
  readonly executablePath?: string | null
  readonly providerId?: string
  readonly models?: readonly (string | DeepSeekModelDefinition)[]
  readonly defaultModelId?: string | null
  readonly dshHomeDir?: string
  readonly sessionsDir?: string
  readonly harnessAccount?: CodexhostHarnessAccountScope
  readonly environment?: Readonly<Record<string, string>>
}

export interface DeepSeekNativeChatAdapterDeps {
  readonly codexhostHost: CodexhostHost
  readonly workspaceNotice?: string
  readonly resolveRuntime: (input: {
    readonly purpose: 'read-options' | 'session'
    readonly projectFolder?: string
    readonly nativeSessionId?: string | null
    readonly signal?: AbortSignal
  }) => Promise<DeepSeekRuntimeSpec>
  readonly resolveUpstream: (input: {
    readonly purpose: 'session' | 'request'
    readonly nativeSessionId?: string
    readonly modelId?: string | null
    readonly signal?: AbortSignal
  }) => Promise<DeepSeekUpstreamResolution>
  readonly resolveAttachment?: NativeChatAttachmentResolver
  readonly attachmentTempRoot?: string
  readonly userHome?: string
  readonly getSensitiveValues?: () => readonly string[]
  readonly getQuotaContext?: () => NativeChatQuotaContext
  readonly allowLoopbackUpstream?: boolean
  readonly connectTimeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly rpcTimeoutMs?: number
  readonly stopTimeoutMs?: number
  readonly closeTimeoutMs?: number
}

interface ActiveTurnState {
  readonly requestId: string
  readonly turnId: string
  stopped: boolean
  settled: boolean
  receivedAssistantText: boolean
  readonly startedActionIds: Set<string>
  readonly pendingApprovals: Set<string>
  readonly pendingQuestions: Set<string>
}

interface PendingQuestionOptionRow {
  readonly displayedLabel: string
  readonly rawValue: string
}

interface PendingQuestionMeta {
  readonly sessionId: string
  readonly optionRowsByQuestionId: ReadonlyMap<string, readonly PendingQuestionOptionRow[]>
}

interface ActiveDeepSeekSession {
  readonly nativeSessionId: string
  readonly projectFolder: string
  readonly providerId: string
  readonly allowedAttachmentDir: string
  readonly gateway: DeepSeekLoopbackGateway
  readonly turnGate: LoopbackTurnGate
  readonly modelCatalogMap: ReadonlyMap<string, DeepSeekModelDefinition>
  modelId: string | null
  reasoningEffort: string | null
  lastAppliedEffort: string | null
  permissionMode: ChatPermissionMode
  stagingTurn: boolean
  activeTurn: ActiveTurnState | null
  closing: boolean
  disconnected: boolean
}

function mapChatPermissionToDeepSeek(mode: ChatPermissionMode | null | undefined): CodexhostDeepSeekPermissionMode | null {
  if (mode === 'ask') return 'read-only'
  if (mode === 'accept-edits') return 'workspace-write'
  if (mode === 'full-access') return 'danger-full-access'
  return null
}

function normalizeModelDefinition(item: string | DeepSeekModelDefinition): DeepSeekModelDefinition {
  if (typeof item === 'string') {
    return { id: item.trim() }
  }
  return {
    ...item,
    id: item.id.trim(),
  }
}

function buildWorkerModelSpecs(defs: readonly DeepSeekModelDefinition[]): CodexhostWorkerModelSpec[] {
  return defs
    .filter((d) => d.id.length > 0)
    .map((d) => ({
      id: d.id,
      ...(d.displayName ? { name: d.displayName } : {}),
      ...(typeof d.contextWindowTokens === 'number' && Number.isSafeInteger(d.contextWindowTokens) && d.contextWindowTokens > 0
        ? { contextWindow: d.contextWindowTokens }
        : {}),
      ...(typeof d.maxTokens === 'number' && Number.isSafeInteger(d.maxTokens) && d.maxTokens > 0
        ? { maxTokens: d.maxTokens }
        : {}),
      input: d.supportsImages === true ? ['text', 'image'] : ['text'],
      ...(d.reasoningEfforts !== undefined ? { reasoningEfforts: d.reasoningEfforts } : {}),
    }))
}

function buildModelOption(def: DeepSeekModelDefinition, defaultModelId: string | null): NativeChatModelOption {
  let effortList: NativeChatEffortOption[] | null = null
  if (def.reasoningEfforts && typeof def.reasoningEfforts === 'object') {
    const entries = Object.keys(def.reasoningEfforts).filter((k) => k.trim().length > 0)
    if (entries.length > 0) {
      effortList = entries.map((id) => ({
        id,
        displayName: formatNativeChatEffortLabel(id),
        ...(def.defaultReasoningEffort === id ? { isDefault: true } : {}),
      }))
    }
  }
  return {
    id: def.id,
    displayName: def.displayName?.trim() || def.id,
    isDefault: def.id === defaultModelId,
    supportsImages: def.supportsImages === true,
    contextWindowTokens: typeof def.contextWindowTokens === 'number' && def.contextWindowTokens > 0
      ? def.contextWindowTokens
      : null,
    supportsReasoningEffort: effortList !== null && effortList.length > 0,
    ...(effortList ? { reasoningEfforts: effortList } : { reasoningEfforts: null }),
    ...(def.defaultReasoningEffort !== undefined ? { defaultReasoningEffort: def.defaultReasoningEffort } : {}),
  }
}

function sanitizeAttachmentFileName(rawName: string | undefined, fallbackExt: string): string {
  const base = rawName ? path.basename(rawName).replace(/[^A-Za-z0-9._-]+/g, '_') : ''
  const cleaned = base && base !== '.' && base !== '..' ? base.slice(-80) : `attachment${fallbackExt}`
  return `${randomUUID().slice(0, 8)}-${cleaned}`
}

function mimeToExt(mimeType: string | undefined): string {
  if (mimeType === 'image/png') return '.png'
  if (mimeType === 'image/jpeg') return '.jpg'
  if (mimeType === 'image/webp') return '.webp'
  if (mimeType === 'image/gif') return '.gif'
  return '.bin'
}

function decodeTrustedImageDataUrl(dataUrl: string, expectedMime: NativeChatSupportedImageMime): Buffer {
  const commaIdx = dataUrl.indexOf(',')
  if (commaIdx <= 0) {
    throw new NativeChatAdapterError('INVALID_INPUT', NATIVE_CHAT_CUSTOMER_MESSAGES.INVALID_INPUT)
  }
  const header = dataUrl.slice(0, commaIdx).toLowerCase()
  const base64 = dataUrl.slice(commaIdx + 1)
  const expectedToken = expectedMime === 'image/jpeg' ? 'image/jpe' : expectedMime
  if (!header.includes(expectedToken) && !(expectedMime === 'image/jpeg' && header.includes('image/jpg'))) {
    throw new NativeChatAdapterError('INVALID_INPUT', NATIVE_CHAT_CUSTOMER_MESSAGES.INVALID_INPUT)
  }
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new NativeChatAdapterError('ATTACHMENT_LIMIT_EXCEEDED', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED)
  }
  return bytes
}

function resolveDefaultAttachmentTempRoot(platform: NodeJS.Platform = process.platform): string {
  const baseTmp = os.tmpdir()
  if (platform === 'win32') return baseTmp
  try {
    return fs.realpathSync(baseTmp)
  } catch {
    return baseTmp
  }
}

async function readTrustedLocalAttachmentBytes(localPath: string): Promise<Buffer> {
  const safePath = validateTrustedAttachmentLocalPath(localPath)
  if (!safePath) {
    throw new NativeChatAdapterError('INVALID_INPUT', NATIVE_CHAT_CUSTOMER_MESSAGES.INVALID_INPUT)
  }
  try {
    assertNoReparseComponents(safePath, 'DeepSeek 附件文件')
    return await readBoundedFile(safePath, MAX_ATTACHMENT_BYTES, 'DeepSeek 附件文件', {
      originalPath: true,
      assertCurrent: () => undefined,
    })
  } catch (error) {
    if (error instanceof NativeChatAdapterError) throw error
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new NativeChatAdapterError('ATTACHMENT_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND)
    }
    if (error instanceof Error && /超过\s+\d+\s+KB\s+安全上限/u.test(error.message)) {
      throw new NativeChatAdapterError('ATTACHMENT_LIMIT_EXCEEDED', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED)
    }
    throw new NativeChatAdapterError('BACKEND_GUARD_BLOCKED', NATIVE_CHAT_CUSTOMER_MESSAGES.BACKEND_GUARD_BLOCKED, { cause: error })
  }
}

function convertWorkerQuestionsToChatItems(items: readonly CodexhostQuestionItem[]): ChatQuestionItem[] {
  // DSH ask_user_question 无必答约束，ModernHarnessSession 固定上报 optional: false；
  // 与 Claude/Codex 适配器保持一致不标 required: true，确保用户可通过 unanswered: true 跳过而由底层 reject 结算。
  return items.map((q) => {
    if (q.type === 'choice') {
      const options: ChatQuestionOption[] = q.options.map((opt) => ({
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      }))
      return {
        id: q.id,
        question: q.prompt,
        multiSelect: q.multiple,
        options,
        ...(q.allowOther ? { allowFreeText: true } : {}),
      }
    }
    return {
      id: q.id,
      question: q.prompt,
      multiSelect: false,
      options: [],
      allowFreeText: true,
      ...(q.secret ? { secretInput: true } : {}),
    }
  })
}

export function createDeepSeekNativeChatAdapter(
  deps: DeepSeekNativeChatAdapterDeps,
): NativeChatProviderAdapter {
  const rpcTimeoutMs = deps.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  const stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  const closeTimeoutMs = deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS

  const listeners = new Set<(event: NativeChatAdapterEvent) => void>()
  const sessions = new Map<string, ActiveDeepSeekSession>()
  // Out of use, but not proven gone: their tool may still be changing files.
  const unclosed = new Set<string>()
  const approvalToSessionId = new Map<string, string>()
  const pendingQuestionMeta = new Map<string, PendingQuestionMeta>()
  const pendingCleanups = new Set<Promise<void>>()
  const observedSecrets = new Set<string>()

  function trackSecret(secret: string | undefined): void {
    if (typeof secret === 'string' && secret.trim().length >= 3) {
      observedSecrets.add(secret)
    }
  }

  function currentSensitiveValues(): readonly string[] {
    const combined = [...(deps.getSensitiveValues?.() ?? []), ...observedSecrets]
    return [...new Set(combined.filter((s) => typeof s === 'string' && s.length >= 3))]
  }

  function sanitizeText(raw: string): string {
    let text = raw
    for (const secret of currentSensitiveValues()) {
      text = text.split(secret).join('[REDACTED]')
    }
    return redactDiagnosticText(redactSecretShapes(text), {
      userHome: deps.userHome,
      sensitiveValues: currentSensitiveValues(),
    })
  }

  function emitEvent(event: NativeChatAdapterEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 订阅者异常不得中断事件泵
      }
    }
  }

  function toNormalizedError(error: unknown, upstreamError?: DeepSeekLoopbackUpstreamError) {
    const options = { redact: sanitizeText, quotaContext: deps.getQuotaContext?.() }
    if (!upstreamError || error instanceof NativeChatAdapterError) {
      return mapErrorToNativeChatError(error && typeof error === 'object' ? error : sanitizeText(String(error)), options)
    }
    if (upstreamError.code === 'ATTACHMENT_LIMIT_EXCEEDED' && !upstreamError.errorObject) {
      const msg = sanitizeText(upstreamError.message) || NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED
      return mapErrorToNativeChatError(new NativeChatAdapterError('ATTACHMENT_LIMIT_EXCEEDED', msg, {
        customerMessage: msg,
        retryable: false,
        statusCode: upstreamError.statusCode,
      }), options)
    }
    // Both HTTP and SSE records already include the full envelope. Keep its nested
    // billing fields, but never let an upstream choose customerMessage or actionHint.
    return mapErrorToNativeChatError({
      statusCode: upstreamError.statusCode,
      code: upstreamError.code,
      kind: upstreamError.kind,
      message: upstreamError.message,
    }, {
      redact: sanitizeText,
      quotaContext: upstreamError.answerStarted ? undefined : options.quotaContext,
      quotaPayload: upstreamError.errorObject,
      inStream: upstreamError.inStream,
    })
  }

  function toAdapterError(error: unknown): NativeChatAdapterError {
    if (error instanceof NativeChatAdapterError) return error
    const normalized = toNormalizedError(error)
    const safeMsg = sanitizeText(error instanceof Error ? error.message : String(error))
    return new NativeChatAdapterError(normalized.code, safeMsg, {
      customerMessage: normalized.customerMessage,
      retryable: normalized.retryable,
      ...(normalized.actionHint !== undefined ? { actionHint: normalized.actionHint } : {}),
    })
  }

  function disconnectSession(
    session: ActiveDeepSeekSession,
    reason: string,
    rawError: unknown,
  ): void {
    if (session.disconnected || session.closing) return
    session.disconnected = true
    session.closing = true
    session.turnGate.dispose('session-disconnected')
    session.gateway.abortActiveRequests()

    const prevTurn = session.activeTurn
    if (prevTurn) {
      prevTurn.stopped = true
      prevTurn.settled = true
      clearTurnPendingMaps(prevTurn)
      session.activeTurn = null
    }
    sessions.delete(session.nativeSessionId)

    const cleanupTask = (async () => {
      await session.gateway.close().catch(() => undefined)
      await fs.promises.rm(session.allowedAttachmentDir, { recursive: true, force: true }).catch(() => undefined)
    })().finally(() => {
      pendingCleanups.delete(cleanupTask)
    })
    pendingCleanups.add(cleanupTask)

    emitEvent({
      type: 'disconnected',
      nativeSessionId: session.nativeSessionId,
      ...(prevTurn ? { turnId: prevTurn.turnId, requestId: prevTurn.requestId } : {}),
      reason: sanitizeText(reason),
      error: toNormalizedError(rawError),
    })
  }

  function handleHostEvent(event: CodexhostHostEvent): void {
    if (event.type === 'workerCrashed') {
      const safeErrorObj = new Error(event.message)
      for (const session of [...sessions.values()]) {
        disconnectSession(session, event.message, safeErrorObj)
      }
      return
    }

    if (!event.sessionId) return
    const session = sessions.get(event.sessionId)
    if (!session || session.closing || session.disconnected) return
    const turn = session.activeTurn

    switch (event.type) {
      case 'sessionClosed': {
        const msg = event.message || 'DeepSeek 会话进程已退出'
        disconnectSession(session, msg, new Error(msg))
        return
      }
      case 'textDelta': {
        if (!turn || turn.stopped || turn.settled) return
        if (event.channel !== 'reasoning' && event.delta.trim()) {
          turn.receivedAssistantText = true
        }
        emitEvent({
          type: 'text-delta',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          delta: event.delta,
          ...(event.channel ? { channel: event.channel } : {}),
        })
        return
      }
      case 'action': {
        if (!turn || turn.stopped || turn.settled) return
        if (event.phase === 'started') {
          turn.startedActionIds.add(event.itemId)
          emitEvent({
            type: 'action-started',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            actionId: event.itemId,
            actionType: event.itemType,
            title: sanitizeText(event.title || event.tool || event.itemType),
            ...(event.tool ? { toolName: event.tool } : {}),
            ...(event.server ? { server: event.server } : {}),
            ...(event.arguments !== undefined ? { arguments: event.arguments } : {}),
          })
          return
        }
        if (event.phase === 'completed') {
          if (!turn.startedActionIds.has(event.itemId)) {
            turn.startedActionIds.add(event.itemId)
            emitEvent({
              type: 'action-started',
              nativeSessionId: session.nativeSessionId,
              turnId: turn.turnId,
              requestId: turn.requestId,
              actionId: event.itemId,
              actionType: event.itemType,
              title: sanitizeText(event.title || event.tool || event.itemType),
              ...(event.tool ? { toolName: event.tool } : {}),
              ...(event.server ? { server: event.server } : {}),
              ...(event.arguments !== undefined ? { arguments: event.arguments } : {}),
            })
          }
          const status = event.status === 'failed'
            ? 'failed'
            : event.status === 'cancelled' || event.status === 'canceled'
              ? 'canceled'
              : 'completed'
          emitEvent({
            type: 'action-completed',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            actionId: event.itemId,
            actionType: event.itemType,
            ...(event.title ? { title: sanitizeText(event.title) } : {}),
            ...(event.tool ? { toolName: event.tool } : {}),
            status,
            ...(event.output !== undefined ? { output: event.output } : {}),
            ...(event.error ? { error: sanitizeText(event.error) } : {}),
          })
        }
        return
      }
      case 'approvalRequest': {
        if (!turn || turn.stopped || turn.settled) {
          void deps.codexhostHost.respondApproval({
            approvalId: event.approvalId,
            decision: 'deny',
            reason: 'Turn no longer active',
          }).catch(() => undefined)
          return
        }
        turn.pendingApprovals.add(event.approvalId)
        approvalToSessionId.set(event.approvalId, session.nativeSessionId)
        emitEvent({
          type: 'approval-requested',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          approvalId: event.approvalId,
          toolName: event.toolName,
          summary: sanitizeText(event.summary),
          ...(event.server ? { server: event.server } : {}),
          ...(event.arguments !== undefined ? { arguments: event.arguments } : {}),
          allowedDecisions: ['allow-once', 'deny'],
        })
        return
      }
      case 'questionRequest': {
        if (!turn || turn.stopped || turn.settled) {
          void deps.codexhostHost.respondQuestion({
            questionId: event.questionId,
            answers: {},
            cancelled: true,
          }).catch(() => undefined)
          return
        }
        turn.pendingQuestions.add(event.questionId)
        const optionRowsByQuestionId = new Map<string, readonly PendingQuestionOptionRow[]>()
        for (const q of event.questions) {
          if (q.type === 'choice') {
            optionRowsByQuestionId.set(
              q.id,
              q.options.map((opt) => ({
                displayedLabel: opt.label,
                rawValue: opt.value,
              })),
            )
          }
        }
        pendingQuestionMeta.set(event.questionId, {
          sessionId: session.nativeSessionId,
          optionRowsByQuestionId,
        })
        emitEvent({
          type: 'question-requested',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          questionId: event.questionId,
          questions: convertWorkerQuestionsToChatItems(event.questions),
        })
        return
      }
      case 'interactionClosed': {
        if (event.kind === 'approval' && event.approvalId) {
          approvalToSessionId.delete(event.approvalId)
          turn?.pendingApprovals.delete(event.approvalId)
        } else if (event.kind === 'question' && event.questionId) {
          pendingQuestionMeta.delete(event.questionId)
          turn?.pendingQuestions.delete(event.questionId)
        }
        if (typeof event.reason === 'string' && event.reason.trim().toLowerCase() === 'responded') {
          return
        }
        if (turn && !turn.settled) {
          const canceledActionId =
            event.callId
            || event.approvalId
            || event.questionId
            || event.interactionId
          emitEvent({
            type: 'action-completed',
            nativeSessionId: session.nativeSessionId,
            turnId: turn.turnId,
            requestId: turn.requestId,
            actionId: canceledActionId,
            actionType: event.kind === 'question' ? 'question' : 'approval',
            status: 'canceled',
            error: '工具已撤回本次确认，未执行该操作',
          })
        }
        return
      }
      case 'usage': {
        if (!turn || turn.stopped || turn.settled) return
        const validUsage = normalizeNativeChatTokenUsage(event.usage)
        if (!validUsage) return
        emitEvent({
          type: 'usage',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          usage: validUsage,
        })
        return
      }
      case 'error': {
        if (
          !event.requestId &&
          (event.code === 'processExited' || event.code === 'unavailable' || event.code === 'sessionNotFound')
        ) {
          disconnectSession(session, event.message, new Error(event.message))
        }
        return
      }
    }
  }

  const unsubscribeHost = deps.codexhostHost.subscribe(handleHostEvent)

  async function readOptions(input?: NativeChatReadOptionsInput): Promise<NativeChatProviderOptions> {
    const runtime = await deps.resolveRuntime({
      purpose: 'read-options',
      projectFolder: input?.projectFolder,
      signal: input?.signal,
    })

    const defs = (runtime.models ?? []).map(normalizeModelDefinition).filter((d) => d.id.length > 0)
    const workerModels = buildWorkerModelSpecs(defs)
    const checkResult = await deps.codexhostHost.check({
      engine: 'deepseek',
      ...(input?.projectFolder ? { cwd: input.projectFolder } : {}),
      ...(runtime.dshHomeDir ? { dshHomeDir: runtime.dshHomeDir } : {}),
      ...(runtime.providerId ? { provider: runtime.providerId } : {}),
      ...(workerModels.length > 0 ? { models: workerModels } : {}),
      ...(runtime.executablePath !== undefined ? { executablePath: runtime.executablePath } : {}),
      ...(runtime.harnessLaunch !== undefined ? { harnessLaunch: runtime.harnessLaunch } : {}),
      ...(runtime.environment ? { environment: runtime.environment } : {}),
      timeoutMs: input?.timeoutMs ?? rpcTimeoutMs,
      signal: input?.signal,
    })

    if (checkResult.status === 'notInstalled') {
      throw new NativeChatAdapterError(
        'TOOL_NOT_INSTALLED',
        checkResult.message ? sanitizeText(checkResult.message) : NATIVE_CHAT_CUSTOMER_MESSAGES.TOOL_NOT_INSTALLED,
      )
    }
    if (checkResult.status !== 'ready' && defs.length === 0) {
      throw new NativeChatAdapterError(
        'PROVIDER_UNAVAILABLE',
        checkResult.message ? sanitizeText(checkResult.message) : NATIVE_CHAT_CUSTOMER_MESSAGES.PROVIDER_UNAVAILABLE,
      )
    }

    const defaultModelId = runtime.defaultModelId && defs.some((d) => d.id === runtime.defaultModelId)
      ? runtime.defaultModelId
      : defs[0]?.id ?? null
    const modelOptions = defs.map((d) => buildModelOption(d, defaultModelId))
    const selectedTarget =
      (input?.modelId ? modelOptions.find((m) => m.id === input.modelId) : undefined)
      ?? (defaultModelId ? modelOptions.find((m) => m.id === defaultModelId) : undefined)
      ?? modelOptions[0]

    return normalizeNativeChatProviderOptions({
      providerId: 'deepseek',
      models: modelOptions,
      defaultModelId,
      effortOptions: selectedTarget?.reasoningEfforts ?? null,
      defaultEffort: selectedTarget?.defaultReasoningEffort ?? null,
      contextWindowTokens: selectedTarget?.contextWindowTokens ?? null,
      permissionModes: ['ask', 'accept-edits', 'full-access'],
      defaultPermissionMode: 'ask',
      permissionBoundaries: DEEPSEEK_PERMISSION_BOUNDARIES,
      interactionModeSupport: { supported: false },
      supportsPlanMode: false,
    })
  }

  async function createSessionAttachmentDir(): Promise<string> {
    const baseRoot = deps.attachmentTempRoot ?? resolveDefaultAttachmentTempRoot()
    const created = await fs.promises.mkdtemp(path.join(baseRoot, 'xm-dsh-att-'))
    try {
      assertNoReparseComponents(created, 'DeepSeek 附件临时目录')
      return created
    } catch (error) {
      await fs.promises.rm(created, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  async function stageTurnAttachments(
    session: ActiveDeepSeekSession,
    attachments: NativeChatAdapterSendMessageInput['attachments'],
    targetModelId: string | null,
  ): Promise<CodexhostTurnAttachmentInput[]> {
    if (!attachments || attachments.length === 0) return []
    const resolveAtt = deps.resolveAttachment
    if (!resolveAtt) {
      throw new NativeChatAdapterError('ATTACHMENT_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND)
    }

    const results: CodexhostTurnAttachmentInput[] = []
    for (const att of attachments) {
      const resolved = await resolveAtt(att)
      if (!resolved) {
        throw new NativeChatAdapterError('ATTACHMENT_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND)
      }
      if (resolved.kind === 'text') {
        results.push({
          type: 'text',
          text: resolved.text,
          ...(att.name ? { name: att.name } : {}),
        })
        continue
      }
      if (resolved.kind === 'image') {
        if (!isSupportedNativeChatImageMime(resolved.mimeType)) {
          throw new NativeChatAdapterError('ATTACHMENT_IMAGES_UNSUPPORTED', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_IMAGES_UNSUPPORTED)
        }
        const selectedDef = targetModelId ? session.modelCatalogMap.get(targetModelId) : undefined
        if (selectedDef && selectedDef.supportsImages !== true && session.modelCatalogMap.size > 0) {
          throw new NativeChatAdapterError('ATTACHMENT_IMAGES_UNSUPPORTED', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_IMAGES_UNSUPPORTED)
        }
        let bytes: Buffer
        if (resolved.bytes) {
          bytes = resolved.bytes
        } else if (resolved.dataUrl) {
          const validUrl = validateTrustedImageDataUrl(resolved.dataUrl)
          if (!validUrl) {
            throw new NativeChatAdapterError('INVALID_INPUT', NATIVE_CHAT_CUSTOMER_MESSAGES.INVALID_INPUT)
          }
          bytes = decodeTrustedImageDataUrl(validUrl, resolved.mimeType)
        } else if (resolved.localPath) {
          bytes = await readTrustedLocalAttachmentBytes(resolved.localPath)
        } else {
          throw new NativeChatAdapterError('ATTACHMENT_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND)
        }
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
          throw new NativeChatAdapterError('ATTACHMENT_LIMIT_EXCEEDED', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED)
        }
        const stagedPath = path.join(session.allowedAttachmentDir, sanitizeAttachmentFileName(att.name, mimeToExt(resolved.mimeType)))
        await fs.promises.writeFile(stagedPath, bytes)
        results.push({
          type: 'image',
          path: stagedPath,
          mimeType: resolved.mimeType,
          ...(att.name ? { name: att.name } : {}),
        })
        continue
      }

      let fileBytes: Buffer
      if (resolved.bytes) {
        fileBytes = resolved.bytes
      } else if (resolved.text !== undefined) {
        fileBytes = Buffer.from(resolved.text, 'utf8')
      } else if (resolved.localPath) {
        fileBytes = await readTrustedLocalAttachmentBytes(resolved.localPath)
      } else {
        throw new NativeChatAdapterError('ATTACHMENT_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_NOT_FOUND)
      }
      if (fileBytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new NativeChatAdapterError('ATTACHMENT_LIMIT_EXCEEDED', NATIVE_CHAT_CUSTOMER_MESSAGES.ATTACHMENT_LIMIT_EXCEEDED)
      }
      const stagedPath = path.join(session.allowedAttachmentDir, sanitizeAttachmentFileName(att.name, '.txt'))
      await fs.promises.writeFile(stagedPath, fileBytes)
      results.push({
        type: 'file',
        path: stagedPath,
        ...(resolved.mimeType ? { mimeType: resolved.mimeType } : att.mimeType ? { mimeType: att.mimeType } : {}),
        ...(att.name ? { name: att.name } : {}),
      })
    }
    return results
  }

  async function cleanupStagedAttachmentFiles(staged: readonly CodexhostTurnAttachmentInput[]): Promise<void> {
    await Promise.allSettled(
      staged
        .filter((att): att is Extract<CodexhostTurnAttachmentInput, { type: 'image' | 'file' }> => att.type !== 'text')
        .map((att) => fs.promises.rm(att.path, { force: true })),
    )
  }

  async function openOrResumeSession(
    input: NativeChatAdapterOpenOrResumeSessionInput,
  ): Promise<NativeChatSessionHandle> {
    if (input.signal?.aborted) {
      throw new NativeChatAdapterError('ABORT_ERR', 'openOrResumeSession aborted')
    }
    const wirePermission = mapChatPermissionToDeepSeek(input.permissionMode)
    if (!wirePermission) {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_REQUIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_REQUIRED,
      )
    }

    const runtime = await deps.resolveRuntime({
      purpose: 'session',
      projectFolder: input.projectFolder,
      nativeSessionId: input.nativeSessionId,
      signal: input.signal,
    })

    const defs = (runtime.models ?? []).map(normalizeModelDefinition).filter((d) => d.id.length > 0)
    const modelCatalogMap = new Map<string, DeepSeekModelDefinition>(defs.map((d) => [d.id, d]))
    const selectedModelId = input.modelId?.trim() || runtime.defaultModelId?.trim() || defs[0]?.id || null
    const workerModels = buildWorkerModelSpecs(
      defs.length > 0 ? defs : (selectedModelId ? [{ id: selectedModelId }] : []),
    )
    const providerId = runtime.providerId?.trim() || 'xingmang-gateway'
    const requestedNativeId = typeof input.nativeSessionId === 'string' && input.nativeSessionId.trim()
      ? input.nativeSessionId.trim()
      : null
    const sessionId = requestedNativeId ?? `xm-dsh-${randomUUID()}`

    let allowedAttachmentDir: string | null = null
    let gateway: DeepSeekLoopbackGateway | null = null
    let sessionObj: ActiveDeepSeekSession | null = null
    let hostSessionOpened = false
    const turnGate = createLoopbackTurnGate()

    try {
      allowedAttachmentDir = await createSessionAttachmentDir()
      gateway = await startDeepSeekLoopbackGateway({
        allowedModels: workerModels.map((m) => m.id),
        allowLoopbackUpstream: deps.allowLoopbackUpstream,
        connectTimeoutMs: deps.connectTimeoutMs,
        idleTimeoutMs: deps.idleTimeoutMs,
        turnGate,
        onToolCall: (toolName) => {
          const turn = sessionObj?.activeTurn
          if (!sessionObj || !turn || turn.stopped || turn.settled) return
          emitEvent({
            type: 'action-preparing', nativeSessionId: sessionObj.nativeSessionId, turnId: turn.turnId, requestId: turn.requestId, toolName,
          })
        },
        resolveUpstream: async () => {
          const target = await deps.resolveUpstream({
            purpose: 'request',
            nativeSessionId: sessionObj?.nativeSessionId ?? sessionId,
            modelId: sessionObj?.modelId ?? selectedModelId,
          })
          trackSecret(target.apiKey)
          return target
        },
      })
      gateway.setExpectedModel(selectedModelId)

      sessionObj = {
        nativeSessionId: sessionId,
        projectFolder: input.projectFolder,
        providerId,
        allowedAttachmentDir,
        gateway,
        turnGate,
        modelCatalogMap,
        modelId: selectedModelId,
        reasoningEffort: input.reasoningEffort ?? null,
        lastAppliedEffort: input.reasoningEffort ?? null,
        permissionMode: input.permissionMode,
        stagingTurn: false,
        activeTurn: null,
        closing: false,
        disconnected: false,
      }

      const commonHostPayload = {
        sessionId,
        engine: 'deepseek' as const,
        cwd: input.projectFolder,
        profile: 'default' as const,
        sessionScope: 'home' as const,
        // The worker uses systemPrompt as the persona prefix, replacing the
        // native-workspace default in xingmang-isolation.ts. Keep that prefix.
        ...(deps.workspaceNotice ? { systemPrompt: 'You are a helpful AI assistant.\n\n' + deps.workspaceNotice } : {}),
        permissionMode: wirePermission,
        ...(selectedModelId ? { model: selectedModelId } : {}),
        ...(input.reasoningEffort ? { thinkingOptionId: input.reasoningEffort } : {}),
        ...(workerModels.length > 0 ? { models: workerModels } : {}),
        provider: providerId,
        baseUrl: gateway.baseUrl,
        apiKey: gateway.token,
        apiProtocol: 'openai-completions' as const,
        allowedAttachmentDir,
        ...(runtime.dshHomeDir ? { dshHomeDir: runtime.dshHomeDir } : {}),
        ...(runtime.sessionsDir ? { sessionsDir: runtime.sessionsDir } : {}),
        ...(runtime.harnessAccount ? { harnessAccount: runtime.harnessAccount } : {}),
        ...(runtime.executablePath !== undefined ? { executablePath: runtime.executablePath } : {}),
        ...(runtime.harnessLaunch !== undefined ? { harnessLaunch: runtime.harnessLaunch } : {}),
        ...(runtime.environment ? { environment: runtime.environment } : {}),
        timeoutMs: input.timeoutMs ?? rpcTimeoutMs,
        requestTimeoutMs: input.timeoutMs ?? rpcTimeoutMs,
        signal: input.signal,
      }

      const result = requestedNativeId
        ? await deps.codexhostHost.resume({
            ...commonHostPayload,
            nativeSessionId: requestedNativeId,
          })
        : await deps.codexhostHost.open(commonHostPayload)

      hostSessionOpened = true
      if (result.effectivePermissionModeId && result.effectivePermissionModeId !== wirePermission) {
        throw new NativeChatAdapterError(
          'PERMISSION_MODE_UNSUPPORTED',
          NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
        )
      }

      const openedEffort = result.effectiveThinkingOptionId ?? input.reasoningEffort ?? null
      sessionObj.lastAppliedEffort = openedEffort
      sessions.set(sessionId, sessionObj)

      return {
        nativeSessionId: sessionId,
        resumed: Boolean(requestedNativeId),
        projectFolder: input.projectFolder,
        modelId: selectedModelId,
        reasoningEffort: openedEffort,
        permissionMode: input.permissionMode,
        interactionMode: null,
      }
    } catch (error) {
      if (sessionObj && sessions.get(sessionId) === sessionObj) {
        sessions.delete(sessionId)
      }
      turnGate.dispose('open-failed')
      if (hostSessionOpened) {
        await deps.codexhostHost.close(sessionId, closeTimeoutMs).catch(() => undefined)
      }
      if (gateway) {
        await gateway.close().catch(() => undefined)
      }
      if (allowedAttachmentDir) {
        await fs.promises.rm(allowedAttachmentDir, { recursive: true, force: true }).catch(() => undefined)
      }
      throw toAdapterError(error)
    }
  }

  function clearTurnPendingMaps(turn: ActiveTurnState): void {
    for (const aprId of turn.pendingApprovals) {
      approvalToSessionId.delete(aprId)
    }
    for (const qId of turn.pendingQuestions) {
      pendingQuestionMeta.delete(qId)
    }
    turn.pendingApprovals.clear()
    turn.pendingQuestions.clear()
  }

  async function runHostSendTurn(
    session: ActiveDeepSeekSession,
    turn: ActiveTurnState,
    payload: {
      readonly text: string
      readonly attachments: CodexhostTurnAttachmentInput[]
      readonly modelId: string | null
      readonly reasoningEffort: string | null | undefined
      readonly wirePermission: CodexhostDeepSeekPermissionMode
      readonly signal?: AbortSignal
      readonly timeoutMs?: number
    },
  ): Promise<void> {
    try {
      const sendResult = await deps.codexhostHost.send({
        sessionId: session.nativeSessionId,
        text: payload.text,
        ...(payload.attachments.length > 0 ? { attachments: payload.attachments } : {}),
        ...(payload.modelId ? { model: payload.modelId } : {}),
        ...(payload.reasoningEffort !== undefined ? { thinkingOptionId: payload.reasoningEffort } : {}),
        permissionMode: payload.wirePermission,
        ...(payload.timeoutMs !== undefined ? { timeoutMs: payload.timeoutMs } : {}),
        ...(payload.signal ? { signal: payload.signal } : {}),
      })

      session.turnGate.closeTurn('completed', turn.requestId)
      session.gateway.abortActiveRequests()
      turn.settled = true
      clearTurnPendingMaps(turn)
      if (session.activeTurn === turn) {
        session.activeTurn = null
      }
      if (session.closing || session.disconnected || turn.stopped) return

      const upstreamErr = session.gateway.getLastUpstreamError()
      // A successful request for an earlier step is not itself an answer.
      // Keep actual text even if the tool made a trailing request that failed.
      const hasMainOutput = Boolean(sendResult.text?.trim()) || turn.receivedAssistantText
      if (sendResult.outcome === 'failed' || (upstreamErr && !hasMainOutput)) {
        emitEvent({
          type: 'turn-failed',
          nativeSessionId: session.nativeSessionId,
          turnId: turn.turnId,
          requestId: turn.requestId,
          error: toNormalizedError(new Error(upstreamErr?.message || 'Upstream response failed'), upstreamErr),
        })
        return
      }

      const finalUsage =
        normalizeNativeChatTokenUsage(sendResult.usage)
        ?? normalizeNativeChatTokenUsage(session.gateway.getLastObservedUsage())
        ?? normalizeNativeChatTokenUsage(session.gateway.getTurnUsageSnapshot())
      emitEvent({
        type: 'turn-completed',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId,
        requestId: turn.requestId,
        ...(sendResult.text ? { text: sendResult.text } : {}),
        ...(finalUsage ? { usage: finalUsage } : {}),
        ...(sendResult.outcome ? { stopReason: sendResult.outcome } : {}),
      })
    } catch (error) {
      session.turnGate.closeTurn('failed', turn.requestId)
      session.gateway.abortActiveRequests()
      turn.settled = true
      clearTurnPendingMaps(turn)
      if (session.activeTurn === turn) {
        session.activeTurn = null
      }
      if (session.closing || session.disconnected || turn.stopped) return

      const upstreamErr = session.gateway.getLastUpstreamError()
      emitEvent({
        type: 'turn-failed',
        nativeSessionId: session.nativeSessionId,
        turnId: turn.turnId,
        requestId: turn.requestId,
        error: toNormalizedError(error, upstreamErr),
      })
    }
  }

  async function sendMessage(
    input: NativeChatAdapterSendMessageInput,
  ): Promise<NativeChatAdapterSendMessageResult> {
    if (input.skillIds && input.skillIds.length > 0) {
      throw new NativeChatAdapterError('SKILL_UNSUPPORTED', NATIVE_CHAT_CUSTOMER_MESSAGES.SKILL_UNSUPPORTED)
    }
    if (input.signal?.aborted) {
      throw new NativeChatAdapterError('ABORT_ERR', 'sendMessage aborted')
    }
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closing || session.disconnected) {
      throw new NativeChatAdapterError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND)
    }
    if ((session.activeTurn && !session.activeTurn.settled) || session.stagingTurn) {
      throw new NativeChatAdapterError('TURN_ALREADY_RUNNING', NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING)
    }
    const wirePermission = mapChatPermissionToDeepSeek(input.permissionMode)
    if (!wirePermission) {
      throw new NativeChatAdapterError(
        'PERMISSION_MODE_UNSUPPORTED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.PERMISSION_MODE_UNSUPPORTED,
      )
    }

    const nextModelId = input.modelId !== undefined ? input.modelId : session.modelId
    const nextEffort = input.reasoningEffort !== undefined ? input.reasoningEffort : session.reasoningEffort
    const wireEffortToSend: string | null | undefined =
      input.reasoningEffort === null
        ? null
        : nextEffort !== null
          ? nextEffort
          : session.lastAppliedEffort !== null
            ? null
            : undefined

    session.stagingTurn = true
    let stagedAttachments: CodexhostTurnAttachmentInput[] = []
    try {
      stagedAttachments = await stageTurnAttachments(session, input.attachments, nextModelId)
    } finally {
      session.stagingTurn = false
    }

    if (input.signal?.aborted) {
      await cleanupStagedAttachmentFiles(stagedAttachments)
      throw new NativeChatAdapterError('ABORT_ERR', 'sendMessage aborted after attachment staging')
    }
    if (sessions.get(input.nativeSessionId) !== session || session.closing || session.disconnected) {
      await cleanupStagedAttachmentFiles(stagedAttachments)
      throw new NativeChatAdapterError('CONVERSATION_NOT_FOUND', NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_NOT_FOUND)
    }
    if (session.activeTurn && !session.activeTurn.settled) {
      await cleanupStagedAttachmentFiles(stagedAttachments)
      throw new NativeChatAdapterError('TURN_ALREADY_RUNNING', NATIVE_CHAT_CUSTOMER_MESSAGES.TURN_ALREADY_RUNNING)
    }

    session.modelId = nextModelId
    session.reasoningEffort = nextEffort
    session.lastAppliedEffort = nextEffort
    session.permissionMode = input.permissionMode

    const turnId = input.turnId?.trim() || `turn-${randomUUID()}`
    const turnState: ActiveTurnState = {
      requestId: input.requestId,
      turnId,
      stopped: false,
      settled: false,
      receivedAssistantText: false,
      startedActionIds: new Set(),
      pendingApprovals: new Set(),
      pendingQuestions: new Set(),
    }

    session.activeTurn = turnState
    session.gateway.resetObservedTurnState()
    session.gateway.setExpectedModel(nextModelId)
    session.turnGate.openTurn(input.requestId)

    emitEvent({
      type: 'turn-started',
      nativeSessionId: session.nativeSessionId,
      turnId,
      requestId: input.requestId,
      ...(nextModelId !== undefined ? { modelId: nextModelId } : {}),
      permissionMode: input.permissionMode,
      interactionMode: null,
    })

    void runHostSendTurn(session, turnState, {
      text: input.text,
      attachments: stagedAttachments,
      modelId: nextModelId,
      reasoningEffort: wireEffortToSend,
      wirePermission,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })

    return {
      requestId: input.requestId,
      nativeSessionId: session.nativeSessionId,
      turnId,
      accepted: true,
    }
  }

  async function stopTurn(input: NativeChatStopTurnInput): Promise<NativeChatStopTurnResult> {
    const session = sessions.get(input.nativeSessionId)
    if (!session || session.closing || session.disconnected) {
      return {
        nativeSessionId: input.nativeSessionId,
        stoppedTurnId: input.turnId ?? null,
        abortedUpstream: false,
        stopped: false,
      }
    }
    const turn = session.activeTurn
    session.turnGate.closeTurn('stopped', turn?.requestId)
    session.gateway.abortActiveRequests()
    if (!turn) {
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: input.turnId ?? null,
        abortedUpstream: true,
        stopped: true,
      }
    }
    turn.stopped = true
    clearTurnPendingMaps(turn)
    try {
      const stopRes = await deps.codexhostHost.stop(session.nativeSessionId, input.timeoutMs ?? stopTimeoutMs)
      return {
        nativeSessionId: session.nativeSessionId,
        stoppedTurnId: turn.turnId,
        abortedUpstream: true,
        stopped: stopRes.stopped !== false,
      }
    } catch (error) {
      throw toAdapterError(error)
    }
  }

  async function respondApproval(
    input: NativeChatRespondApprovalInput,
  ): Promise<NativeChatRespondApprovalResult> {
    const { approvalId, decision } = input
    const trackedSessionId = approvalToSessionId.get(approvalId)
    const session = trackedSessionId ? sessions.get(trackedSessionId) : undefined
    if (!session || session.closing || trackedSessionId !== input.nativeSessionId) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }
    const hostDecision = decision === 'allow-once' ? 'allow' : 'deny'
    // The host may act before it replies. Even a lost or mismatched receipt
    // must not make this approval available for a second dispatch.
    approvalToSessionId.delete(approvalId)
    session.activeTurn?.pendingApprovals.delete(approvalId)
    const receipt = await deps.codexhostHost.respondApproval({
      approvalId,
      decision: hostDecision,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return {
      approvalId,
      decision,
      accepted: receipt?.approvalId === approvalId && receipt.decision === hostDecision,
    }
  }

  async function respondQuestion(
    input: NativeChatRespondQuestionInput,
  ): Promise<NativeChatRespondQuestionResult> {
    const meta = pendingQuestionMeta.get(input.questionId)
    const sessionId = meta?.sessionId ?? input.nativeSessionId
    const session = sessions.get(sessionId)
    if (!session || session.closing || !meta) {
      throw new NativeChatAdapterError(
        'INTERACTIVE_REQUEST_EXPIRED',
        NATIVE_CHAT_CUSTOMER_MESSAGES.INTERACTIVE_REQUEST_EXPIRED,
      )
    }

    const mergedAnswers: Record<string, string[]> = {}
    if (input.answers) {
      for (const [qId, selected] of Object.entries(input.answers)) {
        if (Array.isArray(selected) && selected.length > 0) {
          const optionRows = meta.optionRowsByQuestionId.get(qId)
          if (!optionRows || optionRows.length === 0) {
            mergedAnswers[qId] = [...selected]
            continue
          }
          const usedIndices = new Set<number>()
          mergedAnswers[qId] = selected.map((choice) => {
            const unusedIdx = optionRows.findIndex(
              (row, idx) => !usedIndices.has(idx) && row.displayedLabel === choice,
            )
            if (unusedIdx !== -1) {
              usedIndices.add(unusedIdx)
              return optionRows[unusedIdx]!.rawValue
            }
            const firstMatch = optionRows.find((row) => row.displayedLabel === choice)
            return firstMatch ? firstMatch.rawValue : choice
          })
        }
      }
    }
    if (input.freeTextAnswers) {
      for (const [qId, freeText] of Object.entries(input.freeTextAnswers)) {
        const trimmed = typeof freeText === 'string' ? freeText.trim() : ''
        if (!trimmed) continue
        const existing = mergedAnswers[qId] ?? []
        mergedAnswers[qId] = [...existing, trimmed]
      }
    }
    const hasAnyAnswer = Object.keys(mergedAnswers).length > 0
    const isUnanswered = input.unanswered === true || !hasAnyAnswer

    await deps.codexhostHost.respondQuestion({
      questionId: input.questionId,
      answers: isUnanswered ? {} : mergedAnswers,
      cancelled: isUnanswered,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    pendingQuestionMeta.delete(input.questionId)
    session.activeTurn?.pendingQuestions.delete(input.questionId)
    return {
      questionId: input.questionId,
      accepted: true,
      unanswered: isUnanswered,
    }
  }

  async function cleanupSession(
    session: ActiveDeepSeekSession,
    timeoutMs: number,
  ): Promise<{ readonly closed: boolean; readonly timedOut: boolean; readonly error?: unknown }> {
    session.closing = true
    session.turnGate.dispose('session-closed')
    if (session.activeTurn) {
      session.activeTurn.stopped = true
      clearTurnPendingMaps(session.activeTurn)
      session.activeTurn = null
    }
    session.gateway.abortActiveRequests()
    let closedCleanly = true
    let timedOut = false
    let closeError: unknown
    try {
      const res = await deps.codexhostHost.close(session.nativeSessionId, timeoutMs)
      closedCleanly = res.closed !== false
      if (!closedCleanly) {
        timedOut = true
      }
    } catch (error) {
      closedCleanly = false
      closeError = error
      const errCode = (error as { code?: unknown } | null)?.code
      const errMsg = error instanceof Error ? error.message : String(error)
      timedOut = errCode === 'workerTimeout' || /timed?\s*out|超时/iu.test(errMsg)
    }
    await session.gateway.close().catch(() => undefined)
    await fs.promises.rm(session.allowedAttachmentDir, { recursive: true, force: true }).catch(() => undefined)
    sessions.delete(session.nativeSessionId)
    if (closedCleanly) unclosed.delete(session.nativeSessionId)
    else unclosed.add(session.nativeSessionId)
    return {
      closed: closedCleanly,
      timedOut,
      ...(closeError !== undefined ? { error: closeError } : {}),
    }
  }

  async function close(options?: NativeChatCloseOptions): Promise<NativeChatCloseResult> {
    const timeoutMs = options?.timeoutMs ?? closeTimeoutMs
    if (options?.nativeSessionId) {
      const target = sessions.get(options.nativeSessionId)
      if (!target) {
        await Promise.allSettled([...pendingCleanups])
        return { closed: !unclosed.has(options.nativeSessionId), forced: false, timedOut: false }
      }
      const res = await cleanupSession(target, timeoutMs)
      await Promise.allSettled([...pendingCleanups])
      return { closed: res.closed, forced: false, timedOut: res.timedOut }
    }

    const targets = [...sessions.values()]
    const results = await Promise.all(targets.map((s) => cleanupSession(s, timeoutMs)))
    await Promise.allSettled([...pendingCleanups])
    unsubscribeHost()
    const allClosed = unclosed.size === 0
    const anyTimedOut = results.some((r) => r.timedOut)
    return { closed: allClosed, forced: false, timedOut: anyTimedOut }
  }

  async function forceTerminate(options?: NativeChatCloseOptions): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? closeTimeoutMs
    if (options?.nativeSessionId) {
      const targetId = options.nativeSessionId
      const target = sessions.get(targetId)
      let needsForceKill = true
      if (target) {
        const res = await cleanupSession(target, timeoutMs)
        needsForceKill = !res.closed
      }
      let firstError: unknown
      if (needsForceKill) {
        try {
          await deps.codexhostHost.forceTerminateSession(targetId)
          unclosed.delete(targetId)
        } catch (killErr) {
          firstError = killErr
        }
      }
      await Promise.allSettled([...pendingCleanups])
      if (firstError) throw firstError
      return
    }

    const targets = [...sessions.values()]
    await Promise.all(targets.map((s) => cleanupSession(s, timeoutMs)))
    let firstError: unknown
    // Includes those an earlier `close` could not close.
    for (const sessionId of [...unclosed]) {
      try {
        await deps.codexhostHost.forceTerminateSession(sessionId)
        unclosed.delete(sessionId)
      } catch (killErr) {
        if (!firstError) firstError = killErr
      }
    }
    unsubscribeHost()
    await Promise.allSettled([...pendingCleanups])
    // Every DeepSeek conversation shares the host process. It is not ours to
    // stop: main.ts does that when the account changes or the app quits.
    if (firstError) {
      throw firstError
    }
  }

  function subscribe(listener: (event: NativeChatAdapterEvent) => void): UiUnsubscribe {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    providerId: 'deepseek',
    readOptions,
    openOrResumeSession,
    sendMessage,
    stopTurn,
    respondApproval,
    respondQuestion,
    close,
    forceTerminate,
    subscribe,
  }
}
