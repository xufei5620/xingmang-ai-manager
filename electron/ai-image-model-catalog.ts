// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 图片模型能力位（参考图编辑 / 蒙版局部重绘）、系列识别与 Nano Banana 显示别名单一真源。
 * 主进程（ai-chat-protocol、ai-image-service、canvas-image-mask）与渲染层（features/chat/model-names）
 * 共用此零依赖模块，避免能力位与别名规则多处漂移（Phase 3 死结 ④ + G22）。
 */

export type ImageModelFamily = 'gpt-image' | 'gemini-image' | 'jimeng' | 'grok-image' | 'images-api'
export type ImageEditTransport = 'images-edits' | 'chat-completions' | 'none'

export interface ImageModelCapabilityFlags {
  family: ImageModelFamily
  /** 是否支持带参考图编辑（涵盖 GPT Image / Grok Images API 与 Gemini 对话接口改图 #2335）。 */
  supportsEdits: boolean
  /** 是否支持蒙版局部重绘（独立能力位 G22，仅已实测透传 mask 的 gpt-image-2 系列）。 */
  supportsMask: boolean
  /** 编辑请求走哪条接口：GPT/Grok 走 /v1/images/edits，Gemini 走 /v1/chat/completions。 */
  editTransport: ImageEditTransport
}

export const GPT_IMAGE_MODEL_PATTERN = /^gpt-image-[a-z0-9][a-z0-9._-]*$/i
export const JIMENG_MODEL_PATTERN = /^jimeng_[a-z0-9][a-z0-9_]*$/i
export const GROK_IMAGE_MODEL_PATTERN = /^grok-imagine-image(?:-[a-z0-9][a-z0-9._-]*)?$/i
// 谷歌出图型号识别规则：与 xingmang-ai-skill.ts 的 GEMINI_IMAGE_MODEL_PATTERN 保持一字不差（测试钉住）。
export const GEMINI_IMAGE_MODEL_PATTERN = /^(?:(?:gemini-)?nano-banana(?:-[a-z0-9][a-z0-9._-]{0,63})?|gemini-[a-z0-9][a-z0-9._-]{0,63}-image(?:-[a-z0-9][a-z0-9._-]{0,63})?)$/i
export const LEGACY_GEMINI_IMAGE_MODEL_PATTERN = /^(?:gemini-[12][.-]|nano-banana$)/i
export const IMAGES_API_MODEL_PATTERNS: readonly RegExp[] = [
  /^dall-e(?:-|$)/i,
  /^imagen-/i,
  /(?:^|\/)(?:qwen-image|z-image)(?:$|[-_.])/i,
  /^wanx?\d+(?:\.\d+)?-t2i(?:$|[-_.])/i,
  /(?:^|[/_-])flux(?:[-.]|$)/i,
  /(?:^|[/_-])seedream(?:$|[-_.\d])/i,
]
export const IMAGE_EDIT_ONLY_MODEL_PATTERN = /(?:^|[-_.])edit(?:$|[-_.\d])/i

// 与画布内核 imageEditMaskModelSupported 保持一字不差：gpt-image-2.5 等尚未确认中转透传 mask，不放行。
export const IMAGE_EDIT_MASK_MODELS = ['gpt-image-2', 'gpt-image-2-2026-04-21'] as const
const IMAGE_EDIT_MASK_MODEL_SET = new Set<string>(IMAGE_EDIT_MASK_MODELS)

/** G22：对不支持蒙版局部重绘的模型传入 mask 时，必须显式拦截、绝不静默降级为整图重绘白扣费。 */
export const imageEditMaskUnsupportedMessage = '当前模型尚未接通蒙版局部修改，请选择支持的 GPT Image 模型；不会改为整图生成'

// 模型菜单里谷歌的出图模型写谷歌官方的 Nano Banana 系列名，不写型号原名（yoyo 2026-12-10）。
// 只认下面这几个名字（官方型号可以带 -preview），别的照原名显示：带画质、日期后缀的变体猜错了比不改更糟。
export const NANO_BANANA_ALIAS_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:gemini-)?nano-banana-3$/i, 'Nano Banana 3'],
  [/^(?:gemini-)?nano-banana-2\.1$/i, 'Nano Banana 2.1'],
  [/^(?:gemini-3\.1-flash-lite-image(?:-preview)?|nano-banana-2-lite)$/i, 'Nano Banana 2 Lite'],
  [/^(?:gemini-3\.1-flash-image(?:-preview)?|nano-banana-2)$/i, 'Nano Banana 2'],
  [/^(?:gemini-3-pro-image(?:-preview)?|nano-banana-pro)$/i, 'Nano Banana Pro'],
  [/^(?:gemini-2\.5-flash-image(?:-preview)?|nano-banana)$/i, 'Nano Banana'],
]

export function normalizeImageModelId(model: string): string {
  return model.trim()
}

export function isLegacyGeminiImageModel(model: string): boolean {
  return LEGACY_GEMINI_IMAGE_MODEL_PATTERN.test(normalizeImageModelId(model))
}

export function classifyImageModelFamily(model: string): ImageModelFamily | null {
  const normalized = normalizeImageModelId(model)
  if (!normalized) return null
  if (GPT_IMAGE_MODEL_PATTERN.test(normalized)) return 'gpt-image'
  if (JIMENG_MODEL_PATTERN.test(normalized)) return 'jimeng'
  if (GROK_IMAGE_MODEL_PATTERN.test(normalized)) return 'grok-image'
  if (GEMINI_IMAGE_MODEL_PATTERN.test(normalized)) return 'gemini-image'
  if (IMAGE_EDIT_ONLY_MODEL_PATTERN.test(normalized)) return null
  return IMAGES_API_MODEL_PATTERNS.some((pattern) => pattern.test(normalized)) ? 'images-api' : null
}

export function supportsImageModelMask(model: string): boolean {
  return IMAGE_EDIT_MASK_MODEL_SET.has(normalizeImageModelId(model))
}

export function supportsImageModelEdits(model: string): boolean {
  const family = classifyImageModelFamily(model)
  return family === 'gpt-image' || family === 'gemini-image' || family === 'grok-image'
}

export function resolveImageModelFlags(model: string): ImageModelCapabilityFlags | null {
  const family = classifyImageModelFamily(model)
  if (!family) return null
  const supportsEdits = family === 'gpt-image' || family === 'gemini-image' || family === 'grok-image'
  const supportsMask = supportsImageModelMask(model)
  const editTransport: ImageEditTransport = !supportsEdits
    ? 'none'
    : family === 'gemini-image'
      ? 'chat-completions'
      : 'images-edits'
  return { family, supportsEdits, supportsMask, editTransport }
}

/** 菜单、按钮上给客户看的模型名：谷歌出图模型换成 Nano Banana 系列名，别的照原名。 */
export function imageModelDisplayName(model: string): string {
  const normalized = normalizeImageModelId(model)
  return NANO_BANANA_ALIAS_RULES.find(([pattern]) => pattern.test(normalized))?.[1] ?? model
}

/**
 * 同一个显示名下有多个后端型号时的偏好排序：
 * 站上「图片模型」分组配的 nano-banana-* 最优先（0），其次谷歌正式型号（1），最后 -preview（2）。
 */
export function imageModelAliasRank(model: string): number {
  const normalized = normalizeImageModelId(model)
  return /^nano-banana/i.test(normalized) ? 0 : /-preview$/i.test(normalized) ? 2 : 1
}

/** Nano Banana 系列在菜单里的展示顺位（新的在前）；不在别名表里返回 -1。 */
export function imageModelAliasOrder(model: string): number {
  const normalized = normalizeImageModelId(model)
  return NANO_BANANA_ALIAS_RULES.findIndex(([pattern]) => pattern.test(normalized))
}
