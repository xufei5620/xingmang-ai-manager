import fs from 'node:fs'
import path from 'node:path'
import { isRecord, isStringArray } from '../input-guards'
import { credentialArgumentValues, redactSecretPatterns } from '../redaction-patterns'
import { assertSafeDataFile, findReparseComponent } from '../safe-local-data'
import type {
  ChatApprovalDetails,
  ChatApprovalFileItem,
  ChatApprovalKind,
  ChatApprovalShowCommandReason,
} from '../ui-bridge/core/chat-contract'
import { commandReasons } from './service-interactive-commands'
import type { NativeChatApprovalRequestedEvent } from './types'

/** Full path, for the main process only. It must never reach the interface or a log. */
export interface NativeWriteTarget {
  readonly absolutePath: string
  readonly change: 'create' | 'modify'
}

/** Also what can only be refused. For telling which files a refused request was about. */
export type NativeFileChange = NativeWriteTarget
  | { readonly absolutePath: string; readonly change: 'delete' }
  | { readonly absolutePath: string; readonly change: 'move'; readonly movedTo: string }

interface FileScope {
  readonly item: ChatApprovalFileItem
  readonly target: NativeWriteTarget
  readonly unchanged: () => boolean
}

export interface NativeApproval {
  readonly toolName: string
  readonly approval: ChatApprovalDetails
  /** Set only if the request writes exactly these files and nothing else. */
  readonly writeTargets: readonly NativeWriteTarget[] | null
  /** Everything the request does to files, `null` unless all of it is certain. */
  readonly fileChanges: readonly NativeFileChange[] | null
  readonly unchanged: () => boolean
}

// The guard strips known secrets. A placeholder still means that the customer
// cannot see the exact command or scope, so it can never be a basis for consent.
const hidden = /\[(?:REDACTED|TRUNCATED|CIRCULAR)\]|%USERPROFILE%/i

function completeDetails(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return !hidden.test(value)
  if (value === null || typeof value !== 'object') return true
  return depth < 10 && Object.values(value).every(child => completeDetails(child, depth + 1))
}

function visible(value: unknown, limit = 2048): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim()
    && !hidden.test(value)
    && !/[\0-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|\bBearer\s+|--(?:token|password|api[-_]?key)\s/i.test(value)
    && redactSecretPatterns(value) === value
}

function hostName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 253 || !/^[a-z0-9.-]+$/i.test(value)
    || !value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return
  try {
    const canonical = new URL('https://' + value).hostname
    if (canonical === value.toLowerCase() && visible(canonical)) return canonical
  } catch {
    return
  }
}

function networkTarget(args: Record<string, unknown>): string | undefined {
  const targets = ['host', 'networkHost', 'url'].filter(key => key in args)
  if (targets.length !== 1) return
  if (targets[0] !== 'url') return hostName(args[targets[0]])
  if (!visible(args.url, 4096) || !/^https?:\/\/[a-z0-9.-]+(?:[/?#]|$)/i.test(args.url) || /[\s\\]/.test(args.url)) return
  try {
    const url = new URL(args.url)
    if (url.username || url.password || url.port) return
    const raw = args.url.split('/')[2].split(/[?#]/)[0]
    if (url.hostname === raw.toLowerCase()) return hostName(raw)
  } catch {
    return
  }
}

function fileIdentity(project: string, target: string, mayCreate: boolean): string | null {
  try {
    const parent = path.dirname(target)
    if (findReparseComponent(parent) || fs.realpathSync.native(parent) !== parent) return null
    const folder = fs.lstatSync(parent, { bigint: true })
    const root = fs.lstatSync(project, { bigint: true })
    if (!folder.isDirectory() || !root.isDirectory() || !folder.ino || !root.ino || root.dev !== folder.dev) return null
    const prefix = [root.dev, root.ino, folder.ino].join('/')
    if (!assertSafeDataFile(target, '申请修改的文件')) return mayCreate ? prefix : null
    const stat = fs.lstatSync(target, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || stat.dev !== folder.dev
      || fs.realpathSync.native(target) !== target) return null
    return [prefix, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/')
  } catch {
    return null
  }
}

function fileScope(project: string | undefined, args: Record<string, unknown>, mayCreate: boolean): FileScope | null {
  const fields = ['file_path', 'filePath', 'path'].filter(key => key in args)
  if (fields.length !== 1 || !project || !path.isAbsolute(project) || path.resolve(project) !== project
    || project === path.parse(project).root || /^[\\/]{2}/.test(project)) return null
  const file = args[fields[0]]
  if (!visible(file, 4096) || file !== file.trim() || /^[\\/]{2}/.test(file)
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(file) && /^([a-z]:|[\\/])/i.test(file))
    || (process.platform !== 'win32' && file.includes('\\'))) return null
  const parts = file.slice(path.parse(file).root.length).split(/[\\/]/)
  if (parts.length > 64 || parts.some(p => !p || p.length > 255 || /[<>:"|?*\t\n]|[. ]$/.test(p)
    || /^(?:~|con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(p))) return null
  const target = path.resolve(project, file)
  const relative = path.relative(project, target)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
    || path.join(project, relative) !== target) return null
  const proof = fileIdentity(project, target, mayCreate)
  if (!proof) return null
  return {
    item: { displayName: relative.split(path.sep).join('/'), outsideProjectFolder: false },
    // Whatever the tool calls it, adding a file that exists replaces it.
    target: { absolutePath: target, change: fs.existsSync(target) ? 'modify' : 'create' },
    unchanged: () => fileIdentity(project, target, mayCreate) === proof,
  }
}

function knownFields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key))
}

// Codex asks about a whole patch, naming its files in the step it belongs to.
// One file that cannot be confirmed makes the entire request unconfirmed.
function patchScopes(project: string | undefined, changes: unknown): { scopes: FileScope[] | null; all: NativeFileChange[] } | null {
  if (!Array.isArray(changes) || !changes.length || changes.length > 64) return null
  const scopes: FileScope[] = []
  const all: NativeFileChange[] = []
  for (const change of changes) {
    // A field we do not know may widen the change. Never ask about half of it.
    if (!isRecord(change) || !isRecord(change.kind) || !knownFields(change, ['path', 'kind'])
      || !knownFields(change.kind, ['type', 'move_path'])) return null
    const { type, move_path: movedTo } = change.kind
    if ((type !== 'add' && type !== 'update' && type !== 'delete') || (movedTo != null && type !== 'update')) return null
    const scope = fileScope(project, { path: change.path }, type === 'add')
    if (!scope) return null
    const { absolutePath } = scope.target
    if (type === 'delete') {
      all.push({ absolutePath, change: 'delete' })
    } else if (movedTo != null) {
      const place = fileScope(project, { path: movedTo }, true)
      if (!place) return null
      all.push({ absolutePath, change: 'move', movedTo: place.target.absolutePath })
    } else {
      all.push(scope.target)
      scopes.push(scope)
    }
  }
  return { scopes: scopes.length === all.length ? scopes : null, all }
}

function commandText(value: unknown): string | undefined {
  if (visible(value, 8192)) return value
  // Preserve argument boundaries. An argv is not a shell string.
  if (!isStringArray(value, { maxItems: 128, maxLength: 2048 }) || !value.length
    || !value.every(arg => visible(arg)) || credentialArgumentValues(value).length) return
  const json = JSON.stringify(value)
  if (visible(json, 8192)) return json
}

const commonFields = ['threadId', 'turnId', 'itemId', 'callId', 'approvalId', 'description', 'reason', 'message']
const commandFields = [...commonFields, 'command', 'cwd', 'timeout', 'commandActions', 'parsedCmd', 'availableDecisions',
  'run_in_background', 'dangerouslyDisableSandbox', 'networkApprovalContext',
  // Codex: a wider permission on offer, which we never take, and where it runs.
  'proposedExecpolicyAmendment', 'kind', 'environmentId', 'startedAtMs']
const fileFields = [...commonFields, 'file_path', 'filePath', 'path', 'old_string', 'new_string', 'replace_all', 'content']
const networkFields = [...commonFields, 'url', 'host', 'networkHost', 'prompt']

function onlyFields(args: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(args).every(k => args[k] == null || allowed.includes(k))
}

export function buildNativeApproval(event: NativeChatApprovalRequestedEvent, projectPath?: string): NativeApproval {
  const args = isRecord(event.arguments) ? event.arguments : {}
  const toolName = visible(event.toolName, 100) ? event.toolName : '未知操作'
  const name = toolName.toLowerCase()
  let kind: ChatApprovalKind = 'other'
  let complete = false
  let command: string | undefined
  let networkHost: string | undefined
  let scopes: FileScope[] | null = null
  let changes: NativeFileChange[] | null = null
  let aiPurpose: string | undefined
  let showCommandReasons: ChatApprovalShowCommandReason[] = []

  // Tool summaries are prose, never evidence of a target. Refuse broad grants,
  // mixed scopes and connector calls that only look like a built-in tool.
  if (event.server !== undefined || name.startsWith('mcp__')) {
    kind = 'connector'
  } else if (['commandexecution', 'exec_command', 'run_command', 'bash', 'shell', 'powershell', 'command'].includes(name)) {
    kind = 'command'
    command = commandText(args.command)
    const purpose = args.description ?? args.reason ?? event.summary
    if (command && visible(purpose) && purpose !== command) aiPurpose = purpose
    showCommandReasons = commandReasons(command ?? '', aiPurpose)
    if (args.dangerouslyDisableSandbox === true) showCommandReasons.push({ code: 'requires-elevation' })
    if (args.cwd != null && (!projectPath || args.cwd !== projectPath)) showCommandReasons.push({ code: 'outside-project-folder' })
    if (showCommandReasons.some(r => r.code === 'ambiguous-delete')) kind = 'ambiguous-delete'
    if (args.networkApprovalContext != null) {
      kind = 'network'
      const context = args.networkApprovalContext
      if (isRecord(context) && onlyFields(context, ['host', 'protocol'])) networkHost = hostName(context.host)
    }
    complete = !!command && onlyFields(args, commandFields)
      && (args.kind == null || args.kind === 'command') && (args.environmentId == null || args.environmentId === 'local')
      && !args.dangerouslyDisableSandbox
      && (args.availableDecisions == null || (Array.isArray(args.availableDecisions) && args.availableDecisions.includes('accept')))
      && (kind === 'command' || (kind === 'network' && !!networkHost))
      && !showCommandReasons.some(r => r.code === 'outside-project-folder' || r.code === 'ambiguous-delete')
  } else if (['edit', 'edit_file', 'write', 'write_file', 'filechange', 'delete', 'delete_file'].includes(name)) {
    kind = name.startsWith('delete') ? 'delete-file' : 'edit-file'
    if (name === 'filechange' && args.changes != null) {
      if (Array.isArray(args.changes) && args.changes.some(change => isRecord(change) && isRecord(change.kind) && change.kind.type === 'delete')) {
        kind = 'delete-file'
      }
      if (onlyFields(args, [...commonFields, 'changes', 'startedAtMs'])) {
        const patch = patchScopes(projectPath, args.changes)
        scopes = patch?.scopes ?? null
        changes = patch?.all ?? null
      }
    } else if (onlyFields(args, fileFields)) {
      const scope = fileScope(projectPath, args, name === 'write' || name === 'write_file')
      scopes = scope && [scope]
      changes = scope && kind === 'edit-file' ? [scope.target] : null
    }
    complete = !!scopes
  } else if (['webfetch', 'web_fetch', 'network', 'fetch'].includes(name)) {
    kind = 'network'
    if (onlyFields(args, networkFields)) networkHost = networkTarget(args)
    complete = !!networkHost
  }

  const readable = !event.detailsTruncated && completeDetails(args)
  complete = complete && readable && event.allowedDecisions.includes('allow-once')
  return {
    toolName, writeTargets: complete && kind === 'edit-file' && scopes ? scopes.map(scope => scope.target) : null,
    fileChanges: readable ? changes : null,
    unchanged: () => (scopes ?? []).every(scope => scope.unchanged()),
    approval: {
      kind, files: (scopes ?? []).map(scope => scope.item), trashDisposition: 'unknown',
      ...(command ? { command } : {}), ...(networkHost ? { networkHost } : {}), ...(aiPurpose ? { aiPurpose } : {}),
      showCommandReasons, queuePosition: 1, queueTotal: 1, complete,
    },
  }
}
