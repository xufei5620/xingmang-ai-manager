import { AI_CHAT_PHRASE_LIMITS, AI_CHAT_TEXT_FILE_LIMITS, IMAGE_SKILL_GROUP_NAMES, describeImageSizePolicy, type ImageSizePolicy } from '../../../../electron/ai-chat-protocol'
import { resolveMissingAiAssetMessage } from '../../../../electron/ai-asset-missing'
import { resolveNewestModelOfFamily } from '../../../../electron/cli-model-defaults'
import { matchNetworkFailureMessage, networkFailureMessages, networkFailureReasonForMessage } from '../../../../electron/network-failure'
import type { AiChatAsset, AiChatCutOff, AiChatErrorCode, AiChatGroupSummary, AiChatMessageInput, AiChatParametersInput, AiChatStreamEvent, AiChatTextFile, AiVideoClip } from '../../../../electron/ipc-contract'
import { redactSecretPatterns } from '../../../../electron/redaction-patterns'
import { matchRelayQuotaFailureMessage, relayQuotaFailureMessages } from '../../../../electron/relay-quota-failure'
import { videoStudioPlanLimits } from '../../../../electron/video-studio-plan'
import { rawErrorMessage, speaksChinese, userFacingErrorMessage } from '../../business-common'
import { aiImageDownloadMessages } from '../../../../electron/ai-image-download-messages'
import { canEditImages, canReadImages, canStartVideoFromImage, chatLimits, inspectModel, noImageEditModelMessage } from './api'
import { redactPersistentChatText } from './storage'
import { chatModelDisplayName, preferredChatModelEntry } from './model-names'

// video：「视频生成」那一档（融合第 2 步）。老版本读到不认识的档当成「智能对话」。
export type ChatMode = 'text' | 'image' | 'video'
// 三档的名字：输入框下的切换和起始页的三个入口用同一套，免得一处叫「图片生成」、一处叫「生成图片」
// （yoyo 11-28 回「功能名入口」，全面方案第 30 件方案甲；原来叫「文本对话」「生成图片」「生成视频」）。
export const chatModeNames: Readonly<Record<ChatMode, string>> = { text: '智能对话', image: '图片生成', video: '视频生成' }
// 起始页入口名字下面那行：只列关键词，不成句。
export const chatModeKeywords: Readonly<Record<ChatMode, string>> = { text: '问答 · 写作 · 翻译 · 编程', image: '描述生成 · 参考图编辑', video: '描述生成 · 图片转视频' }
// 起始页三个入口的先后，出图在前；输入框下的切换照旧是对话、图片、视频。
export const chatStartModes: readonly ChatMode[] = ['image', 'video', 'text']
export type ChatVideoAspect = '16:9' | '9:16' | '1:1'
export type MessageStatus = 'pending' | 'streaming' | 'complete' | 'canceled' | 'error'
export interface ChatSettings {
  mode: ChatMode
  group: string
  model: string
  systemPrompt: string
  parameters: AiChatParametersInput
  size: string
  quality: 'low' | 'medium' | 'high' | 'auto'
  imageResolution: '1K' | '2K' | '4K'
  /** 「生成视频」的画面和每段几秒；没设过就是横屏 16:9、5 秒（chatVideoAspect / chatVideoSeconds）。 */
  videoAspect?: ChatVideoAspect
  videoSeconds?: number
}
/**
 * 对话里出的一段视频。跟图片分开放（不进 assets）：老版本把不认识的图片类型当成 png，放进去会是一张裂图；
 * 单独一个字段，老版本只是看不到它。
 */
export interface ChatVideo {
  /**
   * 这一单的请求号。发出去之前先存下，没等到结果时一直留着：关掉软件再打开，拿它回主进程把这一段接回来，
   * 钱已经扣了的视频不会只留在作品库里、对话里却什么都没有。出成了就去掉。
   */
  requestId?: string
  clip?: AiVideoClip
  /** 上一次提交没等到服务端的答复：可能已经扣了钱，却接不回来；再生成前要说清可能多扣一次（同视频工作台）。 */
  unconfirmed?: boolean
  /** 这一单交出去前主进程没能在本机记下，由页面替它记着：重开以后查不到也不能当它没发过。 */
  unrecorded?: boolean
}
export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning: string
  status: MessageStatus
  createdAt: number
  requestId?: string
  error?: string
  mayStillComplete?: boolean
  /** 回答没写完就停了：到了长度上限（length）或被内容审核拦下（filtered）。只在 complete 上有。 */
  cutOff?: AiChatCutOff
  assets?: AiChatAsset[]
  /** Text files sent with a user message: their text goes to the AI together with the message (messageWithFiles). */
  files?: AiChatTextFile[]
  /** 「生成视频」的那条回复：生成好的片段，或者还在等的那一单。 */
  video?: ChatVideo
  settings?: ChatSettings
}
// draftImages 是输入框里已经加上、还没发出去的图片；发出去以后挂在那条用户消息的 assets 上。draftFiles 同理，挂在 files 上。
// pinned：客户置顶的，列表里排在最上面「置顶」那一段。renamed：客户自己改过名字，消息删光了再发也不按第一句话重新起名。
export interface Conversation { id: string; title: string; createdAt: number; updatedAt: number; draft: string; draftImages?: AiChatAsset[]; draftFiles?: AiChatTextFile[]; settings: ChatSettings; messages: ChatMessage[]; lengthNoticeDismissed?: boolean; pinned?: boolean; renamed?: boolean }
// phrases 是客户自己存的「常用的话」（Fable 第二轮 Q7），跟这个账号的聊天记录存在一起，新的在前。
export interface ChatWorkspace { version: 2; owner: string; activeId: string | null; conversations: Conversation[]; draftConversation: Conversation; phrases?: string[] }
export interface TurnPlan { conversation: Conversation; requestId: string; assistantId: string; settings: ChatSettings; prompt: string; messages: AiChatMessageInput[]; images: AiChatAsset[] }

// Keep the first chat surface aligned with the account-side Codex defaults.
// The server may return models in a different order, so the renderer must not
// silently pick whichever entry happened to arrive first.
// 与账号登录后自动创建的 Codex Key 分组保持一致。这里使用协议约定的
// 稳定名称，避免 catalog 中 CLI 配置的历史别名改变聊天初始分组。
// xm 站 2026-10-16 删了老名字「GPT-中转/订阅」，现在叫「GPT」。
export const DEFAULT_CHAT_GROUP = 'GPT'
export const SUB2API_CHAT_GROUP = 'Codex_pro'
export const DEFAULT_CHAT_MODEL = 'gpt-5.6-sol'
// 跟星芒AI生图（xingmang-ai-skill.ts 的 XINGMANG_AI_IMAGE_MODEL_PREFERENCE）同一个顺序，测试钉住：
// 分组里有 gpt-image-2.6-flare 就默认用它，没有依次 2.5-flare、gpt-image-2。
// sunburst 慢、偏精修，不当默认，客户可以自己在下拉里挑。
export const DEFAULT_IMAGE_MODELS = ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2'] as const
// 出视频默认挑哪个，视频工作台也用这一份。优先 Grok：1 到 15 秒都能出、只要一句描述；MiniMax 最短 5 秒。
// 账号里都没有就取模型表里第一个。
export const DEFAULT_VIDEO_MODELS = ['grok-imagine-video-1.5', 'grok-imagine-video', 'minimax-h3-base', 'minimax-h3-fast', 'minimax-h3-mini'] as const
export const DEFAULT_CHAT_VIDEO_ASPECT: ChatVideoAspect = '16:9'
export const DEFAULT_CHAT_VIDEO_SECONDS = 5
// 一段视频的描述最多这么多字，同视频工作台一个镜头的画面描述：「添加到视频」时原样放进镜头，不用截。
export const CHAT_VIDEO_PROMPT_LIMIT = videoStudioPlanLimits.maximumPromptLength

export function createId(): string { return crypto.randomUUID() }
export function defaultChatSettings(): ChatSettings { return { mode: 'text', group: '', model: '', systemPrompt: '', parameters: {}, size: '1024x1024', quality: 'low', imageResolution: '1K' } }
export function createConversation(settings = defaultChatSettings(), id = createId()): Conversation { const now = Date.now(); return { id, title: '新对话', createdAt: now, updatedAt: now, draft: '', settings: { ...settings, parameters: { ...settings.parameters } }, messages: [] } }
export function createWorkspace(owner: string): ChatWorkspace { return { version: 2, owner, activeId: null, conversations: [], draftConversation: createConversation() } }
export type ChatSite = 'solov' | 'solov-api'
// 主进程标了 recommended 就跟它走：站上改了分组本名时写死的名字找不到，那边会按分组对照认出新名字。
// 历史账号那边主进程不标，按写死的 Codex_pro 认。都不在时是空字符串。
export function recommendedChatGroup(groups: readonly Pick<AiChatGroupSummary, 'name' | 'recommended'>[], siteId: ChatSite = 'solov'): string {
  const recommended = groups.find((group) => group.recommended === true)
  if (recommended) return recommended.name
  const preferred = siteId === 'solov-api' ? SUB2API_CHAT_GROUP : DEFAULT_CHAT_GROUP
  return groups.find((group) => group.name === preferred)?.name ?? ''
}
export function resolveChatModel(models: readonly string[], remembered = '', preferred: string | readonly string[] = DEFAULT_CHAT_MODEL): string {
  if (remembered && models.includes(remembered)) return remembered
  const choices = typeof preferred === 'string' ? [preferred] : preferred
  return choices.find((model) => models.includes(model)) ?? models[0] ?? ''
}
/**
 * 新对话、换分组、切文字/图片时默认挑哪个型号。文字默认型号不在这个分组里（下架了）就挑同系列最新的（#1154 附录）：
 * 模型列表按字母排，以前退到第一个，gpt-5.4 排在 gpt-6.1-sol 前面。图片照旧，图片分组的模型主进程已经按偏好排好
 * （ai-chat-protocol.ts 的 selectAiChatModelsForGroup），默认两个都不在就取第一个。
 */
export function resolveDefaultChatModel(mode: ChatMode, models: readonly string[], remembered = ''): string {
  if (mode === 'image') return resolveChatModel(models, remembered, DEFAULT_IMAGE_MODELS)
  if (mode === 'video') return resolveChatModel(models, remembered, DEFAULT_VIDEO_MODELS)
  const sameFamily = resolveNewestModelOfFamily(models, DEFAULT_CHAT_MODEL)
  return resolveChatModel(models, remembered, sameFamily ? [DEFAULT_CHAT_MODEL, sameFamily] : DEFAULT_CHAT_MODEL)
}

// 模型菜单按厂商分节，次序固定；认不出的放「其他」。认法跟 ui/brand.tsx 的 BrandIcon 对得上，
// 菜单里的小标跟按钮上的图标说的是同一家。
export const chatModelVendors = ['OpenAI', 'Claude', 'Gemini', 'Grok', 'DeepSeek', '通义千问', '智谱 GLM', 'Kimi', 'MiniMax', '即梦', '其他'] as const
export type ChatModelVendor = typeof chatModelVendors[number]
const vendorPatterns: ReadonlyArray<readonly [ChatModelVendor, RegExp]> = [
  ['OpenAI', /^(?:gpt|chatgpt|codex|dall-e|sora)|^o\d/i],
  ['Claude', /^claude/i],
  ['Gemini', /^(?:gemini|imagen|veo|nano-banana)/i],
  ['Grok', /^grok/i],
  ['DeepSeek', /^deepseek/i],
  ['通义千问', /^(?:qwen|qwq|qvq)/i],
  ['智谱 GLM', /^(?:chatglm|glm|zhipu|cogview)/i],
  ['Kimi', /^(?:kimi|moonshot)/i],
  ['MiniMax', /^(?:minimax|abab|hailuo)/i],
  ['即梦', /^jimeng/i],
]
export function chatModelVendor(model: string): ChatModelVendor {
  return vendorPatterns.find(([, pattern]) => pattern.test(model))?.[0] ?? '其他'
}

/** 一个模型在哪几个分组里有：按后台列分组的先后。 */
export interface ChatCatalogEntry { model: string; groups: string[] }
export interface ChatGroupPreparation { phase: 'loading' | 'ready' | 'error'; models: readonly string[] }
/**
 * 各分组读到的模型并成一张表（只收这一种模式用得上的）：同一个模型只列一次，记下哪些分组有它。
 * 先后照后台列分组的先后、分组里模型的先后；图片分组里的模型主进程已经按偏好排好了。
 */
export function buildChatCatalog(groups: readonly Pick<AiChatGroupSummary, 'name'>[], preparations: Readonly<Record<string, ChatGroupPreparation | undefined>>, mode: ChatMode): ChatCatalogEntry[] {
  const kind = mode === 'image' ? 'image' : mode === 'video' ? 'video' : 'chat'
  const entries = new Map<string, ChatCatalogEntry>()
  for (const group of groups) {
    const prepared = preparations[group.name]
    // 正在重新准备的分组先照旧列着上一回的模型，点「刷新模型」时菜单不会一下子空掉。
    if (!prepared || prepared.phase === 'error') continue
    for (const model of prepared.models) {
      let capability
      try { capability = inspectModel(model) } catch { continue }
      if (capability.kind !== kind) continue
      const entry = entries.get(model)
      if (entry) { if (!entry.groups.includes(group.name)) entry.groups.push(group.name) } else entries.set(model, { model, groups: [group.name] })
    }
  }
  return [...entries.values()]
}
/** 还没准备完的分组（没开始或正在准备）。 */
export function pendingChatGroups(groups: readonly Pick<AiChatGroupSummary, 'name'>[], preparations: Readonly<Record<string, ChatGroupPreparation | undefined>>): Set<string> {
  return new Set(groups.filter((group) => { const phase = preparations[group.name]?.phase; return phase !== 'ready' && phase !== 'error' }).map((group) => group.name))
}

function groupRatio(value: number | string | undefined): number {
  const ratio = typeof value === 'number' ? value : Number.parseFloat(value ?? '')
  return Number.isFinite(ratio) && ratio >= 0 ? ratio : Number.POSITIVE_INFINITY
}
const imageGroupNames = new Set<string>(IMAGE_SKILL_GROUP_NAMES)
/**
 * 同一个模型好几个分组都有时，按哪个分组计费（yoyo 10-25 定的次序）：这段对话正在用的分组 → 出图挑图片分组、
 * 聊天挑推荐分组 → 价格倍率低的 → 后台列的先后。candidates 已经按后台列的先后排好。图片分组认主进程在分组列表上
 * 标的（含服务状态文件分组对照里改过的本名），写死的名字照认。
 * 出图、出视频时图片分组排在正在用的分组前面（yoyo 2026-12-10）：图片分组有的就用图片分组，正在用别的分组的对话
 * 也换过来。菜单里早就不选分组了，客户看不出换了分组，只是按图片分组计费。
 */
export interface ChatGroupContext { groups: readonly (Pick<AiChatGroupSummary, 'name' | 'recommended'> & Partial<Pick<AiChatGroupSummary, 'ratio' | 'image'>>)[]; site?: ChatSite }
export function isChatImageGroup(name: string, groups: ChatGroupContext['groups']): boolean {
  return imageGroupNames.has(name) || groups.some((group) => group.name === name && group.image === true)
}
export function pickChatGroup(candidates: readonly string[], context: ChatGroupContext & { current: string; mode: ChatMode }): string {
  if (!candidates.length) return ''
  const imageGroup = (name: string) => isChatImageGroup(name, context.groups)
  // 视频模型按出图的规矩挑分组：先挑图片分组，视频模型都在那里（同视频工作台）。
  const imageCandidate = context.mode !== 'text' ? candidates.find(imageGroup) : undefined
  if (imageCandidate && !(context.current && candidates.includes(context.current) && imageGroup(context.current))) return imageCandidate
  if (context.current && candidates.includes(context.current)) return context.current
  const recommended = recommendedChatGroup(context.groups, context.site)
  const preferred = context.mode === 'text' ? candidates.find((name) => name === recommended) : undefined
  if (preferred) return preferred
  const ratioOf = (name: string) => groupRatio(context.groups.find((group) => group.name === name)?.ratio)
  return candidates.reduce((best, name) => ratioOf(name) < ratioOf(best) ? name : best)
}
/**
 * 菜单里没得选分组了，对话记着的模型和分组按这张表落定：模型还在就挑一个有它的分组；不在了，等各分组都准备完
 * 再换成默认模型（首选的默认模型已经在表里时不用等）。表里一个都没有时留着原样，不把记着的清掉。
 * keepMissing：后台刷新时用。正在用的模型哪个分组都没有了也不悄悄换成别的，留给用户自己换。
 */
export function settleChatModel(settings: ChatSettings, catalog: readonly ChatCatalogEntry[], context: ChatGroupContext & { pending: ReadonlySet<string>; keepMissing?: boolean }): Pick<ChatSettings, 'group' | 'model'> {
  const unchanged = { group: settings.group, model: settings.model }
  const settled = context.pending.size === 0
  // 正在用的分组还在准备：先别因为别的分组也有这个模型就换走它的计费分组。
  if (settings.model && context.pending.has(settings.group)) return unchanged
  const pick = (entry: ChatCatalogEntry) => ({ model: entry.model, group: pickChatGroup(entry.groups, { ...context, current: settings.group, mode: settings.mode }) })
  const remembered = settings.model ? catalog.find((entry) => entry.model === settings.model) : undefined
  // 出图记着的是 gemini-3-pro-image 这种只在别的分组有的，图片分组里有同一个模型（nano-banana-pro）：换成图片分组那个。
  if (remembered) return pick(settings.mode === 'text' ? remembered : preferredChatModelEntry(catalog, remembered, (group) => isChatImageGroup(group, context.groups)))
  if (settings.model && context.keepMissing) return unchanged
  const first = catalog.find((entry) => entry.model === (settings.mode === 'image' ? DEFAULT_IMAGE_MODELS[0] : settings.mode === 'video' ? DEFAULT_VIDEO_MODELS[0] : DEFAULT_CHAT_MODEL))
  if (!settled && !settings.model && first) return pick(first)
  if (!settled || !catalog.length) return unchanged
  const fallback = resolveDefaultChatModel(settings.mode, catalog.map((entry) => entry.model))
  const entry = catalog.find((item) => item.model === fallback)
  return entry ? pick(entry) : unchanged
}

/**
 * 「基于此图继续编辑」时当前模型改不了图：在同一个分组里挑一个能改的（创作页深查第 4 条，yoyo 回「改图换型号」）。
 * 只在同一分组里挑，计费分组不跟着换；默认那几个出图模型优先，其次照菜单里的先后。一个都没有交回 null，照旧那句提示。
 */
export function pickImageEditModel(catalog: readonly ChatCatalogEntry[], group: string): string | null {
  const editable = catalog.filter((entry) => entry.groups.includes(group) && canEditImages(entry.model)).map((entry) => entry.model)
  return DEFAULT_IMAGE_MODELS.find((model) => editable.includes(model)) ?? editable[0] ?? null
}

export function imageEditModelSwitchedNotice(model: string): string {
  return `已切换为支持图片编辑的模型：${chatModelDisplayName(model)}`
}

export function activeConversation(state: ChatWorkspace): Conversation { return state.conversations.find((item) => item.id === state.activeId) ?? state.draftConversation }
export function changeConversation(state: ChatWorkspace, id: string, change: (conversation: Conversation) => Conversation): ChatWorkspace {
  if (state.draftConversation.id === id) return { ...state, draftConversation: change(state.draftConversation) }
  return { ...state, conversations: state.conversations.map((item) => item.id === id ? change(item) : item) }
}
export function saveConversation(state: ChatWorkspace, conversation: Conversation): ChatWorkspace {
  if (state.draftConversation.id === conversation.id) return { ...state, activeId: conversation.id, conversations: [conversation, ...state.conversations], draftConversation: createConversation(conversation.settings) }
  if (!state.conversations.some((item) => item.id === conversation.id)) return { ...state, activeId: conversation.id, conversations: [conversation, ...state.conversations] }
  return changeConversation(state, conversation.id, () => conversation)
}
export function isGenerating(conversation: Conversation): boolean { return conversation.messages.some((message) => message.status === 'pending' || message.status === 'streaming') }
// 出图那一条带着发出时的设置；换账号会把它掐掉、钱可能已经扣了，切换前要先问一句（D44）。出字的不算。
export function isGeneratingImage(conversation: Conversation): boolean { return conversation.messages.some((message) => (message.status === 'pending' || message.status === 'streaming') && message.settings?.mode === 'image') }
// 出视频的那一条：换账号、重启都掐不掉它（请求号存着，回来拿它接回），所以不算进上面那一问，也不算「聊天在回复」。
export function isGeneratingVideo(conversation: Conversation): boolean { return conversation.messages.some((message) => (message.status === 'pending' || message.status === 'streaming') && Boolean(message.video)) }
// 在回复或出图（界面一关就断的那两样），不算等视频的。
export function isGeneratingReply(conversation: Conversation): boolean { return conversation.messages.some((message) => (message.status === 'pending' || message.status === 'streaming') && !message.video) }
// 回复途中网断了，主进程要连着 3 分钟收不到字才停（给长思考模型留的，时限不改），这期间界面只转圈，
// 客户以为卡死了。在那条下面说一句，让客户知道可以先停（D43）。出图的不说：停下也可能照样计费，停之前另有一问。
export const offlineReplyNotice = '网络已断开，本条回复可能无法继续，可先停止。'
// 回答到了长度上限或被内容审核拦下，流照样正常收尾，以前就当成说完了，客户不知道后面还有（D10）。
// 已经出来的字照留，只在下面说一句；接着写要客户自己发「继续」，不替他再发一次付费请求。
export const chatCutOffNotices = {
  length: '回答已达到单次输出长度上限，内容不完整。如需查看后续内容，请发送「继续」。',
  lengthCap: '回答已达到「一次最多回多长」设置的上限，内容不完整。如需查看后续内容，请发送「继续」，或调大该设置后重新生成。',
  filtered: '回答因触发内容安全审核而中止，内容不完整。请调整提问方式后重试。',
} as const
export function chatCutOffNotice(message: ChatMessage): string | null {
  if (message.status !== 'complete' || !message.cutOff) return null
  if (message.cutOff === 'filtered') return chatCutOffNotices.filtered
  return message.settings?.parameters.maxTokens === undefined ? chatCutOffNotices.length : chatCutOffNotices.lengthCap
}
export function shouldShowOfflineReplyNotice(message: ChatMessage, offline: boolean): boolean { return offline && message.role === 'assistant' && (message.status === 'pending' || message.status === 'streaming') && (message.settings?.mode ?? 'text') === 'text' }

// A stream chunk replaces only the conversation it belongs to, so every other
// conversation keeps its object identity for the whole answer. Caching the
// searchable text on the conversation object therefore survives the rerenders
// a stream causes, which memoising on the conversation array alone would not.
// 搜索框为空是常态，这时完全不扫正文：会话越多、历史越长，省下的越多。
const conversationSearchTexts = new WeakMap<Conversation, string>()
function conversationSearchText(conversation: Conversation): string {
  const cached = conversationSearchTexts.get(conversation)
  if (cached !== undefined) return cached
  const searchable = `${conversation.title} ${conversation.messages.map((message) => [message.content, ...(message.files ?? []).map((file) => file.name)].join(' ')).join(' ')}`.toLocaleLowerCase()
  conversationSearchTexts.set(conversation, searchable)
  return searchable
}
export function filterConversations(conversations: Conversation[], search: string): Conversation[] {
  const keyword = search.trim().toLocaleLowerCase()
  if (!keyword) return conversations
  return conversations.filter((conversation) => conversationSearchText(conversation).includes(keyword))
}

// 对话列表按最后修改时间分成三段（本机日历日，不是「24 小时内」）。每段里保持原来的先后，
// 所以分段不会把列表打乱，也不会出现两个「今天」。
export type ConversationDay = '今天' | '昨天' | '更早'
export function conversationDay(updatedAt: number, now = Date.now()): ConversationDay {
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  if (updatedAt >= today.getTime()) return '今天'
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  return updatedAt >= yesterday.getTime() ? '昨天' : '更早'
}
export function groupConversationsByDay(conversations: readonly Conversation[], now = Date.now()): Array<{ day: ConversationDay; conversations: Conversation[] }> {
  const days: ConversationDay[] = ['今天', '昨天', '更早']
  return days.map((day) => ({ day, conversations: conversations.filter((conversation) => conversationDay(conversation.updatedAt, now) === day) })).filter((group) => group.conversations.length > 0)
}
// 列表上的分段：置顶的单独一段排最上面（按原来的先后），其余照旧按今天 / 昨天 / 更早分（Fable 第二轮 Y2）。
export type ConversationListLabel = '置顶' | ConversationDay
export function groupConversationList(conversations: readonly Conversation[], now = Date.now()): Array<{ label: ConversationListLabel; conversations: Conversation[] }> {
  const pinned = conversations.filter((conversation) => conversation.pinned)
  const days = groupConversationsByDay(conversations.filter((conversation) => !conversation.pinned), now).map(({ day, conversations: items }) => ({ label: day, conversations: items }))
  return pinned.length ? [{ label: '置顶', conversations: pinned }, ...days] : days
}

// 自动取的名字是第一句话的前 32 个字；自己起的名字放宽一点，再长列表里也显示不下。
const AUTO_CONVERSATION_TITLE_LENGTH = 32
export const MAX_CONVERSATION_TITLE_LENGTH = 40
// 先打码再截：密钥正好跨在第 32 个字上时，截下来的半截认不出是密钥，存盘时打不上码，
// 导出时也原样带出去（Mac 验收 R5）。列表里看到的名字跟存下来的一样，都是打过码的。
export function autoConversationTitle(text: string): string {
  return redactPersistentChatText(text).slice(0, AUTO_CONVERSATION_TITLE_LENGTH)
}
/** 空名字不改；改名不动 updatedAt，免得一段旧对话改个名就跑到「今天」里去。 */
export function renameConversation(conversation: Conversation, title: string): Conversation {
  const next = title.trim().slice(0, MAX_CONVERSATION_TITLE_LENGTH)
  if (!next || (next === conversation.title && conversation.renamed)) return conversation
  return { ...conversation, title: next, renamed: true }
}
export function setConversationPinned(conversation: Conversation, pinned: boolean): Conversation {
  if (Boolean(conversation.pinned) === pinned) return conversation
  if (pinned) return { ...conversation, pinned: true }
  const { pinned: _pinned, ...rest } = conversation
  return rest
}

export const noImageModelMessage = '当前模型不支持识别图片，请更换支持图片的模型，或先移除图片'
// 聊天里发不出去时说的：草稿还在输入框里，横幅上给「重试」，网回来了点一下就发。
export const offlineSendMessage = '发送失败：网络未连接。请在网络恢复后点击「重试」。'

// 更早消息里的图片：模型看不了图，或者一次要发的图超过上限时，就不再重复发，
// 换成一句话，让 AI 知道那里原本有图。
function earlierImagesNote(count: number): string { return `（此处曾附带 ${count} 张图片，本次未发送给 AI）` }

// 带的文件和这条消息的字拼成一段发给 AI。每份文件前后有标记、写着文件名，AI 分得清哪段是文件、哪段是客户自己写的；
// 只读了开头的标出来，AI 不会当成全文去总结。界面上不显示这段，客户看到的是文件卡片和自己写的字。
function fileBlock(file: AiChatTextFile): string {
  return `<file name="${file.name}"${file.truncated ? ' truncated="true"' : ''}>\n${file.text}\n</file>`
}
export function messageWithFiles(content: string, files: readonly AiChatTextFile[] | undefined): string {
  if (!files?.length) return content
  const blocks = files.map(fileBlock).join('\n\n')
  return content.trim() ? `${blocks}\n\n${content}` : blocks
}
// 每份文件的标记加文件名最多占这么多字（文件名最长 255）。选文件前还不知道叫什么，先按最长的留出来。
const FILE_MARKUP_ALLOWANCE = 300
function fileCharacters(files: readonly AiChatTextFile[] | undefined): number { return files?.reduce((total, file) => total + file.text.length, 0) ?? 0 }

/** 再选文件时还能加几个、能放多少字：文件合计不超过 3 万字，跟已经写的字拼起来也不超过单条上限。 */
export function draftFileRoom(conversation: Pick<Conversation, 'draft' | 'draftFiles'>): { files: number; characters: number } {
  const present = conversation.draftFiles ?? []
  const files = AI_CHAT_TEXT_FILE_LIMITS.filesPerMessage - present.length
  if (files <= 0) return { files: 0, characters: 0 }
  const used = messageWithFiles(conversation.draft, present).length + 2
  const characters = Math.min(AI_CHAT_TEXT_FILE_LIMITS.charsPerMessage - fileCharacters(present), chatLimits.messageLength - used - files * FILE_MARKUP_ALLOWANCE)
  return { files, characters: Math.max(0, characters) }
}

export function addDraftFiles(conversation: Conversation, files: readonly AiChatTextFile[]): Conversation {
  if (!files.length) return conversation
  return { ...conversation, draftFiles: [...(conversation.draftFiles ?? []), ...files].slice(0, AI_CHAT_TEXT_FILE_LIMITS.filesPerMessage) }
}

export function removeDraftFile(conversation: Conversation, index: number): Conversation {
  const rest = (conversation.draftFiles ?? []).filter((_file, position) => position !== index)
  if (rest.length) return { ...conversation, draftFiles: rest }
  const { draftFiles: _removed, ...withoutFiles } = conversation
  return withoutFiles
}

export const imageModeFilesMessage = `生成图片时不支持附带文件，请先移除文件，或切换回「${chatModeNames.text}」`
export const videoModeFilesMessage = `生成视频时无法附带文件，请先移除文件，或切换回「${chatModeNames.text}」`
// 「生成视频」时带的图是开头图：视频从这张图动起来，只收一张。
export const videoStartImageLimitMessage = '生成视频仅支持 1 张开头图，请先移除多余的图片'
export const noVideoStartImageMessage = '当前模型不支持以图片生成视频，请更换模型，或先移除图片'
/** 「生成视频」那一档的画面和时长；没设过的是横屏 16:9、5 秒。时长跟不跟得上型号由调用方按型号再挪（clampVideoStudioSeconds）。 */
export function chatVideoAspect(settings: Pick<ChatSettings, 'videoAspect'>): ChatVideoAspect { return settings.videoAspect ?? DEFAULT_CHAT_VIDEO_ASPECT }
export function chatVideoSeconds(settings: Pick<ChatSettings, 'videoSeconds'>): number { return settings.videoSeconds ?? DEFAULT_CHAT_VIDEO_SECONDS }
/** 不是「智能对话」时带了文件，文件卡片下面说的那句。 */
export function modeFilesMessage(mode: ChatMode): string { return mode === 'video' ? videoModeFilesMessage : imageModeFilesMessage }
/** 视频描述太长时输入框下面说的那句；没超是空串。 */
export function videoPromptLengthError(text: string): string {
  const length = text.trim().length
  return length > CHAT_VIDEO_PROMPT_LIMIT ? `视频描述最多 ${CHAT_VIDEO_PROMPT_LIMIT} 字，当前 ${length} 字，请删减后再发送。` : ''
}
/** 这个尺寸合不合型号的规矩，跟主进程 validateImageSize 同一套：按倍数算的型号，宽和高都要是整数倍、在上下限之间。 */
export function imageSizeFits(size: string, policy: ImageSizePolicy): boolean {
  if (policy.kind === 'allow-list') return policy.values.includes(size)
  return /^\d+x\d+$/.test(size) && size.split('x').every((part) => { const value = Number(part); return value >= policy.min && value <= policy.max && value % policy.divisor === 0 })
}
/**
 * 自定义尺寸填得不合规矩时，尺寸框下面说的那句（跟画布同一句），合规就是空串（表单 F5）。
 * 数字框的 min、max、step 只管上下箭头，手打的 1000、删空的宽度照样能交出去，所以发送前要按型号再看一遍。
 * 只能从菜单里挑尺寸的型号挑不出不合规的，不管。
 */
export function customImageSizeRule(settings: Pick<ChatSettings, 'mode' | 'model' | 'size'>): string {
  if (settings.mode !== 'image' || !settings.model) return ''
  const capability = inspectModel(settings.model)
  if (capability.kind !== 'image' || capability.sizePolicy.kind !== 'divisible') return ''
  return imageSizeFits(settings.size, capability.sizePolicy) ? '' : describeImageSizePolicy(capability.sizePolicy)
}
/** 只读了开头的文件，加上以后在横幅上说一声，免得客户以为 AI 看了全文。 */
export function fileTruncationNotice(files: readonly AiChatTextFile[]): string {
  return files.filter((file) => file.truncated).map((file) => `「${file.name}」太长，只读了前 ${file.text.length.toLocaleString('zh-CN')} 个字。`).join('')
}

// 每发一句，这段对话前面的内容都会一起发出去，这里就是那一份。提醒和上限都按它算，
// 两边口径一致，提醒到七成时离真正拦下还差三成。
function contextMessages(history: readonly ChatMessage[], settings: ChatSettings): AiChatMessageInput[] {
  const vision = canReadImages(settings.model)
  let budget = chatLimits.imagesPerRequest
  const sendImages = new Set<string>()
  for (const message of [...history].reverse()) {
    const count = message.role === 'user' ? message.assets?.length ?? 0 : 0
    if (!count || !vision || count > budget) continue
    budget -= count
    sendImages.add(message.id)
  }
  const messages: AiChatMessageInput[] = []
  if (settings.systemPrompt.trim()) messages.push({ role: 'system', content: settings.systemPrompt.trim() })
  for (const message of history) {
    if (message.role === 'user') {
      const images = message.assets?.map((asset) => asset.assetId) ?? []
      const content = messageWithFiles(message.content, message.files)
      if (images.length && sendImages.has(message.id)) messages.push({ role: 'user', content, images })
      else if (images.length) messages.push({ role: 'user', content: content.trim() ? `${content}\n${earlierImagesNote(images.length)}` : earlierImagesNote(images.length) })
      else if (content.trim()) messages.push({ role: 'user', content })
    } else if (message.content.trim() && !message.assets?.length && message.status !== 'error') messages.push({ role: message.role, content: message.content })
  }
  return messages
}

export const conversationTooLongMessage = '当前对话过长，超出 AI 的处理上限。点击下方按钮，已输入的内容将移至新对话，模型和设置保持不变。'
export const conversationReplyTooLongMessage = '当前对话中有一条回复过长，超出 AI 的处理上限。点击下方按钮，已输入的内容将移至新对话，模型和设置保持不变。'
export const LENGTH_NOTICE_RATIO = 0.7

/** 看这段对话带出去的内容占了上限的几成，条数和字数哪个先到算哪个。 */
export function conversationContextShare(conversation: Conversation): number {
  const messages = contextMessages(conversation.messages, conversation.settings)
  const characters = messages.reduce((total, message) => total + message.content.length, 0)
  return Math.max(messages.length / chatLimits.messageCount, characters / chatLimits.totalMessageLength)
}

/** 快到上限时提醒一次；生图不带前文，客户点过「知道了」也不再出。 */
export function shouldShowLengthNotice(conversation: Conversation): boolean {
  if (conversation.settings.mode !== 'text' || conversation.lengthNoticeDismissed) return false
  return conversationContextShare(conversation) >= LENGTH_NOTICE_RATIO
}

export function isConversationTooLongMessage(message: string | undefined): boolean {
  return message === conversationTooLongMessage || message === conversationReplyTooLongMessage
}

/**
 * 换到一段新对话接着聊：模型、分组和设置照旧，刚写的话搬过去但不发送。
 * 从原对话输入框搬走的话要从那边清掉，否则同一段话会在两处各存一份。
 */
export function continueInNewConversation(state: ChatWorkspace, sourceId: string, text: string, fromSourceDraft: boolean): ChatWorkspace {
  const source = state.conversations.find((item) => item.id === sourceId) ?? (state.draftConversation.id === sourceId ? state.draftConversation : null)
  if (!source) return state
  const images = fromSourceDraft ? source.draftImages ?? [] : []
  const files = fromSourceDraft ? source.draftFiles ?? [] : []
  const next = { ...createConversation(source.settings), draft: text, ...(images.length ? { draftImages: images } : {}), ...(files.length ? { draftFiles: files } : {}) }
  const cleared = fromSourceDraft ? changeConversation(state, sourceId, (item) => { const { draftImages: _moved, draftFiles: _movedFiles, ...rest } = item; return { ...rest, draft: '' } }) : state
  return { ...cleared, conversations: [next, ...cleared.conversations], activeId: next.id }
}

// 输入框不再靠 maxLength 截字：浏览器截掉的是尾巴，客户贴的报错日志最要紧的偏偏是最后几行，
// 截了 AI 照样回答，客户不知道它没看到（D42）。超长时输入框下面说这一句、发送灰掉。
// 跟 planTurn 一样按去掉首尾空白、连同带的文件一起算，灰着的按钮和真发出去时的检查口径一致；
// 带了文件时「现在 N 字」也含文件，删字或拿掉文件都能降下来。
export function draftLengthError(text: string, files?: readonly AiChatTextFile[]): string {
  const length = messageWithFiles(text.trim(), files).length
  return length > chatLimits.messageLength ? `最多 ${chatLimits.messageLength} 字，当前 ${length} 字，请删减后发送。` : ''
}

export function planTurn(conversation: Conversation, input: { prompt: string; requestId: string; assistantId: string; userMessageId: string; retryId?: string; editId?: string; images?: AiChatAsset[]; files?: AiChatTextFile[]; videoUnconfirmed?: boolean }): TurnPlan {
  if (isGenerating(conversation)) throw new Error('当前对话仍在生成，请先停止或等待完成')
  let history = conversation.messages.slice()
  let settings = conversation.settings
  let prompt = input.prompt.trim()
  let assistantId = input.assistantId
  let images: AiChatAsset[] = []
  let files: AiChatTextFile[] = []
  if (input.retryId) {
    const index = history.findIndex((message) => message.id === input.retryId && message.role === 'assistant')
    if (index < 1) throw new Error('未找到要重新生成的回复')
    settings = history[index].settings ?? settings
    assistantId = input.retryId
    history = history.slice(0, index)
    const lastUser = [...history].reverse().find((message) => message.role === 'user')
    prompt = lastUser?.content ?? ''
    images = lastUser?.assets ?? []
    files = lastUser?.files ?? []
  } else if (input.editId) {
    const index = history.findIndex((message) => message.id === input.editId && message.role === 'user')
    if (index < 0) throw new Error('未找到要编辑的消息')
    images = history[index].assets ?? []
    files = history[index].files ?? []
    history = [...history.slice(0, index), { ...history[index], content: prompt }]
  } else {
    images = input.images?.slice(0, chatLimits.imagesPerMessage) ?? []
    files = input.files?.slice(0, AI_CHAT_TEXT_FILE_LIMITS.filesPerMessage) ?? []
    history.push({ id: input.userMessageId, role: 'user', content: prompt, reasoning: '', status: 'complete', createdAt: Date.now(), ...(images.length ? { assets: images } : {}), ...(files.length ? { files } : {}) })
  }
  if (!prompt && !images.length && !files.length) throw new Error('请先输入消息内容')
  if (messageWithFiles(prompt, files).length > chatLimits.messageLength) throw new Error(`单条消息最多 ${chatLimits.messageLength} 个字符`)
  if (!settings.group || !settings.model) throw new Error('请先选择模型')
  // 生成图片时带的图是参考图，照着它改；要说清楚怎么改，光有图不够。
  if (settings.mode !== 'text' && !prompt) throw new Error('请先输入消息内容')
  if (files.length && settings.mode !== 'text') throw new Error(modeFilesMessage(settings.mode))
  if (images.length && settings.mode === 'image' && !canEditImages(settings.model)) throw new Error(noImageEditModelMessage)
  if (settings.mode === 'video') {
    if (prompt.length > CHAT_VIDEO_PROMPT_LIMIT) throw new Error(`单条视频描述最多 ${CHAT_VIDEO_PROMPT_LIMIT} 个字符`)
    if (images.length > 1) throw new Error(videoStartImageLimitMessage)
    if (images.length && !canStartVideoFromImage(settings.model)) throw new Error(noVideoStartImageMessage)
  }
  if (images.length && settings.mode === 'text' && !canReadImages(settings.model)) throw new Error(noImageModelMessage)
  const messages = contextMessages(history, settings)
  // 生图只发这一句描述和参考图，前面的对话一条都不带，前文再长也不该拦它（N7）；
  // 描述本身照样受上面单条上限管。重新生成看的是那条回复当时的模式，不看现在选的。
  if (settings.mode === 'text') {
    // 用户自己发的每条都在发出前查过长度，超长的只可能是 AI 的某条回复。不在这里拦，
    // 主进程会按单条上限拒掉，落到兜底「请稍后重试」，怎么重试都一样。
    if (messages.some((message) => message.content.length > chatLimits.messageLength)) throw new Error(conversationReplyTooLongMessage)
    if (messages.length > chatLimits.messageCount || messages.reduce((total, message) => total + message.content.length, 0) > chatLimits.totalMessageLength) throw new Error(conversationTooLongMessage)
  }
  const snapshot = { ...settings, parameters: { ...settings.parameters } }
  // 出视频的那条回复带着这一单的请求号（存盘时留着，见 ChatVideo）。沿用上一次结果不明的请求号重新出时，那句提醒跟着走。
  const video: ChatVideo | undefined = settings.mode === 'video' ? { requestId: input.requestId, ...(input.videoUnconfirmed ? { unconfirmed: true } : {}) } : undefined
  const assistant: ChatMessage = { id: assistantId, role: 'assistant', content: '', reasoning: '', status: 'pending', createdAt: Date.now(), requestId: input.requestId, settings: snapshot, ...(video ? { video } : {}) }
  const fresh = !input.retryId && !input.editId
  const title = conversation.messages.length || conversation.renamed ? conversation.title : autoConversationTitle(prompt) || autoConversationTitle(files[0]?.name ?? '') || '图片提问'
  const { draftImages: _sent, draftFiles: _sentFiles, ...rest } = conversation
  return { conversation: { ...(fresh ? rest : conversation), title, updatedAt: Date.now(), draft: fresh ? '' : conversation.draft, messages: [...history, assistant] }, requestId: input.requestId, assistantId, settings: snapshot, prompt, messages, images }
}

export function chatErrorMessage(error: unknown, code?: AiChatErrorCode): string {
  // 主进程抛的错隔着一层 IPC 前缀，剥掉以后下面带 ^ 的那条才认得出主进程的原话。
  const message = rawErrorMessage(error)
  if (code === 'connection-timeout') return 'AI 服务响应较慢，本次等待已超时，请重试'
  // 主进程知道停下前已经发来了什么，会说清上面是不是半截、可能已经计费，原话上屏。
  if (code === 'idle-timeout') return message || 'AI 服务长时间未返回内容，已停止，请重试'
  if (code === 'total-timeout') return message || '本次对话超过最长处理时间，已停止，请重试'
  // 准备分组时断网，主进程带来的是账号服务那一层说清了原因的那句话，原样上屏。
  if (code === 'network-error') return matchNetworkFailureMessage(message) ?? '无法连接 AI 服务，请检查网络后重试'
  if (code === 'stream-closed') return 'AI 服务提前结束了本次响应，请重试'
  if (code === 'model-unavailable') return '当前模型暂不可用，请刷新模型后重新选择'
  // 必须排在下面那几条按字面猜的正则之前：服务在维护时主进程给的话已经说清楚了，
  // 再被 /登录|密钥/ 之类撞上，就会变回「请重新登录」。
  if (code === 'service-unavailable' || networkFailureReasonForMessage(message) === 'serviceUnavailable') return networkFailureMessages.serviceUnavailable
  if (code) return message || '本次请求未完成，已保留内容，请稍后重试'
  // 图片文件在外面被删掉、挪走了：复制、拿去改、带着它发都不会再成，原话上屏，别叫客户重试（D37）。
  const missing = resolveMissingAiAssetMessage(message)
  if (missing) return missing
  // 主进程在发付费请求之前试写保存位置，写不进就停下。原话里有「本次未扣费」和
  // 下一步怎么办，归进下面任何一类都会把这两句丢掉。开头 11-22 由「保存位置写不进去」改成「保存位置无法写入」，两种都认。
  const unwritable = message.search(/保存位置(?:无法写入|写不进去)/)
  if (unwritable >= 0) return message.slice(unwritable)
  // 发付费请求之前还量了保存位置那块盘：剩得太少也停下，原话是装工具前查盘那句，说清哪块盘、还剩多少（D38，
  // electron/disk-space.ts 的 describeInsufficientDiskSpace）。落到下面会变成「请稍后重试」，盘没清怎么试都一样。
  const lowDisk = /(?:[A-Z] 盘|磁盘)空间不足，只剩/.exec(message)
  if (lowDisk) return message.slice(lowDisk.index)
  // 生图、视频的付费请求可能已经发出去时，主进程的原话都带「请勿重复提交」，还说清了是
  // 超时、已生成没下载下来还是没存下来。必须排在下面「超时 / 网络」那条前面，否则会被改成
  // 「请检查网络后重试」，照做就再扣一次钱。
  if (/重复提交/.test(message)) return message
  // 付过钱的图存不进作品库、已经先暂存着（深查 S-1）：主进程那句说清了别重新生成、腾出空间后会自动存进去。
  // 落到最后那句「请稍后重试」，客户照做就再扣一次钱。
  if (/请勿重新生成|先别重新生成/.test(message)) return message
  // 出图请求根本没发出去（断网、解析不出地址、代理连不上）时，主进程按 network-failure.ts 说清了原因和下一步，
  // 原样上屏；落到下面按字面猜的几条，「先上网认证」「换个网络」这些出路就丢了（深查 W-1）。
  const network = matchNetworkFailureMessage(message)
  if (network) return network
  // 生图被服务端拦下的两句（#1101 第4条）主进程已经说清原因和下一步，原样上屏；不然会落到最后那句
  // 「请稍后重试」，被审核拦下的描述怎么重试都一样。
  if (/参考图过大|本次描述或参考图未通过安全审核|参考图太大了|这次的描述或参考图没通过安全审核/.test(message)) return message
  // 主进程已经把余额不足、Key 额度上限、Key 失效分开说好了，这里原样放行；否则下面那条
  // 宽泛的「余额」正则会把「额度上限用完」又改回「请充值」。
  const quota = matchRelayQuotaFailureMessage(message)
  if (quota) return relayQuotaFailureMessages[quota]
  // 本来就是说给客户听的话原样上屏，必须排在下面按字面猜的几条前面：从没登录过时主进程说
  // 「请先登录星芒账号」，里面有「登录」两个字，以前被 /登录|密钥/ 改成「已失效，请重新登录」。
  if (/^当前对话|^找不到要|^请先|^单条消息|^单条视频描述|^这段对话|^当前模型不支持识别图片|^当前模型不支持图片编辑|^当前模型不支持以图片生成视频|^生成图片时不支持附带文件|^生成视频时无法附带文件|^生成视频仅支持/.test(message)) return message
  if (/余额|额度不足|insufficient|quota|402/i.test(message)) return '账号余额或密钥额度不足，请充值后重试'
  if (/401|credential|未登录|登录|密钥|key.*失效/i.test(message)) return '当前登录或密钥已失效，请重新登录后重试'
  if (/429|rate.limit|限流|频繁/i.test(message)) return '请求过于频繁，请稍后重试'
  if (/model.*unavailable|model.*permission|模型.*权限|模型.*不可用/i.test(message)) return '当前模型不可用，请选择其他模型后重试'
  if (/timeout|timed.?out|超时|network|连接|ECONN/i.test(message)) return '请求未完成，请检查网络后重试'
  if (/size|尺寸/.test(message)) return '当前模型不支持该图片尺寸，请调整后重试'
  if (/quality|画质/.test(message)) return '当前模型不支持该画质档位，请调整后重试'
  if (/invalid.parameter|parameter|参数/.test(message)) return '参数超出可用范围，请检查后重试'
  if (/可能仍|结果不明确/.test(message)) return '请求提交结果不明确，服务端可能仍在处理，请勿立即重复提交'
  if (/cannot read images/.test(message)) return noImageModelMessage
  return '本次请求未完成，已保留内容，请稍后重试'
}

/** 另存图片没成：图片文件不在了就照实说（D37），别的原因照旧可以重试。 */
export function chatAssetSaveErrorMessage(error: unknown): string {
  return resolveMissingAiAssetMessage(rawErrorMessage(error)) ?? '图片保存失败，请重试'
}

/**
 * 选图、贴图失败时主进程说的就是原因和下一步，中文原话上屏（剥掉 IPC 前缀、脱路径、打码）。
 * 英文原话（图片存不进去时系统给的 EPERM 这类）换成兜底句。以前从第一个汉字截起，
 * Windows 用户名是中文时会从用户名那里截，带出半截路径；是不是中文按 speaksChinese 判（第三十批 A）。
 */
// Ctrl+V 时页面看见了图片，主进程却一张都没拿到（这台电脑上复制的文件读不出位置、截图是空的）：
// 别一声不吭，叫客户换选图那条路（J4）。
export const pastedNothingMessage = '图片粘贴失败，请点击输入框右下角带加号的图片按钮选择图片'

export function attachmentErrorMessage(error: unknown): string {
  const message = userFacingErrorMessage(error)
  if (/请先登录/.test(message)) return '请先登录，再加图片'
  return speaksChinese(message) ? redactSecretPatterns(message) : '图片添加失败，请重试'
}

/** 选文件失败时同选图：主进程的中文原话上屏，英文的换成兜底句。 */
export function fileAttachmentErrorMessage(error: unknown): string {
  const message = userFacingErrorMessage(error)
  if (/请先登录/.test(message)) return '请先登录后再添加文件'
  return speaksChinese(message) ? redactSecretPatterns(message) : '文件添加失败，请重试'
}

// 作品库按内容存图，同一张图换个文件名再选一次拿回的是同一个编号。一批里有两份时只留第一份：
// 以前只跟输入框里已有的比，同一批里的两份都进了输入框，发送时被当成重复图片拒掉，点哪张移除都是两张一起没（R28-6）。
export function addDraftImages(conversation: Conversation, images: readonly AiChatAsset[]): Conversation {
  const present = conversation.draftImages ?? []
  const seen = new Set(present.map((item) => item.assetId))
  const fresh = images.filter((image) => {
    if (seen.has(image.assetId)) return false
    seen.add(image.assetId)
    return true
  })
  if (!fresh.length) return conversation
  return { ...conversation, draftImages: [...present, ...fresh].slice(0, chatLimits.imagesPerMessage) }
}

export function removeDraftImage(conversation: Conversation, assetId: string): Conversation {
  const rest = (conversation.draftImages ?? []).filter((image) => image.assetId !== assetId)
  if (rest.length) return { ...conversation, draftImages: rest }
  const { draftImages: _removed, ...withoutImages } = conversation
  return withoutImages
}

/** 余额不足给「前往充值」，Key 额度上限给「前往调整额度」；Key 失效时点「重新生成」就会换新 Key。 */
export function chatErrorAction(message: string | undefined): 'recharge' | 'keys' | null {
  const quota = matchRelayQuotaFailureMessage(message ?? '')
  if (quota === 'balance') return 'recharge'
  if (quota === 'keyLimit') return 'keys'
  return null
}

export function updateRequest(state: ChatWorkspace, requestId: string, change: (message: ChatMessage) => ChatMessage): ChatWorkspace {
  return { ...state, conversations: state.conversations.map((conversation) => {
    if (!conversation.messages.some((message) => message.requestId === requestId)) return conversation
    return { ...conversation, updatedAt: Date.now(), messages: conversation.messages.map((message) => message.requestId === requestId ? change(message) : message) }
  }) }
}
export function applyStreamEvent(state: ChatWorkspace, event: AiChatStreamEvent): ChatWorkspace {
  return updateRequest(state, event.requestId, (message) => {
    if (message.status !== 'pending' && message.status !== 'streaming') return message
    if (event.type === 'content') return { ...message, status: 'streaming', content: message.content + event.content }
    if (event.type === 'reasoning') return { ...message, status: 'streaming', reasoning: message.reasoning + event.content }
    if (event.type === 'complete') return { ...message, status: 'complete', ...(event.cutOff ? { cutOff: event.cutOff } : {}) }
    if (event.type === 'canceled') return { ...message, status: 'canceled', mayStillComplete: event.mayStillComplete }
    // 停了以后的那一单另有 holdStoppedImageDownload，正在出的回复不会收到它。
    if (event.type === 'image-download-held') return message
    return { ...message, status: 'error', error: chatErrorMessage(event.message, event.code) }
  })
}
export function completeImages(state: ChatWorkspace, requestId: string, assets: AiChatAsset[]): ChatWorkspace {
  return updateRequest(state, requestId, (message) => message.status === 'pending' || message.status === 'streaming' ? { ...message, status: 'complete', assets } : message)
}

/**
 * 「重新下载」（yoyo 2026-12-01 回「重下按钮改」）：出图扣过费、照链接没下下来的那条回复，主进程按请求号留着链接。
 * 这一次打开星芒里哪几条还能点，按请求号记在页面上，不进对话记录：重开星芒以后链接就不在了，只剩原来那行红字。
 * offered：按钮还在不在；note：按钮旁那句说明，没有时说「图片仍可重新下载，不会再次产生扣费」。
 */
export interface ChatImageDownloadRetry { offered: boolean; busy?: boolean; note?: string }

/** 出图失败的那句话是「已生成但下载失败」时主进程留着链接，那条回复下放「重新下载」。 */
export function offersImageDownloadRetry(message: string | undefined): boolean {
  return message === aiImageDownloadMessages.failed
}

/** 点了「重新下载」没成：说明换成哪句、按钮还留不留。 */
export function chatImageDownloadRetryFailure(error: unknown): ChatImageDownloadRetry {
  const message = rawErrorMessage(error)
  if (message === aiImageDownloadMessages.expired || message === aiImageDownloadMessages.accountChanged) return { offered: false, note: message }
  if (message === aiImageDownloadMessages.retryFailed) return { offered: true, note: message }
  // 图下下来了，只是存不进作品库：主进程那句说清了已经暂存、腾出空间会自动存进去，再点也没有东西可下。
  if (/请勿重新生成|先别重新生成/.test(message)) return { offered: false, note: message }
  // 别的原因（存不进去、没登录）照主进程的原话说，按钮留着：腾出空间、登录回来还能再点。
  return { offered: true, note: chatErrorMessage(error) }
}

/** 重新下载成了：那条回复跟当时就下成了一样，红字去掉，图放进去。 */
/** 停止时说过服务端可能仍会完成的那条图片回复：主进程接着收的图要是没下下来，就是它。 */
export function isAwaitingStoppedImage(state: ChatWorkspace, requestId: string): boolean {
  return state.conversations.some((conversation) => conversation.messages.some((message) => message.requestId === requestId
    && message.status === 'canceled' && message.mayStillComplete === true && message.settings?.mode === 'image'))
}

/**
 * 点了停止以后主进程接着收的那张图生成了、扣了费，照链接却没下下来（发版前复查 C4-28）。那条「已停止等待」换成跟当场
 * 没下下来一样的「已生成但下载失败」，下面就有「重新下载」，点了照留着的链接再下一次，不再扣费。
 */
export function holdStoppedImageDownload(state: ChatWorkspace, requestId: string): ChatWorkspace {
  if (!isAwaitingStoppedImage(state, requestId)) return state
  return updateRequest(state, requestId, (message) => {
    const { mayStillComplete: _waiting, ...rest } = message
    return { ...rest, status: 'error', error: aiImageDownloadMessages.failed }
  })
}

export function recoverImages(state: ChatWorkspace, requestId: string, assets: AiChatAsset[]): ChatWorkspace {
  if (!assets.length) return state
  return updateRequest(state, requestId, (message) => {
    if (message.status !== 'error') return message
    const { error: _error, ...rest } = message
    return { ...rest, status: 'complete', assets }
  })
}

export function shouldSendOnEnter(input: { key: string; shiftKey: boolean; isComposing: boolean; keyCode?: number }, composing = false): boolean {
  return input.key === 'Enter' && !input.shiftKey && !input.isComposing && input.keyCode !== 229 && !composing
}
// Excel、WPS 里复制几格表格，剪贴板里除了文字还附一张表格的图。以前一见图就整次拦下当截图贴，
// 文字被吞（0.2.24 深查剪贴板 J3）。有字就照常贴字，只有纯图片（截图）才交给主进程读图。
export function shouldPasteScreenshot(clipboard: { items: Iterable<{ kind: string; type: string }>; getData: (format: string) => string }): boolean {
  if (clipboard.getData('text/plain').trim()) return false
  return [...clipboard.items].some((item) => item.kind === 'file' && item.type.startsWith('image/'))
}

// 空白页的示例，点了只填进输入框。不写代码的客户也要看得出还能干什么（Fable 第二轮 Y1）。
export const chatExamples: readonly string[] = ['帮我把这段话改得更通顺', '把下面的内容翻译成英文', '帮我写一条朋友圈文案，卖的是……', '这个 Excel 公式怎么写：我想……', '帮我写一个批量重命名文件的脚本', '这段报错是什么意思']
/** 带「……」的示例是半句话：填进去时去掉省略号，光标停在末尾，客户接着往下打，不用先删掉它。 */
export function chatExampleDraft(example: string): string { return example.replace(/…+$/, '') }
// 图片生成、视频生成两档各一组（创作界面走查第 4 条「两档例句」），原来那块只占着地方、空着。句子写短是有意的：三档都排两行，切换时下面「进阶创作」那组卡不跳。
export const chatImageExamples: readonly string[] = ['咖啡店新品海报，暖色调', '电商主图：白色运动鞋，纯白背景', '小红书封面：秋日露营', '国风山水插画，手机壁纸', '柴犬穿宇航服，三维卡通风格', '护肤品产品图，柔和自然光']
export const chatVideoExamples: readonly string[] = ['橘猫在窗台伸懒腰，镜头缓慢推近', '咖啡倒入杯中的慢动作特写', '城市夜景延时，车流灯光', '海浪拍打礁石，航拍视角', '一朵花从含苞到盛开', '运动鞋 360 度旋转展示']

// 「常用」里最多存几条、一条最长多少字。一条是一句常说的话或一段固定要求，不是一篇文章。
export const MAX_CHAT_PHRASES = AI_CHAT_PHRASE_LIMITS.count
export const MAX_CHAT_PHRASE_LENGTH = AI_CHAT_PHRASE_LIMITS.length

/** 存一条常用的话：去掉首尾空白，新的放最前面；已经有一样的就挪到最前面，不重复存。满了不再加。 */
export function addChatPhrase(phrases: readonly string[] | undefined, text: string): string[] {
  const phrase = text.trim().slice(0, MAX_CHAT_PHRASE_LENGTH)
  const present = phrases ?? []
  if (!phrase) return [...present]
  const rest = present.filter((item) => item !== phrase)
  if (rest.length >= MAX_CHAT_PHRASES) return [...present]
  return [phrase, ...rest]
}

export function removeChatPhrase(phrases: readonly string[] | undefined, index: number): string[] {
  return (phrases ?? []).filter((_phrase, position) => position !== index)
}

/** 填进输入框：输入框空着就换成这一句；已经写了字就接在下一行，不把写好的冲掉。 */
export function draftWithPhrase(draft: string, phrase: string): string {
  const text = draft.trim() ? `${draft.replace(/\s+$/, '')}\n${phrase}` : phrase
  return text.slice(0, chatLimits.messageLength)
}
