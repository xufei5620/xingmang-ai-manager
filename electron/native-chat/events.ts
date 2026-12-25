import { redactDiagnosticText } from '../diagnostics-redaction'
import { redactSecretShapes } from '../redaction-patterns'
import { extractRelayErrorDetail } from '../relay-quota-failure'
import { normalizeNativeChatTokenUsage } from './options'
import {
  NATIVE_CHAT_APPROVAL_DECISIONS,
  mapErrorToNativeChatError,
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
}

export interface ContentRedactionContext {
  readonly getSensitiveValues: () => readonly string[]
  readonly userHome: string
  readonly codexHome?: string
  readonly logFailure: (event: string, error: unknown, detail?: Record<string, unknown>) => void
}

export function createStreamBuffers(): NativeChatStreamBuffers {
  return { text: '', reasoning: '' }
}

export function clearStreamBuffers(buffers: NativeChatStreamBuffers): void {
  buffers.text = ''
  buffers.reasoning = ''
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
  let combined = buffers[channel] + delta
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
    buffers[channel] = combined.slice(combined.length - holdLen)
    combined = combined.slice(0, combined.length - holdLen)
  }
  return combined ? redactSecretShapes(combined) : ''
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
    buffers[channel] = ''
    if (!buffered) continue
    const safe = redactChatContentText(buffered, secrets)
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

/** 严格按公开契约白名单重构出站事件，剥离一切未声明私有字段并对文本/参数做内容脱敏。 */
export function buildWhitelistedAdapterEvent(
  raw: NativeChatAdapterEvent,
  buffers: NativeChatStreamBuffers,
  ctx: ContentRedactionContext,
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
    case 'action-started': {
      const args = raw.arguments !== undefined ? redactStructuredContent(raw.arguments, secrets) : undefined
      return {
        ...base,
        type: 'action-started',
        turnId: raw.turnId,
        actionId: raw.actionId,
        actionType: raw.actionType,
        title: redactText(raw.title),
        ...(raw.toolName !== undefined ? { toolName: redactText(raw.toolName) } : {}),
        ...(raw.server !== undefined ? { server: redactText(raw.server) } : {}),
        ...(args !== undefined ? { arguments: args.value } : {}),
        ...(args?.truncated ? { detailsTruncated: true } : {}),
      }
    }
    case 'action-completed': {
      const output = raw.output !== undefined ? redactStructuredContent(raw.output, secrets) : undefined
      return {
        ...base,
        type: 'action-completed',
        turnId: raw.turnId,
        actionId: raw.actionId,
        actionType: raw.actionType,
        ...(raw.title !== undefined ? { title: redactText(raw.title) } : {}),
        ...(raw.toolName !== undefined ? { toolName: redactText(raw.toolName) } : {}),
        status: raw.status,
        ...(output !== undefined ? { output: output.value } : {}),
        ...(output?.truncated ? { detailsTruncated: true } : {}),
        ...(raw.error !== undefined ? { error: redactText(raw.error) } : {}),
      }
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
        toolName: redactText(raw.toolName),
        summary: redactText(raw.summary),
        ...(raw.server !== undefined ? { server: redactText(raw.server) } : {}),
        ...(args !== undefined ? { arguments: args.value } : {}),
        ...(args?.truncated ? { detailsTruncated: true } : {}),
        allowedDecisions: filtered.length > 0 ? filtered : ['deny'],
      }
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
        ...(raw.text !== undefined ? { text: redactText(raw.text) } : {}),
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
