import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readDirectoryEntries } from '../bounded-directory'
import { removeTree } from '../remove-tree'
import { assertNoReparseComponents, ensureSafeDataDirectory, readSafeUtf8File, renameWithTransientRetry, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { ChatMessageAttachmentInput, UiDomainError } from '../native-chat/types'
import { isLedger, type AdoptionLedger } from './adoption'
import { GroupChatError } from './types'
import type { GroupChatFolderInput, GroupChatLease, GroupChatMemberState, GroupChatOmission, GroupChatVersionRef, GroupChatVersionView } from './types'

export interface StoredMember {
  readonly providerId: string
  readonly displayName: string
  conversationId: string | null
  state: GroupChatMemberState
  /** 旧版只有 request 摘要。新版按实际轮号找到未截断的原文，不把长问题再存一份。 */
  versions: Array<GroupChatVersionView & { readonly round?: number }>
  currentVersion: number | null
  /** 干活的文件夹已经放好项目文件。 */
  workReady: boolean
  /** 干活的文件夹现在正好是第几版；做到一半或没做过是 null。 */
  workVersion: number | null
  /** 工作区改动前的版本。翻看别的成品时不能靠当前选中的版本推断。 */
  unfinishedFromVersion?: number
  /** 预览中的版本。工作区还有半成品时，只有确认放弃它的追问能换版。 */
  restoreVersion: number | null
  /** 文件已换回这一版，工具还没确认收到换版说明。不能因此再覆盖工作区。 */
  restoredVersion?: number
  /** 有没有往工具那边发过东西。 */
  sent: boolean
  /** 正要发、还不知道工具收没收到。这时退出，重启后按「说不准」办，原话不能丢。 */
  sendUnsettled?: true
  failure: UiDomainError | null
  hasProgress: boolean
  /** 见 GroupChatMemberView.mayHaveCharged。重启以后提醒还在。 */
  mayHaveCharged?: true
  /** 工具做完了，可这一版没存下来（例如磁盘满）。「继续」时只重新存，不再发一轮。 */
  resultUnsaved: boolean
  /** 回复没能写进本轮文件。重启后只接受工具里与这次相同的内容。 */
  pendingAnswerDigest?: string
  /** 明确要接着写时才拼接本轮之前的片段。重新发送和补存失败后的重试都沿用当次选择。 */
  appendAnswer?: true
  /** 最近一次要说的话。「重试」要原样再发一遍，只在客户点了以后。 */
  lastPrompt: string
  lastAttachments: readonly ChatMessageAttachmentInput[]
  /** 接着做的时候参考文件还得在，所以也记着。 */
  lastReferences: readonly GroupChatVersionRef[]
  /** 最近一轮什么时候结束的。以前的记录没有。 */
  finishedAt?: string
  /** 这一轮照哪句话改的，做完记进版本。 */
  lastRequest: string | null
  /** 做到第几轮，从 1 开始。以前的记录没有，打开时补。 */
  round?: number
}

/** 客户说的一句话。回复可能很长，每家每轮单独一个文件，见 answerPath。 */
export interface StoredRound {
  readonly text: string
  readonly attachments: ReadonlyArray<Pick<ChatMessageAttachmentInput, 'name' | 'kind'>>
  readonly askedAt: string
  /** end 是问下一句以前停在哪，还停在这一轮的没有。 */
  readonly members: Array<{ readonly providerId: string; end?: GroupChatMemberState }>
}

export interface StoredAdoption {
  readonly adoptionId: string
  readonly providerId: string
  readonly version: number
}

/** 写到哪个文件夹跟这一笔一起先记下。写完断电的，下次打开照它补，不会又问一次放到哪里。以前记的没有。 */
export interface StoredPendingAdoption extends StoredAdoption {
  readonly folder?: { readonly folderId: string; readonly name: string }
}

/** 群聊写到哪里、写过几次。换了文件夹就换一份。 */
export interface StoredPlacement {
  folderKind: GroupChatFolderInput['kind']
  folderId: string | null
  folderName: string | null
  /** 原来的文件夹不在了，另建过一个。写入时整份写，不只写改过的。没有就是旧记录，当作没换过。 */
  wholeVersions?: boolean
  /** 写入过的，最后一个是现在项目里的那一版。撤销一次去掉一个。 */
  adoptions: StoredAdoption[]
  /** 正在写入的。打开时还在，说明上次没写完。 */
  pendingAdoption: StoredPendingAdoption | null
  ledger: AdoptionLedger
}

/** 找不到了、已经另存到别处的那个文件夹。接回来以后要能接着恢复和撤销。账本不存，写入记录里有一份。 */
export interface StoredEarlierFolder extends Omit<StoredPlacement, 'ledger'> {
  /** 那里还有写到一半、没退回去的文件。 */
  readonly owed: boolean
}

export interface StoredGroup extends StoredPlacement {
  readonly formatVersion: 1
  readonly groupId: string
  readonly title: string
  readonly requestText: string
  /** 第一句话带的附件。后来加入的、第一句没送到的，要一起补给它。 */
  readonly attachments: readonly ChatMessageAttachmentInput[]
  /** 每一轮问的话，第一轮就是 requestText。以前的记录没有，打开时补。 */
  rounds?: StoredRound[]
  /** 最近离开的在最后。 */
  earlierFolders?: StoredEarlierFolder[]
  readonly includeSecretFiles: boolean
  omitted: readonly GroupChatOmission[]
  members: StoredMember[]
  /** 用过的发送编号和当时内容的摘要。重复到达的只算一次，重启以后还认得。 */
  requests: Array<{ readonly id: string; readonly digest: string }>
  readonly createdAt: string
  updatedAt: string
}

const label = '群聊记录'
/** 账本里每个写过的文件一行，两万个文件的一版就有好几 MB。 */
const maximumRecordBytes = 32 * 1024 ** 2
/** 一份回复最多两百万个字，见 service.ts 的 maximumAnswerLength。 */
const maximumAnswerBytes = 8 * 1024 ** 2
export const maximumGroups = 2_000
/** 正在删的、别的软件放进来的也占名额，读的时候放宽，免得一个都看不到。 */
const maximumEntries = 20_000
const removedPrefix = '.removed-'
const groupIdPattern = /^[0-9a-f]{12}$/
const providerIdPattern = /^[a-z0-9][a-z0-9-]{0,31}$/

/** 编号会变成文件夹名，外面来的一律先过这里。 */
export function isGroupId(value: unknown): value is string {
  return typeof value === 'string' && groupIdPattern.test(value)
}

export function isProviderId(value: unknown): value is string {
  return typeof value === 'string' && providerIdPattern.test(value)
}

const memberStates = ['preparing', 'running', 'awaiting', 'stopping', 'ready', 'failed', 'stopped', 'interrupted']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableVersion(value: unknown): value is number | null {
  return value === null || (Number.isSafeInteger(value) && Number(value) > 0)
}

function isStoredMember(value: unknown): value is StoredMember {
  return isRecord(value)
    && isProviderId(value.providerId) && typeof value.displayName === 'string'
    && isNullableString(value.conversationId) && memberStates.includes(String(value.state))
    && Array.isArray(value.versions) && value.versions.every((version) => isRecord(version) && version.number !== null && isNullableVersion(version.number)
      && (version.round === undefined || (version.round !== null && isNullableVersion(version.round))))
    && isNullableVersion(value.currentVersion) && isNullableVersion(value.workVersion) && isNullableVersion(value.restoreVersion)
    && (value.unfinishedFromVersion === undefined || (value.unfinishedFromVersion !== null && isNullableVersion(value.unfinishedFromVersion)))
    && (value.restoredVersion === undefined || (value.restoredVersion !== null && isNullableVersion(value.restoredVersion)))
    && [value.workReady, value.sent, value.hasProgress, value.resultUnsaved].every((flag) => typeof flag === 'boolean')
    && (value.pendingAnswerDigest === undefined || (typeof value.pendingAnswerDigest === 'string' && /^[a-f0-9]{64}$/.test(value.pendingAnswerDigest)))
    && (value.appendAnswer === undefined || value.appendAnswer === true)
    && (value.round === undefined || (value.round !== null && isNullableVersion(value.round)))
    && (value.finishedAt === undefined || typeof value.finishedAt === 'string')
    && (value.sendUnsettled === undefined || value.sendUnsettled === true)
    && (value.mayHaveCharged === undefined || value.mayHaveCharged === true)
    && (value.failure === null || (isRecord(value.failure) && typeof value.failure.customerMessage === 'string'))
    && Array.isArray(value.lastReferences) && value.lastReferences.every((reference) => isRecord(reference)
      && isProviderId(reference.providerId) && reference.version !== null && isNullableVersion(reference.version))
    && typeof value.lastPrompt === 'string' && Array.isArray(value.lastAttachments) && isNullableString(value.lastRequest)
}

function isStoredRound(value: unknown): value is StoredRound {
  return isRecord(value) && typeof value.text === 'string' && typeof value.askedAt === 'string'
    && Array.isArray(value.attachments) && value.attachments.every((file) => isRecord(file) && typeof file.name === 'string' && typeof file.kind === 'string')
    && Array.isArray(value.members) && value.members.every((member) => isRecord(member) && isProviderId(member.providerId)
      && (member.end === undefined || memberStates.includes(String(member.end))))
}

/** 几家的 round 都要指得到。 */
function hasEveryRound(rounds: unknown, members: readonly StoredMember[]): boolean {
  if (rounds === undefined) return members.every(({ round }) => round === undefined)
  return Array.isArray(rounds) && rounds.length > 0 && rounds.every(isStoredRound)
    && members.every(({ round }) => round !== undefined && round <= rounds.length)
}

function isStoredAdoption(value: unknown): value is StoredAdoption {
  return isRecord(value) && isGroupId(value.adoptionId) && isProviderId(value.providerId) && value.version !== null && isNullableVersion(value.version)
}

function isStoredPendingAdoption(value: unknown): value is StoredPendingAdoption {
  if (!isStoredAdoption(value)) return false
  const { folder } = value as { folder?: unknown }
  return folder === undefined || (isRecord(folder) && typeof folder.folderId === 'string' && typeof folder.name === 'string')
}

function isPlacement(value: Record<string, unknown>): boolean {
  return ['new', 'project', 'none'].includes(String(value.folderKind))
    && isNullableString(value.folderId) && isNullableString(value.folderName)
    && (value.wholeVersions === undefined || typeof value.wholeVersions === 'boolean')
    && Array.isArray(value.adoptions) && value.adoptions.every(isStoredAdoption)
    && (value.pendingAdoption === null || isStoredPendingAdoption(value.pendingAdoption))
}

function parseGroup(text: string, groupId: string): StoredGroup {
  const value: unknown = JSON.parse(text)
  if (
    !isRecord(value) || value.formatVersion !== 1 || value.groupId !== groupId
    || typeof value.title !== 'string' || typeof value.requestText !== 'string'
    || !Array.isArray(value.attachments) || !value.attachments.every((file) => isRecord(file) && typeof file.name === 'string' && typeof file.kind === 'string')
    || !isPlacement(value)
    || !(value.earlierFolders === undefined || (Array.isArray(value.earlierFolders)
      && value.earlierFolders.every((folder) => isRecord(folder) && isPlacement(folder) && typeof folder.owed === 'boolean')))
    || typeof value.includeSecretFiles !== 'boolean' || !Array.isArray(value.omitted)
    || !Array.isArray(value.members) || !value.members.every(isStoredMember) || !hasEveryRound(value.rounds, value.members)
    || !isLedger(value.ledger)
    || !Array.isArray(value.requests) || !value.requests.every((request) => isRecord(request) && typeof request.id === 'string' && typeof request.digest === 'string')
    || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string'
  ) throw new Error('群聊记录无效')
  return value as unknown as StoredGroup
}

/** 杀毒、备份软件常会占住文件一小会儿，等一下再读，不然这个群聊整次都看不到。 */
async function readWithRetry(filePath: string, maximumBytes = maximumRecordBytes): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readSafeUtf8File(filePath, label, maximumBytes)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 4 || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

/** 按站点和账号分开放，一个群聊一个文件夹：坏了一个不连累别的。 */
export class GroupChatStore {
  readonly accountRoot: string

  constructor(root: string, lease: Pick<GroupChatLease, 'siteId' | 'userId'>) {
    if (!/^[a-z0-9]{1,16}$/.test(lease.siteId) || !Number.isSafeInteger(lease.userId) || lease.userId <= 0) throw new Error('账号信息无效')
    this.accountRoot = path.join(root, `${lease.siteId}-${lease.userId}`)
  }

  groupRoot(groupId: string): string {
    if (!isGroupId(groupId)) throw new Error('群聊编号无效')
    return path.join(this.accountRoot, groupId)
  }

  baseRoot(groupId: string): string {
    return path.join(this.groupRoot(groupId), 'base')
  }

  workRoot(groupId: string, providerId: string): string {
    if (!isProviderId(providerId)) throw new Error('AI 编号无效')
    return path.join(this.groupRoot(groupId), 'work', providerId)
  }

  versionRoot(groupId: string, providerId: string, version: number): string {
    if (!isProviderId(providerId) || !Number.isSafeInteger(version) || version < 1) throw new Error('版本编号无效')
    return path.join(this.groupRoot(groupId), 'versions', providerId, String(version))
  }

  adoptionRoot(groupId: string, adoptionId: string): string {
    if (!isGroupId(adoptionId)) throw new Error('写入编号无效')
    return path.join(this.groupRoot(groupId), 'adoptions', adoptionId)
  }

  private answerPath(groupId: string, providerId: string, round: number): string {
    if (!isProviderId(providerId) || !Number.isSafeInteger(round) || round < 1) throw new Error('轮次编号无效')
    return path.join(this.groupRoot(groupId), 'answers', providerId, `${round}.txt`)
  }

  /** 没有存过是 null。 */
  readAnswer(groupId: string, providerId: string, round: number): Promise<string | null> {
    return readWithRetry(this.answerPath(groupId, providerId, round), maximumAnswerBytes)
  }

  async writeAnswer(groupId: string, providerId: string, round: number, text: string): Promise<void> {
    const filePath = this.answerPath(groupId, providerId, round)
    ensureSafeDataDirectory(path.dirname(filePath), label)
    await writeAtomicSafeUtf8File(filePath, text, label)
  }

  async create(group: StoredGroup): Promise<void> {
    ensureSafeDataDirectory(this.groupRoot(group.groupId), label)
    await this.save(group)
  }

  async save(group: StoredGroup): Promise<void> {
    const text = JSON.stringify(group)
    // 写得进、读不出的话，重启以后整个群聊就打不开了。
    if (Buffer.byteLength(text) > maximumRecordBytes) throw new Error('群聊记录过大')
    await writeAtomicSafeUtf8File(path.join(this.groupRoot(group.groupId), 'group.json'), text, label)
  }

  /** 先整个改名再删：有文件还被占着就改不成，群聊原样留着，不会删成一半。 */
  async remove(groupId: string): Promise<void> {
    const root = this.groupRoot(groupId)
    assertNoReparseComponents(root, label)
    const removed = path.join(this.accountRoot, `${removedPrefix}${groupId}-${randomUUID().slice(0, 8)}`)
    try {
      await renameWithTransientRetry(root, removed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new GroupChatError('FILE_IN_USE', '群聊里的文件正被其他软件占用，请关闭后重试')
    }
    await this.discard(removed)
  }

  /** 没删干净的下次打开再删，客户那边已经看不到了。 */
  private async discard(removed: string): Promise<void> {
    try {
      assertNoReparseComponents(removed, label)
      await removeTree(removed)
    } catch {
      // 下次打开再来。
    }
  }

  /** 读不出来的不删也不当没有，数出来交给调用方照实说。 */
  async loadAll(): Promise<{ groups: StoredGroup[]; unreadable: number }> {
    const groups: StoredGroup[] = []
    let unreadable = 0
    let entries: fs.Dirent[]
    try {
      assertNoReparseComponents(this.accountRoot, label)
      entries = await readDirectoryEntries(this.accountRoot, maximumEntries, label)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { groups, unreadable }
      throw error
    }
    for (const entry of entries) {
      if (entry.name.startsWith(removedPrefix)) void this.discard(path.join(this.accountRoot, entry.name))
      if (!isGroupId(entry.name)) continue
      try {
        const text = await readWithRetry(path.join(this.groupRoot(entry.name), 'group.json'))
        if (text === null) throw new Error('群聊记录不存在')
        groups.push(parseGroup(text, entry.name))
      } catch {
        unreadable += 1
      }
    }
    return { groups, unreadable }
  }
}
