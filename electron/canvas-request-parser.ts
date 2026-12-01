import {
  maximumCanvasPromptPresetNameLength as maximumPromptPresetNameLength,
  type CanvasAssetQuery,
  type CanvasImageEditInput,
  type CanvasImageGenerateInput,
  type CanvasRenameAssetInput,
  type CanvasStartRunInput,
  type CanvasUpdateAssetMetadataInput,
  desktopCanvasCapabilities,
} from './canvas-contract'
import type { AiVideoGenerationInput } from './ai-video-service'
import type { CanvasPromptPresetInput, CanvasPromptPresetUpdate } from './canvas-prompt-preset-store'
import { parseCanvasImageEditMask } from './canvas-image-mask'
import {
  canvasImageTransformKindForNode,
  parseCanvasImageCollageInputOrder,
  parseCanvasImageTransformRecipe,
  parseCanvasTileInput,
} from './canvas-image-tools'
import {
  canvasImageReferenceNodeKind,
  canvasVideoReferenceNodeKind,
  parseCanvasNodeImageReferenceOrder,
  parseCanvasVideoReferenceOrder,
} from './canvas-reference-order'
import {
  assertCanvasSceneTaskConfiguration,
  parseCanvasNodeCommerceTask,
  parseCanvasNodeExteriorTask,
  parseCanvasNodeInteriorTask,
  parseCanvasNodeStoryboardTask,
} from './canvas-scene-tasks'
import {
  canvasRunImageToolNodeLabels,
  canvasRunKernelOnlyNodeLabels,
  type CanvasCommerceTask,
  type CanvasExteriorTask,
  type CanvasImageCollageInputOrder,
  type CanvasImageEditMask,
  type CanvasImageReferenceOrder,
  type CanvasImageTransformRecipe,
  type CanvasInteriorTask,
  type CanvasRouterStrategy,
  type CanvasRunGraph,
  type CanvasRunGraphNode,
  type CanvasRunImageCandidateCount,
  type CanvasRunImageToolNodeKind,
  type CanvasRunKernelOnlyNodeKind,
  type CanvasRunNodeKind,
  type CanvasRunScope,
  type CanvasStoryboardTask,
  type CanvasTileInputSelection,
  type CanvasVideoReferenceOrder,
} from './canvas-run-contract'
import type { AiImageGenerateInput } from './ipc-contract'
import { isRecord } from './input-guards'

const assetIdPattern = /^[A-Za-z0-9_-]{43}$/
const videoTaskIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const windowsReservedFileNamePattern = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
// Every run-graph field has its own bound, yet 5 000 nodes x 100 000-character
// prompts still multiply to about 1 GB held by the main process, hashed again for
// the graph revision and cloned again by the run service. A graph the canvas can
// legitimately run comes from a workflow it can save, which is capped at 20 MB.
const maximumRunPromptBytes = 20 * 1024 * 1024

export function requiredCanvasString(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x1F\x7F]/.test(value)) {
    throw new Error(`${label}格式错误`)
  }
  return value
}

/**
 * A prompt is free text somebody typed into a multi-line box, so tabs and line
 * breaks are ordinary content rather than an attack. Only the control
 * characters that would corrupt the stored JSON view are rejected. Identifiers,
 * models and sizes keep the stricter `requiredCanvasString`.
 */
export function requiredCanvasPrompt(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value)) {
    throw new Error(`${label}格式错误`)
  }
  return value
}

/** Same rule, but a node may legitimately carry an empty prompt. */
export function canvasPrompt(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value)) {
    throw new Error(`${label}格式错误`)
  }
  return value
}

/**
 * A save dialog's `defaultPath` decides both the directory it opens in and the
 * name it proposes, so a renderer that controls the whole string controls where
 * a single click on "save" lands. The canvas runs third-party code (I15), so it
 * may only propose a leaf name: a poisoned build must not be able to aim the
 * dialog at the Windows startup folder or ~/Library/LaunchAgents and have the
 * user drop an auto-run payload there by confirming what looks like an export.
 *
 * The proposal is repaired rather than rejected because the name is a
 * convenience the user overwrites in the dialog anyway, and a hostile name must
 * not be able to break saving for everyone else. Both separators are stripped
 * regardless of host platform: `path.basename` only understands the running
 * platform's one, which would let a Windows-shaped path survive whole on macOS.
 */
export function canvasSaveFileName(value: unknown, label: string, fallback: string): string {
  const proposed = requiredCanvasString(value, label, 256)
  const leaf = proposed.split(/[\\/]/).pop() ?? ''
  // `:` covers drive-relative names and NTFS alternate data streams; the rest
  // are characters Windows refuses in a file name. Leading dots would hide the
  // file, and `..` collapses to nothing and falls back.
  const cleaned = leaf.replace(/[<>:"|?*\x00-\x1F\x7F]/g, '_').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '')
  if (!cleaned || windowsReservedFileNamePattern.test(cleaned)) return fallback
  return cleaned
}

/**
 * Canvas notifications are shown under this app's own name. They cannot be
 * clicked, but a spelled-out link still reaches anyone who copies it, so a
 * poisoned canvas must not be able to use them to point users at a page.
 */
export function canvasNotificationText(value: string): string {
  return value.replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/gi, '').trim()
}

export function requiredCanvasText(value: unknown, label: string, maximumBytes: number): string {
  if (
    typeof value !== 'string'
    || !value.trim()
    || Buffer.byteLength(value, 'utf8') > maximumBytes
    || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value)
  ) {
    throw new Error(`${label}格式错误`)
  }
  return value
}

export interface ImageGenerateInputLabels {
  /** Every error starts with it, so each page keeps the wording its users already see. */
  prefix: string
  unknownFields: string
}

const imageGenerateFields = new Set(['requestId', 'group', 'model', 'prompt', 'size', 'quality', 'imageResolution'])

// 对话页和画布发的是同一个付费生图请求，以前各写一份解析、标准还不一样（#1071）：对话页不拒多余字段、
// 画质和清晰度先转字符串再比、标识里只拒 \0；画布的型号和尺寸又放得比对话页长。合成这一份，每项取较严的。
export function parseImageGenerateInput(value: unknown, labels: ImageGenerateInputLabels): AiImageGenerateInput {
  const { prefix } = labels
  if (!isRecord(value)) throw new Error(`${prefix}请求格式错误`)
  const requestId = requiredCanvasString(value.requestId, `${prefix}请求标识`, 160)
  const group = requiredCanvasString(value.group, `${prefix}分组`, 128)
  const model = requiredCanvasString(value.model, `${prefix}模型`, 128)
  const prompt = requiredCanvasPrompt(value.prompt, `${prefix}提示词`, 40_000)
  const size = value.size === undefined ? undefined : requiredCanvasString(value.size, `${prefix}尺寸`, 32)
  const quality = value.quality
  if (quality !== undefined && quality !== 'low' && quality !== 'medium' && quality !== 'high' && quality !== 'auto') {
    throw new Error(`${prefix}画质格式错误`)
  }
  const imageResolution = value.imageResolution
  if (imageResolution !== undefined && imageResolution !== '1K' && imageResolution !== '2K' && imageResolution !== '4K') {
    throw new Error(`${prefix}清晰度格式错误`)
  }
  if (Object.keys(value).some((key) => !imageGenerateFields.has(key))) throw new Error(labels.unknownFields)
  return {
    requestId, group, model, prompt,
    ...(size ? { size } : {}),
    ...(quality ? { quality } : {}),
    ...(imageResolution ? { imageResolution } : {}),
  }
}

export function parseCanvasImageGenerateInput(value: unknown): CanvasImageGenerateInput {
  return parseImageGenerateInput(value, { prefix: '画布生图', unknownFields: '画布生图请求包含未知字段' })
}

export function parseCanvasImageEditInput(value: unknown): CanvasImageEditInput {
  if (!isRecord(value)) throw new Error('画布图片编辑请求格式错误')
  if (!Array.isArray(value.sourceAssetIds) || value.sourceAssetIds.length === 0 || value.sourceAssetIds.length > 4) {
    throw new Error('画布图片编辑参考图数量格式错误')
  }
  const sourceAssetIds = value.sourceAssetIds.map((entry) => requiredCanvasString(entry, '画布参考图片资产标识', 64))
  if (sourceAssetIds.some((assetId) => !assetIdPattern.test(assetId))) throw new Error('画布参考图片资产标识格式错误')
  if (new Set(sourceAssetIds).size !== sourceAssetIds.length) throw new Error('画布参考图片资产不能重复')
  const generateInput = parseCanvasImageGenerateInput(Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== 'sourceAssetIds'),
  ))
  return { ...generateInput, sourceAssetIds }
}

export interface VideoGenerateInputLabels {
  /** Every error starts with it, so each page keeps the wording its users already see. */
  video: string
  miniMax: string
  /**
   * 画布还收老的单张参考图、参考视频和参考音频；主窗口只收参考图，对话里选的图片
   * （chat:pick-images）也在同一个作品库里。
   */
  references: 'canvas' | 'images'
}

const imageOnlyVideoGenerateFields = [
  'requestId', 'group', 'model', 'prompt', 'seconds', 'imageAssetIds',
  'width', 'height', 'mode', 'resolution', 'aspectRatio', 'promptOptimization',
] as const
const canvasVideoGenerateFields = [...imageOnlyVideoGenerateFields, 'imageAssetId', 'videoAssetIds', 'audioAssetIds'] as const

// 画布和主窗口发的是同一个付费出视频请求，照生图那份（#1071）合成一份解析，标准一样，只有报错的前缀不同。
export function parseVideoGenerateInput(value: unknown, labels: VideoGenerateInputLabels): AiVideoGenerationInput {
  const { video, miniMax } = labels
  if (!isRecord(value)) throw new Error(`${video}请求格式错误`)
  assertOnlyFields(value, labels.references === 'canvas' ? canvasVideoGenerateFields : imageOnlyVideoGenerateFields, `${video}请求`)
  const imageAssetId = value.imageAssetId === undefined
    ? undefined
    : requiredCanvasString(value.imageAssetId, `${video}参考图片资产标识`, 64)
  if (imageAssetId && !assetIdPattern.test(imageAssetId)) throw new Error(`${video}参考图片资产标识格式错误`)
  const assetIds = (entry: unknown, label: string, maximum: number): string[] | undefined => {
    if (entry === undefined) return undefined
    if (!Array.isArray(entry) || entry.length > maximum) throw new Error(`${label}数量格式错误`)
    const parsed = entry.map((assetId) => requiredCanvasString(assetId, `${label}资产标识`, 64))
    if (parsed.some((assetId) => !assetIdPattern.test(assetId))) throw new Error(`${label}资产标识格式错误`)
    if (new Set(parsed).size !== parsed.length) throw new Error(`${label}不能重复`)
    return parsed
  }
  const imageAssetIds = assetIds(value.imageAssetIds, `${video}参考图片`, 9)
  const videoAssetIds = assetIds(value.videoAssetIds, `${video}参考视频`, 3)
  const audioAssetIds = assetIds(value.audioAssetIds, `${video}参考音频`, 3)
  if (imageAssetId && imageAssetIds?.includes(imageAssetId)) throw new Error(`${video}参考图片不能重复`)
  const seconds = requiredCanvasString(value.seconds, `${video}时长`, 2)
  if (!/^(?:[1-9]|1[0-5])$/.test(seconds)) throw new Error(`${video}时长必须是 1-15 秒的整数`)
  const hasWidth = value.width !== undefined
  const hasHeight = value.height !== undefined
  const allowedDimensions = new Set(['1280x720', '720x1280', '1024x1024', '1024x768', '768x1024'])
  if (hasWidth !== hasHeight || (hasWidth && (
    !Number.isSafeInteger(value.width)
    || !Number.isSafeInteger(value.height)
    || !allowedDimensions.has(`${value.width}x${value.height}`)
  ))) throw new Error(`${video}比例不受支持`)
  const mode = value.mode
  if (mode !== undefined && !['t2va', 'i2va', 'fl2va', 'l2va', 'ref2va'].includes(String(mode))) {
    throw new Error(`${miniMax} 生成模式不受支持`)
  }
  const resolution = value.resolution
  if (resolution !== undefined && resolution !== '480p' && resolution !== '720p') throw new Error(`${miniMax} 分辨率不受支持`)
  const aspectRatio = value.aspectRatio
  if (aspectRatio !== undefined && !['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '9:21', '4:5', '5:4'].includes(String(aspectRatio))) {
    throw new Error(`${miniMax} 视频比例不受支持`)
  }
  if (value.promptOptimization !== undefined && typeof value.promptOptimization !== 'boolean') {
    throw new Error(`${miniMax} 提示词优化开关格式错误`)
  }
  return {
    requestId: requiredCanvasString(value.requestId, `${video}请求标识`, 160),
    group: requiredCanvasString(value.group, `${video}分组`, 128),
    model: requiredCanvasString(value.model, `${video}模型`, 128),
    prompt: requiredCanvasPrompt(value.prompt, `${video}提示词`, 40_000),
    seconds,
    ...(imageAssetId ? { imageAssetId } : {}),
    ...(imageAssetIds ? { imageAssetIds } : {}),
    ...(videoAssetIds ? { videoAssetIds } : {}),
    ...(audioAssetIds ? { audioAssetIds } : {}),
    ...(hasWidth ? { width: value.width as number, height: value.height as number } : {}),
    ...(mode ? { mode: mode as AiVideoGenerationInput['mode'] } : {}),
    ...(resolution ? { resolution: resolution as AiVideoGenerationInput['resolution'] } : {}),
    ...(aspectRatio ? { aspectRatio: aspectRatio as AiVideoGenerationInput['aspectRatio'] } : {}),
    ...(typeof value.promptOptimization === 'boolean' ? { promptOptimization: value.promptOptimization } : {}),
  }
}

export function parseCanvasVideoGenerateInput(value: unknown): AiVideoGenerationInput {
  return parseVideoGenerateInput(value, { video: '画布视频', miniMax: '画布 MiniMax', references: 'canvas' })
}

export function parseCanvasVideoTaskId(value: unknown): string {
  const taskId = requiredCanvasString(value, '画布视频任务标识', 256)
  if (!videoTaskIdPattern.test(taskId)) throw new Error('画布视频任务标识格式错误')
  return taskId
}

const canvasNodeKinds = new Set<CanvasRunNodeKind>([
  'text', 'image', 'video', 'prompt', 'image-input', 'video-input', 'audio-input', 'image-generate', 'image-edit',
  'video-generate', 'frame-extract', 'router', 'gallery', 'output', 'group', 'note',
  'drama-bible', 'drama-script', 'drama-parse', 'drama-character', 'drama-scene', 'drama-prop', 'drama-shot', 'text-generate',
  ...Object.keys(canvasRunImageToolNodeLabels) as CanvasRunNodeKind[],
  ...Object.keys(canvasRunKernelOnlyNodeLabels) as CanvasRunNodeKind[],
])

// Fields the xingmang-canvas kernel adds to every run-graph node (#1392). None
// of them is passed on to an executor. A value that leaves the request exactly
// as the desktop already sends it is accepted; any other value marks the node
// as unsupported so a run that reaches it is refused before money is spent,
// rather than run with the parameter silently dropped.
const kernelRunFields = [
  'routerStrategy', 'textWebSearch', 'imageCandidateCount', 'videoCandidateCount', 'imageEditMask',
  'interiorTask', 'exteriorTask', 'storyboardTask', 'commerceTask', 'imageReferenceOrder', 'generateAudio',
  'videoProtocol', 'imageTransform', 'imageCollageInputOrder', 'tileInput', 'videoReferenceOrder',
  'imageOutputIndex', 'frameTimestampSeconds',
] as const
const maximumKernelFieldUnits = 20 * 1024 * 1024
const forbiddenKernelFieldKey = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|secret|password)/i

/**
 * Walks a structured value the desktop never interprets, so only its size and
 * shape matter. The budget is shared by the whole graph: the values are
 * dropped after parsing, but 5 000 nodes each carrying a 64 KB mask would
 * still be a lot of work for one IPC call.
 */
function assertBoundedKernelValue(value: unknown, label: string, budget: { remaining: number }, depth = 0): void {
  budget.remaining -= 1
  if (budget.remaining < 0) throw new Error('工作流规模超过安全上限')
  if (depth > 8) throw new Error(`${label}格式错误`)
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label}格式错误`)
    return
  }
  if (typeof value === 'string') {
    if (value.length > 10_000 || value.includes('\0')) throw new Error(`${label}格式错误`)
    budget.remaining -= value.length
    if (budget.remaining < 0) throw new Error('工作流规模超过安全上限')
    return
  }
  if (Array.isArray(value)) {
    if (value.length > 4_096) throw new Error(`${label}格式错误`)
    for (const entry of value) assertBoundedKernelValue(entry, label, budget, depth + 1)
    return
  }
  if (!isRecord(value)) throw new Error(`${label}格式错误`)
  const entries = Object.entries(value)
  if (entries.length > 256) throw new Error(`${label}格式错误`)
  for (const [key, entry] of entries) {
    if (!key || key.length > 128 || forbiddenKernelFieldKey.test(key)) throw new Error(`${label}格式错误`)
    assertBoundedKernelValue(entry, label, budget, depth + 1)
  }
}

function isKernelOnlyNodeKind(kind: CanvasRunNodeKind): kind is CanvasRunKernelOnlyNodeKind {
  return Object.prototype.hasOwnProperty.call(canvasRunKernelOnlyNodeLabels, kind)
}

function isImageToolNodeKind(kind: CanvasRunNodeKind): kind is CanvasRunImageToolNodeKind {
  return Object.prototype.hasOwnProperty.call(canvasRunImageToolNodeLabels, kind)
}

/** What an image-tool node carries once the desktop runs it (画布完善第 7 条第三步). */
interface ParsedImageToolFields {
  imageTransform?: CanvasImageTransformRecipe
  imageCollageInputOrder?: CanvasImageCollageInputOrder
  tileInput?: CanvasTileInputSelection
  imageOutputIndex?: number
}

/**
 * The image-tool fields of a node the desktop runs: the recipe on the four
 * kinds the page processes, the arranged order on a collage, the chosen
 * picture on a tile. On any other node they stay what kernelFieldsUnsupported
 * says. imageOutputIndex picks one picture of a batch, as on the web host
 * (xingmang-canvas lib/canvas-runs.ts): any index the kernel accepts (0-15),
 * and one past what the node makes means the first. Only a grid split makes
 * more than one, so only it passes the index on.
 */
function imageToolFields(kind: CanvasRunNodeKind, data: Record<string, unknown>, budget: { remaining: number }, options: CanvasStartRunParseOptions): ParsedImageToolFields | undefined {
  if (!options.imageTools || !isImageToolNodeKind(kind)) return undefined
  const transformKind = canvasImageTransformKindForNode(kind)
  const fields: ParsedImageToolFields = {}
  let outputCount = 1
  if (data.imageTransform !== undefined) {
    if (!transformKind) throw new Error('图片处理参数只能保存在图片工具节点中')
    const parsed = parseCanvasImageTransformRecipe(kind, data.imageTransform, budget)
    fields.imageTransform = parsed.recipe
    outputCount = parsed.expectation.count
  }
  if (data.imageCollageInputOrder !== undefined) {
    if (transformKind !== 'collage') throw new Error('拼图输入顺序只能保存在拼图节点中')
    assertBoundedKernelValue(data.imageCollageInputOrder, '画布拼图顺序', budget)
    fields.imageCollageInputOrder = parseCanvasImageCollageInputOrder(data.imageCollageInputOrder)
  }
  if (data.tileInput !== undefined) {
    if (transformKind !== 'tile') throw new Error('只有平铺图片节点可以选择贴图输入')
    assertBoundedKernelValue(data.tileInput, '画布平铺输入', budget)
    fields.tileInput = parseCanvasTileInput(data.tileInput)
  }
  if (data.imageOutputIndex !== undefined) {
    if (!transformKind || !Number.isSafeInteger(data.imageOutputIndex) || (data.imageOutputIndex as number) < 0 || (data.imageOutputIndex as number) >= 16) {
      throw new Error('图片批次选中序号无效')
    }
    if (transformKind === 'grid-split') fields.imageOutputIndex = (data.imageOutputIndex as number) < outputCount ? data.imageOutputIndex as number : 0
  }
  return fields
}

function optionalCandidateCount(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 4) throw new Error(`${label}格式错误`)
  return value as number
}

function runsImageCandidates(kind: CanvasRunNodeKind): boolean {
  return kind === 'image' || kind === 'image-generate' || kind === 'image-edit'
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${label}格式错误`)
  return value
}

function referenceSlotCount(value: unknown, label: string, maximum: number, budget: { remaining: number }): number | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.slots) || value.slots.length > maximum) throw new Error(`${label}格式错误`)
  assertOnlyFields(value, ['version', 'slots'], label)
  if (value.slots.some((slot) => !isRecord(slot))) throw new Error(`${label}格式错误`)
  assertBoundedKernelValue(value, label, budget)
  return value.slots.length
}

/** What a node carries once the desktop runs reference orders (画布完善第 8 条). */
interface ParsedReferenceOrderFields {
  imageReferenceOrder?: CanvasImageReferenceOrder
  videoReferenceOrder?: CanvasVideoReferenceOrder
}

/**
 * The picture roles of an image, image-generate, image-edit or text-generate
 * node and the reference order of a video node, parsed in full with the
 * kernel's rules (canvas-reference-order.ts) because they change the request.
 * An empty video order is what the desktop already does, so it is dropped and
 * the node keeps its fingerprint.
 */
function referenceOrderFields(kind: CanvasRunNodeKind, data: Record<string, unknown>, budget: { remaining: number }, options: CanvasStartRunParseOptions): ParsedReferenceOrderFields {
  if (!options.referenceOrder) return {}
  const fields: ParsedReferenceOrderFields = {}
  if (data.imageReferenceOrder !== undefined && canvasImageReferenceNodeKind(kind)) {
    assertBoundedKernelValue(data.imageReferenceOrder, '画布参考图角色', budget)
    fields.imageReferenceOrder = parseCanvasNodeImageReferenceOrder(kind, data.imageReferenceOrder)
  }
  if (data.videoReferenceOrder !== undefined && canvasVideoReferenceNodeKind(kind)) {
    assertBoundedKernelValue(data.videoReferenceOrder, '画布视频参考顺序', budget)
    const order = parseCanvasVideoReferenceOrder(data.videoReferenceOrder)
    if (order.slots.length > 0) fields.videoReferenceOrder = order
  }
  return fields
}

function sceneTasksRun(options: CanvasStartRunParseOptions): boolean {
  return options.scenarioTemplates === true && options.referenceOrder === true
}

/** What a node carries once the desktop runs scene tasks (画布完善第 8 条第二步). */
interface ParsedSceneTaskFields {
  commerceTask?: CanvasCommerceTask
  interiorTask?: CanvasInteriorTask
  exteriorTask?: CanvasExteriorTask
  storyboardTask?: CanvasStoryboardTask
}

/**
 * The four scene tasks, parsed in full with the kernel's rules
 * (canvas-scene-tasks.ts) because they write the prompt. As on the web host,
 * a task on a node that cannot carry one fails the whole request.
 */
function sceneTaskFields(kind: CanvasRunNodeKind, data: Record<string, unknown>, budget: { remaining: number }, options: CanvasStartRunParseOptions): ParsedSceneTaskFields {
  if (!sceneTasksRun(options)) return {}
  const fields: ParsedSceneTaskFields = {}
  if (data.interiorTask !== undefined) {
    assertBoundedKernelValue(data.interiorTask, '画布室内创作配置', budget)
    fields.interiorTask = parseCanvasNodeInteriorTask(kind, data.interiorTask)
  }
  if (data.exteriorTask !== undefined) {
    assertBoundedKernelValue(data.exteriorTask, '画布室外创作配置', budget)
    fields.exteriorTask = parseCanvasNodeExteriorTask(kind, data.exteriorTask)
  }
  if (data.storyboardTask !== undefined) {
    assertBoundedKernelValue(data.storyboardTask, '画布故事板配置', budget)
    fields.storyboardTask = parseCanvasNodeStoryboardTask(kind, data.storyboardTask)
  }
  if (data.commerceTask !== undefined) {
    assertBoundedKernelValue(data.commerceTask, '画布电商创作配置', budget)
    fields.commerceTask = parseCanvasNodeCommerceTask(kind, data.commerceTask)
  }
  return fields
}

/**
 * The kernel's routerStrategy (xingmang-canvas runtime/router-strategy.ts):
 * version 1 and one of two choices, nothing else. Kept only on a router while
 * the desktop runs strategies (canvas-node-executors.ts selectCanvasRouterInputs).
 */
function optionalRouterStrategy(kind: CanvasRunNodeKind, value: unknown, run: boolean): CanvasRouterStrategy | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || value.version !== 1 || (value.strategy !== 'first-available' && value.strategy !== 'all')) {
    throw new Error('画布路由策略格式错误')
  }
  assertOnlyFields(value, ['version', 'strategy'], '画布路由策略')
  return run && kind === 'router' ? { version: 1, strategy: value.strategy } : undefined
}

/**
 * Returns why the desktop cannot run this node as the kernel asked, or
 * undefined when every kernel field is absent or equal to what the desktop
 * already does. The wording names what the user switched on, never a field.
 */
function kernelFieldsUnsupported(
  kind: CanvasRunNodeKind,
  data: Record<string, unknown>,
  budget: { remaining: number },
  options: CanvasStartRunParseOptions,
  /** imageToolFields already parsed this node's image-tool fields: they are run, not refused. */
  imageToolsRun = false,
): string | undefined {
  const reasons: string[] = []
  // Image kinds run 2-4 independent requests (canvas-run-engine.ts); the
  // kernel never sends a count for any other kind.
  const imageCandidates = optionalCandidateCount(data.imageCandidateCount, '画布图片生成数量')
  if (imageCandidates !== undefined && imageCandidates > 1 && !runsImageCandidates(kind)) reasons.push('一次出多张图')
  const videoCandidates = optionalCandidateCount(data.videoCandidateCount, '画布视频生成数量')
  if (videoCandidates !== undefined && videoCandidates > 1) reasons.push('一次出多个视频')
  if (optionalBoolean(data.textWebSearch, '画布联网搜索开关') === true) reasons.push('联网搜索')
  // xingmang-canvas runtime/video-audio.ts: undefined keeps the provider's
  // default and false is an explicit request for a silent video. The desktop
  // sends neither, so only undefined leaves the request unchanged.
  if (optionalBoolean(data.generateAudio, '画布生成音频设置') !== undefined) reasons.push('生成音频设置')
  // Parsed for its shape whatever the switch; kept by optionalRouterStrategy
  // only where it runs. A host that runs no strategies refuses it rather than
  // run the historical router, which hands each connection one input (D06).
  if (data.routerStrategy !== undefined) {
    optionalRouterStrategy(kind, data.routerStrategy, false)
    if (!(options.routerStrategy && kind === 'router')) reasons.push('路由策略')
  }
  if (data.videoProtocol !== undefined) {
    if (data.videoProtocol !== 'relay-videos' && data.videoProtocol !== 'xai-native' && data.videoProtocol !== 'ark-seedance') throw new Error('画布视频接口格式错误')
    // The desktop always submits through the relay's /v1/videos.
    if (data.videoProtocol !== 'relay-videos') reasons.push('这个视频接口')
  }
  // referenceOrderFields parses both orders on the kinds that use them while
  // the desktop runs them (画布完善第 8 条); anywhere else they stay refused.
  if (!(options.referenceOrder && canvasVideoReferenceNodeKind(kind))) {
    const videoSlots = referenceSlotCount(data.videoReferenceOrder, '画布视频参考顺序', 12, budget)
    if (videoSlots !== undefined && videoSlots > 0) reasons.push('视频参考顺序')
  }
  if (!(options.referenceOrder && canvasImageReferenceNodeKind(kind))) {
    const imageSlots = referenceSlotCount(data.imageReferenceOrder, '画布参考图角色', 4, budget)
    if (imageSlots !== undefined) reasons.push('参考图角色')
  }
  if (data.imageOutputIndex !== undefined && !imageToolsRun) {
    if (!Number.isSafeInteger(data.imageOutputIndex) || (data.imageOutputIndex as number) < 0 || (data.imageOutputIndex as number) > 10_000) throw new Error('画布图片输出序号格式错误')
    reasons.push('图片处理')
  }
  if (data.frameTimestampSeconds !== undefined) {
    if (typeof data.frameTimestampSeconds !== 'number' || !Number.isFinite(data.frameTimestampSeconds) || data.frameTimestampSeconds < 0 || data.frameTimestampSeconds > 86_400) {
      throw new Error('画布抽帧时间格式错误')
    }
    // A frame-extract node is the only one the desktop decodes a frame for.
    if (kind !== 'frame-extract' || !options.frameExtract) reasons.push('视频抽帧')
  }
  // Without its own executor a frame-extract node would otherwise fall back to
  // the paid video executor (canvas-run-engine.ts executorFor refuses too).
  if (kind === 'frame-extract' && !options.frameExtract) reasons.push('视频抽帧')
  const structured: Array<[string, string, string]> = [
    ['commerceTask', '画布电商创作配置', '电商创作'],
    ['interiorTask', '画布室内创作配置', '室内创作'],
    ['exteriorTask', '画布室外创作配置', '室外创作'],
    ['storyboardTask', '画布故事板配置', '故事板'],
    ['imageTransform', '画布图片处理配置', '图片处理'],
    ['imageCollageInputOrder', '画布拼图顺序', '图片处理'],
    ['tileInput', '画布平铺输入', '图片处理'],
  ]
  for (const [field, label, reason] of structured) {
    if (data[field] === undefined) continue
    if (imageToolsRun && (field === 'imageTransform' || field === 'imageCollageInputOrder' || field === 'tileInput')) continue
    // sceneTaskFields parsed these, or refused the node outright.
    if (sceneTasksRun(options) && (field === 'commerceTask' || field === 'interiorTask' || field === 'exteriorTask' || field === 'storyboardTask')) continue
    if (!isRecord(data[field]) && !Array.isArray(data[field])) throw new Error(`${label}格式错误`)
    assertBoundedKernelValue(data[field], label, budget)
    reasons.push(reason)
  }
  if (isKernelOnlyNodeKind(kind)) return `「${canvasRunKernelOnlyNodeLabels[kind]}」节点桌面版暂不支持，本次未提交任何付费请求`
  if (isImageToolNodeKind(kind) && !imageToolsRun) return `「${canvasRunImageToolNodeLabels[kind]}」节点桌面版暂不支持，本次未提交任何付费请求`
  if (reasons.length === 0) return undefined
  return `「${[...new Set(reasons)].join('、')}」桌面版暂不支持，本次未提交任何付费请求`
}

/**
 * The mask of a masked edit (画布完善第 5 条), image-edit nodes only, as the
 * kernel stores it there (parseNodeImageEditMask). It is paid for and changes
 * the request, so unlike the fields above it is parsed in full and passed on.
 */
function optionalImageEditMask(kind: CanvasRunNodeKind, value: unknown, budget: { remaining: number }): CanvasImageEditMask | undefined {
  if (value === undefined) return undefined
  if (kind !== 'image-edit') throw new Error('蒙版局部修改配置只能保存在局部修改图像节点中')
  assertBoundedKernelValue(value, '画布蒙版', budget)
  return parseCanvasImageEditMask(value)
}

function optionalCanvasString(value: unknown, label: string, maximum: number): string | undefined {
  return value === undefined || value === '' ? undefined : requiredCanvasString(value, label, maximum)
}

function canvasString(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum || /[\x00-\x1F\x7F]/.test(value)) {
    throw new Error(`${label}格式错误`)
  }
  return value
}

function assertOnlyFields(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const fields = new Set(allowed)
  if (Object.keys(value).some((key) => !fields.has(key))) throw new Error(`${label}包含未知字段`)
}

export function parseCanvasAssetQuery(value: unknown): CanvasAssetQuery {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error('画布资产查询格式错误')
  assertOnlyFields(value, ['offset', 'limit', 'mediaType', 'search', 'view', 'tag', 'source', 'sort', 'prompt', 'runId', 'nodeId'], '画布资产查询')
  const offset = value.offset ?? 0
  const limit = value.limit ?? 24
  const mediaType = value.mediaType ?? 'all'
  const search = value.search ?? ''
  const view = value.view
  const tag = value.tag ?? ''
  const source = value.source
  const sort = value.sort
  const prompt = value.prompt ?? ''
  const runId = value.runId
  const nodeId = value.nodeId
  // The ceiling matches the library index rather than the old 500, which turned
  // deep paging into an error once a library grew past twenty pages.
  if (!Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) > 20_000) throw new Error('画布资产分页位置无效')
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new Error('画布资产分页数量无效')
  if (mediaType !== 'all' && mediaType !== 'image' && mediaType !== 'video' && mediaType !== 'audio') throw new Error('画布资产媒体类型无效')
  if (typeof search !== 'string' || search.length > 128 || /[\x00-\x1F\x7F]/.test(search)) throw new Error('画布资产搜索内容无效')
  if (view !== undefined && view !== 'all' && view !== 'favorites' && view !== 'recent' && view !== 'trash') throw new Error('画布资产快速视图无效')
  if (typeof tag !== 'string' || tag.length > 32 || /[\x00-\x1F\x7F]/.test(tag)) throw new Error('画布资产标签筛选无效')
  if (source !== undefined && source !== 'all' && source !== 'generated' && source !== 'imported' && source !== 'legacy') throw new Error('画布资产来源筛选无效')
  if (sort !== undefined && sort !== 'created-desc' && sort !== 'created-asc' && sort !== 'used-desc' && sort !== 'name-asc') throw new Error('画布资产排序无效')
  if (typeof prompt !== 'string' || prompt.length > 2_000 || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(prompt)) throw new Error('画布资产提示词筛选无效')
  if (runId !== undefined) requiredCanvasString(runId, '画布运行标识', 256)
  if (nodeId !== undefined) requiredCanvasString(nodeId, '画布节点标识', 256)
  return {
    offset: offset as number,
    limit: limit as number,
    mediaType,
    ...(search.trim() ? { search: search.trim() } : {}),
    ...(view ? { view } : {}),
    ...(tag.trim() ? { tag: tag.trim() } : {}),
    ...(source ? { source } : {}),
    ...(sort ? { sort } : {}),
    ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
    ...(runId ? { runId: runId as string } : {}),
    ...(nodeId ? { nodeId: nodeId as string } : {}),
  }
}

/**
 * 「重新下载」只带运行和节点两个编号：链接、请求号、项目都由主进程按当前登录和当前项目定，
 * 画布被投毒也只能让主进程把一张已经付过钱的图再下一次，存进这个项目自己的素材库。
 */
export function parseCanvasImageDownloadRetryInput(value: unknown): { runId: string; nodeId: string } {
  if (!isRecord(value)) throw new Error('重新下载请求格式错误')
  assertOnlyFields(value, ['runId', 'nodeId'], '重新下载请求')
  return {
    runId: requiredCanvasString(value.runId, '画布运行标识', 256),
    nodeId: requiredCanvasString(value.nodeId, '画布节点标识', 256),
  }
}

export function parseCanvasAssetId(value: unknown): string {
  const assetId = requiredCanvasString(value, '画布资产标识', 64)
  if (!assetIdPattern.test(assetId)) throw new Error('画布资产标识格式错误')
  return assetId
}

export function parseCanvasRenameAssetInput(value: unknown): CanvasRenameAssetInput {
  if (!isRecord(value)) throw new Error('画布资产重命名请求格式错误')
  assertOnlyFields(value, ['assetId', 'displayName'], '画布资产重命名请求')
  const assetId = parseCanvasAssetId(value.assetId)
  if (typeof value.displayName !== 'string') throw new Error('画布资产显示名称格式错误')
  const displayName = value.displayName.trim()
  if (!displayName || displayName.length > 120 || /[\x00-\x1F\x7F<>:"/\\|?*]/.test(displayName)) {
    throw new Error('画布资产显示名称格式错误')
  }
  return { assetId, displayName }
}

export function parseCanvasUpdateAssetMetadataInput(value: unknown): CanvasUpdateAssetMetadataInput {
  if (!isRecord(value)) throw new Error('画布资产整理信息格式错误')
  assertOnlyFields(value, ['assetId', 'favorite', 'tags'], '画布资产整理信息')
  const assetId = parseCanvasAssetId(value.assetId)
  const favorite = value.favorite
  if (favorite !== undefined && typeof favorite !== 'boolean') throw new Error('画布资产收藏状态格式错误')
  let tags: string[] | undefined
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.length > 12) throw new Error('画布资产标签格式错误')
    tags = value.tags.map((entry) => {
      if (typeof entry !== 'string') throw new Error('画布资产标签格式错误')
      const tag = entry.trim()
      if (!tag || tag.length > 32 || /[\x00-\x1F\x7F]/.test(tag)) throw new Error('画布资产标签格式错误')
      return tag
    })
    if (new Set(tags.map((tag) => tag.toLocaleLowerCase('zh-CN'))).size !== tags.length) {
      throw new Error('画布资产标签不能重复')
    }
  }
  if (favorite === undefined && tags === undefined) throw new Error('画布资产整理信息不能为空')
  return { assetId, ...(favorite !== undefined ? { favorite } : {}), ...(tags !== undefined ? { tags } : {}) }
}

function promptPresetText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value)) {
    throw new Error(`${label}格式错误`)
  }
  return value.trim()
}

function promptPresetTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 16) throw new Error('画布提示词标签格式错误')
  const tags = value.map((tag) => promptPresetText(tag, '画布提示词标签', 32))
  if (new Set(tags).size !== tags.length) throw new Error('画布提示词标签不能重复')
  return tags
}

export function parseCanvasPromptPresetInput(value: unknown): CanvasPromptPresetInput {
  if (!isRecord(value)) throw new Error('画布提示词预设请求格式错误')
  assertOnlyFields(value, ['name', 'prompt', 'tags'], '画布提示词预设请求')
  const tags = promptPresetTags(value.tags)
  return {
    name: promptPresetText(value.name, '画布提示词名称', maximumPromptPresetNameLength),
    prompt: promptPresetText(value.prompt, '画布提示词内容', 40_000),
    ...(tags ? { tags } : {}),
  }
}

export function parseCanvasPromptPresetUpdate(value: unknown): CanvasPromptPresetUpdate {
  if (!isRecord(value)) throw new Error('画布提示词预设更新格式错误')
  assertOnlyFields(value, ['id', 'name', 'prompt', 'tags'], '画布提示词预设更新')
  const id = requiredCanvasString(value.id, '画布提示词预设标识', 80)
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(id)) throw new Error('画布提示词预设标识格式错误')
  const name = value.name === undefined ? undefined : promptPresetText(value.name, '画布提示词名称', maximumPromptPresetNameLength)
  const prompt = value.prompt === undefined ? undefined : promptPresetText(value.prompt, '画布提示词内容', 40_000)
  const tags = promptPresetTags(value.tags)
  if (name === undefined && prompt === undefined && tags === undefined) throw new Error('画布提示词预设更新内容为空')
  return { id, ...(name ? { name } : {}), ...(prompt ? { prompt } : {}), ...(tags ? { tags } : {}) }
}

export interface CanvasCreateProjectContent {
  workflowContent: string
  sourceProjectId?: string
}

/**
 * The two optional arguments the canvas kernel adds to createProject when it
 * saves the open project as a new one. Absent both, it is a plain new project.
 * The content is parsed again by the project store with the save validator.
 */
export function parseCanvasCreateProjectContent(contentInput: unknown, optionsInput: unknown): CanvasCreateProjectContent | undefined {
  if (contentInput === undefined && optionsInput === undefined) return undefined
  const workflowContent = requiredCanvasText(contentInput, '画布项目内容', 20 * 1024 * 1024)
  if (optionsInput === undefined) return { workflowContent }
  if (!isRecord(optionsInput)) throw new Error('画布项目复制选项格式错误')
  assertOnlyFields(optionsInput, ['sourceProjectId'], '画布项目复制选项')
  if (optionsInput.sourceProjectId === undefined) return { workflowContent }
  const sourceProjectId = requiredCanvasString(optionsInput.sourceProjectId, '画布项目标识', 64)
  if (!/^[a-f0-9-]{36}$/.test(sourceProjectId)) throw new Error('画布项目标识格式错误')
  return { workflowContent, sourceProjectId }
}

export function parseCanvasPromptPresetId(value: unknown): string {
  const id = requiredCanvasString(value, '画布提示词预设标识', 80)
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(id)) throw new Error('画布提示词预设标识格式错误')
  return id
}

function parseRunScope(value: unknown): CanvasRunScope {
  if (!isRecord(value) || typeof value.kind !== 'string') throw new Error('画布运行范围格式错误')
  if (value.kind === 'all') {
    assertOnlyFields(value, ['kind'], '画布运行范围')
    return { kind: 'all' }
  }
  if (value.kind === 'to-node' || value.kind === 'from-node') {
    assertOnlyFields(value, ['kind', 'nodeId'], '画布运行范围')
    return { kind: value.kind, nodeId: requiredCanvasString(value.nodeId, '运行节点标识', 256) }
  }
  if (value.kind === 'selection' || value.kind === 'dirty') {
    assertOnlyFields(value, ['kind', 'nodeIds'], '画布运行范围')
    if (!Array.isArray(value.nodeIds) || value.nodeIds.length === 0 || value.nodeIds.length > 5_000) throw new Error('画布运行节点范围格式错误')
    const nodeIds = value.nodeIds.map((id) => requiredCanvasString(id, '运行节点标识', 256))
    return { kind: value.kind, nodeIds }
  }
  throw new Error('画布运行范围格式错误')
}

export interface CanvasStartRunParseOptions {
  /** Whether frame-extract nodes run; the canvas window passes desktopCanvasCapabilities.features.frameExtract. */
  frameExtract: boolean
  /** Whether image-tool nodes run (画布完善第 7 条第三步); defaults to desktopCanvasCapabilities.features.imageTools. */
  imageTools?: boolean
  /** Whether picture roles and video reference orders run (第 8 条); defaults to desktopCanvasCapabilities.features.referenceOrder. */
  referenceOrder?: boolean
  /**
   * Whether the four scene tasks run (第 8 条第二步); defaults to
   * desktopCanvasCapabilities.features.scenarioTemplates. Every task needs
   * picture roles, so they run only with referenceOrder too.
   */
  scenarioTemplates?: boolean
  /** Whether router nodes run the kernel's two strategies (D06); defaults to desktopCanvasCapabilities.features.routerStrategy. */
  routerStrategy?: boolean
}

export function parseCanvasStartRunInput(
  value: unknown,
  options: CanvasStartRunParseOptions = {
    frameExtract: desktopCanvasCapabilities.features.frameExtract,
    imageTools: desktopCanvasCapabilities.features.imageTools,
    referenceOrder: desktopCanvasCapabilities.features.referenceOrder,
    scenarioTemplates: desktopCanvasCapabilities.features.scenarioTemplates,
    routerStrategy: desktopCanvasCapabilities.features.routerStrategy,
  },
): CanvasStartRunInput {
  if (!isRecord(value)) throw new Error('画布运行请求格式错误')
  // The kernel's agent panel starts runs on the user's behalf from a cloud
  // conversation the desktop does not have. Refuse it by name instead of the
  // generic unknown-field error, so the reason reads as a decision.
  if (value.agentExecution !== undefined) throw new Error('桌面版不支持由 Agent 发起运行')
  assertOnlyFields(value, ['graph', 'scope', 'agentExecution'], '画布运行请求')
  if (!isRecord(value.graph) || !Array.isArray(value.graph.nodes) || !Array.isArray(value.graph.edges)) {
    throw new Error('画布运行图格式错误')
  }
  assertOnlyFields(value.graph, ['nodes', 'edges'], '画布运行图')
  if (value.graph.nodes.length > 5_000 || value.graph.edges.length > 20_000) throw new Error('工作流规模超过安全上限')
  let promptBytes = 0
  const kernelFieldBudget = { remaining: maximumKernelFieldUnits }
  const nodes: CanvasRunGraph['nodes'] = value.graph.nodes.map((entry) => {
    if (!isRecord(entry) || !isRecord(entry.data)) throw new Error('画布运行节点格式错误')
    assertOnlyFields(entry, ['id', 'kind', 'definitionVersion', 'disabled', 'data'], '画布运行节点')
    assertOnlyFields(entry.data, [
      'prompt', 'model', 'group', 'quality', 'size', 'imageResolution', 'seconds', 'adoptedAssetId',
      'videoMode', 'videoResolution', 'videoAspectRatio', 'promptOptimization',
      ...kernelRunFields,
    ], '画布运行节点数据')
    const kind = requiredCanvasString(entry.kind, '画布节点类型', 64) as CanvasRunNodeKind
    if (!canvasNodeKinds.has(kind)) throw new Error('画布节点类型不受支持')
    const imageTools = imageToolFields(kind, entry.data, kernelFieldBudget, options)
    // Tasks before roles, in the web host's order, so a broken pair reads the same there and here.
    const sceneTasks = sceneTaskFields(kind, entry.data, kernelFieldBudget, options)
    const referenceOrders = referenceOrderFields(kind, entry.data, kernelFieldBudget, options)
    const desktopUnsupported = kernelFieldsUnsupported(kind, entry.data, kernelFieldBudget, options, imageTools !== undefined)
    // Range-checked by kernelFieldsUnsupported above; kept only where it runs.
    const frameTimestampSeconds = kind === 'frame-extract' && options.frameExtract
      ? (typeof entry.data.frameTimestampSeconds === 'number' ? entry.data.frameTimestampSeconds : 0)
      : undefined
    const imageEditMask = optionalImageEditMask(kind, entry.data.imageEditMask, kernelFieldBudget)
    const routerStrategy = optionalRouterStrategy(kind, entry.data.routerStrategy, options.routerStrategy === true)
    if (!Number.isSafeInteger(entry.definitionVersion) || (entry.definitionVersion as number) < 1 || (entry.definitionVersion as number) > 10_000) throw new Error('画布节点版本格式错误')
    if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') throw new Error('画布节点禁用状态格式错误')
    const prompt = canvasPrompt(entry.data.prompt, '画布节点提示词', 100_000)
    promptBytes += Buffer.byteLength(prompt, 'utf8')
    if (promptBytes > maximumRunPromptBytes) throw new Error('工作流规模超过安全上限')
    const model = canvasString(entry.data.model, '画布节点模型', 512)
    const group = optionalCanvasString(entry.data.group, '画布分组', 128)
    const quality = optionalCanvasString(entry.data.quality, '画布画质', 64)
    const size = optionalCanvasString(entry.data.size, '画布尺寸', 64)
    const imageResolution = optionalCanvasString(entry.data.imageResolution, '画布生图清晰度', 2)
    if (imageResolution && imageResolution !== '1K' && imageResolution !== '2K' && imageResolution !== '4K') {
      throw new Error('画布生图清晰度不受支持')
    }
    const seconds = entry.data.seconds === undefined || entry.data.seconds === ''
      ? undefined
      : canvasString(entry.data.seconds, '画布视频时长', 8)
    if (seconds && !/^(?:[1-9]|1[0-5])$/.test(seconds)) throw new Error('画布视频时长必须是 1-15 秒的整数')
    const adoptedAssetId = optionalCanvasString(entry.data.adoptedAssetId, '画布资产标识', 64)
    if (adoptedAssetId && !assetIdPattern.test(adoptedAssetId)) throw new Error('画布资产标识格式错误')
    const videoMode = optionalCanvasString(entry.data.videoMode, '画布 MiniMax 生成模式', 16)
    if (videoMode && !['auto', 't2va', 'i2va', 'fl2va', 'l2va', 'ref2va'].includes(videoMode)) throw new Error('画布 MiniMax 生成模式不受支持')
    const videoResolution = optionalCanvasString(entry.data.videoResolution, '画布 MiniMax 分辨率', 8)
    if (videoResolution && videoResolution !== '480p' && videoResolution !== '720p') throw new Error('画布 MiniMax 分辨率不受支持')
    const videoAspectRatio = optionalCanvasString(entry.data.videoAspectRatio, '画布 MiniMax 视频比例', 8)
    if (videoAspectRatio && !['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '9:21', '4:5', '5:4'].includes(videoAspectRatio)) throw new Error('画布 MiniMax 视频比例不受支持')
    const promptOptimization = entry.data.promptOptimization
    if (promptOptimization !== undefined && typeof promptOptimization !== 'boolean') throw new Error('画布 MiniMax 提示词优化开关格式错误')
    // Already range-checked by kernelFieldsUnsupported above.
    const imageCandidateCount = runsImageCandidates(kind) && typeof entry.data.imageCandidateCount === 'number' && entry.data.imageCandidateCount > 1
      ? entry.data.imageCandidateCount as CanvasRunImageCandidateCount
      : undefined
    const node: CanvasRunGraphNode = {
      id: requiredCanvasString(entry.id, '画布节点标识', 256),
      kind,
      definitionVersion: entry.definitionVersion as number,
      ...(entry.disabled === true ? { disabled: true } : {}),
      ...(desktopUnsupported ? { desktopUnsupported } : {}),
      data: {
        prompt,
        model,
        ...(group ? { group } : {}),
        ...(quality ? { quality } : {}),
        ...(size ? { size } : {}),
        ...(imageResolution ? { imageResolution: imageResolution as CanvasRunGraph['nodes'][number]['data']['imageResolution'] } : {}),
        ...(seconds ? { seconds } : {}),
        ...(adoptedAssetId ? { adoptedAssetId } : {}),
        ...(videoMode ? { videoMode: videoMode as CanvasRunGraph['nodes'][number]['data']['videoMode'] } : {}),
        ...(videoResolution ? { videoResolution: videoResolution as CanvasRunGraph['nodes'][number]['data']['videoResolution'] } : {}),
        ...(videoAspectRatio ? { videoAspectRatio: videoAspectRatio as CanvasRunGraph['nodes'][number]['data']['videoAspectRatio'] } : {}),
        ...(typeof promptOptimization === 'boolean' ? { promptOptimization } : {}),
        ...(imageCandidateCount ? { imageCandidateCount } : {}),
        ...(imageEditMask ? { imageEditMask } : {}),
        ...(frameTimestampSeconds !== undefined ? { frameTimestampSeconds: Object.is(frameTimestampSeconds, -0) ? 0 : frameTimestampSeconds } : {}),
        ...(imageTools?.imageTransform ? { imageTransform: imageTools.imageTransform } : {}),
        ...(imageTools?.imageCollageInputOrder ? { imageCollageInputOrder: imageTools.imageCollageInputOrder } : {}),
        ...(imageTools?.tileInput ? { tileInput: imageTools.tileInput } : {}),
        ...(imageTools?.imageOutputIndex !== undefined ? { imageOutputIndex: imageTools.imageOutputIndex } : {}),
        ...(referenceOrders.imageReferenceOrder ? { imageReferenceOrder: referenceOrders.imageReferenceOrder } : {}),
        ...(referenceOrders.videoReferenceOrder ? { videoReferenceOrder: referenceOrders.videoReferenceOrder } : {}),
        ...sceneTasks,
        ...(routerStrategy ? { routerStrategy } : {}),
      },
    }
    // As on the web host: a task without the picture roles it needs, two tasks
    // on one node, or material B with a size of its own fails the request.
    assertCanvasSceneTaskConfiguration(node.data)
    return node
  })
  const edges: CanvasRunGraph['edges'] = value.graph.edges.map((entry) => {
    if (!isRecord(entry)) throw new Error('画布运行连线格式错误')
    assertOnlyFields(entry, ['id', 'source', 'sourceHandle', 'target', 'targetHandle'], '画布运行连线')
    return {
      id: requiredCanvasString(entry.id, '画布连线标识', 256),
      source: requiredCanvasString(entry.source, '画布连线源节点', 256),
      sourceHandle: requiredCanvasString(entry.sourceHandle, '画布连线源端口', 128),
      target: requiredCanvasString(entry.target, '画布连线目标节点', 256),
      targetHandle: requiredCanvasString(entry.targetHandle, '画布连线目标端口', 128),
    }
  })
  return { graph: { nodes, edges }, scope: parseRunScope(value.scope) }
}
