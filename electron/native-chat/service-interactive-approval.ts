import fs from 'node:fs'
import path from 'node:path'
import { isRecord, isStringArray } from '../input-guards'
import { credentialArgumentValues, redactSecretPatterns } from '../redaction-patterns'
import { assertSafeDataFile, findReparseComponent, localPathPresentSync } from '../safe-local-data'
import type {
  ChatApprovalDetails,
  ChatApprovalFileItem,
  ChatApprovalKind,
  ChatApprovalShowCommandReason,
  ChatTrashDisposition,
} from '../ui-bridge/core/chat-contract'
import { commandReasons } from './service-interactive-commands'
import { createApprovalPreviews, type ApprovalPreview } from './service-interactive-preview'
import type { NativeChatApprovalRequestedEvent } from './types'

/** Full path, for the main process only. It must never reach the interface or a log. */
export interface NativeWriteTarget {
  readonly absolutePath: string
  readonly change: 'create' | 'modify'
}

/** Also what can only be refused. For telling which files a refused request was about. */
export type NativeFileChange = NativeWriteTarget
  | { readonly absolutePath: string; readonly change: 'delete' }
  | { readonly absolutePath: string; readonly change: 'move'; readonly movedTo: string; /** There is a file already, which would be gone. */ readonly replaces?: true }

interface FileScope {
  readonly item: ChatApprovalFileItem
  readonly target: NativeWriteTarget
  readonly unchanged: (onFileChanged?: () => void) => boolean
}

export interface NativeApproval {
  readonly toolName: string
  readonly approval: ChatApprovalDetails
  /** Set only if the request writes exactly these files and nothing else. */
  readonly writeTargets: readonly NativeWriteTarget[] | null
  /** Everything the request does to files, `null` unless all of it is certain. */
  readonly fileChanges: readonly NativeFileChange[] | null
  readonly unchanged: FileScope['unchanged']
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

function sameSpelling(left: string, right: string): boolean {
  return left === right || left.normalize().toLowerCase() === right.normalize().toLowerCase()
}

// Check the segments *before* resolve: a dot stays in place, but resolving a
// parent would erase part of the path the tool will actually traverse.
function requestedPath(project: string, input: unknown, kind: 'file' | 'cwd' | 'workdir'): string | null {
  if (!path.isAbsolute(project) || path.resolve(project) !== project || project === path.parse(project).root || /^[\\/]{2}/.test(project)
    || !visible(input, 4096) || input !== input.trim() || /^[\\/]{2}/.test(input)
    || (kind === 'cwd' && !path.isAbsolute(input))
    || (process.platform === 'win32' ? !/^[a-z]:[\\/]/i.test(input) && /^([a-z]:|[\\/])/i.test(input) : input.includes('\\'))) return null
  const parts = input.slice(path.parse(input).root.length).split(/[\\/]/)
  if (kind !== 'file' && parts.at(-1) === '') parts.pop()
  if (kind === 'file' && (parts.at(-1) === '.' || /\.(?:lnk|url|webloc)$/i.test(input))) return null
  if (parts.length > 64 || parts.some(p => p !== '.' && (!p || p.length > 255 || /[<>:"|?*\t\n]|[. ]$/.test(p)
    || /^(?:~|con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(p)))) return null
  const target = path.resolve(project, input)
  const prefix = target.split(path.sep).slice(0, project.split(path.sep).length).join(path.sep)
  // Only a prefilter. Never substitute the spelling of another file or folder.
  return sameSpelling(prefix, project) && (kind !== 'file' || target !== prefix) ? target : null
}

// Case and Unicode folding alone cannot prove identity on a case-sensitive
// volume. Ask the filesystem about the original spelling, including on consent.
function onDisk(requested: string, stat: fs.BigIntStats): string | null {
  if (stat.isSymbolicLink() || !stat.ino) return null
  const actual = fs.realpathSync.native(requested)
  if (actual === requested) return actual
  if (!sameSpelling(actual, requested)) return null
  const other = fs.lstatSync(actual, { bigint: true })
  return !other.isSymbolicLink() && stat.dev === other.dev && stat.ino === other.ino ? actual : null
}

interface VerifiedPlace {
  readonly absolutePath: string
  readonly relative: string
  readonly proof: string
}

/** Every part up to the target must be a plain folder on the same drive, reached without any link. */
function folderIdentity(project: string, folder: string): VerifiedPlace | null {
  try {
    if (findReparseComponent(folder)) return null
    const stat = fs.lstatSync(folder, { bigint: true })
    const root = fs.lstatSync(project, { bigint: true })
    if (!stat.isDirectory() || !root.isDirectory() || root.dev !== stat.dev) return null
    const base = onDisk(project, root)
    const actual = onDisk(folder, stat)
    if (!base || !actual || (actual !== base && !actual.startsWith(base + path.sep))) return null
    return { absolutePath: actual, relative: actual.slice(base.length + 1), proof: [root.dev, root.ino, stat.ino, stat.birthtimeNs].join('/') }
  } catch {
    return null
  }
}

// A new file may come with new folders around it. What can be proven is the
// nearest folder that exists. Everything below it must still be missing when
// the customer agrees, or somebody else has put something there meanwhile.
function fileIdentity(project: string, target: string, mayCreate: boolean): (VerifiedPlace & NativeWriteTarget & { fileProof?: string }) | null {
  try {
    let parent = path.dirname(target)
    while (mayCreate && !sameSpelling(parent, project) && !localPathPresentSync(parent)) parent = path.dirname(parent)
    const prefix = folderIdentity(project, parent)
    if (!prefix) return null
    if (parent !== path.dirname(target) || !assertSafeDataFile(target, '申请修改的文件')) {
      if (!mayCreate) return null
      const tail = target.slice(parent.length + 1)
      return {
        absolutePath: path.join(prefix.absolutePath, tail), relative: path.join(prefix.relative, tail),
        proof: [prefix.proof, tail].join('/'), change: 'create',
      }
    }
    const folder = fs.lstatSync(parent, { bigint: true })
    const stat = fs.lstatSync(target, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== folder.dev) return null
    const actual = onDisk(target, stat)
    if (!actual || path.dirname(actual) !== prefix.absolutePath) return null
    const fileProof = [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/')
    return {
      absolutePath: actual, relative: path.join(prefix.relative, path.basename(actual)),
      proof: [prefix.proof, fileProof].join('/'), fileProof, change: 'modify',
    }
  } catch {
    return null
  }
}

function singleFile(args: Record<string, unknown>): unknown {
  const fields = ['file_path', 'filePath', 'path'].filter(key => key in args)
  return fields.length === 1 ? args[fields[0]] : undefined
}

// Windows may report either side with a long-path prefix. Other device
// namespaces cannot be compared reliably without opening the destination.
function pathForOutsideCheck(value: string): string | null {
  if (process.platform !== 'win32') return value
  const plain = value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '').replace(/^\\\\\?\\UNC\\/i, '\\\\')
  // A verbatim path does not interpret ".." like a normal path.
  if (plain !== value && path.normalize(plain) !== plain) return null
  if (/^(?:[\\/]{2}[.?][\\/]|[\\/]\?\?[\\/]|[a-z]:(?![\\/]))/i.test(plain)) return null
  return plain
}

// A case or Unicode spelling difference does not prove a boundary crossing.
// The first distinct component can also be a Windows short name on either side.
function mayBeProjectAlias(project: string, target: string): boolean {
  const base = path.resolve(project).split(path.sep)
  const parts = target.split(path.sep)
  const index = base.findIndex((part, i) => parts[i] === undefined || !sameSpelling(part, parts[i]))
  if (index < 0) return true
  return process.platform === 'win32' && !!parts[index] && [base[index], parts[index]].some(part => /~\d+(?:\.[^.]+)?$/.test(part))
}

// Negative evidence only. Never open or preview the file outside the project,
// and never use a normalized name as proof that an operation can be allowed.
function outsideFile(project: string | undefined, file: unknown): ChatApprovalFileItem | null {
  if (!project || !path.isAbsolute(project) || typeof file !== 'string' || !file || file.length > 4096
    || file.includes('\0') || (process.platform !== 'win32' && file.includes('\\'))) return null
  const base = pathForOutsideCheck(project)
  const candidate = pathForOutsideCheck(file)
  if (!base || !candidate) return null
  const target = path.resolve(base, candidate)
  const relative = path.relative(base, target)
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return null
  if (mayBeProjectAlias(base, target)) return null
  const leaf = path.basename(file)
  const safe = visible(leaf, 255) && !/[<>:"|?*\t\n]|[. ]$/.test(leaf) && leaf === leaf.trim()
  return { displayName: safe ? leaf : '项目外文件', outsideProjectFolder: true }
}

function fileScope(
  project: string | undefined, args: Record<string, unknown>, mayCreate: boolean, preview: (target: string) => ApprovalPreview | null,
): FileScope | null {
  if (!project) return null
  const target = requestedPath(project, singleFile(args), 'file')
  if (!target) return null
  const place = fileIdentity(project, target, mayCreate)
  if (!place || !visible(place.relative, 4096)) return null
  const { absolutePath, change } = place
  return {
    item: {
      displayName: place.relative.split(path.sep).join('/'), outsideProjectFolder: false,
      ...(change === 'modify' && mayCreate ? { overwritesExisting: true as const } : {}), ...preview(absolutePath),
    },
    target: { absolutePath, change },
    unchanged: onFileChanged => {
      const now = fileIdentity(project, target, mayCreate)
      // A failed check or a different parent alone cannot prove the file changed.
      if (now?.absolutePath === absolutePath && now.fileProof !== place.fileProof) onFileChanged?.()
      return now?.absolutePath === absolutePath && now.change === change && now.proof === place.proof
    },
  }
}

function commandFolder(project: string, args: Record<string, unknown>) {
  const checks: Array<() => boolean> = []
  let name = ''
  for (const key of ['cwd', 'workdir'] as const) {
    if (args[key] == null) continue
    const folder = requestedPath(project, args[key], key)
    if (!folder) return null
    const place = folderIdentity(project, folder)
    if (!place || (place.relative && !visible(place.relative, 4096))) return null
    // Both fields may repeat the project itself. Never choose between two
    // different working directories on the customer's behalf.
    if (checks.length && (name || place.relative)) return null
    name = place.relative.split(path.sep).join('/')
    checks.push(() => {
      const now = folderIdentity(project, folder)
      return now?.absolutePath === place.absolutePath && now.proof === place.proof
    })
  }
  return { name, unchanged: () => checks.every(check => check()) }
}

function knownFields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key))
}

// Codex asks about a whole patch, naming its files in the step it belongs to.
// One file that cannot be confirmed makes the entire request unconfirmed. Only
// edits alone or deletions alone fit on one card: `scopes` is null for the rest.
function patchScopes(
  project: string | undefined, changes: unknown, deleting: boolean,
): { scopes: FileScope[] | null; all: NativeFileChange[]; items: ChatApprovalFileItem[] } | null {
  if (!Array.isArray(changes) || !changes.length || changes.length > 64) return null
  const previews = createApprovalPreviews()
  const scopes: FileScope[] = []
  const all: NativeFileChange[] = []
  const items: ChatApprovalFileItem[] = []
  for (const change of changes) {
    // A field we do not know may widen the change. Never ask about half of it.
    if (!isRecord(change) || !isRecord(change.kind) || !knownFields(change, ['path', 'kind', 'diff'])
      || !knownFields(change.kind, ['type', 'move_path'])) return null
    const { type, move_path: movedTo } = change.kind
    if ((type !== 'add' && type !== 'update' && type !== 'delete') || (movedTo != null && type !== 'update')) return null
    const scope = fileScope(project, { path: change.path }, type === 'add', target => previews.patch(type, change.diff, target))
    if (!scope) return null
    const { absolutePath } = scope.target
    if (type === 'delete') {
      all.push({ absolutePath, change: 'delete' })
      items.push({ ...scope.item, change: 'delete' })
      if (deleting) scopes.push(scope)
    } else if (movedTo != null) {
      const place = fileScope(project, { path: movedTo }, true, () => null)
      if (!place) return null
      const replaces = place.target.change === 'modify' ? { overwritesExisting: true as const } : {}
      all.push({ absolutePath, change: 'move', movedTo: place.target.absolutePath, ...(replaces.overwritesExisting ? { replaces: true } : {}) })
      items.push({ ...scope.item, change: 'move', movedToName: place.item.displayName, ...replaces })
    } else {
      all.push(scope.target)
      items.push({ ...scope.item, change: 'edit' })
      if (!deleting) scopes.push(scope)
    }
  }
  const fits = scopes.length === all.length && new Set(scopes.map(scope => scope.target.absolutePath)).size === scopes.length
  return { scopes: fits ? scopes : null, all, items }
}

/**
 * The contents are shown to the customer, not taken as proof of what will be
 * written. Something that looks like a key is masked there, and that must not
 * keep them from agreeing to a file whose place is certain.
 * A patch is left out: its text also names the files, so nothing in it may be masked.
 */
function withoutContents(args: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...args }
  for (const key of ['content', 'old_string', 'new_string', 'new_source']) {
    const value = args[key]
    if (typeof value === 'string') rest[key] = value.replace(/\[REDACTED\]|%USERPROFILE%/gi, '')
  }
  if (!Array.isArray(args.changes)) return rest
  return { ...rest, changes: args.changes.map(change => {
    if (!isRecord(change)) return change
    const { diff: _contents, ...target } = change
    return target
  }) }
}

interface PatchChange {
  readonly path: string
  readonly kind: { readonly type: string }
  diff: string
}

/**
 * DeepSeek hands over the patch as text, with paths from the project folder.
 * Its reader forgives blanks around a header and a few more spellings. A patch
 * that needs any of that is not taken apart here, so that we never name fewer
 * files than it changes.
 */
export function patchChanges(input: unknown): PatchChange[] | null {
  if (typeof input !== 'string' || input.length > 262_144) return null
  const lines = input.trim().split(/\r?\n/)
  if (lines.length < 3 || lines[0] !== '*** Begin Patch' || lines.pop() !== '*** End Patch') return null
  const changes: PatchChange[] = []
  for (const line of lines.slice(1)) {
    if (/[\0-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(line)) return null
    if (!line.trim().startsWith('***')) {
      const change = changes.at(-1)
      if (!change) return null
      // The contents of a new file, and the marked lines of any other.
      change.diff += (change.kind.type === 'add' ? line.slice(1) : line) + '\n'
      continue
    }
    if (line === '*** End of File') continue
    const header = /^\*\*\* (Add|Update|Delete) File: (\S(?:.*\S)?)$/.exec(line)
    if (!header) return null
    changes.push({ path: header[2], kind: { type: header[1].toLowerCase() }, diff: '' })
  }
  return changes
}

function commandText(value: unknown): string | undefined {
  if (visible(value, 8192)) return value
  // Preserve argument boundaries. An argv is not a shell string.
  if (!isStringArray(value, { maxItems: 128, maxLength: 2048 }) || !value.length
    || !value.every(arg => visible(arg)) || credentialArgumentValues(value).length) return
  const json = JSON.stringify(value)
  if (visible(json, 8192)) return json
}

const commonFields = ['threadId', 'turnId', 'itemId', 'callId', 'approvalId', 'description', 'reason', 'message', 'sandbox_permissions', 'justification']
const commandFields = [...commonFields, 'command', 'cwd', 'timeout', 'commandActions', 'parsedCmd', 'availableDecisions',
  'run_in_background', 'dangerouslyDisableSandbox', 'networkApprovalContext',
  // Codex: a wider permission on offer, which we never take, and where it runs.
  'proposedExecpolicyAmendment', 'kind', 'environmentId', 'startedAtMs',
  // DeepSeek.
  'workdir', 'timeoutMs']
const fileFields = [...commonFields, 'file_path', 'filePath', 'path', 'old_string', 'new_string', 'replace_all', 'content']
const notebookFields = ['notebook_path', 'new_source', 'cell_id', 'cell_type', 'edit_mode']
const networkFields = [...commonFields, 'url', 'host', 'networkHost', 'prompt']

// NotebookEdit modifies a cell in one existing notebook. A cell deletion is
// not a file deletion. Never infer the target from another tool's path fields.
function notebookScope(project: string | undefined, args: Record<string, unknown>) {
  const { notebook_path: file, new_source: source, cell_id: cell, cell_type: type, edit_mode: mode = 'replace' } = args
  if (!knownFields(args, notebookFields) || typeof file !== 'string' || !/\.ipynb$/i.test(file)
    || typeof source !== 'string' || (cell !== undefined && !visible(cell))
    || (type !== undefined && type !== 'code' && type !== 'markdown')
    || (mode !== 'insert' && mode !== 'replace' && mode !== 'delete')) return null
  if (mode !== 'insert' && cell === undefined) return null
  const scope = fileScope(project, { path: file }, false, () => null)
  if (!scope) return null
  const details = createApprovalPreviews().notebook(scope.target.absolutePath, cell, source, mode)
  if (!details || !scope.unchanged()) return null
  return { scope: { ...scope, item: { ...scope.item, ...details.preview } }, purpose: details.purpose }
}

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
  let fileChanges: NativeFileChange[] | null = null
  let named: ChatApprovalFileItem[] = []
  let aiPurpose: string | undefined
  let showCommandReasons: ChatApprovalShowCommandReason[] = []
  let trashDisposition: ChatTrashDisposition = 'unknown'
  let workFolder: { name: string; unchanged: () => boolean } | null = null
  // DeepSeek asks for a wider sandbox for this one step. The project folder is
  // what the customer opened. Anything beyond that can only be refused.
  const wider = args.sandbox_permissions != null && args.sandbox_permissions !== 'workspace-write'

  // Tool summaries are prose, never evidence of a target. Refuse broad grants,
  // mixed scopes and connector calls that only look like a built-in tool.
  if (event.server !== undefined || name.startsWith('mcp__')) {
    kind = 'connector'
  } else if (['commandexecution', 'exec_command', 'run_command', 'bash', 'shell', 'powershell', 'pwsh', 'command'].includes(name)) {
    kind = 'command'
    command = commandText(args.command)
    const purpose = args.justification ?? args.description ?? args.reason ?? event.summary
    if (command && visible(purpose) && purpose !== command) aiPurpose = purpose
    showCommandReasons = commandReasons(command ?? '', aiPurpose)
    if (args.dangerouslyDisableSandbox === true || wider) showCommandReasons.push({ code: 'requires-elevation' })
    // Codex names the folder in full, DeepSeek also from the project folder.
    if (args.cwd != null || args.workdir != null) {
      workFolder = projectPath ? commandFolder(projectPath, args) : null
      if (!workFolder) showCommandReasons.push({ code: 'outside-project-folder' })
    }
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
  } else if (name === 'notebookedit') {
    kind = 'edit-file'
    const notebook = notebookScope(projectPath, args)
    if (notebook) {
      scopes = [notebook.scope]
      fileChanges = [notebook.scope.target]
      aiPurpose = notebook.purpose
      complete = true
    }
  } else if (['edit', 'edit_file', 'write', 'write_file', 'filechange', 'apply_patch', 'delete', 'delete_file'].includes(name)) {
    kind = name.startsWith('delete') ? 'delete-file' : 'edit-file'
    if (visible(args.justification)) aiPurpose = args.justification
    if (wider) showCommandReasons.push({ code: 'requires-elevation' })
    const changes = name === 'apply_patch' ? patchChanges(args.input) : name === 'filechange' ? args.changes : null
    if (name === 'apply_patch' || changes != null) {
      const deleting = Array.isArray(changes) && changes.some(change => isRecord(change) && isRecord(change.kind) && change.kind.type === 'delete')
      if (deleting) kind = 'delete-file'
      if (onlyFields(args, [...commonFields, name === 'apply_patch' ? 'input' : 'changes', 'startedAtMs'])) {
        const patch = patchScopes(projectPath, changes, deleting)
        scopes = patch?.scopes ?? null
        fileChanges = patch?.all ?? null
        if (patch && !patch.scopes) named = patch.items
      }
      if (!fileChanges && Array.isArray(changes) && changes.length <= 64) {
        let outsideMove = false
        for (const change of changes) {
          if (!isRecord(change) || !isRecord(change.kind) || (change.kind.type !== 'add' && change.kind.type !== 'update')) continue
          const outside = outsideFile(projectPath, change.path)
          if (outside) named.push(outside)
          // Only the reason is certain for a move, but later entries may
          // still name other blocked writes that the customer should see.
          outsideMove ||= !!outsideFile(projectPath, change.kind.move_path)
        }
        if (outsideMove) showCommandReasons.push({ code: 'outside-project-folder' })
      }
      if (deleting && scopes) trashDisposition = 'permanent'
    } else {
      if (onlyFields(args, fileFields)) {
        const writes = name === 'write' || name === 'write_file'
        const scope = fileScope(projectPath, args, writes, target => createApprovalPreviews().edit(args, writes, target))
        scopes = scope && [scope]
        fileChanges = scope && kind === 'edit-file' ? [scope.target] : null
      }
      const outside = !scopes && kind === 'edit-file' && outsideFile(projectPath, singleFile(args))
      if (outside) named.push(outside)
    }
    if (named.some(file => file.outsideProjectFolder) || showCommandReasons.some(r => r.code === 'outside-project-folder')) {
      // A mixed patch that also deletes a file still needs the same refusal
      // for its outside write. A deletion by itself remains a deletion.
      kind = 'edit-file'
      aiPurpose = undefined
    }
    complete = !!scopes
  } else if (name === 'websearch') {
    // A search names no site. What it looks for is all there is to agree to.
    if (onlyFields(args, [...commonFields, 'query', 'allowed_domains', 'blocked_domains']) && visible(args.query, 1000)) {
      aiPurpose = `在网上搜索“${args.query}”`
    }
    complete = !!aiPurpose
  } else if (['webfetch', 'web_fetch', 'network', 'fetch'].includes(name)) {
    kind = 'network'
    if (onlyFields(args, networkFields)) networkHost = networkTarget(args)
    complete = !!networkHost
  }

  const shown = kind === 'edit-file' || kind === 'delete-file' ? withoutContents(args) : args
  const readable = !event.detailsTruncated && completeDetails(shown)
  // A missing preview must not hide a known refusal. Outside items contain
  // only a sanitized leaf, never the incomplete diff or its original path.
  const files = scopes ? scopes.map(scope => scope.item) : named.filter(file => readable || file.outsideProjectFolder)
  complete = complete && readable && !wider && event.allowedDecisions.includes('allow-once')
  return {
    toolName, writeTargets: complete && kind === 'edit-file' && scopes ? scopes.map(scope => scope.target) : null,
    fileChanges: readable ? fileChanges : null,
    unchanged: onFileChanged => (scopes ?? []).every(scope => scope.unchanged(kind === 'edit-file' ? onFileChanged : undefined))
      && (workFolder?.unchanged() ?? true),
    approval: {
      kind, files, trashDisposition,
      ...(command ? { command } : {}), ...(networkHost ? { networkHost } : {}), ...(workFolder?.name ? { folderName: workFolder.name } : {}), ...(aiPurpose ? { aiPurpose } : {}),
      showCommandReasons, queuePosition: 1, queueTotal: 1, complete,
    },
  }
}
