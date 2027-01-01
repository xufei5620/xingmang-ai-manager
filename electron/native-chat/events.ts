import { redactDiagnosticText } from '../diagnostics-redaction'
import { redactSecretShapes } from '../redaction-patterns'
import { extractRelayErrorDetail } from '../relay-quota-failure'
import type { HistoryFileChangeInput } from './history/transcript'
import { normalizeNativeChatTokenUsage } from './options'
import {
  NATIVE_CHAT_APPROVAL_DECISIONS,
  NATIVE_CHAT_QUESTION_LIMITS,
  mapErrorToNativeChatError,
  type ChatQuestionItem,
  type ChatQuestionOption,
  type NativeChatActionCompletedEvent,
  type NativeChatActionStartedEvent,
  type NativeChatAdapterEvent,
  type NativeChatApprovalDecision,
  type NativeChatGuardEvent,
} from './types'

const MAX_CONTENT_DEPTH = 10
const MAX_CONTENT_ITEMS = 512
const STREAM_CHANNELS = ['text', 'reasoning'] as const

export interface NativeChatStreamBuffers {
  text: string
  reasoning: string
  /** 工具动作之前先交出去的那几个字。后面若拼出完整敏感值，仍要连着它一起判断。 */
  released: { text: string; reasoning: string }
}

export interface ContentRedactionContext {
  readonly getSensitiveValues: () => readonly string[]
  readonly userHome: string
  readonly codexHome?: string
  readonly logFailure: (event: string, error: unknown, detail?: Record<string, unknown>) => void
}

type FileAction = NativeChatActionStartedEvent | NativeChatActionCompletedEvent

// Diagnostic paths such as ~/... and [CODEX_HOME]/... are for display only.
// Keep the exact names off the event, even across the guard's second whitelist
// pass. An IPC copy or a lookalike event cannot retrieve the original paths.
const liveCodexFiles = new WeakMap<FileAction, HistoryFileChangeInput[]>()

export function readLiveCodexFileChanges(event: FileAction): HistoryFileChangeInput[] | undefined {
  return liveCodexFiles.get(event)
}

function withCodexFiles(
  event: FileAction, files: HistoryFileChangeInput[] | undefined, ctx: ContentRedactionContext, secrets: readonly string[],
): FileAction {
  if (!files || event.actionType !== 'file_change' || event.toolName !== 'fileChange'
    || (event.type === 'action-started' ? event.server !== undefined : event.status !== 'completed')) return event
  if (event.detailsTruncated || files.length > MAX_CONTENT_ITEMS) return { ...event, detailsTruncated: true }
  // Never substitute a mask in a filename: it would point at a different file.
  // The guard may know more secrets than the adapter did on its first pass.
  function intact(name: string): boolean {
    return redactDiagnosticText(redactChatContentText(name, secrets), { sensitiveValues: secrets }) === name
  }
  const safe = files.filter(file => intact(file.path) && (!file.previousPath || intact(file.previousPath)))
  liveCodexFiles.set(event, safe.map(file => file.diff ? {
    ...file,
    diff: redactDiagnosticText(redactChatContentText(file.diff, secrets), {
      userHome: ctx.userHome, codexHome: ctx.codexHome, sensitiveValues: secrets,
    }),
  } : file))
  return event
}

export function createStreamBuffers(): NativeChatStreamBuffers {
  return { text: '', reasoning: '', released: { text: '', reasoning: '' } }
}

export function clearStreamBuffers(buffers: NativeChatStreamBuffers): void {
  buffers.text = ''
  buffers.reasoning = ''
  buffers.released = { text: '', reasoning: '' }
}

function withoutReleased(safe: string, released: string): string {
  let common = 0
  while (common < released.length && safe[common] === released[common]) common += 1
  return safe.slice(common)
}

export function redactChatContentText(value: string, secrets: readonly string[]): string {
  let result = value
  for (const secret of secrets) {
    result = result.split(secret).join('[REDACTED]')
  }
  return redactSecretShapes(result)
}

export function formatDiagnosticFailure(
  raw: unknown,
  ctx: Pick<ContentRedactionContext, 'userHome' | 'codexHome' | 'getSensitiveValues'>,
): string {
  let rawText = ''
  if (raw instanceof Error) {
    rawText = raw.message
  } else if (typeof raw === 'string') {
    rawText = raw
  } else if (raw && typeof raw === 'object') {
    const relayDetail = extractRelayErrorDetail(raw)
    const msg = typeof (raw as { message?: unknown }).message === 'string'
      ? (raw as { message: string }).message.trim()
      : ''
    if (relayDetail) {
      rawText = relayDetail
    } else if (msg) {
      rawText = msg
    } else {
      try {
        rawText = JSON.stringify(raw) ?? ''
      } catch {
        rawText = String(raw)
      }
    }
  } else {
    rawText = String(raw ?? '')
  }
  return redactDiagnosticText(rawText, {
    userHome: ctx.userHome,
    ...(ctx.codexHome ? { codexHome: ctx.codexHome } : {}),
    sensitiveValues: ctx.getSensitiveValues(),
  })
}

/**
 * 增量清洗流式输出片段，缓存尾部与星芒敏感值前缀重合的部分，防止密钥跨分片拆开泄漏。
 */
export function redactStreamDelta(
  buffers: NativeChatStreamBuffers,
  channel: 'text' | 'reasoning',
  delta: string,
  secrets: readonly string[],
): string {
  const released = buffers.released[channel]
  const pending = buffers[channel] + delta
  let combined = released + pending
  buffers[channel] = ''
  for (const secret of secrets) {
    combined = combined.split(secret).join('[REDACTED]')
  }

  let holdLen = 0
  const maxSecretLength = secrets.reduce((max, s) => Math.max(max, s.length), 0)
  if (maxSecretLength > 1 && combined.length > 0) {
    const maxLen = Math.min(combined.length, maxSecretLength - 1)
    outer: for (let len = maxLen; len >= 1; len -= 1) {
      const suffix = combined.slice(combined.length - len)
      for (const secret of secrets) {
        if (secret.length > len && secret.startsWith(suffix)) {
          holdLen = len
          break outer
        }
      }
    }
  }

  if (holdLen > 0) {
    if (released && combined.length - holdLen < released.length) {
      buffers[channel] = pending
      return ''
    }
    buffers[channel] = combined.slice(combined.length - holdLen)
    combined = combined.slice(0, combined.length - holdLen)
  }
  buffers.released[channel] = ''
  return combined ? withoutReleased(redactSecretShapes(combined), released) : ''
}

// 一轮收尾时留着的那段是某个敏感值的开头。八个字符以内多半只是碰巧相同，照原样补给客户；
// 再长就可能真是密钥的前半截，只能遮住。
const MAX_PLAIN_SECRET_PREFIX = 8

function heldSecretPrefixLength(text: string, secrets: readonly string[]): number {
  let held = 0
  for (const secret of secrets) {
    for (let length = Math.min(text.length, secret.length - 1); length > held; length -= 1) {
      if (text.endsWith(secret.slice(0, length))) held = length
    }
  }
  return held
}

/** 清洗一段不会再有后续的文字：完整敏感值照旧遮住，结尾停在敏感值中途且超过八个字符的也遮住。 */
export function redactFinishedText(value: string, secrets: readonly string[]): string {
  const safe = redactChatContentText(value, secrets)
  const held = heldSecretPrefixLength(safe, secrets)
  return held > MAX_PLAIN_SECRET_PREFIX ? `${safe.slice(0, safe.length - held)}[REDACTED]` : safe
}

export function flushStreamBuffers(
  buffers: NativeChatStreamBuffers,
  nativeSessionId: string,
  turnId: string,
  requestId: string | undefined,
  secrets: readonly string[],
  emit: (event: NativeChatGuardEvent) => void,
): void {
  for (const channel of STREAM_CHANNELS) {
    const buffered = buffers[channel]
    const released = buffers.released[channel]
    buffers[channel] = ''
    buffers.released[channel] = ''
    if (!buffered) continue
    const safe = withoutReleased(redactFinishedText(released + buffered, secrets), released)
    if (!safe) continue
    emit({
      type: 'text-delta',
      nativeSessionId,
      turnId,
      ...(requestId ? { requestId } : {}),
      delta: safe,
      ...(channel === 'reasoning' ? { channel } : {}),
    })
  }
}

/**
 * 工具动作前面的话要排在动作前面，留着的几个字先交出去，不然会落到动作后面那一段里。
 * 交出去的仍记着，后续拼成敏感值时照样遮住；超过八个字符的不提前交。
 */
export function releaseStreamTails(
  buffers: NativeChatStreamBuffers,
  nativeSessionId: string,
  turnId: string,
  requestId: string | undefined,
  emit: (event: NativeChatGuardEvent) => void,
): void {
  for (const channel of STREAM_CHANNELS) {
    const delta = buffers[channel]
    const released = buffers.released[channel] + delta
    if (!delta || released.length > MAX_PLAIN_SECRET_PREFIX) continue
    buffers[channel] = ''
    buffers.released[channel] = released
    emit({
      type: 'text-delta',
      nativeSessionId,
      turnId,
      ...(requestId ? { requestId } : {}),
      delta,
      ...(channel === 'reasoning' ? { channel } : {}),
    })
  }
}

function redactStructuredContent(
  value: unknown,
  secrets: readonly string[],
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): { readonly value: unknown; readonly truncated: boolean } {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return { value, truncated: false }
  }
  if (typeof value === 'string') return { value: redactChatContentText(value, secrets), truncated: false }
  if (depth >= MAX_CONTENT_DEPTH) return { value: undefined, truncated: true }
  if (typeof value !== 'object') return { value: redactChatContentText(String(value), secrets), truncated: false }
  if (seen.has(value)) return { value: undefined, truncated: true }

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let truncated = value.length > MAX_CONTENT_ITEMS
      const out: unknown[] = []
      for (const item of value.slice(0, MAX_CONTENT_ITEMS)) {
        const child = redactStructuredContent(item, secrets, depth + 1, seen)
        if (child.truncated) truncated = true
        if (child.value !== undefined) out.push(child.value)
      }
      return { value: out, truncated }
    }
    const entries = Object.entries(value as Record<string, unknown>)
    let truncated = entries.length > MAX_CONTENT_ITEMS
    const out: Record<string, unknown> = {}
    for (const [key, entry] of entries.slice(0, MAX_CONTENT_ITEMS)) {
      const child = redactStructuredContent(entry, secrets, depth + 1, seen)
      if (child.truncated) truncated = true
      if (child.value !== undefined) out[key] = child.value
    }
    return { value: out, truncated }
  } finally {
    seen.delete(value)
  }
}

/**
 * 严格校验并白名单重构提问条目；超过题数、选项数或字数上限时一律拒绝，严禁静默截断。
 * 成功时同步按位置返回未脱敏的原始选项标签，供守卫向工具回传答案时按位置还原。
 */
export function validateAndSanitizeQuestionItems(
  rawQuestions: unknown,
  redactText: (text: string) => string,
):
  | {
      readonly ok: true
      readonly questions: readonly ChatQuestionItem[]
      readonly rawOptionLabels: readonly (readonly string[])[]
    }
  | { readonly ok: false; readonly reason: string } {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return { ok: false, reason: 'questions must be a non-empty array' }
  }
  if (rawQuestions.length > NATIVE_CHAT_QUESTION_LIMITS.maxQuestions) {
    return { ok: false, reason: 'question count exceeds limit' }
  }

  const seenQuestionIds = new Set<string>()
  const sanitizedQuestions: ChatQuestionItem[] = []
  const rawOptionLabels: string[][] = []

  for (const rawItem of rawQuestions) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return { ok: false, reason: 'question entry must be an object' }
    }
    const item = rawItem as Record<string, unknown>
    const rawId = typeof item.id === 'string' ? item.id.trim() : ''
    if (!rawId || rawId.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength || seenQuestionIds.has(rawId)) {
      return { ok: false, reason: 'invalid or duplicate question id' }
    }
    seenQuestionIds.add(rawId)

    if (typeof item.question !== 'string') {
      return { ok: false, reason: 'question prompt must be a string' }
    }
    const rawQuestionText = item.question.trim()
    if (!rawQuestionText || item.question.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
      return { ok: false, reason: 'question prompt empty or exceeds limit' }
    }
    const sanitizedQuestionText = redactText(item.question).trim()
    if (!sanitizedQuestionText || sanitizedQuestionText.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
      return { ok: false, reason: 'sanitized question prompt empty or exceeds limit' }
    }

    let sanitizedHeader: string | undefined
    if (item.header !== undefined) {
      if (typeof item.header !== 'string') {
        return { ok: false, reason: 'question header must be a string' }
      }
      if (item.header.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return { ok: false, reason: 'question header exceeds limit' }
      }
      const cleanHeader = redactText(item.header)
      if (cleanHeader.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return { ok: false, reason: 'sanitized question header exceeds limit' }
      }
      sanitizedHeader = cleanHeader
    }

    if (typeof item.multiSelect !== 'boolean') {
      return { ok: false, reason: 'question multiSelect must be a boolean' }
    }
    if (item.required !== undefined && typeof item.required !== 'boolean') {
      return { ok: false, reason: 'question required must be a boolean' }
    }
    if (item.allowFreeText !== undefined && typeof item.allowFreeText !== 'boolean') {
      return { ok: false, reason: 'question allowFreeText must be a boolean' }
    }
    if (item.secretInput !== undefined && typeof item.secretInput !== 'boolean') {
      return { ok: false, reason: 'question secretInput must be a boolean' }
    }

    const allowFreeText = item.allowFreeText === true
    if (!Array.isArray(item.options)) {
      return { ok: false, reason: 'question options must be an array' }
    }
    if (item.options.length > NATIVE_CHAT_QUESTION_LIMITS.maxOptionsPerQuestion) {
      return { ok: false, reason: 'question options count exceeds limit' }
    }
    if (!allowFreeText && item.options.length === 0) {
      return { ok: false, reason: 'choice question requires at least one option' }
    }

    const seenLabels = new Set<string>()
    const sanitizedOptions: ChatQuestionOption[] = []
    const rawLabelsForQuestion: string[] = []
    for (const rawOpt of item.options) {
      if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) {
        return { ok: false, reason: 'question option must be an object' }
      }
      const opt = rawOpt as Record<string, unknown>
      if (typeof opt.label !== 'string') {
        return { ok: false, reason: 'question option label must be a string' }
      }
      if (!opt.label.trim() || opt.label.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return { ok: false, reason: 'question option label empty or exceeds limit' }
      }
      const cleanLabel = redactText(opt.label)
      if (!cleanLabel.trim() || cleanLabel.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
        return { ok: false, reason: 'sanitized question option label empty or exceeds limit' }
      }
      if (seenLabels.has(opt.label) || seenLabels.has(cleanLabel)) {
        return { ok: false, reason: 'duplicate question option label' }
      }
      seenLabels.add(opt.label)
      seenLabels.add(cleanLabel)

      let cleanDescription: string | undefined
      if (opt.description !== undefined) {
        if (typeof opt.description !== 'string' || opt.description.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return { ok: false, reason: 'question option description invalid or exceeds limit' }
        }
        const redactedDesc = redactText(opt.description)
        if (redactedDesc.length > NATIVE_CHAT_QUESTION_LIMITS.maxTextLength) {
          return { ok: false, reason: 'sanitized question option description exceeds limit' }
        }
        cleanDescription = redactedDesc
      }

      if (opt.recommended !== undefined && typeof opt.recommended !== 'boolean') {
        return { ok: false, reason: 'question option recommended must be a boolean' }
      }

      rawLabelsForQuestion.push(opt.label)
      sanitizedOptions.push({
        label: cleanLabel,
        ...(cleanDescription !== undefined ? { description: cleanDescription } : {}),
        ...(opt.recommended === true ? { recommended: true as const } : {}),
      })
    }

    rawOptionLabels.push(rawLabelsForQuestion)
    sanitizedQuestions.push({
      id: rawId,
      question: sanitizedQuestionText,
      ...(sanitizedHeader !== undefined ? { header: sanitizedHeader } : {}),
      multiSelect: item.multiSelect,
      ...(item.required === true ? { required: true as const } : {}),
      options: sanitizedOptions,
      ...(item.allowFreeText !== undefined ? { allowFreeText: item.allowFreeText } : {}),
      ...(item.secretInput !== undefined ? { secretInput: item.secretInput } : {}),
    })
  }

  return { ok: true, questions: sanitizedQuestions, rawOptionLabels }
}

export type BuildWhitelistedQuestionEventResult =
  | {
      readonly ok: true
      readonly event: Extract<NativeChatGuardEvent, { readonly type: 'question-requested' }>
      readonly rawOptionLabels: readonly (readonly string[])[]
    }
  | { readonly ok: false; readonly reason: string }

/** 白名单重构提问事件并同步返回原始选项标签映射（不转发任何未声明字段）。 */
export function buildWhitelistedQuestionEvent(
  raw: Extract<NativeChatAdapterEvent, { readonly type: 'question-requested' }>,
  ctx: Pick<ContentRedactionContext, 'getSensitiveValues'>,
): BuildWhitelistedQuestionEventResult {
  const questionId = typeof raw.questionId === 'string' ? raw.questionId.trim() : ''
  if (!questionId) return { ok: false, reason: 'invalid questionId' }
  const secrets = ctx.getSensitiveValues()
  const redactText = (text: string) => redactChatContentText(text, secrets)
  const validated = validateAndSanitizeQuestionItems(raw.questions, redactText)
  if (!validated.ok) return validated
  return {
    ok: true,
    event: {
      nativeSessionId: raw.nativeSessionId,
      ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
      ...(raw.timestamp !== undefined ? { timestamp: raw.timestamp } : {}),
      type: 'question-requested',
      ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}),
      questionId,
      questions: validated.questions,
      ...(raw.replyAsMessage === true ? { replyAsMessage: true as const } : {}),
    },
    rawOptionLabels: validated.rawOptionLabels,
  }
}

/** 严格按公开契约白名单重构出站事件，剥离一切未声明私有字段并对文本/参数做内容脱敏。 */
export function buildWhitelistedAdapterEvent(
  raw: NativeChatAdapterEvent,
  buffers: NativeChatStreamBuffers,
  ctx: ContentRedactionContext,
  codexFiles?: HistoryFileChangeInput[],
): NativeChatGuardEvent | null {
  const secrets = ctx.getSensitiveValues()
  const redactText = (text: string) => redactChatContentText(text, secrets)
  const base = {
    nativeSessionId: raw.nativeSessionId,
    ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
    ...(raw.timestamp !== undefined ? { timestamp: raw.timestamp } : {}),
  }

  switch (raw.type) {
    case 'turn-started':
      return {
        ...base,
        type: 'turn-started',
        turnId: raw.turnId,
        ...(raw.modelId !== undefined ? { modelId: raw.modelId } : {}),
        ...(raw.permissionMode !== undefined ? { permissionMode: raw.permissionMode } : {}),
        ...(raw.interactionMode !== undefined ? { interactionMode: raw.interactionMode } : {}),
      }
    case 'text-delta': {
      const delta = redactStreamDelta(buffers, raw.channel === 'reasoning' ? 'reasoning' : 'text', raw.delta, secrets)
      return delta ? { ...base, type: 'text-delta', turnId: raw.turnId, delta, ...(raw.channel !== undefined ? { channel: raw.channel } : {}) } : null
    }
    case 'message-ended':
      return { ...base, type: 'message-ended', turnId: raw.turnId }
    case 'action-preparing':
      return { ...base, type: 'action-preparing', turnId: raw.turnId, toolName: redactText(raw.toolName) }
    case 'action-started': {
      const args = raw.arguments !== undefined ? redactStructuredContent(raw.arguments, secrets) : undefined
      return withCodexFiles({
        ...base,
        type: 'action-started',
        turnId: raw.turnId,
        actionId: raw.actionId,
        actionType: raw.actionType,
        title: redactText(raw.title),
        ...(raw.toolName !== undefined ? { toolName: redactText(raw.toolName) } : {}),
        ...(raw.server !== undefined ? { server: redactText(raw.server) } : {}),
        ...(args !== undefined ? { arguments: args.value } : {}),
        ...(raw.detailsTruncated || args?.truncated ? { detailsTruncated: true } : {}),
      }, codexFiles ?? readLiveCodexFileChanges(raw), ctx, secrets)
    }
    case 'action-completed': {
      const output = raw.output !== undefined ? redactStructuredContent(raw.output, secrets) : undefined
      return withCodexFiles({
        ...base,
        type: 'action-completed',
        turnId: raw.turnId,
        actionId: raw.actionId,
        actionType: raw.actionType,
        ...(raw.title !== undefined ? { title: redactText(raw.title) } : {}),
        ...(raw.toolName !== undefined ? { toolName: redactText(raw.toolName) } : {}),
        status: raw.status,
        ...(output !== undefined ? { output: output.value } : {}),
        ...(raw.detailsTruncated || output?.truncated ? { detailsTruncated: true } : {}),
        ...(raw.error !== undefined ? { error: redactText(raw.error) } : {}),
      }, codexFiles ?? readLiveCodexFileChanges(raw), ctx, secrets)
    }
    case 'approval-requested': {
      const filtered = Array.isArray(raw.allowedDecisions)
        ? raw.allowedDecisions.filter((d, i, arr): d is NativeChatApprovalDecision =>
            NATIVE_CHAT_APPROVAL_DECISIONS.includes(d as NativeChatApprovalDecision) && arr.indexOf(d) === i)
        : []
      const args = raw.arguments !== undefined ? redactStructuredContent(raw.arguments, secrets) : undefined
      return {
        ...base,
        type: 'approval-requested',
        ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}),
        approvalId: raw.approvalId,
        ...(typeof raw.actionId === 'string' ? { actionId: raw.actionId } : {}),
        toolName: redactText(raw.toolName),
        summary: redactText(raw.summary),
        ...(raw.server !== undefined ? { server: redactText(raw.server) } : {}),
        ...(args !== undefined ? { arguments: args.value } : {}),
        ...(args?.truncated ? { detailsTruncated: true } : {}),
        ...(Number.isSafeInteger(raw.subagentNumber) && Number(raw.subagentNumber) > 0 ? { subagentNumber: Number(raw.subagentNumber) } : {}),
        allowedDecisions: filtered.length > 0 ? filtered : ['deny'],
      }
    }
    case 'question-requested': {
      const built = buildWhitelistedQuestionEvent(raw, ctx)
      return built.ok ? built.event : null
    }
    case 'usage': {
      const usage = normalizeNativeChatTokenUsage(raw.usage)
      return usage ? { ...base, type: 'usage', ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}), usage } : null
    }
    case 'turn-completed': {
      const usage = raw.usage !== undefined ? normalizeNativeChatTokenUsage(raw.usage) : undefined
      return {
        ...base,
        type: 'turn-completed',
        turnId: raw.turnId,
        ...(raw.text !== undefined ? { text: redactFinishedText(raw.text, secrets) } : {}),
        ...(raw.lastMessageOnly === true ? { lastMessageOnly: true } : {}),
        ...(raw.alreadyStreamed === true ? { alreadyStreamed: true } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(raw.stopReason !== undefined ? { stopReason: raw.stopReason } : {}),
      }
    }
    case 'turn-failed': {
      ctx.logFailure('native-chat.turn-failed', raw.error, { nativeSessionId: raw.nativeSessionId, ...(raw.turnId ? { turnId: raw.turnId } : {}) })
      return {
        ...base,
        type: 'turn-failed',
        ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}),
        error: mapErrorToNativeChatError(raw.error, { fallbackCode: 'PROVIDER_RESPONSE_FAILED', redact: redactText }),
      }
    }
    case 'disconnected': {
      const redactedReason = typeof raw.reason === 'string' && raw.reason.trim()
        ? formatDiagnosticFailure(raw.reason, ctx)
        : undefined
      const redactedError = raw.error !== undefined
        ? formatDiagnosticFailure(raw.error, ctx)
        : undefined
      ctx.logFailure('native-chat.disconnected', raw.error ?? raw.reason ?? 'disconnected', {
        nativeSessionId: raw.nativeSessionId,
        ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}),
        ...(redactedReason !== undefined ? { reason: redactedReason } : {}),
        ...(redactedError !== undefined ? { error: redactedError } : {}),
      })
      return {
        ...base,
        type: 'disconnected',
        ...(raw.turnId !== undefined ? { turnId: raw.turnId } : {}),
        error: mapErrorToNativeChatError(raw.error ?? raw.reason, { fallbackCode: 'NETWORK_ERROR', redact: redactText }),
      }
    }
  }
}
