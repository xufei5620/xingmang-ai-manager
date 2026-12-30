import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../input-guards'
import { redactSecretPatterns } from '../redaction-patterns'
import { resolveRelocatedPath } from '../relocated-folders'
import { ensureSafeDataDirectory, findReparseComponent } from '../safe-local-data'
import type { ChatDomainService, ChatErrorCode, ChatProjectFolderRef } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import { nativeChatIndexLimits } from './service-index-codec'
import type { IndexedConversation, NativeChatIndexStore } from './service-model'
import { reject } from './service-scope'

export interface NativeChatFolderDeps {
  store: NativeChatIndexStore
  getLease(): UiAccountLease | null
  isCurrent(lease: UiAccountLease): boolean
  /** Host-owned, account-specific full path. Never supplied by IPC. */
  defaultProjectPath(lease: UiAccountLease): string
  chooseFolder(confirmWorkspace?: string): Promise<string | null>
  /** After a restart, trust the folder a conversation was opened with as long as it is still the same one. */
  rememberFolders?: boolean
}

interface Project {
  projectPath: string
  projectFolder: ChatProjectFolderRef
}

export interface GrantedProject extends Project {
  folderIdentity: string | null
}

/** Resolved by the main process from the owner's project index, never from IPC. */
export interface NativeChatProjectTarget {
  readonly owner: UiAccountLease
  readonly projectPath: string
  readonly folderIdentity: string
}

export interface PreparedProject {
  readonly project: GrantedProject
  check(): void
  bind(conversationId: string): void
}

export interface NativeChatFolders extends Pick<ChatDomainService, 'selectProjectFolder'> {
  defaultProjectFolder(lease: UiAccountLease): ChatProjectFolderRef
  resolve(lease: UiAccountLease, folderId?: string | null, conversationId?: string): Promise<UiResult<GrantedProject, ChatErrorCode>>
  /** Gives the choice back to the customer if the conversation could not be created after all. */
  release(lease: UiAccountLease, conversationId: string): void
  /**
   * The same checks as `resolve`, but the selection stays usable. The full path
   * stays in the main process and has to be kept by the caller: a selection
   * runs out after half an hour.
   */
  inspect(lease: UiAccountLease, folderId: string | null): UiResult<Project, ChatErrorCode>
  /** Where a folder that was just chosen is, to show it to the customer. Says which of the things that can be wrong with it is. */
  locate(lease: UiAccountLease, folderId: string): UiResult<string, ChatErrorCode>
  inspectProject(lease: UiAccountLease, target: NativeChatProjectTarget): string | null
  draftDirectoryId(lease: UiAccountLease, folderId: string): string | undefined
  restoreDraftFolder(lease: UiAccountLease, target: NativeChatProjectTarget, directoryId: string): ChatProjectFolderRef | null
  prepareProject(lease: UiAccountLease, target: NativeChatProjectTarget): PreparedProject
  verify(lease: UiAccountLease, conversation: IndexedConversation): Promise<boolean>
  /** The same, but fails with the reason to tell the customer. */
  confirm(lease: UiAccountLease, conversation: IndexedConversation, options?: { existingOnly: boolean }): Promise<void>
  /**
   * For a folder that another feature of the main process has already been
   * given by the customer. Never pass a path on from a renderer.
   */
  grant(lease: UiAccountLease, projectPath: string): UiResult<ChatProjectFolderRef, ChatErrorCode>
  /** The same after a restart, for a conversation that was opened with this very folder. */
  regrant(lease: UiAccountLease, conversation: IndexedConversation, projectPath: string | null): Promise<boolean>
  clear(next?: UiAccountLease | null): void
}

interface Grant extends Project {
  fingerprint: string
  directoryId?: string
  conversationId?: string
  createdAt: number
}

interface Scope {
  lease: UiAccountLease
  defaultRef: ChatProjectFolderRef
  defaultIdentity?: string
  choosing: boolean
  staged: Map<string, Grant>
  bound: Map<string, Grant>
}

const maxPending = 32
const selectionLifetime = 30 * 60_000

function failure(code: ChatErrorCode, customerMessage: string): UiResult<never, ChatErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable: false } }
}

function invalid() {
  return failure('INVALID_INPUT', '无法使用这个工作文件夹，请重新选择。')
}

function switched() {
  return failure('ACCOUNT_SWITCHED', '登录状态已变化，请重新选择工作文件夹。')
}

function sameLease(a: UiAccountLease, b: UiAccountLease): boolean {
  return a.siteId === b.siteId && a.userId === b.userId && a.sessionRevision === b.sessionRevision
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= nativeChatIndexLimits.id
    && /^[a-z0-9][a-z0-9._-]*$/i.test(id) && !id.includes('..')
}

function selectionTarget(input: unknown): string | undefined | null {
  if (input === undefined) return undefined
  if (!isRecord(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return null
  const keys = Reflect.ownKeys(input)
  if (!keys.length) return undefined
  if (keys.length !== 1 || keys[0] !== 'conversationId') return null
  const field = Object.getOwnPropertyDescriptor(input, 'conversationId')
  return field && 'value' in field && (field.value === undefined || validId(field.value)) ? field.value : null
}

// The opaque reference is saved with the conversation. Tag new ones so a
// restart never opts old chats in, without changing the index format or
// mistaking a customer folder with the same display name for the default.
const sharedFolderPrefix = 'shared-'

function defaultRef(): ChatProjectFolderRef {
  return Object.freeze({ folderId: sharedFolderPrefix + randomUUID(), displayName: '默认文件夹', isDefaultWorkspace: true })
}

export function sharedWorkspaceNotice(folder: ChatProjectFolderRef): string | undefined {
  if (!folder.isDefaultWorkspace || !folder.folderId.startsWith(sharedFolderPrefix)) return undefined
  return '这个文件夹里可能有其他对话留下的文件。新建文件遇到重名时，请换个文件名，不要覆盖已有文件，除非用户明确指定要修改那份文件。'
}

function newScope(lease: UiAccountLease, previous?: Scope): Scope {
  const next: Scope = {
    lease: Object.freeze({ ...lease }), defaultRef: defaultRef(), choosing: false, staged: new Map(), bound: new Map(),
  }
  // Re-authenticating the same owner invalidates drafts and outstanding
  // dialogs. Only already-bound chats can reuse a proof, after an index read.
  if (previous && previous.lease.siteId === lease.siteId && previous.lease.userId === lease.userId) {
    next.defaultIdentity = previous.defaultIdentity
    for (const [id, grant] of previous.bound) {
      if (grant.conversationId) next.bound.set(id, grant)
    }
  }
  return next
}

function invalidPathPart(part: string): boolean {
  if (part.length > 255) return true
  return process.platform === 'win32' && (/[<>:"|?*]|[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(part.split('.')[0].trim()))
}

function directoryIdentity(folder: string, create = false): string {
  if (typeof folder !== 'string' || folder.length > nativeChatIndexLimits.projectPath
    || !path.isAbsolute(folder) || path.resolve(folder) !== folder || folder === path.parse(folder).root
    || /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufffd\ud800-\udfff]/u.test(folder)
    || /\b(?:sk-|gh[pousr]_|AKIA|Bearer\s+)/i.test(folder) || redactSecretPatterns(folder) !== folder
    || (process.platform === 'win32' ? !/^[a-z]:\\/i.test(folder) : folder.includes('\\'))) throw new Error()
  const name = path.basename(folder)
  const parts = folder.slice(path.parse(folder).root.length).split(path.sep)
  if (name.trim() !== name || /^(?:[a-z]:|file:)/i.test(name) || parts.length > 64 || parts.some(invalidPathPart)) {
    throw new Error()
  }
  // Inspect the original path before ensureSafeDataDirectory can follow a
  // same-user relocation. A project grant must never silently change targets.
  if (findReparseComponent(folder)) throw new Error()
  if (create) ensureSafeDataDirectory(folder, '默认工作目录')
  const stat = fs.lstatSync(folder, { bigint: true })
  // Win32 may canonicalize the case of an ancestor (e.g. a packaged app's
  // TEMP root). Keep the reparse and file-identity checks above and below.
  const canonical = fs.realpathSync.native(folder)
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino ||
      (process.platform === 'win32' ? path.relative(canonical, folder) !== '' : canonical !== folder)) throw new Error()
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

/**
 * A dialog, or a path set by somebody else, may spell a folder differently from
 * the disk, which treats both as the same. Every later check compares exact
 * paths, so settle on the spelling of the disk. Anything but a difference in
 * spelling is a link and stays as it is, to be refused.
 */
function asOnDisk(folder: string): string {
  try {
    if (path.resolve(folder) !== folder || findReparseComponent(folder)) return folder
    const actual = fs.realpathSync.native(folder)
    return actual.normalize().toLowerCase() === folder.normalize().toLowerCase() ? actual : folder
  } catch {
    return folder
  }
}

/** 主进程保存的工作文件夹要和对话服务核对的是同一个位置，权限仍由 directoryIdentity 判定。 */
export function resolveChosenProjectFolder(chosen: string): string {
  return path.resolve(chosen) === chosen ? asOnDisk(resolveRelocatedPath(chosen)) : chosen
}

// The number of a drive can change when the computer restarts. The folder's own
// number together with the time it was made does not, and a copy has another.
function lastingIdentity(fingerprint: string): string {
  return fingerprint.slice(fingerprint.indexOf(':') + 1)
}

function folderIsGone(folder: string): boolean {
  try {
    return !fs.statSync(folder).isDirectory()
  } catch (error) {
    return isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  }
}

function folderIsClosed(folder: string): boolean {
  try {
    fs.opendirSync(folder).closeSync()
    return false
  } catch (error) {
    return isRecord(error) && (error.code === 'EACCES' || error.code === 'EPERM')
  }
}

function sameProject(a: Project, b: Project): boolean {
  return a.projectPath === b.projectPath && a.projectFolder.folderId === b.projectFolder.folderId
    && a.projectFolder.displayName === b.projectFolder.displayName
    && a.projectFolder.isDefaultWorkspace === b.projectFolder.isDefaultWorkspace
}

function remember(entries: Map<string, Grant>, grant: Grant, limit: number): void {
  entries.set(grant.projectFolder.folderId, grant)
  if (entries.size > limit) entries.delete(entries.keys().next().value!)
}

// Every folder selection has a fresh grant. A grant cannot identify a project,
// and a name alone would combine unrelated folders. Never walk these paths:
// the list must also work with an unplugged drive and gives no file access.
export function projectIds(lease: UiAccountLease) {
  const ids = new Map<string | null, string>()
  return (record: Pick<IndexedConversation, 'projectPath' | 'folderIdentity'> & { projectFolder?: IndexedConversation['projectFolder'] }, pathOnly = false) => {
    const location = record.projectPath
    const directory = record.projectFolder?.isDefaultWorkspace ? null
      : location.startsWith('/') ? path.posix.resolve(location) : path.win32.resolve(location).toLowerCase()
    // Reusing a path after a move must not give the replacement the old
    // project's settings. Older records have only the path to go by.
    const key = directory && record.folderIdentity && !pathOnly ? directory + '\0' + record.folderIdentity : directory
    let id = ids.get(key)
    if (!id) {
      id = createHash('sha256').update(JSON.stringify([lease.siteId, lease.userId, key])).digest('hex')
      ids.set(key, id)
    }
    return id
  }
}

export function createNativeChatFolders(deps: NativeChatFolderDeps): NativeChatFolders {
  let active: Scope | undefined

  function current(): Scope | undefined {
    try {
      const lease = deps.getLease()
      if (lease && (lease.siteId === 'xm' || lease.siteId === 'api') && Number.isSafeInteger(lease.userId)
        && lease.userId > 0 && Number.isSafeInteger(lease.sessionRevision) && lease.sessionRevision >= 0
        && deps.isCurrent(lease)) {
        if (!active || !sameLease(lease, active.lease)) active = newScope(lease, active)
        return active
      }
    } catch {
      // Host failures must not leave the last lease usable.
    }
    active = undefined
  }

  function workspace(scope: Scope, create: boolean) {
    const requested = deps.defaultProjectPath(scope.lease)
    if (create && !scope.defaultIdentity) directoryIdentity(requested, true)
    const projectPath = asOnDisk(requested)
    const fingerprint = directoryIdentity(projectPath)
    const identity = projectPath + '\0' + fingerprint
    if (scope.defaultIdentity && scope.defaultIdentity !== identity) throw new Error()
    scope.defaultIdentity = identity
    return { projectPath, fingerprint }
  }

  async function lookup(scope: Scope, id: string) {
    const index = await deps.store.read(scope.lease)
    return index.conversations.find(item => item.conversationId === id)
  }

  async function confirmLegacyWorkspace(scope: Scope, before: IndexedConversation): ReturnType<ChatDomainService['selectProjectFolder']> {
    // Never preselect a path from the index. Pin the host's own existing
    // directory across the dialog and save only its original identity.
    const { projectPath, fingerprint } = workspace(scope, false)
    if (projectPath !== before.projectPath) return invalid()
    const chosen = await deps.chooseFolder(projectPath)
    if (current() !== scope) return switched()
    if (chosen === null) return { ok: true, data: { canceled: true, folder: null } }
    if (asOnDisk(chosen) !== projectPath) return failure('PROJECT_FOLDER_NOT_FOUND', '请确认这段对话原来的默认工作目录。')
    await deps.store.update(scope.lease, draft => {
      const entry = draft.conversations.find(item => item.conversationId === before.conversationId)
      if (current() !== scope || !entry || !sameProject(before, entry) || entry.folderIdentity !== null
        || entry.nativeSessionId !== before.nativeSessionId || workspace(scope, false).fingerprint !== fingerprint) throw new Error()
      entry.folderIdentity = lastingIdentity(fingerprint)
    })
    if (current() !== scope) return switched()
    if (workspace(scope, false).fingerprint !== fingerprint) return invalid()
    return { ok: true, data: { canceled: false, folder: before.projectFolder } }
  }

  const selectProjectFolder: ChatDomainService['selectProjectFolder'] = async input => {
    const scope = current()
    if (!scope) return failure('UNAUTHENTICATED', '请登录后再选择工作文件夹。')
    if (scope.choosing) return failure('INVALID_INPUT', '请先完成上一次文件夹选择。')
    scope.choosing = true
    try {
      const conversationId = selectionTarget(input)
      if (conversationId === null) return invalid()
      const missing = failure('CONVERSATION_NOT_FOUND', '未找到这段对话。')
      const before = conversationId ? await lookup(scope, conversationId) : undefined
      if (current() !== scope) return switched()
      if (conversationId && !before) return missing
      if (before?.projectFolder.isDefaultWorkspace && before.folderIdentity === null) {
        return await confirmLegacyWorkspace(scope, before)
      }
      const chosen = await deps.chooseFolder()
      if (current() !== scope) return switched()
      if (chosen === null) return { ok: true, data: { canceled: true, folder: null } }
      // Desktop or Documents may have been moved to another local drive. Settle
      // on where it really is, then apply every check to that path unchanged.
      // Resolving also tidies a path, which must not make an odd one acceptable.
      const projectPath = resolveChosenProjectFolder(chosen)
      const fingerprint = directoryIdentity(projectPath)
      const saved = conversationId ? await lookup(scope, conversationId) : undefined
      if (current() !== scope) return switched()
      if (before && (!saved || !sameProject(before, saved))) return missing
      if (saved && fingerprint !== directoryIdentity(projectPath)) return invalid()
      const folder = Object.freeze({ folderId: randomUUID(), displayName: path.basename(projectPath), isDefaultWorkspace: false })
      const grant = { projectFolder: folder, projectPath, fingerprint, conversationId, createdAt: Date.now() }
      remember(scope.staged, grant, maxPending)
      // A persisted path alone cannot restore consent. Only a fresh native
      // selection of that exact project can re-authorize an existing chat.
      if (saved && !saved.projectFolder.isDefaultWorkspace && saved.projectPath === projectPath
        && saved.projectFolder.displayName === folder.displayName) {
        remember(scope.bound, { ...grant, projectFolder: { ...saved.projectFolder } }, nativeChatIndexLimits.conversations)
      }
      return { ok: true, data: { canceled: false, folder } }
    } catch {
      return current() === scope ? invalid() : switched()
    } finally {
      scope.choosing = false
    }
  }

  async function verify(lease: UiAccountLease, conversation: IndexedConversation, createWorkspace = true): Promise<boolean> {
    const scope = current()
    if (!scope || !sameLease(lease, scope.lease)) return false
    try {
      const { conversationId } = conversation
      const saved = await lookup(scope, conversationId)
      if (current() !== scope || !saved || conversationId !== conversation.conversationId
        || !sameProject(saved, conversation)) return false
      if (saved.projectFolder.isDefaultWorkspace) {
        const { projectPath, fingerprint } = workspace(scope, createWorkspace)
        if (projectPath !== saved.projectPath) return false
        // Old records had only a name. It cannot authorize a file operation
        // after a restart, even when another folder now has that name.
        if (!createWorkspace) return !!saved.folderIdentity && lastingIdentity(fingerprint) === saved.folderIdentity
        return true
      }
      const fingerprint = directoryIdentity(saved.projectPath)
      const grant = scope.bound.get(saved.projectFolder.folderId)
      if (!grant) {
        // The customer chose it once, for this very conversation. Another
        // folder under the same name was never chosen and must be asked for.
        if (!deps.rememberFolders || !saved.folderIdentity || lastingIdentity(fingerprint) !== saved.folderIdentity) return false
        const { projectPath, projectFolder } = saved
        remember(scope.bound, { projectPath, projectFolder, fingerprint, conversationId, createdAt: Date.now() }, nativeChatIndexLimits.conversations)
        return true
      }
      if (!sameProject(grant, saved) || (grant.conversationId && grant.conversationId !== conversationId)
        || fingerprint !== grant.fingerprint) return false
      grant.conversationId = conversationId
      return true
    } catch {
      return false
    }
  }

  function unusedSelection(scope: Scope, folderId: string): Grant | undefined {
    const grant = scope.staged.get(folderId)
    const age = grant ? Date.now() - grant.createdAt : -1
    return grant && !grant.conversationId && age >= 0 && age < selectionLifetime ? grant : undefined
  }

  function checkProject(lease: UiAccountLease, { owner, projectPath, folderIdentity }: NativeChatProjectTarget) {
    const scope = current()
    if (!scope || !sameLease(lease, scope.lease) || !sameLease(lease, owner)) reject('ACCOUNT_SWITCHED')
    // When running elevated, even a plausible path and identity in the index
    // are untrusted. Do not touch the path without a live grant for it.
    const allowed = new Set<string>()
    if (deps.rememberFolders !== true) {
      for (const grant of scope.bound.values()) {
        if (grant.conversationId && grant.projectPath === projectPath) allowed.add(grant.fingerprint)
      }
      for (const [id, grant] of scope.staged) {
        if (grant.projectPath === projectPath && unusedSelection(scope, id)) allowed.add(grant.fingerprint)
      }
      if (!allowed.size) return null
    }
    try {
      const fingerprint = directoryIdentity(projectPath)
      if (lastingIdentity(fingerprint) !== folderIdentity || (allowed.size && !allowed.has(fingerprint))) return null
      fs.opendirSync(projectPath).closeSync()
      return { scope, fingerprint }
    } catch {
      return null
    }
  }

  return {
    selectProjectFolder,
    defaultProjectFolder(lease) {
      const scope = current()
      return scope && sameLease(lease, scope.lease) ? scope.defaultRef : defaultRef()
    },
    async resolve(lease, folderId, conversationId) {
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) return switched()
      if (conversationId !== undefined && !validId(conversationId)) return invalid()
      try {
        if (folderId === undefined || folderId === null || folderId === scope.defaultRef.folderId) {
          const { projectPath, fingerprint } = workspace(scope, true)
          const folderIdentity = lastingIdentity(fingerprint)
          return { ok: true, data: { projectPath, projectFolder: scope.defaultRef, folderIdentity } }
        }
        const grant = scope.staged.get(folderId)
        if (!grant || (grant.conversationId && grant.conversationId !== conversationId)) return invalid()
        scope.staged.delete(folderId)
        const age = Date.now() - grant.createdAt
        if (age < 0 || age >= selectionLifetime || directoryIdentity(grant.projectPath) !== grant.fingerprint) return invalid()
        remember(scope.bound, { ...grant, conversationId }, nativeChatIndexLimits.conversations)
        return {
          ok: true,
          data: { projectPath: grant.projectPath, projectFolder: grant.projectFolder, folderIdentity: lastingIdentity(grant.fingerprint) },
        }
      } catch {
        return invalid()
      }
    },
    inspect(lease, folderId) {
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) return switched()
      try {
        if (folderId === null || folderId === scope.defaultRef.folderId) {
          return { ok: true, data: { projectPath: workspace(scope, true).projectPath, projectFolder: scope.defaultRef } }
        }
        const grant = unusedSelection(scope, folderId)
        if (!grant || directoryIdentity(grant.projectPath) !== grant.fingerprint) return invalid()
        return { ok: true, data: { projectPath: grant.projectPath, projectFolder: grant.projectFolder } }
      } catch {
        return invalid()
      }
    },
    locate(lease, folderId) {
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) return switched()
      const grant = unusedSelection(scope, folderId)
      if (!grant) return failure('PROJECT_FOLDER_NOT_FOUND', '这次选择已过期，请重新选择文件夹。')
      if (folderIsGone(grant.projectPath)) {
        return failure('PROJECT_FOLDER_NOT_FOUND', '这个文件夹已不存在，可能已改名、移走或删除，请重新选择。')
      }
      if (folderIsClosed(grant.projectPath)) return failure('INVALID_INPUT', '没有权限打开这个文件夹，请换一个文件夹。')
      try {
        return directoryIdentity(grant.projectPath) === grant.fingerprint ? { ok: true, data: grant.projectPath } : invalid()
      } catch {
        return invalid()
      }
    },
    inspectProject(lease, target) {
      return checkProject(lease, target) ? target.projectPath : null
    },
    draftDirectoryId(lease, folderId) {
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) return
      const grant = unusedSelection(scope, folderId)
      if (!grant) return
      // Use the identity from the picker, not a new occupant of the same
      // path. Saving a keystroke must neither stat a drive nor await a lookup.
      return grant.directoryId ??= projectIds(lease)({
        projectPath: grant.projectPath, folderIdentity: lastingIdentity(grant.fingerprint),
      })
    },
    restoreDraftFolder(lease, target, directoryId) {
      if (deps.rememberFolders !== true || projectIds(lease)(target) !== directoryId) return null
      const checked = checkProject(lease, target)
      if (!checked) return null
      const { scope, fingerprint } = checked
      const { projectPath } = target
      // A retry for a different, unreadable draft must not fill the pending
      // queue or extend the lifetime of the choice already on screen.
      for (const [id, grant] of scope.staged) {
        if (grant.directoryId === directoryId && grant.fingerprint === fingerprint && unusedSelection(scope, id)) return grant.projectFolder
      }
      const folder = Object.freeze({ folderId: randomUUID(), displayName: path.basename(projectPath), isDefaultWorkspace: false })
      remember(scope.staged, { projectFolder: folder, projectPath, fingerprint, directoryId, createdAt: Date.now() }, maxPending)
      return folder
    },
    prepareProject(lease, target) {
      const { scope, fingerprint } = checkProject(lease, target) ?? reject('PROJECT_FOLDER_NOT_FOUND')
      const { projectPath, folderIdentity } = target
      const projectFolder = Object.freeze({ folderId: randomUUID(), displayName: path.basename(projectPath), isDefaultWorkspace: false })
      return {
        project: { projectPath, projectFolder, folderIdentity },
        check() {
          const proof = checkProject(lease, { owner: lease, projectPath, folderIdentity })
          if (proof?.scope !== scope || proof.fingerprint !== fingerprint) reject('PROJECT_FOLDER_NOT_FOUND')
        },
        bind(conversationId) {
          // Only after a successful index write. Never put this private grant
          // in the bounded queue of folders waiting for a customer to use them.
          remember(scope.bound, { projectPath, projectFolder, fingerprint, conversationId, createdAt: Date.now() },
            nativeChatIndexLimits.conversations)
        },
      }
    },
    release(lease, conversationId) {
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) return
      for (const [id, grant] of scope.bound) {
        if (grant.conversationId !== conversationId) continue
        scope.bound.delete(id)
        remember(scope.staged, { ...grant, conversationId: undefined }, maxPending)
      }
    },
    verify,
    async confirm(lease, conversation, options) {
      // A new turn may need a workspace. Looking at an earlier one must not create an empty replacement.
      if (await verify(lease, conversation, !options?.existingOnly)) return
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) reject('ACCOUNT_SWITCHED')
      if (folderIsGone(conversation.projectPath)) reject('PROJECT_FOLDER_NOT_FOUND')
      reject('PROJECT_FOLDER_NOT_FOUND', '请重新选择这段对话的工作文件夹，再继续。')
    },
    grant(lease, chosen) {
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) return switched()
      try {
        const projectPath = resolveChosenProjectFolder(chosen)
        const fingerprint = directoryIdentity(projectPath)
        const folder = Object.freeze({ folderId: randomUUID(), displayName: path.basename(projectPath), isDefaultWorkspace: false })
        remember(scope.staged, { projectFolder: folder, projectPath, fingerprint, createdAt: Date.now() }, maxPending)
        return { ok: true, data: folder }
      } catch {
        return invalid()
      }
    },
    async regrant(lease, conversation, chosen) {
      const scope = current()
      if (!scope || !sameLease(lease, scope.lease)) return false
      try {
        const { conversationId, projectFolder, projectPath } = conversation
        if (chosen === null) return projectFolder.isDefaultWorkspace && workspace(scope, true).projectPath === projectPath
        if (projectFolder.isDefaultWorkspace || typeof chosen !== 'string'
          || resolveChosenProjectFolder(chosen) !== projectPath) return false
        const fingerprint = directoryIdentity(projectPath)
        remember(scope.bound, {
          projectFolder: { ...projectFolder }, projectPath, fingerprint, conversationId, createdAt: Date.now(),
        }, nativeChatIndexLimits.conversations)
        return true
      } catch {
        return false
      }
    },
    clear(next) {
      active = next ? newScope(next, active) : undefined
    },
  }
}
