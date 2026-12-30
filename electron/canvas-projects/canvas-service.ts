import { randomUUID } from 'node:crypto'
import { buildCanvasVideoUrl } from '../ai-asset-protocol'
import type { ImageResolution, MiniMaxVideoResolution } from '../ai-chat-protocol'
import { attachmentName, describeRefusedFiles, type RefusedFile } from '../picked-file'
import { createPendingActions } from '../pending-actions'
import { isRecoveryUuid } from '../recovery-inbox-v1'
import type {
  CanvasAssetImage, CanvasAssetSummary, CanvasClassicImportResult, CanvasClassicProjectSummary, CanvasDomainEvent, CanvasDomainService, CanvasErrorCode, CanvasFeatures,
  CanvasGenerationOptions, CanvasGenerationTask, CanvasProjectSnapshot, CanvasProjectSummary, CanvasSaveResult, CanvasTurn, CanvasTurnPlace,
} from '../ui-bridge/core/canvas-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import { createCanvasBoardStore, withoutRunning, type ListedBoard } from './canvas-board-store'
import type { PictureBilling } from './canvas-charge'
import { attachClassicPictures, classicCanvasName, convertClassicCanvas, type ClassicCanvasProject } from './canvas-classic-import'
import { canvasRevision, findCanvasCover, maximumCanvasNameLength, maximumCanvasNodes, type StoredCanvasProject } from './canvas-document'
import { CanvasFailure, canvasMessages, nameFailure } from './canvas-failure'
import type { CanvasFolder } from './canvas-folder'
import { createCanvasGeneration, type CanvasAccount, type NewOutput, type NewTurn } from './canvas-generation'
import { createCanvasLibrary, maximumPictureBytes, type CanvasPicture } from './canvas-library'
import { buildGenerationOptions, createCanvasModels, resolveCanvasSize, resolveMatchingSize, type CanvasImageModel, type CanvasModelSource } from './canvas-models'
import type { CanvasPictureSender } from './canvas-picture-sender'
import { createCanvasPrompts } from './canvas-prompts'
import { assertWorkingSize, cropPixels, encodePng, normalizeCrop, removePlainBackground } from './canvas-pixels'
import { buildEditPlan, buildKitPlan, describeRecipe, requiredTask, type CanvasPictureDecoder, type PicturePlan } from './canvas-recipes'
import type { CanvasTemplates } from './canvas-templates'
import { buildKitOperationId } from './canvas-turns'
import {
  buildVideoProviders, canvasVideoRatios, canvasVideoSeconds, createCanvasVideoModels, videoMessages, type CanvasVideoModel,
} from './canvas-video-models'
import type { CanvasVideoSender } from './canvas-video-sender'

/**
 * 画布「生成视频」的总开关。用真账号做一条走通、点过头以后才改成 true，改这一处就够：
 * 关着的时候没有入口，不问视频型号，也不接着取以前的视频。
 */
const videoGenerationReady = false

/** 主进程认得的那一次登录。 */
export interface CanvasAccountTicket {
  readonly lease: UiAccountLease
  isCurrent(): boolean
}

/** 系统的选文件、存文件窗口。客户关掉了回空的。 */
export interface CanvasFileDialogs {
  pickPictures(multiple: boolean): Promise<readonly string[]>
  pickSavePath(suggestedName: string): Promise<string | null>
  pickSaveFolder(): Promise<string | null>
  readClipboardPicture(): Promise<Buffer | null>
  readPicture(filePath: string): Promise<{ readonly name: string; readonly bytes: Buffer }>
  /** 客户在另存为窗口里已经同意覆盖。 */
  writePicture(filePath: string, bytes: Buffer): Promise<void>
  /** 放进文件夹里，重名的后面加数字，不盖别的文件。 */
  addPicture(folder: string, name: string, bytes: Buffer): Promise<void>
  /** 视频太大，不读进内存，按文件抄。 */
  copyVideo(source: string, filePath: string): Promise<void>
  addVideo(folder: string, name: string, source: string): Promise<void>
}

export interface CanvasCodec extends CanvasPictureDecoder {
  /** 最长边缩到不超过 `edge`；解不开回 null。 */
  shrink(bytes: Buffer, edge: number): { readonly mimeType: string; readonly bytes: Buffer } | null
}

export interface CanvasClassicSource {
  list(userId: number): Promise<readonly ClassicCanvasProject[]>
  readPicture(userId: number, projectId: string, assetId: string): Promise<Buffer>
}

/** 当前账号那个站的几样服务。每个站各一份，用户编号在两个站上会重复，所以一次活从头到尾只用同一份。 */
export interface CanvasBusiness {
  readonly openFolder: (userId: number) => CanvasFolder
  readonly desk: CanvasAccount['desk']
  readonly sender: CanvasPictureSender
  /** 这个站没有视频接口时是 null。 */
  readonly videoSender: CanvasVideoSender | null
  readonly models: CanvasModelSource
  readonly classic: CanvasClassicSource
}

export interface CanvasServiceOptions {
  readonly captureAccount: () => CanvasAccountTicket | null
  readonly pictureBilling?: PictureBilling
  readonly business: () => CanvasBusiness
  readonly codec: CanvasCodec
  /** 随包带的放大模型；装不上时给 null，入口不显示。 */
  readonly upscale: ((bytes: Buffer, size: { readonly width: number; readonly height: number }, factor: 2 | 4, signal: AbortSignal) => Promise<Buffer>) | null
  readonly dialogs: CanvasFileDialogs
  /** 请系统取一张视频封面；取不出、这个系统没有这一样时回 null。 */
  readonly videoCover: (filePath: string) => Promise<{ readonly mimeType: string; readonly bytes: Buffer } | null>
  readonly templates: CanvasTemplates
  /** 只给测试用，不给就按上面的总开关。 */
  readonly video?: boolean
  /** 只给测试用：素材文件夹用不了时隔多久再看一眼。 */
  readonly folderRetryMs?: number
  readonly saveRetryMs?: number
  now?(): number
  log?(event: string, error: unknown): void
}

/** 自己写的中文说明才给客户看，见 createUpscale 那边的几句。 */
export class CanvasLocalWorkFailed extends Error {}

const thumbnailEdge = 480
const previewEdge = 1_600
const maximumInlineBytes = 3 * 1024 * 1024
const keptThumbnails = 300

const retryable: ReadonlySet<CanvasErrorCode> = new Set(['READ_FAILED', 'WRITE_FAILED', 'FOLDER_NOT_READY', 'IMAGE_GROUP_UNREAD', 'VIDEO_GROUP_UNREAD'])

/** 一张透明的图：这台电脑取不出视频封面时给界面垫着。 */
const noCover = 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA='

function isAssetLookupFailure(error: unknown): error is CanvasFailure {
  return error instanceof CanvasFailure && (error.code === 'NOT_FOUND' || error.code === 'PICTURE_ELSEWHERE')
}

/** 文件名当图片名用，后面的 .png 不要。 */
export function readPictureTitle(fileName: string): string {
  return fileName.replace(/\.(?:png|jpe?g|webp|gif|bmp|avif)$/i, '')
}

export function buildPictureFileName(title: string, extension: string): string {
  const safe = title.replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, ' ').replace(/[. ]+$/g, '').trim()
  // Windows 上这几个名字不能当文件名。有的版本只看第一个点前面那段，`con.txt.png` 一样存不上。
  const refused = !safe || /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i.test(safe)
  return `${refused ? extension === 'mp4' ? '视频' : '图片' : safe}.${extension}`
}

export function createCanvasService(options: CanvasServiceOptions) {
  const now = options.now ?? Date.now
  const boards = createCanvasBoardStore({ shelf: 'projects/v1', now })
  const myTemplates = createCanvasBoardStore({ shelf: 'projects/templates-v1', now })
  const library = createCanvasLibrary({ now })
  const prompts = createCanvasPrompts({ now })
  const models = createCanvasModels(now)
  const videoModels = createCanvasVideoModels(now)
  const listeners = new Set<(event: CanvasDomainEvent) => void>()
  const thumbnails = new Map<string, CanvasAssetImage>()
  const localWork = new Map<string, AbortController>()
  const runCreation = createPendingActions()
  /** 正在抄的旧画布。同一份连着叫两次，后一次等前一次的结果，不再抄一遍图。 */
  const importing = new Map<string, Promise<CanvasClassicImportResult>>()
  /** 正在换账号时停下来的本机处理。没换成的话，界面还等着一句话。 */
  const interruptedWork: { readonly account: Account; readonly workId: string }[] = []
  const generation = createCanvasGeneration({
    library, now, log: options.log, renew, folderRetryMs: options.folderRetryMs, saveRetryMs: options.saveRetryMs,
    pendingBoardTurns: async (folder, projectId) => (await boards.open(folder, projectId)).project.document.pendingTurns,
    boardIds: async (root) => (await boards.listAt(root)).flatMap((board) => board.state === 'ready' ? [board.project.projectId] : []),
  })
  const registering = new Set<{ account: Account; projectId: string; result: Promise<CanvasTurn> }>()

  interface Account extends CanvasAccount {
    readonly lease: UiAccountLease
    readonly business: CanvasBusiness
    emit(event: { readonly type: 'projects-changed' | 'assets-changed' } | { readonly type: 'local-work-finished'; readonly workId: string; readonly asset?: CanvasAssetSummary; readonly customerMessage?: string }): void
  }

  function openAccount(): Account | null {
    const ticket = options.captureAccount()
    if (!ticket) return null
    const { lease } = ticket
    const { sessionRevision } = lease
    const business = options.business()
    const folder = business.openFolder(lease.userId)
    // 同一个人重新登录过，凭证还是他的，文件夹这一份却已经作废了：也算不是当前的，要重新开一份再写。
    function isCurrent(): boolean {
      if (!ticket!.isCurrent()) return false
      try {
        folder.assertCurrent()
        return true
      } catch {
        return false
      }
    }
    function send(event: CanvasDomainEvent): void {
      if (!isCurrent()) return
      for (const listener of listeners) listener(event)
    }
    return {
      lease, business, userId: lease.userId, folder, desk: business.desk, download: business.sender.download,
      pictureBilling: lease.siteId === 'xm' ? options.pictureBilling : undefined,
      sameSession: () => isCurrent() && ticket.lease.sessionRevision === sessionRevision,
      collectVideo: features.video ? business.videoSender?.collect ?? null : null,
      isCurrent,
      emit: (event) => send({ ...event, sessionRevision }),
      turnChanged: (turn) => send({ type: 'turn-changed', sessionRevision, turn }),
      assetsChanged: (capacity) => send({ type: 'assets-changed', sessionRevision, ...(capacity && { capacity }) }),
    }
  }

  /** 两个站上的用户编号会重复，要连站一起比。 */
  function isSameUser(left: CanvasAccount, right: CanvasAccount): boolean {
    return left.userId === right.userId && left.desk === right.desk
  }

  function renew(account: CanvasAccount): Account | null {
    const current = openAccount()
    return current && isSameUser(current, account) ? current : null
  }

  async function folderReady(account: Account): Promise<boolean> {
    try {
      await account.folder.read(async () => undefined)
      return true
    } catch {
      return false
    }
  }

  function failure(code: CanvasErrorCode, customerMessage: string): UiResult<never, CanvasErrorCode> {
    return { ok: false, error: { code, customerMessage, retryable: retryable.has(code), actionHint: retryable.has(code) ? 'retry' : 'none' } }
  }

  /** 每个方法都走这里：没登录、中途换了账号、文件夹用不了、说得清的失败，各回各的。系统原话只进日志。 */
  async function answer<T>(
    action: string, fallback: 'READ_FAILED' | 'WRITE_FAILED', work: (account: Account) => Promise<T>,
  ): Promise<UiResult<T, CanvasErrorCode>> {
    const account = openAccount()
    // 公用部分已经挡住没登录的，走到这里是刚好在换账号。
    if (!account) throw new Error('账号正在切换')
    try {
      const data = await work(account)
      if (!account.isCurrent()) throw new Error('账号正在切换')
      return { ok: true, data }
    } catch (error) {
      if (!account.isCurrent()) throw new Error('账号正在切换')
      if (error instanceof CanvasFailure) return failure(error.code, error.message)
      options.log?.(`canvas.${action}.failed`, error)
      if (!await folderReady(account)) {
        return failure('FOLDER_NOT_READY', account.folder.isMoving() ? canvasMessages.folderMoving : canvasMessages.folderNotReady)
      }
      return failure(fallback, fallback === 'READ_FAILED' ? canvasMessages.readFailed : canvasMessages.writeFailed)
    }
  }

  const read = <T>(action: string, work: (account: Account) => Promise<T>) => answer(action, 'READ_FAILED', work)
  const write = <T>(action: string, work: (account: Account) => Promise<T>) => answer(action, 'WRITE_FAILED', work)

  /** 这三种写入每次都会新建一份。按登录、动作和原件分开，别让另一个画布也得等。 */
  function createOnce<T>(action: string, sourceId: string, work: (account: Account) => Promise<T>) {
    return write(action, (account) => runCreation(`${modelOwner(account)}/${action}/${sourceId}`, () => work(account), () => {
      throw new CanvasFailure('STILL_RUNNING', '正在处理，请稍等。')
    }))
  }

  // 窗口可能在读型号、参考图时重开。此时盘上还没有这次重试，不能让新窗口据此判定未受理。
  function registerImages(projectId: string | undefined, work: (account: Account) => Promise<CanvasTurn>) {
    return write('generate', async (account) => {
      if (!projectId) return work(account)
      const entry = { account, projectId, result: work(account) }
      registering.add(entry)
      try {
        return await entry.result
      } finally {
        registering.delete(entry)
      }
    })
  }

  /** 查记录、另存副本都只等这张画布已经开始的登记，不等出图。登记失败也要读回原来的格子。 */
  async function waitForRegistrations(account: Account, projectId: string): Promise<void> {
    const earlier = [...registering].filter((entry) => entry.projectId === projectId && isSameUser(entry.account, account))
    await Promise.allSettled(earlier.map((entry) => entry.result))
  }

  function summarize(board: ListedBoard): CanvasProjectSummary {
    if (board.state !== 'ready') {
      return {
        projectId: board.projectId, name: board.state === 'damaged' ? '打不开的画布' : '更新版本存的画布',
        createdAt: board.modifiedAt, updatedAt: board.modifiedAt, nodeCount: 0, problem: board.state,
      }
    }
    const { projectId, name, createdAt, updatedAt, document } = board.project
    const coverAssetId = findCanvasCover(document)
    return { projectId, name, createdAt, updatedAt, nodeCount: document.nodes.length, ...(coverAssetId ? { coverAssetId } : {}) }
  }

  function snapshot(project: StoredCanvasProject, fromBackup = false): CanvasProjectSnapshot {
    const { projectId, name, updatedAt, document } = project
    return { projectId, name, updatedAt, revision: canvasRevision(document), document, ...(fromBackup ? { restoredFromBackup: true as const } : {}) }
  }

  function saved({ projectId, updatedAt, document }: StoredCanvasProject): CanvasSaveResult {
    return { projectId, revision: canvasRevision(document), updatedAt }
  }

  function modelOwner({ lease }: Account): string {
    return `${lease.siteId}/${lease.userId}/${lease.sessionRevision}`
  }

  function modelSourceFor(account: Account, prepareForGeneration = false): CanvasModelSource {
    const source = account.business.models
    return {
      listGroups: () => source.listGroups(),
      listModels(group) {
        // 分组名单回来时可能已换人。再读下一组之前就停下，不能等整份结果回来才作废。
        if (!account.isCurrent()) throw new Error('账号正在切换')
        return prepareForGeneration && source.prepareModels ? source.prepareModels(group) : source.listModels(group)
      },
    }
  }

  function requireModel(account: Account, modelId: string, task: CanvasGenerationTask): Promise<CanvasImageModel> {
    return models.require(modelOwner(account), modelSourceFor(account, true), modelId, task)
  }

  function requireResolution<T extends ImageResolution | MiniMaxVideoResolution>(model: { readonly resolutions: readonly T[] }, value: string | undefined): T | undefined {
    if (value === undefined) return model.resolutions[0]
    const found = model.resolutions.find((resolution) => resolution === value)
    if (!found) throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型不支持这个清晰度，请换一档再试。')
    return found
  }

  async function readAll(account: Account, assetIds: readonly string[]): Promise<CanvasPicture[]> {
    const pictures: CanvasPicture[] = []
    for (const assetId of assetIds) pictures.push(await library.read(account.folder, assetId))
    return pictures
  }

  interface Start {
    readonly turn: Omit<NewTurn, 'modelId' | 'modelName'>
    readonly model: CanvasImageModel
    readonly startNew: boolean
    readonly retryOutputId?: string
    /** 套图按商品图认上一次，见 buildKitOperationId。 */
    readonly productSha256?: string
    readonly plans: readonly (PicturePlan & { readonly kitItem?: NewOutput['kitItem'] })[]
  }

  /** 重做哪一次：没带就是新的一次，带了却找不到就不发。 */
  async function findRetry(account: Account, { place, projectId }: Pick<NewTurn, 'place' | 'projectId'>, retryOutputId: string | undefined) {
    if (!retryOutputId) return null
    const earlier = await generation.findEarlier(account, place, projectId, retryOutputId)
    if (!earlier) throw new CanvasFailure('NOT_FOUND', '没有找到这一次生成。')
    return earlier
  }

  async function begin(account: Account, start: Start): Promise<CanvasTurn> {
    const { turn, model, plans, startNew, retryOutputId, productSha256 } = start
    const earlier = await findRetry(account, turn, retryOutputId)
    return generation.start(account, { ...turn, modelId: model.id, modelName: model.name }, startNew, earlier?.deskProjectId, async (deskProjectId) => plans.map(({ kitItem, ...plan }, index) => {
      const outputId = randomUUID()
      const kitOperation = kitItem && productSha256 ? buildKitOperationId(deskProjectId, productSha256, kitItem) : null
      return {
        outputId, kitItem, operationId: kitOperation ?? (index === 0 && earlier ? earlier.operationId : outputId),
        send: (context) => account.business.sender.send({ ...plan, userId: account.userId, group: model.group, model: model.id }, context),
      }
    }))
  }

  /** 同一个点击编号已经登记过：直接交回那一轮，不再读图、不再问型号。 */
  async function startedBefore(account: Account, turnId: string, place: CanvasTurnPlace, projectId: string | null, startNew = false): Promise<CanvasTurn | null> {
    return (await generation.list(account, place, projectId, { turnId, startNew: startNew === true })).find((turn) => turn.turnId === turnId) ?? null
  }

  async function importClassic(account: Account, classicId: string): Promise<CanvasClassicImportResult> {
    const project = (await account.business.classic.list(account.userId)).find(({ id }) => id === classicId)
    if (!project) throw new CanvasFailure('NOT_FOUND', canvasMessages.projectMissing)
    const converted = convertClassicCanvas(project)
    if (!converted) throw new CanvasFailure('LIMIT_REACHED', `这个画布的内容超过了 ${maximumCanvasNodes} 个，新画布放不下。`)
    const assets = new Map<string, string>()
    const copied = new Map<string, string>()
    // 同一张原图可以出现在几格里。先给每张原图留一个位置，避免导入到一半被上传占满。
    const slots = new Map([...new Set(converted.pictures.values())].map((id) => [id, randomUUID()]))
    const reserved = [...slots.values()]
    await library.reserve(account.folder, reserved, account.assetsChanged)
    try {
      for (const [nodeId, classicAssetId] of converted.pictures) {
        if (!account.isCurrent()) throw new Error('账号正在切换')
        const known = copied.get(classicAssetId)
        if (known) {
          assets.set(nodeId, known)
          continue
        }
        try {
          const bytes = await account.business.classic.readPicture(account.userId, project.id, classicAssetId)
          const title = converted.document.nodes.find(({ id }) => id === nodeId)?.title ?? '图片'
          const { assetId } = await addPicture(account, bytes, title, 'imported', slots.get(classicAssetId))
          copied.set(classicAssetId, assetId)
          assets.set(nodeId, assetId)
        } catch (error) {
          if (error instanceof CanvasFailure && error.code === 'LIMIT_REACHED') throw error
          // 原图不在了、读不出来：留一个空格子，别的照样带过来。
          account.folder.assertCurrent()
          options.log?.('canvas.classic-picture.missing', error)
        }
      }
    } finally {
      await library.release(account.folder, reserved, account.assetsChanged)
    }
    const created = await boards.create(account.folder, converted.name, attachClassicPictures(converted.document, assets), project.id)
    account.emit({ type: 'projects-changed' })
    return { project: summarize({ state: 'ready', project: created }), skippedNodes: converted.skippedNodes, missingAssets: converted.pictures.size - assets.size }
  }

  async function imageOptions(account: Account, catalog: CanvasModelSource): Promise<CanvasGenerationOptions> {
    try {
      const list = await models.catalog(modelOwner(account), catalog)
      const options = buildGenerationOptions(list.models)
      return list.incomplete ? { ...options, imageGroupsIncomplete: true } : options
    } catch (error) {
      if (error instanceof CanvasFailure && error.code === 'IMAGE_GROUP_UNREAD') return { image: [], video: [], imageGroupsIncomplete: true }
      throw error
    }
  }

  /** 能用的视频模型，或者为什么一个都没有。读不出来只影响视频这一页，图片照样能出。 */
  async function videoOptions(account: Account): Promise<Pick<CanvasGenerationOptions, 'video' | 'videoUnavailable' | 'videoGroupsIncomplete'>> {
    if (!features.video) return { video: [] }
    if (!account.collectVideo) return { video: [], videoUnavailable: videoMessages.accountUnsupported }
    try {
      const list = await videoModels.catalog(modelOwner(account), modelSourceFor(account))
      const video = buildVideoProviders(list.models)
      if (!video.length) return { video, videoUnavailable: videoMessages.noModel }
      return list.incomplete ? { video, videoGroupsIncomplete: true } : { video }
    } catch (error) {
      if (!account.isCurrent()) throw error
      if (error instanceof CanvasFailure && (error.code === 'VIDEO_GROUP_UNREAD' || error.code === 'READ_FAILED')) {
        // 唯一有视频型号的那组也可能正好没读到。左栏仍给重读入口，空页保留原来的操作说明。
        const videoUnavailable = error.code === 'VIDEO_GROUP_UNREAD' ? error.message : videoMessages.modelsNotReadPage
        return { video: [], videoUnavailable, videoGroupsIncomplete: true }
      }
      if (!(error instanceof CanvasFailure)) options.log?.('canvas.video-models.failed', error)
      return { video: [], videoUnavailable: videoMessages.modelsNotReadPage, videoGroupsIncomplete: true }
    }
  }

  function remember(key: string, image: CanvasAssetImage): void {
    thumbnails.set(key, image)
    if (thumbnails.size > keptThumbnails) thumbnails.delete(thumbnails.keys().next().value!)
  }

  function render({ assetId, bytes, mimeType, width, height }: CanvasPicture, edge: number): CanvasAssetImage {
    const small = Math.max(width, height) <= edge && bytes.length <= maximumInlineBytes
    const shown = small ? { bytes, mimeType } : options.codec.shrink(bytes, edge) ?? (bytes.length <= maximumPictureBytes / 4 ? { bytes, mimeType } : null)
    if (!shown) throw new CanvasFailure('PICTURE_UNSUPPORTED', '这张图片太大，暂时显示不出来。')
    return { assetId, dataUrl: `data:${shown.mimeType};base64,${shown.bytes.toString('base64')}`, width, height }
  }

  async function renderVideoCover(account: Account, assetId: string): Promise<CanvasAssetImage> {
    const { width, height, durationSeconds } = await library.measureVideo(account.folder, assetId)
    const cover = await library.openVideo(account.folder, assetId, (_handle, _bytes, filePath) => options.videoCover(filePath))
    return {
      assetId, dataUrl: cover ? `data:${cover.mimeType};base64,${cover.bytes.toString('base64')}` : noCover, width, height,
      video: { mediaUrl: buildCanvasVideoUrl(assetId), ...(durationSeconds ? { durationSeconds } : {}) },
    }
  }

  async function renderAsset(account: Account, assetId: string, edge: number): Promise<CanvasAssetImage> {
    try {
      return render(await library.read(account.folder, assetId), edge)
    } catch (error) {
      // 一块旧盘离线时，没查到图片也会报「在原来的文件夹」。视频可能就在另一块接着的旧盘上。
      if (!isAssetLookupFailure(error)) throw error
      return renderVideoCover(account, assetId).catch(async (problem: unknown) => {
        if (!isAssetLookupFailure(problem)) throw problem
        // 只有一路指向旧盘时，按对象索引说。两路都指向旧盘时再查清单，单凭编号分不出图片和视频。
        if (error.code !== problem.code) throw error.code === 'PICTURE_ELSEWHERE' ? error : problem
        const known = await library.describe(account.folder, assetId).catch(() => null)
        if (!known && error.code === 'PICTURE_ELSEWHERE') throw new CanvasFailure(error.code, canvasMessages.assetElsewhere)
        throw known?.kind === 'video' ? problem : error
      })
    }
  }

  interface Export {
    readonly name: string
    save(filePath: string): Promise<void>
    add(folder: string): Promise<void>
  }

  /** 读得出来才往下走：文件不见了，不用先让客户选半天存到哪里。 */
  async function openExport(account: Account, assetId: string): Promise<Export> {
    // 清单可能正被占用，仍可按编号核验并另存原图。标题读不到就用默认名。
    const known = await library.describe(account.folder, assetId).catch(() => {
      account.folder.assertCurrent()
      return null
    })
    const { dialogs } = options
    async function openVideoExport(title: string): Promise<Export> {
      const name = buildPictureFileName(title, 'mp4')
      const withFile = (use: (source: string) => Promise<void>) => library.openVideo(account.folder, assetId, (_handle, _bytes, filePath) => use(filePath))
      await withFile(async () => undefined)
      return {
        name, save: (filePath) => withFile((source) => dialogs.copyVideo(source, filePath)), add: (folder) => withFile((source) => dialogs.addVideo(folder, name, source)),
      }
    }

    if (known?.kind === 'video') return openVideoExport(known.title)
    try {
      const { bytes, extension } = await library.read(account.folder, assetId)
      const name = buildPictureFileName(known?.title ?? '图片', extension)
      return { name, save: (filePath) => dialogs.writePicture(filePath, bytes), add: (folder) => dialogs.addPicture(folder, name, bytes) }
    } catch (error) {
      // 旧盘上的作品或太早的作品不在当前清单里，跟预览一样，只在找不到图片时再查视频。
      if (known || !(error instanceof CanvasFailure) || error.code !== 'NOT_FOUND') throw error
      return openVideoExport('视频').catch((problem: unknown) => {
        if (problem instanceof CanvasFailure && problem.code === 'NOT_FOUND') throw error
        throw problem
      })
    }
  }

  async function addPicture(account: Account, bytes: Buffer, title: string, origin: 'imported' | 'local' | 'edited', slot?: string): Promise<CanvasAssetSummary> {
    const projectId = await account.desk.standaloneProject(account.userId)
    return library.add(account.folder, projectId, bytes, { title, origin, slot, onAdded: account.assetsChanged })
  }

  async function titleOf(account: Account, assetId: string): Promise<string> {
    return (await library.describe(account.folder, assetId))?.title ?? '图片'
  }

  /** 本机处理先回编号，慢慢做；做完、没做成都发一次事件。换了账号就不要了。 */
  function startLocalWork(account: Account, suffix: string, assetId: string, work: (picture: CanvasPicture, signal: AbortSignal) => Promise<Buffer>): { readonly workId: string } {
    if (localWork.size >= 3) throw new CanvasFailure('LIMIT_REACHED', '还有图片在处理，做完再试。')
    const workId = randomUUID()
    const controller = new AbortController()
    localWork.set(workId, controller)
    void (async () => {
      try {
        const picture = await library.read(account.folder, assetId)
        controller.signal.throwIfAborted()
        const bytes = await work(picture, controller.signal)
        controller.signal.throwIfAborted()
        const asset = await addPicture(account, bytes, `${await titleOf(account, assetId)} ${suffix}`, 'local')
        account.emit({ type: 'local-work-finished', workId, asset })
      } catch (error) {
        if (!account.isCurrent()) {
          interruptedWork.push({ account, workId })
          return
        }
        if (!(error instanceof CanvasFailure || error instanceof CanvasLocalWorkFailed)) options.log?.('canvas.local-work.failed', error)
        account.emit({
          type: 'local-work-finished', workId,
          customerMessage: error instanceof CanvasFailure || error instanceof CanvasLocalWorkFailed ? error.message : '没有处理好，请稍后再试。',
        })
      } finally {
        localWork.delete(workId)
      }
    })()
    return { workId }
  }

  const features: CanvasFeatures = {
    image: true, video: options.video ?? videoGenerationReady, kit: true, upscale: options.upscale !== null, cutout: true, prompts: true, templates: true, assistant: true,
    classicImport: true,
  }

  const service: CanvasDomainService = {
    getOverview: () => read('overview', async (account) => ({ features, folderReady: await folderReady(account), maximumNodes: maximumCanvasNodes })),

    listProjects: () => read('projects', async (account) => (await boards.list(account.folder))
      .filter((board) => board.state !== 'ready' || !board.project.deletedAt).map(summarize)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))),
    createProject: ({ name, turnsFrom }) => write('project-create', async (account) => {
      if (turnsFrom) await waitForRegistrations(account, turnsFrom)
      const project = await boards.create(account.folder, name, { nodes: [], edges: [] })
      if (turnsFrom) {
        try {
          await generation.copyTurns(account, turnsFrom, project.projectId)
        } catch (error) {
          // 少了记录，没查清的图就会再扣一次费：不留下这张，请客户再试。
          await boards.remove(account.folder, project.projectId).catch((problem: unknown) => options.log?.('canvas.project-create.left-over', problem))
          throw error
        }
      }
      account.emit({ type: 'projects-changed' })
      return snapshot(project)
    }),
    openProject: ({ projectId }) => read('project-open', async (account) => {
      const { project, fromBackup } = await boards.open(account.folder, projectId)
      return snapshot(project, fromBackup)
    }),
    // 界面隔一会儿就存一次，不为这个让列表跟着重读；改名、新建、删除才发 projects-changed。
    saveProject: ({ projectId, baseRevision, document }) => write('project-save', async (account) => (
      saved(await boards.save(account.folder, projectId, baseRevision, document))
    )),
    renameProject: ({ projectId, name }) => write('project-rename', async (account) => {
      const project = await boards.rename(account.folder, projectId, name)
      account.emit({ type: 'projects-changed' })
      return saved(project)
    }),
    duplicateProject: ({ projectId }) => createOnce('project-duplicate', projectId, async (account) => {
      const project = await boards.duplicate(account.folder, projectId)
      account.emit({ type: 'projects-changed' })
      return summarize({ state: 'ready', project })
    }),
    deleteProject: ({ projectId }) => write('project-delete', async (account) => {
      await boards.remove(account.folder, projectId)
      account.emit({ type: 'projects-changed' })
      return null
    }),
    restoreProject: ({ projectId }) => write('project-restore', async (account) => {
      const project = await boards.restore(account.folder, projectId)
      account.emit({ type: 'projects-changed' })
      return summarize({ state: 'ready', project })
    }),

    listClassicProjects: () => read('classic-list', async (account) => {
      const [classic, listed] = await Promise.all([account.business.classic.list(account.userId), boards.list(account.folder)])
      const imported = new Map(listed.flatMap((board) => board.state === 'ready' && board.project.classicId && !board.project.deletedAt
        ? [[board.project.classicId, board.project.projectId] as const] : []))
      return classic.filter(({ archivedAt }) => !archivedAt).map(({ id, updatedAt, workflow }): CanvasClassicProjectSummary => ({
        classicId: id, name: classicCanvasName(workflow), updatedAt, nodeCount: Array.isArray(workflow.nodes) ? workflow.nodes.length : 0,
        ...(imported.has(id) ? { importedProjectId: imported.get(id) } : {}),
      })).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    }),
    importClassicProject: ({ classicId }) => write('classic-import', (account) => {
      const key = `${modelOwner(account)}/${classicId}`
      const pending = importing.get(key)
      if (pending) return pending
      const work = importClassic(account, classicId).finally(() => importing.delete(key))
      importing.set(key, work)
      return work
    }),

    listAssets: ({ cursor, limit, ...query }) => read('assets', (account) => library.list(account.folder, cursor, limit, query)),
    getAssetImage: ({ assetId, size }) => read('asset-image', async (account) => {
      const key = `${modelOwner(account)}/${assetId}`
      const known = size === 'thumbnail' ? thumbnails.get(key) : undefined
      if (known) return known
      const image = await renderAsset(account, assetId, size === 'thumbnail' ? thumbnailEdge : previewEdge)
      if (size === 'thumbnail' && image.dataUrl !== noCover && account.isCurrent()) remember(key, image)
      return image
    }),
    importPictures: ({ source, multiple }) => write('import', async (account) => {
      if (source === 'clipboard') {
        const bytes = await options.dialogs.readClipboardPicture()
        if (!bytes) throw new CanvasFailure('NOT_FOUND', '剪贴板里没有图片。')
        return { assets: [await addPicture(account, bytes, '粘贴的图片', 'imported')], skipped: 0 }
      }
      const paths = await options.dialogs.pickPictures(multiple)
      if (!paths.length) throw new CanvasFailure('CANCELLED', '没有选图片。')
      if (paths.length > 50) throw new CanvasFailure('LIMIT_REACHED', '一次最多选 50 张。')
      if (!account.isCurrent()) throw new Error('账号正在切换')
      await library.requireRoom(account.folder, paths.length)
      const assets: CanvasAssetSummary[] = []
      const refused: RefusedFile[] = []
      const failures: CanvasFailure[] = []
      for (const filePath of paths) {
        const shown = attachmentName(filePath)
        try {
          const { name, bytes } = await options.dialogs.readPicture(filePath)
          assets.push(await addPicture(account, bytes, readPictureTitle(name), 'imported'))
        } catch (error) {
          if (!(error instanceof CanvasFailure)) throw error
          failures.push(error)
          refused.push({ name: shown, reason: nameFailure(error, shown).message })
        }
      }
      // 选了一大堆都不行时，全念出来一条提示放不下。
      if (!assets.length && failures.length) throw new CanvasFailure(failures[failures.length - 1].code, [...new Set(refused.map(({ reason }) => reason))].slice(0, 2).join(''))
      // 文件夹、硬盘出了问题的不能说成图片打不开。
      const reason = failures.find(({ code }) => code !== 'PICTURE_UNSUPPORTED')?.message ?? describeRefusedFiles(refused)
      return { assets, skipped: paths.length - assets.length, ...(reason && { skippedReason: reason }) }
    }),
    importPictureBytes: ({ name, bytes }) => write('import-bytes', (account) => (
      addPicture(account, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), readPictureTitle(name), 'imported').catch((error: unknown) => {
        throw error instanceof CanvasFailure ? nameFailure(error, attachmentName(name)) : error
      })
    )),
    exportPictures: ({ assetIds }) => write('export', async (account) => {
      if (assetIds.length === 1) {
        const work = await openExport(account, assetIds[0])
        const target = await options.dialogs.pickSavePath(work.name)
        if (!target) throw new CanvasFailure('CANCELLED', '没有保存。')
        account.folder.assertCurrent()
        await work.save(target)
        return { saved: 1, failed: 0 }
      }
      const folder = await options.dialogs.pickSaveFolder()
      if (!folder) throw new CanvasFailure('CANCELLED', '没有保存。')
      let saved = 0
      let problem: unknown = null
      for (const assetId of assetIds) {
        try {
          const work = await openExport(account, assetId)
          account.folder.assertCurrent()
          await work.add(folder)
          saved += 1
        } catch (error) {
          // 一张没成接着存下一张；换了账号就停。
          if (!account.isCurrent()) throw error
          options.log?.('canvas.export-picture.failed', error)
          problem = error
        }
      }
      if (!saved) throw problem
      return { saved, failed: assetIds.length - saved }
    }),
    removeAsset: ({ assetId }) => write('asset-remove', async (account) => {
      await library.setRemoved(account.folder, assetId, true)
      account.assetsChanged()
      return null
    }),
    restoreAsset: ({ assetId }) => write('asset-restore', async (account) => {
      await library.setRemoved(account.folder, assetId, false)
      account.assetsChanged()
      return null
    }),

    getGenerationOptions: (input) => read('models', async (account) => {
      const catalog = modelSourceFor(account, input?.prepareForGeneration === true)
      const [image, video] = await Promise.all([imageOptions(account, catalog), videoOptions(account)])
      return { ...image, ...video }
    }),
    listTurns: ({ place, projectId }) => read('turns', async (account) => {
      if (place === 'board') {
        if (!projectId) throw new CanvasFailure('NOT_FOUND', canvasMessages.projectMissing)
        await waitForRegistrations(account, projectId)
      }
      return generation.list(account, place, place === 'board' ? projectId! : null)
    }),
    generateImages: (input) => registerImages(input.projectId, async (account) => {
      const { clientRequestId, projectId, prompt, count, referenceAssetIds } = input
      const place = projectId ? 'board' : 'image'
      const before = await startedBefore(account, clientRequestId, place, projectId ?? null, input.startNew)
      if (before) return before
      if (projectId) await boards.open(account.folder, projectId)
      const model = await requireModel(account, input.modelId, referenceAssetIds.length ? 'edit' : 'image')
      const resolution = requireResolution(model, input.resolution)
      const pictures = await readAll(account, referenceAssetIds)
      // 带了参考图又没选比例，就照第一张的形状做，不强行裁成方的。
      const shape = input.ratio === undefined ? pictures[0] : undefined
      const ratio = model.automaticRatio || shape ? null : input.ratio ?? '1:1'
      const size = shape && !model.automaticRatio ? resolveMatchingSize(model, shape.width, shape.height, resolution) : ratio === null ? undefined : resolveCanvasSize(ratio) ?? undefined
      if (ratio !== null && !size) throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型不支持这个比例，请换一个再试。')
      const sources = pictures.map(({ bytes }) => bytes)
      return begin(account, {
        turn: { turnId: clientRequestId, place, projectId: projectId ?? null, prompt, ratio, resolution: resolution ?? null, referenceAssetIds },
        model, startNew: input.startNew === true, retryOutputId: input.retryOutputId,
        plans: Array.from({ length: count }, () => ({ prompt, size, resolution, sources })),
      })
    }),
    editImage: (input) => write('edit', async (account) => {
      const { clientRequestId, assetId, recipe, count } = input
      const before = await startedBefore(account, clientRequestId, 'edit', null, input.startNew)
      if (before) return before
      const model = await requireModel(account, input.modelId, requiredTask(recipe))
      const resolution = requireResolution(model, input.resolution)
      const source = await library.read(account.folder, assetId)
      const backgroundId = recipe.tool === 'background' ? recipe.backgroundAssetId : undefined
      const background = backgroundId ? await library.read(account.folder, backgroundId) : null
      const plan = await buildEditPlan(recipe, source, background, model, resolution, options.codec)
      return begin(account, {
        turn: {
          turnId: clientRequestId, place: 'edit', projectId: null, prompt: describeRecipe(recipe), ratio: null, resolution: resolution ?? null,
          referenceAssetIds: [assetId, ...(backgroundId ? [backgroundId] : [])],
        },
        model, startNew: input.startNew === true, retryOutputId: input.retryOutputId, plans: Array.from({ length: count }, () => plan),
      })
    }),
    generateKit: (input) => write('kit', async (account) => {
      const { clientRequestId, productAssetId, styleAssetId, items } = input
      const before = await startedBefore(account, clientRequestId, 'kit', null, input.startNew)
      if (before) return before
      const model = await requireModel(account, input.modelId, 'edit')
      const resolution = requireResolution(model, input.resolution)
      const product = await library.read(account.folder, productAssetId)
      const style = styleAssetId ? await library.read(account.folder, styleAssetId) : null
      return begin(account, {
        turn: {
          turnId: clientRequestId, place: 'kit', projectId: null, prompt: '商品套图', ratio: null, resolution: resolution ?? null,
          referenceAssetIds: [productAssetId, ...(styleAssetId ? [styleAssetId] : [])],
        },
        model, startNew: input.startNew === true, productSha256: product.sha256, plans: items.map((kitItem) => ({ ...buildKitPlan(kitItem, product, style, model, resolution), kitItem })),
      })
    }),
    generateVideo: (input) => write('video', async (account) => {
      const { clientRequestId, prompt, ratio, seconds, firstFrameAssetId, lastFrameAssetId } = input
      const { videoSender } = account.business
      if (!features.video || !videoSender) throw new CanvasFailure('MODEL_UNAVAILABLE', videoMessages.accountUnsupported)
      const before = await startedBefore(account, clientRequestId, 'video', null)
      if (before) return before
      const model: CanvasVideoModel = await videoModels.require(modelOwner(account), modelSourceFor(account), input.modelId)
      const resolution = requireResolution(model, input.resolution)
      // 秒数决定扣多少钱。这几档每个列出来的型号都收，见 describeVideoModel；别的一律不发，也不换成相近的。
      if (!canvasVideoSeconds.includes(seconds)) throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型不支持这个时长，请换一档再试。')
      if (!canvasVideoRatios.includes(ratio)) throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型不支持这个比例，请换一个再试。')
      if (lastFrameAssetId && !model.lastFrame) throw new CanvasFailure('MODEL_UNAVAILABLE', '这个模型不能带尾帧，请换一个再试。')
      const referenceAssetIds = [firstFrameAssetId, lastFrameAssetId].filter((assetId) => assetId !== undefined)
      const frames = (await readAll(account, referenceAssetIds)).map(({ bytes }) => bytes)
      const turn: NewTurn = {
        turnId: clientRequestId, place: 'video', projectId: null, prompt, modelId: model.id, modelName: model.fullName, ratio, resolution: resolution ?? null, referenceAssetIds,
        video: { group: model.group, seconds, ...(firstFrameAssetId ? { firstFrameAssetId } : {}), ...(lastFrameAssetId ? { lastFrameAssetId } : {}) },
      }
      const earlier = await findRetry(account, turn, input.retryOutputId)
      return generation.start(account, turn, input.startNew === true, earlier?.deskProjectId, async () => {
        const outputId = randomUUID()
        return [{
          outputId, operationId: earlier?.operationId ?? outputId,
          send: (context) => videoSender.send({ userId: account.userId, model, prompt, seconds, ratio, resolution, frames }, context),
        }]
      })
    }),
    stopTurn: ({ turnId, projectId, outputId }) => write('stop', async (account) => {
      const board = projectId ?? null
      return generation.stop(account, turnId, await generation.findPlace(account, turnId, board), board, outputId)
    }),
    checkOutput: ({ turnId, outputId, projectId, checkCharge }) => write('check', async (account) => {
      const board = projectId ?? null
      const place = await generation.findPlace(account, turnId, board, outputId)
      return generation.check(account, turnId, outputId, place, board, checkCharge === true)
    }),

    cropPicture: ({ assetId, box }) => write('crop', async (account) => {
      const picture = await library.read(account.folder, assetId)
      assertWorkingSize(picture.width, picture.height)
      const pixels = options.codec.decode(picture.bytes)
      if (!pixels) throw new CanvasFailure('PICTURE_UNSUPPORTED', '这张图片的格式暂时不能裁剪，请换成 PNG 或 JPG。')
      const area = normalizeCrop(box, pixels.width, pixels.height)
      if (!area) throw new CanvasFailure('PICTURE_UNSUPPORTED', '请先选好要留下的部分。')
      return addPicture(account, await encodePng(cropPixels(pixels, area)), `${await titleOf(account, assetId)} 裁剪`, 'local')
    }),
    cutoutPicture: ({ assetId }) => write('cutout', async (account) => startLocalWork(account, '抠图', assetId, async (picture) => {
      assertWorkingSize(picture.width, picture.height)
      const pixels = options.codec.decode(picture.bytes)
      if (!pixels) throw new CanvasFailure('PICTURE_UNSUPPORTED', '这张图片的格式暂时不能抠图，请换成 PNG 或 JPG。')
      const cut = await removePlainBackground(pixels)
      if (!cut) throw new CanvasFailure('PICTURE_UNSUPPORTED', '本机抠图只适合纯色背景，这张的背景比较复杂。可以用「更换背景」。')
      return encodePng(cut)
    })),
    upscalePicture: ({ assetId, factor }) => write('upscale', async (account) => {
      const { upscale } = options
      if (!upscale) throw new CanvasFailure('PICTURE_UNSUPPORTED', '这台电脑上暂时不能放大图片。')
      return startLocalWork(account, `放大 ${factor} 倍`, assetId, ({ bytes, width, height }, signal) => upscale(bytes, { width, height }, factor, signal))
    }),

    listTemplates: () => read('templates', async (account) => {
      const mine = (await myTemplates.list(account.folder)).flatMap((board) => board.state === 'ready' && !board.project.deletedAt ? [board.project] : [])
      return [
        ...(await options.templates.list(account.lease.siteId)).map(({ templateId, title, description }) => ({ templateId, origin: 'official' as const, title, description })),
        ...mine.sort((left, right) => right.createdAt.localeCompare(left.createdAt)).map((project) => {
          const coverAssetId = findCanvasCover(project.document)
          return { templateId: project.projectId, origin: 'mine' as const, title: project.name, savedAt: project.createdAt, ...(coverAssetId ? { coverAssetId } : {}) }
        }),
      ]
    }),
    useTemplate: ({ templateId }) => createOnce('template-use', templateId, async (account) => {
      const official = await options.templates.open(account.lease.siteId, templateId)
      const source = official ?? (isRecoveryUuid(templateId) ? await myTemplates.open(account.folder, templateId).then(({ project }) => ({ title: project.name, document: project.document })) : null)
      if (!source) throw new CanvasFailure('NOT_FOUND', '没有找到这个模板。')
      const name = [...source.title].slice(0, maximumCanvasNameLength).join('').trim()
      const project = await boards.create(account.folder, name, source.document)
      account.emit({ type: 'projects-changed' })
      return snapshot(project)
    }),
    saveTemplate: ({ projectId, name }) => createOnce('template-save', projectId, async (account) => {
      const { project } = await boards.open(account.folder, projectId)
      const template = await myTemplates.create(account.folder, name, withoutRunning(project.document))
      const coverAssetId = findCanvasCover(template.document)
      return { templateId: template.projectId, origin: 'mine' as const, title: template.name, savedAt: template.createdAt, ...(coverAssetId ? { coverAssetId } : {}) }
    }),
    deleteTemplate: ({ templateId }) => write('template-delete', async (account) => {
      await myTemplates.remove(account.folder, templateId)
      return null
    }),

    listPrompts: () => read('prompts', ({ folder }) => prompts.list(folder)),
    savePrompt: (input) => write('prompt-save', ({ folder }) => prompts.save(folder, input)),
    setPromptFavorite: ({ promptId, favorite }) => write('prompt-favorite', ({ folder }) => prompts.setFavorite(folder, promptId, favorite)),
    deletePrompt: ({ promptId }) => write('prompt-delete', ({ folder }) => prompts.remove(folder, promptId)),
    // 1.0 的创作助手就是提示词库，不替客户规划图片，界面没有地方叫它。
    planPictures: async () => failure('MODEL_UNAVAILABLE', '这个功能还不能用。'),

    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  function forget(): void {
    boards.forget()
    myTemplates.forget()
    models.forget()
    videoModels.forget()
    thumbnails.clear()
  }

  return {
    service,
    /** 要换账号、要退出：排队的不发，本机处理停下。 */
    stop(): void {
      generation.stopWaiting()
      for (const controller of localWork.values()) controller.abort()
    },
    forget,
    /** 已经交出去的视频单子都有回话了。换账号、退出时等它一下，任务号才来得及记下。 */
    ordersAnswered: () => generation.ordersAnswered(),
    /** 把还没拿到的视频重新扫一遍，接着取，见 canvas-generation.ts。没登录、正在换账号时什么都不做。 */
    async resumeVideos(): Promise<void> {
      const account = features.video ? openAccount() : null
      if (!account) return
      await generation.resumeVideos(account).catch((error: unknown) => { if (account.isCurrent()) options.log?.('canvas.video.resume-failed', error) })
    },
    /** 还没存进素材文件夹的图，马上再存一次，见 canvas-generation.ts。 */
    resumeSaving(): void {
      generation.resumeSaving(openAccount)
    },
    /** 换账号这件事有结果了。还是这个人的，把刚才做完、停下的都告诉界面。 */
    async transitionSettled(): Promise<void> {
      for (const { account, workId } of interruptedWork.splice(0)) {
        const current = account.isCurrent() ? account : renew(account)
        current?.emit({ type: 'local-work-finished', workId, customerMessage: '刚才没有做完，请再试一次。' })
      }
      await generation.transitionSettled()
    },
    activeCount: () => generation.activeCount() + localWork.size,
    /** 会扣费的跟本机处理分开报：退出时前一种要多提醒一句。 */
    activeWork: () => ({ paid: generation.activeCount(), local: localWork.size, videos: generation.fetchingCount(), unwritten: generation.unwrittenCount() }),
    dispose(): void {
      listeners.clear()
      generation.stopAll()
      for (const controller of localWork.values()) controller.abort()
      forget()
    },
  }
}

export type CanvasHost = ReturnType<typeof createCanvasService>
