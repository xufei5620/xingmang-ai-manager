import path from 'node:path'
import { isRecord } from '../../input-guards'
import type { HostedChatPort } from '../../native-chat/internal/types'
import { uiErr, uiOk } from '../../ui-bridge/core/common'
import type { TeamworkStartDraft, TeamworkStartDraftInput } from '../../ui-bridge/core/teamwork-contract'
import { teamworkDomain } from '../../ui-bridge/domains/teamwork'
import { createFollowUpDraftStore, startDraftKey } from './follow-up-draft-store'
import type { UiDomainEnvironment } from './types'

interface PickedFolder {
  readonly path: string
  readonly name: string
}

/** 盘上的样子。位置只在主进程里，加密存着，界面只拿到编号和名字。 */
export interface StoredTeamworkStart extends Pick<TeamworkStartDraft, 'clientRequestId' | 'text' | 'missingFolder'> {
  readonly folder?: PickedFolder
}

const maximumFolders = 32

function parseStored(value: unknown): StoredTeamworkStart {
  if (!isRecord(value)) throw new Error('分工草稿无效')
  const { folder, ...words } = value
  const { folderId: _none, ...draft } = teamworkDomain.methods.saveStartDraft.input({ ...words, folderId: null })
  if (folder === undefined) return draft
  if (!isRecord(folder) || typeof folder.path !== 'string' || !path.isAbsolute(folder.path) || folder.path.includes('\0') || typeof folder.name !== 'string' || !folder.name) throw new Error('分工草稿里的文件夹无效')
  return { ...draft, folder: { path: folder.path, name: folder.name } }
}

export function createTeamworkStartDrafts(environment: UiDomainEnvironment, chats: Pick<HostedChatPort, 'inspectFolder' | 'grantFolder'>) {
  const store = createFollowUpDraftStore(environment, 'teamwork-start', parseStored)
  // 管理员身份下，盘上记着的位置可能被别的程序改过，不拿来用，只请客户再选一次。
  const remembersFolders = environment.platform !== 'win32' || environment.hostOptions.systemService?.windowsExecutionMode === 'same-user'
  /** 这个人选过的。编号过了半小时、重新登录过就失效，记着位置才能接着用。换了人才清掉。 */
  const picked = new Map<string, PickedFolder>()
  let owner: string | null = null
  let resolving: Promise<unknown> = Promise.resolve()

  function currentLease() {
    const lease = environment.captureAccount()?.lease ?? null
    const next = lease && JSON.stringify([lease.siteId, lease.userId])
    if (next !== null && next !== owner) {
      owner = next
      picked.clear()
    }
    return lease
  }

  function remember(folderId: string, folder: PickedFolder): PickedFolder {
    picked.set(folderId, folder)
    const oldest = picked.keys().next()
    if (picked.size > maximumFolders && !oldest.done) picked.delete(oldest.value)
    return folder
  }

  /** 编号只能是客户在系统窗口里选出来的，或者下面读草稿时给出去的。 */
  async function folderOf(folderId: string): Promise<PickedFolder | null> {
    const lease = currentLease()
    if (!lease) return null
    const known = picked.get(folderId)
    if (known) return known
    const picker = owner
    const found = await chats.inspectFolder({ lease, folderId })
    if (!found.ok || owner !== picker) return null
    return remember(folderId, { path: found.data.projectPath, name: found.data.displayName })
  }

  return {
    async readStartDraft() {
      const saved = await store.listFollowUpDrafts()
      if (!saved.ok) return saved
      const [draft] = saved.data
      if (!draft) return uiOk(null)
      const { folder, ...words } = draft
      if (!folder) return uiOk({ ...words, folder: null })
      const lease = currentLease()
      const granted = lease && remembersFolders ? await chats.grantFolder({ lease, projectPath: folder.path }) : null
      if (!granted?.ok) return uiOk({ ...words, folder: null, missingFolder: folder.name })
      remember(granted.data.folderId, folder)
      return uiOk({ ...words, folder: { folderId: granted.data.folderId, name: folder.name } })
    },
    async saveStartDraft({ folderId, ...words }: TeamworkStartDraftInput) {
      const ticket = environment.captureAccount()
      // 查文件夹要等一下。排着队查，先写的才不会反过来盖掉后写的。
      const found = resolving.then(() => folderId === null ? null : folderOf(folderId))
      resolving = found.catch(() => undefined)
      const folder = await found
      if (!ticket?.isCurrent()) return uiErr('ACCOUNT_SWITCHED', '账号已变化，请重新打开。')
      return store.saveFollowUpDraft({ ...words, ...(folder && { folder }) })
    },
    /** 选了半小时以上才点开始的，照记着的位置接着用。文件夹还在不在，由分工打开时再核对。 */
    pickedFolder(folderId: string): { readonly folder: string; readonly displayName: string } | null {
      const known = currentLease() && picked.get(folderId)
      return known ? { folder: known.path, displayName: known.name } : null
    },
    started: (ticket: ReturnType<UiDomainEnvironment['captureAccount']>, clientRequestId: string) => store.forget(ticket, startDraftKey, clientRequestId),
    async flush() {
      // 还在查文件夹的那一份，查完才交给下面去写。
      await resolving
      await store.flush()
    },
  }
}
