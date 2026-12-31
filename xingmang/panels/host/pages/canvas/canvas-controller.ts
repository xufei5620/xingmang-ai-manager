import type {
  CanvasAssetPage, CanvasAssetQuery, CanvasAssetSummary, CanvasClassicProjectSummary, CanvasDomainEvent, CanvasGenerateVideoInput, CanvasGenerationOptions, CanvasOverview, CanvasProjectSnapshot, CanvasProjectSummary, CanvasTemplateSummary, CanvasTurn, CanvasTurnPlace,
} from '../../../../core/canvas-contract'
import type { UiResult } from '../../../../core/common'
import type { BoardClipboard, BoardGenerateRequest } from '../../../pages/canvas/board/CanvasBoard'
import { record, redo, undo } from '../../../pages/canvas/board/board-history'
import { boardFullText, isBlankPicture, maximumNodes, placeText, type NewPicture, type Point } from '../../../pages/canvas/board/board-model'
import { findProvider, maximumPrompt, settleGeneration } from '../../../pages/canvas/generation-options'
import type { CanvasSection, CropBox, EditRequest, EditTool, GenerationSelection, GenerationTask, KitItemId } from '../../../pages/canvas/types'
import type { ToastMessage } from '../../../ui/Toast'
import { describeRefusedPictures, describeUnreadablePicture, findPictureProblem } from '../../picked-picture'
import { createBoardSession, type BoardSession, type BoardSnapshot } from './board-session'
import {
  ask, besideContent, createBoardPainter, describeDuration, findOutput, latestKitOutputs, nameApart, putTurn, resolveChoice, resolveVideoShape, saveApartFirst, settleSelections, type CanvasApi, type CanvasSelections, type ClipOf, type KitPictures, type LocalVersion, type PictureSize, type PictureUrl,
} from './canvas-mapping'
import { createCanvasPictures } from './canvas-pictures'
import { captureFrame } from './capture-frame'
import { createPromptShelf, type PromptShelfState } from './prompt-shelf'

const pageSize = 60
const maximumReferences = 4
const maximumPictureBytes = 64 * 1024 * 1024
const keptSessions = 12

type TurnPlace = Exclude<CanvasTurnPlace, 'board'>
type PaidResult = Promise<UiResult<CanvasTurn, string>>
type RetryWarning = true | 'failed' | 'charged'
interface PaidTicket { readonly clientRequestId: string; readonly startNew?: true }

function pictureRetryWarning(output?: CanvasTurn['outputs'][number]): RetryWarning {
  if (output?.status !== 'failed') return true
  return output.charge === 'charged' ? 'charged' : 'failed'
}

export interface EditState {
  readonly rootId?: string
  readonly currentId?: string
  readonly tool: EditTool
  readonly local: readonly LocalVersion[]
  readonly cutout: { readonly running: boolean; readonly problem?: string }
  readonly cropping?: boolean
}

export interface UpscaleState {
  readonly assetId?: string
  /** `assetId` 这一张放大好的样子，宽高是做出来的，不是按倍数算的。 */
  readonly enlarged?: Pick<CanvasAssetSummary, 'assetId' | 'width' | 'height'>
  readonly running: boolean
  readonly problem?: string
}

interface PendingCreations {
  /** 草稿第一次存盘才有编号。用画板自己的 key，存好以后仍认得刚才那次点击。 */
  readonly duplicatingBoards: ReadonlySet<string>
  readonly savingTemplates: ReadonlySet<string>
  readonly usingTemplates: ReadonlySet<string>
}

export interface CanvasViewState extends PendingCreations {
  readonly section: CanvasSection
  readonly overview?: CanvasOverview
  /** 素材文件夹好好的、进来过一次。之后才坏的，手上正做着的那一页不收走。 */
  readonly entered: boolean
  /** 客户自己点开了选素材文件夹那一页，选好了就回到手上的画布。 */
  readonly choosingFolder: boolean
  /** 连开头都没读出来，整页只给一句话和重试。 */
  readonly problem?: string
  readonly online: boolean
  readonly projects: readonly CanvasProjectSummary[]
  readonly classic: readonly CanvasClassicProjectSummary[]
  /** 正在抄的那一张旧画布。 */
  readonly importingClassicId?: string
  readonly board?: BoardSnapshot
  /** 没存成的画布，眼前这一张也算。关掉软件就没了，要一直找得到。 */
  readonly unsaved: readonly BoardSnapshot[]
  readonly options: CanvasGenerationOptions
  /** 正在读有哪些型号。读完之前不能说“没有”。 */
  readonly readingOptions: boolean
  /** 没读成才要重试。账号确实没有可用型号的，不能叫客户反复查网络。 */
  readonly optionsFailure?: 'all' | 'video' | 'prepare'
  readonly selections: CanvasSelections
  /** 正在登记一次会扣费的生成，这时再点不算。 */
  readonly submitting: boolean
  /** 重做前先问客户。`failed` 还不知道扣没扣费，`charged` 已经通过用量明细核实。 */
  readonly unresolved: false | RetryWarning
  readonly turns: Readonly<Record<TurnPlace, readonly CanvasTurn[]>>
  readonly prompt: string
  readonly references: readonly CanvasAssetSummary[]
  readonly videoPrompt: string
  /** 正在截取、保存画面的那一段，存好以前不能再截。 */
  readonly grabbing?: string
  /** 首帧、尾帧，按顺序。 */
  readonly frames: readonly Pick<CanvasAssetSummary, 'assetId'>[]
  readonly assets: readonly CanvasAssetSummary[]
  readonly assetQuery?: CanvasAssetQuery
  readonly assetCapacity?: CanvasAssetPage['capacity']
  readonly readingAssets?: boolean
  readonly assetProblem?: string
  /** 后面还有，写着从哪一张接着读。 */
  readonly assetsCursor?: string
  readonly openAssetId?: string
  readonly edit: EditState
  readonly kit: KitPictures
  readonly upscale: UpscaleState
  readonly templates: readonly CanvasTemplateSummary[]
  readonly prompts: PromptShelfState
  readonly assistantOpen: boolean
  /** 从提示词库放上来的那一格，打开画布时就选中它。 */
  readonly arrivedNodeId?: string
}

export interface CanvasControllerOptions {
  notify(message: ToastMessage): void
  /** 只给测试换，那里没有真的播放器。 */
  capture?: typeof captureFrame
}

const noOptions: CanvasGenerationOptions = { image: [], video: [] }
/** 跟主进程单单没读到视频型号时写的是同一句。 */
const videoModelsNotRead = '没有读到能用的视频模型，请检查网络，再点一下左边的「生成视频」。'
const idleEdit: EditState = { tool: 'mask', local: [], cutout: { running: false } }

function idleCreations(): PendingCreations {
  return { duplicatingBoards: new Set(), savingTemplates: new Set(), usingTemplates: new Set() }
}

function startState(): CanvasViewState {
  return {
    ...idleCreations(),
    section: 'all', entered: false, choosingFolder: false, unsaved: [], online: typeof navigator === 'undefined' || navigator.onLine !== false, projects: [], classic: [], options: noOptions, readingOptions: false, selections: settleSelections(noOptions), submitting: false, unresolved: false,
    turns: { image: [], edit: [], kit: [], video: [] }, prompt: '', references: [], videoPrompt: '', frames: [], assets: [], edit: idleEdit, kit: {}, upscale: { running: false }, templates: [], prompts: { prompts: [], status: 'loading' }, assistantOpen: false,
  }
}

/** 素材文件夹用不了，没有地方放：没进来过的、要新画的、看列表的都先请客户选好。手上画着的不收走，不然没存上的就看不到了。 */
export function needsFolder({ overview, entered, choosingFolder, section, board }: CanvasViewState): boolean {
  if (!overview || overview.folderReady) return false
  return !entered || choosingFolder || section === 'all' || (section === 'board' && board?.history.present.nodes.length === 0)
}

/** 自动存盘不叫列表重读，封面跟着手上的内容走。 */
function withCover(projects: readonly CanvasProjectSummary[], { projectId, history }: BoardSnapshot): readonly CanvasProjectSummary[] {
  const coverAssetId = history.present.nodes.filter(({ kind, assetId, state }) => kind === 'image' && assetId !== undefined && state === undefined).at(-1)?.assetId
  if (!projects.some((project) => project.projectId === projectId && project.coverAssetId !== coverAssetId)) return projects
  return projects.map((project) => project.projectId === projectId ? { ...project, coverAssetId } : project)
}

function describeLeft(count: number): string | undefined {
  return count > 0 ? `画布放满了，还有 ${count} 张没有放上来，在「我的素材」里能找到。` : undefined
}

function isFull(board: BoardSession): boolean {
  return board.read().history.present.nodes.length >= maximumNodes
}

function only(assetId: string | undefined): string[] {
  return assetId === undefined ? [] : [assetId]
}

/** 收下挑好的图片。有几张没用上时，交回一句话告诉客户。 */
type AcceptPictures = (assets: readonly CanvasAssetSummary[]) => string | undefined | void

export type CanvasController = ReturnType<typeof createCanvasController>

/** 画布页面的数据和动作。界面只管画和点，真正的活全在主进程。 */
/** 隔这么久以内接着删的算同一回。提示条显示四秒多，留出停在上面看、再点下一张的工夫。 */
const removedTogetherMilliseconds = 10_000

export function createCanvasController({ notify, capture = captureFrame }: CanvasControllerOptions) {
  let state = startState()
  let api: CanvasApi | undefined
  let backgroundSaveApi: CanvasApi | undefined
  let session: BoardSession | undefined
  let opening = 0
  let readingBoard: { id: string; ready: Promise<BoardSession | undefined> } | undefined
  let pasteNotice: AbortController | undefined
  let historyNotice: AbortController | undefined
  const importing = new Map<BoardSession, number>()
  let assetReads = 0
  /** 客户点了「重新生成」才走的那一次。 */
  let payAgain: (() => void) | undefined
  /** 同时只能交一笔。保存编号到主进程接手之间，查不到这次重试不代表它没发出去。 */
  let registeringTurn: string | undefined
  const sessions = new Map<string, BoardSession>()
  /** 放了东西、一次都没存成的新画布，还没有编号，进不了上面那一份。 */
  const drafts = new Set<BoardSession>()
  const listeners = new Set<() => void>()
  /** 换画布时画板整个重来，复制的那几格放在这里才能贴到另一张上。换了账号这一份也跟着没了。 */
  const clipboard: BoardClipboard = { current: null }
  /** 接连删掉的几张素材一起撤销，较早一批的按钮仍然只管那一批。 */
  let removedAssets: { readonly ids: readonly string[]; readonly at: number; readonly actionGroup: symbol } | undefined
  let connectionLifetime: AbortController | undefined
  let optionRead: { reconnected: boolean } | undefined
  let openedPictureTools = false
  /** 改图没成要重做时，涂的位置只有这里还记着。 */
  const editRequests = new Map<string, { readonly assetId: string; readonly request: EditRequest }>()

  function set(change: Partial<CanvasViewState>): void {
    // 切到别的画布或离开当前页，之前点开的画布就作废。回到原页也不能让它接走粘贴。
    if (change.section !== undefined && (change.section !== state.section || change.section === 'board')) {
      endOpening(change.section === 'board' ? change.board?.projectId : undefined)
    }
    state = { ...state, ...change }
    for (const listener of listeners) listener()
  }

  function requireApi(): CanvasApi {
    if (!api) throw new Error('画布接口还没有接上')
    return api
  }

  function refuse(error: { readonly code: string; readonly customerMessage: string }): void {
    // 自己关掉选文件的窗口，不用提示。
    if (error.code !== 'CANCELLED') notify({ text: error.customerMessage })
  }

  const pictures = createCanvasPictures(async (assetId, size) => {
    const result = await ask(() => requireApi().getAssetImage({ assetId, size }))
    if (result.ok) return result.data
    const { code, customerMessage } = result.error
    const problem = code === 'PICTURE_ELSEWHERE' || code === 'FOLDER_NOT_READY' ? 'elsewhere' : code === 'NOT_FOUND' ? 'missing' : undefined
    return { code, problem, customerMessage }
  }, () => set({}))
  const picture: PictureUrl = (assetId, size = 'thumbnail') => pictures.get(assetId, size)?.dataUrl
  const clip: ClipOf = (assetId) => pictures.get(assetId, 'thumbnail')?.video

  // ---- 读 ----

  /** 接口换了一份（续期、换账号）以后才回来的，不写进去。 */
  async function load<T>(work: (current: CanvasApi) => Promise<UiResult<T, string>>, accept: (data: T) => void, quiet = false): Promise<boolean> {
    const current = api
    if (!current) return false
    const result = await ask(() => work(current))
    if (current !== api) return false
    if (result.ok) accept(result.data)
    else {
      if (result.error.code === 'FOLDER_NOT_READY') folderLost()
      if (!quiet) refuse(result.error)
    }
    return result.ok
  }

  /** 播放、截帧和添加到画布都等同一份封面。暂时没读到的，点的时候再取一次。 */
  async function readClip(assetId: string) {
    const signal = connectionLifetime?.signal
    if (!signal || signal.aborted) return
    const image = await pictures.load(assetId, 'thumbnail')
    if (signal.aborted) return
    if (image?.video?.mediaUrl) return image
    const code = pictures.code(assetId, 'thumbnail')
    if (code === 'FOLDER_NOT_READY') folderLost()
    const text = code === 'PICTURE_ELSEWHERE'
      ? '视频在原来的素材文件夹里，接上那块硬盘后再试。'
      : pictures.message(assetId, 'thumbnail') || '这段视频暂时打不开，请稍后再试。'
    if (code !== 'CANCELLED') notify({ text })
  }

  async function findClip(assetId: string | undefined): Promise<string | undefined> {
    return assetId === undefined ? undefined : (await readClip(assetId))?.video?.mediaUrl
  }

  function folderLost(): void {
    if (state.overview?.folderReady) set({ overview: { ...state.overview, folderReady: false } })
  }

  const loadProjects = () => load((current) => current.listProjects(), (projects) => set({ projects }))
  const loadClassic = async () => state.overview?.features.classicImport === true && load((current) => current.listClassicProjects(), (classic) => set({ classic }), true)
  const loadTemplates = () => load((current) => current.listTemplates(), (templates) => set({ templates }))

  function receiveOptions(options: CanvasGenerationOptions): void {
    set({
      options, readingOptions: optionRead !== undefined,
      optionsFailure: options.imageGroupsIncomplete ? 'all' : options.videoGroupsIncomplete ? 'video' : undefined,
      selections: settleSelections(options, state.selections),
    })
  }

  async function loadOptions(request?: { readonly prepareForGeneration: true }): Promise<void> {
    const current = api
    const { overview } = state
    if (!current || connectionLifetime?.signal.aborted || optionRead || !overview?.folderReady || !(overview.features.image || overview.features.video)) return
    const pending = { reconnected: false }
    optionRead = pending
    set({ readingOptions: true })
    const result = await ask(() => request ? current.getGenerationOptions(request) : current.getGenerationOptions())
    if (optionRead !== pending) return
    optionRead = undefined
    if (!result.ok && result.error.code === 'FOLDER_NOT_READY') folderLost()
    if (!state.overview?.folderReady) return set({ readingOptions: false })
    if (result.ok) {
      receiveOptions(result.data)
    } else if (result.error.code === 'MODEL_UNAVAILABLE') {
      // 历史账号还没有可用的绘图密钥。联网和「重新读取」都不能替客户点「生成」。
      set({ readingOptions: false, optionsFailure: 'prepare' })
    } else {
      // 断网时连图片的型号都没读到，主进程来不及单说视频。上回读到过的仍留着。
      const { options } = state
      const missingVideo = overview.features.video && !options.video.length && !options.videoUnavailable
      set({ options: missingVideo ? { ...options, videoUnavailable: videoModelsNotRead, videoGroupsIncomplete: true } : options, readingOptions: false, optionsFailure: 'all' })
    }
    // 主进程会合并同时在读的请求。断网那次还没回来就连上了，等它确实失败再补读一次。
    if (pending.reconnected && shouldRecoverOptions()) await loadOptions()
  }

  /** 自动补读只管上次没读成的。需要客户点「生成」准备的，仍等客户自己点。 */
  function shouldRecoverOptions(section?: 'image' | 'video'): boolean {
    return state.online && (state.optionsFailure === 'all' || (section !== 'image' && state.optionsFailure === 'video'))
  }

  function retryOptions(): void {
    if (state.optionsFailure) void loadOptions()
  }

  function prepareOptions(): void {
    if (state.online && state.optionsFailure === 'prepare') void loadOptions({ prepareForGeneration: true })
  }

  function setOnline(online: boolean): void {
    if (state.online === online) return
    set({ online })
    if (!online) return
    if (optionRead) optionRead.reconnected = true
    else if (shouldRecoverOptions()) void loadOptions()
  }

  async function loadTurns(place: TurnPlace, fresh = false): Promise<void> {
    // 重新对一遍时，手上原来那些可能漏了结果，用读回来的；开始读以后才变的不算。
    const before = fresh ? state.turns[place] : []
    await load((current) => current.listTurns({ place }), (loaded) => {
      // 读的这会儿到的事件更新，不能被读回来的旧样子盖掉。
      const turns = state.turns[place].filter((turn) => {
        if (!before.includes(turn)) return true
        // 换盘时新目录可能还没有这轮。主进程手里的改图仍可补存，不能把入口一起清掉。
        return place === 'edit' && turn.outputs.some(({ status }) => status === 'unsaved' || status === 'unconfirmed')
          && !loaded.some(({ turnId }) => turnId === turn.turnId)
      }).reduce(putTurn, loaded as readonly CanvasTurn[])
      set({ turns: { ...state.turns, [place]: turns } })
      if (place === 'kit' && !state.kit.productId) {
        const [productId, styleId] = turns.at(-1)?.referenceAssetIds ?? []
        if (productId) set({ kit: { productId, styleId } })
      }
    })
  }

  /** 搜索从头读，滚动只接下一页。清单有变动时，已翻到的那几页一起更新。 */
  async function loadAssets(more = false): Promise<void> {
    const current = api
    if (!current || (more && (!state.assetsCursor || state.readingAssets))) return
    const ticket = assetReads += 1
    const { kind, search } = state.assetQuery ?? {}
    const query = { ...(kind && { kind }), ...(search?.trim() && { search: search.trim() }) }
    const wanted = state.assets.length + (more ? 1 : 0)
    const assets = more ? [...state.assets] : []
    let cursor = more ? state.assetsCursor : undefined
    let capacity: CanvasAssetPage['capacity']
    set({ readingAssets: true, assetProblem: undefined })
    do {
      // 已经翻了很多页时按接口允许的最大批量补读，避免每 60 条反复解析整份清单。
      const limit = Math.min(200, Math.max(pageSize, wanted - assets.length))
      const result = await ask(() => current.listAssets({ ...query, limit, ...(cursor && { cursor }) }))
      if (ticket !== assetReads || current !== api) return
      if (!result.ok) {
        if (result.error.code === 'FOLDER_NOT_READY') folderLost()
        return set({ readingAssets: false, assetProblem: result.error.customerMessage })
      }
      assets.push(...result.data.assets)
      cursor = result.data.nextCursor
      capacity = result.data.capacity
    } while (cursor !== undefined && assets.length < wanted)
    set({ assets, assetsCursor: cursor, assetCapacity: capacity, readingAssets: false })
  }

  function searchAssets(assetQuery: CanvasAssetQuery): Promise<void> {
    set({ assetQuery, assets: [], assetsCursor: undefined, openAssetId: undefined })
    return loadAssets()
  }

  async function start(fresh: boolean): Promise<void> {
    const signal = connectionLifetime?.signal
    if (!signal || signal.aborted) return
    const result = await ask(() => requireApi().getOverview())
    if (signal.aborted) return
    if (!result.ok) return set({ problem: result.error.customerMessage })
    const { folderReady } = result.data
    set({ overview: result.data, entered: state.entered || folderReady, choosingFolder: state.choosingFolder && !folderReady, problem: undefined })
    // 文件夹还用不了，列表、型号读了也是报错，请客户先选好。
    if (!folderReady) return
    // 开着的这些不一定在现在这个文件夹里：不对一遍，画面还在、关掉就没了。型号要问服务器，不等它；
    // 对的时候可能另存出一张，列表等对完再读。
    const checked = Promise.all(fresh ? [...openBoards()].map((board) => board.recheck()) : [])
    await Promise.all([checked.then(loadProjects), loadClassic(), loadOptions()])
    if (signal.aborted) return
    if (state.prompts.status === undefined) void promptShelf.load()
    if (fresh) {
      if (state.section === 'assets' || state.section === 'upscale') void loadAssets()
      await refreshTurns()
    }
  }

  /** 素材文件夹换了、好了、坏了，整个重新对一遍。能用了就把没存的存上，刚才没读到的补回来。 */
  async function checkFolder(): Promise<void> {
    if (!state.overview) return
    pictures.retryMissing()
    await start(true)
  }

  /** 一次都没存成过的还不在 `sessions` 里，要存的时候不能漏了它们。 */
  function openBoards(): ReadonlySet<BoardSession> {
    return new Set([...sessions.values(), ...drafts, ...(session ? [session] : [])])
  }

  function listUnsaved(): readonly BoardSnapshot[] {
    const unsaved = [...openBoards()].filter((board) => board.isUnsaved() && (board.read().saveProblem !== undefined || (drafts.has(board) && board !== session))).map((board) => board.read())
    return unsaved.length === state.unsaved.length && unsaved.every((board, index) => board === state.unsaved[index]) ? state.unsaved : unsaved
  }

  /**
   * 记录没读出来（文件正被别的程序占着）：手上没有记录的那几格等不到结果，不能一直转圈，按没查清算，
   * 客户点「查询结果」再读一次。接口换了一份的不算，换好以后会重新读。
   */
  async function refreshBoardTurns(projectId: string, board: BoardSession, quiet = true): Promise<boolean> {
    const before = board.turns()
    const checked = board.pendingTurns().filter(({ turnId }) => turnId !== registeringTurn)
    const asked = api
    const read = await load((current) => current.listTurns({ place: 'board', projectId }), (turns) => {
      board.applyTurns(turns, before, board.read().projectId === projectId ? checked : [])
    }, quiet)
    if (!read && asked === api) board.applyTurns([], [])
    return read
  }

  /** 接口断过一次，中间的事件收不到，打开着的都重新对一遍。 */
  async function refreshTurns(): Promise<void> {
    await Promise.all([
      ...(['image', 'edit', 'kit', 'video'] as const).filter((place) => state.turns[place].length > 0).map((place) => loadTurns(place, true)),
      ...[...sessions].map(([projectId, board]) => refreshBoardTurns(projectId, board)),
    ])
    for (const board of openBoards()) await board.flush()
  }

  // ---- 会扣费的 ----

  /**
   * 点一下只发一次：登记回来之前再点不算。上一次还没查清时不自己重发，弹窗问过客户才再发。
   * 每次真的要发都新取一个编号；接口没回应时不知道发没发，只叫客户先看结果。
   */
  async function pay(run: (current: CanvasApi, ticket: PaidTicket) => PaidResult, accept: (turn: CanvasTurn) => void, startNew = false, earlier: RetryWarning | (() => RetryWarning) = true): Promise<void> {
    if (state.submitting || !api) return
    set({ submitting: true })
    const current = api
    const result = await ask(() => run(current, { clientRequestId: crypto.randomUUID(), ...(startNew ? { startNew: true as const } : {}) }))
    try {
      if (result.ok) return accept(result.data)
      if (result.error.code === 'PREVIOUS_UNRESOLVED') {
        payAgain = () => { if (api === current) void pay(run, accept, true, earlier) }
        return set({ unresolved: typeof earlier === 'function' ? earlier() : earlier })
      }
      if (result.error.code === 'NO_ANSWER') {
        notify({ text: '没有得到回应，可能已经提交。请先看看有没有做出来，不要马上重做。' })
        return await refreshTurns()
      }
      // 型号缓存可能刚过期，主进程在下单前才发现缺组。只让客户重读，绝不重放刚才的生成。
      if (result.error.code === 'IMAGE_GROUP_UNREAD' || result.error.code === 'VIDEO_GROUP_UNREAD') {
        if (api !== current) return
        return receiveOptions(result.error.code === 'IMAGE_GROUP_UNREAD'
          ? { ...state.options, image: [], imageGroupsIncomplete: true }
          : { ...state.options, video: [], videoGroupsIncomplete: true, videoUnavailable: result.error.customerMessage })
      }
      refuse(result.error)
    } finally {
      // 先把受理结果交回画布再允许释放，切页时不能在这两步之间丢掉这一张。
      set({ submitting: false })
    }
  }

  /** 客户在弹窗里选好了。选「先不生成」、关掉弹窗都不发。 */
  function answerUnresolved(startNew: boolean): void {
    const again = payAgain
    payAgain = undefined
    set({ unresolved: false })
    if (startNew) again?.()
  }

  function choose(task: GenerationTask) {
    const choice = resolveChoice(task === 'video' ? state.options.video : state.options.image, task, state.selections[task])
    if (!choice) notify({ text: '现在没有能用的模型，请稍后再试。' })
    return choice
  }

  function acceptTurn(place: TurnPlace) {
    return (turn: CanvasTurn) => {
      // 出图可能比这句回话先到，先到的更新。
      if (!state.turns[place].some(({ turnId }) => turnId === turn.turnId)) set({ turns: { ...state.turns, [place]: putTurn(state.turns[place], turn) } })
    }
  }

  // 同一段描述可以发很多次。只认主进程登记的点击编号，事件先到或丢了回话也能对上。
  const retryTargets = new Map<string, string>()
  function trackRetry(outputId: string | undefined, run: (current: CanvasApi, ticket: PaidTicket) => PaidResult) {
    return async (current: CanvasApi, ticket: PaidTicket): PaidResult => {
      if (outputId) retryTargets.set(ticket.clientRequestId, outputId)
      const result = await run(current, ticket)
      if (!result.ok && result.error.code !== 'NO_ANSWER') retryTargets.delete(ticket.clientRequestId)
      return result
    }
  }

  /** 照着原来那一轮再做，型号、比例、参考图都不变。 */
  function repeat(turn: CanvasTurn, count: number, retryOutputId: string | undefined) {
    return (current: CanvasApi, ticket: PaidTicket): PaidResult => current.generateImages({
      ...ticket, prompt: turn.prompt, modelId: turn.modelId, count, referenceAssetIds: turn.referenceAssetIds,
      ...(turn.projectId ? { projectId: turn.projectId } : {}), ...(turn.ratio ? { ratio: turn.ratio } : {}), ...(turn.resolution ? { resolution: turn.resolution } : {}), ...(retryOutputId ? { retryOutputId } : {}),
    })
  }

  // ---- 画布 ----

  function clearPasteNotice(): void {
    pasteNotice?.abort()
    pasteNotice = undefined
  }

  function clearHistoryNotice(): void {
    historyNotice?.abort()
    historyNotice = undefined
  }

  function endOpening(arrivedId?: string): void {
    opening += 1
    // 只有刚才没贴上的那张如约打开时，排在「已删除」后面的提示才仍有用。
    if (!readingBoard || readingBoard.id !== arrivedId) clearPasteNotice()
    readingBoard = undefined
    clearHistoryNotice()
  }

  /** 换画布只听客户最后那一下：之后又打开了别的、去了别的页面，前面没读完的读完也不抢过来。 */
  function claimOpening(): () => boolean {
    endOpening()
    const ticket = opening
    return () => ticket === opening
  }

  function openSession(next: BoardSession, arrivedNodeId?: string): void {
    session = next
    set({ section: 'board', board: next.read(), choosingFolder: false, unsaved: listUnsaved(), arrivedNodeId })
  }

  /** 好几张都没存成时，左栏里要分得出是哪一张。 */
  function nameDraft(): string {
    const taken = new Set([...openBoards()].filter((board) => !board.isEmpty()).map((board) => board.read().name))
    for (let index = 1; ; index += 1) {
      const name = index === 1 ? '新画布' : `新画布 ${index}`
      if (!taken.has(name)) return name
    }
  }

  function createSession(opened?: CanvasProjectSnapshot): BoardSession {
    const created: BoardSession = createBoardSession({
      api: () => backgroundSaveApi ?? requireApi(),
      changed() {
        const { projectId } = created.read()
        // 换了素材文件夹另建一份的，编号也换了。
        for (const [id, board] of sessions) if (board === created && id !== projectId) sessions.delete(id)
        if (projectId) {
          drafts.delete(created)
          if (!sessions.has(projectId)) remember(projectId, created)
        } else if (created.isEmpty()) drafts.delete(created)
        else drafts.add(created)
        set({ ...(session === created ? { board: created.read() } : {}), projects: withCover(state.projects, created.read()), unsaved: listUnsaved() })
      },
      full: () => notify({ text: boardFullText }),
      left: (count) => tell(describeLeft(count)),
      folderLost,
      pictureSize: (assetId) => pictures.load(assetId, 'thumbnail'),
    }, nameDraft(), opened)
    if (opened) remember(opened.projectId, created)
    return created
  }

  function remember(projectId: string, board: BoardSession): void {
    sessions.delete(projectId)
    sessions.set(projectId, board)
    for (const [oldId, old] of sessions) {
      if (sessions.size <= keptSessions) break
      // 没存上的不能放掉，盘上没有它。
      if (old === session || old === board || old.isUnsaved() || old.pendingTurns().length || importing.has(old)) continue
      sessions.delete(oldId)
    }
  }

  async function saveApart(board: BoardSession): Promise<boolean> {
    const saved = await board.saveApart(nameApart(board.read().name, state.projects.map(({ name }) => name)))
    if (saved) void loadProjects()
    return saved !== null
  }

  /** 是文件夹的事，直接带客户去选；别的（硬盘满了之类）说清楚为什么。 */
  function explainUnsaved(board: BoardSession): void {
    if (state.overview?.folderReady === false) return set({ choosingFolder: true })
    const reason = board.saveFailure() ?? '画布没有存上，请稍后再试。'
    notify({ text: board.read().saveProblem === 'changed-elsewhere' ? `两份都还在，还没另存成。${reason}` : reason })
  }

  /**
   * 手上的存不进去。盘上是另一份同一个画布（找回的是以前备份的文件夹）时，手上的另存成一张新的，盘上那份一个字不动。
   * 哪一份都不替客户扔掉：没另存成，手上的照样开着。
   */
  async function settleUnsaved(board: BoardSession): Promise<void> {
    const { name, saveProblem } = board.read()
    if (saveProblem === 'changed-elsewhere' && await saveApart(board)) notify({ text: `刚才画的已另存为「${board.read().name}」，原来的「${name}」也还在。` })
    else explainUnsaved(board)
  }

  /** `left` 是读完时客户已经去了别处，没有打开。 */
  async function openBoard(id: string): Promise<'opened' | 'failed' | 'left'> {
    const known = sessions.get(id) ?? [...drafts].find((draft) => draft.read().key === id)
    if (known) {
      openSession(known)
      if (known.read().saveProblem === 'changed-elsewhere' && !await known.save()) await settleUnsaved(known)
      return 'opened'
    }
    const stillWanted = claimOpening()
    let opened: BoardSession | undefined
    const ready = load((current) => current.openProject({ projectId: id }), (project) => {
      if (!stillWanted()) return
      opened = createSession(project)
      openSession(opened)
      if (project.restoredFromBackup) notify({ text: '最近一次的内容没有读出来，打开的是上一次存的。' })
      void refreshBoardTurns(id, opened)
    }).then(() => opened)
    readingBoard = { id, ready }
    if (await ready) return 'opened'
    if (readingBoard?.ready === ready) {
      readingBoard = undefined
      clearPasteNotice()
    }
    return stillWanted() ? 'failed' : 'left'
  }

  async function importClassic(classicId: string): Promise<void> {
    if (state.importingClassicId !== undefined) return
    set({ importingClassicId: classicId })
    let projectId: string | undefined
    await load((current) => current.importClassicProject({ classicId }), ({ project, skippedNodes, missingAssets }) => {
      projectId = project.projectId
      const left = [skippedNodes ? `${skippedNodes} 项新画布还不支持，没有带过来` : '', missingAssets ? `${missingAssets} 张图没有找到` : ''].filter(Boolean).join('，')
      notify({ text: left ? `已导入，${left}` : '已导入，旧的没有改动' })
    })
    set({ importingClassicId: undefined })
    if (!projectId) return
    void loadClassic()
    // 导入要一会儿，客户已经去了别的页面就不把画面抢过来。
    if (state.section === 'all') await openBoard(projectId)
  }

  async function findRoom(): Promise<boolean> {
    if (!session) {
      const recent = state.projects.find(({ problem }) => problem === undefined)
      if (!recent || await openBoard(recent.projectId) === 'failed') newBoard()
    }
    const problem = !session ? '还没有放到画布上，请再点一次。' : isFull(session) ? boardFullText : undefined
    if (problem) notify({ text: problem })
    return problem === undefined
  }

  /** 从别的页面送图过来：放到正开着的、或者最近一张画布上，都没有就新建。 */
  async function addToBoard(assetIds: readonly string[], video?: Pick<NewPicture, 'kind' | 'ratio' | 'durationLabel'>): Promise<void> {
    if (assetIds.length === 0 || !await findRoom() || !session) return
    const left = session.place({
      pictures: assetIds.map((assetId) => ({ id: crypto.randomUUID(), title: titleOf(assetId), assetId, ...video })), center: besideContent(session.read().history.present, assetIds.length),
    })
    openSession(session)
    tell(describeLeft(left))
    if (!left && video && !video.durationLabel) notify({ text: '已添加到画布，没能读到这段视频的时长。' })
  }

  /** 先读到视频的宽高再放，免得把还没读完的竖视频当成横的存进画布。 */
  async function addClipToBoard(assetId: string | undefined): Promise<void> {
    if (!assetId) return
    const stillWanted = claimOpening()
    const image = await readClip(assetId)
    if (!image || !stillWanted()) return
    const saved = state.assets.find((asset) => asset.assetId === assetId && asset.kind === 'video')
    // 素材库量不出尺寸时用 1 占位。清单上也没有，就不猜。
    const { width, height } = image.width > 1 && image.height > 1 ? image : saved ?? image
    if (!(width > 1 && height > 1)) return notify({ text: '没有读到这段视频的尺寸，暂时不能添加到画布。' })
    const seconds = image.video?.durationSeconds ?? saved?.durationSeconds
    await addToBoard([assetId], { kind: 'video', ratio: `${width}:${height}`, ...(seconds ? { durationLabel: describeDuration(seconds) } : {}) })
  }

  function titleOf(assetId: string): string | undefined {
    return state.assets.find((asset) => asset.assetId === assetId)?.title
  }

  function newBoard(): void {
    openSession(createSession())
  }

  /** 提示一次只看得见一条，几件事要说就合成一条。 */
  function tell(...texts: readonly (string | undefined | void)[]): void {
    const text = texts.filter(Boolean).join('')
    if (text) notify({ text })
  }

  // 选文件窗口还开着、或者选好的还没放完时再点不算：每点一下都会另开一个窗口，叠在一起。
  let picking = false

  async function importTo(accept: AcceptPictures, multiple: boolean): Promise<void> {
    if (picking) return
    picking = true
    try {
      await load((current) => current.importPictures({ source: 'files', multiple }), ({ assets: added, skipped, skippedReason }) => {
        const left = accept(added)
        tell(skipped > 0 ? skippedReason ?? `有 ${skipped} 张没有加进来。只能放 PNG、JPG 或 WebP，每张 64 MB 以内。` : undefined, left)
      })
    } finally {
      picking = false
    }
  }

  async function importFiles(files: readonly File[], accept: AcceptPictures): Promise<void> {
    const added: CanvasAssetSummary[] = []
    const refused: { readonly name: string; readonly reason: string }[] = []
    for (const file of files) {
      const problem = findPictureProblem(file, maximumPictureBytes)
      const content = problem === undefined ? await file.arrayBuffer().catch(() => null) : null
      if (!content) {
        refused.push({ name: file.name, reason: problem ?? describeUnreadablePicture(file.name) })
        continue
      }
      const result = await ask(() => requireApi().importPictureBytes({ name: file.name.slice(0, 200) || '图片', bytes: new Uint8Array(content) }))
      if (result.ok) added.push(result.data)
      else refused.push({ name: file.name, reason: result.error.customerMessage })
    }
    // 拖进来一大堆都不行时，全念出来一条提示放不下。
    if (added.length === 0) return tell([...new Set(refused.map(({ reason }) => reason))].slice(0, 2).join(''))
    const left = accept(added)
    tell(describeRefusedPictures(refused), left)
  }

  async function download(assetIds: readonly string[], unit = '张图片'): Promise<void> {
    if (assetIds.length === 0) return
    await load((current) => current.exportPictures({ assetIds: [...new Set(assetIds)].slice(0, 100) }), ({ saved, failed }) => notify({
      text: failed > 0 ? `已保存 ${saved} ${unit[0]}，还有 ${failed} ${unit[0]}没有存成` : saved > 1 ? `已保存 ${saved} ${unit}` : '已保存',
    }))
  }

  async function submitBoard(
    current: BoardSession, ticket: PaidTicket, target: Parameters<BoardSession['prepareTurn']>[1], send: (projectId: string) => PaidResult,
  ): PaidResult {
    const register = async () => {
      const projectId = await current.prepareTurn(ticket.clientRequestId, target)
      return projectId ? { projectId, result: await ask(() => send(projectId)) } : null
    }
    registeringTurn = ticket.clientRequestId
    const registration = await register().finally(() => {
      registeringTurn = undefined
    })
    if (!registration) {
      const customerMessage = current.read().saveProblem === 'changed-elsewhere' ? saveApartFirst('再生成')
        : `${current.saveFailure() ?? '画布没有存上，请稍后再试。'}这次没有生成。`
      return { ok: false, error: { code: 'WRITE_FAILED', customerMessage, retryable: true } }
    }
    // 接口中断和主进程无法确认结果时，先查这张画布自己的记录。换账号时只能等原账号回来再查。
    const { projectId, result } = registration
    if (result.ok) return result
    const { code, customerMessage } = result.error
    if (code === 'NO_ANSWER' || code === 'UNAVAILABLE') {
      await refreshBoardTurns(projectId, current)
      const found = current.turns().find((turn) => turn.turnId === ticket.clientRequestId)
      if (found) return { ok: true, data: found }
      if ('outputId' in target && !current.pendingTurns().some((item) => item.turnId === ticket.clientRequestId)) {
        return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: '这次重试没有受理，已恢复原来的结果。', retryable: true } }
      }
      return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: '没有得到回应，可能已经提交。请先看看有没有做出来，不要马上重做。', retryable: false } }
    }
    if (code === 'ACCOUNT_SWITCHED') current.applyTurns([], [])
    else current.cancelTurn(ticket.clientRequestId)
    return { ok: false, error: { code, customerMessage, retryable: false } }
  }

  /** 从存原件就开始等，画布菜单和模板页同用这一份。旧接口回来的时候不能放开新接口的按钮。 */
  async function createOnce<T>(kind: keyof PendingCreations, id: string, work: (connection: CanvasApi) => Promise<T>): Promise<T | undefined> {
    const connection = api
    if (!connection || state[kind].has(id)) return
    set({ [kind]: new Set(state[kind]).add(id) })
    try {
      return await work(connection)
    } finally {
      if (connection === api) {
        const left = new Set(state[kind])
        left.delete(id)
        set({ [kind]: left })
      }
    }
  }

  const cancelling = new Set<string>()

  /** 一格对应一张，套图和画板同一轮里可能还有别的图在排队。 */
  async function cancelQueued(turn: CanvasTurn, outputId: string, board?: BoardSession): Promise<void> {
    const { turnId, projectId } = turn
    const signal = connectionLifetime?.signal
    if (!signal || signal.aborted || cancelling.has(outputId) || !turn.outputs.some((output) => output.outputId === outputId && output.status === 'queued')) return
    const target = { turnId, outputId, ...(projectId ? { projectId } : {}) }
    const latestOutput = () => findOutput(board ? board.turns() : state.turns.kit, outputId)

    // 等待时同轮也会来进度和成图。只补仍在等这次回话的那一张，不能整轮换回旧状态。
    function applyReply(reply: CanvasTurn, expected: 'queued' | 'unsaved'): void {
      const latest = latestOutput()
      const result = reply.outputs.find((output) => output.outputId === outputId)
      if (signal?.aborted || !latest || latest.turn.turnId !== turnId || latest.output.status !== expected || !result || result.status === 'queued') return
      const updated = { ...latest.turn, outputs: latest.turn.outputs.map((output) => output === latest.output ? result : output) }
      if (board) board.applyTurn(updated)
      else set({ turns: { ...state.turns, kit: putTurn(state.turns.kit, updated) } })
    }

    // 节点可能已经删除。用原来的编号找回结果，不依赖当前选中的画布，也不重新生成。
    function savePicture(): void {
      if (signal?.aborted || latestOutput()?.output.status !== 'unsaved') return
      void load((current) => current.checkOutput(target), (checked) => {
        if (signal?.aborted) return
        applyReply(checked, 'unsaved')
        if (latestOutput()?.output.status === 'done') notify({ text: '图片已保存，可在「我的素材」里查看。' })
        else tellIfUnresolved(checked, outputId)
      })
    }

    cancelling.add(outputId)
    try {
      await load((current) => current.stopTurn(target), (reply) => applyReply(reply, 'queued'), true)
      if (signal.aborted) return
      // 删除节点时也会请求取消。这时即使已经从画板上拿掉了，也要告诉客户是否赶上了。
      const output = latestOutput()?.output
      if (output?.status === 'running' || output?.status === 'done') {
        notify({ text: '这张图片已提交，没能取消。做好后会扣费，可在「我的素材」里查看。' })
      } else if (output?.status === 'unsaved') {
        notify({ text: '这张图片已扣费，但没有存下来。重新保存不会再扣费。', actionLabel: '重新保存', onAction: savePicture, signal })
      } else if (!output || output.status === 'queued' || output.status === 'unconfirmed') {
        notify({ text: '未能确认是否取消，图片仍可能生成并扣费。请先核对结果。' })
      }
    } finally {
      cancelling.delete(outputId)
    }
  }

  const board = {
    create: newBoard,
    open: (id: string) => void openBoard(id),
    importClassic,
    // 等待读盘时旧画板仍显示着，读完后也要等新画板接手键盘。
    canPaste: (key: string) => !readingBoard && state.section === 'board' && session?.read().key === key,
    beginPaste(key: string): boolean {
      if (board.canPaste(key)) {
        clearPasteNotice()
        return true
      }
      pasteNotice ??= new AbortController()
      notify({ text: '刚才画布还没打开，没能贴上。请在画布打开后重新粘贴。', signal: pasteNotice.signal })
      return false
    },
    update(change: Parameters<BoardSession['update']>[0]) {
      if (!session) return
      // 导入完才记一步。在这之前撤销会退掉上一笔，随后图片落下又会清空重做记录。
      if (importing.has(session) && (change === undo || change === redo)) {
        historyNotice ??= new AbortController()
        return notify({ text: change === undo ? '图片正在导入，请等导入完成后再撤销。' : '图片正在导入，请等导入完成后再重做。', signal: historyNotice.signal })
      }
      session.update(change)
    },
    setPrompt: (prompt: string) => session?.setPrompt(prompt),
    async rename(name: string) {
      const problem = await session?.rename(name.trim())
      if (problem) notify({ text: problem })
    },
    async retrySave() {
      const current = session
      if (!current) return
      if (!await current.save()) await settleUnsaved(current)
    },
    async duplicate() {
      const current = session
      if (!current) return
      await createOnce('duplicatingBoards', current.read().key, async (connection) => {
        const stillWanted = claimOpening()
        const projectId = await current.save()
        if (connection !== api) return
        // 盘上是另一份，抄它抄不到手上的：手上的另存出来的那一张就是副本。
        if (!projectId) return settleUnsaved(current)
        let copyId: string | undefined
        await load((latest) => latest.duplicateProject({ projectId }), (project) => { copyId = project.projectId })
        if (copyId && connection === api) await (stillWanted() ? openBoard(copyId) : loadProjects())
      })
    },
    async saveTemplate() {
      const current = session
      if (!current || current.read().history.present.nodes.length === 0) return notify({ text: '先在画布里放点内容，再保存为模板。' })
      await createOnce('savingTemplates', current.read().key, async (connection) => {
        const projectId = await current.save()
        if (connection !== api) return
        if (!projectId) return current.read().saveProblem === 'changed-elsewhere' ? notify({ text: saveApartFirst('再保存为模板') }) : explainUnsaved(current)
        await load((latest) => latest.saveTemplate({ projectId, name: current.read().name }), () => notify({ text: '已保存为模板' }))
        if (connection === api && state.section === 'templates') await loadTemplates()
      })
    },
    async remove() {
      const current = session
      if (!current) return
      // 先存完再删，点「撤销」拿回来的才是全的。
      const { name } = current.read()
      const empty = current.isEmpty()
      const saved = !empty && await current.save() !== null
      const conflicted = current.read().saveProblem === 'changed-elsewhere'
      if (empty) current.close()
      // 盘上是另一份的，删的只是手上这张：先另存出来再删，不能把客户没看过的那份删掉。
      // 盘上有它、内容却没存进去的不删，留在手上，说清楚为什么。
      else if (!saved && !(conflicted && await saveApart(current)) && current.read().projectId) return explainUnsaved(current)
      const { projectId } = current.read()
      if (!projectId) {
        if (session === current) session = undefined
        drafts.delete(current)
        set({ section: 'all', board: session?.read(), unsaved: listUnsaved() })
        // 一次都没存上，盘上没有它：东西还在手里，撤销就是重新打开。
        if (!current.isEmpty()) {
          notify({ text: '画布已删除', actionLabel: '撤销', onAction: () => {
            drafts.add(current)
            openSession(current)
          } })
        }
        return
      }
      await load((latest) => latest.deleteProject({ projectId }), () => {
        current.close()
        sessions.delete(projectId)
        if (session === current) session = undefined
        set({ section: 'all', board: session?.read(), unsaved: listUnsaved(), projects: state.projects.filter((project) => project.projectId !== projectId) })
        void loadClassic()
        notify({ text: conflicted ? `刚才画的已删除，文件夹里原来的「${name}」还在` : '画布已删除', actionLabel: '撤销', onAction: () => void bringBack(current, projectId) })
      })
    },
    async generate({ prompt, linkedTexts, task, referenceAssetIds, targetId, fromIds, center }: BoardGenerateRequest) {
      const current = session
      const words = [...linkedTexts, prompt].filter(Boolean).join('\n')
      if (!current || state.submitting) return
      if (!words) return notify({ text: '先写一句想要什么样的图。' })
      if (words.length > maximumPrompt) return notify({ text: `描述太长了，连着的文字和这里写的合起来最多 ${maximumPrompt} 字。` })
      const choice = choose(task === 'image' ? 'image' : 'edit')
      if (!choice) return
      let retryOutputId: string | undefined
      let charged = false
      const unresolved = { ok: false, error: { code: 'PREVIOUS_UNRESOLVED', customerMessage: '上一次的结果还没核对清楚。', retryable: false } } as const
      if (referenceAssetIds.length > maximumReferences) notify({ text: `参考图最多用 ${maximumReferences} 张，用的是前 ${maximumReferences} 张。` })
      const followPrompt = current.capturePrompt(prompt)
      const pending = current.pendingTurns()
      await pay(
        // 先存画布也算在「正在提交」里：存得慢的时候再点一下，不能变成两次。
        async (latest, ticket) => {
          // 文字可能来自选中的格子，底部草稿也可能已经改过。按这张画布上的请求编号查，不靠文字认单。
          const { projectId } = current.read()
          const checked = pending.length > 0 && projectId && await refreshBoardTurns(projectId, current)
          // 核对可能已经恢复原格。选中的格子仍没查清才带上它，确认另做时沿用第一次的判断。
          const { nodes } = current.read().history.present
          const target = nodes.find(({ id }) => id === targetId)
          const earlier = target ? current.findTurn(target.id) : null
          const unclear = target?.state === 'unconfirmed' || ((target?.state === 'queued' || target?.state === 'running') && !earlier)
          if (!ticket.startNew) {
            // 核对过的原格已从「待核对」变成「失败」。底部生成仍会替换它，先问过再沿用原单。
            charged = target?.state === 'failed' && target.charge === 'charged'
            retryOutputId = unclear || charged ? earlier?.outputId : undefined
          }
          if (pending.length) {
            const found = current.turns().find((turn) => pending.some(({ turnId }) => turnId === turn.turnId))
            if (found) return { ok: true, data: found }
            // 只有原记录还在、重试没受理时才会撤掉重试编号。到这里停下，不把这次核对变成一次新生成。
            if (checked && !current.pendingTurns().length && !unclear && pending.every((item) => item.retryOutputId)) {
              const restored = nodes.filter((node) => pending.some((item) => item.retryOutputId === node.operationId))
              if (!restored.some((node) => node.state === 'unconfirmed')) {
                const customerMessage = restored.some((node) => node.state === 'failed')
                  ? '上次重试没有受理。要重做这张图，请在原来的格子里点「重试」。'
                  : '上次重试没有受理，这次没有重新生成。'
                return { ok: false, error: { code: 'UNAVAILABLE', customerMessage, retryable: true } }
              }
            }
            if (!ticket.startNew) return unresolved
          }
          // 那一次的记录不在手上，主进程认不出是重做，也就不会先问：在这里问过客户再发。
          if (!ticket.startNew && (charged || (unclear && !retryOutputId))) return unresolved
          // 主进程把请求编号用作生成编号。先随画布存下，错过回话也能从记录里认出结果。
          followPrompt(ticket.clientRequestId)
          const result = await submitBoard(current, ticket, { targetId, fromIds, center, ratio: choice.ratio }, (projectId) => latest.generateImages({
            ...ticket, ...choice, projectId, prompt: words, referenceAssetIds: referenceAssetIds.slice(0, maximumReferences), ...(retryOutputId ? { retryOutputId } : {}),
          }))
          // 查过却没有原单，客户确认另做、而且新单真的受理了，才撤掉旧编号。读失败或重发失败的还得留着查。
          if (checked && ticket.startNew && result.ok && result.data.projectId === projectId) {
            for (const item of pending) if (!item.retryOutputId) current.cancelTurn(item.turnId)
          }
          if (!retryOutputId || result.ok || result.error.code !== 'NOT_FOUND') return result
          // 主进程那边也没有这一次的记录，什么都没发。同样先问，客户要做就不再带着它。
          retryOutputId = undefined
          return unresolved
        },
        current.acceptTurn, false, () => charged ? 'charged' : true,
      )
    },
    async cancelNode(nodeId: string) {
      const current = session
      const found = current?.findTurn(nodeId)
      if (current && found?.turn.projectId) await cancelQueued(found.turn, found.outputId, current)
    },
    editNodePrompt(nodeId: string, linked: readonly string[]) {
      const current = session
      const found = current?.findTurn(nodeId)
      if (!current || !found || current.read().prompt) return
      // 生成时连进来的文字会自动加在开头，不要把它再放进输入框。客户刚写的新草稿也不能被覆盖。
      const prefix = linked.join('\n')
      const { prompt } = found.turn
      if (!prefix) current.setPrompt(prompt)
      else if (prompt.startsWith(prefix + '\n')) current.setPrompt(prompt.slice(prefix.length + 1))
      else notify({ text: '这张图用了连进来的文字，双击文字格可以修改。' })
    },
    async retryNode(nodeId: string) {
      const current = session
      if (state.submitting || current?.read().history.present.nodes.some((node) => node.id === nodeId && node.assetId)) return
      const found = current?.findTurn(nodeId)
      if (!current || !found) return notify({ text: '没有找到上次的描述，请重新写一句再生成。' })
      const output = found.turn.outputs.find((item) => item.outputId === found.outputId)
      if (output?.status === 'rejected') return
      await pay(
        (latest, ticket) => submitBoard(current, ticket, found, (projectId) => repeat({ ...found.turn, projectId }, 1, found.outputId)(latest, ticket)),
        current.acceptTurn, false, pictureRetryWarning(output),
      )
    },
    async checkRecord(turnId: string, outputId: string, checkCharge?: true) {
      const current = session
      const projectId = current?.read().projectId
      const record = current?.turns().find((item) => item.turnId === turnId)
      const output = record?.outputs.find((item) => item.outputId === outputId)
      if (!current || !projectId || !output || (output.status !== 'unsaved' && output.status !== 'unconfirmed')) return
      await load((latest) => latest.checkOutput({ turnId, outputId, projectId, ...(checkCharge ? { checkCharge } : {}) }), (turn) => {
        if (current.read().projectId !== projectId || turn.turnId !== turnId) return
        current.applyTurn(turn)
        if (session === current) tellIfUnresolved(turn, outputId)
      })
    },
    async checkNode(nodeId: string, checkCharge?: true) {
      const current = session
      const projectId = current?.read().projectId
      // 上次记录没读出来的，先再读一次；还是读不出来会说原因。
      if (current && projectId && !current.findTurn(nodeId)) {
        if (!await refreshBoardTurns(projectId, current, false)) return
        // 查回来的图已经就位，或重试并未受理，原格已经恢复。
        if (current.read().history.present.nodes.some((node) => node.id === nodeId && (node.assetId || node.state === 'failed' || node.state === 'rejected'))) return
      }
      const found = current?.findTurn(nodeId)
      if (!current || !found || !projectId) return notify({ text: '没有找到这一次的记录，请到用量明细里看有没有扣费。' })
      if (current === session) await board.checkRecord(found.turn.turnId, found.outputId, checkCharge)
    },
    async importPictures(files: readonly File[] | undefined, center: Point, targetId?: string) {
      // 拖放时文件已经到手，等这次点击的画布接住它。读失败或中途改选都不能落到别的画布。
      const current = readingBoard ? await readingBoard.ready : session
      if (!current) return
      // 先看还有没有地方，不叫客户白挑一遍文件。
      // 放进空格子不多占地方。读图这会儿那一格可能拿去生成了，放的时候再看一次，占着了就放在旁边。
      const fillable = () => current.read().history.present.nodes.find((node) => node.id === targetId && isBlankPicture(node))?.id
      if (isFull(current) && !fillable()) return notify({ text: boardFullText })
      const accept: AcceptPictures = (assets) => describeLeft(current.place({ pictures: assets.map(({ assetId, title, width, height }) => ({ id: crypto.randomUUID(), title, assetId, ratio: `${width}:${height}` })), center, targetId: fillable() }))
      const images = files?.filter(({ type }) => type.startsWith('image/'))
      if (images?.length !== files?.length) notify({ text: '画布里现在只能放图片。' })
      if (images?.length === 0) return
      // 连续粘贴可能后发先到，切去另一张又切回来也要等这一张的所有批次都结束。
      importing.set(current, (importing.get(current) ?? 0) + 1)
      try {
        if (images) await importFiles(images, accept)
        else await importTo(accept, true)
      } finally {
        const left = (importing.get(current) ?? 1) - 1
        if (left > 0) importing.set(current, left)
        else {
          importing.delete(current)
          if (session === current) clearHistoryNotice()
          // 选图取消或全部失败时没有画面变化，离页留下的那份也得有机会放掉。
          if (importing.size === 0) set({})
        }
      }
    },
    async exportPictures(nodeIds: readonly string[]) {
      const wanted = new Set(nodeIds)
      const works = session?.read().history.present.nodes.filter(({ id, kind, assetId }) => (kind === 'image' || kind === 'video') && assetId !== undefined && (wanted.size === 0 || wanted.has(id))) ?? []
      const assetIds = works.flatMap(({ assetId }) => assetId ?? [])
      if (assetIds.length === 0) return notify({ text: '这里面还没有可以导出的图片。' })
      if (new Set(assetIds).size > 100) notify({ text: '一次最多导出 100 张，先导出前 100 张。' })
      await download(assetIds, works.some(({ kind }) => kind === 'video') ? '个作品' : undefined)
    },
  }

  /**
   * 撤销删除：重新打开的是手上那一份，删的那会儿又落下的一笔也在。盘上的没拿回来，就重新存一份。
   * 还没拿回来客户就去了别处的，不把他拉回来，拿回来的在列表里。
   */
  async function bringBack(board: BoardSession, projectId: string): Promise<void> {
    const stillWanted = claimOpening()
    const restored = await load((current) => current.restoreProject({ projectId }), () => undefined)
    sessions.set(projectId, board)
    if (stillWanted()) openSession(board)
    await board.reopen(restored)
    void refreshBoardTurns(board.read().projectId ?? projectId, board)
    void loadProjects()
    void loadClassic()
  }

  function tellIfUnresolved(turn: CanvasTurn, outputId: string): void {
    const output = turn.outputs.find((item) => item.outputId === outputId)
    if (output?.status === 'unconfirmed') notify({ text: output.customerMessage ?? '还没有查到结果，稍后再查一次，不会再扣费。' })
    if (output?.status === 'unsaved') notify({ text: output.customerMessage ?? '图片没有存下来。已经生成并扣费，重新保存不会再扣。' })
  }

  // ---- 生成图片 ----

  function assetOf(place: TurnPlace, outputId: string): string | undefined {
    return findOutput(state.turns[place], outputId)?.output.assetId
  }

  function turnActions(place: TurnPlace) {
    return {
      redone: () => new Set(state.turns[place].flatMap(({ turnId }) => retryTargets.get(turnId) ?? [])),
      stop: (turnId: string) => load((current) => current.stopTurn({ turnId }), (turn) => set({ turns: { ...state.turns, [place]: putTurn(state.turns[place], turn) } })),
      check: (turnId: string, outputId: string, checkCharge?: true) => load((current) => current.checkOutput({ turnId, outputId, ...(checkCharge ? { checkCharge } : {}) }), (turn) => {
        set({ turns: { ...state.turns, [place]: putTurn(state.turns[place], turn) } })
        tellIfUnresolved(turn, outputId)
      }),
    }
  }

  const image = {
    ...turnActions('image'),
    setPrompt: (prompt: string) => set({ prompt }),
    addReference: () => importTo((added) => {
      const references = [...state.references, ...added]
      set({ references: references.slice(0, maximumReferences) })
      return references.length > maximumReferences ? `参考图最多放 ${maximumReferences} 张。` : undefined
    }, true),
    removeReference: (assetId: string) => set({ references: state.references.filter((asset) => asset.assetId !== assetId) }),
    async submit() {
      const prompt = state.prompt.trim()
      const choice = prompt ? choose('image') : null
      if (!choice) return
      const { references } = state
      await pay(
        (current, ticket) => current.generateImages({ ...ticket, ...choice, prompt, referenceAssetIds: references.map(({ assetId }) => assetId) }),
        (turn) => {
          acceptTurn('image')(turn)
          // 登记好了才清掉；没成的时候客户写的字还在。
          set(state.prompt.trim() === prompt ? { prompt: '', references: [] } : {})
        },
      )
    },
    async regenerate(turnId: string) {
      const turn = state.turns.image.find((item) => item.turnId === turnId)
      if (turn) await pay(repeat(turn, turn.outputs.length, undefined), acceptTurn('image'))
    },
    async retry(turnId: string, outputId: string) {
      const turn = state.turns.image.find((item) => item.turnId === turnId)
      const output = turn?.outputs.find((item) => item.outputId === outputId)
      if (!turn || !output || output.status === 'rejected') return
      await pay(trackRetry(outputId, repeat(turn, 1, outputId)), acceptTurn('image'), false, pictureRetryWarning(output))
    },
    addToBoard: (outputId: string) => addToBoard(only(assetOf('image', outputId))),
    edit: (outputId: string, tool: EditTool) => editAsset(assetOf('image', outputId), tool),
    upscale: (outputId: string) => chooseUpscale(assetOf('image', outputId)),
    download: (outputId: string) => download(only(assetOf('image', outputId))),
  }

  // ---- 生成视频 ----

  /** 客户点过「查询结果」的那几段。取回来可能要好几分钟，有了说法再告诉他。 */
  const askedClips = new Set<string>()

  function tellAsked(turn: CanvasTurn): void {
    for (const { outputId, status } of turn.outputs) {
      if (status !== 'running' && status !== 'queued' && askedClips.delete(outputId)) tellIfUnresolved(turn, outputId)
    }
  }

  function frameLimit(): 1 | 2 {
    return findProvider(state.options.video, state.selections.video)?.lastFrame ? 2 : 1
  }

  /** 照着原来那一段再做，型号、比例、时长、首尾帧都不变。 */
  async function repeatVideo(turnId: string): Promise<void> {
    const turn = state.turns.video.find((item) => item.turnId === turnId)
    const [earlier] = turn?.outputs ?? []
    if (earlier?.status === 'rejected') return
    // 做好了的、正在做的，再来一段是另一段。没有拿到的都算重做：上一次扣没扣费说不准时，主进程会先叫客户看一眼。
    const retryOutputId = earlier && !['done', 'queued', 'running'].includes(earlier.status) ? earlier.outputId : undefined
    const shape = turn?.video && resolveVideoShape(turn.ratio, turn.video.seconds)
    if (!turn?.video || !shape) return
    // 原来的盘没了、从程序资料夹里补记回来的那一段，描述没有留。
    if (!turn.prompt) return notify({ text: '这一段原来的描述没有留下来，请在下面重新写一段。' })
    const { firstFrameAssetId, lastFrameAssetId } = turn.video
    await payVideo({
      ...shape, prompt: turn.prompt, modelId: turn.modelId, ...(turn.resolution ? { resolution: turn.resolution } : {}),
      ...(firstFrameAssetId ? { firstFrameAssetId } : {}), ...(lastFrameAssetId ? { lastFrameAssetId } : {}), ...(retryOutputId ? { retryOutputId } : {}),
    }, undefined, earlier?.status === 'failed' ? 'failed' : true)
  }

  /**
   * 没过审核的改一改再来：描述、首尾帧、比例、时长、型号都照那一段放回来，不能悄悄少一样，少了客户看不出来，钱照花。
   * 先放回去再去问图还在不在：客户手快点了「生成」，也不会把首尾帧漏在外面。
   */
  async function editAgain(turnId: string): Promise<void> {
    const turn = state.turns.video.find((item) => item.turnId === turnId)
    if (!turn?.video) return
    const { seconds, firstFrameAssetId, lastFrameAssetId } = turn.video
    const { selections, options } = state
    const provider = options.video.find(({ models }) => models.some(({ id }) => id === turn.modelId))
    const frames = [firstFrameAssetId, lastFrameAssetId].flatMap((assetId) => assetId ? [{ assetId }] : [])
    set({
      videoPrompt: turn.prompt, frames,
      selections: {
        ...selections, video: settleGeneration(options.video, 'video', {
          ...selections.video, ...(provider ? { providerId: provider.id, modelIds: { ...selections.video.modelIds, [provider.id]: turn.modelId } } : {}),
          ratio: turn.ratio ?? selections.video.ratio, amount: seconds, ...(turn.resolution ? { resolution: turn.resolution } : {}),
        }),
      },
    })
    if (!provider) notify({ text: '原来的模型现在用不了，请看看下面选的是哪一个。' })
    // 手上的小图是以前读的，文件移走了它还在，所以直接问主进程。
    const answers = await Promise.all(frames.map(({ assetId }) => ask(() => requireApi().getAssetImage({ assetId, size: 'preview' }))))
    const gone = answers.map((answer) => !answer.ok && answer.error.code === 'NOT_FOUND')
    if (!gone.includes(true) || state.frames !== frames) return
    // 首帧没了，只放尾帧回去会变成拿它当首帧。
    set({ frames: gone[0] ? [] : frames.slice(0, 1) })
    notify({ text: !gone[0] ? '尾帧的图片已经不在了，没有放回来。' : frames.length > 1 ? '首帧的图片已经不在了，首帧和尾帧都没有放回来，请重新添加。' : '首帧的图片已经不在了，没有放回来。' })
  }

  function payVideo(input: Omit<CanvasGenerateVideoInput, 'clientRequestId' | 'startNew'>, accept?: () => void, earlier?: true | 'failed'): Promise<void> {
    return pay(trackRetry(input.retryOutputId, (current, ticket) => current.generateVideo({ ...ticket, ...input })), (turn) => {
      acceptTurn('video')(turn)
      accept?.()
    }, false, earlier)
  }

  const video = {
    ...turnActions('video'),
    async check(turnId: string, outputId: string) {
      askedClips.add(outputId)
      await turnActions('video').check(turnId, outputId)
    },
    setPrompt: (videoPrompt: string) => set({ videoPrompt }),
    async addFrame() {
      const limit = frameLimit()
      const room = limit - state.frames.length
      if (room < 1) return notify({ text: limit === 2 ? '首帧和尾帧都有了，先移除一张再换。' : '这个模型只能带首帧，先移除原来的再换。' })
      await importTo((added) => {
        const frames = [...state.frames, ...added]
        set({ frames: frames.slice(0, limit) })
        return frames.length > limit ? (limit === 2 ? '只用了前两张，当首帧和尾帧。' : '只用了第一张，当首帧。') : undefined
      }, room > 1)
    },
    removeFrame: (assetId: string) => set({ frames: state.frames.filter((asset) => asset.assetId !== assetId) }),
    async submit() {
      const prompt = state.videoPrompt.trim()
      const choice = prompt ? choose('video') : null
      const shape = choice && resolveVideoShape(choice.ratio, choice.count)
      if (!choice || !shape) return
      const { frames } = state
      // 换了型号以后带不了尾帧：不悄悄丢掉一张就去花钱。
      if (frames.length > frameLimit()) return notify({ text: '这个模型只能带首帧，请先移除尾帧。' })
      const [first, last] = frames
      await payVideo({
        ...shape, prompt, modelId: choice.modelId, ...(choice.resolution ? { resolution: choice.resolution } : {}),
        ...(first ? { firstFrameAssetId: first.assetId } : {}), ...(last ? { lastFrameAssetId: last.assetId } : {}),
      }, () => { if (state.videoPrompt.trim() === prompt) set({ videoPrompt: '', frames: [] }) })
    },
    /** 一轮只有一段，「重试」和「重新生成」是同一件事。 */
    repeat: repeatVideo,
    editAgain,
    find: (outputId: string) => findClip(assetOf('video', outputId)),
    addToBoard: (outputId: string) => addClipToBoard(assetOf('video', outputId)),
    /** 截下来的跟自己上传的图一样，放进「我的素材」。 */
    async grabFrame(outputId: string, seconds: number) {
      const found = findOutput(state.turns.video, outputId)
      const clipId = found?.output.assetId
      if (!found || !clipId || state.grabbing !== undefined) return
      // 存好了才算完：连点几下只留一张。
      set({ grabbing: outputId })
      try {
        const mediaUrl = await findClip(clipId)
        if (!mediaUrl) return
        const bytes = await capture(mediaUrl, seconds).catch(() => null)
        if (!bytes) {
          // 地址是以前读的，文件可能刚刚才不见：不见了的由主进程那句话说。
          await load((current) => current.getAssetImage({ assetId: clipId, size: 'preview' }), () => notify({ text: '没有截到画面，请看看这段视频能不能播放，再试一次。' }))
          return
        }
        const title = [...found.turn.prompt.replace(/[\s\p{Cc}]+/gu, ' ').trim()].slice(0, 30).join('').trimEnd()
        const name = title ? `${title} 画面.png` : '画面.png'
        await load((current) => current.importPictureBytes({ name, bytes }), ({ assetId }) => notify({
          text: '已截取画面，放进了「我的素材」', actionLabel: '添加到画布', onAction: () => void addToBoard([assetId]),
        }))
      } finally {
        set({ grabbing: undefined })
      }
    },
    download: (outputId: string) => download(only(assetOf('video', outputId))),
  }

  // ---- 修改图片 ----

  function editAsset(assetId: string | undefined, tool: EditTool = 'mask'): void {
    if (assetId === undefined) return
    set({ section: 'edit', edit: { ...idleEdit, rootId: assetId, currentId: assetId, tool, local: state.edit.local, cropping: state.edit.cropping } })
    void loadTurns('edit')
    void pictures.load(assetId, 'preview').then((loaded) => {
      if (loaded || state.edit.currentId !== assetId) return
      if (state.section === 'edit') notify({ text: pictures.message(assetId, 'preview') || '这张图片暂时打不开，请稍后再试。' })
      set({ edit: { ...idleEdit, cropping: state.edit.cropping } })
    })
  }

  function openVersion(currentId: string): void {
    set({ edit: { ...state.edit, currentId, cutout: { running: state.edit.cutout.running } } })
  }

  function addLocalVersion(fromId: string, { assetId, createdAt, width, height }: CanvasAssetSummary, tool: LocalVersion['tool']): void {
    const local = [...state.edit.local, { fromId, assetId, createdAt, tool, width, height }]
    // 客户已经换到别的图了，就只记下来，不把画面抢过去。
    set({ edit: { ...state.edit, local, ...(state.edit.currentId === fromId ? { currentId: assetId, tool } : {}) } })
  }

  let cutoutWork: { readonly workId: string; readonly fromId: string } | undefined
  let upscaleWork: { readonly workId: string; readonly fromId: string } | undefined
  /** 本机处理做得快时，做完的事件会比编号先到，先留着等编号来认。 */
  const earlyWork = new Map<string, Extract<CanvasDomainEvent, { readonly type: 'local-work-finished' }>>()

  async function submitEdit(assetId: string, request: EditRequest, retryOutputId?: string): Promise<void> {
    if (request.tool === 'cutout') {
      set({ edit: { ...state.edit, tool: 'cutout', cutout: { running: true } } })
      const result = await ask(() => requireApi().cutoutPicture({ assetId }))
      if (!result.ok) return set({ edit: { ...state.edit, cutout: { running: false, problem: result.error.customerMessage } } })
      cutoutWork = { workId: result.data.workId, fromId: assetId }
      return settleEarly(result.data.workId)
    }
    const choice = choose(request.tool === 'mask' ? 'mask' : 'edit')
    if (!choice) return
    const { ratio: _ratio, ...rest } = choice
    const recipe = request.tool === 'background'
      ? { tool: request.tool, prompt: request.prompt, ...(request.backgroundId ? { backgroundAssetId: request.backgroundId } : {}) }
      : request
    await pay(
      (current, ticket) => current.editImage({ ...ticket, ...rest, assetId, recipe, ...(retryOutputId ? { count: 1, retryOutputId } : {}) }),
      (turn) => {
        editRequests.set(turn.turnId, { assetId, request })
        set({ edit: { ...state.edit, tool: request.tool } })
        acceptTurn('edit')(turn)
        // 图可能比这句回话先做好，那时还不知道是谁要的，没有跟过去；现在照手上最新的那份补上。
        followEdit(state.turns.edit.find(({ turnId }) => turnId === turn.turnId) ?? turn)
      },
      false, retryOutputId ? pictureRetryWarning(findOutput(state.turns.edit, retryOutputId)?.output) : true,
    )
  }

  /** 做好了第一张就换到它；客户中途换了别的图就不动。 */
  function followEdit(turn: CanvasTurn): void {
    const [fromId] = turn.referenceAssetIds
    const done = turn.outputs.find(({ status }) => status === 'done')?.assetId
    const settled = turn.outputs.every(({ status }) => status !== 'running' && status !== 'queued')
    if (done !== undefined && settled && state.edit.currentId === fromId && editRequests.has(turn.turnId)) set({ edit: { ...state.edit, currentId: done } })
  }

  const edit = {
    pick: () => importTo(([asset]) => { if (asset) editAsset(asset.assetId, state.edit.tool) }, false),
    open: editAsset,
    openVersion,
    async submit(request: EditRequest) {
      const { currentId } = state.edit
      if (currentId) await submitEdit(currentId, request)
    },
    async retry(outputId: string) {
      const found = findOutput(state.turns.edit, outputId)
      if (found?.output.status === 'rejected') return
      const known = found && editRequests.get(found.turn.turnId)
      if (!known) return notify({ text: '上次的设置没有留下来，请重新选好再生成。' })
      await submitEdit(known.assetId, known.request, outputId)
    },
    async check(outputId: string, checkCharge?: true) {
      const found = findOutput(state.turns.edit, outputId)
      if (found) await turnActions('edit').check(found.turn.turnId, outputId, checkCharge)
    },
    async stop() {
      for (const { turnId, outputs } of state.turns.edit) if (outputs.some(({ status }) => status === 'running' || status === 'queued')) await turnActions('edit').stop(turnId)
    },
    async crop(box: CropBox) {
      const { currentId, cropping } = state.edit
      if (!currentId || cropping) return
      set({ edit: { ...state.edit, cropping: true } })
      await load((current) => current.cropPicture({ assetId: currentId, box }), (asset) => {
        addLocalVersion(currentId, asset, 'crop')
        // 提示停着的时候客户可能又往下改了，这时的「撤销」不能把后面做的也退掉。
        notify({ text: '已裁剪', actionLabel: '撤销', onAction: () => { if (state.edit.currentId === asset.assetId) openVersion(currentId) } })
      })
      set({ edit: { ...state.edit, cropping: false } })
    },
    /** 回到裁剪以前的那一张，重新框一次。裁好的那版还留在版本里。 */
    recrop() {
      const { currentId, local } = state.edit
      const from = local.find(({ assetId, tool }) => assetId === currentId && tool === 'crop')?.fromId
      if (from !== undefined) openVersion(from)
    },
    /** 回到这一版是从哪张改出来的。新的一版还在，点一下又能回去。 */
    undo() {
      const { currentId, rootId, local } = state.edit
      if (!currentId || currentId === rootId) return notify({ text: '已经是原图了' })
      const from = local.find(({ assetId }) => assetId === currentId)?.fromId
        ?? state.turns.edit.find(({ outputs }) => outputs.some(({ assetId }) => assetId === currentId))?.referenceAssetIds[0]
      set({ edit: { ...state.edit, currentId: from ?? rootId } })
    },
    addToBoard: () => addToBoard(only(state.edit.currentId)),
    download: () => download(only(state.edit.currentId)),
  }

  // ---- 商品套图 ----

  function kitAsset(outputId: string): string | undefined {
    return assetOf('kit', outputId)
  }

  function finishedKit(): string[] {
    return [...latestKitOutputs(state.turns.kit, state.kit.productId).values()].flatMap(({ assetId }) => assetId ?? [])
  }

  const kit = {
    pick: (slot: 'product' | 'style') => importTo(([asset]) => {
      if (asset) set({ kit: { ...state.kit, [slot === 'product' ? 'productId' : 'styleId']: asset.assetId } })
    }, false),
    async generate(items: readonly KitItemId[]) {
      const { productId, styleId } = state.kit
      const choice = productId && items.length > 0 ? choose('edit') : null
      if (!choice || !productId) return
      const latest = latestKitOutputs(state.turns.kit, productId)
      const warnings = items.map((id) => pictureRetryWarning(latest.get(id)))
      const earlier = warnings.includes(true) ? true : warnings.includes('charged') ? 'charged' : 'failed'
      await pay((current, ticket) => current.generateKit({
        ...ticket, modelId: choice.modelId, productAssetId: productId, items, ...(choice.resolution ? { resolution: choice.resolution } : {}), ...(styleId && styleId !== productId ? { styleAssetId: styleId } : {}),
      }), acceptTurn('kit'), false, earlier)
    },
    edit: (outputId: string) => editAsset(kitAsset(outputId)),
    async cancel(outputId: string) {
      const found = findOutput(state.turns.kit, outputId)
      if (found) await cancelQueued(found.turn, outputId)
    },
    download: (outputId: string) => download(only(kitAsset(outputId))),
    downloadAll: () => download(finishedKit()),
    addToBoard: () => addToBoard(finishedKit()),
    async check(outputId: string, checkCharge?: true) {
      const found = findOutput(state.turns.kit, outputId)
      if (!found) return
      await turnActions('kit').check(found.turn.turnId, outputId, checkCharge)
      const assetId = kitAsset(outputId)
      // 查到的是更早的一次，页面上摆的是后来那张，得说一声图在哪。
      if (assetId !== undefined && !finishedKit().includes(assetId)) notify({ text: '找到了，这张图片在「我的素材」里' })
    },
  }

  // ---- 高清放大 ----

  function chooseUpscale(assetId: string | undefined): void {
    if (assetId === undefined) return
    set({ section: 'upscale', upscale: { assetId, running: state.upscale.running } })
    void loadAssets()
  }

  const upscale = {
    pick: () => importTo(([asset]) => { if (asset) chooseUpscale(asset.assetId) }, false),
    choose: chooseUpscale,
    async start(factor: 2 | 4) {
      const { assetId, running } = state.upscale
      if (!assetId || running) return
      set({ upscale: { assetId, running: true } })
      const result = await ask(() => requireApi().upscalePicture({ assetId, factor }))
      if (!result.ok) return set({ upscale: { ...state.upscale, running: false, problem: result.error.customerMessage } })
      upscaleWork = { workId: result.data.workId, fromId: assetId }
      settleEarly(result.data.workId)
    },
  }

  function settleEarly(workId: string): void {
    const event = earlyWork.get(workId)
    earlyWork.delete(workId)
    if (event) finishLocalWork(event)
  }

  function finishLocalWork(event: Extract<CanvasDomainEvent, { readonly type: 'local-work-finished' }>): void {
    const { workId, asset, customerMessage: problem = '没有处理好，请稍后再试。' } = event
    if (cutoutWork?.workId === workId) {
      const { fromId } = cutoutWork
      cutoutWork = undefined
      set({ edit: { ...state.edit, cutout: { running: false, ...(asset ? {} : { problem }) } } })
      if (asset) addLocalVersion(fromId, asset, 'cutout')
    } else if (upscaleWork?.workId === workId) {
      // 放大到一半客户换了一张：图照样给他存，但不能摆到新选的这张旁边比。
      const shown = state.upscale.assetId === upscaleWork.fromId
      upscaleWork = undefined
      set({ upscale: { ...state.upscale, running: false, ...(!shown ? {} : asset ? { enlarged: asset } : { problem }) } })
      if (asset) void download([asset.assetId])
      else if (!shown) notify({ text: problem })
    } else {
      earlyWork.set(workId, event)
    }
  }

  // ---- 素材、模板 ----

  async function restoreAssets(ids: readonly string[]): Promise<void> {
    if (removedAssets?.ids === ids) removedAssets = undefined
    for (const assetId of ids) await load((current) => current.restoreAsset({ assetId }), () => undefined)
    await loadAssets()
  }

  const assets = {
    open: (openAssetId: string | undefined) => set({ openAssetId }),
    upload: () => importTo(() => undefined, true),
    search: searchAssets,
    retry: () => loadAssets(),
    more: () => loadAssets(true),
    find: findClip,
    addToBoard: (assetId: string) => state.assets.some((asset) => asset.assetId === assetId && asset.kind === 'video') ? addClipToBoard(assetId) : addToBoard([assetId]),
    edit: (assetId: string) => editAsset(assetId),
    download: (assetId: string) => download([assetId]),
    async remove(assetId: string) {
      const index = state.assets.findIndex((asset) => asset.assetId === assetId)
      await load((current) => current.removeAsset({ assetId }), () => {
        const left = state.assets.filter((asset) => asset.assetId !== assetId)
        set({ assets: left, ...(state.openAssetId === assetId ? { openAssetId: left[Math.min(index, left.length - 1)]?.assetId } : {}) })
        const at = performance.now()
        const batch = removedAssets && at - removedAssets.at < removedTogetherMilliseconds ? removedAssets : undefined
        const ids = [...(batch?.ids.filter((id) => id !== assetId) ?? []), assetId]
        const actionGroup = batch?.actionGroup ?? Symbol()
        removedAssets = { ids, at, actionGroup }
        notify({ text: ids.length > 1 ? `已删除 ${ids.length} 个素材` : '已删除', actionLabel: '撤销', actionGroup, onAction: () => void restoreAssets(ids) })
      })
    },
  }

  const templates = {
    use(templateId: string) {
      return createOnce('usingTemplates', templateId, () => {
        const stillWanted = claimOpening()
        return load((current) => current.useTemplate({ templateId }), (project) => {
          if (stillWanted()) openSession(createSession(project))
          void loadProjects()
        })
      })
    },
    saveCurrent: board.saveTemplate,
  }

  const promptShelf = createPromptShelf({ api: () => api, changed: (shelf) => set({ prompts: shelf }), notify })
  const prompts = {
    reload: () => void promptShelf.load(),
    setFavorite: (id: string, favorite: boolean) => void promptShelf.setFavorite(id, favorite),
    remove: (id: string) => void promptShelf.remove(id),
    save: (text: string) => void promptShelf.save(text),
    /** 放到正开着的、或者最近一张画布上。只放文字，不生成。 */
    async use(text: string) {
      if (!await findRoom() || !session) return
      const id = crypto.randomUUID()
      session.update((history) => record(history, placeText(history.present, id, text, besideContent(history.present, 1))))
      openSession(session, id)
      notify({ text: '已添加到画布，点「生成」才会出图' })
    },
    toggleAssistant(assistantOpen: boolean) {
      set({ assistantOpen })
      if (assistantOpen) void promptShelf.load()
    },
  }

  // ---- 事件 ----

  function handle(event: CanvasDomainEvent): void {
    switch (event.type) {
      case 'turn-changed': {
        const { turn } = event
        // 格子可能已经被删掉，清单又没存成，仍能从这次结果直接另存原图。
        const unlisted = turn.outputs.filter((output) => output.status === 'done' && output.assetId && output.customerMessage)
        const text = unlisted[0]?.customerMessage
        if (text) {
          const ids = unlisted.map((output) => output.assetId!)
          if (turn.place === 'video') notify({ text })
          else notify({ text, actionLabel: '保存图片', onAction: () => void download(ids) })
        }
        if (turn.place === 'board') {
          // 另存过的画布换了编号，还在出的图记的是原来那个：手上有这一轮的也要给。
          for (const board of openBoards()) {
            if ((turn.projectId !== undefined && board.read().projectId === turn.projectId) || board.turns().some(({ turnId }) => turnId === turn.turnId)) board.applyTurn(turn)
          }
          return
        }
        set({ turns: { ...state.turns, [turn.place]: putTurn(state.turns[turn.place], turn) } })
        if (turn.place === 'edit') followEdit(turn)
        if (turn.place === 'video') tellAsked(turn)
        return
      }
      case 'projects-changed': return void loadProjects()
      case 'assets-changed': {
        const { capacity } = event
        if (state.section !== 'assets' && capacity && (!state.assetCapacity || (state.assetCapacity.remaining > 0 && !capacity.remaining))) {
          notify({ text: capacity.remaining ? `「我的素材」还可添加 ${capacity.remaining} 个素材，请及时整理。` : '素材已满，请到「我的素材」另存需要保留的素材，再删除不用的。' })
        }
        if (capacity || state.assetCapacity) set({ assetCapacity: capacity })
        if (state.section === 'assets' || state.section === 'upscale') void loadAssets()
        return
      }
      case 'local-work-finished': return finishLocalWork(event)
      case 'folder-changed': return void checkFolder()
    }
  }

  function open(section: CanvasSection): void {
    // 首次进入绘图页沿用打开画布时的读取，避免一次点击问两遍。视频页的错误提示明确让客户点左栏重读。
    if (section === 'image' || section === 'edit' || section === 'kit' || section === 'board') {
      if (openedPictureTools && !state.options.image.length && shouldRecoverOptions('image')) void loadOptions()
      openedPictureTools = true
    }
    if (section === 'video' && shouldRecoverOptions('video')) void loadOptions()
    // 点左栏的「新画布」会回到没存过的那一张。
    if (section === 'board' && !session) return newBoard()
    set({ section, choosingFolder: false, arrivedNodeId: undefined })
    if (section === 'all') {
      void loadProjects()
      void loadClassic()
    }
    if (section === 'image' || section === 'edit' || section === 'kit' || section === 'video') void loadTurns(section)
    if (section === 'assets' || section === 'upscale') {
      if (section === 'upscale' && state.assetQuery) void searchAssets({})
      else void loadAssets()
    }
    if (section === 'templates') void loadTemplates()
    if (section === 'prompts') void promptShelf.load()
  }

  /** 有没存的马上存，等都存过一遍。存没存上看 `countUnsaved`。 */
  async function saveAll(): Promise<void> {
    await Promise.all([...openBoards()].map((board) => board.flush()))
  }

  function flush(): void {
    void saveAll()
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    picture,
    async retryPicture(assetId: string) {
      if (pictures.problem(assetId) === 'unreadable') await pictures.load(assetId, 'thumbnail')
    },
    clip,
    paintBoard: createBoardPainter(picture, clip, pictures.problem),
    /** 原图有多大。大图、小图哪一份先到都写着。 */
    describePicture: (assetId: string): PictureSize | undefined => pictures.get(assetId, 'preview') ?? pictures.get(assetId, 'thumbnail') ?? state.edit.local.find((version) => version.assetId === assetId),
    /** 更新前只补画板存盘，不重新订阅，也不让离页前的其他操作改用新接口。 */
    renewBackgroundSave(next: CanvasApi) {
      if (connectionLifetime?.signal.aborted) backgroundSaveApi = next
    },
    /** 登录的那一份接口。同一个人续期会换一份，换的时候把没存的先存上、漏掉的结果补回来。 */
    connect(next: CanvasApi) {
      backgroundSaveApi = undefined
      const again = state.overview !== undefined
      openedPictureTools = false
      const replaced = api && api !== next
      api = next
      if (replaced) {
        endOpening()
        set(idleCreations())
      }
      // 接口换过以后，上一份里还在做的本机处理等不到结果了。
      const interrupted = '刚才没有做完，请再试一次。'
      if (state.edit.cutout.running) set({ edit: { ...state.edit, cutout: { running: false, problem: interrupted } } })
      if (state.upscale.running) set({ upscale: { ...state.upscale, running: false, problem: interrupted } })
      connectionLifetime?.abort()
      const lifetime = new AbortController()
      connectionLifetime = lifetime
      lifetime.signal.addEventListener('abort', () => {
        optionRead = undefined
        if (state.readingOptions) set({ readingOptions: false })
      })
      const disconnectPrompts = promptShelf.connect(next)
      const unsubscribe = next.subscribe(handle)
      void start(again)
      return () => {
        if (connectionLifetime === lifetime) endOpening()
        flush()
        lifetime.abort()
        disconnectPrompts()
        unsubscribe()
      }
    },
    retry: () => void start(state.entered),
    checkFolder,
    hasPendingImports: () => importing.size > 0,
    chooseFolder: () => set({ choosingFolder: true }),
    /** 手上有几个画布的样子还没到硬盘上。换人、退出、关软件之前要问。 */
    countUnsaved: () => [...openBoards()].filter((board) => board.isUnsaved()).length,
    saveAll,
    answerUnresolved,
    setOnline,
    retryOptions,
    prepareOptions,
    flush,
    lookForPictures: pictures.lookAgain,
    open,
    select: (task: GenerationTask, selection: GenerationSelection) => set({
      selections: { ...state.selections, [task]: settleSelections(state.options, { ...state.selections, [task]: selection })[task] },
    }),
    clipboard, board, image, video, edit, kit, upscale, assets, templates, prompts,
  }
}
