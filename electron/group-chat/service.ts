import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFile } from '../bounded-file'
import { readDiskSpace } from '../disk-space'
import type { ChatMessageAttachmentInput, UiDomainError } from '../native-chat/types'
import { removeTree } from '../remove-tree'
import { createWebFileResolver } from '../work-package'
import {
  applyAdoption,
  DamagedJournalError,
  emptyLedger,
  planAdoption,
  previewUndoAdoption,
  inspectTarget,
  keepAdoptionAsIs,
  pendingPreviewFiles,
  readJournal,
  recoverAdoption,
  UnrestoredError,
  undoAdoption,
  type AdoptionJournal,
  type AdoptionPlan,
  type FolderVerdict,
  type HoldReason,
  type RevertResult,
} from './adoption'
import { deriveGroupTitle, referenceDirectoryName, resolveInside } from './file-rules'
import { scanFolder, throwIfCancelled, type FolderScan } from './folder-scan'
import {
  parseAdoptInput,
  assertImageBytes,
  parseFollowUpInput,
  parseGroupInput,
  parseInspectFolderInput,
  parsePagePictureInput,
  parsePreviewAdoptionInput,
  parseRespondInput,
  parseRoundInput,
  parseShowInFolderInput,
  parseResumeInput,
  parseStartInput,
  parseStopInput,
  parseUndoInput,
  parseVersionInput,
} from './inputs'
import type { PagePictureMaker } from './page-picture'
import type { GroupChatConversationInput, GroupChatFolderOwner, GroupChatFolderPort, GroupChatPort, GroupChatTurnEvent } from './port'
import { buildFollowUpPrompt, buildUnconfirmedPrompt, continuePrompt } from './prompts'
import { GroupChatStore, maximumGroups, type StoredAdoption, type StoredEarlierFolder, type StoredGroup, type StoredMember, type StoredPlacement, type StoredRound } from './store'
import {
  GroupChatError,
  groupChatFailure,
  groupChatLimits,
  toGroupChatError,
  type GroupChatAdoptionPreview,
  type GroupChatDeletionPreview,
  type GroupChatEarlierFolderView,
  type GroupChatNoticeRef,
  type GroupChatUnrestoredReason,
  type GroupChatEvent,
  type GroupChatFolderInput,
  type GroupChatFolderInspection,
  type GroupChatLease,
  type GroupChatMemberOption,
  type GroupChatMemberView,
  type GroupChatPagePicture,
  type GroupChatPagePictureInput,
  type GroupChatPendingRequest,
  type GroupChatResult,
  type GroupChatRoundAnswers,
  type GroupChatStopResult,
  type GroupChatUndoPreview,
  type GroupChatUndoResult,
  type GroupChatVersionDetail,
  type GroupChatVersionRef,
  type GroupChatView,
} from './types'
import {
  applyDelta,
  captureVersion,
  countDelta,
  createBase,
  fillWorkFolder,
  findBaseIndex,
  placeReference,
  readBaseIndex,
  readVersionDelta,
  resolveVersionFile,
  sameDelta,
  writeBaseIndex,
  type FileIndex,
  type StampIndex,
} from './workspace'
import { judgeWriteTargets } from './write-permission'

/**
 * AI 群聊：同一段话发给几家，每家在自己的副本里做，一家的事不牵连别家。
 *
 * 会花钱的只有 port.send 这一处，而且只从客户点的三个动作走到：发送、继续修改、继续或重试。
 * 先记账再发；没发出去的说没发出去，说不准的标成说不准，都不自动再来。
 */

export interface GroupChatServiceOptions {
  /** 群聊文件放在哪，通常是数据文件夹下的 group-chats。 */
  readonly root: string
  readonly port: GroupChatPort
  readonly folders: GroupChatFolderPort
  /** 把网页画成图。网页不可信，隔离都在 page-picture.ts 里。 */
  readonly pictures: PagePictureMaker
  /** 正在换账号时给 null：这几秒不发新的，也不往界面送。 */
  currentLease(): GroupChatLease | null
  /** 停下和回答用的登录。换账号一开始代次就变了，这时还得停得下来，所以跟上面那个分开。缺省跟上面一样。 */
  controlLease?(): GroupChatLease | null
  freeBytes?(target: string): Promise<number | null>
  now?(): Date
  /** 点了停止以后，等工具确认多久。 */
  readonly stopTimeoutMs?: number
  /** 只记事件和错误码。客户写的话、文件名、本机位置一律不记（I13）。 */
  log?(event: string, code: string): void
}

export interface GroupChatSnapshotData {
  readonly lease: GroupChatLease | null
  readonly groups: readonly GroupChatView[]
  readonly unreadable: number
}

export interface GroupChatService {
  getSnapshot(): Promise<GroupChatResult<GroupChatSnapshotData>>
  listMembers(): Promise<GroupChatResult<readonly GroupChatMemberOption[]>>
  inspectFolder(input: unknown): Promise<GroupChatResult<GroupChatFolderInspection>>
  start(input: unknown): Promise<GroupChatResult<GroupChatView>>
  cancelStart(input: unknown): Promise<GroupChatResult<{ readonly removed: boolean }>>
  followUp(input: unknown): Promise<GroupChatResult<GroupChatView>>
  resume(input: unknown): Promise<GroupChatResult<GroupChatView>>
  stop(input: unknown): Promise<GroupChatResult<GroupChatStopResult>>
  respond(input: unknown): Promise<GroupChatResult<GroupChatView>>
  readAnswers(input: unknown): Promise<GroupChatResult<GroupChatView>>
  readRound(input: unknown): Promise<GroupChatResult<GroupChatRoundAnswers>>
  selectVersion(input: unknown): Promise<GroupChatResult<GroupChatView>>
  describeVersion(input: unknown): Promise<GroupChatResult<GroupChatVersionDetail>>
  getPagePicture(input: unknown): Promise<GroupChatResult<GroupChatPagePicture | null>>
  /** 一个文件或工作文件夹在本机哪里。只给主进程用，不能交给界面。 */
  locate(input: unknown): Promise<GroupChatResult<{ readonly path: string; readonly kind: 'folder' | 'file' }>>
  previewAdoption(input: unknown): Promise<GroupChatResult<GroupChatAdoptionPreview>>
  adopt(input: unknown): Promise<GroupChatResult<GroupChatView>>
  previewUndo(input: unknown): Promise<GroupChatResult<GroupChatUndoPreview>>
  undoAdoption(input: unknown): Promise<GroupChatResult<GroupChatUndoResult>>
  previewDeletion(input: unknown): Promise<GroupChatResult<GroupChatDeletionPreview>>
  deleteGroup(input: unknown): Promise<GroupChatResult<{ readonly groupId: string }>>
  subscribe(listener: (event: GroupChatEvent) => void): () => void
  /** 要换账号了：正在跑的全部停下。这时旧的登录还在，停得下来。以后照样能接着用。 */
  stopAll(): Promise<void>
  /** 登录过期或换完账号时清掉旧的预览，还没停下的再停一次。 */
  handleAccountChange(): Promise<void>
  /** 换账号的那几秒界面收不到的变化，这时补上。 */
  announceMissed(): void
  /** 退出和更新前要知道还有几个在跑。 */
  runningCount(): number
  /** 准备退出时调。先不接新的发送，正在跑的停下，记录写完。还可能退不成，所以先不关死；可以连着叫。 */
  prepareToQuit(): Promise<void>
  /** 没退成时调，要等对话那边放开以后：又能接着用。停下的不自己开始，等客户点「继续」。 */
  quitAborted(): void
  /** 真的退出，以后不能再用。 */
  dispose(): void
}

/** 攒到这么多还没回来编号，后面的字不攒了，只留下要客户处理的和做完了的。 */
const maximumEarlyEvents = 2000

/** 记住最近画过的几张。一张通常几百 KB。 */
const maximumPictures = 24
const maximumPageFileBytes = 32 * 1024 * 1024

interface LiveMember {
  /** 只确认正在看的这一次选择，换版和重开都重新问。 */
  replacePreviewId: string
  /** 回执有时晚于停止事件，明确收到的那一轮不再重发。 */
  sendAccepted: boolean
  preparePercent: number
  /** 进度文字可能连续相同。每次用新的对象，拒绝回话才认得出是不是原来那一步。 */
  activity: { readonly label: string } | null
  answer: string | null
  /** answer 里有还没存进文件的。 */
  answerUnsaved: boolean
  /** 本次登录手动补存时已核对过，工具里也找不到原文。仍可再找，另发追问才跳过。 */
  missingAnswerFor?: GroupChatLease
  /** 正在存回复。读以前几轮的要等它。 */
  keeping: Promise<void>
  /** 这一轮已经来过它做事的消息，能确定它收到了。 */
  answering: boolean
  requests: GroupChatPendingRequest[]
  awaitingAtStop?: boolean
  readonly denials: Map<string, ReturnType<typeof setTimeout>>
  stopUnconfirmed: boolean
  turnId: string | null
  /** 编号还没回来时先到的消息。编号回来再对，上一轮迟到的不会当成这一轮的。 */
  earlyEvents: GroupChatTurnEvent[] | null
  /** 这一轮是谁在哪次登录时点的。 */
  lease: GroupChatLease | null
  /** 做完的轮次。它们迟到的消息不认。 */
  readonly finishedTurns: Set<string>
  /** 这一轮已经交给工具，正等它的消息。 */
  listening: boolean
  controller: AbortController | null
  /** 最近开始的那一轮。做完也留着，用来认出等到的回答是不是已经过时。 */
  latest: AbortSignal | null
  stamps: StampIndex | undefined
  readonly waiters: Set<() => void>
}

interface LiveGroup {
  readonly record: StoredGroup
  readonly live: Map<string, LiveMember>
  /** 同一轮停止后再点「继续」也会换一次 controller。旧提示不能停掉新发的那次。 */
  stopPeers?: { readonly adoptionId: string; readonly turns: WeakSet<AbortController> }
  base: { readonly index: Promise<FileIndex>; readonly controller: AbortController; waiting: number; fraction: number } | null
  folderMissing: boolean
  /** 写入没成、还欠着没退回去的文件。 */
  unrestored: readonly string[]
  /** 为什么还没退，unrestored 不空时才有。 */
  holdReason: GroupChatUnrestoredReason | 'preview' | null
  /** 读不了、文件夹不在，还没看清楚的那几笔，按写入编号记。客户点「重试」只是再看一遍，不算同意改回。 */
  readonly unseen: Set<string>
  /** 最近一次撤销、改回时留着没动的文件，和它们所在的文件夹。那以后群聊可能已经换到别的文件夹了。 */
  lastUndo: { readonly kept: readonly string[]; readonly folderId: string; readonly journal: AdoptionJournal } | null
  /** 每个群聊只认最后一次看到的清单，切换登录或确认一次就失效。 */
  undoPreview?: { readonly previewId: string; readonly lease: GroupChatLease; readonly adoptionId: string; readonly fingerprint: string }
  /** 删除窗口里给客户看过的：这些文件没恢复，删了群聊备份也没了。没看过的不许跟着删。 */
  lossShown: ReadonlySet<string>
  /** 离开过的文件夹里还没恢复的，按写入编号记。只记那个位置上有文件夹、要客户处理的。 */
  earlierBlocked: ReadonlyMap<string, GroupChatEarlierFolderView>
  /** 正在删，新的一轮一律不接。 */
  removing: boolean
  removed: boolean
  /** 正在写进项目，0 到 100；没在写是 null。 */
  writePercent: number | null
  /** 有变化没能告诉界面，正在换账号。 */
  missed: boolean
  saving: Promise<void>
  /** 追问还没写好时，旧轮次继续可读，但选中的成员不能另开一轮或者切版本。 */
  accepting?: readonly string[]
  /** 写入、撤销、删除一个一个来。 */
  exclusive: Promise<unknown>
  readonly tasks: Set<Promise<void>>
  emitTimer: ReturnType<typeof setTimeout> | null
}

interface Scope {
  readonly key: string
  readonly owner: GroupChatFolderOwner
  readonly store: GroupChatStore
  readonly groups: Map<string, LiveGroup>
  readonly requests: Map<string, { readonly digest: string; readonly group: Promise<LiveGroup> }>
  unreadable: number
  readonly ready: Promise<void>
}

interface PendingAdoption {
  readonly scopeKey: string
  readonly groupId: string
  readonly ref: GroupChatVersionRef
  readonly destination: Destination
  readonly fingerprint: string
}

type Destination = { readonly kind: 'folder'; readonly folderId: string } | { readonly kind: 'create' }

interface TurnRequest {
  readonly lease: GroupChatLease
  readonly appendAnswer?: boolean
  readonly clientRequestId: string
  readonly prompt: string
  readonly attachments: readonly ChatMessageAttachmentInput[]
  readonly references: readonly GroupChatVersionRef[]
}

const busyStates = new Set(['preparing', 'running', 'awaiting', 'stopping'])
const waitingAfterDenial = { label: '已拒绝，等待 AI 回复' }
const replying = { label: '正在回复' }
const spaceMarginBytes = 200 * 1024 ** 2
const maximumAnswerLength = 2_000_000
const maximumPages = 50
const previewLimit = 20
const textEmitDelayMs = 100

function isSameLease(left: GroupChatLease | null, right: GroupChatLease | null): boolean {
  return left !== null && right !== null
    && left.siteId === right.siteId && left.userId === right.userId && left.sessionRevision === right.sessionRevision
}

function shortId(): string {
  return randomUUID().replaceAll('-', '').slice(0, 12)
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** 每家的发送编号从客户那次点击的编号算出来：同一次点击不管走到这里几遍，编号都一样。 */
export function memberRequestId(clientRequestId: string, providerId: string): string {
  return createHash('sha256').update(`${clientRequestId}\0${providerId}`).digest('hex').slice(0, 32)
}

/** 内容一样的图片编号也一样，只算一张。 */
function combineAttachments(first: readonly ChatMessageAttachmentInput[], added: readonly ChatMessageAttachmentInput[]): ChatMessageAttachmentInput[] {
  return [...first, ...added.filter((item) => first.every(({ attachmentId }) => attachmentId !== item.attachmentId))]
}

function describeFiles(attachments: readonly ChatMessageAttachmentInput[]): StoredRound['attachments'] {
  return attachments.map(({ name, kind }) => ({ name, kind }))
}

/** 以前的记录只有第一句，和各家最近照着做的那一句（最多 200 个字）。中间几轮说过什么没有记下，补不回来。 */
export function fillRounds(record: StoredGroup): StoredRound[] {
  if (record.rounds) return record.rounds
  const rounds: StoredRound[] = [{ text: record.requestText, attachments: describeFiles(record.attachments), askedAt: record.createdAt, members: [] }]
  for (const member of record.members) {
    const text = member.lastRequest ?? record.requestText
    if (!rounds.some((round) => round.text === text)) rounds.push({ text, attachments: [], askedAt: record.updatedAt, members: [] })
    member.round = rounds.findIndex((round) => round.text === text) + 1
    rounds[member.round - 1].members.push({ providerId: member.providerId })
  }
  record.rounds = rounds
  return rounds
}

/** 旧版第一次出文件时不记提问。只取这家实际参加、且时间能对上的那一轮。 */
function oldVersionRequest(providerId: string, createdAt: string, rounds: readonly StoredRound[]): string | null {
  const made = Date.parse(createdAt)
  if (!Number.isFinite(made)) return null
  let previous = -Infinity
  let request: string | null = null
  for (const round of rounds) {
    if (!round.members.some((entry) => entry.providerId === providerId)) continue
    const asked = Date.parse(round.askedAt)
    if (!Number.isFinite(asked) || asked <= previous || (asked === made && request !== null)) return null
    previous = asked
    if (asked <= made) request = round.text
  }
  return request
}

function needsReplacementConfirmation(member: StoredMember): boolean {
  return member.restoreVersion !== null && member.workReady && member.workVersion === null && !member.resultUnsaved
}

function stoppedFollowUp(member: StoredMember, live: LiveMember): UiDomainError | null {
  if ((member.round ?? 1) < 2 || member.currentVersion === null) return null
  const awaiting = live.awaitingAtStop ?? (live.requests.length > 0)
  const step = member.state === 'preparing' ? '准备文件时停止'
    : awaiting ? '等待确认时停止'
      : live.activity ? `停在“${live.activity.label}”`
        : live.answer?.trim() ? '已收到部分回复' : '等待回复时停止'
  return groupChatFailure(new GroupChatError('CANCELLED', `${step}，未生成新版本`))
}

function createLiveMember(): LiveMember {
  return {
    replacePreviewId: shortId(),
    sendAccepted: false,
    preparePercent: 0,
    activity: null,
    answer: null,
    answerUnsaved: false,
    keeping: Promise.resolve(),
    requests: [],
    denials: new Map(),
    stopUnconfirmed: false,
    turnId: null,
    earlyEvents: null,
    answering: false,
    lease: null,
    finishedTurns: new Set(),
    listening: false,
    controller: null,
    latest: null,
    stamps: undefined,
    waiters: new Set(),
  }
}

function createStoredMember(option: GroupChatMemberOption, prompt: string, attachments: readonly ChatMessageAttachmentInput[]): StoredMember {
  return {
    providerId: option.providerId,
    displayName: option.displayName,
    conversationId: null,
    state: 'preparing',
    versions: [],
    currentVersion: null,
    workReady: false,
    workVersion: null,
    restoreVersion: null,
    sent: false,
    failure: null,
    hasProgress: false,
    resultUnsaved: false,
    lastPrompt: prompt,
    round: 1,
    lastAttachments: attachments,
    lastReferences: [],
    lastRequest: null,
  }
}

function planFingerprint(plan: AdoptionPlan): string {
  return digestOf([plan.writes, plan.conflicts, plan.deletions])
}

/** 有网页可看就给网页，首页排最前。项目里本来就有的网页，只有这一版动过网页相关的文件才算。 */
export function listPreviewPages(files: Iterable<string>, changed: Iterable<string>): string[] {
  if (![...changed].some((name) => /\.(html?|css|m?js)$/i.test(name))) return []
  const rank = (name: string): string => {
    const depth = name.split('/').length
    return `${String(depth).padStart(4, '0')}${/(^|\/)index\.html?$/i.test(name) ? 0 : 1}${name}`
  }
  return [...files].filter((name) => /\.html?$/i.test(name))
    .sort((left, right) => (rank(left) < rank(right) ? -1 : 1))
    .slice(0, maximumPages)
}

/** Windows 上正在被删的文件还列得出来，去看它却报没有权限。这里只算大小，看不了的不算进去。 */
function ignoreUnmeasurable(error: NodeJS.ErrnoException): null {
  if (['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code ?? '')) return null
  throw error
}

/** 正在做的那几家还在写文件，刚列出来的临时文件可能转眼就没了，不算出错。 */
async function measureTree(root: string): Promise<number> {
  let total = 0
  const pending = [root]
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    for (const entry of await fs.promises.readdir(directory, { withFileTypes: true }).catch(ignoreUnmeasurable) ?? []) {
      const target = path.join(directory, entry.name)
      if (entry.isDirectory()) pending.push(target)
      else total += (await fs.promises.lstat(target).catch(ignoreUnmeasurable))?.size ?? 0
    }
  }
  return total
}

export function createGroupChatService(options: GroupChatServiceOptions): GroupChatService {
  const { port, folders } = options
  const now = options.now ?? (() => new Date())
  const freeBytes = options.freeBytes ?? (async (target: string) => (await readDiskSpace(target))?.availableBytes ?? null)
  const stopTimeoutMs = options.stopTimeoutMs ?? 10_000
  const scopes = new Map<string, Scope>()
  const starting = new Map<string, { readonly id: string; readonly digest: string; readonly result: Promise<GroupChatView> }>()
  const listeners = new Set<(event: GroupChatEvent) => void>()
  const conversations = new Map<string, { scope: Scope; group: LiveGroup; member: StoredMember; live: LiveMember }>()
  const previews = new Map<string, PendingAdoption>()
  const pictures = new Map<string, { readonly groupId: string; readonly stop: AbortController; readonly picture: Promise<GroupChatPagePicture | null> }>()
  let closed = false
  let preparingQuit: Promise<void> | undefined

  function log(event: string, error: unknown): void {
    const code = error instanceof GroupChatError ? error.code : (error as NodeJS.ErrnoException | null)?.code
    options.log?.(event, typeof code === 'string' ? code : 'UNKNOWN')
  }

  // ---- 账号 ----

  function currentKey(): string | null {
    const lease = options.currentLease()
    return lease ? `${lease.siteId}-${lease.userId}` : null
  }

  async function openScope(): Promise<Scope> {
    const lease = options.currentLease()
    if (!lease) throw new GroupChatError('UNAUTHENTICATED')
    const key = `${lease.siteId}-${lease.userId}`
    let scope = scopes.get(key)
    if (!scope) {
      const created: Scope = {
        key,
        owner: { siteId: lease.siteId, userId: lease.userId },
        store: new GroupChatStore(options.root, lease),
        groups: new Map(),
        requests: new Map(),
        unreadable: 0,
        ready: Promise.resolve().then(() => loadScope(created)),
      }
      scope = created
      scopes.set(key, scope)
    }
    try {
      await scope.ready
    } catch (error) {
      // 这次没读出来，下次打开再读一遍，不把空的当成客户没有群聊。
      if (scopes.get(key) === scope) scopes.delete(key)
      throw error
    }
    assertCurrent(scope)
    return scope
  }

  /** 还是同一个账号才往下走。返回的登录要一路带到发送那一步，不在发送前重新取。 */
  function assertCurrent(scope: Scope): GroupChatLease {
    const lease = options.currentLease()
    if (!lease || currentKey() !== scope.key) throw new GroupChatError('ACCOUNT_SWITCHED')
    return lease
  }

  function assertSameLogin(lease: GroupChatLease): void {
    if (!isSameLease(lease, options.currentLease())) throw new GroupChatError('ACCOUNT_SWITCHED')
  }

  async function loadScope(scope: Scope): Promise<void> {
    const { groups, unreadable } = await scope.store.loadAll()
    scope.unreadable = unreadable
    for (const record of groups) {
      const group = createLiveGroup(record)
      let changed = false
      let unfinished = record.pendingAdoption !== null
      try {
        const outcome = await settleRecords(scope, record.groupId, record)
        changed = outcome === 'recorded'
        unfinished = outcome === 'unfinished'
      } catch (error) {
        log('recover-adoption', error)
      }
      for (const member of record.members) {
        const live = createLiveMember()
        group.live.set(member.providerId, live)
        if (member.conversationId !== null) conversations.set(member.conversationId, { scope, group, member, live })
        if (!busyStates.has(member.state)) continue
        // 上次没做完就退出了。只标出来，等客户决定要不要接着做。
        member.hasProgress = member.state !== 'preparing'
        member.state = 'interrupted'
        // 什么时候断的不知道，写重新打开的时候，消息中心靠它报「未完成」。
        member.finishedAt = now().toISOString()
        if (member.sendUnsettled) member.failure = groupChatFailure(new GroupChatError('SEND_UNCONFIRMED'))
        delete member.sendUnsettled
        changed = true
      }
      for (const request of record.requests) scope.requests.set(request.id, { digest: request.digest, group: Promise.resolve(group) })
      scope.groups.set(record.groupId, group)
      if (changed) await save(scope, group).catch((error: unknown) => log('save', error))
      // 退回去要等别的 AI 让出这个文件夹，不能让客户等着它才看见群聊。写入、撤销、删除都排在它后面。
      if (unfinished) {
        track(group, exclusively(group, () => settlePending(scope, group)).then(() => undefined, (error: unknown) => {
          log('recover-adoption', error)
          // 欠着没退的，才看得出原位那个还是不是原来的。
          void refreshFolder(scope, group)
        }))
      }
      void refreshFolder(scope, group)
    }
  }

  /** 文件已经弄好、只差记一笔的，照账本补记。不碰客户的文件。unfinished 是文件也只弄到一半，要接着退。 */
  async function settleRecords(scope: Scope, groupId: string, record: StoredPlacement): Promise<'settled' | 'recorded' | 'unfinished'> {
    const latest = record.pendingAdoption ?? record.adoptions.at(-1)
    if (!latest) return 'settled'
    const journal = await readJournal(scope.store.adoptionRoot(groupId, latest.adoptionId))
    if (record.pendingAdoption) {
      if (journal?.phase === 'applying') return 'unfinished'
      if (journal?.phase === 'applied') {
        const { folder, ...adoption } = record.pendingAdoption
        record.adoptions.push(adoption)
        record.ledger = journal.ledgerAfter
        if (folder) Object.assign(record, { folderKind: 'project', folderId: folder.folderId, folderName: folder.name })
      }
      record.pendingAdoption = null
      return 'recorded'
    }
    if (journal?.phase === 'undoing' || journal?.pendingPreview) return 'unfinished'
    if (journal?.phase !== 'undone') return 'settled'
    record.adoptions.pop()
    record.ledger = journal.ledgerBefore
    return 'recorded'
  }

  /** 先前的清单没确认过这几个文件。只给重新预览的入口，不把「重试」当成同意改回。 */
  function requireUndoPreview(group: LiveGroup, journal: AdoptionJournal | null): boolean {
    if (journal?.phase !== 'applied' || !journal.pendingPreview) return false
    group.unrestored = pendingPreviewFiles(journal)
    group.holdReason = 'preview'
    return true
  }

  /**
   * 上次写入没成、撤销到一半断了，还没退干净的，先退干净。退不干净就到此为止：接着写会把这一笔盖掉，
   * 删群聊会把客户原来那份文件唯一的备份删掉。没有要恢复的给 null。confirmed 是客户点了「重试」。
   */
  async function settlePending(scope: Scope, group: LiveGroup, confirmed = false): Promise<Omit<RevertResult, 'blocked'> | null> {
    const { record } = group
    const pending = record.pendingAdoption ?? record.adoptions.at(-1)
    if (!pending) return null
    let reverted: Omit<RevertResult, 'blocked'> = { restored: 0, changed: [] }
    const adoptionRoot = scope.store.adoptionRoot(record.groupId, pending.adoptionId)
    const journal = await readJournal(adoptionRoot)
    if (requireUndoPreview(group, journal)) {
      emit(scope, group)
      throw new UnrestoredError(group.unrestored)
    }
    if (!record.pendingAdoption && journal?.phase !== 'undoing') return null
    if (journal?.phase === 'applying' || journal?.phase === 'undoing') {
      const { blocked, restored, removed, removedDirectories, changed, reason, journal: recovered } = await folders.withExclusiveWrite(journal.targetRoot, () => recoverAdoption(adoptionRoot, { confirmed: confirmed && !group.unseen.has(pending.adoptionId) }))
      reverted = { restored, removed, removedDirectories, changed }
      group.holdReason = noteHold(group, pending.adoptionId, reason)
      group.unrestored = blocked
      if (requireUndoPreview(group, recovered)) {
        emit(scope, group)
        if (confirmed) return reverted
        throw new UnrestoredError(group.unrestored)
      }
      if (blocked.length > 0) {
        emit(scope, group)
        // 刚才读不了、现在读得了，才看出要客户定：横条已经换了说法，不算失败。
        if (confirmed && restored === 0 && (reason === 'changed' || reason === 'unsure')) return reverted
        throw new UnrestoredError(blocked)
      }
    }
    await settleRecords(scope, record.groupId, record)
    group.unrestored = []
    await save(scope, group)
    emit(scope, group)
    return reverted
  }

  /** 读不了的给客户看时也是「可能正在使用」。 */
  function noteHold(group: LiveGroup, adoptionId: string, reason: HoldReason | null): GroupChatUnrestoredReason | null {
    if (reason === 'locked' || reason === 'missing') group.unseen.add(adoptionId)
    else group.unseen.delete(adoptionId)
    return reason === 'locked' ? 'busy' : reason
  }

  /** 页面上写着的那一条。earlier 是离开过的文件夹那一条。 */
  function findNotice({ record, unrestored, holdReason, folderMissing, earlierBlocked }: LiveGroup, earlier: boolean): GroupChatNoticeRef | null {
    if (earlier) {
      const [shown] = earlierBlocked.values()
      return shown ? { noticeId: shown.noticeId, reason: shown.reason } : null
    }
    const adoptionId = (record.pendingAdoption ?? record.adoptions.at(-1))?.adoptionId
    if (unrestored.length === 0 || adoptionId === undefined || holdReason === 'preview') return null
    return { noticeId: adoptionId, reason: folderMissing ? 'missing' : holdReason ?? 'busy' }
  }

  // ---- 找不到了的文件夹 ----

  /** 写到一半的那一笔可能还没记到群聊上，它写的才是客户要找的那个文件夹。 */
  function homeOf({ folderId, pendingAdoption }: Pick<StoredPlacement, 'folderId' | 'pendingAdoption'>): string | null {
    return pendingAdoption?.folder?.folderId ?? folderId
  }

  function latestJournal(scope: Scope, groupId: string, { pendingAdoption, adoptions }: Pick<StoredPlacement, 'pendingAdoption' | 'adoptions'>): ReturnType<typeof readJournal> {
    const latest = pendingAdoption ?? adoptions.at(-1)
    return latest ? readJournal(scope.store.adoptionRoot(groupId, latest.adoptionId)) : Promise.resolve(null)
  }

  /** 现在用着的那个文件夹里还欠着没退回去的，那个位置上的还是不是它。没有欠着的给 null。 */
  async function inspectHome(scope: Scope, { record, unrestored }: LiveGroup): Promise<FolderVerdict | null> {
    if (record.pendingAdoption === null && unrestored.length === 0) return null
    const journal = await latestJournal(scope, record.groupId, record).catch((error: unknown) => {
      // 记录坏了看不出是哪一个，不等于文件夹不在。
      if (error instanceof DamagedJournalError) return null
      throw error
    })
    if (journal?.phase !== 'applying' && journal?.phase !== 'undoing') return null
    const folderId = homeOf(record)
    if (folderId !== null && await folders.resolve(folderId, scope.owner) === null) return 'gone'
    return inspectTarget(journal)
  }

  async function isHomeGone(scope: Scope, group: LiveGroup): Promise<boolean> {
    const folderId = homeOf(group.record)
    if (folderId === null) return false
    if (await folders.resolve(folderId, scope.owner) === null) return true
    // 原来的位置上换了别的文件夹，也算原来的不在了。
    return ['gone', 'other'].includes(await inspectHome(scope, group) ?? '')
  }

  /** 另存到新文件夹以前，把原来那边写过几次、欠着什么先记到一旁。移动硬盘接回来以后还要用。 */
  async function describeLeaving(scope: Scope, { record }: LiveGroup): Promise<StoredEarlierFolder | null> {
    const owed = await settleRecords(scope, record.groupId, record) === 'unfinished'
    if (!owed && record.adoptions.length === 0) return null
    const { folderKind, wholeVersions, adoptions, pendingAdoption } = record
    return {
      folderKind,
      folderId: homeOf(record),
      folderName: pendingAdoption?.folder?.name ?? record.folderName,
      wholeVersions: wholeVersions === true,
      adoptions,
      pendingAdoption,
      owed,
    }
  }

  /** 离开过的那个文件夹现在怎么样，连同当时的账。同一个位置后来又建过新的，原来的就是不在了。 */
  async function inspectEarlier(scope: Scope, record: StoredGroup, earlier: StoredEarlierFolder): Promise<{ readonly verdict: FolderVerdict; readonly journal: AdoptionJournal | null }> {
    const journal = await latestJournal(scope, record.groupId, earlier)
    const { folderId } = earlier
    const list = record.earlierFolders ?? []
    const replaced = [record, ...list.slice(list.indexOf(earlier) + 1)].some((later) => homeOf(later) === folderId)
    if (!journal || folderId === null || replaced || await folders.resolve(folderId, scope.owner) === null) return { verdict: 'gone', journal }
    return { verdict: await inspectTarget(journal), journal }
  }

  /** 欠着的退干净以后，把那一份账也跟着改好。 */
  async function settleEarlier(scope: Scope, groupId: string, earlier: StoredEarlierFolder, journal: AdoptionJournal): Promise<StoredEarlierFolder> {
    const { owed: _owed, ...placement } = earlier
    const settled = { ...placement, adoptions: [...earlier.adoptions], ledger: journal.ledgerBefore }
    await settleRecords(scope, groupId, settled)
    const { ledger: _ledger, ...rest } = settled
    return { ...rest, owed: false }
  }

  /**
   * 新文件夹里的都撤销了、原来的又接回来了，就回到原来那个，以前写进去的才接着撤销得了。
   * 只改群聊的记录，不碰文件；撤销要客户自己再点。
   */
  async function returnToEarlier(scope: Scope, group: LiveGroup, earlier: StoredEarlierFolder): Promise<boolean> {
    const { record } = group
    if (record.adoptions.length > 0 || record.pendingAdoption !== null || earlier.adoptions.length === 0) return false
    const { verdict, journal } = await inspectEarlier(scope, record, earlier)
    if (!journal || verdict === 'gone' || verdict === 'other') return false
    const { owed: _owed, ...placement } = earlier
    Object.assign(record, placement, { ledger: journal.ledgerAfter })
    requireUndoPreview(group, journal)
    group.folderMissing = false
    return true
  }

  /**
   * 看一遍离开过的文件夹。另存过的一律不自己退：客户可能已经把那边补齐了。
   * 每个文件都已经写完、或者都还没写的，记一笔就行，不碰文件；别的记下来给客户看，客户点了（confirmedId）才退。要排在写入、撤销、删除后面做。
   */
  async function visitEarlier(scope: Scope, group: LiveGroup, confirmedId: string | null = null): Promise<RevertResult> {
    const { record } = group
    const blockedFolders = new Map<string, GroupChatEarlierFolderView>()
    let confirmed: RevertResult = { restored: 0, changed: [], blocked: [] }
    let changed = false
    for (const earlier of [...record.earlierFolders ?? []].reverse()) {
      try {
        let current = earlier
        if (earlier.owed) {
          const { verdict, journal } = await inspectEarlier(scope, record, earlier)
          if (!journal || verdict === 'gone' || verdict === 'other') continue
          const { adoptionId } = journal
          const adoptionRoot = scope.store.adoptionRoot(record.groupId, adoptionId)
          const result = await folders.withExclusiveWrite(journal.targetRoot, () => recoverAdoption(adoptionRoot, { confirmed: adoptionId === confirmedId && !group.unseen.has(adoptionId), savedElsewhere: true }))
          const reason = noteHold(group, adoptionId, result.reason)
          // 再看一遍才看出要客户定的，横条已经换了说法，不算没弄成。
          if (adoptionId === confirmedId) confirmed = result.restored === 0 && (reason === 'changed' || reason === 'unsure') ? { ...result, blocked: [] } : result
          if (result.blocked.length > 0) {
            blockedFolders.set(adoptionId, { noticeId: adoptionId, name: earlier.folderName ?? record.title, unrestoredFiles: result.blocked, reason: reason ?? 'busy' })
            continue
          }
          if (result.journal?.pendingPreview) {
            // 原来的清单要等切回该文件夹后才能重新确认。在此之前不销账。
            if (record.adoptions.length > 0 || record.pendingAdoption !== null) {
              blockedFolders.set(adoptionId, { noticeId: adoptionId, name: earlier.folderName ?? record.title, unrestoredFiles: pendingPreviewFiles(result.journal), reason: 'busy' })
              continue
            }
          } else current = await settleEarlier(scope, record.groupId, earlier, journal)
          record.earlierFolders = record.earlierFolders?.flatMap((folder) => folder !== earlier ? [folder] : current.adoptions.length > 0 ? [current] : [])
          changed = true
        }
        if (!await returnToEarlier(scope, group, current)) continue
        record.earlierFolders = record.earlierFolders?.filter((folder) => folder !== current)
        changed = true
      } catch (error) {
        // 一个读不出来不耽误别的。
        log('earlier-folder', error)
      }
    }
    const noticeChanged = JSON.stringify([...blockedFolders]) !== JSON.stringify([...group.earlierBlocked])
    group.earlierBlocked = blockedFolders
    if (changed) await save(scope, group)
    if (changed || noticeChanged) emit(scope, group)
    return confirmed
  }

  /** 客户点了页面上写着的那个文件夹的「恢复」。只退那一个。 */
  async function restoreEarlier(scope: Scope, group: LiveGroup): Promise<RevertResult> {
    const [shown] = group.earlierBlocked
    if (!shown) throw new GroupChatError('ADOPTION_NOT_FOUND')
    const [adoptionId, { unrestoredFiles }] = shown
    const result = await visitEarlier(scope, group, adoptionId)
    // 刚好又拔掉了的，这次什么都没做。
    const owing = group.record.earlierFolders?.some(({ owed, pendingAdoption, adoptions }) => owed && (pendingAdoption ?? adoptions.at(-1))?.adoptionId === adoptionId)
    return owing && result.blocked.length === 0 && !group.earlierBlocked.has(adoptionId) ? { ...result, blocked: unrestoredFiles } : result
  }

  /** 这次要退的是哪个文件夹里的哪一笔。退完以后群聊可能就换到别的文件夹了，要在退以前记。 */
  async function describeUndoSource(scope: Scope, group: LiveGroup, earlierFolder: boolean): Promise<Pick<NonNullable<LiveGroup['lastUndo']>, 'folderId' | 'journal'> | null> {
    const { record, earlierBlocked } = group
    const [shownId] = earlierBlocked.keys()
    const placement = earlierFolder
      ? record.earlierFolders?.find(({ pendingAdoption, adoptions }) => (pendingAdoption ?? adoptions.at(-1))?.adoptionId === shownId)
      : record
    if (!placement) return null
    const folderId = homeOf(placement)
    const journal = await latestJournal(scope, record.groupId, placement)
    return folderId !== null && journal ? { folderId, journal } : null
  }

  function rememberKept<TResult extends Pick<RevertResult, 'changed'>>(group: LiveGroup, source: Awaited<ReturnType<typeof describeUndoSource>>, result: TResult): TResult {
    group.lastUndo = source && result.changed.length > 0 ? { ...source, kept: result.changed } : null
    return result
  }

  /** 客户点了「保留现状」。noticeId 是他看到的那一条；在那以后变了的不算数，要重新看过。 */
  async function keepAsIs(scope: Scope, group: LiveGroup, noticeId: string): Promise<void> {
    assertCurrent(scope)
    const { record } = group
    const pending = record.pendingAdoption ?? record.adoptions.at(-1)
    const isHome = group.unrestored.length > 0 && pending?.adoptionId === noticeId
    const reason = isHome ? group.holdReason : group.earlierBlocked.get(noticeId)?.reason
    // 正被占用的关掉软件就能退，文件夹不在的看不到现在什么样，都不给这样销账。
    if (reason !== 'unsure' && reason !== 'changed') throw new GroupChatError('ADOPTION_NOT_FOUND', '文件状态已变化，请重新确认')
    await keepAdoptionAsIs(scope.store.adoptionRoot(record.groupId, noticeId))
    if (!isHome) {
      await visitEarlier(scope, group)
      return
    }
    const outcome = await settleRecords(scope, record.groupId, record)
    group.unrestored = []
    group.holdReason = null
    if (outcome === 'unfinished') requireUndoPreview(group, await latestJournal(scope, record.groupId, record))
    await save(scope, group)
  }

  function hasEarlierWork({ record, earlierBlocked }: LiveGroup): boolean {
    const idle = record.adoptions.length === 0 && record.pendingAdoption === null
    return earlierBlocked.size > 0 || (record.earlierFolders ?? []).some(({ owed }) => owed || idle)
  }

  /** 写入记录坏了，列不出动过哪些文件，照那一版写过的列。 */
  async function listWritten(scope: Scope, groupId: string, { providerId, version }: Pick<StoredAdoption, 'providerId' | 'version'>): Promise<readonly string[]> {
    const written = await readVersionDelta(scope.store.versionRoot(groupId, providerId, version)).then((delta) => delta.files.map((file) => file.path), () => [])
    return written.length > 0 ? written : ['写入记录已损坏，无法列出文件']
  }

  /** 还欠着的那一笔里，有备份、还没退回去的。shown 是退过一次以后剩下的，没有就是全部。 */
  async function listBackups(scope: Scope, groupId: string, placement: Pick<StoredPlacement, 'pendingAdoption' | 'adoptions'>, shown?: readonly string[]): Promise<readonly string[]> {
    const latest = placement.pendingAdoption ?? placement.adoptions.at(-1)
    if (!latest) return []
    try {
      const journal = await latestJournal(scope, groupId, placement)
      if (!journal) return await listWritten(scope, groupId, latest)
      if (journal.phase !== 'applying' && journal.phase !== 'undoing' && !journal.pendingPreview) return []
      const waiting = new Set(journal.pendingPreview)
      return journal.operations.filter((operation, index) => operation.backup !== null && (waiting.has(index)
        || (journal.phase !== 'applied' && (!shown || shown.includes(operation.path))))).map((operation) => operation.path)
    } catch (error) {
      if (!(error instanceof DamagedJournalError)) throw error
      return listWritten(scope, groupId, latest)
    }
  }

  /** 删掉这个群聊就再也恢复不了的文件：只剩这里有写入前的备份。 */
  async function listLoss(scope: Scope, group: LiveGroup): Promise<string[]> {
    const { record } = group
    const lost: string[] = []
    // 没看清楚的只列了读不了的那几个，删掉会丢的是全部。
    const isUnseen = ({ pendingAdoption, adoptions }: Pick<StoredPlacement, 'pendingAdoption' | 'adoptions'>) => group.unseen.has((pendingAdoption ?? adoptions.at(-1))?.adoptionId ?? '')
    if (group.unrestored.length > 0) lost.push(...await listBackups(scope, record.groupId, record, isUnseen(record) ? undefined : group.unrestored))
    else if (record.pendingAdoption !== null && group.writePercent === null && await isDamaged(scope, group)) lost.push(...await listBackups(scope, record.groupId, record))
    for (const earlier of record.earlierFolders ?? []) {
      if (!earlier.owed) continue
      const adoptionId = (earlier.pendingAdoption ?? earlier.adoptions.at(-1))?.adoptionId ?? ''
      lost.push(...await listBackups(scope, record.groupId, earlier, isUnseen(earlier) ? undefined : group.earlierBlocked.get(adoptionId)?.unrestoredFiles))
    }
    return [...new Set(lost)]
  }

  async function isDamaged(scope: Scope, { record }: LiveGroup): Promise<boolean> {
    return latestJournal(scope, record.groupId, record).then(() => false, (error: unknown) => {
      if (error instanceof DamagedJournalError) return true
      throw error
    })
  }

  /** 能恢复的先恢复。退不了的，客户在删除窗口里看过是哪几个才跟着删；文件被占用的要先关掉软件。 */
  async function settleBeforeRemoval(scope: Scope, group: LiveGroup): Promise<void> {
    await visitEarlier(scope, group)
    await settlePending(scope, group).catch((error: unknown) => {
      // 写入记录坏了的，等到什么时候也恢复不了，不能让客户连群聊都删不掉。
      if (error instanceof DamagedJournalError) return
      if (!(error instanceof UnrestoredError) || group.holdReason === 'busy' || group.holdReason === 'preview') throw error
    })
    for (const { reason, unrestoredFiles } of group.earlierBlocked.values()) if (reason === 'busy') throw new UnrestoredError(unrestoredFiles)
    const unseen = (await listLoss(scope, group)).filter((file) => !group.lossShown.has(file))
    if (unseen.length > 0) throw new UnrestoredError(unseen)
  }

  // ---- 记录和通知 ----

  function createLiveGroup(record: StoredGroup): LiveGroup {
    fillRounds(record)
    return {
      record,
      live: new Map(),
      base: null,
      folderMissing: false,
      unrestored: [],
      holdReason: null,
      unseen: new Set(),
      lastUndo: null,
      lossShown: new Set(),
      earlierBlocked: new Map(),
      removing: false,
      removed: false,
      writePercent: null,
      missed: false,
      saving: Promise.resolve(),
      exclusive: Promise.resolve(),
      tasks: new Set(),
      emitTimer: null,
    }
  }

  function queueSave(group: LiveGroup, persist: () => Promise<void>): Promise<void> {
    const write = group.saving.then(persist)
    group.saving = write.catch(() => undefined)
    return write
  }

  function save(scope: Scope, group: LiveGroup): Promise<void> {
    group.record.updatedAt = now().toISOString()
    return queueSave(group, async () => {
      if (!group.removed) await scope.store.save(group.record)
    })
  }

  function viewMember(member: StoredMember, live: LiveMember, rounds: readonly StoredRound[]): GroupChatMemberView {
    // 部分回复也可能没存上。只暂时盖住状态，补存后仍然能区分「停止」和「重试」。
    const pending = member.pendingAnswerDigest !== undefined && !busyStates.has(member.state)
    const previewing = needsReplacementConfirmation(member)
    return {
      providerId: member.providerId,
      displayName: member.displayName,
      round: member.round ?? 1,
      state: pending ? 'failed' : member.state,
      preparePercent: live.preparePercent,
      activity: live.activity?.label ?? null,
      versions: member.versions.map(({ round, ...version }) => {
        // 第一版默认不带问题摘要。切回原来的成品时，卡片也需要当初那一问。
        if (round && (round > 1 || (rounds.length > 1 && version.number === member.currentVersion))) {
          return { ...version, request: rounds[round - 1]?.text ?? version.request }
        }
        if (!round && !version.request && rounds.length > 1) {
          return { ...version, request: oldVersionRequest(member.providerId, version.createdAt, rounds) }
        }
        return version
      }),
      currentVersion: member.currentVersion,
      ...(previewing && member.unfinishedFromVersion !== undefined ? { unfinishedFromVersion: member.unfinishedFromVersion } : {}),
      ...(previewing && !busyStates.has(member.state) ? { replacePreviewId: live.replacePreviewId } : {}),
      answer: live.answer,
      failure: pending ? groupChatFailure(unsavedAnswerError(live)) : member.failure,
      hasProgress: pending || member.hasProgress,
      ...(!pending && member.mayHaveCharged ? { mayHaveCharged: true as const } : {}),
      stopUnconfirmed: live.stopUnconfirmed,
      pendingRequest: live.requests[0] ?? null,
      ...(member.finishedAt === undefined ? {} : { finishedAt: member.finishedAt }),
    }
  }

  function canStopPeer(group: LiveGroup, member: StoredMember, adoptionId: string): boolean {
    const { controller } = liveOf(group, member)
    return group.stopPeers?.adoptionId === adoptionId && group.record.adoptions.at(-1)?.adoptionId === adoptionId
      && controller !== null && !controller.signal.aborted && !member.resultUnsaved && group.stopPeers.turns.has(controller)
  }

  function viewGroup(group: LiveGroup): GroupChatView {
    const { record } = group
    const adoption = record.adoptions.at(-1)
    const canStopOthers = adoption && record.members.some((member) => canStopPeer(group, member, adoption.adoptionId))
    const notice = findNotice(group, false)
    const rounds = fillRounds(record)
    const working = record.members.some((member) => busyStates.has(member.state))
    // 前几轮就只回了话的，接着问的时候还按聊天排，不先换成空卡片。
    const answered = rounds.some(({ members }) => members.some(({ end }) => end === 'ready'))
      || record.members.some((member) => member.state === 'ready' && (member.round ?? 1) < rounds.length)
    const answersOnly = record.members.every((member) => member.versions.length === 0)
      && (record.folderKind === 'none' || answered || (!working && record.members.some((member) => member.state === 'ready')))
    return {
      groupId: record.groupId,
      title: record.title,
      requestText: record.requestText,
      attachments: describeFiles(record.attachments),
      rounds: rounds.map(({ text, attachments, askedAt, members }, index) => ({
        number: index + 1, text, attachments, askedAt, members: members.map(({ providerId, end }) => ({ providerId, end: end ?? null })),
      })),
      folder: { kind: record.folderKind, folderId: record.folderId, name: record.folderName, missing: group.folderMissing },
      omitted: record.omitted,
      secretFilesIncluded: record.includeSecretFiles,
      presentation: answersOnly ? 'answers' : 'versions',
      members: record.members.map((member) => viewMember(member, liveOf(group, member), rounds)),
      adoption: adoption ? {
        providerId: adoption.providerId, version: adoption.version,
        ...(canStopOthers ? { stopOthersId: adoption.adoptionId } : {}),
      } : null,
      unrestoredFiles: group.unrestored,
      ...(group.unrestored.length > 0 && !record.pendingAdoption && adoption ? { undoPending: true } : {}),
      unrestoredReason: notice?.reason ?? null,
      unrestoredNoticeId: notice?.noticeId ?? null,
      earlierFolder: [...group.earlierBlocked.values()][0] ?? null,
      writePercent: group.writePercent,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  function publish(change: { type: 'group-updated'; group: GroupChatView } | { type: 'group-removed'; groupId: string }): void {
    const lease = options.currentLease()
    if (!lease) return
    const event: GroupChatEvent = { ...change, sessionRevision: lease.sessionRevision }
    for (const listener of listeners) {
      try {
        listener(event)
      } catch (error) {
        log('listener', error)
      }
    }
  }

  function emit(scope: Scope, group: LiveGroup): void {
    if (group.emitTimer !== null) clearTimeout(group.emitTimer)
    group.emitTimer = null
    group.missed = currentKey() !== scope.key
    if (!group.removed && !group.missed) publish({ type: 'group-updated', group: viewGroup(group) })
  }

  /** 出字和进度一秒几十次，攒一攒再告诉界面。 */
  function emitSoon(scope: Scope, group: LiveGroup): void {
    group.emitTimer ??= setTimeout(() => emit(scope, group), textEmitDelayMs)
  }

  function liveOf(group: LiveGroup, member: StoredMember): LiveMember {
    let live = group.live.get(member.providerId)
    if (!live) {
      live = createLiveMember()
      group.live.set(member.providerId, live)
    }
    return live
  }

  /** 找对话要带的三样。登录用这一轮开始时的，没有轮次的用传进来的。 */
  /** 停下、回答用哪次登录：同一个人续过期的用现在的，不然对话服务不认。发送不用它，发送只认客户点下去那一次。 */
  function controlLease(lease: GroupChatLease): GroupChatLease {
    const current = (options.controlLease ?? options.currentLease)()
    return current && current.siteId === lease.siteId && current.userId === lease.userId ? current : lease
  }

  function conversationInput(scope: Scope, group: LiveGroup, member: StoredMember, conversationId: string, lease: GroupChatLease): GroupChatConversationInput {
    return { lease, conversationId, folderPath: scope.store.workRoot(group.record.groupId, member.providerId) }
  }

  function findGroup(scope: Scope, groupId: string): LiveGroup {
    const group = scope.groups.get(groupId)
    if (!group || group.removed) throw new GroupChatError('GROUP_NOT_FOUND')
    return group
  }

  function findMember(group: LiveGroup, providerId: string): StoredMember {
    const member = group.record.members.find((candidate) => candidate.providerId === providerId)
    if (!member) throw new GroupChatError('MEMBER_NOT_FOUND')
    return member
  }

  function findVersion(group: LiveGroup, ref: GroupChatVersionRef): StoredMember {
    const member = findMember(group, ref.providerId)
    if (!member.versions.some((version) => version.number === ref.version)) throw new GroupChatError('VERSION_NOT_FOUND')
    return member
  }

  function exclusively<TResult>(group: LiveGroup, work: () => Promise<TResult>): Promise<TResult> {
    const result = group.exclusive.then(work)
    group.exclusive = result.catch(() => undefined)
    return result
  }

  async function answer<TData>(event: string, work: () => Promise<TData>): Promise<GroupChatResult<TData>> {
    try {
      return { ok: true, data: await work() }
    } catch (error) {
      if (!(error instanceof GroupChatError)) log(event, error)
      return { ok: false, error: groupChatFailure(toGroupChatError(error)) }
    }
  }

  // ---- 文件夹 ----

  async function refreshFolder(scope: Scope, group: LiveGroup): Promise<void> {
    const folderId = homeOf(group.record)
    const { adoptions } = group.record
    const missing = await isHomeGone(scope, group).catch(() => true)
    // 等的时候可能刚存到了新的文件夹，旧的在不在不算数。
    // 新的可能就建在旧的位置上，编号一样，所以还要看换没换过。
    if (homeOf(group.record) === folderId && group.record.adoptions === adoptions && missing !== group.folderMissing) {
      group.folderMissing = missing
      emit(scope, group)
    }
    try {
      if (!hasEarlierWork(group)) return
      await exclusively(group, async () => {
        if (!closed && !group.removed) await visitEarlier(scope, group)
      })
    } catch (error) {
      log('earlier-folder', error)
    }
  }

  async function resolveFolder(folderId: string, owner: GroupChatFolderOwner): Promise<{ name: string; path: string }> {
    const folder = await folders.resolve(folderId, owner)
    if (!folder) throw new GroupChatError('FOLDER_UNAVAILABLE')
    return folder
  }

  async function scanSource(folderId: string, owner: GroupChatFolderOwner, includeSecretFiles: boolean, signal?: AbortSignal): Promise<{ path: string; scan: FolderScan; files: FolderScan['files'] }> {
    const folder = await resolveFolder(folderId, owner)
    const scan = await scanFolder(folder.path, signal ? { signal } : {})
    if (scan.tooLarge) throw new GroupChatError('FOLDER_TOO_LARGE')
    return { path: folder.path, scan, files: includeSecretFiles ? scan.files : scan.files.filter((file) => !file.secret) }
  }

  async function assertSpace(scope: Scope, bytes: number): Promise<void> {
    const available = await freeBytes(scope.store.accountRoot)
    if (available !== null && available < bytes + spaceMarginBytes) throw new GroupChatError('INSUFFICIENT_SPACE')
  }

  // ---- 一家的一轮 ----

  async function buildBase(scope: Scope, group: LiveGroup, signal: AbortSignal, onFraction: (fraction: number) => void): Promise<FileIndex> {
    const { record } = group
    const groupRoot = scope.store.groupRoot(record.groupId)
    // 读不出来就报错，让客户重试。当成没有会按项目现在的样子重做，客户后来改的就被当成了原来的样子。
    const existing = await findBaseIndex(groupRoot)
    if (existing) return existing
    // 清单没了，可已经有人照着它做过，同样不能重做。
    if (record.members.some((member) => member.sent || member.workReady || member.versions.length > 0)) throw new Error('群聊清单不存在')
    const baseRoot = scope.store.baseRoot(record.groupId)
    await removeTree(baseRoot)
    let index: FileIndex = new Map()
    if (record.folderKind === 'project' && record.folderId !== null) {
      const source = await scanSource(record.folderId, scope.owner, record.includeSecretFiles, signal)
      record.omitted = source.scan.omitted
      const total = source.files.reduce((sum, file) => sum + file.size, 0)
      let copied = 0
      index = await createBase(source.path, source.files, baseRoot, {
        signal,
        onBytes: (bytes) => {
          copied += bytes
          onFraction(total === 0 ? 1 : copied / total)
        },
      })
    }
    await writeBaseIndex(groupRoot, index)
    return index
  }

  /** 几家共用一份。一家取消只是它不等了，都不等了才真的停下来。 */
  async function waitForBase(scope: Scope, group: LiveGroup, signal: AbortSignal): Promise<FileIndex> {
    const cancelled = group.base
    if (cancelled?.controller.signal.aborted) {
      // 大家都不等了、正在收尾的那一份，等它收完再重新开始，不能接着用。
      await cancelled.index.catch(() => undefined)
      if (group.base === cancelled) group.base = null
      throwIfCancelled(signal)
    }
    if (!group.base) {
      const controller = new AbortController()
      const base: NonNullable<LiveGroup['base']> = {
        controller,
        waiting: 0,
        fraction: 0,
        index: buildBase(scope, group, controller.signal, (fraction) => {
          base.fraction = fraction
          for (const member of group.record.members) {
            if (member.state === 'preparing' && !member.workReady) liveOf(group, member).preparePercent = Math.floor(fraction * 50)
          }
          emitSoon(scope, group)
        }),
      }
      group.base = base
      track(group, base.index.then(() => undefined, () => {
        // 失败了不留着，客户点「重试」时重新复制。
        if (group.base === base) group.base = null
      }))
    }
    const { base } = group
    base.waiting += 1
    let onAbort: () => void = () => undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new GroupChatError('CANCELLED'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      throwIfCancelled(signal)
      return await Promise.race([base.index, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
      base.waiting -= 1
      if (base.waiting === 0) base.controller.abort()
    }
  }

  function track(group: LiveGroup, task: Promise<void>): void {
    group.tasks.add(task)
    void task.finally(() => group.tasks.delete(task))
  }

  async function prepareWork(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember, references: readonly GroupChatVersionRef[], signal: AbortSignal): Promise<void> {
    const base = await waitForBase(scope, group, signal)
    const { groupId } = group.record
    const workRoot = scope.store.workRoot(groupId, member.providerId)
    // 「继续」沿用半成品，也保留预览选择。确认换版的追问已在落盘前把 workReady 置为 false。
    const version = needsReplacementConfirmation(member) ? null : member.restoreVersion
    if (!member.workReady || version !== null) {
      let files = base
      let resolveSource = resolveVersionFile(scope.store.baseRoot(groupId), workRoot, { files: [], deleted: [] })
      if (version !== null) {
        const versionRoot = scope.store.versionRoot(groupId, member.providerId, version)
        const delta = await readVersionDelta(versionRoot)
        files = applyDelta(base, delta)
        resolveSource = resolveVersionFile(scope.store.baseRoot(groupId), versionRoot, delta)
      }
      const total = [...files.values()].reduce((sum, file) => sum + file.size, 0)
      await assertSpace(scope, total)
      let copied = 0
      // 先记成没放好：中途取消或断电，下次整套重放。
      member.workReady = false
      live.stamps = await fillWorkFolder(files, resolveSource, workRoot, {
        signal,
        onBytes: (bytes) => {
          copied += bytes
          live.preparePercent = 50 + Math.floor((copied / Math.max(total, 1)) * 50)
          emitSoon(scope, group)
        },
      })
      member.workReady = true
      member.workVersion = version
      member.restoredVersion = version ?? undefined
      member.restoreVersion = null
    }
    await removeTree(path.join(workRoot, referenceDirectoryName))
    for (const reference of references) {
      const versionRoot = scope.store.versionRoot(groupId, reference.providerId, reference.version)
      await placeReference(workRoot, referenceName(reference), versionRoot, await readVersionDelta(versionRoot))
    }
    live.preparePercent = 100
  }

  function referenceName(reference: GroupChatVersionRef): string {
    return `${reference.providerId}-${reference.version}`
  }

  /**
   * 把这一轮的回复存下来：工具那边只读得到最近一次的，问了下一句，付过钱的上一份就再也看不到。
   * 停下以后又继续的，接在这一轮已经说过的后面。写失败时不能丢掉内存里的那份。
   */
  function keepAnswer(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember): Promise<void> {
    const { groupId } = group.record
    const { providerId, round = 1 } = member
    const { answer: added } = live
    if (!live.answerUnsaved || added === null) return live.keeping
    live.keeping = live.keeping.then(async () => {
      if (!live.answerUnsaved || live.answer !== added || member.round !== round) return
      try {
        const said = member.appendAnswer ? await scope.store.readAnswer(groupId, providerId, round) : null
        const text = (said && added ? `${said}\n\n${added}` : said || added).slice(0, maximumAnswerLength)
        await scope.store.writeAnswer(groupId, providerId, round, text)
        live.answer = text
        live.answerUnsaved = false
        delete member.pendingAnswerDigest
        delete member.appendAnswer
      } catch (error) {
        log('save-answer', error)
        member.pendingAnswerDigest = digestOf(added)
        if (!member.resultUnsaved && !busyStates.has(member.state)) {
          void save(scope, group).catch((error: unknown) => log('save', error))
          emit(scope, group)
        }
      }
    })
    return live.keeping
  }

  function unsavedAnswerError(live?: LiveMember): GroupChatError {
    if (live?.missingAnswerFor && isSameLease(live.missingAnswerFor, options.currentLease())) {
      return new GroupChatError('STORAGE_FAILED', '没能找回这轮回复。点「继续」再找一次，或直接追问，跳过这段回复')
    }
    return new GroupChatError('STORAGE_FAILED', '回复还没存好，请先不要关闭星芒。检查磁盘空间后点「继续」重新保存，不会再次发送')
  }

  async function retryAnswer(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember): Promise<void> {
    if (!member.pendingAnswerDigest) return
    if (live.answer === null) {
      // 工具只记得最近一次，不能把上一次的回复冒充这次的，也不能为了找回来自动再发一次。
      const lease = assertCurrent(scope)
      const text = member.conversationId && await port.readAnswer(conversationInput(scope, group, member, member.conversationId, lease))
      assertSameLogin(lease)
      const added = text?.slice(0, maximumAnswerLength)
      if (added === undefined || digestOf(added) !== member.pendingAnswerDigest) {
        live.missingAnswerFor = lease
        throw unsavedAnswerError(live)
      }
      delete live.missingAnswerFor
      live.answer = added
      live.answerUnsaved = true
    }
    await keepAnswer(scope, group, member, live)
    if (live.answerUnsaved) throw unsavedAnswerError()
  }

  /** 没有正常做完的轮次也保留已经收到的文字。完成的轮次由 finishTurn 等到版本入账。 */
  function settle(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember, outcome: {
    readonly state: 'failed' | 'stopped' | 'interrupted'
    readonly hasProgress: boolean
    readonly mayHaveCharged?: true
    readonly failure?: UiDomainError
  }): void {
    // 清空进度之前记下最后一步。自动叫停已有的具体原因优先。
    member.failure = outcome.failure ?? (outcome.state === 'stopped' ? member.failure ?? stoppedFollowUp(member, live) : null)
    member.state = outcome.state
    member.hasProgress = outcome.hasProgress
    if (outcome.mayHaveCharged) member.mayHaveCharged = true
    else delete member.mayHaveCharged
    member.finishedAt = now().toISOString()
    delete member.sendUnsettled
    if (!member.resultUnsaved) track(group, keepAnswer(scope, group, member, live))
    void save(scope, group).catch((error: unknown) => log('save', error))
    endActivity(scope, group, live)
  }

  function endActivity(scope: Scope, group: LiveGroup, live: LiveMember): void {
    delete live.awaitingAtStop
    live.activity = null
    live.requests = []
    for (const timer of live.denials.values()) clearTimeout(timer)
    live.denials.clear()
    live.stopUnconfirmed = false
    live.controller = null
    for (const waiter of [...live.waiters]) waiter()
    emit(scope, group)
  }

  function prepareTurnRecord(member: StoredMember, turn: TurnRequest): void {
    if (turn.appendAnswer) member.appendAnswer = true
    else delete member.appendAnswer
    member.state = 'preparing'
    member.failure = null
    delete member.finishedAt
    member.hasProgress = false
    delete member.mayHaveCharged
    member.resultUnsaved = false
    member.lastPrompt = turn.prompt
    member.lastAttachments = turn.attachments
    member.lastReferences = turn.references
  }

  /** 同步占住这一家，再去后台跑。占住以前的检查都由调用方做完。 */
  function beginTurn(scope: Scope, group: LiveGroup, member: StoredMember, turn: TurnRequest): void {
    prepareTurnRecord(member, turn)
    const live = liveOf(group, member)
    live.replacePreviewId = shortId()
    const controller = new AbortController()
    live.controller = controller
    live.latest = controller.signal
    live.lease = turn.lease
    live.preparePercent = member.workReady ? 100 : 0
    live.activity = null
    live.requests = []
    live.listening = false
    live.turnId = null
    live.earlyEvents = null
    track(group, runTurn(scope, group, member, live, turn, controller.signal))
  }

  async function runTurn(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember, turn: TurnRequest, signal: AbortSignal): Promise<void> {
    const wasSent = member.sent
    try {
      await prepareWork(scope, group, member, live, turn.references, signal)
      throwIfCancelled(signal)
      assertSameLogin(turn.lease)
      if (member.conversationId === null) {
        const { conversationId } = await port.openConversation({
          lease: turn.lease,
          providerId: member.providerId,
          folderPath: scope.store.workRoot(group.record.groupId, member.providerId),
          title: group.record.title,
        })
        member.conversationId = conversationId
        conversations.set(conversationId, { scope, group, member, live })
      }
      throwIfCancelled(signal)
      assertSameLogin(turn.lease)
      member.state = 'running'
      member.sent = true
      member.sendUnsettled = true
      if (member.workVersion !== null) member.unfinishedFromVersion = member.workVersion
      member.workVersion = null
      // 记不下来就不发：重启以后没人知道这一轮发过。
      await save(scope, group)
      if (signal.aborted || !isSameLease(turn.lease, options.currentLease())) {
        throw new GroupChatError('CANCELLED')
      }
    } catch (error) {
      member.sent = wasSent
      const failure = toGroupChatError(error)
      // 登录过期时对话那边可能先拒绝打开。还没发出去，别给每一家都记一次失败。
      const expired = failure.code === 'UNAUTHENTICATED' && !isSameLease(turn.lease, options.currentLease())
      if (expired || failure.code === 'CANCELLED' || failure.code === 'ACCOUNT_SWITCHED') settle(scope, group, member, live, { state: closed ? 'interrupted' : 'stopped', hasProgress: false })
      else {
        log('prepare', error)
        settle(scope, group, member, live, { state: 'failed', hasProgress: false, failure: groupChatFailure(failure) })
      }
      return
    }
    live.answer = null
    live.answerUnsaved = false
    live.answering = false
    live.sendAccepted = false
    live.earlyEvents = []
    live.listening = true
    emit(scope, group)
    // 工具可能一直不回话。准备文件做完就算这件事做完了，等回话不能把删除群聊也一起拖住。
    void deliverTurn(scope, group, member, live, turn, signal, wasSent)
  }

  async function deliverTurn(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember, turn: TurnRequest, signal: AbortSignal, wasSent: boolean): Promise<void> {
    const { conversationId } = member
    if (conversationId === null) return
    const target = conversationInput(scope, group, member, conversationId, turn.lease)
    const outcome = await port.send({
      ...target,
      clientRequestId: memberRequestId(turn.clientRequestId, member.providerId),
      text: turn.prompt,
      attachments: turn.attachments,
    }).catch((error: unknown) => {
      log('send', error)
      return { status: 'unknown' as const }
    })
    if (!live.listening || live.controller?.signal !== signal) {
      if (outcome.status === 'accepted') live.finishedTurns.add(outcome.turnId)
      // 已经按停下收尾了，工具却说收到了，再叫停一次。已经有新的一轮就不能叫，会停错。
      if (outcome.status === 'accepted' && live.latest === signal) await requestStop(target)
      return
    }
    // 它的消息可能比这个回答先到，连做完都已经收到了。
    const early = live.earlyEvents ?? []
    live.earlyEvents = null
    if (outcome.status === 'accepted') {
      live.turnId = outcome.turnId
      live.sendAccepted = true
      confirmDelivery(scope, group, member)
      for (const event of early) applyTurnEvent(scope, group, member, live, event)
      if (signal.aborted && live.listening) await requestStop(target)
      return
    }
    if (outcome.status === 'rejected') {
      live.listening = false
      // 确定没送到。下一句要把这之前没送到的补上，也不能说成已经发出去了。
      member.sent = wasSent
      // 读图时登录失效，对话可能先拒绝发送或取消读图，群聊稍后才收到通知。
      // 要核对这一轮的登录，避免把工具自己的鉴权失败也当成叫停。
      const { code } = outcome.failure
      const expired = (code === 'UNAUTHENTICATED' || code === 'ACCOUNT_SWITCHED' || code === 'CANCELLED')
        && !isSameLease(turn.lease, options.currentLease())
      if (signal.aborted || expired) settle(scope, group, member, live, { state: closed ? 'interrupted' : 'stopped', hasProgress: false })
      else settle(scope, group, member, live, { state: 'failed', hasProgress: false, failure: outcome.failure })
      return
    }
    for (const event of early) applyTurnEvent(scope, group, member, live, event)
    // 等待工具退出也有轮次编号，要等真正的回话才能算送达。
    if (!member.sendUnsettled || !live.listening) return
    // 工具可能收到了、正在做。先让它停稳：没停稳就还算在忙，不派新活，换账号和退出时也不会漏掉它。
    member.state = 'stopping'
    emit(scope, group)
    const { closed: stopped } = await requestStop(target)
    // 等的这会儿客户可能自己停下、又开了新的一轮，那就不归这里管了。
    if (live.latest !== signal) return
    if (stopped) {
      settleUnconfirmedSend(scope, group, member, live)
      return
    }
    if (!live.listening || live.controller?.signal !== signal) return
    live.stopUnconfirmed = true
    emit(scope, group)
  }

  /** 工具收到了，记下来：重启以后只接着做，不把原话再发一遍。 */
  function confirmDelivery(scope: Scope, group: LiveGroup, member: StoredMember): void {
    if (!member.sendUnsettled) return
    delete member.sendUnsettled
    delete member.restoredVersion
    void save(scope, group).catch((error: unknown) => log('save', error))
  }

  function settleUnconfirmedSend(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember, unconfirmed = !live.answering): void {
    if (!live.listening && member.state !== 'stopped') return
    if (live.turnId !== null) live.finishedTurns.add(live.turnId)
    live.turnId = null
    live.listening = false
    // 停稳前收到实际回复就不用重发。工具明确说没有回执时，不能把「等待退出」当作已送达。
    const failure = unconfirmed ? groupChatFailure(new GroupChatError('SEND_UNCONFIRMED')) : undefined
    settle(scope, group, member, live, { state: 'interrupted', hasProgress: true, failure })
  }

  async function saveVersion(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember): Promise<void> {
    const { groupId } = group.record
    const base = await readBaseIndex(scope.store.groupRoot(groupId))
    const number = (member.versions.at(-1)?.number ?? 0) + 1
    const versionRoot = scope.store.versionRoot(groupId, member.providerId, number)
    // 上次存到一半断电剩下的。
    await removeTree(versionRoot)
    const delta = await captureVersion(scope.store.workRoot(groupId, member.providerId), base, versionRoot, live.stamps)
    // 补存也走这里。存的是做完的文件，之前翻看的版本不能再盖回去。
    member.restoreVersion = null
    member.restoredVersion = undefined
    member.unfinishedFromVersion = undefined
    const previous = member.versions.at(-1)
    // 只回了话没动文件，或者改回了以前某一版的样子，都不算新的一版。指到那一版上，客户采用的才是现在看到的。
    for (const version of [...member.versions].reverse()) {
      if (!sameDelta(delta, await readVersionDelta(scope.store.versionRoot(groupId, member.providerId, version.number)))) continue
      await removeTree(versionRoot)
      member.currentVersion = version.number
      member.workVersion = version.number
      return
    }
    if (!previous && delta.files.length === 0 && delta.deleted.length === 0) {
      await removeTree(versionRoot)
      member.workVersion = null
      return
    }
    member.versions.push({
      number,
      round: member.round ?? 1,
      request: previous ? member.lastRequest : null,
      createdAt: now().toISOString(),
      ...countDelta(base, delta),
    })
    member.currentVersion = number
    member.workVersion = number
  }

  async function finishTurn(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember): Promise<void> {
    // 先记下已经做完了。存到一半退出的话，「继续」只重新存，不再发一轮。
    member.resultUnsaved = true
    try {
      await keepAnswer(scope, group, member, live)
      if (live.answerUnsaved) throw unsavedAnswerError()
      await save(scope, group)
      // 版本文件写好不等于群聊里找得到它。最后一笔写成以前，快照和其他成员的保存都不能看到「已完成」。
      const ready: StoredMember = {
        ...member, versions: [...member.versions], state: 'ready', resultUnsaved: false, hasProgress: true, failure: null,
      }
      await saveVersion(scope, group, ready, live)
      await queueSave(group, async () => {
        const { record } = group
        ready.finishedAt = now().toISOString()
        record.updatedAt = ready.finishedAt
        const members = record.members.map((current) => current === member ? ready : current)
        await scope.store.save({ ...record, members })
        // 对话事件仍然指向原来的成员对象。
        Object.assign(member, ready)
      })
    } catch (error) {
      log('save-version', error)
      const failure = toGroupChatError(error)
      const reason = failure.code === 'INSUFFICIENT_SPACE' ? '磁盘空间不足，请清理后' : '请检查磁盘空间后'
      const problem = failure.code === 'INSUFFICIENT_SPACE' || failure.code === 'STORAGE_FAILED'
        ? new GroupChatError(failure.code, `已收到回复，结果还没存好，请先不要关闭星芒。${reason}点「继续」重新保存，不会再次发送`)
        : failure
      settle(scope, group, member, live, { state: 'failed', hasProgress: true, failure: groupChatFailure(problem) })
      return
    }
    endActivity(scope, group, live)
  }

  function clearDenial(live: LiveMember, requestId: string): boolean {
    clearTimeout(live.denials.get(requestId))
    return live.denials.delete(requestId)
  }

  async function openRequest(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember, event: Extract<GroupChatTurnEvent, { type: 'request-opened' }>): Promise<void> {
    const { request, conversationId, turnId } = event
    const askCustomer = (): void => {
      live.requests.push(request)
      if (member.state === 'running') member.state = 'awaiting'
      emit(scope, group)
    }
    // 副本里写文件要不要自动答应，只看这一处。
    const verdict = request.kind !== 'permission' ? 'ask' : event.outsideWrite ? 'deny'
      : judgeWriteTargets(scope.store.workRoot(group.record.groupId, member.providerId), event.writeTargets)
    const { lease } = live
    if (verdict === 'ask' || lease === null || member.state === 'stopping') {
      if (verdict !== 'deny') askCustomer()
      return
    }
    const { requestId } = request
    // 关闭卡片不代表工具收到了拒绝。只有核过回执才撤掉这次等待。
    const stopIfPending = (): void => {
      if (live.listening && live.turnId === turnId && clearDenial(live, requestId) && member.state !== 'stopping') {
        member.failure = groupChatFailure(new GroupChatError('REQUEST_EXPIRED', '未能确认工具收到拒绝答复，本次任务未完成'))
        void stopMember(scope, group, member)
      }
    }
    if (verdict === 'deny') live.denials.set(requestId, setTimeout(stopIfPending, stopTimeoutMs))
    try {
      await port.respond({
        ...conversationInput(scope, group, member, conversationId, controlLease(lease)),
        response: { kind: 'permission', requestId, conversationId, decision: verdict === 'allow' ? 'allow-once' : 'deny' },
        ...(verdict === 'deny' ? { reason: '只能写在当前文件夹里。请改用当前文件夹内的相对路径，在本轮继续完成任务。' } : {}),
      })
    } catch (error) {
      log('respond', error)
      if (verdict === 'deny') stopIfPending()
      else if (live.listening && live.turnId === turnId) askCustomer()
    } finally {
      if (verdict === 'deny' && live.turnId === turnId) clearDenial(live, requestId)
    }
  }

  /** null 是没存过，undefined 是读取失败。读取失败时不能用工具仅剩的最后一段覆盖整轮。 */
  async function findAnswer(scope: Scope, group: LiveGroup, providerId: string, round: number): Promise<string | null | undefined> {
    await group.live.get(providerId)?.keeping
    return scope.store.readAnswer(group.record.groupId, providerId, round).catch((error: unknown) => {
      log('read-round', error)
      return undefined
    })
  }

  function handleTurnEvent(event: GroupChatTurnEvent): void {
    const found = conversations.get(event.conversationId)
    if (!found) return
    const { scope, group, member, live } = found
    // 编号回来以前的都按先后攒着。单独先处理「已处理」的话，后补的「请求」会再冒出来。
    if (!live.listening || live.earlyEvents === null) applyTurnEvent(scope, group, member, live, event)
    else if (live.earlyEvents.length < maximumEarlyEvents || !['text', 'activity'].includes(event.type)) live.earlyEvents.push(event)
  }

  function applyTurnEvent(scope: Scope, group: LiveGroup, member: StoredMember, live: LiveMember, event: GroupChatTurnEvent): void {
    if (event.type === 'request-resolved') {
      if (event.confirmed) clearDenial(live, event.requestId)
      live.requests = live.requests.filter((request) => request.requestId !== event.requestId)
      if (member.state === 'awaiting' && live.requests.length === 0) member.state = 'running'
      emit(scope, group)
      return
    }
    if (!live.listening || live.finishedTurns.has(event.turnId)) return
    live.turnId ??= event.turnId
    if (event.turnId !== live.turnId) return
    if ('sendUnconfirmed' in event && event.sendUnconfirmed && !live.sendAccepted) {
      if (event.type === 'activity') {
        live.activity = { label: event.label }
        emitSoon(scope, group)
      } else settleUnconfirmedSend(scope, group, member, live, true)
      return
    }
    confirmDelivery(scope, group, member)
    // 「停下了」可能只是在回应叫停，不算它收到了那句话。
    if (event.type !== 'stopped') live.answering = true
    switch (event.type) {
      case 'text':
        if (live.activity === waitingAfterDenial && event.delta) live.activity = replying
        live.answer = `${live.answer ?? ''}${event.delta}`.slice(0, maximumAnswerLength)
        live.answerUnsaved = true
        emitSoon(scope, group)
        return
      case 'activity':
        live.activity = { label: event.label }
        emitSoon(scope, group)
        return
      case 'request-opened':
        void openRequest(scope, group, member, live, event)
        return
      case 'completed':
      case 'stopped':
      case 'failed':
        break
    }
    live.finishedTurns.add(event.turnId)
    live.turnId = null
    live.listening = false
    if (event.type === 'completed') {
      live.answer = event.answer.slice(0, maximumAnswerLength)
      live.answerUnsaved = true
      live.requests = []
      if (member.state === 'awaiting') member.state = 'running'
      track(group, finishTurn(scope, group, member, live))
    } else if (event.type === 'stopped') settle(scope, group, member, live, { state: 'stopped', hasProgress: event.hasProgress || !!live.answer?.trim(), mayHaveCharged: event.mayHaveCharged })
    else settle(scope, group, member, live, { state: 'failed', hasProgress: event.hasProgress, mayHaveCharged: event.mayHaveCharged, failure: event.failure })
  }

  async function requestStop(target: GroupChatConversationInput): ReturnType<GroupChatPort['stop']> {
    try {
      return await port.stop({ ...target, lease: controlLease(target.lease) })
    } catch (error) {
      log('stop', error)
      return { closed: false }
    }
  }

  /** 停一家，等到它真的停下。返回是否确认了。 */
  async function stopMember(scope: Scope, group: LiveGroup, member: StoredMember): Promise<boolean> {
    const live = liveOf(group, member)
    if (!busyStates.has(member.state)) return true
    // 对话服务先关确认框，再通知停止。重复叫停也要认第一次按下时的状态。
    live.awaitingAtStop ??= live.requests.length > 0
    live.controller?.abort()
    let confirm: () => void = () => undefined
    const confirmed = new Promise<true>((resolve) => {
      confirm = () => resolve(true)
      live.waiters.add(confirm)
    })
    if (live.listening && member.conversationId !== null && live.lease !== null) {
      member.state = 'stopping'
      live.stopUnconfirmed = false
      emit(scope, group)
      const { controller } = live
      void requestStop(conversationInput(scope, group, member, member.conversationId, live.lease)).then(({ closed: stopped, unsent }) => {
        // 已经停下、却没等到它自己说一声的（例如换账号时整个关掉）。做完的那种正在存这一版，不归这里管。
        // 确定没发出去的也不在这里收尾，不然会写成「上次发送未确认结果」。
        if (!stopped || unsent || !live.listening || live.controller !== controller) return
        // 这一轮就此作废。它迟到的消息不能算到下一轮头上。
        if (live.turnId !== null) live.finishedTurns.add(live.turnId)
        for (const event of live.earlyEvents ?? []) if ('turnId' in event) live.finishedTurns.add(event.turnId)
        live.turnId = null
        live.listening = false
        // 还没等到「收到了」就停下的，说不准那句话送没送到，继续时要连原话一起带上。
        const failure = member.sendUnsettled ? groupChatFailure(new GroupChatError('SEND_UNCONFIRMED')) : undefined
        settle(scope, group, member, live, { state: 'stopped', hasProgress: true, failure })
      })
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), stopTimeoutMs)
    })
    const stopped = await Promise.race([confirmed, timeout])
    clearTimeout(timer)
    live.waiters.delete(confirm)
    if (!stopped) {
      live.stopUnconfirmed = true
      emit(scope, group)
    }
    return stopped
  }

  // ---- 客户的动作 ----

  function assertOpen(): void {
    if (closed) throw new GroupChatError('CANCELLED')
  }

  async function pickMembers(lease: GroupChatLease, providerIds: readonly string[]): Promise<GroupChatMemberOption[]> {
    const available = await port.listMembers({ lease })
    return providerIds.map((providerId) => {
      const option = available.find((candidate) => candidate.providerId === providerId)
      if (!option?.available) {
        throw new GroupChatError('MEMBER_UNAVAILABLE', option ? `${option.displayName} 暂不可用，请取消选择后重试` : undefined)
      }
      return option
    })
  }

  /** 同一次点击重复到达时返回第一次的那个；编号一样、内容不一样，是界面出了错，拒绝。 */
  async function once(scope: Scope, clientRequestId: string, digest: string, work: () => Promise<LiveGroup>): Promise<LiveGroup> {
    const known = scope.requests.get(clientRequestId)
    if (known) {
      if (known.digest !== digest) throw new GroupChatError('INVALID_INPUT')
      return known.group
    }
    const group = work()
    scope.requests.set(clientRequestId, { digest, group })
    try {
      return await group
    } catch (error) {
      // 什么都没发出去，客户改好以后可以拿同一个编号再来。
      scope.requests.delete(clientRequestId)
      throw error
    }
  }

  async function createGroup(scope: Scope, input: ReturnType<typeof parseStartInput>, digest: string): Promise<LiveGroup> {
    if (scope.groups.size >= maximumGroups) throw new GroupChatError('INVALID_INPUT', '群聊数量已达上限，请先删除不再使用的群聊')
    const lease = assertCurrent(scope)
    const members = await pickMembers(lease, input.providerIds)
    const title = deriveGroupTitle(input.text)
    let folderName: string | null = input.folder.kind === 'new' ? title : null
    let scan: FolderScan | null = null
    if (input.folder.kind === 'project') {
      folderName = (await resolveFolder(input.folder.folderId, scope.owner)).name
      const source = await scanSource(input.folder.folderId, scope.owner, input.includeSecretFiles)
      scan = source.scan
      if (!input.downloadCloudFiles && source.files.some((file) => file.cloudOnly)) throw new GroupChatError('FOLDER_NEEDS_DOWNLOAD')
      const bytes = source.files.reduce((sum, file) => sum + file.size, 0)
      // 每家一份，另加原样留底的一份。
      await assertSpace(scope, bytes * (members.length + 1))
    }
    assertSameLogin(lease)
    assertOpen()
    const createdAt = now().toISOString()
    const group = createLiveGroup({
      formatVersion: 1,
      groupId: shortId(),
      title,
      requestText: input.text,
      attachments: input.attachments,
      folderKind: input.folder.kind,
      folderId: input.folder.kind === 'project' ? input.folder.folderId : null,
      folderName,
      includeSecretFiles: input.includeSecretFiles,
      omitted: scan?.omitted ?? [],
      members: members.map((member) => createStoredMember(member, input.text, input.attachments)),
      rounds: [{ text: input.text, attachments: describeFiles(input.attachments), askedAt: createdAt, members: members.map(({ providerId }) => ({ providerId })) }],
      adoptions: [],
      pendingAdoption: null,
      ledger: emptyLedger,
      requests: [{ id: input.clientRequestId, digest }],
      createdAt,
      updatedAt: createdAt,
    })
    await scope.store.create(group.record)
    try {
      // 写盘这一会儿账号可能换了，这时它还不在列表里，换账号那一步停不到它。
      assertSameLogin(lease)
      assertOpen()
    } catch (error) {
      await scope.store.remove(group.record.groupId).catch((failure: unknown) => log('discard', failure))
      throw error
    }
    scope.groups.set(group.record.groupId, group)
    for (const member of group.record.members) {
      beginTurn(scope, group, member, {
        lease,
        clientRequestId: input.clientRequestId,
        prompt: input.text,
        attachments: input.attachments,
        references: [],
      })
    }
    emit(scope, group)
    return group
  }

  function assertIdle(group: LiveGroup, providerIds: readonly string[]): void {
    if (group.removing) throw new GroupChatError('MEMBER_BUSY', '正在删除该群聊')
    if (group.accepting?.some((id) => providerIds.includes(id))) throw new GroupChatError('MEMBER_BUSY')
    for (const member of group.record.members) {
      if (providerIds.includes(member.providerId) && busyStates.has(member.state)) throw new GroupChatError('MEMBER_BUSY')
    }
  }

  function assertCanFollowUp(group: LiveGroup, providerIds: readonly string[], lease: GroupChatLease): void {
    assertIdle(group, providerIds)
    for (const member of group.record.members) {
      if (!providerIds.includes(member.providerId)) continue
      if (member.pendingAnswerDigest) {
        if (!isSameLease(liveOf(group, member).missingAnswerFor ?? null, lease)) throw unsavedAnswerError()
      } else if (member.resultUnsaved) throw new GroupChatError('STORAGE_FAILED', '请先点「继续」保存上一轮的结果')
    }
  }

  async function continueGroup(scope: Scope, group: LiveGroup, input: ReturnType<typeof parseFollowUpInput>, digest: string): Promise<LiveGroup> {
    for (const reference of input.references) findVersion(group, reference)
    const lease = assertCurrent(scope)
    // 只放行看过「找不到」以后新发的追问；先前在等名单的那次不算。
    assertCanFollowUp(group, input.providerIds, lease)
    // 原来就在群里的也要核一遍：可能已经卸掉了。
    const optionsById = new Map((await pickMembers(lease, input.providerIds)).map((option) => [option.providerId, option]))
    await Promise.all(input.providerIds.map((id) => group.live.get(id)?.keeping))
    // 排到这一轮再取快照。写盘期间别的成员仍能完成，它们排在后面的保存也要看到这一轮。
    await queueSave(group, async () => {
      assertSameLogin(lease)
      assertOpen()
      findGroup(scope, group.record.groupId)
      assertCanFollowUp(group, input.providerIds, lease)
      group.accepting = input.providerIds
      try {
        await recordFollowUp(scope, group, lease, input, digest, optionsById)
      } finally {
        delete group.accepting
      }
    })
    emit(scope, group)
    return group
  }

  async function recordFollowUp(scope: Scope, group: LiveGroup, lease: GroupChatLease, input: ReturnType<typeof parseFollowUpInput>, digest: string, optionsById: ReadonlyMap<string, GroupChatMemberOption>): Promise<void> {
    const { record } = group
    // 等成员名单、等写盘时都可能又切了版本。占住这些成员以后才核对，不能拿上一次的确认替换新进度。
    const replacing = record.members.filter((member) => optionsById.has(member.providerId) && needsReplacementConfirmation(member))
    const confirmed = input.replacePreviewIds ?? []
    if (confirmed.length !== replacing.length || replacing.some((member) => !confirmed.includes(liveOf(group, member).replacePreviewId))) {
      throw new GroupChatError('PREVIEW_EXPIRED', '请重新确认要换回的版本，换回后将放弃未完成的修改')
    }
    // 还没看过第一句话的，两次的图片一起发给它，合起来也不能超过一次能发的。发之前就说，不然只有它一家失败。
    for (const [providerId, option] of optionsById) {
      if (record.members.find((candidate) => candidate.providerId === providerId)?.sent) continue
      const images = combineAttachments(record.attachments, input.attachments)
      if (images.length > groupChatLimits.images) {
        throw new GroupChatError('INVALID_INPUT', `${option.displayName} 还会收到最初的图片，合计最多 ${groupChatLimits.images} 张，请减少图片`)
      }
      assertImageBytes(images.map(({ sizeBytes }) => sizeBytes), option.displayName)
    }
    // 上一轮的结束状态也先写在副本里。只有整份记录写好，才清旧回复、通知界面并交给工具。
    const request = { id: input.clientRequestId, digest }
    const rounds = [...fillRounds(record)]
    rounds.push({ text: input.text, attachments: describeFiles(input.attachments), askedAt: now().toISOString(), members: input.providerIds.map((providerId) => ({ providerId })) })
    const members = [...record.members]
    const adopted = record.adoptions.at(-1)
    const plans: Array<{ current?: StoredMember; next: StoredMember; turn: TurnRequest }> = []
    for (const [providerId, option] of optionsById) {
      const current = record.members.find((candidate) => candidate.providerId === providerId)
      const member = current ? { ...current } : createStoredMember(option, input.text, input.attachments)
      if (current) {
        // 确认找不到文字后另问一句，之前生成的文件仍须留住。新问题存好前不能改变旧记录。
        if (member.pendingAnswerDigest) {
          if (member.resultUnsaved) {
            member.versions = [...member.versions]
            await saveVersion(scope, group, member, liveOf(group, member))
            assertSameLogin(lease)
            assertOpen()
          }
          member.pendingAnswerDigest = undefined
        }
        const index = (current.round ?? 1) - 1
        const previous = rounds[index]
        rounds[index] = { ...previous, members: previous.members.map((entry) => entry.providerId === providerId ? { ...entry, end: current.state } : entry) }
        members[record.members.indexOf(current)] = member
      } else {
        members.push(member)
      }
      member.round = rounds.length
      // 这次追问已明确选择从旧版开始。若写盘后就退出，重试仍按客户确认的那一版准备文件。
      if (member.restoreVersion !== null) member.workReady = false
      const references = input.references.filter((reference) => reference.providerId !== providerId)
      // 第一句话还没送到过的，也得让它看到，连同那时候的附件。
      const needsFirst = !member.sent
      member.lastRequest = input.text.slice(0, 200)
      const turn: TurnRequest = {
        lease,
        clientRequestId: input.clientRequestId,
        prompt: buildFollowUpPrompt({
          text: input.text,
          originalRequest: needsFirst ? record.requestText : null,
          restoredVersion: member.restoreVersion ?? member.restoredVersion ?? null,
          adoptedCopy: providerId === 'codex' && adopted?.providerId === providerId && member.workVersion === adopted.version,
          referencePaths: references.map((reference) => `${referenceDirectoryName}/${referenceName(reference)}`),
        }),
        attachments: needsFirst ? combineAttachments(record.attachments, input.attachments) : input.attachments,
        references,
      }
      prepareTurnRecord(member, turn)
      plans.push({ current, next: member, turn })
    }
    const updatedAt = now().toISOString()
    await scope.store.save({ ...record, updatedAt, rounds, members, requests: [...record.requests, request] })
    // 另一位成员可能在这次写盘期间结束了。时间退回去，界面就会把新轮次当作迟到的旧消息。
    if (record.updatedAt < updatedAt) record.updatedAt = updatedAt
    record.requests.push(request)
    record.rounds = rounds
    for (const { current, next } of plans) {
      // conversations 仍持有同一个成员对象。保留未选中的成员在这段时间收到的进展。
      if (current) Object.assign(current, next)
      else record.members.push(next)
      const live = liveOf(group, next)
      live.answer = null
      delete live.missingAnswerFor
    }
    for (const { current, next, turn } of plans) {
      const member = current ?? next
      if (closed || !isSameLease(lease, options.currentLease())) {
        settle(scope, group, member, liveOf(group, member), { state: 'interrupted', hasProgress: false })
      } else {
        beginTurn(scope, group, member, turn)
      }
    }
  }

  // ---- 写入项目 ----

  async function readVersion(scope: Scope, group: LiveGroup, ref: GroupChatVersionRef) {
    const { groupId } = group.record
    const versionRoot = scope.store.versionRoot(groupId, ref.providerId, ref.version)
    const [base, delta] = await Promise.all([readBaseIndex(scope.store.groupRoot(groupId)), readVersionDelta(versionRoot)])
    return { base, delta, files: applyDelta(base, delta), resolveSource: resolveVersionFile(scope.store.baseRoot(groupId), versionRoot, delta) }
  }

  /** 版本存好以后不会变，同一张不画第二次。几处同时要，等同一次。 */
  function findPicture(scope: Scope, group: LiveGroup, input: GroupChatPagePictureInput): Promise<GroupChatPagePicture | null> {
    const { groupId } = group.record
    const cacheId = [scope.key, groupId, input.providerId, input.version, input.device].join('/')
    const known = pictures.get(cacheId)
    if (known) return known.picture
    const stop = new AbortController()
    const picture = drawPicture(scope, group, input, stop.signal)
    pictures.set(cacheId, { groupId, stop, picture })
    picture.catch(() => { if (pictures.get(cacheId)?.picture === picture) pictures.delete(cacheId) })
    const [oldest] = pictures.keys()
    if (pictures.size > maximumPictures && oldest !== undefined) pictures.delete(oldest)
    return picture
  }

  async function drawPicture(scope: Scope, group: LiveGroup, { providerId, version, device }: GroupChatPagePictureInput, signal: AbortSignal): Promise<GroupChatPagePicture | null> {
    const { delta, files, resolveSource } = await readVersion(scope, group, { providerId, version })
    const [page] = listPreviewPages(files.keys(), delta.files.map((file) => file.path))
    if (page === undefined) return null
    const { bytes, mimeType, width, height } = await options.pictures.draw({
      page,
      device,
      signal,
      hasFile: (name) => files.has(name),
      resolveFile: createWebFileResolver(files),
      async readFile(name) {
        const file = files.get(name)
        if (!file) throw new GroupChatError('VERSION_NOT_FOUND')
        return readBoundedFile(resolveSource(file), maximumPageFileBytes, '网页文件')
      },
    })
    return { providerId, version, device, width, height, url: `data:${mimeType};base64,${bytes.toString('base64')}` }
  }

  function dropPictures(groupId?: string): void {
    for (const [cacheId, entry] of pictures) {
      if (groupId !== undefined && entry.groupId !== groupId) continue
      entry.stop.abort(new GroupChatError('CANCELLED'))
      pictures.delete(cacheId)
    }
  }

  async function chooseDestination(scope: Scope, group: LiveGroup, requested: GroupChatFolderInput | undefined): Promise<Destination> {
    const { record } = group
    // 原来的文件夹确实不在了，客户点头以后另建一个，不然做好的这一版永远拿不出来。
    if (requested?.kind === 'new' && await isHomeGone(scope, group)) return { kind: 'create' }
    if (record.folderId !== null) return { kind: 'folder', folderId: record.folderId }
    if (record.folderKind === 'new' || requested?.kind === 'new') return { kind: 'create' }
    // 「不使用文件夹」的群聊，放到哪里要客户说。
    if (requested?.kind !== 'project') throw new GroupChatError('INVALID_INPUT', '请选择保存位置')
    return { kind: 'folder', folderId: requested.folderId }
  }

  async function planFor(scope: Scope, group: LiveGroup, ref: GroupChatVersionRef, targetRoot: string): Promise<AdoptionPlan> {
    const member = findVersion(group, ref)
    const { base, files } = await readVersion(scope, group, ref)
    // 换过新文件夹的，那里没有原来的文件，要整份写。
    return planAdoption({ targetRoot, displayName: member.displayName, base: group.record.wholeVersions ? new Map() : base, version: files, ledger: group.record.ledger })
  }

  /** 文件夹还没建，里面自然什么都没有，这一版的文件全是新增。 */
  async function planForNewFolder(scope: Scope, group: LiveGroup, ref: GroupChatVersionRef): Promise<AdoptionPlan> {
    findVersion(group, ref)
    const { files } = await readVersion(scope, group, ref)
    return { writes: [...files.values()].map((file) => ({ path: file.path, file, before: null })), conflicts: [], deletions: [] }
  }

  async function openPreview(scope: Scope, group: LiveGroup, ref: GroupChatVersionRef, destination: Destination, lease: GroupChatLease): Promise<GroupChatAdoptionPreview> {
    const folder = destination.kind === 'folder' ? await resolveFolder(destination.folderId, scope.owner) : null
    const plan = folder ? await planFor(scope, group, ref, folder.path) : await planForNewFolder(scope, group, ref)
    // 读文件期间可能已经清过预览，同一个人重新登录也得重新确认。
    assertSameLogin(lease)
    const previewId = shortId()
    previews.set(previewId, { scopeKey: scope.key, groupId: group.record.groupId, ref, destination, fingerprint: planFingerprint(plan) })
    for (const stale of [...previews.keys()].slice(0, -previewLimit)) previews.delete(stale)
    return {
      previewId,
      groupId: group.record.groupId,
      providerId: ref.providerId,
      version: ref.version,
      folderName: folder?.name ?? group.record.folderName ?? group.record.title,
      added: plan.writes.filter((write) => write.before === null).map((write) => write.path),
      modified: plan.writes.filter((write) => write.before !== null).map((write) => write.path),
      conflicts: plan.conflicts.map(({ relativePath, reason, modifiedAt, copyName }) => ({ relativePath, reason, modifiedAt, copyName })),
      deletions: plan.deletions.map(({ relativePath, editedByCustomer }) => ({ relativePath, editedByCustomer })),
    }
  }

  async function writeVersion(scope: Scope, group: LiveGroup, preview: PendingAdoption, input: ReturnType<typeof parseAdoptInput>): Promise<void> {
    const { record } = group
    const { ref } = preview
    // 取被采用的那一版对应的问题，别家可能已经在答下一句了。旧版存档里轮次不明的不代停。
    const round = findVersion(group, ref).versions.find((item) => item.number === ref.version)?.round
    const peers = new WeakSet<AbortController>()
    for (const member of record.members) {
      if (!round || member.providerId === ref.providerId || member.round !== round) continue
      const { controller } = liveOf(group, member)
      if (controller) peers.add(controller)
    }
    // 要另存到新文件夹、原来的又确实不在了：那边欠着的退不了，先记到一旁，不能挡着客户把这一版拿出来。
    const moving = preview.destination.kind === 'create' && await isHomeGone(scope, group)
    if (!moving) await settlePending(scope, group)
    // 看过以后，另一次写入已经定下了文件夹。照旧的预览写会建出第二个，或者写到别处去。
    const decided = record.folderId
    const matches = decided === null || moving || (preview.destination.kind === 'folder' && preview.destination.folderId === decided)
    if (!matches) throw new GroupChatError('PREVIEW_EXPIRED')
    let target: { readonly folderId: string; readonly name: string; readonly path: string }
    if (preview.destination.kind === 'folder') {
      const { folderId } = preview.destination
      target = { folderId, ...await resolveFolder(folderId, scope.owner) }
    } else {
      // 先把旧账记好再建，旧账读不出来就到此为止，不会每点一次多出一个空文件夹。
      const earlier = moving ? await describeLeaving(scope, group) : null
      target = await folders.create(record.folderName ?? record.title, scope.owner)
      if (earlier) record.earlierFolders = [...record.earlierFolders ?? [], earlier]
      // 建好就记下：后面写入不成，再来一次还是写进这一个，不会越建越多。
      Object.assign(record, { folderKind: 'new', folderId: target.folderId, folderName: target.name })
      // 以前写进旧文件夹的不能拿来判断新文件夹里的文件。
      if (moving) {
        Object.assign(record, { adoptions: [], pendingAdoption: null, ledger: emptyLedger, wholeVersions: true })
        group.unrestored = []
      }
      await save(scope, group)
    }
    await folders.withExclusiveWrite(target.path, async () => {
      const plan = await planFor(scope, group, ref, target.path)
      // 刚建的文件夹里没有客户的东西，不用跟看过的那份比。
      if (preview.destination.kind === 'folder' && planFingerprint(plan) !== preview.fingerprint) throw new GroupChatError('PREVIEW_EXPIRED')
      const { resolveSource } = await readVersion(scope, group, ref)
      const adoption = { adoptionId: shortId(), providerId: ref.providerId, version: ref.version }
      record.pendingAdoption = { ...adoption, folder: { folderId: target.folderId, name: target.name } }
      await save(scope, group)
      try {
        const journal = await applyAdoption({
          adoptionId: adoption.adoptionId,
          adoptionRoot: scope.store.adoptionRoot(record.groupId, adoption.adoptionId),
          targetRoot: target.path,
          plan,
          decisions: { conflicts: input.conflictChoices, deletePaths: new Set(input.deletePaths) },
          ledger: record.ledger,
          resolveSource,
          onProgress: (fraction) => {
            group.writePercent = Math.round(fraction * 100)
            emitSoon(scope, group)
          },
        })
        record.adoptions.push(adoption)
        group.stopPeers = { adoptionId: adoption.adoptionId, turns: peers }
        record.ledger = journal.ledgerAfter
        Object.assign(record, { folderKind: 'project', folderId: target.folderId, folderName: target.name })
        group.folderMissing = false
        record.pendingAdoption = null
      } catch (error) {
        // 没退干净的留着这一笔，下次打开接着退。
        if (error instanceof UnrestoredError) {
          group.unrestored = error.files
          group.holdReason = 'busy'
        }
        else record.pendingAdoption = null
        throw error
      } finally {
        group.writePercent = null
        // 文件已经写好了，这一笔没记上也不能说成失败，下次打开照账本补。
        await save(scope, group).catch((error: unknown) => log('save', error))
      }
    })
  }

  /** 从决定删到删完要等好几次磁盘，这期间不接新的一轮。没删成再放开。 */
  async function reserveRemoval(group: LiveGroup, work: () => Promise<void>): Promise<void> {
    group.removing = true
    try {
      await work()
    } finally {
      group.removing = false
    }
  }

  /** 工具做完一轮不会退出，还占着自己的副本，Windows 上不放开就删不掉。 */
  async function closeConversations(scope: Scope, group: LiveGroup): Promise<void> {
    const lease = assertCurrent(scope)
    const closing = group.record.members.map(async (member) => {
      if (member.conversationId === null) return true
      return (await port.close(conversationInput(scope, group, member, member.conversationId, lease))).closed
    })
    const results = await Promise.all(closing.map((result) => result.catch((error: unknown) => {
      log('close', error)
      return false
    })))
    if (results.includes(false)) throw new GroupChatError('MEMBER_BUSY', '部分 AI 尚未退出，请稍后重试')
  }

  async function removeGroup(scope: Scope, group: LiveGroup): Promise<void> {
    const { groupId } = group.record
    dropPictures(groupId)
    await closeConversations(scope, group)
    await Promise.allSettled([...group.tasks])
    await group.saving
    await scope.store.remove(groupId)
    group.removed = true
    if (group.emitTimer !== null) clearTimeout(group.emitTimer)
    for (const member of group.record.members) if (member.conversationId !== null) conversations.delete(member.conversationId)
    for (const request of group.record.requests) scope.requests.delete(request.id)
    scope.groups.delete(groupId)
    if (currentKey() === scope.key) publish({ type: 'group-removed', groupId })
  }

  function runningMembers(): Array<{ scope: Scope; group: LiveGroup; member: StoredMember }> {
    return [...scopes.values()].flatMap((scope) => [...scope.groups.values()].flatMap((group) => group.record.members
      .filter((member) => busyStates.has(member.state))
      .map((member) => ({ scope, group, member }))))
  }

  function allGroups(): LiveGroup[] {
    return [...scopes.values()].flatMap((scope) => [...scope.groups.values()])
  }

  function dropEmitTimers(): void {
    for (const group of allGroups()) {
      if (group.emitTimer !== null) clearTimeout(group.emitTimer)
      // 不补成空，emitSoon 会以为还有一次没送，没退成以后出的字就再也不更新。
      group.emitTimer = null
    }
  }

  async function saveBeforeQuit(scope: Scope, group: LiveGroup, member: StoredMember): Promise<void> {
    const live = liveOf(group, member)
    await live.keeping
    if (busyStates.has(member.state) || group.removing || group.removed || live.answer === null) return
    // 正文可能已经写好了，只差版本或群聊记录。重启后只剩摘要、没找回原文的不算完成。
    if (member.resultUnsaved) return finishTurn(scope, group, member, live)
    if (!member.pendingAnswerDigest || !live.answerUnsaved) return
    await keepAnswer(scope, group, member, live)
    if (!live.answerUnsaved) {
      await save(scope, group).catch((error: unknown) => log('save', error))
      emit(scope, group)
    }
  }

  async function prepareToQuit(): Promise<void> {
    closed = true
    dropPictures()
    await Promise.all(runningMembers().map(({ scope, group, member }) => stopMember(scope, group, member)))
    for (const scope of scopes.values()) {
      await Promise.all([...scope.groups.values()].flatMap((group) =>
        group.record.members.map((member) => saveBeforeQuit(scope, group, member))))
    }
    await Promise.allSettled(allGroups().flatMap((group) => [group.exclusive, group.saving]))
    dropEmitTimers()
  }

  const unsubscribePort = port.subscribe(handleTurnEvent)

  return {
    getSnapshot: () => answer('snapshot', async () => {
      if (!options.currentLease()) return { lease: null, groups: [], unreadable: 0 }
      const scope = await openScope()
      // 硬盘可能刚拔掉或者插回来。不等它，查出变化会另外通知。
      for (const group of scope.groups.values()) void refreshFolder(scope, group)
      const groups = [...scope.groups.values()].map(viewGroup).sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : -1))
      return { lease: options.currentLease(), groups, unreadable: scope.unreadable }
    }),

    listMembers: () => answer('members', async () => {
      const lease = options.currentLease()
      if (!lease) throw new GroupChatError('UNAUTHENTICATED')
      return port.listMembers({ lease })
    }),

    inspectFolder: (value) => answer('inspect-folder', async () => {
      const { folderId } = parseInspectFolderInput(value)
      const lease = options.currentLease()
      if (!lease) throw new GroupChatError('UNAUTHENTICATED')
      const folder = await resolveFolder(folderId, lease)
      const scan = await scanFolder(folder.path)
      const cloud = scan.files.filter((file) => file.cloudOnly)
      return {
        folderId,
        name: folder.name,
        fileCount: scan.fileCount,
        totalBytes: scan.totalBytes,
        tooLarge: scan.tooLarge,
        secretFiles: scan.files.filter((file) => file.secret).map((file) => file.path),
        omitted: scan.omitted,
        cloudOnlyFiles: cloud.length,
        cloudOnlyBytes: cloud.reduce((sum, file) => sum + file.size, 0),
      }
    }),

    start: (value) => answer('start', async () => {
      const input = parseStartInput(value)
      const key = currentKey()
      if (!key) throw new GroupChatError('UNAUTHENTICATED')
      // 切走再回来，界面会给同一次发送另编一个号。原编号重发也要在读盘前认出来，
      // 否则等它读完，第一次可能恰好失败、已从 once 清走，又会发一次。
      const digest = digestOf(input)
      const pending = starting.get(key)
      if (pending) {
        if (pending.id !== input.clientRequestId) throw new GroupChatError('MEMBER_BUSY', '正在创建群聊，请稍后再试')
        if (pending.digest !== digest) throw new GroupChatError('INVALID_INPUT')
        return pending.result
      }
      const result = openScope().then(async (scope) => {
        assertOpen()
        return viewGroup(await once(scope, input.clientRequestId, digest, () => createGroup(scope, input, digest)))
      }).finally(() => starting.delete(key))
      starting.set(key, { id: input.clientRequestId, digest, result })
      return result
    }),

    cancelStart: (value) => answer('cancel-start', async () => {
      const { groupId } = parseGroupInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      const { members } = group.record
      await Promise.all(members.map((member) => stopMember(scope, group, member)))
      // 有一家已经发出去了，就不是没发生过，留着给客户看。
      if (members.some((member) => member.sent || busyStates.has(member.state))) return { removed: false }
      await reserveRemoval(group, () => exclusively(group, () => removeGroup(scope, group)))
      return { removed: true }
    }),

    followUp: (value) => answer('follow-up', async () => {
      const input = parseFollowUpInput(value)
      const scope = await openScope()
      assertOpen()
      // 换回旧版的确认只管这一次看到的样子。没收到回话再点一次时它已经变了，还得认得是同一句。
      const { replacePreviewIds: _confirmed, ...content } = input
      const digest = digestOf(content)
      const group = findGroup(scope, input.groupId)
      const lease = assertCurrent(scope)
      const accepted = await once(scope, input.clientRequestId, digest, () => continueGroup(scope, group, input, digest))
      assertSameLogin(lease)
      return viewGroup(accepted)
    }),

    resume: (value) => answer('resume', async () => {
      const input = parseResumeInput(value)
      const scope = await openScope()
      assertOpen()
      const digest = digestOf(input)
      const group = findGroup(scope, input.groupId)
      return viewGroup(await once(scope, input.clientRequestId, digest, async () => {
        const member = findMember(group, input.providerId)
        const lease = assertCurrent(scope)
        const live = liveOf(group, member)
        await live.keeping
        if (!member.resultUnsaved && !member.pendingAnswerDigest) await pickMembers(lease, [input.providerId])
        assertSameLogin(lease)
        assertOpen()
        findGroup(scope, input.groupId)
        assertIdle(group, [input.providerId])
        if (!member.pendingAnswerDigest && !['failed', 'stopped', 'interrupted'].includes(member.state)) throw new GroupChatError('MEMBER_BUSY')
        if (member.pendingAnswerDigest) {
          const previous = member.state
          member.state = 'running'
          try {
            await retryAnswer(scope, group, member, live)
          } finally {
            member.state = previous
            for (const waiter of [...live.waiters]) waiter()
            if (member.pendingAnswerDigest) emit(scope, group)
          }
          assertSameLogin(lease)
          assertOpen()
          if (!member.resultUnsaved) {
            // 只补存之前停下的片段。是否要继续问，等客户再点一次。
            group.record.requests.push({ id: input.clientRequestId, digest })
            void save(scope, group).catch((error: unknown) => log('save', error))
            emit(scope, group)
            return group
          }
        }
        group.record.requests.push({ id: input.clientRequestId, digest })
        if (member.resultUnsaved) {
          // 工具那边已经做完、钱也花过了，只是没存下来。把现成的再存一次就行。
          member.state = 'running'
          member.failure = null
          track(group, finishTurn(scope, group, member, live))
          emit(scope, group)
          return group
        }
        // 做过事的只接着做，不从头再来一遍、再扣一次钱。
        const unconfirmed = member.failure?.code === 'SEND_UNCONFIRMED'
        const repeats = unconfirmed || !member.hasProgress
        beginTurn(scope, group, member, {
          lease,
          // 重试的也可能是没送到的「继续」。发送方式变了，已经存好的前文仍要保留。
          appendAnswer: !repeats || member.appendAnswer,
          clientRequestId: input.clientRequestId,
          prompt: unconfirmed ? buildUnconfirmedPrompt(member.lastPrompt) : repeats ? member.lastPrompt : continuePrompt,
          attachments: repeats ? member.lastAttachments : [],
          references: member.lastReferences,
        })
        void save(scope, group).catch((error: unknown) => log('save', error))
        emit(scope, group)
        return group
      }))
    }),

    stop: (value) => answer('stop', async () => {
      const input = parseStopInput(value)
      const scope = await openScope()
      const group = findGroup(scope, input.groupId)
      const targets = (input.providerId === undefined ? group.record.members : [findMember(group, input.providerId)])
        .filter((member) => busyStates.has(member.state) && (input.afterAdoption === undefined || canStopPeer(group, member, input.afterAdoption)))
      const results = await Promise.all(targets.map((member) => stopMember(scope, group, member)))
      return {
        stopped: targets.filter((_member, index) => results[index]).map((member) => member.providerId),
        unconfirmed: targets.filter((_member, index) => !results[index]).map((member) => member.providerId),
        group: viewGroup(group),
      }
    }),

    respond: (value) => answer('respond', async () => {
      const { groupId, providerId, response } = parseRespondInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      const member = findMember(group, providerId)
      const live = liveOf(group, member)
      const pending = live.requests.find((request) => request.requestId === response.requestId)
      if (!pending || pending.kind !== response.kind || response.conversationId !== member.conversationId) throw new GroupChatError('REQUEST_EXPIRED')
      if (live.lease === null) throw new GroupChatError('REQUEST_EXPIRED')
      assertCurrent(scope)
      const { controller, activity, answer } = live
      await port.respond({ ...conversationInput(scope, group, member, response.conversationId, controlLease(live.lease)), response })
      live.requests = live.requests.filter((request) => request !== pending)
      if (member.state === 'awaiting' && live.requests.length === 0) member.state = 'running'
      // 回执可能晚于下一步，甚至晚于这一轮的结束。只有原地等答复时才替换上一条进度。
      if (response.kind === 'permission' && response.decision === 'deny' && live.listening && live.controller === controller
        && member.state === 'running' && live.activity === activity) {
        live.activity = live.answer === answer ? waitingAfterDenial : replying
      }
      emit(scope, group)
      return viewGroup(group)
    }),

    readAnswers: (value) => answer('read-answers', async () => {
      const { groupId } = parseGroupInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      const lease = assertCurrent(scope)
      await refreshFolder(scope, group)
      await Promise.all(group.record.members.map(async (member) => {
        const live = liveOf(group, member)
        const { conversationId, providerId, round = 1 } = member
        if (conversationId === null || live.answer !== null || member.pendingAnswerDigest || group.accepting?.includes(providerId) || busyStates.has(member.state)) return
        const kept = await findAnswer(scope, group, providerId, round)
        if (kept === undefined) return
        // 没存过的才去问工具：它只记得最近一次，没做完的那一轮问到的可能是上一轮的。
        const text = kept ?? (member.state !== 'ready' ? null : await port.readAnswer(conversationInput(scope, group, member, conversationId, lease)).catch((error: unknown) => {
          log('read-answer', error)
          return null
        }))
        if (busyStates.has(member.state) || group.accepting?.includes(providerId) || member.round !== round || live.answer !== null || text === null) return
        live.answer = text.slice(0, maximumAnswerLength)
        live.answerUnsaved = kept === null
        await keepAnswer(scope, group, member, live)
      }))
      return viewGroup(group)
    }),

    readRound: (value) => answer('read-round', async () => {
      const { groupId, round } = parseRoundInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      const asked = fillRounds(group.record).at(round - 1)
      if (!asked) throw new GroupChatError('INVALID_INPUT')
      const answers = await Promise.all(asked.members.map(async ({ providerId, end }) => {
        const kept = await findAnswer(scope, group, providerId, round)
        // 之前已停且没有出字，不用让客户反复读不存在的文件。读错或还欠补存的仍可重试。
        const member = group.record.members.find((candidate) => candidate.providerId === providerId && candidate.round === round)
        const state = end ?? (member?.hasProgress && !member.pendingAnswerDigest ? member.state : undefined)
        const empty = kept === null && (state === 'stopped' || state === 'failed' || state === 'interrupted')
        return { providerId, text: empty ? '' : kept ?? null }
      }))
      return { answers }
    }),

    selectVersion: (value) => answer('select-version', async () => {
      const input = parseVersionInput(value)
      const scope = await openScope()
      const group = findGroup(scope, input.groupId)
      const member = findVersion(group, input)
      assertIdle(group, [member.providerId])
      liveOf(group, member).replacePreviewId = shortId()
      member.currentVersion = input.version
      member.restoreVersion = member.workReady && member.workVersion === input.version ? null : input.version
      await save(scope, group)
      emit(scope, group)
      return viewGroup(group)
    }),

    describeVersion: (value) => answer('describe-version', async () => {
      const input = parseVersionInput(value)
      const scope = await openScope()
      const group = findGroup(scope, input.groupId)
      findVersion(group, input)
      const { base, delta, files } = await readVersion(scope, group, input)
      return {
        providerId: input.providerId,
        version: input.version,
        files: [
          ...delta.files.map((file) => ({ relativePath: file.path, change: base.has(file.path) ? 'modified' as const : 'added' as const, sizeBytes: file.size })),
          ...delta.deleted.map((name) => ({ relativePath: name, change: 'deleted' as const, sizeBytes: null })),
        ],
        pages: listPreviewPages(files.keys(), delta.files.map((file) => file.path)),
      }
    }),

    locate: (value) => answer('locate', async () => {
      const { groupId, relativePath, version, kept } = parseShowInFolderInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      if (relativePath !== undefined && version) {
        findVersion(group, version)
        const { files, resolveSource } = await readVersion(scope, group, version)
        const file = files.get(relativePath)
        if (!file) throw new GroupChatError('VERSION_NOT_FOUND', '未找到该文件')
        return { path: resolveSource(file), kind: 'file' }
      }
      if (relativePath !== undefined && kept) {
        const { lastUndo } = group
        if (!lastUndo?.kept.includes(relativePath)) throw new GroupChatError('FOLDER_UNAVAILABLE', '未找到该文件')
        const { path: folderPath } = await resolveFolder(lastUndo.folderId, scope.owner)
        // 原来的位置上换了别的文件夹，里面同名的不是客户要看的那个。
        if (['gone', 'other'].includes(await inspectTarget(lastUndo.journal))) throw new GroupChatError('FOLDER_UNAVAILABLE')
        return { path: resolveInside(folderPath, relativePath), kind: 'file' }
      }
      if (group.record.folderId === null) throw new GroupChatError('FOLDER_UNAVAILABLE', '该群聊尚未保存到文件夹')
      const folder = await resolveFolder(group.record.folderId, scope.owner)
      return relativePath === undefined ? { path: folder.path, kind: 'folder' } : { path: resolveInside(folder.path, relativePath), kind: 'file' }
    }),

    getPagePicture: (value) => answer('page-picture', async () => {
      const input = parsePagePictureInput(value)
      const scope = await openScope()
      const group = findGroup(scope, input.groupId)
      findVersion(group, input)
      const picture = await findPicture(scope, group, input)
      // 画的时候换了人，这一张是上一个人的。
      assertCurrent(scope)
      return picture
    }),

    previewAdoption: (value) => answer('preview-adoption', async () => {
      const input = parsePreviewAdoptionInput(value)
      const scope = await openScope()
      const lease = assertCurrent(scope)
      const group = findGroup(scope, input.groupId)
      // 先让界面知道文件夹还在不在：不在了，它下一次会来要新的文件夹。
      await refreshFolder(scope, group)
      const destination = await chooseDestination(scope, group, input.destination)
      return openPreview(scope, group, { providerId: input.providerId, version: input.version }, destination, lease)
    }),

    adopt: (value) => answer('adopt', async () => {
      const input = parseAdoptInput(value)
      const scope = await openScope()
      const preview = previews.get(input.previewId)
      // 一次确认只能用一回。
      previews.delete(input.previewId)
      if (!preview || preview.scopeKey !== scope.key) throw new GroupChatError('PREVIEW_EXPIRED')
      const group = findGroup(scope, preview.groupId)
      try {
        await exclusively(group, () => {
          findGroup(scope, preview.groupId)
          return writeVersion(scope, group, preview, input)
        })
      } catch (error) {
        await refreshFolder(scope, group)
        throw error
      } finally {
        // 没写成也要说：进度要收掉，没退回去的文件要让客户看见。
        emit(scope, group)
      }
      return viewGroup(group)
    }),

    previewUndo: (value) => answer('preview-undo', async () => {
      const { groupId } = parseGroupInput(value)
      const scope = await openScope()
      const lease = assertCurrent(scope)
      const group = findGroup(scope, groupId)
      return exclusively(group, async () => {
        findGroup(scope, groupId)
        delete group.undoPreview
        const { record } = group
        if (record.pendingAdoption || findNotice(group, false)) {
          throw new GroupChatError('ADOPTION_NOT_FOUND', '上次写入未完成，请先处理页面上方的提示')
        }
        const latest = record.adoptions.at(-1)
        if (!latest) throw new GroupChatError('ADOPTION_NOT_FOUND')
        const plan = await previewUndoAdoption(scope.store.adoptionRoot(groupId, latest.adoptionId))
        if (plan.journal.phase !== 'applied' || plan.journal.adoptionId !== latest.adoptionId) throw new GroupChatError('ADOPTION_NOT_FOUND')
        assertSameLogin(lease)
        const previewId = shortId()
        group.undoPreview = { previewId, lease, adoptionId: latest.adoptionId, fingerprint: digestOf(plan) }
        return { groupId, previewId, folderName: record.folderName ?? record.title, ...plan.files }
      })
    }),

    undoAdoption: (value) => answer('undo-adoption', async () => {
      const { groupId, previewId, earlierFolder, keepNoticeId, notice } = parseUndoInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      const { restored, removed, removedDirectories, changed, blocked } = await exclusively<RevertResult>(group, async () => {
        findGroup(scope, groupId)
        const { record } = group
        // 客户点的是他看到的那一条。连点两下时第二下到这里，情况已经换了，什么都不做，把最新的还给他看。
        const shown = findNotice(group, earlierFolder === true)
        if (keepNoticeId === undefined && (shown || notice) && (shown?.noticeId !== notice?.noticeId || shown?.reason !== notice?.reason)) return { restored: 0, changed: [], blocked: [] }
        if (keepNoticeId !== undefined) {
          await keepAsIs(scope, group, keepNoticeId)
          return { restored: 0, changed: [], blocked: [] }
        }
        // 横条只处理欠着没退干净的那一笔，不能顺手撤销更早的写入。
        if (earlierFolder || notice) {
          const source = await describeUndoSource(scope, group, earlierFolder === true)
          if (earlierFolder) return rememberKept(group, source, await restoreEarlier(scope, group))
          const reverted = await settlePending(scope, group, true)
          return reverted ? rememberKept(group, source, { ...reverted, blocked: [] }) : { restored: 0, changed: [], blocked: [] }
        }
        const preview = group.undoPreview
        if (!preview || preview.previewId !== previewId) throw new GroupChatError('PREVIEW_EXPIRED')
        delete group.undoPreview
        const latest = record.adoptions.at(-1)
        if (!latest || record.pendingAdoption || latest.adoptionId !== preview.adoptionId || !isSameLease(preview.lease, options.currentLease())) {
          throw new GroupChatError('PREVIEW_EXPIRED')
        }
        const adoptionRoot = scope.store.adoptionRoot(groupId, latest.adoptionId)
        const source = await describeUndoSource(scope, group, false)
        if (!source) throw new GroupChatError('ADOPTION_NOT_FOUND')
        // 同一项目也可能由另一个群聊写入。等到我们拿到文件夹之后再核对，不占着写锁等客户看清单。
        const result = await folders.withExclusiveWrite(source.journal.targetRoot, () => undoAdoption(adoptionRoot, (plan) => {
          assertSameLogin(preview.lease)
          if (plan.journal.targetRoot !== source.journal.targetRoot || digestOf(plan) !== preview.fingerprint) throw new GroupChatError('PREVIEW_EXPIRED')
        }))
        rememberKept(group, source, result)
        if (result.blocked.length > 0) {
          if (result.journal.phase === 'undoing') {
            group.unrestored = result.blocked
            group.holdReason = noteHold(group, latest.adoptionId, 'busy')
          } else requireUndoPreview(group, result.journal)
          return result
        }
        group.unrestored = []
        group.holdReason = null
        record.adoptions.pop()
        record.ledger = result.journal.ledgerBefore
        await save(scope, group).catch((error: unknown) => log('save', error))
        // 接着能撤销的可能在原来那个文件夹里。文件已经撤销好了，这一步没成不能说成撤销失败。
        await visitEarlier(scope, group).catch((error: unknown) => log('earlier-folder', error))
        return result
      }).finally(() => emit(scope, group))
      return { restored, removed, removedDirectories, kept: changed, blocked, group: viewGroup(group) }
    }),

    previewDeletion: (value) => answer('preview-deletion', async () => {
      const { groupId } = parseGroupInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      // 重开后恢复可能还在排队。等那一笔完成，再列出这次删除会失去的备份。
      const unrestoredFiles = await exclusively(group, () => listLoss(scope, group))
      group.lossShown = new Set(unrestoredFiles)
      const used = new Set([group.record, ...group.record.earlierFolders ?? []].flatMap(({ adoptions }) => adoptions).map((adoption) => `${adoption.providerId}/${adoption.version}`))
      return {
        groupId,
        totalBytes: await measureTree(scope.store.groupRoot(groupId)),
        unusedVersions: group.record.members.flatMap((member) => member.versions
          .filter((version) => !used.has(`${member.providerId}/${version.number}`))
          .map((version) => ({ providerId: member.providerId, version: version.number }))),
        unrestoredFiles,
      }
    }),

    deleteGroup: (value) => answer('delete-group', async () => {
      const { groupId } = parseGroupInput(value)
      const scope = await openScope()
      const group = findGroup(scope, groupId)
      await exclusively(group, async () => {
        findGroup(scope, groupId)
        if (group.accepting || group.record.members.some((member) => busyStates.has(member.state))) throw new GroupChatError('MEMBER_BUSY', '请先停止正在处理的 AI')
        await reserveRemoval(group, async () => {
          await settleBeforeRemoval(scope, group)
          await removeGroup(scope, group)
        })
      })
      return { groupId }
    }),

    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    stopAll: async () => {
      await Promise.all(runningMembers().map(({ scope, group, member }) => stopMember(scope, group, member)))
    },

    announceMissed: () => {
      for (const scope of scopes.values()) {
        if (scope.key !== currentKey()) continue
        for (const group of scope.groups.values()) if (group.missed) emit(scope, group)
      }
    },

    handleAccountChange: async () => {
      dropPictures()
      const key = currentKey()
      for (const [id, preview] of previews) if (preview.scopeKey !== key) previews.delete(id)
      for (const scope of scopes.values()) {
        for (const group of scope.groups.values()) {
          if (group.undoPreview && !isSameLease(group.undoPreview.lease, options.currentLease())) delete group.undoPreview
        }
      }
      await Promise.all(runningMembers().filter(({ scope }) => scope.key !== key)
        .map(({ scope, group, member }) => stopMember(scope, group, member)))
    },

    runningCount: () => runningMembers().length,

    // 更新和退出可能同时来，不能让两次补存同时改同一份版本目录。
    prepareToQuit: () => preparingQuit ??= prepareToQuit().finally(() => { preparingQuit = undefined }),

    quitAborted: () => {
      closed = false
      // 准备退出时对话那边先停，叫停一律不答；刚发出去、还没说收到的那一轮，停了也不会来说一声。
      // 所以那时没确认停下的现在再叫一次，不然一直写着正在停止。叫停不花钱，也不会重新发。
      for (const { scope, group, member } of runningMembers()) void stopMember(scope, group, member)
    },

    dispose: () => {
      closed = true
      dropEmitTimers()
      unsubscribePort()
      listeners.clear()
    },
  }
}
