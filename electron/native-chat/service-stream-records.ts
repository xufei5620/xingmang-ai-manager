import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import type {
  ChatActivityKind,
  ChatActivityRecord,
  ChatContextUsage,
  ChatMessageRecord,
  ChatSubagentRef,
} from '../ui-bridge/core/chat-contract'
import type { ServiceProviderId } from './service-model'
import type { NativeChatActionCompletedEvent, NativeChatActionStartedEvent, NativeChatTokenUsage } from './types'

type Action = NativeChatActionStartedEvent | NativeChatActionCompletedEvent
const MAX_OUTPUT = 8 * 1024
const MAX_COMMAND = 4 * 1024

/** Helpers are numbered within a turn. Their own names and numbers never leave the adapter. */
export function helperRef(turnId: string, ordinal: number): ChatSubagentRef {
  return { subagentId: `${turnId}-helper-${ordinal}`, displayName: `帮手 ${ordinal}`, taskSummary: '' }
}

export function buildStreamUserMessage(input: ChatMessageRecord, turnId: string): ChatMessageRecord {
  const { messageId, content, createdAt, skillIds, attachments } = input
  return {
    messageId, turnId, role: 'user', status: input.status, content: redactSecretPatterns(content), createdAt,
    ...(skillIds ? { skillIds: [...skillIds] } : {}),
    ...(attachments ? {
      attachments: attachments.map(({ attachmentId, kind, name, sizeBytes, mimeType }) => ({
        attachmentId, kind, name: redactSecretPatterns(name), sizeBytes, ...(mimeType ? { mimeType } : {}),
      })),
    } : {}),
  }
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// Each usage notification is a snapshot, not another amount to add.
// Cached input may already be included. Never add it a second time.
export function buildStreamUsage(
  providerId: ServiceProviderId, sample: NativeChatTokenUsage, previous: ChatContextUsage,
): ChatContextUsage {
  const { inputTokens, outputTokens, totalTokens, contextWindowTokens } = sample
  const windowTokens = count(contextWindowTokens) && contextWindowTokens > 0
    ? contextWindowTokens : previous.status === 'unknown' ? undefined : previous.windowTokens
  if (!windowTokens) return { status: 'unknown', reason: 'provider-unreported' }
  const usedTokens = count(totalTokens) && totalTokens > 0 ? totalTokens
    : count(inputTokens) && count(outputTokens) ? inputTokens + outputTokens : undefined
  if (!count(usedTokens) || !usedTokens) {
    if (previous.status === 'known' && previous.windowTokens === windowTokens) return previous
    return { status: 'window-only', windowTokens, reason: 'usage-unreported' }
  }
  const percentage = Math.round(usedTokens / windowTokens * 1000) / 10
  return {
    status: 'known', windowTokens, usedTokens, percentage, estimated: false,
    critical: percentage >= 85, breakdown: [],
    ...(providerId === 'codex' ? { excludesSubagents: true } : {}),
  }
}

export function activityKind(event: Pick<Action, 'actionType' | 'toolName'>): ChatActivityKind {
  const kind = event.actionType.slice(0, 128).toLowerCase()
  const tool = event.toolName?.slice(0, 128).toLowerCase() ?? ''
  if (kind === 'mcp_tool' || kind === 'mcptoolcall' || tool.startsWith('mcp__')) return 'connector'
  if (['grep', 'glob', 'search', 'textsearch'].includes(tool)) return 'search'
  if (['command', 'commandexecution', 'shell', 'bash', 'exec_command', 'run_command'].includes(kind)
    || ['bash', 'shell', 'exec_command', 'run_command', 'commandexecution'].includes(tool)) return 'command'
  if (['read', 'read-file', 'read_file'].includes(kind) || ['read', 'read_file'].includes(tool)) return 'read-file'
  if (['file_change', 'filechange', 'write', 'edit-file'].includes(kind)
    || ['apply_patch', 'write', 'edit', 'multiedit', 'write_file', 'edit_file'].includes(tool)) return 'edit-file'
  if (['list-directory', 'list_directory', 'ls'].includes(kind) || ['ls', 'list_directory'].includes(tool)) return 'list-directory'
  if (['search', 'grep', 'glob'].includes(kind)) return 'search'
  if (['web', 'websearch', 'webfetch'].includes(kind) || ['websearch', 'webfetch'].includes(tool)) return 'web'
  if (['subagent', 'collabagenttoolcall'].includes(kind) || ['task', 'agent'].includes(tool)) return 'subagent'
  if (kind === 'reasoning' || kind === 'thinking') return 'thinking'
  return 'other'
}

function displayText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  if (value.length <= limit) return redactSecretPatterns(value)
  // A small V8 slice could otherwise keep the entire native output alive.
  const prefix = Buffer.from(value.slice(0, limit), 'utf16le').toString('utf16le')
  return redactSecretPatterns(prefix) + '…'
}

// The bridge receives an allowlist of scalar display fields. In particular,
// neither native action IDs nor raw objects from tools are part of this DTO.
export function buildActivityMessage(
  event: Action, providerId: ServiceProviderId, turnId: string, sequence: number, createdAt: string, previous?: ChatMessageRecord,
): ChatMessageRecord {
  const activityId = `${turnId}-activity-${sequence}`
  // Ordinary upstream items carry toolName. Only the adapter's own denial
  // receipt carries a local ordinal and no user-controlled presentation.
  if (providerId === 'codex' && !previous && event.type === 'action-completed' && event.status === 'canceled'
    && event.toolName === undefined && event.title === undefined && isRecord(event.output)
    && (event.actionType === 'subagent_command_denied' || event.actionType === 'subagent_file_change_denied')
    && count(event.output.subagentNumber) && event.output.subagentNumber > 0) {
    const ordinal = event.output.subagentNumber
    const command = event.actionType === 'subagent_command_denied'
    const label = command ? '帮手想执行命令，没有获准' : '帮手想修改文件，没有获准'
    return {
      messageId: activityId, role: 'tool', turnId, content: label, createdAt, status: 'stopped',
      activity: {
        activityId, sequence, kind: command ? 'command' : 'edit-file', status: 'denied', label,
        subagent: helperRef(turnId, ordinal),
      },
    }
  }
  const kind = previous?.activity?.kind ?? activityKind(event)
  const status = event.type === 'action-started' ? 'running' : event.status === 'canceled' ? 'stopped' : event.status
  const toolName = displayText(event.toolName, 128) ?? previous?.toolName
  const title = displayText(event.title, 256)
  // Claude puts the tool's own name in front of what it is about to do.
  const label = (toolName && title?.startsWith(toolName + ': ') ? title.slice(toolName.length + 2) : title) ?? previous?.activity?.label ?? toolName
  const command = kind === 'command' && event.type === 'action-started' && isRecord(event.arguments)
    ? displayText(event.arguments.command, MAX_COMMAND) : previous?.activity?.command
  const rawOutput = event.type === 'action-completed' ? event.output : undefined
  const output = displayText(rawOutput, MAX_OUTPUT)
  const truncated = event.detailsTruncated || (typeof rawOutput === 'string' && rawOutput.length > MAX_OUTPUT)
  const activity: ChatActivityRecord = {
    activityId, sequence, kind, status,
    ...(label ? { label } : {}),
    ...(command ? { command } : {}),
    ...(output ? { output } : {}),
    ...(truncated ? { outputTruncated: true } : {}),
  }
  return {
    messageId: activityId, role: 'tool', turnId, content: label ?? '', createdAt, activity,
    status: status === 'running' ? 'streaming' : status,
    ...(toolName ? { toolName } : {}),
  }
}
