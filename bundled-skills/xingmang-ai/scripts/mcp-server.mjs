#!/usr/bin/env node
// Image MCP server for this skill. The client (Codex, Claude Code, Gemini CLI, Grok)
// starts it outside its command sandbox, so everything that crosses that line is
// narrowed here: the only network peer is the account's own image endpoint, the
// only files read are the skill config and images the user asked to edit, the
// only file written is the finished image (always a new file, in a place this
// script picks, never a path from the caller), and the API key never leaves this
// process except in that one auth header.

import { open, lstat, mkdir, readFile, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const MAX_LINE_BYTES = 256 * 1024
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
const MAX_INPUT_IMAGES = 4
// 上传的参考图单张最多 20MB。读进来准备缩小的原图放宽到 64MB：缩小和上传前的检查在 reference-images.mjs 里。
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_SOURCE_IMAGE_BYTES = 64 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 300_000
const DEFAULT_MODEL = 'gpt-image-2'
const DEFAULT_QUALITY = 'high'
// 画好的原图存成文件：有工作目录就放它下面的这个目录，没有就放系统图片文件夹里的「AI画图」目录。
// 目录名会出现在交给客户的路径里，不带品牌名（测试钉住）。
// 原图不再放进工具结果：它会跟着对话历史每一轮重传（单张中位 3.5MB），新版 Codex 桌面端还会把 1MB 以上的图显示成一大段 JSON。
const OUTPUT_DIRECTORY_NAME = 'outputs'
const PICTURES_FOLDER_NAME = 'AI画图'
const MAX_SAME_NAME_FILES = 99
// 认型号三处同一套（主程序 xingmang-ai-skill.ts、技能脚本 generate.mjs、这里），测试钉住。
// 以前这里只认写死的 5 个，站上换代后主程序写进来的新型号会被悄悄换回 gpt-image-2（#1059）。
// 默认只用 OpenAI 的 gpt-image 系列；Nano Banana 和 Grok 要点名才用，只走图片模型分组的 Key。
const OPENAI_IMAGE_MODEL_PATTERN = /^gpt-image-[a-z0-9][a-z0-9._-]{0,63}$/i
const GEMINI_IMAGE_MODEL_PATTERN = /^(?:(?:gemini-)?nano-banana(?:-[a-z0-9][a-z0-9._-]{0,63})?|gemini-[a-z0-9][a-z0-9._-]{0,63}-image(?:-[a-z0-9][a-z0-9._-]{0,63})?)$/i
const GROK_IMAGE_MODEL_PATTERN = /^grok-imagine-image(?:-[a-z0-9][a-z0-9._-]{0,63})?$/i
// 谷歌的正式型号名在图片模型分组里叫另一个名字（2026-12-10 站上上架 nano-banana-3、nano-banana-2.1）。谷歌型号只用
// 图片模型分组的 Key，发请求前换成站上的名字；不换的话站上回「无可用渠道」。与技能脚本一致，测试钉住。
const IMAGE_GROUP_MODEL_NAMES = new Map([
  ['gemini-nano-banana-3', 'nano-banana-3'],
  ['gemini-nano-banana-2.1', 'nano-banana-2.1'],
  ['gemini-3-pro-image', 'nano-banana-pro'],
])
const SUPPORTED_MODELS_HINT = [
  'OpenAI：gpt-image-2.6-flare、gpt-image-2.5-flare、gpt-image-2、gpt-image-2.6-sunburst、gpt-image-2.5-sunburst（gpt-image- 开头的新型号也行）',
  'Nano Banana：nano-banana-2（即 gemini-3.1-flash-image）、nano-banana-3、nano-banana-2.1、nano-banana-pro（写谷歌的名字 gemini-nano-banana-3、gemini-nano-banana-2.1、gemini-3-pro-image 也行）',
  'Grok：grok-imagine-image、grok-imagine-image-2.0、grok-imagine-image-quality',
  '不填 model 就用登录时按当前账号挑好的那个。',
].join('\n')
const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']
const SIZE_TIERS = { '1K': 1024, '2K': 2048, '4K': 3840 }
// gpt-image-2 系列：宽高都是 16 的倍数，总像素在这两个数之间（4K 16:9 = 3840x2160 正好顶格）。
const GPT_IMAGE_MIN_PIXELS = 655_360
const GPT_IMAGE_MAX_PIXELS = 8_294_400
// gpt-image-2 系列的长宽比最多 3:1，长边最多 3840。
const GPT_IMAGE_MAX_RATIO = 3
const GPT_IMAGE_MAX_SIDE = 3840
// 改图时没写尺寸，清晰度跟第一张原图走：长边取原图的长边，夹在这两个数之间。以前一律按 1024 出，
// 4032x3024 的照片改一次只剩四分之一的像素，接着改也回不来（yoyo 11-27「改图保持原尺寸」）。
// 上限停在 2K：1K、2K 同价，4K 多收钱，要 4K 得写明 size。比 1K 还小的原图照旧按 1K 出。
const EDIT_MIN_LONG_SIDE = 1024
const EDIT_MAX_LONG_SIDE = 2048
// This standalone script cannot import the desktop registry. Trust exact TLS
// origins instead of permitting other services on the same host to receive the
// account's keys. The desktop app rewrites this skill's base URL to the active
// line on every sync, so a retired test entry never needs to stay trusted here.
const ALLOWED_RELAY_ORIGINS = new Set([
  'https://xm.solov.cc',
  'https://xm-direct.solov.cc',
])
// 只有「这个型号现在用不了」才换下一个型号：没有这个型号、这个分组里没有它的渠道、站上还没给它定价。
// 内容审核不通过、参数不对、参考图有问题，换型号结果一样，还要把参考图再传一遍。与生图技能脚本一致，测试钉住。
const MODEL_UNAVAILABLE_CODES = new Set(['model_not_found', 'model_price_error'])
const MODEL_UNAVAILABLE_PATTERN = /model_not_found|无可用渠道|no available channel|no available compatible accounts|倍率或价格未配置|ratio or price not set/i

function isModelUnavailable(status, code, message) {
  return status === 404 || MODEL_UNAVAILABLE_CODES.has(code) || MODEL_UNAVAILABLE_PATTERN.test(typeof message === 'string' ? message : '')
}
// 换一把 Key 等于再发一次，只有确定这一次没交出去才换：Key 不被接受（401、403）、限流（429），503 要写明没有渠道接单
// 或负载已满。503、504 没写明的，那边可能已经在画，再发就是第二张。与生图技能脚本一致，测试钉住。
const REFUSED_BUSY_PATTERN = /上游负载已饱和/
const UNCONFIRMED_MESSAGE = '图片服务没有给出结果，本次可能已扣费。请先在管理工具的用量记录中确认，再决定是否重新生成。'

function canTryAnotherKey(status, code, message) {
  if (status !== 503) return status === 401 || status === 403 || status === 429
  return isModelUnavailable(status, code, message) || REFUSED_BUSY_PATTERN.test(typeof message === 'string' ? message : '')
}

function isUnconfirmed(status, code, message) {
  return (status === 503 || status === 504) && !canTryAnotherKey(status, code, message) && !isModerationRefusal(code, message)
}
// 当前账号不能在 AI 工具里出图：管理工具登录同步时没找到能出图的分组（config.json 里写 unsupported、不写 Key），
// 或者图片服务说这个分组没开出图、这类分组不出图。换 Key、换型号、重新登录都一样，直接说暂不支持。与生图技能脚本一致，测试钉住。
const UNSUPPORTED_ACCOUNT_MESSAGE = '当前账号暂不支持在 AI 工具中生成图片，如需开通请联系客服。'
const IMAGE_NOT_ENABLED_PATTERN = /image generation is not enabled for this group|images api is not supported for this platform/i

function isImageGenerationNotEnabled(message) {
  return IMAGE_NOT_ENABLED_PATTERN.test(typeof message === 'string' ? message : '')
}
// 余额不足：认的是服务端自己写死的错误码和那几句话，和主程序 relay-quota-failure.ts 认的是同一套。两把 Key 是
// 同一个账户，换 Key、换型号都一样没钱，认出来就立刻停。刻意不认光秃秃的 insufficient_quota 和「令牌额度不足」：
// 前一个是上游渠道自己欠费，后一个是这把 Key 设了上限，叫客户充值就说错了。与生图技能脚本一致，测试钉住。
const INSUFFICIENT_BALANCE_STATUSES = new Set([401, 402, 403, 429])
const INSUFFICIENT_BALANCE_PATTERN = /insufficient_user_quota|用户额度不足|预扣费额度失败|订阅额度不足|user quota is not enough|INSUFFICIENT_BALANCE|insufficient account balance/i

function isInsufficientBalance(status, code, message) {
  return INSUFFICIENT_BALANCE_STATUSES.has(status) && INSUFFICIENT_BALANCE_PATTERN.test(`${code} ${message}`)
}

function centsOf(match) {
  return match ? Math.round(Number(match[1]) * 100) : null
}

function moneyText(cents) {
  return `$${(Math.max(0, cents) / 100).toFixed(2)}`
}

/**
 * 余额不足时给 AI 和客户的那句话。金额从服务端的原话里取（「用户剩余额度: ＄0.137692, 需要预扣费额度: ＄0.200000」），
 * 只认带美元符号的：不带符号的数字可能是站上的额度单位，不当钱写出来。取不到就不写金额。
 */
function insufficientBalanceMessage(said) {
  const text = typeof said === 'string' ? said : ''
  const needed = centsOf(/需要预扣费额度[:：]\s*[＄$]\s*(\d+(?:\.\d+)?)/.exec(text))
  const remainingMatch = /剩余额度[:：]\s*[＄$]\s*(-?\d+(?:\.\d+)?)/.exec(text)
  let remaining = centsOf(remainingMatch)
  // 四舍五入后不能写成「需要 $0.20，剩余 $0.20」：差一点不够时剩余按舍去算。
  if (needed !== null && remaining !== null && remaining >= needed) remaining = Math.floor(Number(remainingMatch[1]) * 100)
  const amounts = remaining === null ? '' : needed === null
    ? `（剩余 ${moneyText(remaining)}）`
    : `（需要 ${moneyText(needed)}，剩余 ${moneyText(remaining)}）`
  return `当前账号余额不足，无法生成这张图片${amounts}。请在管理工具中充值后重试。`
}

class ImageError extends Error {
  constructor(message, switchKey = false, modelUnavailable = false) {
    super(message)
    // 换一把 Key 可能就过了。
    this.switchKey = switchKey
    // 这个型号现在用不了：自动挑的默认型号这样失败时，按顺序换下一个再试。
    this.modelUnavailable = modelUnavailable
  }
}

// 宿主取消了这次调用（客户点了停止，优化需求 B4）：正在等的请求立刻断开，不换 Key、不换型号，也不再回这次调用的
// 结果。以前取消通知被直接丢掉，客户点了停止，请求照样跑完、照样扣费。
class CancelledError extends Error {}

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function errorMessage(id, message) {
  writeMessage({ jsonrpc: '2.0', id, error: { code: -32000, message } })
}

function resultMessage(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result })
}

function redactUpstream(text) {
  return String(text || '')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .slice(0, 300)
}

// new-api 拿不到上游的原因时，拿错误类别名充当原因（relaykit/types/error.go 的 ToOpenAIError：
// openai_error、upstream_error、new_api_error 这类），等于什么都没说。与生图技能脚本一致，测试钉住。
const PLACEHOLDER_ERROR_MESSAGE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*_error$/i

function isUnexplainedUpstreamMessage(message) {
  const text = typeof message === 'string' ? message.trim() : ''
  return !text || PLACEHOLDER_ERROR_MESSAGE_PATTERN.test(text)
}

// 没说原因时给 AI 和客户的那句话。Nano Banana、Grok 是点名才用的，建议换回默认的 GPT 图片模型。
function unexplainedFailureMessage(model, family, editing) {
  const action = editing ? '改图' : '出图'
  const next = family === 'openai' ? '可以稍后再试一次。' : '可以换回默认的 GPT 图片模型再试一次。'
  return `${model} 这次没能${action}，图片服务没说原因。${next}`
}

// 图片服务报错时给 AI 和客户的那句话（优化需求 D4）。以前把上游的话原样交出去，客户看到过整段写给 AI 的英文、
// `No available compatible accounts` 这样的内部说法。型号用不了、内容审核不通过各有固定说法；中文原话保留（去掉
// 末尾的请求编号）；没有中文的不交给 AI 转述，按是哪一类换成固定的一句。与生图技能脚本一致，测试钉住。
const MODERATION_PATTERN = /moderation|content[_ ]policy|content[_ ]filter|safety system|safety_violations|sensitive_words|审核|违规|敏感词|安全策略/i
const HAS_CHINESE_PATTERN = /[\u4e00-\u9fff]/
const REQUEST_ID_SUFFIX_PATTERN = /\s*[（(]\s*request id[:：][^)）]*[)）]\s*$/i
const ALREADY_ADVISES_PATTERN = /修改|调整|更换|换一/
const PROMPT_TOO_LONG_PATTERN = /prompt.{0,40}too long|too long.{0,40}prompt|maximum.{0,20}(?:length|characters)/i
const TIMEOUT_MESSAGE = '已等待 5 分钟仍未完成。本次可能已扣费，请先在管理工具的用量记录中确认，再决定是否重新生成。'

function isModerationRefusal(code, message) {
  return MODERATION_PATTERN.test(`${code} ${typeof message === 'string' ? message : ''}`)
}

function describeUpstreamFailure(status, code, message, model, family) {
  const said = redactUpstream(message).replace(REQUEST_ID_SUFFIX_PATTERN, '').trim()
  const chinese = HAS_CHINESE_PATTERN.test(said)
  if (isModelUnavailable(status, code, message)) {
    return family === 'openai' ? `${model} 目前无法使用，请稍后再试。` : `${model} 目前无法使用，可以换回默认的 GPT 图片模型再试一次。`
  }
  if (isModerationRefusal(code, message)) {
    if (!chinese) return '内容审核未通过，可修改描述后重试。'
    // 原话已经说了怎么办的，不再补一句。
    return ALREADY_ADVISES_PATTERN.test(said) ? said : `${said.replace(/[。.！!\s]+$/, '')}。可修改描述后重试。`
  }
  if (chinese) return said
  if (PROMPT_TOO_LONG_PATTERN.test(said)) return '描述过长，请缩短后重试。'
  if (status === 429) return '请求过于频繁，请稍后再试。'
  if (status === 401 || status === 403) return '当前账号的密钥未被接受，请打开管理工具重新登录当前账号后重试。'
  // 4xx 是这次请求本身没被接受，原样再发一次结果一样。
  if (status >= 400 && status < 500) return '图片服务未接受本次请求，图片未生成。请调整描述或参数后重试。'
  return '本次未能生成图片，可以再试一次。'
}

// 换过别的型号也都用不了时，说清原来要用的是哪个、换过哪些，不只报最后试的那一个。与生图技能脚本一致，测试钉住。
function allModelsUnavailableMessage(requested, tried) {
  const others = tried.filter((model) => model !== requested)
  return `${requested} 目前无法使用，改用 ${others.join('、')} 后仍未成功。请稍后再试。`
}

// Nano Banana 没出图时：它自己说了话就照转（那是模型回给用户的话，不是报错）；只给了一个结束原因的，
// 审核类的说审核没过，别的不把 SAFETY、OTHER 这样的代号交给客户。与生图技能脚本一致，测试钉住。
const GEMINI_BLOCKED_REASON_PATTERN = /SAFETY|PROHIBITED|BLOCKLIST|RECITATION|SPII/i

function geminiNoImageMessage(said, reason) {
  if (said) return redactUpstream(`图片服务没有返回图片：${said}`)
  if (GEMINI_BLOCKED_REASON_PATTERN.test(typeof reason === 'string' ? reason : '')) return '内容审核未通过，可修改描述后重试。'
  return '图片服务没有返回图片，可以再试一次。'
}

// 图片服务只回了一条图片链接、最后没能按链接把图取回来时的那句话（优化需求 C3）。与生图技能脚本一致，测试钉住。
const IMAGE_DOWNLOAD_FAILED_MESSAGE = '图片已生成，但下载失败。本次可能已扣费，请先在管理工具的用量记录中确认，请勿立即重新生成。'

function imageLink(payload, family) {
  const url = family === 'gemini' ? undefined : payload?.data?.[0]?.url
  return typeof url === 'string' && url ? url : null
}

// 按链接取图的做法在 image-download.mjs 里，回包里只有链接时才读它。走到这里图已经画好、扣过费：取不回来不换 Key、
// 不换型号、不重画，原因只进日志（链接带着签名，只记域名）。
async function downloadLinkedImage(link) {
  let helper
  try {
    helper = await import('./image-download.mjs')
  } catch {
    process.stderr.write('图片链接的下载功能未能载入，图片没有取回。\n')
    throw new ImageError(IMAGE_DOWNLOAD_FAILED_MESSAGE)
  }
  try {
    return await helper.downloadImageLink(link)
  } catch (error) {
    const failure = error instanceof helper.ImageDownloadFailure ? error : null
    process.stderr.write(`图片链接下载失败（${failure?.host || '链接无效'}，共 ${failure?.attempts ?? 1} 次）：${failure?.message ?? '原因不明'}\n`)
    throw new ImageError(IMAGE_DOWNLOAD_FAILED_MESSAGE)
  }
}

function relayErrorCode(payload) {
  const code = payload?.error?.code ?? payload?.code
  return typeof code === 'string' ? code : ''
}

function modelFamily(model) {
  if (OPENAI_IMAGE_MODEL_PATTERN.test(model)) return 'openai'
  if (GEMINI_IMAGE_MODEL_PATTERN.test(model)) return 'gemini'
  if (GROK_IMAGE_MODEL_PATTERN.test(model)) return 'grok'
  return null
}

/** 谷歌的正式型号名换成图片模型分组里的名字；别的原样返回。 */
function imageGroupModelName(model) {
  return IMAGE_GROUP_MODEL_NAMES.get(model.toLowerCase()) ?? model
}

function unsupportedModelMessage(model) {
  return `不认识图片模型「${model}」。能用的有：\n${SUPPORTED_MODELS_HINT}`
}

// 发给图片服务的请求带上是哪个脚本、管理工具是哪一版（优化需求 E1）：以前 User-Agent 只是 node，服务端分不清请求是
// 画图工具还是命令行脚本发的，客户说「画不出来」时也难确认他那边有没有发出过请求。版本号是管理工具登录同步时写进
// config.json 的，只认数字版本号的写法；老版本写的配置里没有，就写 unknown。不带任何账号信息。与生图技能脚本一致，测试钉住。
const CLIENT_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,5}(?:-[0-9A-Za-z.]{1,32})?$/
const USER_AGENT_PRODUCT = 'xingmang-image-mcp'

function clientVersionOf(parsed) {
  const version = parsed?.clientVersion
  return typeof version === 'string' && CLIENT_VERSION_PATTERN.test(version) ? version : 'unknown'
}

function configPath() {
  const value = process.env.XINGMANG_IMAGE_CONFIG_PATH?.trim()
  if (!value) throw new ImageError('画图工具还没有完成账号同步，请打开管理工具重新登录当前账号')
  return value
}

async function readConfig() {
  const configFile = configPath()
  let parsed
  try {
    const info = await lstat(configFile)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('unsafe config')
    parsed = JSON.parse(await readFile(configFile, 'utf8'))
  } catch {
    throw new ImageError('画图工具读不到账号配置，请打开管理工具重新登录当前账号')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ImageError('画图工具的账号配置已损坏，请打开管理工具重新登录当前账号')
  }
  const baseUrl = typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim() : ''
  let origin
  try {
    const url = new URL(baseUrl)
    const localTest = process.env.XINGMANG_IMAGE_MCP_ALLOW_INSECURE_LOCAL === '1'
      && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
      && (url.protocol === 'http:' || url.protocol === 'https:')
    if ((!ALLOWED_RELAY_ORIGINS.has(url.origin) && !localTest)
      || url.username || url.password || url.search || url.hash) throw new Error('unsafe')
    origin = url.origin
  } catch {
    throw new ImageError('画图工具的服务地址无效，请打开管理工具重新登录当前账号')
  }
  // 与生图技能同一个顺序：先用 Codex Key，被拒再换生图分组 Key。
  const keys = []
  for (const [field, source] of [['codexApiKey', 'codex'], ['apiKey', 'image']]) {
    const value = typeof parsed[field] === 'string' ? parsed[field].trim() : ''
    if (value.startsWith('sk-') && !keys.some((entry) => entry.value === value)) keys.push({ source, value })
  }
  if (keys.length === 0) {
    if (parsed.unsupported === true) throw new ImageError(UNSUPPORTED_ACCOUNT_MESSAGE)
    throw new ImageError('当前账号还没有可以画图的 Key，请打开管理工具登录')
  }
  return { origin, keys, chain: defaultModelChain(parsed), clientVersion: clientVersionOf(parsed) }
}

function configuredModel(value) {
  const model = typeof value === 'string' ? value.trim() : ''
  return modelFamily(model) === 'openai' ? model : ''
}

/**
 * 主程序登录同步时按当前账号实际能用的 OpenAI 图片模型排好顺序：model 是第一个，fallbackModels 是后面的。
 * 没点名时按这个顺序往下退，只退到账号列表里有的；老版本写的配置没有 fallbackModels，照旧退到 gpt-image-2。
 */
function defaultModelChain(parsed) {
  const model = configuredModel(parsed.model)
  if (!model) return [DEFAULT_MODEL]
  const rest = Array.isArray(parsed.fallbackModels)
    ? parsed.fallbackModels.map(configuredModel).filter(Boolean)
    : [DEFAULT_MODEL]
  return [...new Set([model, ...rest])]
}

async function defaultModel() {
  try {
    return (await readConfig()).chain[0]
  } catch {
    return DEFAULT_MODEL
  }
}

// 自报的版本号跟管理工具走，不再写死一个数。
async function serverVersion() {
  try {
    return (await readConfig()).clientVersion
  } catch {
    return 'unknown'
  }
}

function schema(model) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      prompt: { type: 'string', description: '要画什么。用户说得具体就照原意整理，说得笼统再补场景、构图、光线和风格；不添加用户没提的人物、品牌和文字。改图时只写要改的地方，并写明其余保持不变' },
      images: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_INPUT_IMAGES,
        description: '改图时填参考图（PNG、JPEG 或 WebP）的完整路径，可以给多张；画新图时不填。过大的参考图上传前会自动缩小，不用先压缩',
      },
      model: {
        type: 'string',
        default: model,
        description: '一般不填，用登录时按当前账号挑好的 OpenAI 模型。用户点名时可写 gpt-image- 开头的型号、nano-banana-2、nano-banana-3、nano-banana-2.1、nano-banana-pro、grok-imagine-image',
      },
      size: { type: 'string', description: '1K、2K、4K，或 宽x高（如 1536x1024）；gpt-image-2 系列宽高要是 16 的倍数，单边 256 到 4096。4K 多收钱。画新图默认 1K；改图不填就跟第一张原图的清晰度（长边最多 2048，同价）' },
      aspect: { type: 'string', enum: ASPECT_RATIOS, description: '画面比例，配 1K/2K/4K 用；size 已经写了宽高时不用填。画新图默认 1:1；改图不填就跟第一张原图的比例' },
      quality: { type: 'string', enum: ['low', 'medium', 'high', 'auto'], default: DEFAULT_QUALITY },
      background: { type: 'string', enum: ['opaque', 'transparent', 'auto'], default: 'opaque' },
    },
    required: ['prompt'],
  }
}

function toolList(model) {
  return [{
    name: 'generate_image',
    description: '用当前账号画图或改图。用户要画一张图、生成图片，或者修改、编辑一张已有图片时调用；改图时把原图的完整路径放进 images；手里没有原图的文件路径时，先请用户提供图片文件，不要只凭文字重新画一张。图片会保存成文件，结果里给出文件路径和一张预览图。一张图大约需要 1 分钟，调用前先告诉用户；需要多张时同时发起多次调用，不要逐张等待。不要自己写脚本或命令去调图片接口。',
    inputSchema: schema(model),
  }]
}

function textValue(value, fallback, maximum) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) throw new ImageError('图片参数格式错误')
  return value.trim()
}

function parseArguments(argumentsValue) {
  if (!argumentsValue || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    throw new ImageError('图片参数格式错误')
  }
  const prompt = textValue(argumentsValue.prompt, '', 32_000)
  if (!prompt) throw new ImageError('图片描述不能为空')
  // 没点名就留空，等读到配置再用主程序挑好的那个。
  const model = argumentsValue.model === undefined ? undefined : textValue(argumentsValue.model, '', 80)
  if (model !== undefined && !modelFamily(imageGroupModelName(model))) throw new ImageError(unsupportedModelMessage(model))
  const size = textValue(argumentsValue.size, '', 32)
  if (size && size !== 'auto' && !SIZE_TIERS[size.toUpperCase()] && !/^(\d{2,5})x(\d{2,5})$/i.test(size)) {
    throw new ImageError('图片尺寸格式错误：写 1K、2K、4K，或者 宽x高')
  }
  const aspect = textValue(argumentsValue.aspect, '', 8)
  if (aspect && !ASPECT_RATIOS.includes(aspect)) throw new ImageError(`图片比例只能是 ${ASPECT_RATIOS.join('、')}`)
  const quality = textValue(argumentsValue.quality, DEFAULT_QUALITY, 16)
  if (!['low', 'medium', 'high', 'auto'].includes(quality)) throw new ImageError('图片质量参数错误')
  const background = textValue(argumentsValue.background, 'opaque', 16)
  if (!['opaque', 'transparent', 'auto'].includes(background)) throw new ImageError('图片背景参数错误')
  const imagesValue = argumentsValue.images
  if (imagesValue !== undefined
    && (!Array.isArray(imagesValue) || imagesValue.length > MAX_INPUT_IMAGES
      || imagesValue.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.length > 4096 || entry.includes('\0')))) {
    throw new ImageError(`原图最多 ${MAX_INPUT_IMAGES} 张，每张都要写完整路径`)
  }
  const images = (imagesValue ?? []).map((entry) => entry.trim())
  return { prompt, model, size, aspect, quality, background, images }
}

function greatestCommonDivisor(left, right) {
  return right === 0 ? left : greatestCommonDivisor(right, left % right)
}

function ratioText(width, height) {
  const divisor = greatestCommonDivisor(width, height) || 1
  const [left, right] = [width / divisor, height / divisor]
  return left <= 64 && right <= 64 ? `${left}:${right}` : `约 ${(width / height).toFixed(2)}:1`
}

// size 已经写了宽高、又给了 aspect：比例对得上就照 size 画，对不上才报错。宽高凑成 16 的倍数时比例会差一点，容 2%。
function sizeMatchesAspect(width, height, aspect) {
  const [ratioWidth, ratioHeight] = aspect.split(':').map(Number)
  return Math.abs(width * ratioHeight - height * ratioWidth) <= 0.02 * height * ratioWidth
}

// 与 generate.mjs 的 aspectDimensions 同一套换算，测试钉住两边结果一样。
function aspectDimensions(aspect, longSide) {
  const [ratioWidth, ratioHeight] = aspect.split(':').map(Number)
  const unitWidth = 16 * ratioWidth
  const unitHeight = 16 * ratioHeight
  let scale = Math.floor(longSide / Math.max(unitWidth, unitHeight))
  scale = Math.min(scale, Math.floor(Math.sqrt(GPT_IMAGE_MAX_PIXELS / (unitWidth * unitHeight))))
  while (unitWidth * unitHeight * scale * scale < GPT_IMAGE_MIN_PIXELS) scale += 1
  return { width: unitWidth * scale, height: unitHeight * scale }
}

function tierDimensions(tier, aspect) {
  const picked = aspectDimensions(aspect, SIZE_TIERS[tier])
  return `${picked.width}x${picked.height}`
}

function roundToSixteen(value) {
  return Math.max(16, Math.round(value / 16) * 16)
}

/**
 * 原图那种不在比例表里的比例（手机截图约 9:19.5）换成 gpt-image-2 系列能接的宽高：都是 16 的倍数（比例因此会差一点），
 * 长宽比超过 3:1 的按 3:1，总像素不够下限就把长边往上加、超了上限就往下减。与 generate.mjs 的同名函数同一套，测试钉住。
 */
function ratioDimensions(ratio, longSide) {
  const stretch = Math.min(GPT_IMAGE_MAX_RATIO, Math.max(ratio, 1 / ratio))
  function shortSideFor(long) {
    const short = roundToSixteen(long / stretch)
    return long > GPT_IMAGE_MAX_RATIO * short ? short + 16 : short
  }
  let long = roundToSixteen(Math.min(longSide, GPT_IMAGE_MAX_SIDE))
  let short = shortSideFor(long)
  while (long * short < GPT_IMAGE_MIN_PIXELS) {
    long += 16
    short = shortSideFor(long)
  }
  while (long * short > GPT_IMAGE_MAX_PIXELS) {
    long -= 16
    short = shortSideFor(long)
  }
  return ratio >= 1 ? { width: long, height: short } : { width: short, height: long }
}

function editLongSide(original) {
  return Math.min(EDIT_MAX_LONG_SIDE, Math.max(EDIT_MIN_LONG_SIDE, original.width, original.height))
}

// Nano Banana 只收比例表里的比例：取跟原图最接近的那个（按宽高比的倍数差算，竖图不会选到横的）。
function nearestAspect(ratio) {
  let nearest = '1:1'
  let distance = Infinity
  for (const aspect of ASPECT_RATIOS) {
    const [ratioWidth, ratioHeight] = aspect.split(':').map(Number)
    const gap = Math.abs(Math.log(ratio * ratioHeight / ratioWidth))
    if (gap < distance) {
      nearest = aspect
      distance = gap
    }
  }
  return nearest
}

/**
 * OpenAI 要宽x高（或 auto）；Nano Banana 要 imageSize 加比例；Grok 不收尺寸（实测传 aspect_ratio 也照样出 1280x720），
 * 返回 ignored 让结果里说一句。
 *
 * original 是改图时第一张原图看上去的宽高（画新图、读不出宽高时为 null）。改图时没写的跟它走：没写比例就用原图的比例，
 * 没写尺寸就用原图的清晰度（长边 1024～2048）。写了宽高、写了 auto，或者比例和档位都写了的，照写的出。
 */
function resolveImageSize(family, size, aspect, original = null) {
  const tier = SIZE_TIERS[size.toUpperCase()] ? size.toUpperCase() : ''
  const dimensions = /^(\d{2,5})x(\d{2,5})$/i.exec(size)
  if (dimensions && aspect && !sizeMatchesAspect(Number(dimensions[1]), Number(dimensions[2]), aspect)) {
    throw new ImageError(`size 写的 ${dimensions[1]}x${dimensions[2]} 比例是 ${ratioText(Number(dimensions[1]), Number(dimensions[2]))}，aspect 写的是 ${aspect}，两边不一致。请只保留其中一个，或把两边改成同一个比例。`)
  }
  const follow = original && !dimensions && size !== 'auto' && !(tier && aspect) ? original : null
  if (family === 'openai') {
    if (size === 'auto') return { size: 'auto' }
    if (dimensions) return { size: `${dimensions[1]}x${dimensions[2]}` }
    if (!follow) return { size: tierDimensions(tier || '1K', aspect || '1:1') }
    const longSide = tier ? SIZE_TIERS[tier] : editLongSide(follow)
    const picked = aspect ? aspectDimensions(aspect, longSide) : ratioDimensions(follow.width / follow.height, longSide)
    return { size: `${picked.width}x${picked.height}` }
  }
  if (family === 'grok') return { ignored: Boolean((size && size !== 'auto') || aspect) }
  let ratio = ''
  if (dimensions) {
    const width = Number(dimensions[1])
    const height = Number(dimensions[2])
    const divisor = greatestCommonDivisor(width, height) || 1
    ratio = `${width / divisor}:${height / divisor}`
    // 同时给了对得上的 aspect 就用它：1920x1088 这种凑整的宽高自己约不出能用的比例。
    if (!aspect && !ASPECT_RATIOS.includes(ratio)) {
      throw new ImageError(`这个模型按比例出图，${size} 不是能用的比例。改用 size 填 1K、2K、4K，aspect 填 ${ASPECT_RATIOS.join('、')}`)
    }
  }
  const longSide = dimensions ? Math.max(Number(dimensions[1]), Number(dimensions[2])) : follow ? editLongSide(follow) : 0
  const imageSize = tier || (!longSide ? '1K' : longSide <= 1536 ? '1K' : longSide <= 3072 ? '2K' : '4K')
  return { imageSize, aspectRatio: aspect || ratio || (follow ? nearestAspect(follow.width / follow.height) : '1:1') }
}

// 自己写宽x高时本机先查（gpt-image-2 系列）：宽高都是 16 的倍数，单边在 256 到 4096 之间，和管理工具里画图用的是同一条
// （ai-chat-protocol.ts 的型号表）。上限是 2026-11-26 实测的，上游原话「最大支持 4096×4096」；以前只查 16 的倍数，
// 3504x4960 要连同参考图传完才被拒，换型号又传一遍。换上游时要重测。1K、2K、4K 档位换出来的宽高不受影响。
// 与技能脚本 generate.mjs 一致，测试钉住。
const CUSTOM_SIZE_MIN_SIDE = 256
const CUSTOM_SIZE_MAX_SIDE = 4096

/**
 * 离写的宽高最近、能用的那一个：超了上限的等比缩到长边 4096，再把两边凑成 16 的倍数。
 */
function nearestUsableSize(width, height) {
  const scale = Math.min(1, CUSTOM_SIZE_MAX_SIDE / Math.max(width, height, 1))
  function fit(side) {
    return Math.min(CUSTOM_SIZE_MAX_SIDE, Math.max(CUSTOM_SIZE_MIN_SIDE, Math.round(side * scale / 16) * 16))
  }
  return { width: fit(width), height: fit(height) }
}

/**
 * 写的宽高 gpt-image-2 系列收不收：收返回空串，不收返回给 AI 和客户的那句话，里面带上能用的最近尺寸。
 */
function customSizeProblem(width, height) {
  function usable(side) {
    return side >= CUSTOM_SIZE_MIN_SIDE && side <= CUSTOM_SIZE_MAX_SIDE && side % 16 === 0
  }
  if (usable(width) && usable(height)) return ''
  const nearest = nearestUsableSize(width, height)
  return `${width}x${height} 不可用：宽和高均须为 16 的倍数，且在 ${CUSTOM_SIZE_MIN_SIDE} 到 ${CUSTOM_SIZE_MAX_SIDE} 之间。可改用 ${nearest.width}x${nearest.height}。尚未开始生成，未产生扣费。`
}

// 这个尺寸拿这个型号画，本机就能看出不行的原因；没问题返回空串。别的系列的规矩不知道，交给服务端判断。
function sizeProblemFor(size, model) {
  const dimensions = /^(\d{2,5})x(\d{2,5})$/.exec(size ?? '')
  return dimensions && model.startsWith('gpt-image-2') ? customSizeProblem(Number(dimensions[1]), Number(dimensions[2])) : ''
}

function assertSizeFitsModel(size, model) {
  const problem = sizeProblemFor(size, model)
  if (problem) throw new ImageError(problem)
}

// 这个型号现在用不了时换哪些：默认型号按账号列表里有的顺序往下退；点名的 GPT 图片型号（这个账号没有它、站上下线了）
// 也改用默认的那几个，各型号同价，换了在结果里说明。点名 Nano Banana、Grok 的只用它：换成别家，价格和画风都不一样。
function modelsToTry(requested, family, chain, fits) {
  if (requested === chain[0]) return chain
  if (family !== 'openai') return [requested]
  return [requested, ...chain.filter((model) => model !== requested && fits(model))]
}

function imageMimeType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return null
}

// 上游单张最多收约 24MB，本机按 20MB 拦。写明超了多少，客户才知道要缩到多小。只在缩小功能读不到时用：
// 读得到时这一道在 reference-images.mjs 里查（先缩小，缩不了才拦）。与技能脚本 generate.mjs 的同名函数同一句话。
function inputImageTooLarge(name, size) {
  const megabyte = 1024 * 1024
  const over = size - MAX_INPUT_IMAGE_BYTES
  return `参考图「${name}」为 ${(Math.ceil((size / megabyte) * 10) / 10).toFixed(1)}MB，超过单张 20MB 的上限 ${(Math.ceil((over / megabyte) * 10) / 10).toFixed(1)}MB。尚未开始生成，未产生扣费。请将图片缩小或另存为 JPEG 后重试。`
}

/**
 * Only a real image the user pointed at goes out. The content check (not the
 * extension) keeps a prompt-injected "edit ~/.ssh/id_rsa" from uploading an
 * arbitrary file; lstat + fstat on the same descriptor rejects links and swaps.
 */
async function readInputImage(filePath) {
  if (!path.isAbsolute(filePath)) throw new ImageError('原图要写完整路径')
  const failure = `读不到这张原图，或它不是 PNG、JPEG、WebP 图片：${path.basename(filePath)}`
  const tooLarge = `参考图「${path.basename(filePath)}」超过 64MB，无法读取。尚未开始生成，未产生扣费；请将图片缩小后重试。`
  let handle
  try {
    const linkInfo = await lstat(filePath)
    if (!linkInfo.isFile() || linkInfo.isSymbolicLink()) throw new Error('not a file')
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.ino !== linkInfo.ino || info.dev !== linkInfo.dev) throw new Error('changed')
    if (info.size > MAX_SOURCE_IMAGE_BYTES) throw new ImageError(tooLarge)
    const bytes = await handle.readFile()
    if (bytes.length > MAX_SOURCE_IMAGE_BYTES) throw new ImageError(tooLarge)
    const mimeType = imageMimeType(bytes)
    if (!mimeType) throw new Error('not an image')
    return { bytes, mimeType, name: path.basename(filePath) }
  } catch (error) {
    if (error instanceof ImageError) throw error
    throw new ImageError(failure)
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function readLimited(response) {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > MAX_RESPONSE_BYTES) throw new ImageError('图片服务响应过大')
    return Buffer.from(bytes)
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new ImageError('图片服务响应过大')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

function imagesForm(fields, images) {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value))
  const field = images.length === 1 ? 'image' : 'image[]'
  for (const image of images) form.append(field, new Blob([image.bytes], { type: image.mimeType }), image.name)
  return form
}

function requestBody(input, images, apiKey) {
  if (input.family === 'gemini') {
    // Gemini 类型的渠道走 Images API 会回「only imagen models are supported」，只能走原生接口；图放在 inlineData 里回来。
    return {
      pathname: `/v1beta/models/${encodeURIComponent(input.model)}:generateContent`,
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { text: input.prompt },
            ...images.map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.bytes.toString('base64') } })),
          ],
        }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: { aspectRatio: input.resolved.aspectRatio, imageSize: input.resolved.imageSize },
        },
      }),
    }
  }
  const fields = input.family === 'grok'
    ? {
      model: input.model,
      prompt: input.prompt,
      n: 1,
      // xAI 默认回一个很快过期的地址，要 base64 省一次下载。
      response_format: 'b64_json',
    }
    : {
      model: input.model,
      prompt: input.prompt,
      size: input.resolved.size,
      quality: input.quality,
      background: input.background,
      n: 1,
      output_format: 'png',
    }
  const authorization = { Authorization: `Bearer ${apiKey}` }
  if (images.length === 0) {
    return {
      headers: { ...authorization, 'Content-Type': 'application/json' },
      pathname: '/v1/images/generations',
      body: JSON.stringify(fields),
    }
  }
  return { headers: authorization, pathname: '/v1/images/edits', body: imagesForm(fields, images) }
}

function encodedImage(payload, family) {
  if (family === 'gemini') {
    const parts = payload?.candidates?.[0]?.content?.parts
    for (const part of Array.isArray(parts) ? parts : []) {
      const inline = part?.inlineData ?? part?.inline_data
      if (typeof inline?.data === 'string' && inline.data) return inline.data
    }
    const said = (Array.isArray(parts) ? parts : []).map((part) => part?.text).filter((text) => typeof text === 'string').join(' ')
    const reason = payload?.promptFeedback?.blockReason || payload?.candidates?.[0]?.finishReason
    throw new ImageError(geminiNoImageMessage(said, reason))
  }
  return payload?.data?.[0]?.b64_json
}

async function requestImage(relay, apiKey, input, images, helper = null, cancelled = null) {
  if (cancelled?.aborted) throw new CancelledError()
  const request = requestBody(input, images, apiKey)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  // 宿主取消时把连接断开。断开以后图片服务还画不画、扣不扣费由服务端决定，这里能做的是不再等、不再发别的请求。
  function cancel() {
    controller.abort()
  }
  cancelled?.addEventListener('abort', cancel, { once: true })
  // 带参考图的请求另有一道：60 秒还没传完就中断，不让客户等满 300 秒。
  const upload = images.length && helper ? helper.createUploadWatch(() => controller.abort()) : null
  function send() {
    return fetch(`${relay.origin}${request.pathname}`, {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
      headers: { ...request.headers, 'User-Agent': `${USER_AGENT_PRODUCT}/${relay.clientVersion}` },
      body: request.body,
    })
  }
  let response
  let bytes
  try {
    response = await (upload ? upload.run(send) : send())
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined)
      throw new ImageError('图片服务返回了重定向，已拒绝')
    }
    bytes = await readLimited(response)
  } catch (error) {
    if (error instanceof ImageError) throw error
    if (cancelled?.aborted) throw new CancelledError()
    // 传不完同样不换 Key、不换型号：换了还得从头再传一遍。
    if (upload?.stalled()) throw new ImageError(helper.UPLOAD_STALLED_MESSAGE)
    // 超时不换 Key、不换型号，也不叫 AI 调参数再试：图可能已经画好并扣费了。
    if (error?.name === 'AbortError') throw new ImageError(TIMEOUT_MESSAGE)
    // 连不上不换 Key 也不换型号：换了一样连不上。
    throw new ImageError('连不上图片服务，请检查网络后再试')
  } finally {
    clearTimeout(timer)
    upload?.stop()
    cancelled?.removeEventListener('abort', cancel)
  }
  let payload
  try { payload = JSON.parse(bytes.toString('utf8')) } catch { payload = null }
  if (!response.ok) {
    // xAI 这类上游把原因直接写成字符串 error，也算说了原因。
    const message = typeof payload?.error === 'string' ? payload.error : payload?.error?.message || payload?.message
    const code = relayErrorCode(payload)
    if (isInsufficientBalance(response.status, code, message)) {
      process.stderr.write(`画图失败，余额不足（HTTP ${response.status}）\n`)
      // 不换 Key，也不换型号。
      throw new ImageError(insufficientBalanceMessage(message))
    }
    // 这个分组不出图：同样不换 Key、不换型号。
    if (isImageGenerationNotEnabled(message)) {
      process.stderr.write(`画图失败，当前账号的分组不出图（HTTP ${response.status}）\n`)
      throw new ImageError(UNSUPPORTED_ACCOUNT_MESSAGE)
    }
    const switchKey = canTryAnotherKey(response.status, code, message)
    const modelUnavailable = isModelUnavailable(response.status, code, message)
    if (isUnconfirmed(response.status, code, message)) {
      process.stderr.write(`画图没有结果，图片服务回了 HTTP ${response.status}：${typeof message === 'string' && message.trim() ? redactUpstream(message) : '没有内容'}\n`)
      throw new ImageError(UNCONFIRMED_MESSAGE)
    }
    if (typeof message !== 'string' || isUnexplainedUpstreamMessage(message)) {
      // 原话只进日志（MCP 的 stderr 由宿主记进日志，不进对话），AI 和客户看到的是一句人话。
      const said = typeof message === 'string' && message.trim() ? redactUpstream(message) : '没有内容'
      process.stderr.write(`画图失败，图片服务回了 HTTP ${response.status}：${said}\n`)
      throw new ImageError(unexplainedFailureMessage(input.model, input.family, images.length > 0), switchKey, modelUnavailable)
    }
    const described = describeUpstreamFailure(response.status, code, message, input.model, input.family)
    // 换过说法的，原话只进日志。
    if (described !== redactUpstream(message)) {
      process.stderr.write(`画图失败，图片服务回了 HTTP ${response.status}：${redactUpstream(message)}\n`)
    }
    // 内容审核不通过，换 Key 结果一样，还多发一次请求。
    throw new ImageError(described, switchKey && !isModerationRefusal(code, message), modelUnavailable)
  }
  const encoded = encodedImage(payload, input.family)
  // 没有图片数据、只有链接：不带后缀的 gpt-image-2.5、gpt-image-2.6 改图时上游还会这样回。
  const link = typeof encoded === 'string' && encoded ? null : imageLink(payload, input.family)
  if (link) {
    const bytes = await downloadLinkedImage(link)
    return { encoded: bytes.toString('base64'), mimeType: imageMimeType(bytes) ?? 'image/png' }
  }
  if (typeof encoded !== 'string' || !encoded || encoded.length > MAX_RESPONSE_BYTES
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new ImageError('图片服务没有返回有效图片')
  }
  // Nano Banana、Grok 回的是 JPEG，按内容标类型；认不出的照旧当 PNG。
  return { encoded, mimeType: imageMimeType(Buffer.from(encoded.slice(0, 32), 'base64')) ?? 'image/png' }
}

/**
 * 读出图片的宽高（PNG 读 IHDR，JPEG 找 SOF 段，WebP 读画布大小），认不出返回 null。只看文件头，不解码。
 */
function readImageDimensions(bytes) {
  const mimeType = imageMimeType(bytes)
  if (mimeType === 'image/png' && bytes.length >= 24 && bytes.toString('latin1', 12, 16) === 'IHDR') {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  if (mimeType === 'image/jpeg') {
    let offset = 2
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null
      const marker = bytes[offset + 1]
      if (marker === 0xff) {
        offset += 1
        continue
      }
      // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC), carry the frame size.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
      }
      offset += 2 + bytes.readUInt16BE(offset + 2)
    }
    return null
  }
  if (mimeType === 'image/webp' && bytes.length >= 30) {
    const format = bytes.toString('latin1', 12, 16)
    if (format === 'VP8X') return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 }
    if (format === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (format === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    }
  }
  return null
}

/**
 * JPEG 里 Exif 记的拍摄方向（1～8），没有或读不出就是 1。只看 SOS 之前的 APP1 段，不解码。
 */
function jpegOrientation(bytes) {
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return 1
    const marker = bytes[offset + 1]
    if (marker === 0xff) {
      offset += 1
      continue
    }
    // Start of scan or end of image: the metadata segments are all before it.
    if (marker === 0xda || marker === 0xd9) return 1
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.length) return 1
    if (marker === 0xe1 && length >= 16 && bytes.toString('latin1', offset + 4, offset + 10) === 'Exif\0\0') {
      return exifOrientation(bytes.subarray(offset + 10, offset + 2 + length))
    }
    offset += 2 + length
  }
  return 1
}

// TIFF header, then IFD0; tag 0x0112 is the orientation, a SHORT stored in the first two value bytes.
function exifOrientation(tiff) {
  if (tiff.length < 8) return 1
  const order = tiff.toString('latin1', 0, 2)
  if (order !== 'II' && order !== 'MM') return 1
  function short(at) {
    return order === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)
  }
  if (short(2) !== 42) return 1
  const directory = order === 'II' ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
  if (directory + 2 > tiff.length) return 1
  const count = short(directory)
  for (let index = 0; index < count; index += 1) {
    const entry = directory + 2 + index * 12
    if (entry + 12 > tiff.length) return 1
    if (short(entry) === 0x0112) {
      const value = short(entry + 8)
      return value >= 1 && value <= 8 ? value : 1
    }
  }
  return 1
}

/**
 * 原图看上去的宽高：手机竖拍的照片常常横着存（iPhone 是 4032x3024），靠 Exif 方向标记竖着显示，客户看到的是竖图。
 * 方向 5～8 带 90 度旋转，宽高对调。读不出宽高返回 null，改图照旧按默认尺寸出。与 generate.mjs 同一套，测试钉住。
 */
function originalDimensions(bytes) {
  const dimensions = readImageDimensions(bytes)
  if (!dimensions || !(dimensions.width > 0) || !(dimensions.height > 0)) return null
  if (imageMimeType(bytes) === 'image/jpeg' && jpegOrientation(bytes) >= 5) {
    return { width: dimensions.height, height: dimensions.width }
  }
  return dimensions
}

function isInside(child, parent) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function homeDirectory() {
  try {
    const home = os.homedir()
    return home && path.isAbsolute(home) ? home : ''
  } catch {
    return ''
  }
}

/**
 * 当前目录算不算一个「工作目录」。命令行里的 AI 工具在项目目录里启动本工具，图就该放进项目；桌面端启动时的当前目录
 * 却是盘符根、系统目录、软件自己的安装目录或用户主目录，图放进去客户找不到，也不该往那里写。不算时返回空。
 */
function workingDirectory() {
  let cwd
  try {
    cwd = process.cwd()
  } catch {
    return ''
  }
  if (!path.isAbsolute(cwd) || path.parse(cwd).root === cwd) return ''
  const home = homeDirectory()
  if (home && isInside(cwd, home)) {
    // 主目录本身，和它下面放软件数据的目录（.codex、.claude、AppData、Library 这些）。
    const first = path.relative(home, cwd).split(path.sep)[0].toLowerCase()
    if (!first || first.startsWith('.') || first === 'appdata' || first === 'library') return ''
  }
  const env = process.env
  const systemDirectories = process.platform === 'win32'
    ? [env.SystemRoot, env.windir, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramData, env.APPDATA, env.LOCALAPPDATA]
    : ['/Applications', '/System', '/Library', '/usr', '/bin', '/sbin', '/etc', '/dev', '/proc', '/sys', '/boot', '/lib', '/snap']
  if (systemDirectories.some((entry) => entry && path.isAbsolute(entry) && isInside(cwd, entry))) return ''
  return cwd
}

async function isDirectory(directory) {
  try {
    return (await stat(directory)).isDirectory()
  } catch {
    return false
  }
}

async function picturesDirectory(home) {
  const candidates = [path.join(home, 'Pictures')]
  // Windows 开了 OneDrive 备份时「图片」文件夹被挪到 OneDrive 下面，主目录里那个不一定还在。
  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const root = process.env[key]?.trim()
    if (root && path.isAbsolute(root)) candidates.push(path.join(root, 'Pictures'), path.join(root, '图片'))
  }
  candidates.push(path.join(home, '图片'))
  for (const candidate of candidates) {
    if (await isDirectory(candidate)) return candidate
  }
  return candidates[0]
}

// 依次试：工作目录下的 outputs、系统图片文件夹里的目录、系统临时目录。前一个写不进去才用后一个。
async function outputDirectories() {
  const directories = []
  const cwd = workingDirectory()
  if (cwd) directories.push(path.join(cwd, OUTPUT_DIRECTORY_NAME))
  const home = homeDirectory()
  if (home) directories.push(path.join(await picturesDirectory(home), PICTURES_FOLDER_NAME))
  directories.push(path.join(os.tmpdir(), PICTURES_FOLDER_NAME))
  return directories
}

function twoDigits(value) {
  return String(value).padStart(2, '0')
}

// 文件名带时间和型号：20261126-173005-gpt-image-2.6-flare.png。
function outputFileBase(model, now) {
  const day = `${now.getFullYear()}${twoDigits(now.getMonth() + 1)}${twoDigits(now.getDate())}`
  const time = `${twoDigits(now.getHours())}${twoDigits(now.getMinutes())}${twoDigits(now.getSeconds())}`
  return `${day}-${time}-${model.replace(/[^A-Za-z0-9._-]/g, '-')}`
}

async function writeNewFile(directory, base, extension, bytes) {
  for (let attempt = 1; attempt <= MAX_SAME_NAME_FILES; attempt += 1) {
    const filePath = path.join(directory, attempt === 1 ? `${base}${extension}` : `${base}-${attempt}${extension}`)
    let handle
    try {
      // wx: fails when the name is taken, so an existing file is never overwritten and an
      // existing link is never written through. Same second, same model gets -2, -3, ...
      handle = await open(filePath, 'wx')
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
    try {
      await handle.writeFile(bytes)
    } catch (error) {
      await handle.close().catch(() => undefined)
      await unlink(filePath).catch(() => undefined)
      throw error
    }
    await handle.close()
    return filePath
  }
  throw new Error('too many files with the same name')
}

/**
 * 把原图存成文件，返回完整路径；哪里都写不进去返回 null。保存位置只由这里决定，不收调用方给的路径：
 * 本工具在命令沙箱外面运行，收路径就等于给了 AI 一个在沙箱外任意位置写文件的口子。
 */
async function saveOriginal(bytes, model, mimeType) {
  const base = outputFileBase(model, new Date())
  const extension = { 'image/jpeg': '.jpg', 'image/webp': '.webp' }[mimeType] ?? '.png'
  for (const directory of await outputDirectories()) {
    try {
      await mkdir(directory, { recursive: true })
      // 这个名字被一个链接或文件占着就换下一个位置，不顺着链接写到别处去。
      if (!(await lstat(directory)).isDirectory()) continue
      return await writeNewFile(directory, base, extension, bytes)
    } catch (error) {
      process.stderr.write(`图片没能存进 ${directory}：${error?.code ?? '写入失败'}\n`)
    }
  }
  return null
}

// 预览做不出来（模块读不到、图解不开）不算失败：照样给文件路径。
async function buildPreview(bytes, mimeType, dimensions) {
  try {
    const { buildImagePreview } = await import('./image-preview.mjs')
    return await buildImagePreview(bytes, mimeType, dimensions)
  } catch (error) {
    process.stderr.write(`预览图没有做出来：${redactUpstream(error instanceof Error ? error.message : '')}\n`)
    return null
  }
}

/**
 * 画好以后交回去的内容：原图存成文件，结果里只有一张小预览和一段固定的话。那段话是写给 AI 看的：
 * 路径照抄给客户，客户说看不到图时指给他文件在哪，不要重画（重画一次扣一次钱）。
 */
async function finishedContent(image, model, notes) {
  const bytes = Buffer.from(image.encoded, 'base64')
  const dimensions = readImageDimensions(bytes)
  const done = `已用 ${model} 画好${dimensions ? `，${dimensions.width}x${dimensions.height}` : ''}。`
  const filePath = await saveOriginal(bytes, model, image.mimeType)
  if (!filePath) {
    // 图已经画好、钱已经扣了，哪里都存不进去时原图照旧放在结果里，不能丢。
    return [
      { type: 'image', data: image.encoded, mimeType: image.mimeType },
      { type: 'text', text: `${done}图片未能保存成文件，原图在这条结果里。${notes}` },
    ]
  }
  const text = `${done}文件：${filePath}。回复客户时请原样给出这个路径，不要自己拼路径；客户说看不到图时，告诉他文件在哪，不要重新生成。${notes}`
  const preview = await buildPreview(bytes, image.mimeType, dimensions)
  if (!preview) return [{ type: 'text', text: `${text}这张图没有预览。` }]
  return [
    { type: 'image', data: preview.bytes.toString('base64'), mimeType: preview.mimeType },
    { type: 'text', text },
  ]
}

// 参考图的缩小、上传前的检查和上传看护都在 reference-images.mjs 里，带了参考图才读它。读不到（这个文件夹被删过、
// 改过）就照旧原样上传，只留单张 20MB 的上限。
async function loadReferenceHelper() {
  try {
    return await import('./reference-images.mjs')
  } catch {
    process.stderr.write('参考图的缩小功能未能载入，按原图上传。\n')
    return null
  }
}

// 输出是 4K（长边超过 2048）时参考图留到 4096，其余缩到 2048。与技能脚本 generate.mjs 的同名函数同一个意思。
function referenceMaxSide(resolved, helper) {
  const dimensions = /^(\d+)x(\d+)$/.exec(resolved.size ?? '')
  const large = dimensions
    ? Math.max(Number(dimensions[1]), Number(dimensions[2])) > helper.REFERENCE_MAX_SIDE
    : resolved.imageSize === '4K'
  return large ? helper.REFERENCE_MAX_SIDE_4K : helper.REFERENCE_MAX_SIDE
}

/**
 * 读进来的原图换成实际要传的那几份：过大的缩小，缩不了的按上游的限制先查，过不了就不发请求。
 * XINGMANG_IMAGE_KEEP_REFERENCE_SIZE=1 时不缩小、只查限制，验收和排查时用。
 */
async function prepareImages(sources, resolved, helper) {
  if (!helper) {
    for (const image of sources) {
      if (image.bytes.length > MAX_INPUT_IMAGE_BYTES) throw new ImageError(inputImageTooLarge(image.name, image.bytes.length))
    }
    return { images: sources, shrunk: 0 }
  }
  const prepared = await helper.prepareReferenceImages(sources, {
    maxSide: referenceMaxSide(resolved, helper),
    probe: { dimensions: readImageDimensions, orientation: jpegOrientation },
    shrink: process.env.XINGMANG_IMAGE_KEEP_REFERENCE_SIZE !== '1',
  })
  if (prepared.problem) throw new ImageError(prepared.problem)
  return prepared
}

async function generateImage(argumentsValue, cancelled = null) {
  const input = parseArguments(argumentsValue)
  const config = await readConfig()
  const requested = imageGroupModelName(input.model ?? config.chain[0])
  const family = modelFamily(requested)
  // 先读原图：改图时没写的尺寸和比例要跟第一张走（看的是原图，不是缩小以后的那一份）。
  const sources = []
  for (const filePath of input.images) sources.push(await readInputImage(filePath))
  const resolved = resolveImageSize(family, input.size, input.aspect, sources.length ? originalDimensions(sources[0].bytes) : null)
  const models = modelsToTry(requested, family, config.chain, (model) => !sizeProblemFor(resolved.size, model))
  for (const model of models) assertSizeFitsModel(resolved.size, model)
  // Nano Banana 和 Grok 只在图片模型分组里有，Codex Key 一定被拒，不白试。
  const keys = family === 'openai' ? config.keys : config.keys.filter((entry) => entry.source === 'image')
  if (keys.length === 0) {
    throw new ImageError(`${requested} 只能用图片模型分组画图，当前账号还没有这个分组的 Key。请打开管理工具重新登录；账号还没开通图片模型分组的，先开通再登录`)
  }
  // 别的都查完了再动参考图：缩小要花几秒，前面哪一步不行就不白做。
  const helper = sources.length ? await loadReferenceHelper() : null
  const { images, shrunk } = sources.length ? await prepareImages(sources, resolved, helper) : { images: sources, shrunk: 0 }
  let lastError = null
  const tried = []
  for (const model of models) {
    tried.push(model)
    for (let index = 0; index < keys.length; index += 1) {
      try {
        const image = await requestImage(config, keys[index].value, { ...input, model, family, resolved }, images, helper, cancelled)
        const notes = [
          model === requested ? '' : `${requested} 目前无法使用，已改用 ${model}。`,
          resolved.ignored ? 'Grok 不能指定尺寸和比例，这张图按它的默认尺寸生成。' : '',
          shrunk ? helper.REFERENCE_SHRUNK_NOTE : '',
        ]
        return { content: await finishedContent(image, model, notes.join('')) }
      } catch (error) {
        if (error instanceof CancelledError) throw error
        lastError = error
        if (!(error instanceof ImageError) || !error.switchKey) break
      }
    }
    if (!(lastError instanceof ImageError) || !lastError.modelUnavailable) break
  }
  if (lastError instanceof ImageError && lastError.modelUnavailable && tried.length > 1) {
    throw new ImageError(allModelsUnavailableMessage(requested, tried))
  }
  throw lastError ?? new ImageError('画图失败')
}

const PROGRESS_INTERVAL_MS = 10_000

// 宿主给了 progressToken 才报进度：每 10 秒一条「已等待 N 秒」，出图要 1 分钟上下，客户不用对着没有动静的界面等。
function startProgress(token) {
  if (typeof token !== 'string' && typeof token !== 'number') return { stop() {} }
  let seconds = 0
  const timer = setInterval(() => {
    seconds += PROGRESS_INTERVAL_MS / 1000
    writeMessage({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progressToken: token, progress: seconds, message: `已等待 ${seconds} 秒` },
    })
  }, PROGRESS_INTERVAL_MS)
  return { stop() { clearInterval(timer) } }
}

// 正在画的调用，按请求编号记着，取消通知来了好找到它。几次调用同时在画是常事（客户要多张时 AI 一起发）。
const inFlight = new Map()

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return
  if (message.method === 'notifications/cancelled') return void inFlight.get(message.params?.requestId)?.abort()
  if (message.method.startsWith('notifications/')) return
  if (message.method === 'ping') return resultMessage(message.id, {})
  if (message.method === 'initialize') {
    return resultMessage(message.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'xingmang-image', version: await serverVersion() },
    })
  }
  if (message.method === 'tools/list') return resultMessage(message.id, { tools: toolList(await defaultModel()) })
  if (message.method !== 'tools/call') return errorMessage(message.id, '不支持的图片 MCP 方法')
  if (message.params?.name !== 'generate_image') return errorMessage(message.id, '不支持的图片工具')
  const controller = new AbortController()
  inFlight.set(message.id, controller)
  const progress = startProgress(message.params?._meta?.progressToken)
  try {
    return resultMessage(message.id, await generateImage(message.params.arguments, controller.signal))
  } catch (error) {
    // 按 MCP 的约定，被取消的调用不再回结果。
    if (error instanceof CancelledError) return
    return resultMessage(message.id, {
      isError: true,
      content: [{ type: 'text', text: error instanceof Error ? error.message : '画图失败' }],
    })
  } finally {
    progress.stop()
    if (inFlight.get(message.id) === controller) inFlight.delete(message.id)
  }
}

let pending = ''
let discarding = false
process.stdin.on('data', (chunk) => {
  pending += chunk.toString('utf8')
  while (true) {
    const newline = pending.indexOf('\n')
    if (newline < 0) break
    const line = pending.slice(0, newline).trim()
    pending = pending.slice(newline + 1)
    // The tail of an oversized line: drop it and resume at the next message.
    if (discarding) {
      discarding = false
      continue
    }
    if (!line) continue
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      errorMessage(null, '图片 MCP 请求过大')
      continue
    }
    try {
      const message = JSON.parse(line)
      void handle(message).catch(() => errorMessage(message.id ?? null, '图片 MCP 请求失败'))
    } catch {
      errorMessage(null, '图片 MCP 请求格式错误')
    }
  }
  // An unterminated line past the limit is never going to be accepted, so stop
  // buffering it instead of growing without bound.
  if (Buffer.byteLength(pending, 'utf8') > MAX_LINE_BYTES) {
    pending = ''
    discarding = true
    errorMessage(null, '图片 MCP 请求过大')
  }
})
process.stdin.on('end', () => process.exit(0))
