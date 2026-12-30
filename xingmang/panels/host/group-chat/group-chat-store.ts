import type {
  GroupChatAdoptInput,
  GroupChatDomainService,
  GroupChatErrorCode,
  GroupChatFolderInput,
  GroupChatFolderInspection,
  GroupChatMemberOption,
  GroupChatUndoInput,
  GroupChatVersionFile,
  GroupChatVersionRef,
  GroupChatView,
} from '../../../core/group-chat-contract'
import type { ChatInteractiveResponseInput, ChatMessageAttachmentInput } from '../../../core/chat-contract'
import type { UiAccountLease, UiResult } from '../../../core/common'
import type { ComposerAttachment } from '../../pages/home/types'
import type { GroupChatDevice, GroupChatDialog, GroupChatDraft, GroupChatFollowUp, GroupChatFollowUpDraft, GroupChatPicture, GroupChatProject, GroupChatRoundTexts, UndoNotice } from '../../pages/group-chat/types'
import { listUnrestored, needsRoundRead, toUndoNotice, versionLabel } from '../../pages/group-chat/group-chat-state'
import type { ToastMessage } from '../../ui/Toast'
import type { DroppedFiles } from '../../ui/use-file-drop'
import type { UiDomainApi, UiDomainBaseErrorCode } from '../bridge'
import { dropAgainHint, folderDropHint, readDroppedFiles } from '../dropped-files'
import { createObservable, type Observable } from '../observable'
import { createStartDraftMemory, forgetStartDraft, restoreStartDraft, saveStartDraft, startRequestOf, toStartInput, type StartDraftMemory } from './start-draft'
import { createFollowUpMemory, editFollowUp, emptyFollowUp, forgetFollowUp, imageChips, restoreFollowUps, retryFollowUpSaves, sendFollowUp, uniqueImages, type FollowUpMemory } from './follow-up-drafts'

export { emptyFollowUp } from './follow-up-drafts'

/** 契约里的 `GROUP_CHAT_LIMITS.imageBytes`。这一层只能从契约引入类型，两个数由用例核对。 */
export const maximumImageBytes = 6 * 1024 ** 2
const maximumImages = 8

export type GroupChatDomain = UiDomainApi<GroupChatDomainService>
type GroupChatOutcome<TData> = UiResult<TData, GroupChatErrorCode | UiDomainBaseErrorCode>
type Destination = Exclude<GroupChatFolderInput, { kind: 'none' }>

/** 客户写了一半的。离开这一页、或者登录续了期，回来还在；换了人就不要了。 */
export interface GroupChatWork {
  readonly currentGroupId: string | null
  /** null 是还没动过。 */
  readonly draft: GroupChatDraft | null
  readonly followUps: Readonly<Record<string, GroupChatFollowUpDraft>>
}

interface PendingStart {
  /** 列表还没读完时已收到的群聊，旧列表里可能还没有它。 */
  accepted?: GroupChatView
  finish?: (group?: GroupChatView) => void
}

/** 跟着这一次登录走，切页时保留。 */
export interface GroupChatKeeper {
  readonly draftChanged?: () => void
  account: string | null
  work: GroupChatWork
  pendingStart: PendingStart | null
  followUp: FollowUpMemory
  startDraft: StartDraftMemory
  startError: string | null
  /** 加过的图片。界面只画名字，发送时按编号换回来。 */
  images: Map<string, ChatMessageAttachmentInput>
  /** 同一份内容没发成，再点一次用同一个编号，主进程就不会算成两次。 */
  requests: Map<string, { readonly content: string; readonly id: string }>
}

export interface GroupChatStoreState extends GroupChatWork {
  readonly phase: 'loading' | 'failed' | 'ready'
  readonly failure: string | undefined
  readonly members: readonly GroupChatMemberOption[]
  readonly groups: readonly GroupChatView[]
  readonly unreadable: number
  readonly projects: readonly GroupChatProject[]
  readonly inspection: GroupChatFolderInspection | null
  readonly dialog: GroupChatDialog | null
  readonly busy: boolean
  readonly starting: boolean
  readonly pictures: Readonly<Record<string, GroupChatPicture>>
  readonly files: Readonly<Record<string, readonly GroupChatVersionFile[]>>
  /** 前几轮的回复。 */
  readonly rounds: Readonly<Record<string, GroupChatRoundTexts>>
}

export interface GroupChatStoreOptions {
  readonly domain: GroupChatDomain
  readonly keeper: GroupChatKeeper
  notify(message: ToastMessage): void
  createId?(): string
}

export interface GroupChatStore extends Observable<GroupChatStoreState> {
  load(): Promise<void>
  dispose(): void
  openNew(): void
  openGroup(groupId: string): void
  changeDraft(change: Partial<GroupChatDraft>): void
  browseFolder(): Promise<void>
  addImages(groupId: string | null, source?: 'paste' | DroppedFiles): Promise<void>
  start(): Promise<void>
  cancelStart(groupId: string): Promise<void>
  changeFollowUp(groupId: string, change: Partial<GroupChatFollowUpDraft>): void
  followUp(groupId: string, input: GroupChatFollowUp): Promise<void>
  resume(groupId: string, providerId: string): Promise<void>
  stop(groupId: string, providerId?: string): Promise<void>
  respond(groupId: string, providerId: string, response: ChatInteractiveResponseInput): Promise<void>
  selectVersion(groupId: string, version: GroupChatVersionRef): Promise<void>
  previewAdoption(groupId: string, version: GroupChatVersionRef, destination?: Destination): Promise<void>
  /** 清单还没读出来就切到了这一家的别的版本：刚才点的采用不算了。 */
  dropAdoptionPreview(groupId: string, providerId: string): void
  browseDestination(groupId: string, version: GroupChatVersionRef): Promise<void>
  adopt(input: GroupChatAdoptInput): Promise<void>
  /** 菜单和通知只打开清单。有横条的重试只处理上次没完成的那一笔。 */
  undo(groupId: string, notice?: UndoNotice): Promise<void>
  confirmUndo(previewId: string): Promise<void>
  keepAsIs(groupId: string, noticeId: string): Promise<void>
  /** 撤销结果窗口里，留着没动的那个文件。 */
  showKept(groupId: string, relativePath: string): Promise<void>
  requestDelete(groupId: string): Promise<void>
  deleteGroup(groupId: string): Promise<void>
  closeDialog(): void
  show(groupId: string, relativePath?: string, version?: GroupChatVersionRef): Promise<void>
  /** 画的时候就能问：还没有就记下来，画完再去要。 */
  pictureOf(groupId: string, version: GroupChatVersionRef, device: GroupChatDevice): GroupChatPicture
  filesOf(groupId: string, version: GroupChatVersionRef): readonly GroupChatVersionFile[] | undefined
  answersOf(groupId: string, round: number, retry?: boolean): GroupChatRoundTexts | undefined
}

const emptyWork: GroupChatWork = { currentGroupId: null, draft: null, followUps: {} }
const loadingPicture: GroupChatPicture = { status: 'loading' }
// 每轮在主进程还要分别读各家的记录，长群聊不能一次把所有轮都交过去。
const maximumRoundReads = 4

export function createGroupChatKeeper(draftChanged?: () => void): GroupChatKeeper {
  return { account: null, work: emptyWork, pendingStart: null, followUp: createFollowUpMemory(draftChanged), startDraft: createStartDraftMemory(), startError: null, images: new Map(), requests: new Map(), draftChanged }
}

/** 默认勾上前两家能用的：一家算不上群聊，全勾上花得多。 */
export function createEmptyDraft(members: readonly GroupChatMemberOption[]): GroupChatDraft {
  return {
    text: '',
    providerIds: members.filter(({ available }) => available).slice(0, 2).map(({ providerId }) => providerId),
    folder: { kind: 'new' },
    attachments: [],
    includeSecretFiles: false,
    downloadCloudFiles: false,
  }
}

/** 事件和请求的结果谁先到都行，旧的不盖新的。最近更新的排前面，跟主进程一样。 */
export function placeGroup(groups: readonly GroupChatView[], next: GroupChatView): readonly GroupChatView[] {
  const known = groups.find(({ groupId }) => groupId === next.groupId)
  if (known && known.updatedAt > next.updatedAt) return groups
  return [next, ...groups.filter((group) => group !== known)].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

function accountOf(lease: UiAccountLease | null): string | null {
  return lease && `${lease.siteId}/${lease.userId}`
}

function versionKey(groupId: string, { providerId, version }: GroupChatVersionRef): string {
  return `${groupId}/${providerId}/${version}`
}

export function createGroupChatStore(options: GroupChatStoreOptions): GroupChatStore {
  const { domain, keeper, notify } = options
  const createId = options.createId ?? (() => crypto.randomUUID())
  const store = createObservable<GroupChatStoreState>({
    ...emptyWork,
    phase: 'loading',
    failure: undefined,
    members: [],
    groups: [],
    unreadable: 0,
    projects: [],
    inspection: null,
    dialog: null,
    busy: false,
    starting: false,
    pictures: {},
    files: {},
    rounds: {},
  })
  let disposed = false
  // “停下其他 AI”和“撤销”要靠这一页去做。离开群聊时连提示一起收走，不能留着按钮却什么也没做。
  const leaving = new AbortController()
  let loads = 0
  let inspections = 0
  /** 正在交出去的动作。同一件事没回来以前再点不算。 */
  const inFlight = new Set<string>()
  let blocking = 0
  /** 弹窗里那份预览要写到哪里。过期了重看一遍时还写那里。 */
  let previewDestination: Parameters<GroupChatStore['previewAdoption']>[2]
  /** 每个群聊最后点的是采用哪一版。清单还在读时又点了别的一版，要以后点的为准。 */
  const wantedPreviews = new Map<string, { readonly version: GroupChatVersionRef; readonly destination?: Destination }>()
  /** 这次打开以后要过的预览、文件清单和回复，一样只要一次。 */
  const asked = new Set<string>()
  let visit = 0
  const roundReads = new Map<number, { signature: string; pending: boolean }>()
  const queuedRounds = new Map<number, () => Promise<void>>()
  let readingRounds = 0
  /** 读列表的时候先到的事件和删除。 */
  const early: { groups: GroupChatView[]; removed: Set<string> } = { groups: [], removed: new Set() }

  function set(change: Partial<GroupChatStoreState> = {}): void {
    if (disposed) return
    store.setState((state) => {
      const next = { ...state, ...change }
      // 新建还在等回话时，可以照常看别的群聊。
      const starting = keeper.pendingStart !== null && next.currentGroupId === null
      const sending = next.currentGroupId === null ? keeper.followUp.pending.size > 0 : keeper.followUp.pending.has(next.currentGroupId)
      return { ...next, starting, busy: blocking > 0 || starting || sending }
    })
    const { currentGroupId, draft, followUps, phase } = store.getState()
    if (phase === 'ready') keeper.work = { currentGroupId, draft, followUps }
  }

  /** 失败、抛错、换了账号都在这里收口；没有结果就是什么都不用再做。 */
  async function ask<TData>(work: () => Promise<GroupChatOutcome<TData>>, fallback: string, onError?: (code: string) => boolean, current?: () => boolean): Promise<{ readonly data: TData } | undefined> {
    let outcome: GroupChatOutcome<TData> | undefined
    try {
      outcome = await work()
    } catch {
      // 抛出来的原文可能带路径或英文，不给客户看。
    }
    if (disposed || (current && !current()) || (!outcome && !fallback)) return undefined
    if (outcome?.ok) return { data: outcome.data }
    if (outcome?.error.code !== 'ACCOUNT_SWITCHED' && !(outcome && onError?.(outcome.error.code))) notify({ text: outcome?.error.customerMessage ?? fallback })
    return undefined
  }

  async function once(key: string, work: () => Promise<void>, blocksPage = true): Promise<void> {
    if (disposed || inFlight.has(key)) return
    inFlight.add(key)
    if (blocksPage) {
      blocking += 1
      set()
    }
    try {
      await work()
    } finally {
      inFlight.delete(key)
      if (blocksPage) {
        blocking -= 1
        set()
      }
    }
  }

  function requestIdFor(key: string, content: unknown): string {
    const text = JSON.stringify(content)
    const known = keeper.requests.get(key)
    if (known?.content === text) return known.id
    const id = createId()
    keeper.requests.set(key, { content: text, id })
    return id
  }

  function place(group: GroupChatView): void {
    set({ groups: placeGroup(store.getState().groups, group) })
    if (store.getState().currentGroupId === group.groupId) readMissingAnswers(group)
  }

  function remove(groupId: string): void {
    const { groups, currentGroupId, dialog } = store.getState()
    forgetFollowUp(keeper, groupId)
    if (currentGroupId === groupId) invalidateReads()
    const dialogGroup = dialog?.kind === 'undo' ? dialog.groupId : dialog?.preview.groupId
    set({
      groups: groups.filter((group) => group.groupId !== groupId),
      followUps: keeper.work.followUps,
      ...(currentGroupId === groupId ? { currentGroupId: null, rounds: {} } : {}),
      ...(dialogGroup === groupId ? { dialog: null } : {}),
    })
  }

  /** 重启以后回复先是空的，打开那个群聊再从工具自己的记录里读。读不到就写没读到，不反复读。 */
  function readMissingAnswers(group: GroupChatView, opened = false): void {
    const key = `answers/${group.groupId}`
    // 刚打开的一定问一次：顺带重查项目文件夹还在不在。
    if (asked.has(key) || !opened && !group.members.some(({ state, answer }) => state === 'ready' && answer === null)) return
    asked.add(key)
    const mine = visit
    void ask(() => domain.readAnswers({ groupId: group.groupId }), '', () => true).then((result) => {
      if (result && mine === visit && result.data.groupId === group.groupId) place(result.data)
    })
  }

  function invalidateReads(): void {
    visit += 1
    asked.clear()
    roundReads.clear()
    queuedRounds.clear()
  }

  function drainRounds(): void {
    for (const [round, read] of queuedRounds) {
      if (readingRounds >= maximumRoundReads) break
      queuedRounds.delete(round)
      readingRounds += 1
      void read().finally(() => {
        readingRounds -= 1
        drainRounds()
      })
    }
  }

  function roundSnapshot(groupId: string, round: number) {
    const { currentGroupId, phase, groups } = store.getState()
    if (disposed || phase !== 'ready' || currentGroupId !== groupId) return undefined
    const group = groups.find((item) => item.groupId === groupId)
    const turn = group?.rounds[round - 1]
    if (!group || !turn) return undefined
    // 留在旧轮、打开时还没读到的，和已经问了下一轮的，即使是同一家也得分开记。
    const sources = turn.members.flatMap(({ providerId }) => {
      const member = group.members.find((item) => item.providerId === providerId)
      if (!member || !needsRoundRead(group, member, round)) return []
      // 「继续」后又停下，轮号不变。旧的读取不能算作这次停下后读过。
      const latest = member.round === round
      return [{ providerId, latest, finishedAt: latest ? member.finishedAt : undefined }]
    })
    return { members: turn.members, settled: sources.map(({ providerId }) => providerId), signature: JSON.stringify(sources) }
  }

  function open(groupId: string | null): void {
    // 换一个群聊看，就把上一个的预览图放掉；没画出来的，回来时会再试一次。
    invalidateReads()
    set({ currentGroupId: groupId, pictures: {}, files: {}, rounds: {} })
    const group = store.getState().groups.find((item) => item.groupId === groupId)
    if (group) readMissingAnswers(group, true)
    if (groupId !== null) reportFollowUpError(groupId)
    if (groupId === null && keeper.startError) {
      notify({ text: keeper.startError })
      keeper.startError = null
    }
  }

  function finishStart(group?: GroupChatView): void {
    if (disposed || store.getState().phase !== 'ready') return
    const { groups, currentGroupId } = store.getState()
    if (group) {
      inspections += 1
      set({ groups: placeGroup(groups, group), draft: null, inspection: null })
    } else set()
    if (currentGroupId === null) open(group?.groupId ?? null)
  }

  async function readProjects(): Promise<void> {
    const result = await ask(() => domain.listFolders(), '项目列表读取失败')
    if (result) set({ projects: result.data.map(({ folderId, name }) => ({ id: folderId, name, icon: 'folder', background: '#dfe9f5' })) })
  }

  async function inspect(folderId: string): Promise<void> {
    const mine = inspections += 1
    set({ inspection: null })
    const result = await ask(() => domain.inspectFolder({ folderId }), '文件夹读取失败，请重新选择')
    if (result && mine === inspections) set({ inspection: result.data })
  }

  function keepDraft(draft: GroupChatDraft): void {
    const input = toStartInput(keeper, draft, store.getState().members)
    const { text, folder, attachments } = input
    const saved = { clientRequestId: startRequestOf(keeper, input, createId).id, text, providerIds: draft.providerIds, folder, attachments }
    void saveStartDraft(keeper, domain, saved, (failure) => { if (!disposed) notify({ text: failure }) })
  }

  function changeDraft(change: Partial<GroupChatDraft>): void {
    if (keeper.pendingStart) return
    const { draft, members } = store.getState()
    const current = draft ?? createEmptyDraft(members)
    // 换了文件夹，上一个文件夹里点过的同意不带过来。
    const consent = change.folder ? { includeSecretFiles: false, downloadCloudFiles: false } : {}
    const next = { ...current, ...consent, ...change }
    set({ draft: next })
    keepDraft(next)
    if (change.folder?.kind === 'project') void inspect(change.folder.folderId)
    else if (change.folder) {
      inspections += 1
      set({ inspection: null })
    }
  }

  function changeFollowUp(groupId: string, change: Partial<GroupChatFollowUpDraft>): void {
    if (disposed || keeper.followUp.page !== followUpPage || !store.getState().groups.some((group) => group.groupId === groupId)) return
    const draft = { ...keeper.work.followUps[groupId] ?? emptyFollowUp, ...change }
    editFollowUp(keeper, domain, createId, groupId, draft)
    set({ followUps: keeper.work.followUps })
  }

  function reportFollowUpError(groupId: string): void {
    const error = keeper.followUp.errors.get(groupId)
    if (!error) return
    keeper.followUp.errors.delete(groupId)
    notify({ text: error })
  }

  const followUpPage = {
    domain,
    refresh(groupId: string) {
      const { phase, groups, currentGroupId } = store.getState()
      if (disposed || phase !== 'ready' || keeper.followUp.page !== followUpPage) return
      const group = keeper.followUp.accepted.get(groupId)
      keeper.followUp.accepted.delete(groupId)
      set({ followUps: keeper.work.followUps, groups: group ? placeGroup(groups, group) : groups })
      if (group && currentGroupId === groupId) readMissingAnswers(group)
      if (currentGroupId === null || currentGroupId === groupId) reportFollowUpError(groupId)
    },
  }

  async function chooseFolder(): Promise<string | undefined> {
    const result = await ask(() => domain.chooseFolder(), '文件夹选择失败，请重试')
    if (!result?.data) return undefined
    void readProjects()
    return result.data.folderId
  }

  async function previewUndo(groupId: string): Promise<void> {
    const mine = visit
    const previous = store.getState().dialog
    // 菜单也能撤销没打开的群聊。按发起时的页面和弹窗核对，报错也要先核对。
    function currentGroup(): GroupChatView | undefined {
      const { groups, dialog } = store.getState()
      return mine === visit && dialog === previous ? groups.find((item) => item.groupId === groupId) : undefined
    }
    const result = await ask(() => domain.previewUndo({ groupId }), '撤销清单读取失败，请重试', undefined, () => !!currentGroup())
    const group = currentGroup()
    if (result && group) {
      set({ dialog: { kind: 'confirm-undo', title: group.title, preview: result.data } })
    }
  }

  async function applyUndo(groupId: string, choice: { previewId: string } | { notice: UndoNotice }): Promise<void> {
    const notice = 'notice' in choice ? choice.notice : undefined
    const earlierFolder = notice?.earlierFolder === true
    const input: GroupChatUndoInput = 'previewId' in choice
      ? { groupId, previewId: choice.previewId }
      : { groupId, ...(earlierFolder ? { earlierFolder } : {}), notice: { noticeId: choice.notice.noticeId, reason: choice.notice.reason } }
    let expired = false
    const result = await ask(() => domain.undoAdoption(input), notice ? '恢复失败，请重试' : '撤销失败，请重试', (code) => {
      expired = code === 'PREVIEW_EXPIRED'
      return false
    })
    if (!result) {
      const { dialog } = store.getState()
      if ('previewId' in choice && dialog?.kind === 'confirm-undo' && dialog.preview.previewId === choice.previewId) {
        set({ dialog: null })
        if (expired) await previewUndo(groupId)
      }
      return
    }
    const { restored, removed = 0, removedDirectories = 0, kept, blocked, group } = result.data
    place(group)
    const summary = removed || removedDirectories ? [
      restored > removed && `改回 ${restored - removed} 个文件`,
      removed > 0 && `删除 ${removed} 个文件`,
      removedDirectories > 0 && `清理 ${removedDirectories} 个空文件夹`,
    ].filter(Boolean).join('，') : undefined
    const clean = kept.length === 0 && blocked.length === 0
    const waiting = listUnrestored(group).find((item) => item.earlierFolder === earlierFolder)
    set({ dialog: clean ? null : { kind: 'undo', groupId, restored, summary, kept, blocked, ...(waiting ? { notice: toUndoNotice(waiting) } : {}) } })
    if (!clean) return
    if (summary) notify({ text: notice ? `已${summary}` : `已撤销，${summary}` })
    else if (restored > 0) notify({ text: notice ? `已将 ${restored} 个文件改回写入前的内容` : `已撤销，恢复了 ${restored} 个文件` })
    else if (!waiting) notify({ text: '没有需要改回的文件' })
    else if (!notice) notify({ text: '上次写入未完成，请先处理页面上方的提示' })
  }

  const api: GroupChatStore = {
    getState: store.getState,
    setState: store.setState,
    subscribe: store.subscribe,

    async load() {
      const mine = loads += 1
      invalidateReads()
      set({ phase: 'loading', failure: undefined, rounds: {} })
      early.groups = []
      early.removed.clear()
      let failure = '群聊读取失败，请重试'
      const read = async <TData>(work: () => Promise<GroupChatOutcome<TData>>): Promise<TData | undefined> => {
        try {
          const outcome = await work()
          if (outcome.ok) return outcome.data
          failure = outcome.error.customerMessage
        } catch {
          // 同上，原文不给客户看。
        }
        return undefined
      }
      const starting = keeper.pendingStart
      const [snapshot, members, saved, savedStart] = await Promise.all([
        read(() => domain.getSnapshot()),
        read(() => domain.listMembers()),
        domain.listFollowUpDrafts().catch(() => undefined),
        domain.readStartDraft().catch(() => undefined),
      ])
      if (disposed || mine !== loads) return
      if (!snapshot || !members) {
        set({ phase: 'failed', failure })
        return
      }
      const account = accountOf(snapshot.lease)
      if (keeper.account !== account) Object.assign(keeper, createGroupChatKeeper(keeper.draftChanged), { account })
      else if (starting?.accepted) early.groups.push(starting.accepted)
      if (keeper.pendingStart) keeper.pendingStart.finish = finishStart
      const groups = early.groups.reduce(placeGroup, snapshot.groups).filter(({ groupId }) => !early.removed.has(groupId))
      for (const groupId of early.removed) forgetFollowUp(keeper, groupId)
      const memory = keeper.followUp
      memory.page = followUpPage
      const accepted = [...memory.accepted.values()].filter((item) => groups.some(({ groupId }) => groupId === item.groupId))
      memory.accepted.clear()
      if (saved?.ok) restoreFollowUps(keeper, groups, saved.data)
      else if (saved?.error.code !== 'ACCOUNT_SWITCHED') notify({ text: '上次的追问草稿暂时读不出来，请重新打开群聊再试' })
      retryFollowUpSaves(memory, domain)
      // 在这一页写过新的，不拿上次的盖掉。
      if (!keeper.startDraft.loaded && keeper.work.draft === null) {
        if (savedStart?.ok) {
          keeper.startDraft.loaded = true
          if (savedStart.data) keeper.work = { ...keeper.work, draft: restoreStartDraft(keeper, members, savedStart.data) }
        } else if (savedStart?.error.code !== 'ACCOUNT_SWITCHED') notify({ text: '上次没发出去的内容暂时读不出来，请重新打开群聊再试' })
      } else if (keeper.startDraft.notSaved && keeper.startDraft.latest) {
        void saveStartDraft(keeper, domain, keeper.startDraft.latest, (failure) => { if (!disposed) notify({ text: failure }) })
      }
      const { currentGroupId, draft, followUps } = keeper.work
      set({ phase: 'ready', groups: accepted.reduce(placeGroup, groups), members, unreadable: snapshot.unreadable, draft, followUps, currentGroupId: groups.some(({ groupId }) => groupId === currentGroupId) ? currentGroupId : null })
      if (draft?.folder.kind === 'project') void inspect(draft.folder.folderId)
      open(store.getState().currentGroupId)
      await readProjects()
    },

    dispose() {
      disposed = true
      leaving.abort()
      invalidateReads()
      unsubscribe()
      if (keeper.pendingStart?.finish === finishStart) delete keeper.pendingStart.finish
      if (keeper.followUp.page === followUpPage) delete keeper.followUp.page
    },

    openNew: () => open(null),
    openGroup: open,
    changeDraft,
    changeFollowUp,
    closeDialog: () => set({ dialog: null }),

    browseFolder: () => once('choose-folder', async () => {
      const folderId = await chooseFolder()
      if (folderId) changeDraft({ folder: { kind: 'project', folderId } })
    }),

    // 拖放没有按钮可以变灰，不说一声客户会以为加上了。
    addImages: async (groupId, source) => typeof source === 'object' && !disposed && inFlight.has('choose-images') ? notify({ text: dropAgainHint }) : once('choose-images', async () => {
      const attachments = () => (groupId === null ? store.getState().draft?.attachments : store.getState().followUps[groupId]?.attachments) ?? []
      const dropped = typeof source === 'object' ? source : undefined
      if (dropped && dropped.folders > 0) notify({ text: folderDropHint })
      if (dropped && dropped.files.length === 0) return
      const files = dropped && await readDroppedFiles(dropped, maximumImages - attachments().length)
      // 读到一半换了账号，上一个人的图片不能交到这个人名下。
      if (disposed) return
      const result = await ask(() => domain.chooseImages({ attached: attachments().length, ...(files ? { files } : source === 'paste' ? { source } : {}) }), '图片添加失败，请重试')
      if (!result) return
      const { images: chosen, skippedReason } = result.data
      if (chosen.length === 0) {
        if (source === 'paste') notify({ text: '仅支持粘贴 PNG、JPG 和 WebP 图片' })
        return
      }
      // 同一张图的编号一样。再加一遍会占两个名额、发两次，移除时又一起没了。
      const images = uniqueImages(chosen, attachments())
      if (images.length === 0) {
        notify({ text: skippedReason ? `该图片已添加。${skippedReason}` : '该图片已添加' })
        return
      }
      const total = [...attachments().map(({ id }) => keeper.images.get(id)), ...images].reduce((sum, image) => sum + (image?.sizeBytes ?? 0), 0)
      if (total > maximumImageBytes) {
        notify({ text: `图片合计不能超过 ${maximumImageBytes / 1024 ** 2} MB，请减少图片` })
        return
      }
      for (const image of images) keeper.images.set(image.attachmentId, image)
      const added = imageChips(images)
      const next = { attachments: [...attachments(), ...added] }
      if (groupId === null) changeDraft(next)
      else changeFollowUp(groupId, next)
      if (skippedReason) notify({ text: skippedReason })
    }),

    start: () => once('start', async () => {
      const draft = store.getState().draft
      if (!draft || keeper.pendingStart || store.getState().busy) return
      const input = toStartInput(keeper, draft, store.getState().members)
      // 扫描大文件夹时页面可能已换过几次。回话先记在这一次登录下，再交给现在打开的页面。
      const sending: PendingStart = { finish: finishStart }
      keeper.pendingStart = sending
      set()
      let outcome: GroupChatOutcome<GroupChatView> | undefined
      const request = startRequestOf(keeper, input, createId)
      keeper.requests.set('start', request)
      try {
        outcome = await domain.start({ clientRequestId: request.id, ...input })
      } catch {
        // 抛出的原文可能带路径，不给客户看。
      }
      if (keeper.pendingStart !== sending) return
      keeper.pendingStart = null
      if (outcome?.ok) {
        forgetStartDraft(keeper)
        keeper.work = { ...keeper.work, draft: null, currentGroupId: keeper.work.currentGroupId ?? outcome.data.groupId }
        sending.accepted = outcome.data
      } else if (outcome?.error.code !== 'ACCOUNT_SWITCHED') {
        keeper.startError = outcome?.error.customerMessage ?? '发送失败，请重试'
      }
      sending.finish?.(sending.accepted)
    }, false),

    cancelStart: (groupId) => once(`cancel/${groupId}`, async () => {
      const group = store.getState().groups.find((item) => item.groupId === groupId)
      const result = await ask(() => domain.cancelStart({ groupId }), '取消失败，请重试')
      if (!result?.data.removed) return
      remove(groupId)
      // 撤掉的那句话放回输入框，不用再写一遍。图片只剩名字，要重新加。
      if (!group || store.getState().draft?.text) return
      const { kind, folderId } = group.folder
      // 文件夹一起放回去，不然直接再发，AI 会在空文件夹里白做一遍。
      changeDraft({
        text: group.requestText,
        providerIds: group.members.map(({ providerId }) => providerId),
        folder: kind === 'project' && folderId !== null ? { kind, folderId } : { kind: kind === 'none' ? 'none' : 'new' },
      })
    }, false),

    async followUp(groupId, input) {
      if (disposed || keeper.followUp.page !== followUpPage || !store.getState().groups.some((group) => group.groupId === groupId)) return
      await sendFollowUp(keeper, domain, createId, groupId, input)
    },

    resume: (groupId, providerId) => once(`resume/${groupId}/${providerId}`, async () => {
      const input = { groupId, providerId }
      const key = `resume/${groupId}/${providerId}`
      const result = await ask(async () => {
        const outcome = await domain.resume({ clientRequestId: requestIdFor(key, input), ...input })
        // 离开了这一页也要记下这次已经收到，不然以后再点「继续」会被当成同一次。
        if (outcome.ok) keeper.requests.delete(key)
        return outcome
      }, '未能继续，请重试')
      if (!result) return
      place(result.data)
    }),

    // 停止不受别的动作影响，随时能点。
    stop: (groupId, providerId) => once(`stop/${groupId}/${providerId ?? ''}`, async () => {
      const result = await ask(() => domain.stop({ groupId, ...(providerId === undefined ? {} : { providerId }) }), '停止失败，请重试')
      if (result) place(result.data.group)
    }, false),

    respond: (groupId, providerId, response) => once(`respond/${groupId}/${providerId}`, async () => {
      const result = await ask(() => domain.respond({ groupId, providerId, response }), '提交失败，请重试')
      if (result) place(result.data)
    }),

    selectVersion: (groupId, version) => {
      api.dropAdoptionPreview(groupId, version.providerId)
      return once(`select/${groupId}`, async () => {
        const result = await ask(() => domain.selectVersion({ groupId, ...version }), '切换失败，请重试')
        if (result) place(result.data)
      })
    },

    async previewAdoption(groupId, version, destination) {
      if (disposed) return
      const waiting = wantedPreviews.get(groupId)
      // 同一版连点几下只读一次。
      if (waiting && JSON.stringify(waiting) === JSON.stringify({ version, destination })) return
      wantedPreviews.set(groupId, { version, destination })
      await once(`preview/${groupId}`, async () => {
        for (let wanted = wantedPreviews.get(groupId); wanted && !disposed; wanted = wantedPreviews.get(groupId)) {
          const asking = wanted
          const result = await ask(
            () => domain.previewAdoption({ groupId, ...asking.version, ...(asking.destination ? { destination: asking.destination } : {}) }),
            '文件读取失败，请重试',
            () => wantedPreviews.get(groupId) !== asking,
          )
          // 读的时候又点了别的一版：这份清单不给看，接着读后点的那一版。
          if (wantedPreviews.get(groupId) !== asking) continue
          wantedPreviews.delete(groupId)
          if (!result) return
          previewDestination = asking.destination
          set({ dialog: { kind: 'adopt', preview: result.data } })
        }
      })
    },

    dropAdoptionPreview(groupId, providerId) {
      if (wantedPreviews.get(groupId)?.version.providerId === providerId) wantedPreviews.delete(groupId)
    },

    browseDestination: (groupId, version) => once('choose-folder', async () => {
      const folderId = await chooseFolder()
      if (folderId) await api.previewAdoption(groupId, version, { kind: 'project', folderId })
    }),

    adopt: (input) => once('adopt', async () => {
      const { dialog, members } = store.getState()
      if (dialog?.kind !== 'adopt' || dialog.preview.previewId !== input.previewId) return
      const { groupId, providerId, version, folderName } = dialog.preview
      let expired = false
      const result = await ask(() => domain.adopt(input), '写入失败，请重试', (code) => {
        expired = code === 'PREVIEW_EXPIRED'
        return false
      })
      if (!result) {
        // 确认以后文件又变了：客户答应的是旧的那份，要照新的再点一次头。
        const group = store.getState().groups.find((item) => item.groupId === groupId)
        if (expired && group && (previewDestination || group.folder.kind !== 'none')) await api.previewAdoption(groupId, { providerId, version }, previewDestination)
        // 没换上新的一份，旧的那份已经不算数，收掉。
        const shown = store.getState().dialog
        if (shown?.kind === 'adopt' && shown.preview.previewId === input.previewId) set({ dialog: null })
        return
      }
      place(result.data)
      set({ dialog: null })
      const name = members.find((member) => member.providerId === providerId)?.displayName ?? 'AI'
      const text = `已将 ${name} 的${versionLabel(result.data, { providerId, version })}保存到“${folderName}”`
      const afterAdoption = result.data.adoption?.stopOthersId
      const undo = () => void api.undo(groupId)
      if (afterAdoption) {
        notify({
          text, signal: leaving.signal, actionLabel: '停下其他 AI', secondaryAction: { label: '撤销', onAction: undo },
          onAction: () => void once(`stop-peers/${groupId}/${afterAdoption}`, async () => {
            const stopped = await ask(() => domain.stop({ groupId, afterAdoption }), '停止失败，请重试')
            if (!stopped) return
            place(stopped.data.group)
            if (stopped.data.unconfirmed.length) notify({ text: '还有 AI 未确认停止，请在对应卡片上再次停止' })
          }, false),
        })
      } else {
        notify({ text, signal: leaving.signal, actionLabel: '撤销', onAction: undo })
      }
      void readProjects()
    }),

    undo: (groupId, notice) => once('undo', () => notice ? applyUndo(groupId, { notice }) : previewUndo(groupId)),

    confirmUndo: (previewId) => once('undo', async () => {
      const { dialog } = store.getState()
      if (dialog?.kind !== 'confirm-undo' || dialog.preview.previewId !== previewId) return
      await applyUndo(dialog.preview.groupId, { previewId })
    }),

    keepAsIs: (groupId, keepNoticeId) => once('undo', async () => {
      const result = await ask(() => domain.undoAdoption({ groupId, keepNoticeId }), '保存失败，请重试')
      if (!result) return
      place(result.data.group)
      notify({ text: '已保留现状' })
    }),

    requestDelete: (groupId) => once(`delete/${groupId}`, async () => {
      const result = await ask(() => domain.previewDeletion({ groupId }), '群聊读取失败，请重试')
      const group = store.getState().groups.find((item) => item.groupId === groupId)
      if (result && group) set({ dialog: { kind: 'delete', title: group.title, preview: result.data } })
    }),

    deleteGroup: (groupId) => once(`delete/${groupId}`, async () => {
      const result = await ask(() => domain.deleteGroup({ groupId }), '删除失败，请重试')
      if (result) remove(groupId)
    }),

    show: (groupId, relativePath, version) => once('show', async () => {
      await ask(() => domain.showInFolder({ groupId, ...(relativePath === undefined ? {} : { relativePath }), ...(version ? { version } : {}) }), '文件夹打开失败，请重试')
    }, false),

    showKept: (groupId, relativePath) => once('show', async () => {
      await ask(() => domain.showInFolder({ groupId, relativePath, kept: true }), '文件夹打开失败，请重试')
    }, false),

    pictureOf(groupId, version, device) {
      const key = `${versionKey(groupId, version)}/${device}`
      if (!asked.has(key)) {
        asked.add(key)
        queueMicrotask(async () => {
          const result = await ask(() => domain.getPagePicture({ groupId, ...version, device }), '', () => true)
          if (store.getState().currentGroupId !== groupId) return
          const picture: GroupChatPicture = !result ? { status: 'failed' } : result.data ? { status: 'ready', url: result.data.url, width: result.data.width, height: result.data.height } : { status: 'none' }
          set({ pictures: { ...store.getState().pictures, [key]: picture } })
        })
      }
      return store.getState().pictures[key] ?? loadingPicture
    },

    filesOf(groupId, version) {
      const key = versionKey(groupId, version)
      const known = `files/${key}`
      if (!asked.has(known)) {
        asked.add(known)
        queueMicrotask(async () => {
          const result = await ask(() => domain.describeVersion({ groupId, ...version }), '文件清单读取失败，请重新打开该群聊')
          if (result && store.getState().currentGroupId === groupId) set({ files: { ...store.getState().files, [key]: result.data.files } })
        })
      }
      return store.getState().files[key]
    },

    answersOf(groupId, round, retry) {
      const snapshot = roundSnapshot(groupId, round)
      if (!snapshot || !snapshot.settled.length) return undefined
      const key = `${groupId}/${round}`
      const cached = store.getState().rounds[key]
      const known = roundReads.get(round)
      const { members, settled, signature } = snapshot
      if (known?.signature === signature && (known.pending || !retry || !settled.some((id) => cached?.[id] === null))) return cached

      // 又有一家问了下一句，它在这一轮的回复才定下来。排队时和读完都要核对，旧的不能盖住新的。
      const request = { signature, pending: true }
      roundReads.set(round, request)
      const current = () => roundReads.get(round) === request && roundSnapshot(groupId, round)?.signature === signature
      if (!queuedRounds.size) queueMicrotask(drainRounds)
      queuedRounds.set(round, async () => {
        if (!current()) return
        const result = await ask(() => domain.readRound({ groupId, round }), '', () => true)
        if (!current()) return
        const texts = Object.fromEntries(members.map(({ providerId }) => {
          const text = result?.data.answers.find((answer) => answer.providerId === providerId)?.text
          return [providerId, settled.includes(providerId) ? text ?? cached?.[providerId] ?? null : null]
        }))
        request.pending = false
        set({ rounds: { ...store.getState().rounds, [key]: texts } })
      })
      // 只有点了重试才让失败的那几条显示“正在读取”。有效的文字和确实为空的回复都保留。
      if (retry && cached) {
        const kept = Object.fromEntries(Object.entries(cached).filter(([, text]) => text !== null))
        set({ rounds: { ...store.getState().rounds, [key]: kept } })
      }
      return store.getState().rounds[key]
    },
  }

  const unsubscribe = domain.subscribe((event) => {
    if (disposed) return
    if (store.getState().phase !== 'ready') {
      if (event.type === 'group-updated') early.groups.push(event.group)
      else early.removed.add(event.groupId)
    } else if (event.type === 'group-updated') place(event.group)
    else remove(event.groupId)
  })

  return api
}
