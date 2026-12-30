import type { IconName } from '../../ui/Icon'

/** 画布里的一页。每个打开的画布都是 `board`，具体是哪一个看 `boardId`。 */
export type CanvasSection = 'all' | 'board' | 'image' | 'edit' | 'kit' | 'video' | 'upscale' | 'assets' | 'prompts' | 'templates'

/** 没做好的功能写 false，它的入口整个不显示。字段跟主程序的 `CanvasFeatures` 对得上。 */
export interface CanvasFeatures {
  image: boolean
  video: boolean
  kit: boolean
  upscale: boolean
  cutout: boolean
  prompts: boolean
  templates: boolean
  assistant: boolean
  /** 画板里放声音。主程序还不收声音文件，不给就不显示。 */
  audio?: boolean
  /** 把电脑上的视频拖进画板。主程序还不收，不给就不显示那个空格子；做好的视频照样能放进来。 */
  videoFiles?: boolean
}

export interface CanvasEntry {
  id: string
  name: string
  thumbnailUrl?: string
  coverUrl?: string
  /** 例如“刚刚”“昨天”“12 月 20 日”，由主程序按本机时间写好。 */
  editedLabel: string
  /** 打不开的也列出来，不能让客户以为丢了。 */
  problem?: 'damaged' | 'newer-version'
  /** 没存成，只在手上。关掉软件就没了，要一直找得到。 */
  unsaved?: true
}

/** 0.2 版画布里还没导入的画布。 */
export interface ClassicBoard {
  id: string
  name: string
  editedLabel: string
  nodeCount: number
}

export type GenerationTask = 'image' | 'edit' | 'mask' | 'video'
export type GenerationLogoName = 'openai' | 'google' | 'jimeng' | 'grok' | 'minimax'

export interface GenerationModel {
  id: string
  name: string
  detail?: string
  /** 只有能选的才列出来，空的就不显示清晰度。 */
  resolutions: ReadonlyArray<string>
  tasks: ReadonlyArray<GenerationTask>
}

export interface GenerationProvider {
  id: string
  name: string
  logo: GenerationLogoName
  models: ReadonlyArray<GenerationModel>
  /** 画面比例由模型自己定，客户选不了。 */
  automaticRatio?: boolean
  /** 视频能同时给首帧和尾帧。 */
  lastFrame?: boolean
}

export interface GenerationSelection {
  providerId: string
  /** 每家各记住上次选的型号。 */
  modelIds: Readonly<Record<string, string>>
  resolution?: string
  ratio: string
  /** 图片是张数，视频是秒数。 */
  amount: number
}

/** 现在生成不了的原因。 */
export type GenerationBlock = 'offline' | 'insufficient-balance' | 'folder-not-ready' | 'models-not-read' | 'prepare-models'

export interface GenerationOptions {
  /** 有它时，画布里所有会扣费的按钮都按不动，旁边写着为什么。 */
  block?: GenerationBlock
  onPrepareGeneration?(): void
  onRecharge(): void
  /** 去设置里选素材文件夹。 */
  onChooseFolder(): void
  /** 还在读有哪些型号，这时不能说“没有”。 */
  loading?: boolean
  image: ReadonlyArray<GenerationProvider>
  video: ReadonlyArray<GenerationProvider>
  selections: Readonly<Record<GenerationTask, GenerationSelection>>
  onSelectionChange(task: GenerationTask, selection: GenerationSelection): void
}

/** 没扣费只有主程序查实了才能写；说不准的请客户看用量明细。 */
export type ChargeState = 'not-charged' | 'charged' | 'refunded' | 'unknown'

export type GenerationOutput =
  | { id: string; status: 'done'; url: string; position?: string }
  | { id: string; status: 'running'; percent?: number; remainingSeconds?: number }
  | { id: string; status: 'queued'; ahead?: number }
  | { id: string; status: 'cancelled' }
  /** `message` 是主程序写好的一句话：为什么没成。 */
  | { id: string; status: 'failed'; charge: ChargeState; message?: string }
  | { id: string; status: 'rejected'; charge: ChargeState; message?: string }
  | { id: string; status: 'unconfirmed'; message?: string }
  /** 图已经做好、扣过费，没存进素材文件夹。 */
  | { id: string; status: 'unsaved'; message?: string }
  | { id: string; status: 'insufficient-balance'; charge?: ChargeState }

export interface GenerationTurn {
  id: string
  prompt: string
  /** 鼠标停在描述上时显示，例如“GPT Image 2.6 Flare，4 张”。 */
  detail: string
  referenceUrl?: string
  outputs: ReadonlyArray<GenerationOutput>
}

export interface VideoTurn {
  id: string
  prompt: string
  detail: string
  referenceUrl?: string
  posterUrl?: string
  videoUrl?: string
  durationLabel: string
  firstFrameUrl?: string
  lastFrameUrl?: string
  output: GenerationOutput
}

export interface EditableImage {
  id: string
  url: string
  /** 图片本来的大小，裁剪显示的尺寸按它算。 */
  width: number
  height: number
}

export interface ImageVersion {
  id: string
  label: string
  url: string
}

/** 坐标都是占图片宽、高的比例，换窗口大小也还在原来的地方。粗细是占图片宽度的比例。 */
export interface MaskStroke {
  tool: 'lasso' | 'brush' | 'eraser'
  points: ReadonlyArray<readonly [number, number]>
  width: number
}

export interface CropBox {
  x: number
  y: number
  width: number
  height: number
}

export type EditTool = 'mask' | 'background' | 'cutout' | 'extend' | 'crop' | 'angle'

export interface EditBackground {
  id: string
  url: string
  label: string
}

export type ExtendSide = 'left' | 'right'

export type EditRequest =
  | { tool: 'mask'; prompt: string; strokes: ReadonlyArray<MaskStroke> }
  | { tool: 'background'; prompt: string; backgroundId?: string }
  | { tool: 'cutout' }
  | { tool: 'extend'; prompt: string; sides: ReadonlyArray<ExtendSide> }
  | { tool: 'angle'; horizontal: number; vertical: number }

export type KitItemId = 'main' | 'poster' | 'banner' | 'detail'

export type EarlierKitAttempt = {
  id: string
  /** 同一商品、同一种图从第一张起数，查清后仍用原来的次序。 */
  attempt: number
  message?: string
} & ({ status: 'unconfirmed' | 'unsaved' } | { status: 'failed'; charge: Exclude<ChargeState, 'unknown'> })

export interface KitItem {
  id: KitItemId
  output?: GenerationOutput
  /** 这一种更早做过、到现在还没拿到的。新的一张盖在上面以后，也要能接着查。 */
  earlierIds?: ReadonlyArray<string>
  /** 除了还可以查的，也保留已经核对过扣费的那几次。 */
  earlierAttempts?: ReadonlyArray<EarlierKitAttempt>
}

export interface CanvasAsset {
  id: string
  kind: 'image' | 'video' | 'audio' | 'text'
  title: string
  /** 模型、尺寸和日期，例如“GPT Image 2.6 Flare，1536 × 1024，12 月 22 日”。 */
  detail: string
  url: string
  mediaUrl?: string
  /** 瀑布流里的高度。 */
  tileHeight: number
  durationLabel?: string
}

export interface PromptSample {
  id: string
  /** 预览里没标来源的都是现成的提示词。 */
  origin?: 'mine' | 'official'
  category: string
  title: string
  text: string
  /** 没有配图的，卡片上直接写这段话。 */
  url?: string
  favorite?: boolean
}

export interface CanvasTemplate {
  id: string
  name: string
  thumbnailUrl?: string
  savedLabel: string
}

export interface CanvasToolEntry {
  section: CanvasSection
  icon: IconName
  label: string
}
