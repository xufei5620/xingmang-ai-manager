// 不要改这里。这一份抄自 xingmang/core/canvas-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'

/**
 * 1.0 画布的界面接口。跟 electron/canvas-contract.ts 不是一回事：那一份是经典画布窗口自己的通道，
 * 这一份走 1.0 界面的领域总表（docs/1.0/17-add-a-domain.md）。
 *
 * 三条到处都一样的：
 * - 文件只用编号，不出现路径。图片内容用 `getAssetImage` 取，交回来是能直接显示的 `data:` 地址。
 * - 会扣费的方法都带 `clientRequestId`，由界面在客户点下去的那一刻新建一个 UUID。同一个编号再发一次，
 *   只会交回第一次的那一轮，不会再发一遍。
 * - 会扣费的方法先登记好就返回，结果走事件。没扣费只有主进程查实了才写 `not-charged`。
 */

export type CanvasErrorCode =
  | 'READ_FAILED'
  | 'WRITE_FAILED'
  | 'NOT_FOUND'
  /** 工程文件坏了，上一份也读不出来。原文件留着没动。 */
  | 'DAMAGED'
  /** 是用更新版本的星芒存的，这一版打不开也不会盖掉。 */
  | 'NEWER_VERSION'
  /** 保存时发现已经有一份更新的，这一次没有盖上去。重新打开再存。 */
  | 'CHANGED_ELSEWHERE'
  | 'LIMIT_REACHED'
  /** 素材文件夹还没选好，或者所在的硬盘没插上。 */
  | 'FOLDER_NOT_READY'
  | 'MODEL_UNAVAILABLE'
  /** 提交时重新读型号，分组没读全。这次没有发起生成。 */
  | 'IMAGE_GROUP_UNREAD'
  | 'VIDEO_GROUP_UNREAD'
  /** 上一次的结果还没核对清楚。客户确定要新做一次时，带 `startNew: true` 再发。 */
  | 'PREVIOUS_UNRESOLVED'
  /** 同一张还在做，这一次没有发。等它做完再点，带 `startNew` 也一样。 */
  | 'STILL_RUNNING'
  | 'PICTURE_UNSUPPORTED'
  /** 图留在换掉的那个素材文件夹里，那块硬盘现在没接上。接回来就读得到。 */
  | 'PICTURE_ELSEWHERE'
  /** 客户自己关掉了选文件的窗口，不用提示。 */
  | 'CANCELLED'

// ---- 开关 ----

/** 没接好的功能写 false，界面不显示它的入口。 */
export interface CanvasFeatures {
  readonly image: boolean
  readonly video: boolean
  readonly kit: boolean
  readonly upscale: boolean
  readonly cutout: boolean
  readonly prompts: boolean
  readonly templates: boolean
  readonly assistant: boolean
  readonly classicImport: boolean
}

export interface CanvasOverview {
  readonly features: CanvasFeatures
  /** 素材文件夹能不能用；不能用时整页给出去设置的提示。 */
  readonly folderReady: boolean
  readonly maximumNodes: number
}

// ---- 画布 ----

export type CanvasNodeKind = 'image' | 'text' | 'video' | 'audio' | 'group'
export type CanvasNodeState = 'planned' | 'running' | 'failed' | 'unconfirmed'

/** 存盘的那一格。图片地址不存：界面拿 `assetId` 去取。 */
export interface CanvasBoardNode {
  readonly id: string
  readonly kind: CanvasNodeKind
  readonly title: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly text?: string
  readonly assetId?: string
  readonly durationLabel?: string
  readonly groupId?: string
  readonly state?: CanvasNodeState
  /** 这一格还没查清的那次生成，写的是 `CanvasOutput.outputId`。 */
  readonly operationId?: string
}

export interface CanvasBoardEdge {
  readonly id: string
  readonly from: string
  readonly to: string
}

export interface CanvasBoardDocument {
  readonly nodes: readonly CanvasBoardNode[]
  readonly edges: readonly CanvasBoardEdge[]
  /** 原稿先跟整轮。单张重试后，改记这一批里还没成功的几张，最多四张。 */
  readonly promptDraft?: { readonly text: string; readonly turnId?: string; readonly remainingOutputIds?: readonly string[] }
  /** 受理回话还没到。按请求编号查回原单，重试只接替指定的那一格。 */
  readonly pendingTurns?: readonly { readonly turnId: string; readonly retryOutputId?: string }[]
}

export interface CanvasProjectSummary {
  readonly projectId: string
  readonly name: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly nodeCount: number
  readonly coverAssetId?: string
  /** 打不开的也列出来，不能让客户以为丢了。 */
  readonly problem?: 'damaged' | 'newer-version'
}

export interface CanvasProjectSnapshot {
  readonly projectId: string
  readonly name: string
  readonly updatedAt: string
  /** 保存时原样带回来。跟盘上的不一样就不盖。 */
  readonly revision: number
  readonly document: CanvasBoardDocument
  /** 最新那份坏了，打开的是上一份。界面说一声。 */
  readonly restoredFromBackup?: true
}

export interface CanvasSaveResult {
  readonly projectId: string
  readonly revision: number
  readonly updatedAt: string
}

/** 0.2 版画布里的画布，只读。 */
export interface CanvasClassicProjectSummary {
  readonly classicId: string
  readonly name: string
  readonly updatedAt: string
  readonly nodeCount: number
  /** 已经导入过的，写导入成了哪一个。 */
  readonly importedProjectId?: string
}

export interface CanvasClassicImportResult {
  readonly project: CanvasProjectSummary
  /** 新画布里没有对应的节点类型，没有带过来的个数。 */
  readonly skippedNodes: number
  /** 图片找不到或者读不出来，只留了空格子的个数。 */
  readonly missingAssets: number
}

// ---- 素材 ----

export type CanvasAssetKind = 'image' | 'video' | 'audio'
export type CanvasAssetOrigin = 'generated' | 'edited' | 'local' | 'imported'

export interface CanvasAssetSummary {
  readonly assetId: string
  readonly kind: CanvasAssetKind
  readonly title: string
  readonly origin: CanvasAssetOrigin
  readonly modelName?: string
  readonly width: number
  readonly height: number
  readonly createdAt: string
  /** 视频有多长，量不出来的不写。 */
  readonly durationSeconds?: number
}

export type CanvasAssetImageSize = 'thumbnail' | 'preview'

export interface CanvasAssetImage {
  readonly assetId: string
  /** `data:image/…`。`thumbnail` 最长边 480，`preview` 最长边 1600。 */
  readonly dataUrl: string
  /** 原图的像素，不是这一份的。裁剪、涂抹都按它算。 */
  readonly width: number
  readonly height: number
  /** 只有视频才给。`mediaUrl` 是界面里播放用的地址，只认当前账号；要截画面，放片子的地方得带 `crossOrigin="anonymous"`。 */
  readonly video?: { readonly mediaUrl: string; readonly durationSeconds?: number }
}

export interface CanvasAssetQuery {
  readonly search?: string
  readonly kind?: 'image' | 'video'
}

export interface CanvasAssetPage {
  readonly assets: readonly CanvasAssetSummary[]
  readonly nextCursor?: string
  /** 快放满时给出整份清单的余量，不受搜索和筛选影响。 */
  readonly capacity?: { readonly remaining: number; readonly limit: number }
}

export interface CanvasImportResult {
  readonly assets: readonly CanvasAssetSummary[]
  /** 选了、但没加进来的张数：格式不行、太大、读不出来。一张都没加进来时整个算失败，不走这里。 */
  readonly skipped: number
  /** 为什么没加进来，直接给客户看：一张写原因，多张只写第一张的名字和张数。 */
  readonly skippedReason?: string
}

export interface CanvasExportResult {
  readonly saved: number
  /** 没存成的张数。界面要跟存好的一起说，不然客户再存一遍会多出重复的。一张都没存成时整个算失败。 */
  readonly failed: number
}

// ---- 模型 ----

export type CanvasGenerationTask = 'image' | 'edit' | 'mask' | 'video'
export type CanvasProviderLogo = 'openai' | 'google' | 'jimeng' | 'grok' | 'minimax'

export interface CanvasGenerationModel {
  readonly id: string
  readonly name: string
  readonly detail?: string
  /** 只有能选的才列；空的界面就不显示清晰度。 */
  readonly resolutions: readonly string[]
  readonly tasks: readonly CanvasGenerationTask[]
}

export interface CanvasGenerationProvider {
  readonly id: string
  readonly name: string
  readonly logo: CanvasProviderLogo
  readonly models: readonly CanvasGenerationModel[]
  /** 画面比例由模型自己定。 */
  readonly automaticRatio?: boolean
  readonly lastFrame?: boolean
}

/** 当前账号真的能用的那几个，不是写死的一份。 */
export interface CanvasGenerationOptions {
  readonly image: readonly CanvasGenerationProvider[]
  readonly video: readonly CanvasGenerationProvider[]
  /** 分组没读全时只列已确认不会更贵的型号，保留客户的选择，重读不提交。 */
  readonly imageGroupsIncomplete?: true
  readonly videoGroupsIncomplete?: true
  /** 一个能用的视频模型都没有时写为什么，整页就显示这一句。 */
  readonly videoUnavailable?: string
}

// ---- 生成 ----

export type CanvasChargeState = 'not-charged' | 'charged' | 'refunded' | 'unknown'

/**
 * `unconfirmed`：发出去了，没拿到结果，可能已经扣费；`checkOutput` 只核对和取回，不会再发。
 * `unsaved`：图已经做好、扣过费，没存进素材文件夹；`checkOutput` 再存一次。
 */
export type CanvasOutputStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'rejected'
  | 'insufficient-balance'
  | 'unconfirmed'
  | 'unsaved'

export interface CanvasOutput {
  readonly outputId: string
  readonly status: CanvasOutputStatus
  readonly assetId?: string
  /** 失败或被拒时说明扣费状态。已无法补存、等待核账的图片标为 unknown。 */
  readonly charge?: CanvasChargeState
  /** 由这一单的明细核实过。套图里区分旧单未扣费和一次根本没提交的失败。 */
  readonly chargeChecked?: true
  /** 给客户看的一句话：为什么没成、接着怎么办。 */
  readonly customerMessage?: string
  /** 排在前面的还有几张，只有 `queued` 写。 */
  readonly ahead?: number
  /** 排队时已经取消，没交给生成服务。旧版仍按未扣费的失败显示。 */
  readonly cancelled?: true
  /** 商品套图里的哪一张。 */
  readonly kitItem?: CanvasKitItemId
}

export type CanvasTurnPlace = 'image' | 'edit' | 'kit' | 'video' | 'board'

export interface CanvasTurn {
  readonly turnId: string
  readonly place: CanvasTurnPlace
  /** true 表示整轮记录不全，只有部分格子缺记录时列出它们的 outputId。没查到这些格子的重试不能当作未受理。 */
  readonly historyIncomplete?: true | readonly string[]
  /** 在画布里生成的写它。 */
  readonly projectId?: string
  readonly createdAt: string
  readonly prompt: string
  readonly modelId: string
  readonly modelName: string
  /** 重新生成时照着再来一次。厂商自己定的不写。 */
  readonly ratio?: string
  readonly resolution?: string
  readonly referenceAssetIds: readonly string[]
  /** 只有视频写。首帧、尾帧也在 `referenceAssetIds` 里。 */
  readonly video?: CanvasTurnVideo
  readonly outputs: readonly CanvasOutput[]
}

export interface CanvasTurnVideo {
  readonly seconds: number
  readonly firstFrameAssetId?: string
  readonly lastFrameAssetId?: string
}

export interface CanvasGenerationChoice {
  readonly modelId: string
  /** 例如 `1:1`；厂商自己定比例的不用带。 */
  readonly ratio?: string
  readonly resolution?: string
}

export interface CanvasGenerateImagesInput extends CanvasGenerationChoice {
  readonly clientRequestId: string
  /** 在画布里生成时带。不带就是「生成图片」那一页的。 */
  readonly projectId?: string
  readonly prompt: string
  readonly count: number
  /** 第一张当主图，其余当参考，顺序就是发出去的顺序。最多 4 张。 */
  readonly referenceAssetIds: readonly string[]
  /** 重做画布里还没查清的那一格时带上，主进程据此挡住重复扣费。 */
  readonly retryOutputId?: string
  readonly startNew?: true
}

export type CanvasVideoSeconds = 5 | 10 | 15

/** 一次只做一段。两张图都不带就是照文字做。 */
export interface CanvasGenerateVideoInput {
  readonly clientRequestId: string
  readonly prompt: string
  readonly modelId: string
  readonly ratio: '16:9' | '9:16' | '1:1'
  readonly resolution?: string
  readonly seconds: CanvasVideoSeconds
  readonly firstFrameAssetId?: string
  /** 只有厂商写了 `lastFrame` 的能带，而且要先有首帧。 */
  readonly lastFrameAssetId?: string
  readonly retryOutputId?: string
  readonly startNew?: true
}

/** 坐标、粗细都是占图片宽高的比例。 */
export interface CanvasMaskStroke {
  readonly tool: 'lasso' | 'brush' | 'eraser'
  readonly points: readonly (readonly [number, number])[]
  /** 占图片宽度的比例，套索写 0。 */
  readonly width: number
}

export type CanvasExtendSide = 'left' | 'right'

export type CanvasEditRecipe =
  | { readonly tool: 'mask'; readonly prompt: string; readonly strokes: readonly CanvasMaskStroke[] }
  | { readonly tool: 'background'; readonly prompt: string; readonly backgroundAssetId?: string }
  | { readonly tool: 'extend'; readonly prompt: string; readonly sides: readonly CanvasExtendSide[] }
  | { readonly tool: 'angle'; readonly horizontal: number; readonly vertical: number }

export interface CanvasEditImageInput {
  readonly clientRequestId: string
  readonly assetId: string
  readonly modelId: string
  readonly resolution?: string
  readonly count: number
  readonly recipe: CanvasEditRecipe
  readonly retryOutputId?: string
  readonly startNew?: true
}

export type CanvasKitItemId = 'main' | 'poster' | 'banner' | 'detail'

export interface CanvasGenerateKitInput {
  readonly clientRequestId: string
  readonly modelId: string
  readonly resolution?: string
  readonly productAssetId: string
  readonly styleAssetId?: string
  readonly items: readonly CanvasKitItemId[]
  readonly startNew?: true
}

/** 按原图的像素，不是屏幕上看到的大小。 */
export interface CanvasCropBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

// ---- 模板、提示词、创作助手 ----

export interface CanvasTemplateSummary {
  readonly templateId: string
  readonly origin: 'official' | 'mine'
  readonly title: string
  readonly description?: string
  readonly coverAssetId?: string
  /** 只有自己存的写。 */
  readonly savedAt?: string
}

export interface CanvasPromptSummary {
  readonly promptId: string
  readonly origin: 'official' | 'mine'
  readonly category: string
  readonly title: string
  readonly text: string
  readonly assetId?: string
  readonly favorite: boolean
}

export interface CanvasPromptList {
  readonly prompts: readonly CanvasPromptSummary[]
  /** 只有本机收藏没能正常读出时才有。新建或从未收藏不算损坏。 */
  readonly recovery?: 'backup' | 'damaged'
}

export interface CanvasPlanItem {
  readonly itemId: string
  readonly title: string
  readonly prompt: string
  readonly ratio: string
}

export interface CanvasPlan {
  readonly planId: string
  readonly summary: string
  readonly items: readonly CanvasPlanItem[]
}

// ---- 事件 ----

export type CanvasDomainEvent =
  /** 一轮里有一张变了，交回整轮，界面整轮换掉。 */
  | { readonly type: 'turn-changed'; readonly sessionRevision: number; readonly turn: CanvasTurn }
  | { readonly type: 'assets-changed'; readonly sessionRevision: number; readonly capacity?: CanvasAssetPage['capacity'] }
  | { readonly type: 'projects-changed'; readonly sessionRevision: number }
  /** 抠图、放大在本机做完了，或者没做成。 */
  | {
    readonly type: 'local-work-finished'
    readonly sessionRevision: number
    readonly workId: string
    readonly asset?: CanvasAssetSummary
    readonly customerMessage?: string
  }
  /** 素材文件夹能用了，或者用不了了。重新读一遍。 */
  | { readonly type: 'folder-changed'; readonly sessionRevision: number; readonly folderReady: boolean }

export interface CanvasDomainService {
  getOverview(): Promise<UiResult<CanvasOverview, CanvasErrorCode>>

  listProjects(): Promise<UiResult<readonly CanvasProjectSummary[], CanvasErrorCode>>
  /**
   * `turnsFrom` 是另存时原来那张的编号：它的生成记录一起抄过来，没查清的在新的这张上照样能查、再做之前照样先问。
   * 记录抄不过来就不新建。那边一条记录都没有不算错。
   */
  createProject(input: { readonly name?: string; readonly turnsFrom?: string }): Promise<UiResult<CanvasProjectSnapshot, CanvasErrorCode>>
  openProject(input: { readonly projectId: string }): Promise<UiResult<CanvasProjectSnapshot, CanvasErrorCode>>
  /** 整份交上来。写一半断电，盘上还是上一份。 */
  saveProject(input: {
    readonly projectId: string
    readonly baseRevision: number
    readonly document: CanvasBoardDocument
  }): Promise<UiResult<CanvasSaveResult, CanvasErrorCode>>
  renameProject(input: { readonly projectId: string; readonly name: string }): Promise<UiResult<CanvasSaveResult, CanvasErrorCode>>
  duplicateProject(input: { readonly projectId: string }): Promise<UiResult<CanvasProjectSummary, CanvasErrorCode>>
  /** 只是收起来，`restoreProject` 能拿回来。生成好的图不跟着删。 */
  deleteProject(input: { readonly projectId: string }): Promise<UiResult<null, CanvasErrorCode>>
  restoreProject(input: { readonly projectId: string }): Promise<UiResult<CanvasProjectSummary, CanvasErrorCode>>

  listClassicProjects(): Promise<UiResult<readonly CanvasClassicProjectSummary[], CanvasErrorCode>>
  /** 抄一份成新画布，旧的一个字都不改。同一份正在导入时再叫一次，等到的是同一份结果。 */
  importClassicProject(input: { readonly classicId: string }): Promise<UiResult<CanvasClassicImportResult, CanvasErrorCode>>

  listAssets(input: CanvasAssetQuery & { readonly cursor?: string; readonly limit: number }): Promise<UiResult<CanvasAssetPage, CanvasErrorCode>>
  /** 视频交回来的是封面，宽高是视频自己的；这台电脑取不出封面时是一张透明的，界面看到的就是空底。 */
  getAssetImage(input: { readonly assetId: string; readonly size: CanvasAssetImageSize }): Promise<UiResult<CanvasAssetImage, CanvasErrorCode>>
  /** 弹系统的选文件窗口，或者读剪贴板里的图。 */
  importPictures(input: { readonly source: 'files' | 'clipboard'; readonly multiple: boolean }): Promise<UiResult<CanvasImportResult, CanvasErrorCode>>
  /** 拖进来的文件：界面只交内容和名字，不交路径。 */
  importPictureBytes(input: { readonly name: string; readonly bytes: Uint8Array }): Promise<UiResult<CanvasAssetSummary, CanvasErrorCode>>
  /** 弹系统的另存为窗口。多张时选一个文件夹，中途有存不成的接着存下一张。 */
  exportPictures(input: { readonly assetIds: readonly string[] }): Promise<UiResult<CanvasExportResult, CanvasErrorCode>>
  /** 从素材里拿掉，画布里用着的还在。 */
  removeAsset(input: { readonly assetId: string }): Promise<UiResult<null, CanvasErrorCode>>
  restoreAsset(input: { readonly assetId: string }): Promise<UiResult<null, CanvasErrorCode>>

  /** 无参只读。历史账号缺少绘图密钥时，客户点「生成」才准备模型，选好之前不出图。 */
  getGenerationOptions(input?: { readonly prepareForGeneration: true }): Promise<UiResult<CanvasGenerationOptions, CanvasErrorCode>>
  listTurns(input: { readonly place: CanvasTurnPlace; readonly projectId?: string }): Promise<UiResult<readonly CanvasTurn[], CanvasErrorCode>>
  generateImages(input: CanvasGenerateImagesInput): Promise<UiResult<CanvasTurn, CanvasErrorCode>>
  editImage(input: CanvasEditImageInput): Promise<UiResult<CanvasTurn, CanvasErrorCode>>
  generateKit(input: CanvasGenerateKitInput): Promise<UiResult<CanvasTurn, CanvasErrorCode>>
  /** 服务端收下以后要等几分钟。关掉软件也不丢：下次登录接着取，不会再发。 */
  generateVideo(input: CanvasGenerateVideoInput): Promise<UiResult<CanvasTurn, CanvasErrorCode>>
  /** 还在排队的不发了；已经发出去的照样收完，钱扣了图不丢。 */
  /** 给了 outputId 就只取消这一张，省略才取消整轮中仍在排队的任务。 */
  stopTurn(input: { readonly turnId: string; readonly projectId?: string; readonly outputId?: string }): Promise<UiResult<CanvasTurn, CanvasErrorCode>>
  /** 只取回原结果，绝不再发。只有点图片的「查询结果」才带 checkCharge，补存不查账。 */
  checkOutput(input: { readonly turnId: string; readonly outputId: string; readonly projectId?: string; readonly checkCharge?: true }): Promise<UiResult<CanvasTurn, CanvasErrorCode>>

  /** 本机处理，不联网、不扣费。 */
  cropPicture(input: { readonly assetId: string; readonly box: CanvasCropBox }): Promise<UiResult<CanvasAssetSummary, CanvasErrorCode>>
  /** 本机处理，不联网、不扣费。先回工作编号，做完走 `local-work-finished`。 */
  cutoutPicture(input: { readonly assetId: string }): Promise<UiResult<{ readonly workId: string }, CanvasErrorCode>>
  upscalePicture(input: { readonly assetId: string; readonly factor: 2 | 4 }): Promise<UiResult<{ readonly workId: string }, CanvasErrorCode>>

  listTemplates(): Promise<UiResult<readonly CanvasTemplateSummary[], CanvasErrorCode>>
  /** 按模板新建一个画布。 */
  useTemplate(input: { readonly templateId: string }): Promise<UiResult<CanvasProjectSnapshot, CanvasErrorCode>>
  saveTemplate(input: { readonly projectId: string; readonly name: string }): Promise<UiResult<CanvasTemplateSummary, CanvasErrorCode>>
  deleteTemplate(input: { readonly templateId: string }): Promise<UiResult<null, CanvasErrorCode>>

  listPrompts(): Promise<UiResult<CanvasPromptList, CanvasErrorCode>>
  /** 撤销删除时可以指定原来的上一条。没指定或上一条也删了，照新收藏排在最前。 */
  savePrompt(input: { readonly title: string; readonly text: string; readonly category: string; readonly afterPromptId?: string }): Promise<UiResult<CanvasPromptSummary, CanvasErrorCode>>
  setPromptFavorite(input: { readonly promptId: string; readonly favorite: boolean }): Promise<UiResult<null, CanvasErrorCode>>
  deletePrompt(input: { readonly promptId: string }): Promise<UiResult<null, CanvasErrorCode>>

  /** 创作助手：把一句话拆成几张图的计划。会用一次对话模型，按用量扣费。 */
  planPictures(input: {
    readonly clientRequestId: string
    readonly question: string
    readonly referenceAssetIds: readonly string[]
  }): Promise<UiResult<CanvasPlan, CanvasErrorCode>>

  subscribe(listener: (event: CanvasDomainEvent) => void): UiUnsubscribe
}
