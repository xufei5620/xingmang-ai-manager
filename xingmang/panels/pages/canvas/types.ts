import type { IconName } from '../../ui/Icon'

/** 画布里的一页。每个打开的画布都是 `board`，具体是哪一个看 `boardId`。 */
export type CanvasSection = 'all' | 'board' | 'image' | 'edit' | 'kit' | 'video' | 'upscale' | 'assets' | 'prompts' | 'templates'

export interface CanvasEntry {
  id: string
  name: string
  thumbnailUrl?: string
  coverUrl?: string
  /** 例如“刚刚”“昨天”“12 月 20 日”，由主程序按本机时间写好。 */
  editedLabel: string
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

export interface GenerationOptions {
  image: ReadonlyArray<GenerationProvider>
  video: ReadonlyArray<GenerationProvider>
  selections: Readonly<Record<GenerationTask, GenerationSelection>>
  onSelectionChange(task: GenerationTask, selection: GenerationSelection): void
}

/** 没扣费只有主程序查实了才能写；说不准的请客户看用量明细。 */
export type ChargeState = 'not-charged' | 'unknown'

export type GenerationOutput =
  | { id: string; status: 'done'; url: string; position?: string }
  | { id: string; status: 'running'; percent?: number; remainingSeconds?: number }
  | { id: string; status: 'queued'; ahead?: number }
  | { id: string; status: 'failed'; charge: ChargeState }
  | { id: string; status: 'rejected'; charge: ChargeState }
  | { id: string; status: 'unconfirmed' }
  | { id: string; status: 'insufficient-balance' }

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

export interface KitItem {
  id: KitItemId
  output?: GenerationOutput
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
  category: string
  title: string
  text: string
  url: string
  favorite?: boolean
}

export interface CanvasTemplate {
  id: string
  name: string
  thumbnailUrl?: string
  savedLabel: string
}

export interface AssistantPlanItem {
  id: string
  title: string
  previewUrl: string
  status: 'planned' | 'running' | 'done' | 'failed'
}

export interface AssistantState {
  status: 'idle' | 'planning' | 'planned' | 'added' | 'generating' | 'done' | 'failed'
  question?: string
  summary?: string
  items: ReadonlyArray<AssistantPlanItem>
}

export interface CanvasToolEntry {
  section: CanvasSection
  icon: IconName
  label: string
}
