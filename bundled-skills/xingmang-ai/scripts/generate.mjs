#!/usr/bin/env node
// Image generation helper for this skill. Never prints API keys.

import { Buffer } from 'node:buffer'
import diagnosticsChannel from 'node:diagnostics_channel'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_BASE_URL = 'https://xm.solov.cc'
const DEFAULT_MODEL = 'gpt-image-2'
const DEFAULT_QUALITY = 'high'
const DEFAULT_TIMEOUT_MS = 300_000
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
const MAX_INPUT_IMAGES = 4
// 上传的参考图单张最多 20MB。读进来准备缩小的原图放宽到 64MB：缩小和上传前的检查在 reference-images.mjs 里。
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_SOURCE_IMAGE_BYTES = 64 * 1024 * 1024
// 这条命令连不上网络时用这个退出码，和别的失败（1）分开：AI 只在看到它时申请联网后重跑一次。
const NETWORK_EXIT_CODE = 3

// 认型号三处同一套（主程序 xingmang-ai-skill.ts、画图工具 mcp-server.mjs、这里），测试钉住。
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
  '不传 --model 就用登录时按当前账号挑好的那个。',
].join('\n')

const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']
const SIZE_TIERS = { '1K': 1024, '2K': 2048, '4K': 3840 }
// gpt-image-2 系列：宽高都是 16 的倍数，总像素在这两个数之间（4K 16:9 = 3840x2160 正好顶格）。
const GPT_IMAGE_MIN_PIXELS = 655_360
const GPT_IMAGE_MAX_PIXELS = 8_294_400
// gpt-image-2 系列的长宽比最多 3:1，长边最多 3840。
const GPT_IMAGE_MAX_RATIO = 3
const GPT_IMAGE_MAX_SIDE = 3840
// 改图时没写 --size，清晰度跟第一张原图走：长边取原图的长边，夹在这两个数之间（与画图工具 mcp-server.mjs 一致）。
// 上限停在 2K：1K、2K 同价，4K 多收钱，要 4K 得写明 --size 4K。比 1K 还小的原图照旧按 1K 出。
const EDIT_MIN_LONG_SIDE = 1024
const EDIT_MAX_LONG_SIDE = 2048
// 自己写宽x高时本机先查（gpt-image-2 系列）：宽高都是 16 的倍数，单边在 256 到 4096 之间，和管理工具里画图用的是同一条
// （ai-chat-protocol.ts 的型号表）。上限是 2026-11-26 实测的，上游原话「最大支持 4096×4096」；以前只查 16 的倍数，
// 3504x4960 要连同参考图传完才被拒，换型号又传一遍。换上游时要重测。1K、2K、4K 档位换出来的宽高不受影响。
// 与画图工具 mcp-server.mjs 一致，测试钉住。
const CUSTOM_SIZE_MIN_SIDE = 256
const CUSTOM_SIZE_MAX_SIDE = 4096

/**
 * 离写的宽高最近、能用的那一个：超了上限的等比缩到长边 4096，再把两边凑成 16 的倍数。
 */
export function nearestUsableSize(width, height) {
  const scale = Math.min(1, CUSTOM_SIZE_MAX_SIDE / Math.max(width, height, 1))
  function fit(side) {
    return Math.min(CUSTOM_SIZE_MAX_SIDE, Math.max(CUSTOM_SIZE_MIN_SIDE, Math.round(side * scale / 16) * 16))
  }
  return { width: fit(width), height: fit(height) }
}

/**
 * 写的宽高 gpt-image-2 系列收不收：收返回空串，不收返回给 AI 和客户的那句话，里面带上能用的最近尺寸。
 */
export function customSizeProblem(width, height) {
  function usable(side) {
    return side >= CUSTOM_SIZE_MIN_SIDE && side <= CUSTOM_SIZE_MAX_SIDE && side % 16 === 0
  }
  if (usable(width) && usable(height)) return ''
  const nearest = nearestUsableSize(width, height)
  return `${width}x${height} 不可用：宽和高均须为 16 的倍数，且在 ${CUSTOM_SIZE_MIN_SIDE} 到 ${CUSTOM_SIZE_MAX_SIDE} 之间。可改用 ${nearest.width}x${nearest.height}。尚未开始生成，未产生扣费。`
}
const QUALITIES = ['low', 'medium', 'high', 'auto']
const BACKGROUNDS = ['opaque', 'transparent', 'auto']

class GenerateError extends Error {
  constructor(message, switchKey = false, modelUnavailable = false, unexplained = false) {
    super(message)
    // 换一把 Key 可能就过了（401、403、429、503）。
    this.switchKey = switchKey
    // 这个型号现在用不了：自动挑的默认型号这样失败时，按顺序换下一个再试。
    this.modelUnavailable = modelUnavailable
    // 中转回了错误却没说原因：报错时换成一句人话，不把状态码或错误类别名交给 AI 转述。
    this.unexplained = unexplained
  }
}

// new-api 拿不到上游的原因时，拿错误类别名充当原因（relaykit/types/error.go 的 ToOpenAIError：
// openai_error、upstream_error、new_api_error 这类），等于什么都没说。
const PLACEHOLDER_ERROR_MESSAGE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*_error$/i

/**
 * 中转回的原因是不是等于没说：空的，或者只有一个错误类别名。
 */
export function isUnexplainedUpstreamMessage(message) {
  const text = typeof message === 'string' ? message.trim() : ''
  return !text || PLACEHOLDER_ERROR_MESSAGE_PATTERN.test(text)
}

/**
 * 没说原因时给 AI 和客户的那句话。Nano Banana、Grok 是点名才用的，建议换回默认的 GPT 图片模型。
 */
export function unexplainedFailureMessage(model, family, editing) {
  const action = editing ? '改图' : '出图'
  const next = family === 'openai' ? '可以稍后再试一次。' : '可以换回默认的 GPT 图片模型再试一次。'
  return `${model} 这次没能${action}，图片服务没说原因。${next}`
}

// 余额不足：认的是服务端自己写死的错误码和那几句话，和主程序 relay-quota-failure.ts 认的是同一套。两把 Key 是
// 同一个账户，换 Key、换型号都一样没钱，认出来就立刻停。刻意不认光秃秃的 insufficient_quota 和「令牌额度不足」：
// 前一个是上游渠道自己欠费，后一个是这把 Key 设了上限，叫客户充值就说错了。与画图工具一致，测试钉住。
const INSUFFICIENT_BALANCE_STATUSES = new Set([401, 402, 403, 429])
const INSUFFICIENT_BALANCE_PATTERN = /insufficient_user_quota|用户额度不足|预扣费额度失败|订阅额度不足|user quota is not enough|INSUFFICIENT_BALANCE|insufficient account balance/i

export function isInsufficientBalance(status, code, message) {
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
export function insufficientBalanceMessage(said) {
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

// 只有「这个型号现在用不了」才换下一个型号：没有这个型号、这个分组里没有它的渠道、站上还没给它定价。
// 内容审核不通过、参数不对、参考图有问题，换型号结果一样，还要把参考图再传一遍。与画图工具一致，测试钉住。
const MODEL_UNAVAILABLE_CODES = new Set(['model_not_found', 'model_price_error'])
const MODEL_UNAVAILABLE_PATTERN = /model_not_found|无可用渠道|no available channel|no available compatible accounts|倍率或价格未配置|ratio or price not set/i

export function isModelUnavailable(status, code, message) {
  return status === 404 || MODEL_UNAVAILABLE_CODES.has(code) || MODEL_UNAVAILABLE_PATTERN.test(typeof message === 'string' ? message : '')
}

// 换一把 Key 等于再发一次，只有确定这一次没交出去才换：Key 不被接受（401、403）、限流（429），503 要写明没有渠道接单
// 或负载已满。503、504 没写明的，那边可能已经在画，再发就是第二张。与画图工具一致，测试钉住。
const REFUSED_BUSY_PATTERN = /上游负载已饱和/
export const UNCONFIRMED_MESSAGE = '图片服务没有给出结果，本次可能已扣费。请先在管理工具的用量记录中确认，再决定是否重新生成。'

export function canTryAnotherKey(status, code, message) {
  if (status !== 503) return status === 401 || status === 403 || status === 429
  return isModelUnavailable(status, code, message) || REFUSED_BUSY_PATTERN.test(typeof message === 'string' ? message : '')
}

export function isUnconfirmed(status, code, message) {
  return (status === 503 || status === 504) && !canTryAnotherKey(status, code, message) && !isModerationRefusal(code, message)
}

// 当前账号不能在 AI 工具里出图：管理工具登录同步时没找到能出图的分组（config.json 里写 unsupported、不写 Key），
// 或者图片服务说这个分组没开出图、这类分组不出图。换 Key、换型号、重新登录都一样，直接说暂不支持。与画图工具一致，测试钉住。
export const UNSUPPORTED_ACCOUNT_MESSAGE = '当前账号暂不支持在 AI 工具中生成图片，如需开通请联系客服。'
const IMAGE_NOT_ENABLED_PATTERN = /image generation is not enabled for this group|images api is not supported for this platform/i

export function isImageGenerationNotEnabled(message) {
  return IMAGE_NOT_ENABLED_PATTERN.test(typeof message === 'string' ? message : '')
}

// 图片服务报错时给 AI 和客户的那句话（优化需求 D4）。以前把上游的话原样交出去，客户看到过整段写给 AI 的英文、
// `No available compatible accounts` 这样的内部说法。型号用不了、内容审核不通过各有固定说法；中文原话保留（去掉
// 末尾的请求编号）；没有中文的不交给 AI 转述，按是哪一类换成固定的一句。与画图工具一致，测试钉住。
const MODERATION_PATTERN = /moderation|content[_ ]policy|content[_ ]filter|safety system|safety_violations|sensitive_words|审核|违规|敏感词|安全策略/i
const HAS_CHINESE_PATTERN = /[\u4e00-\u9fff]/
const REQUEST_ID_SUFFIX_PATTERN = /\s*[（(]\s*request id[:：][^)）]*[)）]\s*$/i
const ALREADY_ADVISES_PATTERN = /修改|调整|更换|换一/
const PROMPT_TOO_LONG_PATTERN = /prompt.{0,40}too long|too long.{0,40}prompt|maximum.{0,20}(?:length|characters)/i
const TIMEOUT_MESSAGE = '已等待 5 分钟仍未完成。本次可能已扣费，请先在管理工具的用量记录中确认，再决定是否重新生成。'

export function isModerationRefusal(code, message) {
  return MODERATION_PATTERN.test(`${code} ${typeof message === 'string' ? message : ''}`)
}

export function describeUpstreamFailure(status, code, message, model, family) {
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

// 换过别的型号也都用不了时，说清原来要用的是哪个、换过哪些，不只报最后试的那一个。与画图工具一致，测试钉住。
export function allModelsUnavailableMessage(requested, tried) {
  const others = tried.filter((model) => model !== requested)
  return `${requested} 目前无法使用，改用 ${others.join('、')} 后仍未成功。请稍后再试。`
}

// Nano Banana 没出图时：它自己说了话就照转（那是模型回给用户的话，不是报错）；只给了一个结束原因的，
// 审核类的说审核没过，别的不把 SAFETY、OTHER 这样的代号交给客户。与画图工具一致，测试钉住。
const GEMINI_BLOCKED_REASON_PATTERN = /SAFETY|PROHIBITED|BLOCKLIST|RECITATION|SPII/i

export function geminiNoImageMessage(said, reason) {
  if (said) return redactUpstream(`图片服务没有返回图片：${said}`)
  if (GEMINI_BLOCKED_REASON_PATTERN.test(typeof reason === 'string' ? reason : '')) return '内容审核未通过，可修改描述后重试。'
  return '图片服务没有返回图片，可以再试一次。'
}

// 请求一个字节都没发出去就失败了：这条命令连不上网络。AI 在命令沙箱里跑脚本时多半是这种情况，以前只打一句
// 「fetch failed」，AI 看不出原因，接着换各种办法试上几分钟。
class NetworkError extends GenerateError {
  constructor() {
    super(networkFailureMessage(process.env))
  }
}

/**
 * 连不上时给 AI 和客户的那句话。Codex 在禁止联网的沙箱里跑命令时会带上 CODEX_SANDBOX_NETWORK_DISABLED，
 * 有它就把原因说死；没有就两种可能都说，不替客户猜。
 */
export function networkFailureMessage(env) {
  return env?.CODEX_SANDBOX_NETWORK_DISABLED
    ? '无法连接图片服务：这条命令被沙箱禁止联网。请允许这条命令联网后重新运行一次。'
    : '无法连接图片服务：这条命令可能被沙箱禁止联网，也可能是当前网络不通。请允许这条命令联网后重新运行一次；仍然失败请检查网络。'
}

// 请求头发出去过几次。连不上和「发出去了、没等到回复」要分开说：后一种服务端可能已经出图并扣费，不能叫 AI 重跑。
// 这个频道由 Node 自带的 fetch 发布；万一哪个版本没有，计数一直是 0，一律按连不上处理。
let requestHeadersSent = 0
try {
  diagnosticsChannel.subscribe('undici:client:sendHeaders', (message) => {
    // 走代理时先发给代理的 CONNECT 不算：那时图片服务还什么都没收到。
    if (message?.request?.method !== 'CONNECT') requestHeadersSent += 1
  })
} catch {
  // 订阅不上不影响出图。
}

// 不在这里 process.exit：Windows 上 fetch 的连接还在关，直接退出会打出 libuv 的 Assertion 并以 127 退出。
function fail(message) {
  throw new GenerateError(message)
}

function skillRootFromScript() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

export function modelFamily(model) {
  if (OPENAI_IMAGE_MODEL_PATTERN.test(model)) return 'openai'
  if (GEMINI_IMAGE_MODEL_PATTERN.test(model)) return 'gemini'
  if (GROK_IMAGE_MODEL_PATTERN.test(model)) return 'grok'
  return null
}

/** 谷歌的正式型号名换成图片模型分组里的名字；别的原样返回。 */
export function imageGroupModelName(model) {
  return IMAGE_GROUP_MODEL_NAMES.get(model.toLowerCase()) ?? model
}

function unsupportedModelMessage(model) {
  return `不认识图片模型「${model}」。能用的有：\n${SUPPORTED_MODELS_HINT}`
}

function configuredModel(value) {
  const model = typeof value === 'string' ? value.trim() : ''
  return modelFamily(model) === 'openai' ? model : ''
}

// 发给图片服务的请求带上是哪个脚本、管理工具是哪一版（优化需求 E1）：以前 User-Agent 只是 node，服务端分不清请求是
// 画图工具还是命令行脚本发的，客户说「画不出来」时也难确认他那边有没有发出过请求。版本号是管理工具登录同步时写进
// config.json 的，只认数字版本号的写法；老版本写的配置里没有，就写 unknown。不带任何账号信息。与画图工具一致，测试钉住。
const CLIENT_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,5}(?:-[0-9A-Za-z.]{1,32})?$/
const USER_AGENT_PRODUCT = 'xingmang-image-skill'

export function clientVersionOf(parsed) {
  const version = parsed?.clientVersion
  return typeof version === 'string' && CLIENT_VERSION_PATTERN.test(version) ? version : 'unknown'
}

async function readSkillConfig(skillRoot) {
  const filePath = path.join(skillRoot, 'config.json')
  let raw
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    fail('还没有本机配置。请先打开管理工具并登录当前账号，工具会自动检测「图片模型」分组并写入 config.json。')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    fail('config.json 损坏。请在管理工具里重新登录当前账号，让它重写配置。')
  }
  if (!parsed || typeof parsed !== 'object') fail('config.json 格式错误')
  const baseUrl = typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()
    ? parsed.baseUrl.trim()
    : DEFAULT_BASE_URL
  const keys = []
  const codexApiKey = typeof parsed.codexApiKey === 'string' ? parsed.codexApiKey.trim() : ''
  const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : ''
  if (codexApiKey.startsWith('sk-')) keys.push({ source: 'codex', apiKey: codexApiKey })
  if (apiKey.startsWith('sk-') && apiKey !== codexApiKey) keys.push({ source: 'image', apiKey })
  if (keys.length === 0) {
    if (parsed.unsupported === true) fail(UNSUPPORTED_ACCOUNT_MESSAGE)
    fail('config.json 里还没有 API Key。请先在管理工具里登录当前账号，工具会写入 Codex Key，并在可用时补上生图分组 Key。')
  }
  // 主程序登录同步时按当前账号实际能用的 OpenAI 图片模型排好顺序：model 是第一个，fallbackModels 是后面的。
  const model = configuredModel(parsed.model)
  const fallbackModels = Array.isArray(parsed.fallbackModels)
    ? parsed.fallbackModels.map(configuredModel).filter(Boolean)
    : null
  return { keys, baseUrl, model, fallbackModels, clientVersion: clientVersionOf(parsed) }
}

/**
 * 没点名时按这个顺序试。只退到账号列表里有的；老版本写的 config.json 没有 fallbackModels，照旧退到 gpt-image-2。
 */
export function defaultModelChain(config) {
  if (!config.model) return [DEFAULT_MODEL]
  return [...new Set([config.model, ...(config.fallbackModels ?? [DEFAULT_MODEL])])]
}

function parseArgs(argv) {
  const options = {
    prompt: '',
    out: '',
    // 没点名就留空，读到配置后用主程序挑好的那个。
    model: '',
    size: '',
    aspect: '',
    quality: DEFAULT_QUALITY,
    background: '',
    edit: false,
    images: [],
    help: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    const next = argv[index + 1]
    if (token === '--prompt' && next) {
      options.prompt = next
      index += 1
    } else if (token === '--out' && next) {
      options.out = next
      index += 1
    } else if (token === '--model' && next) {
      options.model = next.trim()
      index += 1
    } else if (token === '--size' && next) {
      options.size = next.trim()
      index += 1
    } else if (token === '--aspect' && next) {
      options.aspect = next.trim()
      index += 1
    } else if (token === '--quality' && next) {
      options.quality = next.trim()
      index += 1
    } else if (token === '--background' && next) {
      options.background = next.trim()
      index += 1
    } else if (token === '--image' && next) {
      options.images.push(next)
      index += 1
    } else if (token === '--edit') {
      options.edit = true
    } else if (token === '--help' || token === '-h') {
      options.help = true
    } else {
      fail(`未知参数：${token}`)
    }
  }

  return options
}

function printUsage() {
  process.stdout.write([
    '用法：node generate.mjs --prompt "描述" --out ./out.png [选项]',
    '',
    '选项：',
    '  --model       默认用登录时按当前账号挑好的 OpenAI 图片模型；也可以点名 Nano Banana、Grok（只走图片模型分组）',
    '  --size        1K|2K|4K，或 宽x高（gpt-image-2 系列宽高须为 16 的倍数，单边 256 到 4096）。画新图默认 1K；改图不传就跟第一张原图的清晰度（长边最多 2048）',
    '  --aspect      16:9|9:16|1:1|4:3|3:4|3:2|2:3，配 1K/2K/4K 用；--size 已经写了宽高时不用传。画新图默认 1:1；改图不传就跟第一张原图的比例',
    `  --quality     low|medium|high|auto，仅 gpt-image，默认 ${DEFAULT_QUALITY}`,
    '  --background  opaque|transparent|auto，仅 gpt-image；要透明底传 transparent',
    '  --image       参考图路径，改图用；可以给多张（最多 4 张）',
    '  --edit        图生图，可省略：给了 --image 就是改图',
    '',
    'Key 从本技能目录的 config.json 读取，登录后自动写入。',
    '先用软件签发的 Codex Key，失败再改用生图分组 Key。',
    '不要把 Key 打进日志。',
    '',
    `退出码：0 成功；${NETWORK_EXIT_CODE} 这条命令连不上网络（多半是被沙箱禁止联网）；1 其他失败。`,
    '',
  ].join('\n'))
}

function assertHttpsOrigin(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    fail('Base URL 无效')
  }
  if (parsed.protocol !== 'https:') fail('Base URL 必须是 https')
  if (parsed.username || parsed.password) fail('Base URL 不能内嵌凭据')
  return parsed.origin
}

function greatestCommonDivisor(left, right) {
  return right === 0 ? left : greatestCommonDivisor(right, left % right)
}

/**
 * 1K/2K/4K 加比例换成 gpt-image-2 系列能接的宽高：比例严格不变、都是 16 的倍数，长边 1024 / 2048 / 3840，
 * 总像素超了上限就等比缩、低于下限就等比放（1K 16:9 = 1280x720，4K 1:1 = 2880x2880）。
 */
export function tierDimensions(tier, aspect) {
  return aspectDimensions(aspect, SIZE_TIERS[tier])
}

// 同上，长边不限于三个档位：改图时长边跟原图走。
export function aspectDimensions(aspect, longSide) {
  const [ratioWidth, ratioHeight] = aspect.split(':').map(Number)
  const unitWidth = 16 * ratioWidth
  const unitHeight = 16 * ratioHeight
  let scale = Math.floor(longSide / Math.max(unitWidth, unitHeight))
  scale = Math.min(scale, Math.floor(Math.sqrt(GPT_IMAGE_MAX_PIXELS / (unitWidth * unitHeight))))
  while (unitWidth * unitHeight * scale * scale < GPT_IMAGE_MIN_PIXELS) scale += 1
  return { width: unitWidth * scale, height: unitHeight * scale }
}

function roundToSixteen(value) {
  return Math.max(16, Math.round(value / 16) * 16)
}

/**
 * 原图那种不在比例表里的比例（手机截图约 9:19.5）换成 gpt-image-2 系列能接的宽高：都是 16 的倍数（比例因此会差一点），
 * 长宽比超过 3:1 的按 3:1，总像素不够下限就把长边往上加、超了上限就往下减。与画图工具的同名函数同一套，测试钉住。
 */
export function ratioDimensions(ratio, longSide) {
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
export function nearestAspect(ratio) {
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
 * 把 --size / --aspect 按模型换成请求要的样子。OpenAI 要宽x高；Nano Banana 要 imageSize（1K/2K/4K）加比例；
 * Grok 不收尺寸（实测传 aspect_ratio 也照样出 1280x720），返回空的。
 *
 * original 是改图时第一张原图看上去的宽高（画新图、读不出宽高时为 null）。改图时没写的跟它走：没写比例就用原图的比例，
 * 没写尺寸就用原图的清晰度（长边 1024～2048）。写了宽高，或者比例和档位都写了的，照写的出。
 */
export function resolveImageSize(family, sizeInput = '', aspectInput = '', original = null) {
  const size = String(sizeInput || '').trim().toUpperCase()
  const aspect = String(aspectInput || '').trim()
  if (aspect && !ASPECT_RATIOS.includes(aspect)) {
    fail(`比例无效：${aspect}。可选 ${ASPECT_RATIOS.join('、')}`)
  }
  const tier = size && SIZE_TIERS[size] ? size : ''
  const dimensions = size && !tier ? /^(\d{2,5})X(\d{2,5})$/.exec(size) : null
  if (size && !tier && !dimensions) fail(`尺寸无效：${sizeInput}。写 1K、2K、4K，或者 宽x高`)
  const width = dimensions ? Number(dimensions[1]) : 0
  const height = dimensions ? Number(dimensions[2]) : 0
  if (dimensions && aspect && !sizeMatchesAspect(width, height, aspect)) {
    fail(`--size 写的 ${width}x${height} 比例是 ${ratioText(width, height)}，--aspect 写的是 ${aspect}，两边不一致。请只保留其中一个，或把两边改成同一个比例。`)
  }
  const ratio = dimensions ? ratioOf(width, height) : ''
  const follow = original && !dimensions && !(tier && aspect) ? original : null

  if (family === 'openai') {
    if (dimensions) return { text: `${width}x${height}`, width, height }
    let picked = tierDimensions(tier || '1K', aspect || '1:1')
    if (follow) {
      const longSide = tier ? SIZE_TIERS[tier] : editLongSide(follow)
      picked = aspect ? aspectDimensions(aspect, longSide) : ratioDimensions(follow.width / follow.height, longSide)
    }
    return { text: `${picked.width}x${picked.height}`, ...picked }
  }
  if (family === 'grok') return {}
  // 同时给了对得上的 --aspect 就用它：1920x1088 这种凑整的宽高自己约不出能用的比例。
  if (dimensions && !aspect && !ASPECT_RATIOS.includes(ratio)) {
    fail(`这个模型按比例出图，${width}x${height} 不是能用的比例。改用 --size 1K|2K|4K 加 --aspect ${ASPECT_RATIOS.join('|')}`)
  }
  const longSide = dimensions ? Math.max(width, height) : follow ? editLongSide(follow) : 0
  const imageSize = tier || (!longSide ? '1K' : longSide <= 1536 ? '1K' : longSide <= 3072 ? '2K' : '4K')
  return { imageSize, aspectRatio: aspect || ratio || (follow ? nearestAspect(follow.width / follow.height) : '1:1') }
}

function ratioOf(width, height) {
  const divisor = greatestCommonDivisor(width, height) || 1
  return `${width / divisor}:${height / divisor}`
}

function ratioText(width, height) {
  const divisor = greatestCommonDivisor(width, height) || 1
  const [left, right] = [width / divisor, height / divisor]
  return left <= 64 && right <= 64 ? `${left}:${right}` : `约 ${(width / height).toFixed(2)}:1`
}

// --size 已经写了宽高、又给了 --aspect：比例对得上就照 --size 画，对不上才报错。宽高凑成 16 的倍数时比例会差一点，容 2%。
function sizeMatchesAspect(width, height, aspect) {
  const [ratioWidth, ratioHeight] = aspect.split(':').map(Number)
  return Math.abs(width * ratioHeight - height * ratioWidth) <= 0.02 * height * ratioWidth
}

function isGptImage2(model) {
  return /^gpt-image-2(?:[.-]|$)/i.test(model)
}

// 这个尺寸拿这个型号画，本机就能看出不行的原因；没问题返回空串。别的系列的规矩不知道，交给服务端判断。
function sizeProblemFor(size, model) {
  return isGptImage2(model) && size.width ? customSizeProblem(size.width, size.height) : ''
}

// 这个型号现在用不了时换哪些：默认型号按账号列表里有的顺序往下退；点名的 GPT 图片型号（这个账号没有它、站上下线了）
// 也改用默认的那几个，各型号同价，换了在结果里说明。点名 Nano Banana、Grok 的只用它：换成别家，价格和画风都不一样。
function modelsToTry(requested, family, chain, fits) {
  if (requested === chain[0]) return chain
  if (family !== 'openai') return [requested]
  return [requested, ...chain.filter((model) => model !== requested && fits(model))]
}

function imageMimeType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
    && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return null
}

const EXTENSION_BY_MIME = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])

/**
 * Nano Banana 和 Grok 回的是 JPEG：--out 写的是 .png 时换成 .jpg，免得扩展名和内容对不上。
 */
export function outputPathFor(out, bytes) {
  const outputPath = path.resolve(out)
  const actual = EXTENSION_BY_MIME[imageMimeType(bytes)] ?? '.png'
  const extension = path.extname(outputPath)
  if (!extension) return `${outputPath}${actual}`
  const lower = extension.toLowerCase()
  if (!IMAGE_EXTENSIONS.has(lower)) return outputPath
  const same = lower === actual || (actual === '.jpg' && lower === '.jpeg')
  return same ? outputPath : `${outputPath.slice(0, -extension.length)}${actual}`
}

/**
 * 发请求之前先把保存位置的文件夹建好，并真建一个空文件确认写得进去：画完才发现写不了，钱已经扣了、文件却没有。
 * 命令沙箱只许写工作区的时候，也是在这里拦下来，一个请求都不发。
 */
export async function ensureOutputWritable(out) {
  const outputPath = path.resolve(out)
  const directory = path.dirname(outputPath)
  const existing = await stat(outputPath).catch(() => null)
  if (existing?.isDirectory()) {
    fail(`--out 需要写到文件名，${outputPath} 是一个文件夹。尚未开始生成，未产生扣费；请改成文件路径后重新运行。`)
  }
  // 探针文件用独占方式新建：同名的东西已经在那里（包括别人放的链接）就算写不了，不顺着它写出去。
  const probe = path.join(directory, `.image-write-check-${process.pid}-${Date.now()}`)
  try {
    await mkdir(directory, { recursive: true })
    await (await open(probe, 'wx')).close()
  } catch {
    fail(`保存位置无法写入：${directory}。尚未开始生成，未产生扣费；请把 --out 换成可以写入的位置后重新运行。`)
  }
  await rm(probe, { force: true }).catch(() => {})
}

/**
 * 图已经画好、钱已经扣了，这时原定位置才写不进去（磁盘满了、文件被占用、文件夹中途没了）：改存到系统临时目录，
 * 把实际路径交出去，不丢图。返回实际写进去的那个路径。
 */
export async function saveImage(finalPath, bytes) {
  try {
    await writeFile(finalPath, bytes)
    return finalPath
  } catch {
    // mkdtemp 建的是只有本人能进的新文件夹，里面不会有别人预先放好的同名文件。
    try {
      const fallbackPath = path.join(await mkdtemp(path.join(os.tmpdir(), 'ai-image-')), path.basename(finalPath))
      await writeFile(fallbackPath, bytes)
      process.stderr.write(`原保存位置写入失败，图片已保存到备用位置：${fallbackPath}\n`)
      return fallbackPath
    } catch {
      return fail('图片已生成，但原保存位置和备用位置均写入失败。本次已扣费，请勿立即重新生成；请先确认磁盘空间和保存位置。')
    }
  }
}

/**
 * 读出图片的宽高（PNG 读 IHDR，JPEG 找 SOF 段，WebP 读画布大小），认不出返回 null。只看文件头，不解码。
 * 与画图工具 mcp-server.mjs 的同名函数同一套。
 */
export function readImageDimensions(bytes) {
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
export function jpegOrientation(bytes) {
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
 * 方向 5～8 带 90 度旋转，宽高对调。读不出宽高返回 null，改图照旧按默认尺寸出。与画图工具同一套，测试钉住。
 */
export function originalDimensions(bytes) {
  const dimensions = readImageDimensions(bytes)
  if (!dimensions || !(dimensions.width > 0) || !(dimensions.height > 0)) return null
  if (imageMimeType(bytes) === 'image/jpeg' && jpegOrientation(bytes) >= 5) {
    return { width: dimensions.height, height: dimensions.width }
  }
  return dimensions
}

// 上游单张最多收约 24MB，本机按 20MB 拦。写明超了多少，客户才知道要缩到多小。只在缩小功能读不到时用：
// 读得到时这一道在 reference-images.mjs 里查（先缩小，缩不了才拦）。与画图工具 mcp-server.mjs 的同名函数同一句话。
function inputImageTooLarge(name, size) {
  const megabyte = 1024 * 1024
  const over = size - MAX_INPUT_IMAGE_BYTES
  return `参考图「${name}」为 ${(Math.ceil((size / megabyte) * 10) / 10).toFixed(1)}MB，超过单张 20MB 的上限 ${(Math.ceil((over / megabyte) * 10) / 10).toFixed(1)}MB。尚未开始生成，未产生扣费。请将图片缩小或另存为 JPEG 后重试。`
}

async function readInputImage(filePath) {
  const name = path.basename(filePath)
  let handle
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('not a file')
    if (info.size > MAX_SOURCE_IMAGE_BYTES) fail(`参考图「${name}」超过 64MB，无法读取。尚未开始生成，未产生扣费；请将图片缩小后重试。`)
    const bytes = await handle.readFile()
    const mimeType = imageMimeType(bytes)
    if (!mimeType) throw new Error('not an image')
    return { bytes, mimeType, name }
  } catch (error) {
    if (error instanceof GenerateError) throw error
    throw new GenerateError(`读不到这张参考图，或它不是 PNG、JPEG、WebP 图片：${name}`)
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function redactUpstream(text) {
  return String(text || '')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .slice(0, 300)
}

async function readResponseLimited(response) {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_RESPONSE_BYTES) fail('图片服务响应过大')
    return buffer
  }
  const chunks = []
  let total = 0
  const reader = response.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      fail('图片服务响应过大')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

// 超时管到读完响应体为止：只管到响应头的话，上游慢慢吐数据能拖过 300 秒。
// helper 是 reference-images.mjs（带参考图的请求才传）：60 秒还没传完就中断，不让客户等满 300 秒。
async function send(url, init, timeoutMessage, helper = null) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS)
  const upload = helper ? helper.createUploadWatch(() => controller.abort()) : null
  const sentBefore = requestHeadersSent
  function request() {
    return fetch(url, { ...init, signal: controller.signal })
  }
  try {
    const response = await (upload ? upload.run(request) : request())
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined)
      throw new GenerateError('图片服务返回了重定向，已拒绝')
    }
    return { status: response.status, ok: response.ok, bytes: await readResponseLimited(response) }
  } catch (error) {
    if (error instanceof GenerateError) throw error
    if (upload?.stalled()) throw new GenerateError(helper.UPLOAD_STALLED_MESSAGE)
    if (error && error.name === 'AbortError') throw new GenerateError(timeoutMessage)
    if (requestHeadersSent === sentBefore) throw new NetworkError()
    throw new GenerateError('与图片服务的连接中途断开，这次请求可能已经送达并扣费。请先在管理工具的用量记录中确认，再决定是否重新生成。')
  } finally {
    clearTimeout(timer)
    upload?.stop()
  }
}

function parseJsonObject(bytes) {
  try {
    const parsed = JSON.parse(bytes.toString('utf8'))
    if (!parsed || typeof parsed !== 'object') throw new GenerateError('图片服务没有返回有效图片')
    return parsed
  } catch (error) {
    if (error instanceof GenerateError) throw error
    throw new GenerateError('图片服务没有返回有效图片')
  }
}

function upstreamFailure(result, context) {
  let payload = null
  try {
    payload = JSON.parse(result.bytes.toString('utf8'))
  } catch {
    payload = null
  }
  // xAI 这类上游把原因直接写成字符串 error，也算说了原因。
  const message = typeof payload?.error === 'string' ? payload.error : payload?.error?.message || payload?.message
  const rawCode = payload?.error?.code ?? payload?.code
  const code = typeof rawCode === 'string' ? rawCode : ''
  // 余额不足：不换 Key，也不换型号。
  if (isInsufficientBalance(result.status, code, message)) {
    return new GenerateError(insufficientBalanceMessage(message))
  }
  // 这个分组不出图：同样不换 Key、不换型号。
  if (isImageGenerationNotEnabled(message)) return new GenerateError(UNSUPPORTED_ACCOUNT_MESSAGE)
  const switchKey = canTryAnotherKey(result.status, code, message)
  const modelUnavailable = isModelUnavailable(result.status, code, message)
  if (isUnconfirmed(result.status, code, message)) return new GenerateError(UNCONFIRMED_MESSAGE)
  if (typeof message !== 'string' || isUnexplainedUpstreamMessage(message)) {
    return new GenerateError(`图片服务没说原因（HTTP ${result.status}）`, switchKey, modelUnavailable, true)
  }
  // 内容审核不通过，换 Key 结果一样，还多发一次请求。
  return new GenerateError(
    describeUpstreamFailure(result.status, code, message, context.model, context.family),
    switchKey && !isModerationRefusal(code, message),
    modelUnavailable,
  )
}

function extractImagePayload(payload, context) {
  const first = Array.isArray(payload.data) ? payload.data[0] : null
  if (first && typeof first.b64_json === 'string' && first.b64_json) {
    return { kind: 'b64', value: first.b64_json }
  }
  if (first && typeof first.url === 'string' && first.url) {
    return { kind: 'url', value: first.url }
  }

  // 回了 200 却没有图：带着原因的按报错那一套换成一句话，没带的说一句固定的。
  const message = typeof payload.error === 'string' ? payload.error : payload.error?.message || payload.message
  if (typeof message !== 'string' || isUnexplainedUpstreamMessage(message)) throw new GenerateError('图片服务没有返回图片，可以再试一次。')
  const rawCode = payload.error?.code ?? payload.code
  throw new GenerateError(describeUpstreamFailure(200, typeof rawCode === 'string' ? rawCode : '', message, context.model, context.family))
}

// Gemini 原生接口把图放在 candidates[].content.parts[].inlineData 里；没图时把它说的那句话交回去。
function extractGeminiImage(payload) {
  const parts = payload.candidates?.[0]?.content?.parts
  for (const part of Array.isArray(parts) ? parts : []) {
    const inline = part?.inlineData ?? part?.inline_data
    if (typeof inline?.data === 'string' && inline.data) return inline.data
  }
  const said = (Array.isArray(parts) ? parts : []).map((part) => part?.text).filter((text) => typeof text === 'string').join(' ')
  const reason = payload.promptFeedback?.blockReason || payload.candidates?.[0]?.finishReason
  throw new GenerateError(geminiNoImageMessage(said, reason))
}

// 图片服务只回了一条图片链接、最后没能按链接把图取回来时的那句话（优化需求 C3）。与画图工具一致，测试钉住。
const IMAGE_DOWNLOAD_FAILED_MESSAGE = '图片已生成，但下载失败。本次可能已扣费，请先在管理工具的用量记录中确认，请勿立即重新生成。'

// 按链接取图的做法在 image-download.mjs 里（只收 https 的域名地址、取不到隔一会儿再试、32MB 上限、按文件头认图片），
// 回包里只有链接时才读它。图已经画出来、钱已经扣了：取不回来按普通失败退出，不能按「连不上」退出，那会让 AI 申请
// 联网后重画一张。为什么没取回来不打出来：这里的 stderr 是 AI 读的。
async function downloadImage(url) {
  try {
    const helper = await import('./image-download.mjs')
    return await helper.downloadImageLink(url)
  } catch {
    throw new GenerateError(IMAGE_DOWNLOAD_FAILED_MESSAGE)
  }
}

function decodeImage(encoded) {
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length === 0) throw new GenerateError('图片服务没有返回有效图片')
  return bytes
}

export function buildOpenAiFields(options, model, size) {
  return {
    model,
    prompt: options.prompt,
    n: 1,
    size: size.text,
    quality: options.quality,
    ...(options.background ? { background: options.background } : {}),
  }
}

export function buildGeminiBody(options, size, images) {
  return {
    contents: [{
      role: 'user',
      parts: [
        { text: options.prompt },
        ...images.map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.bytes.toString('base64') } })),
      ],
    }],
    generationConfig: {
      responseModalities: ['IMAGE'],
      imageConfig: { aspectRatio: size.aspectRatio, imageSize: size.imageSize },
    },
  }
}

export function buildGrokFields(options, model) {
  return {
    model,
    prompt: options.prompt,
    n: 1,
    // xAI 默认回一个很快过期的地址，要 base64 省一次下载。
    response_format: 'b64_json',
  }
}

function multipart(fields, images) {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value))
  const field = images.length === 1 ? 'image' : 'image[]'
  for (const image of images) form.append(field, new Blob([image.bytes], { type: image.mimeType }), image.name)
  return form
}

async function requestOpenAiStyle(origin, apiKey, fields, images, context, helper = null) {
  const result = images.length
    ? await send(`${origin}/v1/images/edits`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': context.userAgent },
      body: multipart(fields, images),
    }, TIMEOUT_MESSAGE, helper)
    : await send(`${origin}/v1/images/generations`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': context.userAgent },
      body: JSON.stringify(fields),
    }, TIMEOUT_MESSAGE)
  if (!result.ok) throw upstreamFailure(result, context)
  const payload = extractImagePayload(parseJsonObject(result.bytes), context)
  return payload.kind === 'b64' ? decodeImage(payload.value) : downloadImage(payload.value)
}

async function requestGemini(origin, apiKey, model, body, context, helper = null) {
  const result = await send(`${origin}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json', 'User-Agent': context.userAgent },
    body: JSON.stringify(body),
  }, TIMEOUT_MESSAGE, helper)
  if (!result.ok) throw upstreamFailure(result, context)
  return decodeImage(extractGeminiImage(parseJsonObject(result.bytes)))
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

// 输出是 4K（长边超过 2048）时参考图留到 4096，其余缩到 2048。与画图工具 mcp-server.mjs 的同名函数同一个意思。
function referenceMaxSide(size, helper) {
  const large = size.width
    ? Math.max(size.width, size.height) > helper.REFERENCE_MAX_SIDE
    : size.imageSize === '4K'
  return large ? helper.REFERENCE_MAX_SIDE_4K : helper.REFERENCE_MAX_SIDE
}

/**
 * 读进来的参考图换成实际要传的那几份：过大的缩小，缩不了的按上游的限制先查，过不了就不发请求。
 * XINGMANG_IMAGE_KEEP_REFERENCE_SIZE=1 时不缩小、只查限制，验收和排查时用。
 */
async function prepareImages(sources, size, helper) {
  if (!helper) {
    for (const image of sources) {
      if (image.bytes.length > MAX_INPUT_IMAGE_BYTES) fail(inputImageTooLarge(image.name, image.bytes.length))
    }
    return sources
  }
  const prepared = await helper.prepareReferenceImages(sources, {
    maxSide: referenceMaxSide(size, helper),
    probe: { dimensions: readImageDimensions, orientation: jpegOrientation },
    shrink: process.env.XINGMANG_IMAGE_KEEP_REFERENCE_SIZE !== '1',
  })
  if (prepared.problem) fail(prepared.problem)
  if (prepared.shrunk) process.stderr.write(`${helper.REFERENCE_SHRUNK_NOTE}\n`)
  return prepared.images
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printUsage()
    return
  }
  if (!options.prompt.trim()) fail('缺少 --prompt')
  if (!options.out.trim()) fail('缺少 --out')
  if (options.edit && options.images.length === 0) fail('图生图需要 --image')
  if (options.images.length > MAX_INPUT_IMAGES) fail(`参考图最多 ${MAX_INPUT_IMAGES} 张`)
  if (!QUALITIES.includes(options.quality)) fail(`画质无效：${options.quality}。可选 ${QUALITIES.join('、')}`)
  if (options.background && !BACKGROUNDS.includes(options.background)) {
    fail(`背景无效：${options.background}。可选 ${BACKGROUNDS.join('、')}`)
  }
  if (options.model && !modelFamily(imageGroupModelName(options.model))) fail(unsupportedModelMessage(options.model))
  const config = await readSkillConfig(skillRootFromScript())
  const origin = assertHttpsOrigin(config.baseUrl)

  const requested = imageGroupModelName(options.model || config.model || DEFAULT_MODEL)
  const family = modelFamily(requested)
  // 先读原图：改图时没写的 --size、--aspect 要跟第一张走（看的是原图，不是缩小以后的那一份）。
  const sources = []
  for (const filePath of options.images) sources.push(await readInputImage(filePath))
  const size = resolveImageSize(family, options.size, options.aspect, sources.length ? originalDimensions(sources[0].bytes) : null)
  const models = modelsToTry(requested, family, defaultModelChain(config), (model) => !sizeProblemFor(size, model))
  for (const model of models) {
    const problem = sizeProblemFor(size, model)
    if (problem) fail(problem)
  }
  // Nano Banana 和 Grok 只在图片模型分组里有，Codex Key 一定被拒，不白试。
  const keys = family === 'openai' ? config.keys : config.keys.filter((entry) => entry.source === 'image')
  if (keys.length === 0) {
    fail(`${requested} 只能用图片模型分组的 Key 出图，当前账号还没有。请打开管理工具重新登录；账号还没开通图片模型分组的，先开通再登录。`)
  }
  if (family === 'grok' && (options.size || options.aspect)) {
    process.stderr.write('Grok 不能指定尺寸和比例，按它自己的默认尺寸出图。\n')
  }

  // 本机能查的都查完了，最后确认图能存下来，再发请求。
  await ensureOutputWritable(options.out)
  // 参考图放在最后处理：缩小要花几秒，前面哪一步不行就不白做。
  const helper = sources.length ? await loadReferenceHelper() : null
  const images = sources.length ? await prepareImages(sources, size, helper) : sources

  async function generateWithKey(model, apiKey) {
    const context = { model, family, userAgent: `${USER_AGENT_PRODUCT}/${config.clientVersion}` }
    if (family === 'gemini') return requestGemini(origin, apiKey, model, buildGeminiBody(options, size, images), context, helper)
    const fields = family === 'grok' ? buildGrokFields(options, model) : buildOpenAiFields(options, model, size)
    return requestOpenAiStyle(origin, apiKey, fields, images, context, helper)
  }

  let bytes
  let usedModel
  let lastError
  let lastModel
  const tried = []
  for (const model of models) {
    tried.push(model)
    for (let index = 0; index < keys.length; index += 1) {
      try {
        bytes = await generateWithKey(model, keys[index].apiKey)
        usedModel = model
        break
      } catch (error) {
        lastError = error instanceof Error ? error : new GenerateError('生成失败')
        lastModel = model
        const switchKey = error instanceof GenerateError && error.switchKey
        if (!switchKey || index === keys.length - 1) break
        process.stderr.write('Codex Key 未能出图，已改用生图分组 Key。\n')
      }
    }
    if (bytes || !(lastError instanceof GenerateError) || !lastError.modelUnavailable) break
  }
  if (!bytes && lastError instanceof GenerateError && lastError.modelUnavailable && tried.length > 1) {
    fail(allModelsUnavailableMessage(requested, tried))
  }
  if (!bytes && lastError instanceof GenerateError && lastError.unexplained) {
    fail(unexplainedFailureMessage(lastModel, family, images.length > 0))
  }
  // 原样抛出：连不上网络的那一种要带着它的退出码出去。
  if (!bytes) throw lastError ?? new GenerateError('生成失败')
  if (usedModel !== requested) process.stderr.write(`${requested} 目前无法使用，已改用 ${usedModel}。\n`)

  const savedPath = await saveImage(outputPathFor(options.out, bytes), bytes)
  process.stdout.write(`${savedPath}\n`)
  // 写明实际出的宽高：AI 照着告诉客户，不用再打开文件去量。
  const drawn = readImageDimensions(bytes)
  process.stderr.write(`已用 ${usedModel} 出图${drawn ? `，${drawn.width}x${drawn.height}` : ''}\n`)
}

// 入口核对：穿透目录联接（用户目录搬家）并在 Windows 上忽略盘符与路径大小写差异，避免静默空退。
export function isSameGenerateEntry(
  entryPath,
  moduleUrl,
  platform = process.platform,
  resolveRealPath = realpathSync.native ?? realpathSync,
) {
  if (typeof entryPath !== 'string' || !entryPath) return false
  const windows = platform === 'win32'
  const modulePath = fileURLToPath(moduleUrl, { windows })
  const normalize = (value) => (windows ? value.toLowerCase() : value)
  const resolve = windows ? path.win32.resolve : path.posix.resolve
  try {
    return normalize(resolveRealPath(entryPath)) === normalize(resolveRealPath(modulePath))
  } catch {
    return normalize(resolve(entryPath)) === normalize(resolve(modulePath))
  }
}

if (isSameGenerateEntry(process.argv[1], import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : '生成失败'}\n`)
    process.exitCode = error instanceof NetworkError ? NETWORK_EXIT_CODE : 1
  })
}
