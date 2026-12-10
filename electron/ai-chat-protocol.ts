// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).

/**
 * 聊天里附带的文字类文件（Fable 第二轮 Q2）：一条消息最多几个，所有文件合起来最多读多少字。
 * 字数上限留出余量，文件加上客户自己打的字，整条消息不超过 AI_CHAT_LIMITS.messageLength。
 */
export const AI_CHAT_TEXT_FILE_LIMITS = {
  filesPerMessage: 3,
  charsPerMessage: 30_000,
} as const
// 选文件前聊天页先按同一笔账算过，满了就当场说这句、不开选择框；主进程收到的字数不对时也说这句。
export const chatTextFileFullMessage = '该消息的字数已达上限，无法添加文件。请先删除部分文字或文件后再添加。'

export const AI_CHAT_ENDPOINTS = {
  chatCompletions: '/v1/chat/completions',
  imageGenerations: '/v1/images/generations',
  imageEdits: '/v1/images/edits',
  videos: '/v1/videos',
} as const

export const AI_CHAT_LIMITS = {
  modelLength: 128,
  groupLength: 128,
  messageCount: 100,
  messageLength: 40_000,
  totalMessageLength: 120_000,
  promptLength: 40_000,
  // An 8 MB owned image expands to roughly 10.7 MB after base64 encoding.
  videoImageLength: 12 * 1024 * 1024,
  maxTokens: 131_072,
  // 聊天里附带的截图。每张先在主进程压到 2 MB 以内，一次请求最多 8 张，请求体
  // 控制在二十来 MB；更早消息里的图片超出部分改成一句说明，不再重复发送。
  imagesPerMessage: 4,
  imagesPerRequest: 8,
} as const

/**
 * 聊天页「常用的话」（Fable 第二轮 Q7）：最多存几条、一条最长多少字。聊天页存的时候按它截，
 * 「迁移到新电脑」导出、导入时主进程按它挡住不成样的文件。
 */
export const AI_CHAT_PHRASE_LIMITS = {
  count: 30,
  length: 2_000,
} as const

export type AiChatGroup = {
  id: string
  label: string
  ratio?: number
}

export type AiChatRole = 'system' | 'user' | 'assistant'

export type AiChatMessage = {
  role: AiChatRole
  content: string
  /** Owned image asset ids attached by the user; resolved to bytes only in the main process. */
  images?: readonly string[]
}

export type ChatCompletionsContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export type ChatCompletionsWireMessage = {
  role: AiChatRole
  content: string | ChatCompletionsContentPart[]
}

export type AiChatParameters = {
  temperature?: number
  topP?: number
  maxTokens?: number
  frequencyPenalty?: number
  presencePenalty?: number
  seed?: number
}

export type ImageQuality = 'low' | 'medium' | 'high' | 'auto'
export type ImageResolution = '1K' | '2K' | '4K'
// images-api：名字规则认出来的别家出图型号（seedream、Flux、通义等），走 Images API、尺寸交给服务定。
export type ImageModelProvider = 'gpt-image' | 'gemini-image' | 'jimeng' | 'grok-image' | 'images-api'
export type VideoModelProvider = 'grok-video' | 'minimax-h3'
export type MiniMaxVideoMode = 't2va' | 'i2va' | 'fl2va' | 'l2va' | 'ref2va'
export type MiniMaxVideoResolution = '480p' | '720p'
export type MiniMaxVideoAspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4' | '21:9' | '9:21' | '4:5' | '5:4'

export type ImageSizePolicy =
  | {
      kind: 'allow-list'
      values: readonly string[]
      default: string
    }
  | {
      kind: 'divisible'
      divisor: number
      min: number
      max: number
      default: string
    }

export type ChatModelCapability = {
  kind: 'chat'
  model: string
  // 只有名字一看就是视频、这里又认不出的型号是 false / true（见 UNRECOGNIZED_VIDEO_MODEL_PATTERN）。
  available: boolean
  hidden: boolean
  source: 'fallback'
}

export type ImageModelCapability = {
  kind: 'image'
  model: string
  provider: ImageModelProvider
  available: boolean
  hidden: boolean
  source: 'preset' | 'fallback'
  sizePolicy: ImageSizePolicy
  qualities: readonly ImageQuality[]
  defaultQuality?: ImageQuality
  resolutions: readonly ImageResolution[]
  defaultResolution: ImageResolution
  supportsEdits: boolean
  unavailableReason?: string
}

export type VideoModelCapability = {
  kind: 'video'
  model: string
  provider: VideoModelProvider
  available: true
  hidden: false
  source: 'preset' | 'fallback'
  minimumSeconds: number
  maximumSeconds: 15
  supportsImageInput: boolean
  supportsVideoInput: boolean
  supportsAudioInput: boolean
}

export type AiModelCapability = ChatModelCapability | ImageModelCapability | VideoModelCapability

export type ChatCompletionsRequestBody = {
  model: string
  messages: AiChatMessage[]
  stream: boolean
  temperature?: number
  top_p?: number
  max_tokens?: number
  frequency_penalty?: number
  presence_penalty?: number
  seed?: number
}

/** What actually goes over the wire: image ids replaced by data URIs. */
export type ChatCompletionsWireBody = Omit<ChatCompletionsRequestBody, 'messages'> & {
  messages: ChatCompletionsWireMessage[]
}

export type ImagesApiGenerationRequestBody = {
  model: string
  prompt: string
  n: 1
  response_format?: 'b64_json'
  size?: string
  quality?: ImageQuality
  extra_fields?: {
    width: number
    height: number
  }
}

export type GeminiImageGenerationRequestBody = {
  model: string
  messages: [{ role: 'user'; content: string }]
  stream: false
  extra_body: {
    google: {
      image_config: {
        aspect_ratio: string
        image_size?: ImageResolution
      }
    }
  }
}

export type ImageGenerationRequestBody = ImagesApiGenerationRequestBody | GeminiImageGenerationRequestBody

/** Gemini 照着参考图改：还是同一条对话请求，参考图以 data URI 跟在文字后面（见 buildGeminiImageEditRequest）。 */
export type GeminiImageEditRequestBody = Omit<GeminiImageGenerationRequestBody, 'messages'> & {
  messages: [{ role: 'user'; content: ChatCompletionsContentPart[] }]
}

export type GrokVideoGenerationRequestBody = {
  model: string
  prompt: string
  seconds: string
  image?: string
  width?: number
  height?: number
}

export type MiniMaxVideoGenerationRequestBody = {
  model: string
  mode: MiniMaxVideoMode
  resolution: MiniMaxVideoResolution
  prompt: string
  seconds: string
  aspect_ratio: MiniMaxVideoAspectRatio
  prompt_optimization: boolean
}

export type VideoGenerationRequestBody = GrokVideoGenerationRequestBody | MiniMaxVideoGenerationRequestBody

const allowedVideoDimensions = new Set([
  '1280x720', '720x1280', '1024x1024', '1024x768', '768x1024',
])

export type AiChatProtocolErrorCode =
  | 'invalid-model'
  | 'invalid-group'
  | 'invalid-message'
  | 'input-limit-exceeded'
  | 'invalid-parameter'
  | 'model-not-image'
  | 'model-unavailable'
  | 'invalid-image-size'
  | 'invalid-image-quality'
  | 'invalid-image-resolution'
  | 'model-not-video'
  | 'invalid-video-seconds'
  | 'invalid-video-mode'
  | 'invalid-video-resolution'
  | 'invalid-video-aspect-ratio'
  | 'invalid-video-media'
  | 'model-no-image-input'

export class AiChatProtocolError extends Error {
  readonly code: AiChatProtocolErrorCode

  constructor(code: AiChatProtocolErrorCode, message: string) {
    super(message)
    this.name = 'AiChatProtocolError'
    this.code = code
  }
}

const GPT_IMAGE_1_SIZES = ['1024x1024', '1024x1536', '1536x1024', 'auto'] as const
const GPT_IMAGE_QUALITIES = ['low', 'medium', 'high', 'auto'] as const
const ALL_IMAGE_RESOLUTIONS = ['1K', '2K', '4K'] as const
const ONE_K_IMAGE_RESOLUTION = ['1K'] as const

const GPT_IMAGE_1_POLICY: ImageSizePolicy = {
  kind: 'allow-list',
  values: GPT_IMAGE_1_SIZES,
  default: '1024x1024',
}

const GPT_IMAGE_2_POLICY: ImageSizePolicy = {
  kind: 'divisible',
  divisor: 16,
  min: 256,
  max: 4096,
  default: '1024x1024',
}

const JIMENG_POLICY: ImageSizePolicy = {
  kind: 'divisible',
  divisor: 16,
  min: 256,
  max: 1024,
  default: '1024x1024',
}

const GROK_IMAGE_POLICY: ImageSizePolicy = {
  kind: 'allow-list',
  values: ['auto'],
  default: 'auto',
}

const GEMINI_IMAGE_ASPECT_RATIO_BY_SIZE = {
  '1024x1024': '1:1',
  '1536x1152': '4:3',
  '1152x1536': '3:4',
  '1280x720': '16:9',
  '720x1280': '9:16',
  '1536x1024': '3:2',
  '1024x1536': '2:3',
  '1280x1024': '5:4',
  '1024x1280': '4:5',
  '1792x768': '21:9',
} as const

const GEMINI_IMAGE_POLICY: ImageSizePolicy = {
  kind: 'allow-list',
  values: Object.keys(GEMINI_IMAGE_ASPECT_RATIO_BY_SIZE),
  default: '1024x1024',
}

const GPT_IMAGE_2_SIZES_BY_RESOLUTION: Readonly<Record<Exclude<ImageResolution, '1K'>, Readonly<Record<string, string>>>> = {
  '2K': {
    '1024x1024': '2048x2048',
    '1536x1152': '2048x1536',
    '1152x1536': '1536x2048',
    '1280x720': '1920x1088',
    '720x1280': '1088x1920',
    '1536x1024': '2048x1360',
    '1024x1536': '1360x2048',
    '1280x1024': '2048x1648',
    '1024x1280': '1648x2048',
    '1792x768': '2048x880',
  },
  '4K': {
    '1024x1024': '4096x4096',
    '1536x1152': '4096x3072',
    '1152x1536': '3072x4096',
    '1280x720': '3840x2160',
    '720x1280': '2160x3840',
    '1536x1024': '4096x2736',
    '1024x1536': '2736x4096',
    '1280x1024': '4096x3280',
    '1024x1280': '3280x4096',
    '1792x768': '4096x1760',
  },
}

type ImagePresetDefinition = Omit<ImageModelCapability, 'model' | 'source'>

const IMAGE_PRESET_DEFINITIONS = {
  'gemini-3.1-flash-image': {
    kind: 'image',
    provider: 'gemini-image',
    available: true,
    hidden: false,
    sizePolicy: GEMINI_IMAGE_POLICY,
    qualities: [],
    resolutions: ALL_IMAGE_RESOLUTIONS,
    defaultResolution: '1K',
    // 中转的改图接口不收 Gemini，带参考图时改走它出图用的对话接口（buildGeminiImageEditRequest）。
    supportsEdits: true,
  },
  'gpt-image-1': {
    kind: 'image',
    provider: 'gpt-image',
    available: true,
    hidden: false,
    sizePolicy: GPT_IMAGE_1_POLICY,
    qualities: GPT_IMAGE_QUALITIES,
    defaultQuality: 'low',
    resolutions: ONE_K_IMAGE_RESOLUTION,
    defaultResolution: '1K',
    supportsEdits: true,
  },
  'gpt-image-1.5': {
    kind: 'image',
    provider: 'gpt-image',
    available: false,
    hidden: true,
    sizePolicy: GPT_IMAGE_2_POLICY,
    qualities: GPT_IMAGE_QUALITIES,
    defaultQuality: 'low',
    resolutions: ONE_K_IMAGE_RESOLUTION,
    defaultResolution: '1K',
    supportsEdits: true,
    unavailableReason: '当前服务没有该模型的访问权限',
  },
  'gpt-image-2': {
    kind: 'image',
    provider: 'gpt-image',
    available: true,
    hidden: false,
    sizePolicy: GPT_IMAGE_2_POLICY,
    qualities: GPT_IMAGE_QUALITIES,
    defaultQuality: 'low',
    resolutions: ALL_IMAGE_RESOLUTIONS,
    defaultResolution: '1K',
    supportsEdits: true,
  },
  'gpt-image-2-2026-04-21': {
    kind: 'image',
    provider: 'gpt-image',
    available: true,
    hidden: true,
    sizePolicy: GPT_IMAGE_2_POLICY,
    qualities: GPT_IMAGE_QUALITIES,
    defaultQuality: 'low',
    resolutions: ALL_IMAGE_RESOLUTIONS,
    defaultResolution: '1K',
    supportsEdits: true,
  },
  jimeng_high_aes_general_v21_L: {
    kind: 'image',
    provider: 'jimeng',
    available: true,
    hidden: false,
    sizePolicy: JIMENG_POLICY,
    qualities: [],
    resolutions: ONE_K_IMAGE_RESOLUTION,
    defaultResolution: '1K',
    supportsEdits: false,
  },
  'grok-imagine-image': {
    kind: 'image',
    provider: 'grok-image',
    available: true,
    hidden: false,
    sizePolicy: GROK_IMAGE_POLICY,
    qualities: [],
    resolutions: ONE_K_IMAGE_RESOLUTION,
    defaultResolution: '1K',
    supportsEdits: true,
  },
  'grok-imagine-image-2.0': {
    kind: 'image',
    provider: 'grok-image',
    available: true,
    hidden: false,
    sizePolicy: GROK_IMAGE_POLICY,
    qualities: [],
    resolutions: ONE_K_IMAGE_RESOLUTION,
    defaultResolution: '1K',
    supportsEdits: true,
  },
  'grok-imagine-image-quality': {
    kind: 'image',
    provider: 'grok-image',
    available: true,
    hidden: false,
    sizePolicy: GROK_IMAGE_POLICY,
    qualities: [],
    resolutions: ONE_K_IMAGE_RESOLUTION,
    defaultResolution: '1K',
    supportsEdits: true,
  },
} as const satisfies Record<string, ImagePresetDefinition>

export const KNOWN_IMAGE_MODEL_IDS = Object.freeze(
  Object.keys(IMAGE_PRESET_DEFINITIONS) as Array<keyof typeof IMAGE_PRESET_DEFINITIONS>,
)

// 下面两份只给名字规则认出来的型号用（不是哪个具体型号的预设，不进 KNOWN_IMAGE_MODEL_IDS，画布那张清晰度表也不列）。
// Gemini 2.x 出图（nano-banana 原版就是 gemini-2.5-flash-image）只出 1K，请求里也不带 image_size：
// 1K/2K/4K 档位是 Gemini 3 出图才有的，不带就是 1K；给 2.x 带上没好处，还可能被拒。
const LEGACY_GEMINI_IMAGE_DEFINITION: ImagePresetDefinition = {
  ...IMAGE_PRESET_DEFINITIONS['gemini-3.1-flash-image'],
  resolutions: ONE_K_IMAGE_RESOLUTION,
}
const IMAGES_API_IMAGE_DEFINITION: ImagePresetDefinition = {
  kind: 'image',
  provider: 'images-api',
  available: true,
  hidden: false,
  sizePolicy: GROK_IMAGE_POLICY,
  qualities: [],
  resolutions: ONE_K_IMAGE_RESOLUTION,
  defaultResolution: '1K',
  supportsEdits: false,
}

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/
const GPT_IMAGE_MODEL_PATTERN = /^gpt-image-[a-z0-9][a-z0-9._-]*$/i
const UNAVAILABLE_GPT_IMAGE_15_PATTERN = /^gpt-image-1\.5(?:-|$)/i
const JIMENG_MODEL_PATTERN = /^jimeng_[a-z0-9][a-z0-9_]*$/i
const GROK_IMAGE_MODEL_PATTERN = /^grok-imagine-image(?:-[a-z0-9][a-z0-9._-]*)?$/i
// grok-imagine-video-2 这类同名新版本按 Grok 视频认（#1059）：走的还是同一个接口、同样 1–15 秒；
// 型号都来自账号自己的列表，账号列不出的照样用不了。
const GROK_VIDEO_MODEL_PATTERN = /^grok-imagine-video(?:-[a-z0-9][a-z0-9._-]*)?$/i
// 站上新上的 Gemini 出图型号（nano-banana-2、nano-banana-pro、gemini-3-pro-image-preview 这类）照 gemini-3.1-flash-image
// 的接法走对话接口。规则跟画图技能认 Nano Banana 的同一条（xingmang-ai-skill.ts 的 GEMINI_IMAGE_MODEL_PATTERN，测试钉住）。
// 对话接口要出图，站上 new-api 的「支持出图的 Gemini 模型」表里得有它映射到的上游型号：默认就有 gemini-2.5-flash-image、
// gemini-3-pro-image(-preview)、gemini-3.1-flash-image(-preview)（rc.44 的 setting/model_setting/gemini.go 核过）。
const GEMINI_IMAGE_MODEL_PATTERN = /^(?:nano-banana(?:-[a-z0-9][a-z0-9._-]{0,63})?|gemini-[a-z0-9][a-z0-9._-]{0,63}-image(?:-[a-z0-9][a-z0-9._-]{0,63})?)$/i
const LEGACY_GEMINI_IMAGE_MODEL_PATTERN = /^(?:gemini-[12][.-]|nano-banana$)/i
// 走 Images API、尺寸交给服务定的别家出图型号。名字照 new-api 自己认出图型号的那张表（rc.44 的 common/model.go
// ImageGenerationModels：dall-e、imagen-、qwen-image、z-image、万相 t2i、flux）再加豆包 seedream（new-api 测渠道时
// 也按 seedream 走生图接口）。万相 wan2.6-image 必须带参考图，不收；改图型号（qwen-image-edit 这类）同样不收。
const IMAGES_API_MODEL_PATTERNS = [
  /^dall-e(?:-|$)/i,
  /^imagen-/i,
  /(?:^|\/)(?:qwen-image|z-image)(?:$|[-_.])/i,
  /^wanx?\d+(?:\.\d+)?-t2i(?:$|[-_.])/i,
  /(?:^|[/_-])flux(?:[-.]|$)/i,
  /(?:^|[/_-])seedream(?:$|[-_.\d])/i,
]
const IMAGE_EDIT_ONLY_MODEL_PATTERN = /(?:^|[-_.])edit(?:$|[-_.\d])/i
const IMAGE_SIZE_PATTERN = /^(\d{3,4})x(\d{3,4})$/
const MINIMAX_VIDEO_MODEL_PATTERN = /^minimax-h3-(?:mini|fast|base)$/
// 站上新出的视频型号（minimax-h3-pro、sora-2 之类）上面认不出，不能拿去生成视频；
// 以前落到最后当成聊天模型，列进文字对话，客户一选就报错（#1059）。名字一看就是视频的，标成不可用并藏起来。
// 只认整段词（video、veo、kling 这些前后是分隔符或数字），minimax-m2 这类聊天型号不受影响。
// sora 只认后面跟版本号的：不少中转把走聊天接口出图的型号叫 sora_image / sora-image，那个照旧列。
const UNRECOGNIZED_VIDEO_MODEL_PATTERN = /^minimax-h\d|(?:^|[-_./])(?:sora-?(?:\d|$)|(?:video|veo|kling|vidu|seedance|hailuo|t2v|i2v)(?:$|[-_./\d]))/i
const MINIMAX_VIDEO_MODES = new Set<MiniMaxVideoMode>(['t2va', 'i2va', 'fl2va', 'l2va', 'ref2va'])
const MINIMAX_VIDEO_RESOLUTIONS = new Set<MiniMaxVideoResolution>(['480p', '720p'])
const MINIMAX_VIDEO_ASPECT_RATIOS = new Set<MiniMaxVideoAspectRatio>([
  '16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '9:21', '4:5', '5:4',
])

function requireBoundedIdentifier(
  value: unknown,
  field: 'model' | 'group',
  maxLength: number,
): string {
  const code = field === 'model' ? 'invalid-model' : 'invalid-group'
  if (typeof value !== 'string') {
    throw new AiChatProtocolError(code, `${field} must be a string`)
  }
  const normalized = value.trim()
  if (normalized.length === 0 || normalized.length > maxLength || CONTROL_CHARACTER_PATTERN.test(normalized)) {
    throw new AiChatProtocolError(code, `${field} is invalid`)
  }
  return normalized
}

export function validateAiChatGroup(group: AiChatGroup): AiChatGroup {
  if (!group || typeof group !== 'object') {
    throw new AiChatProtocolError('invalid-group', 'group must be an object')
  }
  const id = requireBoundedIdentifier(group.id, 'group', AI_CHAT_LIMITS.groupLength)
  if (typeof group.label !== 'string' || group.label.trim().length === 0 || group.label.length > AI_CHAT_LIMITS.groupLength) {
    throw new AiChatProtocolError('invalid-group', 'group label is invalid')
  }
  if (group.ratio !== undefined && (!Number.isFinite(group.ratio) || group.ratio < 0)) {
    throw new AiChatProtocolError('invalid-group', 'group ratio is invalid')
  }
  return { id, label: group.label.trim(), ...(group.ratio === undefined ? {} : { ratio: group.ratio }) }
}

function createImageCapability(
  model: string,
  definition: ImagePresetDefinition,
  source: ImageModelCapability['source'],
): ImageModelCapability {
  return {
    ...definition,
    model,
    source,
    sizePolicy: definition.sizePolicy.kind === 'allow-list'
      ? { ...definition.sizePolicy, values: [...definition.sizePolicy.values] }
      : { ...definition.sizePolicy },
    qualities: [...definition.qualities],
    resolutions: [...definition.resolutions],
  }
}

/** 名字规则认得出的出图型号用哪份能力；认不出返回 null。 */
function resolveFamilyImageDefinition(model: string): ImagePresetDefinition | null {
  if (GEMINI_IMAGE_MODEL_PATTERN.test(model)) {
    return LEGACY_GEMINI_IMAGE_MODEL_PATTERN.test(model)
      ? LEGACY_GEMINI_IMAGE_DEFINITION
      : IMAGE_PRESET_DEFINITIONS['gemini-3.1-flash-image']
  }
  if (IMAGE_EDIT_ONLY_MODEL_PATTERN.test(model)) return null
  return IMAGES_API_MODEL_PATTERNS.some((pattern) => pattern.test(model)) ? IMAGES_API_IMAGE_DEFINITION : null
}

export function resolveAiModelCapability(model: string): AiModelCapability {
  const normalized = requireBoundedIdentifier(model, 'model', AI_CHAT_LIMITS.modelLength)
  const preset = IMAGE_PRESET_DEFINITIONS[normalized as keyof typeof IMAGE_PRESET_DEFINITIONS]
  if (preset) return createImageCapability(normalized, preset, 'preset')

  if (normalized === 'grok-imagine-video' || normalized === 'grok-imagine-video-1.5') {
    return {
      kind: 'video', model: normalized, provider: 'grok-video', available: true, hidden: false,
      source: 'preset', minimumSeconds: 1, maximumSeconds: 15,
      supportsImageInput: true, supportsVideoInput: false, supportsAudioInput: false,
    }
  }

  if (MINIMAX_VIDEO_MODEL_PATTERN.test(normalized)) {
    return {
      kind: 'video', model: normalized, provider: 'minimax-h3', available: true, hidden: false,
      source: 'preset', minimumSeconds: 5, maximumSeconds: 15,
      supportsImageInput: true, supportsVideoInput: false, supportsAudioInput: true,
    }
  }

  if (GROK_VIDEO_MODEL_PATTERN.test(normalized)) {
    return {
      kind: 'video', model: normalized, provider: 'grok-video', available: true, hidden: false,
      source: 'fallback', minimumSeconds: 1, maximumSeconds: 15,
      supportsImageInput: true, supportsVideoInput: false, supportsAudioInput: false,
    }
  }

  if (UNAVAILABLE_GPT_IMAGE_15_PATTERN.test(normalized)) {
    return createImageCapability(normalized, IMAGE_PRESET_DEFINITIONS['gpt-image-1.5'], 'fallback')
  }
  if (GPT_IMAGE_MODEL_PATTERN.test(normalized)) {
    return createImageCapability(normalized, IMAGE_PRESET_DEFINITIONS['gpt-image-2'], 'fallback')
  }
  if (JIMENG_MODEL_PATTERN.test(normalized)) {
    return createImageCapability(normalized, IMAGE_PRESET_DEFINITIONS.jimeng_high_aes_general_v21_L, 'fallback')
  }
  if (GROK_IMAGE_MODEL_PATTERN.test(normalized)) {
    return createImageCapability(normalized, IMAGE_PRESET_DEFINITIONS['grok-imagine-image'], 'fallback')
  }
  const looksLikeVideo = UNRECOGNIZED_VIDEO_MODEL_PATTERN.test(normalized)
  // 名字像视频的照旧藏起来（#1059），不拿去出图。
  const family = looksLikeVideo ? null : resolveFamilyImageDefinition(normalized)
  if (family) return createImageCapability(normalized, family, 'fallback')
  return {
    kind: 'chat',
    model: normalized,
    available: !looksLikeVideo,
    hidden: looksLikeVideo,
    source: 'fallback',
  }
}

export function getKnownImageModelPresets(options: { includeHidden?: boolean } = {}): ImageModelCapability[] {
  return KNOWN_IMAGE_MODEL_IDS
    .map((model) => createImageCapability(model, IMAGE_PRESET_DEFINITIONS[model], 'preset'))
    .filter((capability) => options.includeHidden || !capability.hidden)
}

export function isImageModel(model: string): boolean {
  return resolveAiModelCapability(model).kind === 'image'
}

// xm 站 2026-10-14 把「图片模型-中转/订阅」改成本名「图片模型」，10-16 删了老名字。
// 这里只管对话和画布在图片分组里列哪些模型；画图技能挑哪个分组先走分组对照（managed-cli-groups.ts）。
export const IMAGE_SKILL_GROUP_NAMES = ['图片模型', '生图分组'] as const
const IMAGE_GROUP_NAMES = new Set<string>(IMAGE_SKILL_GROUP_NAMES)
// gpt-image-2.5 / 2.6 的 flare、sunburst xm 站「GPT」「图片模型」两个分组都开了，按张计价。排序跟星芒AI生图
// （xingmang-ai-skill.ts 的默认链，测试钉住）一样：2.6-flare、2.5-flare、gpt-image-2 在前；sunburst 慢、偏精修，
// 不当默认，排在它们后面。gpt-image-1 官方已经下了，不再排进来（账号还列着的照旧接在后面）。
// 这张表只管先后。以前只列表里有的，站上换代（gpt-image-3）后图片分组一个都不剩（#1059）；
// 现在表外认得出的图片、视频型号接在后面，次序照账号列表，认不出的（聊天型号、藏起来的）照旧不列。
export const IMAGE_GROUP_MODEL_ORDER = [
  'gpt-image-2.6-flare',
  'gpt-image-2.5-flare',
  'gpt-image-2',
  'gpt-image-2.6-sunburst',
  'gpt-image-2.5-sunburst',
  'gemini-3.1-flash-image',
  'jimeng_high_aes_general_v21_L',
  'grok-imagine-image-2.0',
  'grok-imagine-image-quality',
  'grok-imagine-image',
  'grok-imagine-video-1.5',
  'grok-imagine-video',
  'minimax-h3-base',
  'minimax-h3-fast',
  'minimax-h3-mini',
] as const

/**
 * 这个分组是不是图片分组。imageGroups：服务状态文件分组对照里「画图」那一项列的名字。站上以后再改图片分组的
 * 本名，发布者改对照就认得出，不用等发版；缺省 = 只认上面写死的名字。
 */
export function isImageChatGroup(group: string, imageGroups: readonly string[] = []): boolean {
  const name = group.trim()
  return IMAGE_GROUP_NAMES.has(name) || imageGroups.includes(name)
}

/**
 * 分组列表上把图片分组标出来（认法同 isImageChatGroup）：渲染层出图时照这个标记优先挑图片分组，
 * 不再只认写死的名字（0.2.22 第一轮回归第 11 条）。
 */
export function markImageChatGroups<T extends { name: string }>(groups: readonly T[], imageGroups: readonly string[] = []): Array<T & { image?: true }> {
  return groups.map((group) => isImageChatGroup(group.name, imageGroups) ? { ...group, image: true as const } : group)
}

/** imageGroups 见 isImageChatGroup。 */
export function selectAiChatModelsForGroup(
  group: string,
  models: readonly string[],
  imageGroups: readonly string[] = [],
): string[] {
  const unique = [...new Set(models.map((model) => model.trim()).filter(Boolean))]
  const visible = unique.filter((model) => {
    try {
      return !resolveAiModelCapability(model).hidden
    } catch {
      return false
    }
  })
  if (!isImageChatGroup(group, imageGroups)) return visible

  const available = new Set(visible)
  const ordered: string[] = IMAGE_GROUP_MODEL_ORDER.filter((model) => available.has(model))
  const listed = new Set(ordered)
  const others = visible.filter((model) => !listed.has(model) && resolveAiModelCapability(model).kind !== 'chat')
  return [...ordered, ...others]
}

const IMAGE_ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
// 聊天模型能不能看图，中转不告诉我们，只能按型号认。只收确认能看图的几家，认不出的
// 一律当不能看，发图按钮灰掉，比发出去扣了费再被拒好。
const CHAT_IMAGE_INPUT_MODEL_PATTERNS = [
  /^claude-(?!2|instant)/i,
  /^(?:chatgpt-)?gpt-(?:4o|4\.1|4\.5|4-turbo|[5-9])(?![0-9])/i,
  /^o(?:1|3|4-mini)(?:$|-)(?!mini)/i,
  /^gemini-/i,
  /^grok-(?:[4-9]|2-vision)/i,
  /(?:^|[-_.])(?:vl|vision)(?:$|[-_.])/i,
]

export function supportsChatImageInput(model: string): boolean {
  let capability: AiModelCapability
  try {
    capability = resolveAiModelCapability(model)
  } catch {
    return false
  }
  if (capability.kind !== 'chat' || !capability.available) return false
  return CHAT_IMAGE_INPUT_MODEL_PATTERNS.some((pattern) => pattern.test(capability.model))
}

function validateMessageImages(message: AiChatMessage): string[] | undefined {
  if (message.images === undefined) return undefined
  if (!Array.isArray(message.images)) throw new AiChatProtocolError('invalid-message', 'message images must be an array')
  if (message.images.length === 0) return undefined
  if (message.role !== 'user') throw new AiChatProtocolError('invalid-message', 'only user messages can carry images')
  if (message.images.length > AI_CHAT_LIMITS.imagesPerMessage) {
    throw new AiChatProtocolError('input-limit-exceeded', 'too many images in one message')
  }
  const images = message.images.map((image) => {
    if (typeof image !== 'string' || !IMAGE_ASSET_ID_PATTERN.test(image)) {
      throw new AiChatProtocolError('invalid-message', 'message image id is invalid')
    }
    return image
  })
  if (new Set(images).size !== images.length) throw new AiChatProtocolError('invalid-message', 'message images repeat')
  return images
}

function validateMessages(messages: readonly AiChatMessage[]): AiChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AiChatProtocolError('invalid-message', 'at least one message is required')
  }
  if (messages.length > AI_CHAT_LIMITS.messageCount) {
    throw new AiChatProtocolError('input-limit-exceeded', 'too many messages')
  }

  let totalLength = 0
  let totalImages = 0
  return messages.map((message) => {
    if (!message || typeof message !== 'object' || !['system', 'user', 'assistant'].includes(message.role)) {
      throw new AiChatProtocolError('invalid-message', 'message role is invalid')
    }
    const images = validateMessageImages(message)
    if (typeof message.content !== 'string' || (message.content.trim().length === 0 && !images)) {
      throw new AiChatProtocolError('invalid-message', 'message content is required')
    }
    if (message.content.length > AI_CHAT_LIMITS.messageLength) {
      throw new AiChatProtocolError('input-limit-exceeded', 'message is too long')
    }
    totalLength += message.content.length
    if (totalLength > AI_CHAT_LIMITS.totalMessageLength) {
      throw new AiChatProtocolError('input-limit-exceeded', 'total message content is too long')
    }
    totalImages += images?.length ?? 0
    if (totalImages > AI_CHAT_LIMITS.imagesPerRequest) {
      throw new AiChatProtocolError('input-limit-exceeded', 'too many images in one request')
    }
    return { role: message.role, content: message.content, ...(images ? { images } : {}) }
  })
}

/**
 * Replaces image ids with the data URIs the main process read from its own
 * store. A message without images keeps its plain string content, so text-only
 * requests are byte-for-byte what they were before images existed.
 */
export function toChatCompletionsWireBody(
  body: ChatCompletionsRequestBody,
  images: ReadonlyMap<string, string>,
): ChatCompletionsWireBody {
  return {
    ...body,
    messages: body.messages.map((message): ChatCompletionsWireMessage => {
      if (!message.images?.length) return { role: message.role, content: message.content }
      const parts: ChatCompletionsContentPart[] = []
      if (message.content.trim()) parts.push({ type: 'text', text: message.content })
      for (const id of message.images) {
        const url = images.get(id)
        if (!url || !url.startsWith('data:image/')) throw new AiChatProtocolError('invalid-message', 'message image was not resolved')
        parts.push({ type: 'image_url', image_url: { url } })
      }
      return { role: message.role, content: parts }
    }),
  }
}

function optionalNumber(
  value: number | undefined,
  name: string,
  min: number,
  max: number,
  integer = false,
): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new AiChatProtocolError('invalid-parameter', `${name} is out of range`)
  }
  return value
}

export function buildChatCompletionsRequest(input: {
  model: string
  messages: readonly AiChatMessage[]
  stream?: boolean
  parameters?: AiChatParameters
}): ChatCompletionsRequestBody {
  const capability = resolveAiModelCapability(input.model)
  if (capability.kind !== 'chat' || !capability.available) {
    throw new AiChatProtocolError('invalid-model', 'media models cannot use chat completions')
  }
  if (input.stream !== undefined && typeof input.stream !== 'boolean') {
    throw new AiChatProtocolError('invalid-parameter', 'stream must be a boolean')
  }
  const messages = validateMessages(input.messages)
  if (messages.some((message) => message.images?.length) && !supportsChatImageInput(capability.model)) {
    throw new AiChatProtocolError('model-no-image-input', 'this model cannot read images')
  }

  const parameters = input.parameters ?? {}
  const temperature = optionalNumber(parameters.temperature, 'temperature', 0, 2)
  const topP = optionalNumber(parameters.topP, 'topP', 0, 1)
  const maxTokens = optionalNumber(parameters.maxTokens, 'maxTokens', 1, AI_CHAT_LIMITS.maxTokens, true)
  const frequencyPenalty = optionalNumber(parameters.frequencyPenalty, 'frequencyPenalty', -2, 2)
  const presencePenalty = optionalNumber(parameters.presencePenalty, 'presencePenalty', -2, 2)
  const seed = optionalNumber(parameters.seed, 'seed', -2_147_483_648, 2_147_483_647, true)

  return {
    model: capability.model,
    messages,
    stream: input.stream ?? true,
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { top_p: topP }),
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(frequencyPenalty === undefined ? {} : { frequency_penalty: frequencyPenalty }),
    ...(presencePenalty === undefined ? {} : { presence_penalty: presencePenalty }),
    ...(seed === undefined ? {} : { seed }),
  }
}

function parseImageDimensions(size: string): { width: number; height: number } | undefined {
  const match = IMAGE_SIZE_PATTERN.exec(size)
  if (!match) return undefined
  return { width: Number(match[1]), height: Number(match[2]) }
}

// 尺寸不合规时说给客户听的规矩：画布派生尺寸出不来时接在原因后面，聊天页自定义尺寸框下面也是这一句（表单 F5）。
export function describeImageSizePolicy(policy: ImageSizePolicy): string {
  if (policy.kind === 'divisible') return `该型号的宽和高均须为 ${policy.divisor} 的倍数，且在 ${policy.min} 到 ${policy.max} 之间`
  return policy.values.length === 1 && policy.values[0] === 'auto' ? '该型号的尺寸由服务决定，无法指定' : `该型号仅支持以下尺寸：${policy.values.join('、')}`
}

export function validateImageSize(size: string, capability: ImageModelCapability): string {
  if (typeof size !== 'string') {
    throw new AiChatProtocolError('invalid-image-size', 'image size must be a string')
  }
  const normalized = size.trim().toLowerCase()
  if (capability.sizePolicy.kind === 'allow-list') {
    if (!capability.sizePolicy.values.includes(normalized)) {
      throw new AiChatProtocolError('invalid-image-size', `image size is not supported by ${capability.model}`)
    }
    return normalized
  }

  const dimensions = parseImageDimensions(normalized)
  if (!dimensions) {
    throw new AiChatProtocolError('invalid-image-size', 'image size must use WIDTHxHEIGHT')
  }
  const { divisor, min, max } = capability.sizePolicy
  if (
    dimensions.width < min
    || dimensions.width > max
    || dimensions.height < min
    || dimensions.height > max
    || dimensions.width % divisor !== 0
    || dimensions.height % divisor !== 0
  ) {
    throw new AiChatProtocolError(
      'invalid-image-size',
      `image width and height must be ${divisor} multiples between ${min} and ${max}`,
    )
  }
  return normalized
}

export function validateImageResolution(
  resolution: ImageResolution,
  capability: ImageModelCapability,
): ImageResolution {
  if (!capability.resolutions.includes(resolution)) {
    throw new AiChatProtocolError(
      'invalid-image-resolution',
      `${capability.model} does not support ${resolution} image resolution`,
    )
  }
  return resolution
}

function scaleGptImage2Size(size: string, resolution: ImageResolution): string {
  if (resolution === '1K') return size
  const preset = GPT_IMAGE_2_SIZES_BY_RESOLUTION[resolution][size]
  if (preset) return preset
  const dimensions = parseImageDimensions(size)
  if (!dimensions) throw new AiChatProtocolError('invalid-image-size', 'GPT Image 2 requires explicit dimensions')
  const target = resolution === '2K' ? 2048 : 4096
  const scale = target / Math.max(dimensions.width, dimensions.height)
  const width = Math.max(256, Math.min(4096, Math.round((dimensions.width * scale) / 16) * 16))
  const height = Math.max(256, Math.min(4096, Math.round((dimensions.height * scale) / 16) * 16))
  return `${width}x${height}`
}

export function buildImageGenerationRequest(input: {
  model: string
  prompt: string
  size?: string
  quality?: ImageQuality
  imageResolution?: ImageResolution
}): ImageGenerationRequestBody {
  const capability = resolveAiModelCapability(input.model)
  if (capability.kind !== 'image') {
    throw new AiChatProtocolError('model-not-image', 'chat models cannot use image generations')
  }
  if (!capability.available) {
    throw new AiChatProtocolError(
      'model-unavailable',
      capability.unavailableReason ?? 'image model is unavailable',
    )
  }
  if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
    throw new AiChatProtocolError('invalid-message', 'image prompt is required')
  }
  const imageResolution = validateImageResolution(
    input.imageResolution ?? capability.defaultResolution,
    capability,
  )

  if (capability.provider === 'grok-image') {
    // xAI otherwise returns a short-lived imgen.x.ai URL. Asking new-api for
    // base64 avoids a second network hop and keeps the generated result
    // recoverable when the user's DNS proxy exposes CDN hosts as Fake-IP.
    return { model: capability.model, prompt: input.prompt, n: 1, response_format: 'b64_json' }
  }
  if (capability.provider === 'images-api') {
    // 各家尺寸写法不一样：通义只认几种固定尺寸，seedream 4.5 最小就是 2K，传错了直接被拒。这里不传尺寸和画质，
    // 照服务给这个型号的默认值出图（new-api 自己测渠道也只多传一个 1024x1024）；画布传来的尺寸、画质同样不发。
    return { model: capability.model, prompt: input.prompt, n: 1 }
  }

  const size = validateImageSize(input.size ?? capability.sizePolicy.default, capability)
  if (capability.provider === 'gemini-image') {
    const aspectRatio = GEMINI_IMAGE_ASPECT_RATIO_BY_SIZE[size as keyof typeof GEMINI_IMAGE_ASPECT_RATIO_BY_SIZE]
    if (!aspectRatio) {
      throw new AiChatProtocolError('invalid-image-size', 'Gemini image aspect ratio is not supported')
    }
    return {
      model: capability.model,
      messages: [{ role: 'user', content: input.prompt }],
      stream: false,
      extra_body: {
        google: {
          // 只出 1K 的（Gemini 2.x）不带 image_size，见 LEGACY_GEMINI_IMAGE_DEFINITION。
          image_config: capability.resolutions.length > 1
            ? { aspect_ratio: aspectRatio, image_size: imageResolution }
            : { aspect_ratio: aspectRatio },
        },
      },
    }
  }
  if (capability.provider === 'jimeng') {
    const dimensions = parseImageDimensions(size)
    if (!dimensions) {
      throw new AiChatProtocolError('invalid-image-size', 'Jimeng requires explicit dimensions')
    }
    return {
      model: capability.model,
      prompt: input.prompt,
      n: 1,
      extra_fields: dimensions,
    }
  }

  const quality = input.quality ?? capability.defaultQuality ?? 'low'
  if (!capability.qualities.includes(quality)) {
    throw new AiChatProtocolError('invalid-image-quality', `quality is not supported by ${capability.model}`)
  }
  return {
    model: capability.model,
    prompt: input.prompt,
    n: 1,
    // gpt-image-2.5-* 的尺寸规矩和 gpt-image-2 一样（与生图技能的 isGptImage2 一致），2K/4K 也按它换算，
    // 否则界面上选了 2K 实际仍按 1K 出图。
    size: /^gpt-image-2(?:[.-]|$)/i.test(capability.model)
      ? validateImageSize(scaleGptImage2Size(size, imageResolution), capability)
      : size,
    quality,
  }
}

const REFERENCE_DATA_URI_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/

/**
 * Gemini 出图带参考图。中转的改图接口（/v1/images/edits）不收 Gemini，到 new-api rc.52 也没有；Gemini 出图本来就走
 * 对话接口，参考图以 image_url 的 data URI 跟在文字后面一起发，new-api 把它们换成 Gemini 的 inlineData，出图那半
 * （TEXT + IMAGE 输出、image_config）照旧（relaykit 的 relayconvert/internal/oai_chat/to_gemini_chat_req.go，
 * 2026-07 的 v0.1.0 到 11 月的 v0.3.9 都核过）。参考图只在主进程按账号读出来再换成 data URI，渲染层给的只有编号。
 */
export function buildGeminiImageEditRequest(
  body: GeminiImageGenerationRequestBody,
  references: readonly string[],
): GeminiImageEditRequestBody {
  if (references.length === 0 || references.length > AI_CHAT_LIMITS.imagesPerMessage) {
    throw new AiChatProtocolError('input-limit-exceeded', `image edits take 1-${AI_CHAT_LIMITS.imagesPerMessage} references`)
  }
  const parts: ChatCompletionsContentPart[] = [{ type: 'text', text: body.messages[0].content }]
  for (const url of references) {
    if (!REFERENCE_DATA_URI_PATTERN.test(url)) {
      throw new AiChatProtocolError('invalid-message', 'reference image must be a PNG, JPEG or WebP data URI')
    }
    parts.push({ type: 'image_url', image_url: { url } })
  }
  return { ...body, messages: [{ role: 'user', content: parts }] }
}

export function buildVideoGenerationRequest(input: {
  model: string
  prompt: string
  seconds: string
  image?: string
  width?: number
  height?: number
  mode?: MiniMaxVideoMode
  resolution?: MiniMaxVideoResolution
  aspectRatio?: MiniMaxVideoAspectRatio
  promptOptimization?: boolean
  imageCount?: number
  videoCount?: number
  audioCount?: number
}): VideoGenerationRequestBody {
  const capability = resolveAiModelCapability(input.model)
  if (capability.kind !== 'video') {
    throw new AiChatProtocolError('model-not-video', 'only verified video models can use video generations')
  }
  if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
    throw new AiChatProtocolError('invalid-message', 'video prompt is required')
  }
  const maximumPromptLength = capability.provider === 'minimax-h3' ? 30_000 : AI_CHAT_LIMITS.promptLength
  if (input.prompt.length > maximumPromptLength) {
    throw new AiChatProtocolError('input-limit-exceeded', 'video prompt is too long')
  }
  const seconds = typeof input.seconds === 'string' && /^(?:[1-9]|1[0-5])$/.test(input.seconds)
    ? Number(input.seconds)
    : Number.NaN
  if (!Number.isInteger(seconds) || seconds < capability.minimumSeconds || seconds > capability.maximumSeconds) {
    throw new AiChatProtocolError(
      'invalid-video-seconds',
      `video seconds must be an integer string between ${capability.minimumSeconds} and ${capability.maximumSeconds}`,
    )
  }

  const imageCount = input.imageCount ?? (input.image ? 1 : 0)
  const videoCount = input.videoCount ?? 0
  const audioCount = input.audioCount ?? 0
  if (![imageCount, videoCount, audioCount].every((count) => Number.isSafeInteger(count) && count >= 0)) {
    throw new AiChatProtocolError('invalid-video-media', 'video media counts are invalid')
  }

  if (capability.provider === 'minimax-h3') {
    if (!input.mode || !MINIMAX_VIDEO_MODES.has(input.mode)) {
      throw new AiChatProtocolError('invalid-video-mode', 'MiniMax video mode is invalid')
    }
    const resolution = input.resolution ?? '720p'
    if (!MINIMAX_VIDEO_RESOLUTIONS.has(resolution)) {
      throw new AiChatProtocolError('invalid-video-resolution', 'MiniMax video resolution is invalid')
    }
    const aspectRatio = input.aspectRatio ?? '16:9'
    if (!MINIMAX_VIDEO_ASPECT_RATIOS.has(aspectRatio)) {
      throw new AiChatProtocolError('invalid-video-aspect-ratio', 'MiniMax video aspect ratio is invalid')
    }
    if (videoCount > 0) {
      throw new AiChatProtocolError('invalid-video-media', 'MiniMax H3 does not support reference videos (max_videos=0)')
    }
    if (imageCount > 9 || audioCount > 3 || imageCount + audioCount > 12) {
      throw new AiChatProtocolError('invalid-video-media', 'MiniMax H3 media count exceeds the API limit (max_media=12)')
    }
    const mediaCount = imageCount + videoCount + audioCount
    if (input.mode === 't2va' && mediaCount !== 0) {
      throw new AiChatProtocolError('invalid-video-media', 'T2VA does not accept media inputs')
    }
    if ((input.mode === 'i2va' || input.mode === 'l2va') && (imageCount !== 1 || videoCount !== 0 || audioCount !== 0)) {
      throw new AiChatProtocolError('invalid-video-media', `${input.mode.toUpperCase()} requires exactly one image`)
    }
    if (input.mode === 'fl2va' && (imageCount !== 2 || videoCount !== 0 || audioCount !== 0)) {
      throw new AiChatProtocolError('invalid-video-media', 'FL2VA requires exactly two images')
    }
    if (input.mode === 'ref2va' && mediaCount === 0) {
      throw new AiChatProtocolError('invalid-video-media', 'Ref2VA requires at least one media input')
    }
    if (input.image !== undefined || input.width !== undefined || input.height !== undefined) {
      throw new AiChatProtocolError('invalid-video-media', 'MiniMax media must be sent as owned multipart assets')
    }
    if (input.promptOptimization !== undefined && typeof input.promptOptimization !== 'boolean') {
      throw new AiChatProtocolError('invalid-parameter', 'promptOptimization must be a boolean')
    }
    return {
      model: capability.model,
      mode: input.mode,
      resolution,
      prompt: input.prompt,
      seconds: input.seconds,
      aspect_ratio: aspectRatio,
      prompt_optimization: input.promptOptimization ?? false,
    }
  }

  if (videoCount > 0 || audioCount > 0 || imageCount > 1) {
    throw new AiChatProtocolError('invalid-video-media', 'Grok video accepts at most one image input')
  }
  if (input.image !== undefined && (
    typeof input.image !== 'string'
    || input.image.length === 0
    || input.image.length > AI_CHAT_LIMITS.videoImageLength
    || !input.image.startsWith('data:image/')
  )) {
    throw new AiChatProtocolError('input-limit-exceeded', 'video image input is invalid or too large')
  }
  const hasWidth = input.width !== undefined
  const hasHeight = input.height !== undefined
  if (hasWidth !== hasHeight || (hasWidth && (
    !Number.isSafeInteger(input.width)
    || !Number.isSafeInteger(input.height)
    || !allowedVideoDimensions.has(`${input.width}x${input.height}`)
  ))) {
    throw new AiChatProtocolError('invalid-parameter', 'video dimensions are not supported')
  }
  return {
    model: capability.model,
    prompt: input.prompt,
    seconds: input.seconds,
    ...(input.image ? { image: input.image } : {}),
    ...(hasWidth ? { width: input.width, height: input.height } : {}),
  }
}
