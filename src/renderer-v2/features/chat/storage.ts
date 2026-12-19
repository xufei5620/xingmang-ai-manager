import { currentAccountGroupName } from '../../../../electron/catalog'
import { redactSecretShapes } from '../../../../electron/redaction-patterns'
import { AI_CHAT_LIMITS, AI_CHAT_TEXT_FILE_LIMITS } from '../../../../electron/ai-chat-protocol'
import { aiVideoUnconfirmedSubmissionMessage } from '../../../../electron/ai-video-submission'
import type { AiChatAsset, AiChatHistorySnapshot, AiChatHistoryWrite, AiChatTextFile, ChatConversationExportInput, XingmangApi } from '../../../../electron/ipc-contract'
import { readVideoClip, readVideoRequestId } from '../video-studio/clip'
import { addChatPhrase, autoConversationTitle, createConversation, createId, createWorkspace, defaultChatSettings, MAX_CHAT_PHRASE_LENGTH, MAX_CHAT_PHRASES, type ChatMessage, type ChatSettings, type ChatVideo, type ChatWorkspace, type Conversation } from './state'

// 读不出来时那条红条的前半句；后半句「现在聊的内容不会保存……」在 useChatController 里接上。
// 下面各处 ChatStorageError 的原文是给排查看的，只写进日志，上屏一律说这一句（W24）。
const unreadableHistory = '历史聊天记录暂时无法读取，原文件未作修改'

// localStorage 现在只是旧版本留下的迁移来源，新记录一律写到主进程的文件里。读迁移来源时只读；
// 文件里有了这个账号的记录之后，才把旧副本删掉并记一个「已迁移」标记（forgetLegacyHistory）。
export interface ChatStorage { getItem: (key: string) => string | null; setItem?: (key: string, value: string) => void; removeItem?: (key: string) => void }
// 一个账号在这台电脑上最多存几个对话。主进程 ai-chat-history-store.ts 的 MAX_CHAT_HISTORY_CONVERSATIONS
// 是同一个数（electron 不 import src），两边一起改。
export const MAX_CONVERSATIONS = 200
const HISTORY_VERSION = 3
const ASSET_ID = /^[A-Za-z0-9_-]{43}$/
const FILE_KEY = /^[A-Za-z0-9_-]{1,64}$/
export class ChatStorageError extends Error {}
// 超过上限是唯一一种原文就是说给客户听的：读的时候、存的时候都照这句上屏（W24）。
class ChatHistoryLimitError extends ChatStorageError {}
const limitMessage = `聊天记录超过 ${MAX_CONVERSATIONS} 个，本机无法保存，原有记录未作修改`
// 存满以后点「新建」、在草稿里发第一句时说的。
export const conversationLimitMessage = `最多保存 ${MAX_CONVERSATIONS} 个对话，请先删除不再需要的对话`

export function historyKey(scope: string): string { return `xingmang-ui-v2:chat:${encodeURIComponent(scope)}` }
function migratedKey(scope: string): string { return `xingmang-ui-v2:chat-migrated:${encodeURIComponent(scope)}` }
// Every localStorage key readWorkspace may read for this scope: its own, and for
// the xm realm the two old site aliases and the v1 key (see importLegacyHistory).
export function legacyHistoryKeys(scope: string): string[] {
  const keys = [historyKey(scope)]
  const xm = /^xm-account:([1-9][0-9]*)$/.exec(scope)
  if (xm && Number.isSafeInteger(Number(xm[1]))) keys.push(historyKey(`solov:${xm[1]}`), historyKey(`sub2api:${xm[1]}`), `xingmang-ai-chat:v1:${encodeURIComponent(xm[1])}`)
  return keys
}
function hasMigrated(storage: ChatStorage, scope: string): boolean {
  try { return storage.getItem(migratedKey(scope)) !== null } catch { return false }
}
// Called only once the file store holds a record for this account, so the
// localStorage copies are stale duplicates nothing reads again. Left in place, a
// conversation deleted in the app would survive there verbatim, and a cleared
// history folder would bring it back as a fresh migration. The marker goes first
// so that even a removal that fails can never be read back. Best effort: storage
// may be disabled or full, and the file store is already authoritative.
export function forgetLegacyHistory(storage: ChatStorage, scope: string): void {
  try { storage.setItem?.(migratedKey(scope), '1') } catch { /* The removals below still apply. */ }
  for (const key of legacyHistoryKeys(scope)) {
    try { storage.removeItem?.(key) } catch { /* Keep trying the remaining keys. */ }
  }
}
function object(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null }
function text(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new ChatStorageError('聊天记录包含无法完整读取的文本，原始记录已保留')
  return value
}
const ID_LENGTH_LIMIT = 160
function id(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > ID_LENGTH_LIMIT) throw new ChatStorageError('聊天记录标识无效，原始记录已保留')
  return value
}
function timestamp(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0 }
function readSettings(value: unknown): ChatSettings {
  const settings = object(value)
  if (!settings) {
    if (value !== undefined && value !== null) throw new ChatStorageError('聊天参数格式无效，原始记录已保留')
    return defaultChatSettings()
  }
  // xm 站删了的老分组名换成现在的名字（catalog.ts 的 retiredAccountGroups），老对话打开就能接着聊，不用重选分组。
  const result: ChatSettings = { ...defaultChatSettings(), mode: settings.mode === 'image' || settings.mode === 'video' ? settings.mode : 'text', group: currentAccountGroupName(text(settings.group)), model: text(settings.model), systemPrompt: text(settings.systemPrompt) }
  const parameters = object(settings.parameters)
  for (const key of ['temperature', 'topP', 'maxTokens', 'frequencyPenalty', 'presencePenalty', 'seed'] as const) if (parameters && typeof parameters[key] === 'number' && Number.isFinite(parameters[key])) result.parameters[key] = parameters[key]
  if (typeof settings.size === 'string' && /^(auto|\d{3,4}x\d{3,4})$/.test(settings.size)) result.size = settings.size
  if (settings.quality === 'low' || settings.quality === 'medium' || settings.quality === 'high' || settings.quality === 'auto') result.quality = settings.quality
  if (settings.imageResolution === '1K' || settings.imageResolution === '2K' || settings.imageResolution === '4K') result.imageResolution = settings.imageResolution
  // 「生成视频」的画面和时长：只收页面给得出的那几种；时长跟不跟得上型号，用的时候再按型号挪。
  if (settings.videoAspect === '16:9' || settings.videoAspect === '9:16' || settings.videoAspect === '1:1') result.videoAspect = settings.videoAspect
  if (typeof settings.videoSeconds === 'number' && Number.isInteger(settings.videoSeconds) && settings.videoSeconds >= 1 && settings.videoSeconds <= 15) result.videoSeconds = settings.videoSeconds
  return result
}
function readAsset(value: unknown): AiChatAsset {
  const asset = object(value)
  if (!asset || typeof asset.assetId !== 'string' || !ASSET_ID.test(asset.assetId)) throw new ChatStorageError('聊天图片记录无效，原始记录已保留')
  const mimeType = asset.mimeType === 'image/jpeg' || asset.mimeType === 'image/webp' ? asset.mimeType : 'image/png'
  return { assetId: asset.assetId, localUrl: `xingmang-asset://image/${asset.assetId}`, mimeType, fileName: text(asset.fileName) || '星芒图片.png', ...(timestamp(asset.width) ? { width: timestamp(asset.width) } : {}), ...(timestamp(asset.height) ? { height: timestamp(asset.height) } : {}), ...(asset.revisedPrompt ? { revisedPrompt: text(asset.revisedPrompt) } : {}) }
}
// 带的文件只认这几个字段。字数按单条消息的上限卡（存盘时换掉密钥会让字数变一点，不按 3 万卡死），
// 存档被改大了也不会一条消息带进几十万字。
function readTextFile(value: unknown): AiChatTextFile {
  const file = object(value)
  if (!file || typeof file.name !== 'string' || !file.name || file.name.length > 255 || typeof file.text !== 'string' || file.text.length > AI_CHAT_LIMITS.messageLength) {
    throw new ChatStorageError('聊天消息格式无效，原始记录已保留')
  }
  return { name: file.name, size: timestamp(file.size), text: file.text, truncated: file.truncated === true }
}
function readTextFiles(value: unknown): AiChatTextFile[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > AI_CHAT_TEXT_FILE_LIMITS.filesPerMessage) throw new ChatStorageError('聊天消息格式无效，原始记录已保留')
  return value.map(readTextFile)
}
// 对话里出的视频。读不懂的那一半当没有（同视频工作台读镜头）：这一条只是少了片段，整段对话照样读得出来。
// 片段出来了就不再带请求号；没出来的，请求号留着，结果不明的那句提醒跟着请求号走。
function readVideo(value: unknown): ChatVideo | undefined {
  const video = object(value)
  if (!video) return undefined
  const clip = readVideoClip(video.clip)
  if (clip) return { clip }
  const requestId = readVideoRequestId(video.requestId)
  if (!requestId) return {}
  return { requestId, ...(video.unconfirmed === true ? { unconfirmed: true } : {}), ...(video.unrecorded === true ? { unrecorded: true } : {}) }
}
function readMessage(value: unknown): ChatMessage {
  const message = object(value)
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) throw new ChatStorageError('聊天消息格式无效，原始记录已保留')
  const images = Array.isArray(message.assets) ? message.assets : Array.isArray(message.images) ? message.images : []
  if ((message.assets !== undefined && !Array.isArray(message.assets)) || (message.images !== undefined && !Array.isArray(message.images))) throw new ChatStorageError('聊天图片列表无效，原始记录已保留')
  const assets = images.map(readAsset)
  const files = readTextFiles(message.files)
  const video = message.role === 'assistant' ? readVideo(message.video) : undefined
  // 没等到结果的那一段视频：请求号还记着，就当它还在出，页面打开时拿请求号回主进程接回来（只查不交，不会再扣一次，
  // 同视频工作台）。上一次提交结果不明的接不回来，照「没成功」留着那句提醒，等客户自己点重新生成。
  const waiting = Boolean(video?.requestId) && !video?.unconfirmed
  const status = waiting ? 'pending' : video?.clip ? 'complete' : message.status === 'complete' || message.status === 'error' || message.status === 'canceled' ? message.status : video?.unconfirmed ? 'error' : 'canceled'
  return { id: id(message.id), role: message.role, content: text(message.content), reasoning: text(message.reasoning), status, createdAt: timestamp(message.createdAt), ...(waiting ? { requestId: video?.requestId } : {}), ...(assets.length ? { assets } : {}), ...(files.length ? { files } : {}), ...(video ? { video } : {}), ...(message.settings ? { settings: readSettings(message.settings) } : {}), ...(status === 'error' ? { error: text(message.error) || (video?.unconfirmed ? aiVideoUnconfirmedSubmissionMessage : '上次请求未完成，可以重新生成') } : {}), ...(message.mayStillComplete === true ? { mayStillComplete: true } : {}), ...(status === 'complete' && (message.cutOff === 'length' || message.cutOff === 'filtered') ? { cutOff: message.cutOff } : {}) }
}
function assertUniqueIds(items: { id: string }[]): void {
  if (new Set(items.map((item) => item.id)).size !== items.length) throw new ChatStorageError('聊天记录包含重复标识，原始记录已保留')
}
function readConversation(value: unknown): Conversation {
  const conversation = object(value)
  if (!conversation || !Array.isArray(conversation.messages)) throw new ChatStorageError('聊天对话格式无效，原始记录已保留')
  const messages = conversation.messages.map(readMessage)
  assertUniqueIds(messages)
  if (conversation.draftImages !== undefined && !Array.isArray(conversation.draftImages)) throw new ChatStorageError('聊天图片列表无效，原始记录已保留')
  // 0.2.24 及以前同一张图的两份会一起进输入框、发不出去，存下来的草稿里可能还留着两份，读回来只留第一份（R28-6）。
  const draftImages = (conversation.draftImages ?? []).map(readAsset).filter((image, index, list) => list.findIndex((item) => item.assetId === image.assetId) === index)
  const draftFiles = readTextFiles(conversation.draftFiles)
  return { id: id(conversation.id), title: text(conversation.title) || '新对话', createdAt: timestamp(conversation.createdAt), updatedAt: timestamp(conversation.updatedAt), draft: text(conversation.draft), ...(draftImages.length ? { draftImages } : {}), ...(draftFiles.length ? { draftFiles } : {}), settings: readSettings(conversation.settings), messages, ...(conversation.lengthNoticeDismissed === true ? { lengthNoticeDismissed: true } : {}), ...(conversation.pinned === true ? { pinned: true } : {}), ...(conversation.renamed === true ? { renamed: true } : {}) }
}
function parseWorkspace(raw: string, scope: string): ChatWorkspace {
  const parsed = object(JSON.parse(raw))
  if (!parsed || parsed.version !== 2 || parsed.owner !== scope || !Array.isArray(parsed.conversations)) throw new Error('invalid owner or version')
  if (parsed.conversations.length > MAX_CONVERSATIONS) throw new ChatHistoryLimitError(limitMessage)
  const conversations = parsed.conversations.map(readConversation)
  const draftConversation = parsed.draftConversation === undefined ? createConversation() : readConversation(parsed.draftConversation)
  assertUniqueIds([...conversations, draftConversation])
  const activeId = typeof parsed.activeId === 'string' && conversations.some((item) => item.id === parsed.activeId) ? parsed.activeId : null
  return { version: 2, owner: scope, conversations, activeId, draftConversation }
}

function mergeAliases(candidates: ChatWorkspace[], scope: string): ChatWorkspace {
  const state: ChatWorkspace = { ...candidates[0], owner: scope, conversations: [] }
  const used = new Set([state.draftConversation.id])
  const originals = new Set<string>()
  const append = (conversation: Conversation) => {
    const serialized = JSON.stringify(conversation)
    if (originals.has(serialized)) return
    originals.add(serialized)
    let conversationId = conversation.id
    while (used.has(conversationId)) conversationId = createId()
    used.add(conversationId)
    state.conversations.push({ ...conversation, id: conversationId })
  }
  for (const candidate of candidates) {
    candidate.conversations.forEach(append)
    if (candidate !== candidates[0] && (candidate.draftConversation.draft || candidate.draftConversation.messages.length || candidate.draftConversation.settings.systemPrompt)
      && JSON.stringify(candidate.draftConversation) !== JSON.stringify(state.draftConversation)) append(candidate.draftConversation)
  }
  return state
}
// Reads what earlier versions left in localStorage. It never writes: the
// caller saves the result to the file store, and every source key stays as it
// was, so a failed first save can simply be retried from the same source.
export function readWorkspace(storage: ChatStorage, scope: string): { state: ChatWorkspace; warning?: string; problem?: string; exists: boolean } {
  const empty = () => ({ state: createWorkspace(scope), exists: false })
  try {
    const raw = storage.getItem(historyKey(scope))
    if (raw !== null) return { state: parseWorkspace(raw, scope), exists: true }
    // The old site names both referred to xm. Migrate only into its canonical
    // realm, only when the destination is absent, and validate each source's
    // original owner before assigning the new one. Source records stay intact.
    const xm = /^xm-account:([1-9][0-9]*)$/.exec(scope)
    if (xm && Number.isSafeInteger(Number(xm[1]))) {
      const candidates: ChatWorkspace[] = []
      for (const alias of ['solov', 'sub2api']) {
        const oldScope = `${alias}:${xm[1]}`
        const previous = storage.getItem(historyKey(oldScope))
        if (previous !== null) candidates.push(parseWorkspace(previous, oldScope))
      }
      const modifiedAt = (workspace: ChatWorkspace) => Math.max(workspace.draftConversation.updatedAt, ...workspace.conversations.map((item) => item.updatedAt))
      // Both aliases could have been used over time. Keep the most recent
      // selection, while merging unique conversations and conflicting versions.
      candidates.sort((left, right) => modifiedAt(right) - modifiedAt(left))
      if (candidates[0]) return { state: mergeAliases(candidates, scope), exists: true }
      // Scope is already the authenticated account boundary, also used above
      // for alias ownership. Resolve v1 synchronously before any autosave can
      // establish an empty v2 destination and permanently hide the old history.
      const legacy = importLegacyHistory(storage, scope, Number(xm[1]))
      if (legacy) return { state: legacy, exists: true }
    }
    return empty()
  } catch (error) { return { ...empty(), exists: true, warning: historyWarning(error), problem: historyProblem(error) } }
}

/** 读不出来时上屏的那句：超过上限照原文说，别的一律是 unreadableHistory（W24）。 */
function historyWarning(error: unknown): string {
  return error instanceof ChatHistoryLimitError ? error.message : unreadableHistory
}
/** 读不出来的原文，只进日志。 */
function historyProblem(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error)
}
/** 读不出来的原文写进本机运行日志：只记不报，客户看不到它。 */
export function chatHistoryLogger(bridge: Pick<XingmangApi, 'reportRendererError'>): (detail: string) => void {
  return (detail) => { void bridge.reportRendererError({ message: detail, context: 'chat-history', level: 'warn' }).catch(() => undefined) }
}
/** 有几段对话读不出来、已经挪开时，页面上那句（D40）。 */
export function unreadableConversationsNotice(count: number): string {
  return `有 ${count} 段对话无法读取，已单独保留，其余对话不受影响。`
}
// The history files sit unencrypted in the user profile, and chat text is the one
// surface where a pasted key, an Authorization header or a whole base64 image
// arrives verbatim. Redacting on the way out keeps those out of the record that
// survives the window they were typed in, without touching the copy on screen.
// 只剥凭据与运行时专用负载：普通链接和正文照原样存，本地记录仍然是无损的。
// 刻意不照搬旧渲染层的两条规则：整条抹掉 http(s) 链接，以及把任意超长字母数字块
// 当成编码数据。前者在 v2 没有收益（素材只存 assetId，运行时 URL 早已剥离），
// 后者会把普通长文本也吞掉，与这里「只对真实内容无损」的既有约定冲突。
// 原有的几条规则先照原样跑完，再过一遍日志、诊断、崩溃报告共用的那张认密钥的表
// （redaction-patterns.ts），只是换成聊天自己的字样：以前这里只有自己抄的几条，表后来加的
// Grok、GitHub、JWT、网址里的密码都没跟上。共用表放在最后，只会在原有结果上再多遮：
// 放在前面，它认出的 `sk-…`、`ghp_…` 会连着吞掉紧挨着的 `api_key=` 这类名字，下面
// 「名字 = 值」那条就认不出名字、把值漏存了。
const secretNotSaved = '[密钥未保存]'
const inlineImageData = /data:[^\s,;]+(?:;[^\s,;]+)*;base64,[A-Za-z0-9+/=_-]+/gi
const runtimeBlobUrl = /blob:[^\s)\]}>"']+/gi
// 和共用表那条一样，但要赶在下面几条之前：`?token=` 和「名字 = 值」两条吞到空格为止，
// 碰上 `?token=Bearer 值` 只吞掉 `Bearer` 这个词，后面的值共用表就再也认不出来了。
const bearerValue = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi
// 比共用表那条多收 `.`，后面那截才不会漏。结尾不用 `\b`，否则以 `-` 结尾的密钥会漏掉
// 尾巴（共用表 KEY_TAIL 那段注释说的同一件事）。
const relayKeyWithDots = /\bsk-[A-Za-z0-9._-]{7,}[A-Za-z0-9_-](?![A-Za-z0-9_-])/gi
const secretQueryParameter = /([?&](?:api[_-]?key|token)=)[^&\s]+/gi
// 「名字: 值」「名字 = 值」：名字是这几个词时，值长得像真密钥才不存（见 redactNamedSecretValue）。
// 反引号也算引号：JS 模板字符串拼的请求头要整段拿去判断，不能只看到开头那个词。
// （这里不写那行代码的原样：画布边界门禁会把它当成渲染层自己拼请求头。）
// 引号后面紧跟、没隔空格的那截（`)`、`}`、`]`）算在值里：不带上的话，这次存成 `[密钥未保存])`，
// 下次再存时这一整截又被当成没加引号的值，存两次结果就不一样了。
const namedSecretValue = /((?:api[_-]?key|authorization|token|secret|password)\s*[:=]\s*)(?:Bearer\s+)?((?:"[^"]*"|'[^']*'|`[^`]*`)[^\s,;&]*|[^\s,;&]+)/gi
// 值末尾的右括号、右引号、句号这类收尾符号。
const closingPunctuation = /[)\]}>"'`.,;:]+$/
// 一段标识符，或用点连起来的一串（`req.headers.authorization`、`os.environ`）。
const identifierChain = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/
// 标识符串后面紧跟括号、方括号、尖括号：函数调用、取下标、泛型（`input(`、`os.environ[`、`Optional[str]`）。
const callOrIndex = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)[([<]/
// 变量、模板、占位符的开头：`$TOKEN`、`${TOKEN}`、`$(gh auth token)`、`$env:TOKEN`、`%TOKEN%`、
// `{{ … }}`、`{token}`、`<YOUR_API_KEY>`。`$` 后面必须是字母、`{` 或 `(`，
// `$2b$12$…` 这种 bcrypt 散列不算变量。
const variableReference = /^(?:\$[A-Za-z_{(]|%[A-Za-z_]\w*%|\{\{|\{[A-Za-z_]|<[A-Za-z_])/

// 带数字的常见类型名、编码名：`secret: Uint8Array`、`token: base64` 是代码。
const numberedTypeName = /^(?:u?int(?:8|16|32|64|128)|float(?:16|32|64)|(?:big)?u?int(?:8|16|32|64)(?:clamped)?array|float(?:32|64)array|base(?:32|58|64)|sha(?:1|224|256|384|512)|md5|utf(?:8|16|32)|oauth2|http2|win32|x509)$/i

// 一截标识符像不像随机串，按下划线拆开逐段看，一段像就算：
// - 字母数字混着、又有 5 位以上（`hunter2`、`Summer2024`、`a1b2c3d4…`），上面那些类型名除外；
//   纯数字 6 位以上也算；
// - 大小写混写、12 位以上，拆成驼峰的「词」太碎：平均每个词不到 3 个字母（16 位起不到 3.5、
//   20 位起不到 4）。`yKJxHGpzLz…` 拆出来是 y、K、Jx、H、Gpz…，`getElementById` 是
//   get、Element、By、Id。拿本仓和 TypeScript、React 等依赖里四万个驼峰名字试过，认错的不到 0.2%，
//   都是 `toBeGreaterThanOrEqual` 这种很长的名字（认错了也只是照旧换掉）；
// - 全小写或全大写 24 位以上（真名字这么长一般会用下划线隔开）。
// `OPENAI_API_KEY`、`authorization`、`string`、`v2`、`XMLHttpRequest` 都不算。
// 认不全的是只有字母、一个数字都不带的随机串：16 位的约有 6% 认不出、20 位以上约 4%，
// 实际的密钥这么长几乎都带数字，带了就走第一条。
function randomLookingSegment(segment: string): boolean {
  return segment.split('_').some((part) => {
    if (/\d/.test(part)) return /[A-Za-z]/.test(part) ? part.length >= 5 && !numberedTypeName.test(part) : part.length >= 6
    if (/[a-z]/.test(part) && /[A-Z]/.test(part)) {
      if (part.length < 12) return false
      const humps = part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []
      return part.length / humps.length < (part.length < 16 ? 3 : part.length < 20 ? 3.5 : 4)
    }
    return part.length >= 24
  })
}
function wordIsCode(word: string): boolean {
  // 前面几条已经换成占位字样的地方当一个普通名字看：`getToken([密钥未保存])` 还是函数调用。
  // 只剩占位字样本身的照旧整段换掉，和以前存出来的一样，存两次结果也一样。
  const plain = word.split(secretNotSaved).join('x')
  // 中文提示语、中文文案（`'请输入密码：'`、`password: '密码'`）和单独的符号：
  // 一个英文字母、数字都没有，不会是密钥。
  if (!/[A-Za-z0-9]/.test(plain)) return true
  const core = plain.replace(closingPunctuation, '')
  if (core === 'x' && plain !== word) return false
  if (variableReference.test(core)) return true
  const call = callOrIndex.exec(core)
  if (call) return !call[1].split('.').some(randomLookingSegment)
  return identifierChain.test(core) && !core.split('.').some(randomLookingSegment)
}
// 代码里的 `password: string`、`token = req.headers.authorization`、
// `api_key = os.environ["OPENAI_API_KEY"]`、curl 请求头里的 `Bearer $TOKEN` 原样存；
// 随机串、带符号的密码、十六进制、UUID 这些照旧换掉。引号里有空格的按词逐个看，右引号后面紧跟的那截
// 也算一个词，一个词像密钥就整段换。换掉时留着末尾的收尾符号：`OpenAI(api_key="…")` 存成
// `OpenAI(api_key=[密钥未保存])`。
// 以前不看值、整段一律换掉，重开以后历史里的代码跑不起来（聊天页深查 C3，yoyo 11-09 打字「脱敏放开」）。
function redactNamedSecretValue(match: string, name: string, value: string): string {
  const quote = value[0]
  const close = quote === '"' || quote === "'" || quote === '`' ? value.indexOf(quote, 1) : -1
  const rest = close > 0 ? value.slice(close + 1) : value
  const words = close > 0 ? [...value.slice(1, close).split(/\s+/), rest] : [value]
  if (words.filter(Boolean).every(wordIsCode)) return match
  // 占位字样自己以 `]` 结尾，先换成字母再找收尾符号，免得把它的 `]` 当成收尾。
  const tail = closingPunctuation.exec(rest.split(secretNotSaved).join('x'))?.[0] ?? ''
  return `${name}${secretNotSaved}${tail}`
}

export function redactPersistentChatText(value: string): string {
  // 图片数据和临时链接先整段换掉：base64 里随时可能夹着 `eyJ`、`sk-` 这类片段，
  // 先过密钥规则会把它们切碎，后面就认不出整段了。
  const ownRules = value
    .replace(inlineImageData, '[图片数据未保存]')
    .replace(runtimeBlobUrl, '[本地临时链接未保存]')
    .replace(bearerValue, `$1${secretNotSaved}`)
    .replace(relayKeyWithDots, secretNotSaved)
    .replace(secretQueryParameter, `$1${secretNotSaved}`)
    .replace(namedSecretValue, redactNamedSecretValue)
  return redactSecretShapes(ownRules, secretNotSaved)
}
function persistedSettings(settings: ChatSettings): ChatSettings {
  return { ...settings, systemPrompt: redactPersistentChatText(settings.systemPrompt) }
}
function persistedAsset({ localUrl: _runtimeUrl, ...asset }: AiChatAsset) {
  return { ...asset, ...(asset.revisedPrompt === undefined ? {} : { revisedPrompt: redactPersistentChatText(asset.revisedPrompt) }) }
}
// 文件里的字跟消息正文一样，存盘前把密钥样的东西换掉；发给 AI 的那一次用的是原文。
function persistedTextFile(file: AiChatTextFile): AiChatTextFile {
  return { ...file, name: redactPersistentChatText(file.name), text: redactPersistentChatText(file.text) }
}
function persistedMessage(message: ChatMessage) {
  return {
    ...message,
    // 运行时的请求号不存。视频那条回复的请求号另在 video 里，那一份要存：没等到结果时靠它接回已经付了钱的
    // 那一段（见 state.ts 的 ChatVideo）。
    requestId: undefined,
    content: redactPersistentChatText(message.content),
    reasoning: redactPersistentChatText(message.reasoning),
    ...(message.error === undefined ? {} : { error: redactPersistentChatText(message.error) }),
    ...(message.settings ? { settings: persistedSettings(message.settings) } : {}),
    assets: message.assets?.map(persistedAsset),
    files: message.files?.map(persistedTextFile),
  }
}
function persistedConversation(conversation: Conversation) {
  return { ...conversation, title: redactPersistentChatText(conversation.title), draft: redactPersistentChatText(conversation.draft), draftImages: conversation.draftImages?.map(persistedAsset), draftFiles: conversation.draftFiles?.map(persistedTextFile), settings: persistedSettings(conversation.settings), messages: conversation.messages.map((message) => persistedMessage(message)) }
}

// What the file store holds after the last successful save. Conversations are
// compared by identity: state updates replace only the conversation they
// touch, so a save rewrites just those files instead of the whole history.
// setAside names the files of conversations that could not be read: the next
// save asks the main process to move them into a backup folder instead of
// deleting them, and no other conversation may take their file name meanwhile.
export interface SavedHistory { index: string; keys: ReadonlyMap<string, string>; conversations: ReadonlyMap<string, Conversation>; setAside?: readonly string[] }
// afterFirstSave is set only when the state came from localStorage (or from nothing,
// before any migration): the writer runs it once the first save has succeeded.
// warning = 整份读不出来，这一回不往本机写；unreadable = 只有这几段读不出来、已经挪开，其余照常读写（D40）。
export interface LoadedChatHistory { state: ChatWorkspace; exists: boolean; warning?: string; unreadable?: number; saved: SavedHistory | null; afterFirstSave?: () => void }
// 读的时候只要能读；日志是可选的（设置页「迁移到新电脑」、测试里不一定接）。
export interface ChatHistoryReader { readHistory: (scope: string) => Promise<AiChatHistorySnapshot>; logHistoryProblem?: (detail: string) => void }

export function planHistoryWrite(state: ChatWorkspace, previous: SavedHistory | null): { write: AiChatHistoryWrite; saved: SavedHistory } | null {
  if (state.conversations.length > MAX_CONVERSATIONS) throw new ChatHistoryLimitError(limitMessage)
  const keys = new Map<string, string>()
  // 还没挪走的坏文件占着它的名字：新对话拿了它，主进程就会把新内容写到坏文件头上。
  const used = new Set<string>(previous?.setAside)
  for (const conversation of state.conversations) {
    let key = previous?.keys.get(conversation.id) ?? (FILE_KEY.test(conversation.id) ? conversation.id : createId())
    while (used.has(key)) key = createId()
    used.add(key)
    keys.set(conversation.id, key)
  }
  const put = state.conversations
    .filter((conversation) => previous?.conversations.get(conversation.id) !== conversation || previous.keys.get(conversation.id) !== keys.get(conversation.id))
    .map((conversation) => ({ key: keys.get(conversation.id)!, content: JSON.stringify({ version: HISTORY_VERSION, owner: state.owner, conversation: persistedConversation(conversation) }) }))
  const index = JSON.stringify({ version: HISTORY_VERSION, owner: state.owner, activeId: state.activeId, draftConversation: persistedConversation(state.draftConversation), conversations: state.conversations.map((conversation) => ({ id: conversation.id, key: keys.get(conversation.id) })), ...(state.phrases?.length ? { phrases: state.phrases.map(redactPersistentChatText) } : {}) })
  const setAside = previous?.setAside?.length ? { setAside: [...previous.setAside] } : {}
  if (previous && !put.length && index === previous.index && !previous.setAside?.length) return null
  return {
    write: { scope: state.owner, index, keys: [...keys.values()], put, ...setAside },
    saved: { index, keys, conversations: new Map(state.conversations.map((conversation) => [conversation.id, conversation])) },
  }
}

/** 一段读不出来的对话：kept = 文件还在、下一次保存挪进备份文件夹；false = 文件已经没了，只从索引里拿掉。 */
export interface UnreadableConversation { key: string; reason: string; kept: boolean }

// 索引是一次原子写下的整份，它本身坏了（读不出、归属或版本不对、条目不成样、超过上限）就整份不读，
// 这一回也不写，原文件不动。索引好好的，只有某一段对话的文件坏了、没了，就只跳过那一段，其余照常读写：
// 以前一段坏了整份都读不出来，以后聊的也不存，「重新读取」永远读不出来（0.2.24 深查聊天页 C2）。
export function parseHistorySnapshot(snapshot: AiChatHistorySnapshot, scope: string): { state: ChatWorkspace; saved: SavedHistory; unreadable: UnreadableConversation[] } {
  if (snapshot.index === null) throw new ChatStorageError('聊天记录不存在')
  let parsed: Record<string, unknown> | null
  try { parsed = object(JSON.parse(snapshot.index)) } catch { throw new ChatStorageError('聊天记录索引无法读取，原始记录已保留') }
  if (!parsed || parsed.version !== HISTORY_VERSION || parsed.owner !== scope || !Array.isArray(parsed.conversations)) throw new ChatStorageError('聊天记录归属或版本无效，原始记录已保留')
  if (parsed.conversations.length > MAX_CONVERSATIONS) throw new ChatHistoryLimitError(limitMessage)
  const entries = parsed.conversations.map((value) => {
    const entry = object(value)
    const key = entry?.key
    if (!entry || typeof key !== 'string' || !FILE_KEY.test(key)) throw new ChatStorageError('聊天记录索引无效，原始记录已保留')
    return { id: id(entry.id), key }
  })
  const draftConversation = parsed.draftConversation === undefined ? createConversation() : readConversation(parsed.draftConversation)
  if (new Set(entries.map((entry) => entry.key)).size !== entries.length) throw new ChatStorageError('聊天记录索引无效，原始记录已保留')
  assertUniqueIds([...entries, draftConversation])
  const files = new Map(snapshot.conversations.map((file) => [file.key, file.content]))
  const keys = new Map<string, string>()
  const conversations: Conversation[] = []
  const unreadable: UnreadableConversation[] = []
  for (const entry of entries) {
    const content = files.get(entry.key)
    if (content === undefined) { unreadable.push({ key: entry.key, reason: '聊天记录缺少这段对话的文件', kept: false }); continue }
    try {
      conversations.push(readStoredConversation(content, entry.id, scope))
      keys.set(entry.id, entry.key)
    } catch (error) { unreadable.push({ key: entry.key, reason: historyProblem(error), kept: true }) }
  }
  const activeId = typeof parsed.activeId === 'string' && conversations.some((item) => item.id === parsed.activeId) ? parsed.activeId : null
  const setAside = unreadable.filter((item) => item.kept).map((item) => item.key)
  const phrases = readChatPhrases(parsed.phrases)
  return {
    state: { version: 2, owner: scope, conversations, activeId, draftConversation, ...(phrases.length ? { phrases } : {}) },
    saved: { index: snapshot.index, keys, conversations: new Map(conversations.map((conversation) => [conversation.id, conversation])), ...(setAside.length ? { setAside } : {}) },
    unreadable,
  }
}

// 常用的话坏了不连累聊天记录：不是一串字的那几条丢掉，超过上限的截掉，整份索引照常读。
// 「迁移到新电脑」导进来的也按这一套筛（主进程已经挡过不成样的文件）。
export function readChatPhrases(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '' && item.length <= MAX_CHAT_PHRASE_LENGTH).slice(0, MAX_CHAT_PHRASES)
}

function readStoredConversation(content: string, expectedId: string, scope: string): Conversation {
  let file: Record<string, unknown> | null
  try { file = object(JSON.parse(content)) } catch { throw new ChatStorageError('聊天对话无法读取，原始记录已保留') }
  if (!file || file.version !== HISTORY_VERSION || file.owner !== scope) throw new ChatStorageError('聊天对话归属或版本无效，原始记录已保留')
  const conversation = readConversation(file.conversation)
  if (conversation.id !== expectedId) throw new ChatStorageError('聊天记录索引与对话不一致，原始记录已保留')
  return conversation
}

// The file store wins once it has a record for this account. Before that the
// localStorage record of earlier versions (and its account aliases and the v1
// key) is loaded and becomes the first save, which is the whole migration. The
// source keys are removed only after that save succeeded; a failed save keeps
// them for the next attempt. Once migrated, a missing file store stays empty.
// An import running for this account is waited out first (runHistoryImport).
export async function loadChatHistory(api: ChatHistoryReader, storage: ChatStorage, scope: string): Promise<LoadedChatHistory> {
  await settleHistoryImports(scope)
  return readChatHistory(api, storage, scope)
}

async function readChatHistory(api: ChatHistoryReader, storage: ChatStorage, scope: string): Promise<LoadedChatHistory> {
  function log(detail: string): void {
    try { api.logHistoryProblem?.(detail) } catch { /* Logging must never change what the page shows. */ }
  }
  function unreadable(error: unknown): LoadedChatHistory {
    log(`聊天记录读不出来，这一回不保存：${historyProblem(error)}`)
    return { state: createWorkspace(scope), exists: true, warning: historyWarning(error), saved: null }
  }
  let snapshot: AiChatHistorySnapshot
  try { snapshot = await api.readHistory(scope) } catch (error) { return unreadable(error) }
  if (snapshot.index === null) {
    if (hasMigrated(storage, scope)) return { state: createWorkspace(scope), exists: false, saved: null }
    const { problem, ...legacy } = readWorkspace(storage, scope)
    if (problem) log(`以前存在本机的聊天记录读不出来，这一回不保存：${problem}`)
    return legacy.warning ? { ...legacy, saved: null } : { ...legacy, saved: null, afterFirstSave: () => forgetLegacyHistory(storage, scope) }
  }
  let parsed: ReturnType<typeof parseHistorySnapshot>
  try { parsed = parseHistorySnapshot(snapshot, scope) } catch (error) { return unreadable(error) }
  for (const item of parsed.unreadable) log(item.kept ? `聊天对话 c-${item.key}.json 读不出来，下次保存时挪进备份文件夹：${item.reason}` : `聊天对话 c-${item.key}.json 不见了，已从记录里拿掉`)
  // Also covers earlier versions, which migrated without removing anything.
  forgetLegacyHistory(storage, scope)
  const kept = parsed.unreadable.filter((item) => item.kept).length
  return { state: parsed.state, saved: parsed.saved, exists: true, ...(kept ? { unreadable: kept } : {}) }
}

// Saves still on their way to the file store, from every writer including
// ones whose chat page has just unmounted (its last save runs after unmount).
// Importing waits on these so an older snapshot cannot land on top of it.
const inFlightSaves = new Set<Promise<void>>()
export async function settleHistoryWrites(): Promise<void> {
  while (inFlightSaves.size) await Promise.allSettled([...inFlightSaves])
}

// 自动保存等字停下 autosaveQuietMs 再存；可是回复出字时主进程每 50 毫秒推一段，一直停不下来，以前要等整段说完
// 才存第一次，这时退出或崩了，已经扣了费的回复一个字都不剩（0.2.24 深查聊天页 C1）。所以从头一处没存的改动算起，
// 最多等 autosaveMaxWaitMs 就存一次。
export const autosaveQuietMs = 250
export const autosaveMaxWaitMs = 2_000
/** 从 firstChangeAt（头一处还没存的改动）起，到 now 这次改动之后还要等多久再存。 */
export function autosaveDelay(firstChangeAt: number, now: number): number {
  return Math.max(0, Math.min(autosaveQuietMs, firstChangeAt + autosaveMaxWaitMs - now))
}

// 退出时尽力存一次就回话。导入会把页面卸下，还得核对这一刻手上的内容确实已经存下了。
interface HistoryPage { scope: string; isSaved(): boolean }
interface HistoryFlusher { flush(): Promise<void>; page?: HistoryPage }
const historyFlushers = new Set<HistoryFlusher>()
export function registerHistoryFlusher(flush: () => Promise<void>, page?: HistoryPage): () => void {
  const entry = { flush, page }
  historyFlushers.add(entry)
  return () => { historyFlushers.delete(entry) }
}

function flushHistoryPages(entries: readonly HistoryFlusher[]) {
  // One page throwing synchronously must not keep the others from saving.
  return Promise.allSettled([...entries.map(async (entry) => entry.flush()), ...inFlightSaves])
}
/** 开着的聊天页都马上存一次，连同刚卸下的那页还在路上的最后一次，写完或失败了才交回；不抛错。 */
export async function flushChatHistory(): Promise<void> {
  await flushHistoryPages([...historyFlushers])
}
/**
 * 只等写入，不等页面重读（它在等导入队列）。返回的检查要紧挨着卸页调用：等另一页写完时，
 * 先写完的那一页可能又有改动，或有人换了账号、打开了新的创作页。
 */
export async function prepareHistoryForImport(scope: string): Promise<() => boolean> {
  const entries = [...historyFlushers]
  if (entries.some(({ page }) => page && page.scope !== scope)) return () => false
  const results = await flushHistoryPages(entries)
  return () => results.every((result) => result.status === 'fulfilled')
    && !inFlightSaves.size && historyFlushers.size === entries.length
    && entries.every((entry) => historyFlushers.has(entry) && (!entry.page || entry.page.isSaved()))
}
/**
 * 接住主进程退出前的那一声：存完回话，主进程这才去等写盘。存失败也照样回话，原来的文件没动，
 * 退出不该被它拦住。聊天页开没开都要回，所以挂在 App 上，不挂在聊天页上。
 */
export function answerHistoryFlushRequests(bridge: Pick<XingmangApi, 'onAiChatHistoryFlushRequested' | 'confirmAiChatHistoryFlushed'>): () => void {
  return bridge.onAiChatHistoryFlushRequested(({ requestId }) => {
    void flushChatHistory().then(() => bridge.confirmAiChatHistoryFlushed(requestId)).catch(() => undefined)
  })
}

// Imports still merging into an account's files (R28-2). The main process puts
// a read behind the writes it has already been sent, not behind the one an
// import has yet to send: a chat page opened meanwhile loaded the record the
// import was replacing, and its next autosave deleted the imported
// conversations again. loadChatHistory waits for these instead.
const importsInFlight = new Map<string, Promise<unknown>>()

/**
 * Runs an import into this account's history; loadChatHistory for the account
 * waits until it is done, and imports for one account run one at a time. work
 * starts on a microtask, after it is registered, so a chat page that remounts
 * synchronously inside it already waits.
 */
export function runHistoryImport<T>(scope: string, work: () => Promise<T>): Promise<T> {
  const run = (importsInFlight.get(scope) ?? Promise.resolve()).catch(() => undefined).then(work)
  importsInFlight.set(scope, run)
  void run.catch(() => undefined).then(() => { if (importsInFlight.get(scope) === run) importsInFlight.delete(scope) })
  return run
}

async function settleHistoryImports(scope: string): Promise<void> {
  for (let running = importsInFlight.get(scope); running; running = importsInFlight.get(scope)) await running.catch(() => undefined)
}

// One save runs at a time; a save requested meanwhile only replaces the
// pending snapshot, so bursts of edits collapse into the newest one.
export function createHistoryWriter(api: { writeHistory: (input: AiChatHistoryWrite) => Promise<void> }, saved: SavedHistory | null, afterFirstSave?: () => void) {
  let committed = saved
  let savedState: ChatWorkspace | null = null
  let firstSaved = afterFirstSave
  let pending: ChatWorkspace | null = null
  let running: Promise<void> | null = null
  async function drain(): Promise<void> {
    try {
      while (pending) {
        const state = pending
        pending = null
        const plan = planHistoryWrite(state, committed)
        if (plan) {
          await api.writeHistory(plan.write)
          committed = plan.saved
          const run = firstSaved
          firstSaved = undefined
          run?.()
        }
        savedState = state
      }
    } finally { running = null }
  }
  return {
    isSaved(state: ChatWorkspace): boolean { return !running && !pending && savedState === state },
    save(state: ChatWorkspace): Promise<void> {
      pending = state
      // Start on a microtask so `running` is assigned before drain can clear it.
      if (!running) {
        const started = Promise.resolve().then(drain)
        running = started
        inFlightSaves.add(started)
        void started.catch(() => undefined).then(() => { inFlightSaves.delete(started) })
      }
      return running
    },
  }
}

export function importLegacyHistory(storage: ChatStorage, scope: string, userId: number): ChatWorkspace | null {
  // The v1 key had no site component. It can therefore only be imported for
  // the original xm account realm (including its historical sub2api alias).
  // A same-number account on api.solov must start with an empty workspace;
  // importing by userId alone would cross the realm boundary.
  const legacyOwner = /^(xm-account|solov|sub2api):([1-9][0-9]*)$/.exec(scope)
  if (!legacyOwner || Number(legacyOwner[2]) !== userId) return null
  const raw = storage.getItem(`xingmang-ai-chat:v1:${encodeURIComponent(String(userId))}`)
  if (raw === null) return null
  try {
    const envelope = object(JSON.parse(raw)); const data = object(envelope?.data)
    if (envelope?.version !== 1 || envelope.userId !== String(userId) || !data || !Array.isArray(data.messages)) throw new ChatStorageError('旧版聊天记录格式或归属无效，原始记录已保留')
    const settings = { ...defaultChatSettings(), group: text(data.group), model: text(data.model) }
    const system = data.messages.map(object).filter((item) => item?.role === 'system').map((item) => text(item?.content)).join('\n\n')
    settings.systemPrompt = system
    const messages = data.messages.filter((item) => object(item)?.role !== 'system').map(readMessage)
    assertUniqueIds(messages)
    if (!messages.length && !settings.systemPrompt) return null
    const conversation = { ...createConversation(settings), title: '之前的聊天', messages }
    return { ...createWorkspace(scope), conversations: [conversation], activeId: conversation.id }
  } catch (error) { throw error instanceof ChatStorageError ? error : new ChatStorageError('之前的聊天记录暂时无法读取，原始数据已保留') }
}

// ---- 迁移到新电脑 ----
const transferInvalidMessage = '该文件并非由星芒导出或已损坏，未导入任何内容。'
const imageLeftBehind = '[图片未随记录迁移]'
const videoLeftBehind = '[视频未随记录迁移]'

/**
 * 「迁移到新电脑」的对话带不带作品。withWorks：作品库跟着一起导出、导入（「搬作品改」），作品编号、日期、
 * 文件名都不变，对话里的图片、视频按编号在新电脑的作品库里照样找得到，就原样带上。
 * 缺省 = 不带作品，跟以前一样换成一句说明。
 */
export interface ChatTransferOptions { withWorks?: boolean }

// 不带作品时，图片、视频在新电脑上打不开：去掉，在正文后面接一句说明。
function leaveMediaBehind<T extends { content: string; assets?: unknown[]; video?: ChatVideo }>(message: T) {
  const { assets, video, ...rest } = message
  const notes = [...(assets?.length ? [imageLeftBehind] : []), ...(video?.clip ? [videoLeftBehind] : [])]
  if (!notes.length) return rest
  return { ...rest, content: [...(rest.content ? [rest.content] : []), ...notes].join('\n\n') }
}

function portableMessage(message: ReturnType<typeof persistedMessage>, withWorks: boolean) {
  // 还在等的请求到了新电脑上也不会再回来，不带「可能还会完成」；还在等的那一单视频按请求号只在这台电脑上
  // 查得到，带作品时也只带出好的片段。
  const { requestId: _requestId, mayStillComplete: _pending, ...rest } = message
  if (!withWorks) return leaveMediaBehind(rest)
  const { video, ...kept } = rest
  return video?.clip ? { ...kept, video: { clip: video.clip } } : kept
}

/** 「迁移到新电脑」带走的常用的话：本机记录里存的就是脱敏过的，原样带上。 */
export function exportablePhrases(state: ChatWorkspace): string[] {
  return [...(state.phrases ?? [])]
}

/**
 * 导入常用的话那一步（B29）：added 是这次新加的，existing 是这台电脑上已经有的，skipped 是存满了放不下的。
 * 文件里同一句出现几次只算一次。设置页照这几个数说，不再只导了常用语却说「无需修改」。
 */
export interface PhraseImportCounts { added: number; existing: number; skipped: number }

/**
 * 导进来的常用的话接在这台电脑上原有的后面：本机的顺序不动，一样的不重复，存满了就不再加。
 * phrases 为 null 表示什么都没多。比的是存盘的样子：存的时候夹着的密钥会被遮掉，不这样比，
 * 带密钥的一句每导一次就多存一条。
 */
export function mergeImportedPhrases(present: readonly string[] | undefined, imported: readonly string[]): { phrases: string[] | null } & PhraseImportCounts {
  const list = [...(present ?? [])]
  const seen = new Set<string>()
  const counts: PhraseImportCounts = { added: 0, existing: 0, skipped: 0 }
  for (const original of imported) {
    const phrase = redactPersistentChatText(original)
    if (seen.has(phrase)) continue
    seen.add(phrase)
    if (list.includes(phrase)) counts.existing += 1
    else if (list.length >= MAX_CHAT_PHRASES) counts.skipped += 1
    else {
      list.push(phrase)
      counts.added += 1
    }
  }
  return { phrases: counts.added ? list : null, ...counts }
}

/** 导出给新电脑的对话：和存盘时一样去掉密钥样的文字，再去掉运行时字段；不带作品时图片、视频换成一句说明。 */
export function exportableConversations(state: ChatWorkspace, options: ChatTransferOptions = {}): unknown[] {
  return state.conversations.map((conversation) => {
    // 输入框里加了还没发的图片也只在这台电脑上：带过去是一个空白方块，点发送还会说图片找不到了（设置 X-6）。
    // 打了的字和加的文字文件照带。带作品时也不带：导入那边认不出文件是不是 0.2.24 以前的，一律去掉。
    const { draftImages: _localOnly, ...persisted } = persistedConversation(conversation)
    return { ...persisted, messages: persisted.messages.map((message) => portableMessage(message, options.withWorks === true)) }
  })
}

// 导进来的一条消息：还在等的请求接不回来，停在「已停止」。视频只认出好的片段，请求号、结果不明那些
// 是别的电脑、别的账号的，在这里接不回来。
function importedMessage({ mayStillComplete: _pending, requestId: _requestId, ...message }: ChatMessage, withWorks: boolean): ChatMessage {
  const settled = message.status === 'pending' ? { ...message, status: 'canceled' as const } : message
  if (!withWorks) return leaveMediaBehind(settled)
  const { video, ...rest } = settled
  return video?.clip ? { ...rest, video: { clip: video.clip } } : rest
}

// 文件是用户随便选来的：每个对话都按读本机记录的同一套规则严格校验，有一个不对就
// 整份不导入，不写一半（I5）。
// withWorks = 文件旁边的作品这次会一起导进来：对话里的图片、视频原样留着。作品没跟过来（只拷了那一份文件、
// 「作品」文件夹读不出来）就跟不带作品的导出一样换成那句说明，不留一格打不开的图；以后带着作品再导一次，
// mergeImportedConversations 会把图换回来。
export function parseImportedConversations(values: unknown[], options: ChatTransferOptions = {}): Conversation[] {
  if (values.length > MAX_CONVERSATIONS) throw new ChatStorageError(transferInvalidMessage)
  try {
    // 0.2.24 以前导出的文件里还带着输入框里没发的图片，到这台电脑上打不开，导入时也去掉（设置 X-6）。
    const conversations = values.map(readConversation).map(({ draftImages: _localOnly, ...conversation }) => ({
      ...conversation,
      messages: conversation.messages.map((message) => importedMessage(message, options.withWorks === true)),
    }))
    assertUniqueIds(conversations)
    return conversations
  } catch { throw new ChatStorageError(transferInvalidMessage) }
}

/**
 * 导入对话的结果：added 是导进来的新对话（含两边各聊过、另存的那一份），updated 是这台电脑上已有、
 * 换成了文件里更新那份的对话，skipped 是这台电脑存满 MAX_CONVERSATIONS 个、这次放不下的新对话。
 */
export interface ChatImportResult {
  added: number
  updated: number
  skipped: number
  /** 文件里带了常用的话才有。 */
  phrases?: PhraseImportCounts
}

// 不带作品的导出（0.2.25 以前每一次都是）把图片、视频换成了接在正文后面的那一两句说明。比两边是不是同一条时
// 去掉它：那样导过一次、现在带着作品再导，同一条消息一边是说明、一边是图，不去掉就被当成两边各聊各的，另存一份。
function withoutLeftBehindNotes(content: string): string {
  let rest = content
  for (const note of [videoLeftBehind, imageLeftBehind]) {
    if (rest === note) return ''
    if (rest.endsWith(`\n\n${note}`)) rest = rest.slice(0, -(note.length + 2))
  }
  return rest
}

// 两边比的是说了什么：图片、视频、请求编号不比，两边按同一套规则存过。
function messageFingerprint(message: ChatMessage): string {
  return JSON.stringify([message.id, message.role, message.status, withoutLeftBehindNotes(message.content), message.reasoning, message.error ?? '', (message.files ?? []).map((file) => [file.name, file.text])])
}

// 同一条消息（指纹一样）一边只剩那句说明、另一边带着图片或视频：换成带着的那份，作品跟着导过来了，对话里照常显示。
// target 里已经有图片、视频（含还在等的那一单）的不动。返回 null 表示没有要换的。
function withMediaFrom(target: readonly ChatMessage[], donor: readonly ChatMessage[]): ChatMessage[] | null {
  let changed = false
  const messages = target.map((message, index) => {
    const other = donor[index]
    if (!other || message.assets?.length || message.video || (!other.assets?.length && !other.video?.clip)) return message
    changed = true
    return { ...message, content: other.content, ...(other.assets?.length ? { assets: other.assets } : {}), ...(other.video?.clip ? { video: { clip: other.video.clip } } : {}) }
  })
  return changed ? messages : null
}

type ImportedRelation = 'same' | 'local-newer' | 'file-newer' | 'diverged'

/** 这台电脑上的消息和文件里的消息谁接着谁：一边正好是另一边的开头才算接着聊，中间有一条对不上就是两边各聊各的。 */
function relationOf(local: readonly ChatMessage[], file: readonly ChatMessage[]): ImportedRelation {
  const shared = Math.min(local.length, file.length)
  for (let index = 0; index < shared; index += 1) {
    if (messageFingerprint(local[index]) !== messageFingerprint(file[index])) return 'diverged'
  }
  if (local.length === file.length) return 'same'
  return local.length > file.length ? 'local-newer' : 'file-newer'
}

const importedCopySuffix = '（导入）'

// 另存的那一份用从原编号推出来的固定编号：同一个文件再导一次，落到的还是这一份，不会每导一次多一份；
// 旧电脑又接着聊了，这一份照样能更新。编号太长（正常是 36 位）存不下时才随机起一个。
function importedCopyId(original: string, attempt: number): string {
  const candidate = attempt === 1 ? `${original}-imported` : `${original}-imported-${attempt}`
  return candidate.length <= ID_LENGTH_LIMIT ? candidate : createId()
}

function importedCopy(conversation: Conversation, id: string): Conversation {
  const title = conversation.title.endsWith(importedCopySuffix) ? conversation.title : `${conversation.title}${importedCopySuffix}`
  return { ...conversation, id, title }
}

function hasDraft(conversation: Conversation): boolean {
  return Boolean(conversation.draft.trim() || conversation.draftImages?.length || conversation.draftFiles?.length)
}

// 两次打开的空白页编号和时间不同，图片地址也可能变；同名文件却未必是同一份。
function draftFingerprint(conversation: Conversation): string {
  return JSON.stringify([
    conversation.draft, conversation.settings.systemPrompt,
    (conversation.draftImages ?? []).map((image) => image.assetId),
    (conversation.draftFiles ?? []).map((file) => [file.name, file.size, file.text, file.truncated]),
  ])
}

// 换成文件里接着聊过的那份时，这台电脑上做过、文件里没有的不丢：输入框里打了没发的、自己起的名字、置顶。
function updatedFromFile(local: Conversation, incoming: Conversation): Conversation {
  const { draft, draftImages, draftFiles, pinned: _filePinned, ...rest } = incoming
  const kept = hasDraft(local) ? local : { draft, draftImages, draftFiles }
  return {
    ...rest,
    draft: kept.draft,
    ...(kept.draftImages?.length ? { draftImages: kept.draftImages } : {}),
    ...(kept.draftFiles?.length ? { draftFiles: kept.draftFiles } : {}),
    ...(local.renamed ? { title: local.title, renamed: true } : {}),
    ...(local.pinned ? { pinned: true } : {}),
  }
}

// 消息两边一样、只是旧电脑导出前又在输入框里打了几句没发：这台电脑上的输入框空着就补进来，
// 两边都打了留这台电脑上的。以前消息一样就算「已经有了」，草稿过不来（A09）。图片只在本机，导入时已经去掉。
function draftFromFile(local: Conversation, incoming: Conversation): Conversation | null {
  if (hasDraft(local)) return null
  if (!incoming.draft.trim() && !incoming.draftFiles?.length) return null
  return { ...local, draft: incoming.draft, ...(incoming.draftFiles?.length ? { draftFiles: incoming.draftFiles } : {}) }
}

/**
 * 这台电脑上的对话一个不删（D02：以前合起来超过上限时按修改时间截断，会悄悄删掉本机最老的几个）。
 * 同一个对话（编号相同）：两边一样、或者这台电脑上的更新，不动；文件里那份是接着这台电脑上的往下聊的，
 * 换成文件里的；两边各自又聊过，文件里那份另存一份、标题加「（导入）」，两边的都留着（设置 X-4：
 * 以前同号的一律跳过，先导一次、旧电脑接着聊几天再导，后来聊的一条都过不来）。同一个文件导两次不会多出一份。
 * 新对话还有几个空位就导几个，先导最近改过的，放不下的数进 skipped，删掉一些后再导一次就能补上。
 * 比的时候不看图片、视频换成的那句说明：同一条消息一边是说明、一边带着图，留带着图的那份，算一个「更新」。
 */
export function mergeImportedConversations(state: ChatWorkspace, imported: Conversation[]): { state: ChatWorkspace } & ChatImportResult {
  const present = new Map(state.conversations.map((conversation) => [conversation.id, conversation]))
  // 另存的那份不占文件里别的对话的编号，那些由它们自己那一条处理。
  const fileIds = new Set(imported.map((conversation) => conversation.id))
  const claimed = new Set<string>()
  const replaced = new Map<string, Conversation>()
  const fresh: Conversation[] = []
  for (const conversation of imported) {
    if (conversation.id === state.draftConversation.id) { fresh.push({ ...conversation, id: createId() }); continue }
    let incoming = conversation
    for (let attempt = 1; ; attempt += 1) {
      const local = present.get(incoming.id)
      if (!local) { fresh.push(incoming); claimed.add(incoming.id); break }
      const relation = relationOf(local.messages, incoming.messages)
      if (relation === 'same' || relation === 'local-newer') {
        // 以前不带作品导过一次的，这次带着作品：这台电脑上那几条说明换回图片、视频。
        const restored = withMediaFrom(local.messages, incoming.messages)
        const base = restored ? { ...local, messages: restored } : local
        const next = (relation === 'same' ? draftFromFile(base, incoming) : null) ?? (restored ? base : null)
        if (next) { replaced.set(local.id, next); claimed.add(local.id) }
        break
      }
      if (relation === 'file-newer') {
        // 反过来，这台电脑上带着图、文件里是不带作品导出的那句说明：图留着。
        const kept = withMediaFrom(incoming.messages, local.messages)
        replaced.set(local.id, updatedFromFile(local, kept ? { ...incoming, messages: kept } : incoming)); claimed.add(local.id); break
      }
      let copyId = importedCopyId(conversation.id, attempt)
      while (fileIds.has(copyId) || claimed.has(copyId) || copyId === state.draftConversation.id) copyId = importedCopyId(conversation.id, ++attempt)
      incoming = importedCopy(conversation, copyId)
    }
  }
  const room = Math.max(0, MAX_CONVERSATIONS - state.conversations.length)
  const accepted = [...fresh].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, room)
  const conversations = [...state.conversations.map((conversation) => replaced.get(conversation.id) ?? conversation), ...accepted].sort((left, right) => right.updatedAt - left.updatedAt)
  return { state: { ...state, conversations }, added: accepted.length, updated: replaced.size, skipped: fresh.length - accepted.length }
}

/**
 * 「重新读取」读出了以前的记录：这一回在窗口里聊的对话还没存过，一个不丢地排在读出来的
 * 前面。合起来超过上限时照常存不进去、提示先删掉一些，不替用户删。这一回什么都没动过
 * 就停在上次看的那段，动过就停在正在看的那段；输入框里这一回打了字或加了附件就留这一回的。
 */
export function mergeSessionIntoHistory(loaded: ChatWorkspace, session: ChatWorkspace): ChatWorkspace {
  if (loaded.owner !== session.owner) throw new ChatStorageError('聊天记录归属不一致，原始记录已保留')
  // Ids are random, so a clash is not expected; a duplicate would make the saved record unreadable, though.
  const used = new Set([loaded.draftConversation.id, ...loaded.conversations.map((conversation) => conversation.id)])
  function unused(id: string): string {
    let candidate = id
    while (used.has(candidate)) candidate = createId()
    used.add(candidate)
    return candidate
  }
  const ids = new Map<string, string>()
  const added = session.conversations.map((conversation) => {
    const id = unused(conversation.id)
    ids.set(conversation.id, id)
    return id === conversation.id ? conversation : { ...conversation, id }
  })
  const typed = hasDraft(session.draftConversation)
  // 空白输入框只有一个。两边都写过且内容不同，跟点「新建」一样把旧草稿单独列出来，保留它自己的设置和附件。
  const previous = loaded.draftConversation
  if (typed && hasDraft(previous) && draftFingerprint(previous) !== draftFingerprint(session.draftConversation)) {
    const title = previous.renamed || previous.title !== '新对话' ? previous.title
      : autoConversationTitle(previous.draft.trim() || previous.draftFiles?.[0]?.name || previous.draftImages?.[0]?.fileName || previous.title)
    added.push({ ...previous, title })
  }
  const draftId = typed ? unused(session.draftConversation.id) : ''
  const draftConversation = !typed ? loaded.draftConversation : draftId === session.draftConversation.id ? session.draftConversation : { ...session.draftConversation, id: draftId }
  const activeId = session.activeId ? ids.get(session.activeId) ?? null : typed || added.length ? null : loaded.activeId
  // 读不出来那段时间里存的常用的话也并进去，放在原来那些前面。
  const phrases = [...(session.phrases ?? [])].reverse().reduce((list, phrase) => addChatPhrase(list, phrase), loaded.phrases ?? [])
  return { ...loaded, activeId, conversations: [...added, ...loaded.conversations], draftConversation, ...(phrases.length ? { phrases } : {}) }
}

/**
 * Reads this account's record the same way the chat page does, merges the
 * imported conversations and saves once. The caller runs it inside
 * runHistoryImport, unmounts the chat page and waits on settleHistoryWrites
 * first, so nothing else reads or writes this account's history in between.
 */
export async function importConversationsIntoHistory(
  api: ChatHistoryReader & { writeHistory: (input: AiChatHistoryWrite) => Promise<void> },
  storage: ChatStorage,
  scope: string,
  imported: Conversation[],
  importedPhrases: readonly string[] = [],
  assertCurrent?: () => void,
): Promise<ChatImportResult> {
  // Not loadChatHistory: inside runHistoryImport that would wait on itself.
  const loaded = await readChatHistory(api, storage, scope)
  assertCurrent?.()
  if (loaded.warning) throw new ChatStorageError('本机聊天记录当前无法读取，为避免数据丢失，本次未导入对话')
  const { state: merged, added, updated, skipped } = mergeImportedConversations(loaded.state, imported)
  const { phrases, ...phraseCounts } = mergeImportedPhrases(merged.phrases, importedPhrases)
  const result: ChatImportResult = { added, updated, skipped, ...(importedPhrases.length ? { phrases: phraseCounts } : {}) }
  if (!added && !updated && !phrases) return result
  const state = phrases ? { ...merged, phrases } : merged
  const plan = planHistoryWrite(state, loaded.saved)
  if (plan) await api.writeHistory(plan.write)
  loaded.afterFirstSave?.()
  return result
}

function timeText(value: number): string {
  if (!value) return ''
  const date = new Date(value)
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 「导出这段对话」的纯文本：标题、每条消息谁说的和什么时候，图片只留一句说明。 */
export function conversationPlainText(conversation: Conversation): string {
  // 对话名跟正文一样先打码：自己改的名字、导进来的对话名都可能夹着密钥（Mac 验收 R5）。
  const lines = [redactPersistentChatText(conversation.title) || '新对话', '']
  for (const message of conversation.messages) {
    const who = message.role === 'user' ? '我' : 'AI'
    const when = timeText(message.createdAt)
    lines.push(when ? `${who}（${when}）：` : `${who}：`)
    const content = redactPersistentChatText(message.content)
    if (content) lines.push(content)
    for (const file of message.files ?? []) lines.push(`附件：${redactPersistentChatText(file.name)}`)
    if (message.assets?.length) lines.push(`[${message.assets.length} 张图片，未包含在此文件中]`)
    if (message.video?.clip) lines.push('[1 段视频，未包含在此文件中]')
    if (message.status === 'error' && message.error) lines.push(`[回复失败：${redactPersistentChatText(message.error)}]`)
    lines.push('')
  }
  return lines.join('\n')
}
/** 交给主进程的那两样：保存框里建议的文件名取对话名，跟文件第一行一样打过码。 */
export function conversationExport(conversation: Conversation): ChatConversationExportInput {
  return { title: redactPersistentChatText(conversation.title), text: conversationPlainText(conversation) }
}
