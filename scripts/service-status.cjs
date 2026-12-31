#!/usr/bin/env node
// 生成更新目录上的 service-status.json（客户端读法见 electron/service-status.ts，
// 格式与操作步骤见 docs/SERVICE-STATUS.md）。
//
// 这个脚本只在 GitHub Actions 的 service-status 工作流里跑：先取回线上现有的
// 那一份，只改这次填了的字段，其余原样保留，再把结果交给工作流上传。「留空 =
// 不改」是有意的：发布者只想关掉维护时，不该顺手把别的开关一起抹掉。
const fs = require('node:fs')
const { createHash, createPublicKey, sign, verify } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
// 只用它的版本比较；它顶层只引 node 自带模块和两份同目录脚本，preview 那段不装依赖也能跑。
const { compareReleaseVersions } = require('./update-release-utils.cjs')
// 撤回名单那几项的发布者签名（D85）。也只引 node 自带模块和同目录脚本，预览照样不装依赖。
const { SIGNATURE_FIELD, canonicalJson, describeLiveSignatureWarning } = require('./service-status-signature.cjs')
const { exportPublicKey, loadSigningKey, readPinnedPublicKeys } = require('./update-manifest-signature.cjs')

const MAX_MESSAGE_LENGTH = 200
const MAX_STATUS_BYTES = 16 * 1024
// 分组对照的几样用途与客户端 electron/managed-cli-groups.ts 的 accountGroupRoles 一致；
// 名字的上限与 isManagedCliGroupName、每样最多几个与 service-status.ts 的读法一致。
const ACCOUNT_GROUP_ROLES = ['claude', 'codex', 'grok', 'image']
const ACCOUNT_GROUP_LABELS = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok', image: '画图' }
const MAX_GROUP_NAME_LENGTH = 128
const MAX_GROUP_CANDIDATES = 8
// 型号表的工具与写法与客户端 electron/cli-model-defaults.ts（isCliModelName）、每样最多几个与
// service-status.ts 的 readCliModels 一致。Gemini CLI 已下线，不收。
const CLI_MODEL_TOOLS = ['claude', 'codex', 'grok']
const CLI_MODEL_TOOL_LABELS = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok' }
const CLI_MODEL_FIELDS = ['default', 'previous', 'retired']
const CLI_MODEL_NAME = /^[A-Za-z0-9][\w.:/@+-]{0,127}$/
const MAX_PREVIOUS_CLI_MODELS = 8
const MAX_RETIRED_CLI_MODELS = 32
// 不能拿来对话、改代码的型号（生图、视频、语音、向量、服务端审查），与客户端 cli-model-defaults.ts 的
// isNonInteractiveCliModel 一致：客户端遇到写成默认、上一代的会悄悄不认，发布者得当场知道（#1154 第 3 条）。
const NON_INTERACTIVE_CLI_MODELS = [
  /(?:^|\/)codex[-_]auto[-_]review(?:$|[-_:/])/i,
  /(?:^|\/)minimax-h\d/i,
  /(?:^|[-_./:])(?:image|imagen|imagine|dall-e|jimeng|seedream|video|sora|veo|kling|vidu|seedance|hailuo|embeddings?|tts|whisper|transcribe|moderation)(?:$|[-_./:\d])/i,
]
// #1114：最低版本指着出来还不满一天的包时提醒批准的人。0.2.19 发出去 12 分钟就被设成最低版本。
const FRESH_RELEASE_MS = 24 * 60 * 60 * 1000
// 撤回、放量、最低版本只对哪几种安装包生效（#1155 第 5 条），写法与客户端 electron/service-status.ts 的
// releasePlatformPattern 一致：平台，或平台-架构。
const RELEASE_PLATFORM = /^(windows|mac|linux)(?:-(x64|arm64))?$/
const RELEASE_PLATFORM_LABELS = {
  windows: 'Windows',
  'windows-x64': 'Windows x64 版',
  'windows-arm64': 'Windows arm64 版',
  mac: 'Mac',
  'mac-x64': 'Mac Intel 版',
  'mac-arm64': 'Mac M 系列芯片版',
  linux: 'Linux',
  'linux-x64': 'Linux x64 版',
  'linux-arm64': 'Linux arm64 版',
}
// 平台表最多几项，与客户端 readReleasePlatforms 的 maxReleasePlatforms 一致：三个平台各自整个、x64、arm64。
const MAX_RELEASE_PLATFORMS = 9
// 第一个认平台的客户端版本：更早的不认，带平台的条目在它们那里照旧对所有平台生效。
const PLATFORM_AWARE_CLIENT = '0.2.20'
// 已知问题提示、充值方式开关和远程关功能（客户端 electron/service-status.ts 的 knownIssues / paymentMethodsOff /
// featuresOff）从这一版起认。
const REMOTE_SWITCH_CLIENT = '0.2.23'
// 挂在哪一页、按钮去哪，与客户端 knownIssuePages / knownIssueActions 一致；条数上限与它的 maxKnownIssues 等一致。
const KNOWN_ISSUE_PAGES = ['all', 'home', 'chat', 'recharge', 'settings']
const KNOWN_ISSUE_PAGE_LABELS = { all: '每一页', home: '首页', chat: '创作（0.2.24 及以前叫聊天）', recharge: '充值页', settings: '设置' }
const KNOWN_ISSUE_ACTIONS = ['update', 'support']
const KNOWN_ISSUE_ACTION_LABELS = { update: '「查看更新」', support: '「找客服」' }
const MAX_KNOWN_ISSUES = 8
const MAX_PAYMENT_METHODS_OFF = 16
const MAX_SWITCH_VERSIONS = 20
const PAYMENT_METHOD = /^[A-Za-z0-9_.-]{1,64}$/
const PAYMENT_METHOD_LABELS = { alipay: '支付宝', wxpay: '微信', qqpay: 'QQ 钱包', stripe: 'Stripe' }
// 能远程关的功能，跟客户端 electron/remote-features.ts 的 remoteFeatureIds 一模一样（测试对着它核）：
// 名单外的名字客户端整条不管，这里先拦下，免得批了以为关掉了。
const FEATURE_LABELS = {
  'video-studio': '视频剪辑',
  'codex-remote': '手机遥控 Codex',
  'mac-idle-install': 'Mac 闲着时自己装更新',
  'tray-release': '缩到托盘久了关界面省内存',
  acceleration: '网络加速（新连接）',
  'codex-desktop-chinese': 'Codex 桌面端中文补丁',
  'claude-desktop-code-seed': '替 Claude Desktop 放程序',
  'claude-desktop-workspace-seed': '替 Claude Desktop 放 Cowork 工作区',
  'orca-workbench': 'Orca 工作台',
  'canvas-runtime': '无限画布运行时',
  'computer-use': '电脑操控',
  'speech-local': '本地语音输入',
  'remote-control': '远程控制',
  'mail-digest': '每日邮件汇报',
  'deepseek-models': '在星芒里用 DeepSeek',
}
const FEATURE_TOOL_LABELS = {
  claude: 'Claude Code', codex: 'Codex CLI', grok: 'Grok CLI', codexDesktop: 'Codex 桌面端',
  claudeDesktop: 'Claude Desktop', workbuddy: 'WorkBuddy',
  antigravityCli: 'Antigravity 命令行', antigravityDesktop: 'Antigravity 桌面端',
}
const FEATURE_IDS = [
  ...Object.keys(FEATURE_LABELS),
  ...Object.keys(FEATURE_TOOL_LABELS).map((tool) => `install:${tool}`),
  ...Object.keys(FEATURE_TOOL_LABELS).map((tool) => `launch:${tool}`),
]
const MAX_FEATURES_OFF = 32
// 提示里不许带链接（docs/SERVICE-STATUS.md），包括已签名的提示。客户端用同一个写法，碰到就整条不显示。
const LINK_LIKE = /[a-z][a-z0-9+.-]*:\/\/|www\.|[a-z0-9-]+\.(?:com|cn|cc|net|org|top|xyz|fun|io|me|vip|shop|site|link|info|biz)\b/i

class StatusInputError extends Error {}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 线上那一份确实不存在（第一次发、被删了，工作流拿到 404 后传 null）就从空白开始。
 * 存在但读出来是空白、不是 JSON 或不是对象，一律报错停下（#500）：那多半是缓存或
 * 路由临时回了一张 HTML 页面，而线上真正的文件里可能还有撤回名单与分批放量。
 * 当成空白重建再传上去，只改一个维护开关也会把它们一起抹掉。
 */
function parseCurrentStatus(text) {
  if (text === null || text === undefined) return {}
  const unreadable = '线上的状态文件读回来不是有效的 JSON 对象（可能是缓存或路由回了网页）。为免抹掉撤回名单和分批放量，这次不改；过几分钟重跑，还不行就去 Cloudflare 后台看看这个文件'
  if (typeof text !== 'string' || !text.trim()) throw new StatusInputError(unreadable)
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new StatusInputError(unreadable)
  }
  if (!isRecord(parsed)) throw new StatusInputError(unreadable)
  return parsed
}

// 与客户端一样去掉控制字符和双向文本控制符；这里再多一步：超长直接报错，而不是
// 悄悄截断——发布者该知道用户看到的不是他写的那一整句。
function normalizeMessage(value) {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (Array.from(cleaned).length > MAX_MESSAGE_LENGTH) {
    throw new StatusInputError(`给用户看的话最多 ${MAX_MESSAGE_LENGTH} 个字，现在是 ${Array.from(cleaned).length} 个`)
  }
  return cleaned
}

/**
 * 「2026-09-24 23:00」按北京时间理解（发布者在国内），也收带时区的 ISO 时间。
 * 返回 UTC 的 ISO 字符串；空值返回 null。
 */
function normalizeUntil(value, now = new Date()) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  const local = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/)
  const time = local
    ? Date.UTC(Number(local[1]), Number(local[2]) - 1, Number(local[3]), Number(local[4]) - 8, Number(local[5]))
    : /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? Date.parse(raw) : Number.NaN
  if (!Number.isFinite(time)) {
    throw new StatusInputError(`看不懂这个时间：${raw}。请写成 2026-09-24 23:00（北京时间）`)
  }
  if (time <= now.getTime()) throw new StatusInputError(`维护结束时间 ${raw} 已经过去了`)
  return new Date(time).toISOString()
}

const PLAIN_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/
// 线上那份里的版本号照客户端 electron/service-status.ts 的 readVersion 认：去掉空白和前导 v，可带预发布后缀。
const CLIENT_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,40})?$/

// compareReleaseVersions 按数字比较，忽略构建信息，客户端却逐字查撤回名单。
// 发布只认两边都能唯一表示的版本。第一个连字符分隔预发布段，后面的连字符属于标识符。
function isReleaseVersion(value) {
  if (typeof value !== 'string' || !CLIENT_VERSION.test(value)) return false
  return value.replace('-', '.').split('.').every((part) => {
    if (!part) return false
    if (!/^\d+$/.test(part)) return true
    return !/^0\d/.test(part) && Number.isSafeInteger(Number(part))
  })
}

function plainVersion(value) {
  const version = String(value ?? '').trim().replace(/^v/i, '')
  if (!PLAIN_VERSION.test(version)) throw new StatusInputError(`版本号要写成 0.2.10 这样：${value}`)
  return version
}

function clientVersion(value) {
  if (typeof value !== 'string') return null
  const version = value.trim().replace(/^v/i, '')
  return CLIENT_VERSION.test(version) ? version : null
}

// JSON.parse 已核过语法，但它只留下同名字段的最后一个值。逐个对象核对原文中的键，
// 同一字段写成转义形式也算重复；字符串值里的冒号、括号不参与判断。
function hasDuplicateFields(text) {
  const objects = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      const keys = objects.at(-1)
      if (keys.has(key)) return true
      keys.add(key)
    }
  }
  return false
}

function statusTime(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))
}

function validStatusEntries(value, names, check) {
  if (!isRecord(value)) return false
  const present = names.filter(name => Object.hasOwn(value, name))
  return present.length > 0 && present.every(name => check(value[name], name))
}

function validModelHints(models, tool) {
  return validStatusEntries(models, CLI_MODEL_FIELDS, (value, field) => {
    if (field === 'default') return cliModelName(tool, value)
    const limit = field === 'previous' ? MAX_PREVIOUS_CLI_MODELS : MAX_RETIRED_CLI_MODELS
    return Array.isArray(value) && value.length <= limit && value.every(name => cliModelName(tool, name))
  })
}

// 服务报错也可能带 updatedAt 或 maintenance。只认字段名会把这种响应当成「没有撤回」。
// 这里只核对文件的结构，不要求旧版已有签名，也不把过期的维护通知当成坏文件。
const statusFieldChecks = {
  updatedAt: statusTime,
  maintenance: value => isRecord(value) && typeof value.active === 'boolean'
    && (value.message === undefined || typeof value.message === 'string')
    && (value.until === undefined || statusTime(value.until)),
  rollout: value => isRecord(value) && clientVersion(value.version)
    && Number.isFinite(value.percent) && value.percent >= 0 && value.percent <= 100
    && (value.platforms === undefined || validReleasePlatforms(value.platforms)),
  minimumVersion: value => PLAIN_VERSION.test(clientVersion(value)),
  minimumVersionPlatforms: (value, status) => status.minimumVersion !== undefined && validReleasePlatforms(value),
  toolRouteRewrite: value => value === 'merge' || value === 'targeted',
  accountGroups: value => validStatusEntries(value, ACCOUNT_GROUP_ROLES, (names, role) =>
    Array.isArray(names) && names.length > 0 && names.length <= MAX_GROUP_CANDIDATES && names.every(name => groupName(role, name))),
  cliModels: value => validStatusEntries(value, CLI_MODEL_TOOLS, validModelHints),
  knownIssues: value => Array.isArray(value) && readKnownIssues(value).size === value.length,
  paymentMethodsOff: value => Array.isArray(value) && readPaymentMethodsOff(value).size === value.length,
  featuresOff: value => Array.isArray(value) && readFeaturesOff(value).size === value.length,
  switchesUpdatedAt: statusTime,
  serviceSwitchesSignature: value => typeof value === 'string',
  [SIGNATURE_FIELD]: value => value === null || typeof value === 'string',
}
const STATUS_FIELDS = new Set(['badVersions', 'badVersionPlatforms', ...Object.keys(statusFieldChecks)])
const STATUS_METADATA = new Set(['updatedAt', 'switchesUpdatedAt', 'serviceSwitchesSignature', SIGNATURE_FIELD])

function hasStatusContent(fields) {
  return fields.some(key => STATUS_FIELDS.has(key) && !STATUS_METADATA.has(key))
}

// 只看顶层，扩展对象里的 message 等字段不代表服务出错。撤回名单只认客户端的确切拼法。
function ambiguousStatusField(key) {
  if (STATUS_FIELDS.has(key)) return false
  const name = key.toLowerCase().replace(/[\s_.-]/g, '')
  return /^(?:err(?:or)?s?|err(?:or)?(?:code|message|msg|description|type|details?)|errno|exception|fault|failed|failure|iserror|haserror)$/.test(name)
    || /^(?:status(?:code|text)?|httpstatus(?:code)?|code|message|msg|detail|title|reason|result|(?:is)?success|ok)$/.test(name)
    || /^(?:badversion|withdrawnversion|withdrawal|revokedversion)/.test(name)
}

// 只有发布流程需要据此断言某个版本「从未撤回」。保留空对象、扩展字段和嵌套的维护通知，
// 但不能把服务报错、解码损坏或相互矛盾的记录当成空名单。错误不携带远端内容。
function parseReleaseWithdrawals(input) {
  const unreadable = new StatusInputError('service-status.json 读回来看不懂')
  let status
  try {
    if (Buffer.byteLength(input) > MAX_STATUS_BYTES) throw unreadable
    const text = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input)
    status = parseCurrentStatus(text)
    if (text.includes('\uFFFD') || hasDuplicateFields(text)) throw unreadable
  } catch {
    throw unreadable
  }
  const fields = Object.keys(status)
  if (!fields.length) return []
  if (fields.some(ambiguousStatusField)) throw unreadable
  // 清空最后一项后会只剩更新时间和签名。陌生的响应即使也带了时间，仍不能拿来判定撤回。
  if (!hasStatusContent(fields)
    && !(status.updatedAt !== undefined && fields.every(key => key === 'updatedAt' || key === SIGNATURE_FIELD))) {
    throw unreadable
  }
  const { badVersions = [], badVersionPlatforms } = status
  const versions = Array.isArray(badVersions) ? badVersions.map(clientVersion) : null
  if (!versions || !versions.every(isReleaseVersion)) {
    throw new StatusInputError('service-status.json 的撤回名单格式不对')
  }
  if (badVersionPlatforms !== undefined) {
    const listed = new Set(versions)
    if (!isRecord(badVersionPlatforms) || !listed.size || Object.entries(badVersionPlatforms).some(([key, platforms]) =>
      !listed.has(clientVersion(key)) || !validReleasePlatforms(platforms))) throw unreadable
  }
  try {
    for (const [field, check] of Object.entries(statusFieldChecks)) {
      if (Object.hasOwn(status, field) && !check(status[field], status)) throw unreadable
    }
  } catch {
    // 复用的字段校验会在异常中带上输入，不能把远端原文带到发布日志里。
    throw unreadable
  }
  return versions
}

/** 「mac-x64|linux」这样的平台表。写错直接报错：客户端遇到认不出的会当成对所有平台生效，发布者得当场知道。 */
function releasePlatforms(value, context) {
  const names = [...new Set(String(value ?? '').split(/[|｜]/).map((entry) => entry.trim().toLowerCase()))]
  if (names.some((name) => !RELEASE_PLATFORM.test(name))) {
    throw new StatusInputError(`平台只认 windows、mac、linux，后面可以接 -x64 或 -arm64（mac-x64 是 Intel 版的 Mac 包），几种之间用 | 隔开：${context}`)
  }
  // 客户端认这个写法，可一台电脑也对不上：ARM 电脑上模拟跑着的也是 x64 包，算 windows-x64（#1335 第 7 条）。
  if (names.includes('windows-arm64')) {
    throw new StatusInputError(`Windows 目前只有 x64 安装包，ARM 电脑上跑的也是它，算 windows-x64；要管 Windows 就写 windows 或 windows-x64：${context}`)
  }
  return names
}

// 线上那份里读得懂的平台表，照客户端 readReleasePlatforms 规整：去空白、转小写、去重。读不懂的那一项
// 跟客户端一样当成对所有平台生效（#1335 第 8 条：以前逐字比，手改写成 Mac-X64 的这里认不出，客户端却认）。
function validReleasePlatforms(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RELEASE_PLATFORMS) return null
  const names = []
  for (const entry of value) {
    const name = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
    if (!RELEASE_PLATFORM.test(name)) return null
    if (!names.includes(name)) names.push(name)
  }
  return names
}

/**
 * 线上那份的撤回名单照客户端读法读一遍：版本号规整（读不懂的原样留着，客户端反正不认），平台表的键也按
 * 版本号规整，0.2.20、v0.2.20 两份合起来；其中一份读不懂，这个版本就算对所有平台撤回。
 */
function readBadVersions(current, currentPlatforms) {
  const versions = new Set(Array.isArray(current) ? current.filter((entry) => typeof entry === 'string').map((entry) => clientVersion(entry) ?? entry) : [])
  const scoped = new Map()
  const everywhere = new Set()
  if (isRecord(currentPlatforms)) {
    for (const [key, platforms] of Object.entries(currentPlatforms)) {
      const version = clientVersion(key)
      if (!version) continue
      const valid = validReleasePlatforms(platforms)
      if (!valid) everywhere.add(version)
      else scoped.set(version, [...new Set([...(scoped.get(version) ?? []), ...valid])])
    }
  }
  for (const version of everywhere) scoped.delete(version)
  return { versions, scoped }
}

/**
 * 「0.2.18@mac-x64」这类（#1335 第 9 条）：跑着这一版、或者等着更新到这一版的客户端都还不认平台，带 @ 也会
 * 对所有平台生效。撤回看的是跑着这一版的客户端，所以早于第一个认平台的版本就报错；分批和最低版本管的是比它
 * 低的客户端，所以不比第一个认平台的版本新就报错。
 */
function assertPlatformsReachClients(version, platforms, kind, raw) {
  if (!platforms) return
  const order = compareReleaseVersions(version, PLATFORM_AWARE_CLIENT)
  if (kind === 'withdraw' && order < 0) {
    throw new StatusInputError(`${version} 比 ${PLATFORM_AWARE_CLIENT} 早，跑这一版的客户端都不认平台，带 @ 也会对所有平台撤回。要撤就去掉 @，写「${version}」：${raw}`)
  }
  if (kind === 'rollout' && order <= 0) {
    throw new StatusInputError(`分批放量的 ${version} 不比 ${PLATFORM_AWARE_CLIENT} 新，等着更新到它的客户端都不认平台，带 @ 也会对所有平台分批。去掉 @ 再写：${raw}`)
  }
  if (kind === 'minimum' && order <= 0) {
    throw new StatusInputError(`最低版本 ${version} 不比 ${PLATFORM_AWARE_CLIENT} 新，被它拦住的客户端都不认平台，带 @ 也会对所有平台都拦。去掉 @ 再写：${raw}`)
  }
}

/** 「0.2.21@mac-x64」拆成版本号和平台表；不带 @ 的平台表是 null（对所有平台）。 */
function splitReleasePlatforms(input) {
  const raw = String(input ?? '').trim()
  const parts = raw.split(/[@＠]/)
  if (parts.length > 2) throw new StatusInputError(`一项里只能写一个 @：${raw}`)
  return { value: parts[0].trim(), platforms: parts.length === 2 ? releasePlatforms(parts[1], raw) : null }
}

function describePlatforms(platforms) {
  return platforms.map((name) => RELEASE_PLATFORM_LABELS[name] ?? name).join('、')
}

/**
 * 撤回名单只加不减：一个版本撤回之后，还停在它上面的人随时可能来检查更新，名单
 * 上少了它，那些人就退不回去了。真要移除写「-0.2.10」，清空写 none。
 *
 * 「0.2.20@mac-x64」只撤 Intel 版的 Mac 包（#1155 第 5 条）。版本号照旧写进 badVersions，撤哪几种另记在
 * badVersionPlatforms：0.2.19 及以前的客户端只认前者，照旧整版撤回，只会撤得更多、不会漏。同一个版本再加
 * 别的平台就合起来；不带 @ 再写一次就改回对所有平台撤回。已经对所有平台撤回的版本不能直接收窄（那等于
 * 替一部分平台移出名单），要先「-0.2.20」再加。返回 { versions, platforms }，platforms 为 undefined 就是没有
 * 只撤某几种的版本。
 */
function applyBadVersions(current, input, currentPlatforms) {
  const raw = String(input ?? '').trim()
  if (!raw) return { versions: current, platforms: currentPlatforms }
  if (raw.toLowerCase() === 'none') return { versions: [], platforms: undefined }
  const { versions, scoped } = readBadVersions(current, currentPlatforms)
  for (const token of raw.split(/[\s,，]+/).filter(Boolean)) {
    const { value, platforms } = splitReleasePlatforms(token)
    const removing = value.startsWith('-')
    if (removing && platforms) throw new StatusInputError(`移出撤回名单时只写版本号，不带平台：${token}`)
    const version = plainVersion(removing ? value.slice(1) : value)
    if (!isReleaseVersion(version)) throw new StatusInputError('撤回版本号的每一段都不能多写前导零')
    if (removing) {
      versions.delete(version)
      scoped.delete(version)
      continue
    }
    if (!platforms) {
      versions.add(version)
      scoped.delete(version)
      continue
    }
    assertPlatformsReachClients(version, platforms, 'withdraw', token)
    if (versions.has(version) && !scoped.has(version)) {
      throw new StatusInputError(`${version} 已经对所有平台撤回了。要改成只撤某几种安装包，先移出再加，写成「-${version} ${token}」`)
    }
    versions.add(version)
    scoped.set(version, [...new Set([...(scoped.get(version) ?? []), ...platforms])])
  }
  const kept = [...versions].filter((version) => scoped.has(version))
  return {
    versions: [...versions],
    platforms: kept.length ? Object.fromEntries(kept.map((version) => [version, scoped.get(version)])) : undefined,
  }
}

/**
 * 「0.2.11 20」或「0.2.11 20%」= 0.2.11 先给两成电脑；none = 取消分批，全部放开。
 * 后面接「@mac-x64」只对这几种安装包分批，别的照常全放（#1155 第 5 条）；0.2.19 及以前的客户端不认，
 * 对所有平台分批，只会推得更慢。
 */
function applyRollout(current, input) {
  const raw = String(input ?? '').trim()
  if (!raw) return current
  if (raw.toLowerCase() === 'none') return undefined
  const { value, platforms } = splitReleasePlatforms(raw)
  const match = value.match(/^v?(\S+)\s+(\d{1,3})\s*%?$/)
  if (!match) throw new StatusInputError(`分批放量要写成「0.2.11 20」（版本号 空格 百分比）：${raw}`)
  const percent = Number(match[2])
  if (percent > 100) throw new StatusInputError(`百分比最多 100：${raw}`)
  const version = plainVersion(match[1])
  assertPlatformsReachClients(version, platforms, 'rollout', raw)
  return { version, percent, ...(platforms ? { platforms } : {}) }
}

/**
 * 「0.2.12」= 低于 0.2.12 的客户端必须先更新；none = 取消。
 *
 * 最低版本会把人挡在门外，所以不许高于线上正在发的版本（两个平台各看一份更新清单）：
 * 定高了，低于它的人找不到可装的新版本。客户端遇到这种情况也会放行，这里是第一道闸。
 */
function applyMinimumVersion(current, input, publishedVersions = []) {
  const raw = String(input ?? '').trim()
  if (!raw) return current
  if (raw.toLowerCase() === 'none') return undefined
  const version = plainVersion(raw)
  const published = publishedVersions.map((entry) => plainVersion(entry))
  if (published.length === 0) throw new StatusInputError('读不到线上的更新清单，不知道现在发的是哪个版本，为免把客户挡在门外，这次不设最低版本')
  const newest = published.filter((entry) => compareReleaseVersions(version, entry) > 0)
  if (newest.length) {
    throw new StatusInputError(`最低版本 ${version} 比线上正在发的 ${published.join('、')} 还高：低于它的客户找不到可装的新版本。请先发布 ${version}，再设最低版本`)
  }
  return version
}

function assertMinimumReleaseSite(site, current, input, seeded) {
  // 本站留空沿用不拦维护、撤回等操作。首次从另一站复制则是在本站新设最低版本。
  if (!seeded && !input?.trim()) return
  const { value } = splitReleasePlatforms(input)
  const version = clientVersion(value || current.minimumVersion)
  // 与客户端 readMinimumVersion 一致，取消或客户端不认的旧值不会触发强制更新。
  if (!version || !PLAIN_VERSION.test(version)) return
  const { assertReleaseSite } = require('./release-sites.cjs')
  try {
    assertReleaseSite(site, version)
  } catch (error) {
    throw new StatusInputError(error.message)
  }
}

/** 「0.2.23|0.2.24」这样的版本表：只能写认这一项的版本，写早了等于这一条谁也管不到。 */
function switchVersions(value, context) {
  const versions = [...new Set(String(value ?? '').split(/[|｜]/).map((entry) => plainVersion(entry)))]
  if (versions.length > MAX_SWITCH_VERSIONS) throw new StatusInputError(`版本最多写 ${MAX_SWITCH_VERSIONS} 个：${context}`)
  const early = versions.filter((version) => compareReleaseVersions(version, REMOTE_SWITCH_CLIENT) < 0)
  if (early.length) throw new StatusInputError(`${early.join('、')} 比 ${REMOTE_SWITCH_CLIENT} 早，这些版本的客户端不认这一项，写了也不起作用：${context}`)
  return versions
}

// 线上那份里读得懂的版本表、平台表，照客户端 readSwitchScope 的读法：有一项读不懂，客户端就整条不认。
function readSwitchScope(entry) {
  const scope = {}
  if (entry.versions !== undefined) {
    if (!Array.isArray(entry.versions) || entry.versions.length === 0 || entry.versions.length > MAX_SWITCH_VERSIONS) return null
    const versions = entry.versions.map((version) => clientVersion(version))
    if (versions.some((version) => !version)) return null
    scope.versions = [...new Set(versions)]
  }
  if (entry.platforms !== undefined) {
    const platforms = validReleasePlatforms(entry.platforms)
    if (!platforms) return null
    scope.platforms = platforms
  }
  return scope
}

function describeSwitchScope(entry) {
  const parts = []
  if (Array.isArray(entry.versions)) parts.push(`只给 ${entry.versions.join('、')}`)
  if (Array.isArray(entry.platforms)) parts.push(`只给 ${describePlatforms(entry.platforms)}`)
  return parts.length ? `（${parts.join('，')}）` : ''
}

function knownIssueMessage(value, context) {
  const message = normalizeMessage(value)
  if (!message) throw new StatusInputError(`冒号后面要写给用户看的那句话：${context}`)
  if (LINK_LIKE.test(message)) throw new StatusInputError(`已知问题的提示里不能带网址，客户端会整条不显示：${context}`)
  return message
}

// 线上那份里客户端认得的已知问题，按页去重（后写的那条算）；认不得的丢掉，免得预览说的跟客户端看到的不一样。
function readKnownIssues(current) {
  const issues = new Map()
  for (const entry of Array.isArray(current) ? current.slice(0, MAX_KNOWN_ISSUES) : []) {
    if (!isRecord(entry) || typeof entry.message !== 'string') continue
    if (entry.page !== undefined && typeof entry.page !== 'string') continue
    const page = entry.page === undefined ? 'all' : entry.page.trim().toLowerCase()
    const scope = readSwitchScope(entry)
    if (!KNOWN_ISSUE_PAGES.includes(page) || !scope || !entry.message.trim()) continue
    const action = KNOWN_ISSUE_ACTIONS.includes(entry.action) ? entry.action : null
    issues.set(page, { page, message: entry.message, ...(action ? { action } : {}), ...scope })
  }
  return issues
}

/**
 * 「0.2.23|0.2.24 @windows support」：这一条只给哪几版、哪几种安装包，带哪颗按钮。几样之间用空格隔开，
 * 版本用 | 隔开，平台前加 @，按钮写 update（「查看更新」）或 support（「找客服」）。留空就是所有认这一项的
 * 版本和平台、不带按钮。
 */
function knownIssueScope(input) {
  const raw = String(input ?? '').trim()
  const scope = {}
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    const lower = token.toLowerCase()
    if (KNOWN_ISSUE_ACTIONS.includes(lower)) {
      if (scope.action) throw new StatusInputError(`按钮只能带一颗：${raw}`)
      scope.action = lower
    } else if (/^[@＠]/.test(token)) {
      if (scope.platforms) throw new StatusInputError(`平台只写一处，几种之间用 | 隔开：${raw}`)
      scope.platforms = releasePlatforms(token.slice(1), raw)
    } else {
      if (scope.versions) throw new StatusInputError(`版本只写一处，几个之间用 | 隔开：${raw}`)
      scope.versions = switchVersions(token, raw)
    }
  }
  return scope
}

/**
 * 已知问题提示：「recharge: 支付宝暂时打不开付款页，请先用微信付款。」给充值页加一条，同一页再写一次就换掉；
 * 「recharge: none」去掉那一页的，整个写 none 全部清空。只给谁看、带不带按钮写在另一格（knownIssueScope）。
 * 没写到的那几页照线上保留。
 */
function applyKnownIssues(current, input, scopeInput) {
  const raw = String(input ?? '').trim()
  const scopeRaw = String(scopeInput ?? '').trim()
  if (!raw) {
    if (scopeRaw) throw new StatusInputError('只有写了已知问题的那句话，才能填它给谁看、带什么按钮')
    return current
  }
  if (raw.toLowerCase() === 'none') {
    if (scopeRaw) throw new StatusInputError('清空已知问题时不用填给谁看')
    return undefined
  }
  const match = raw.match(/^([A-Za-z]+)\s*[:：=＝]\s*([\s\S]*)$/)
  if (!match) throw new StatusInputError(`已知问题要写成「recharge: 给用户看的一句话」，页可以是 ${KNOWN_ISSUE_PAGES.join(' / ')}：${raw}`)
  const page = match[1].toLowerCase()
  if (!KNOWN_ISSUE_PAGES.includes(page)) throw new StatusInputError(`已知问题只能挂在 ${KNOWN_ISSUE_PAGES.join(' / ')}：${match[1]}`)
  const issues = readKnownIssues(current)
  if (match[2].trim().toLowerCase() === 'none') {
    if (scopeRaw) throw new StatusInputError('去掉一页的已知问题时不用填给谁看')
    issues.delete(page)
  } else {
    const message = knownIssueMessage(match[2], raw)
    const { action, ...scope } = knownIssueScope(scopeRaw)
    issues.delete(page)
    issues.set(page, { page, message, ...(action ? { action } : {}), ...scope })
    if (issues.size > MAX_KNOWN_ISSUES) throw new StatusInputError(`已知问题最多同时挂 ${MAX_KNOWN_ISSUES} 条`)
  }
  return issues.size ? [...issues.values()] : undefined
}

function readPaymentMethodsOff(current) {
  const switches = new Map()
  for (const entry of Array.isArray(current) ? current.slice(0, MAX_PAYMENT_METHODS_OFF) : []) {
    if (!isRecord(entry) || typeof entry.method !== 'string') continue
    const method = entry.method.trim().toLowerCase()
    const scope = readSwitchScope(entry)
    if (!PAYMENT_METHOD.test(method) || !scope) continue
    switches.set(method, { method, ...scope })
  }
  return switches
}

/**
 * 充值方式开关：「alipay」在软件的充值页藏掉支付宝，「-alipay」放回来，none 全部放回。后面接
 * 「@0.2.23|0.2.24」「@windows」只藏这几版、这几种安装包，两样都要就写两个 @。同一种再写一次就换掉它的范围。
 * 名字是站上付款方式的 type（alipay 支付宝、wxpay 微信…），客户端比较时不分大小写。
 */
function applyPaymentMethodsOff(current, input) {
  const raw = String(input ?? '').trim()
  if (!raw) return current
  if (raw.toLowerCase() === 'none') return undefined
  const switches = readPaymentMethodsOff(current)
  for (const token of raw.split(/[\s,，]+/).filter(Boolean)) {
    const [head, ...segments] = token.split(/[@＠]/)
    if (head.startsWith('-')) {
      if (segments.length) throw new StatusInputError(`放回来时只写名字，不带 @：${token}`)
      switches.delete(head.slice(1).trim().toLowerCase())
      continue
    }
    const method = head.trim().toLowerCase()
    if (!PAYMENT_METHOD.test(method)) throw new StatusInputError(`付款方式要写站上的 type，只能用字母、数字和 _ . -，比如 alipay、wxpay：${token}`)
    if (segments.length > 2) throw new StatusInputError(`一种付款方式最多带两个 @（版本一个、平台一个）：${token}`)
    const scope = {}
    for (const segment of segments) {
      const kind = /^[\d.|｜v\s-]+$/i.test(segment) ? 'versions' : 'platforms'
      if (scope[kind]) throw new StatusInputError(`版本和平台各写一个 @：${token}`)
      scope[kind] = kind === 'versions' ? switchVersions(segment, token) : releasePlatforms(segment, token)
    }
    switches.delete(method)
    switches.set(method, { method, ...scope })
  }
  if (switches.size > MAX_PAYMENT_METHODS_OFF) throw new StatusInputError(`最多同时藏 ${MAX_PAYMENT_METHODS_OFF} 种付款方式`)
  return switches.size ? [...switches.values()] : undefined
}

// 客户端认名字不分大小写（install:codexdesktop 也算），这里一样，写回去用名单上的写法。
function featureId(value) {
  if (typeof value !== 'string') return null
  const name = value.trim().toLowerCase()
  return FEATURE_IDS.find((id) => id.toLowerCase() === name) ?? null
}

function readFeaturesOff(current) {
  const switches = new Map()
  for (const entry of Array.isArray(current) ? current.slice(0, MAX_FEATURES_OFF) : []) {
    if (!isRecord(entry)) continue
    const feature = featureId(entry.feature)
    const scope = readSwitchScope(entry)
    if (!feature || !scope) continue
    switches.set(feature, { feature, ...scope })
  }
  return switches
}

/**
 * 远程关功能：「video-studio」关掉视频剪辑，「-video-studio」放开，none 全部放开。后面接「@0.2.23|0.2.24」
 * 「@mac」只关这几版、这几种安装包，写法同充值方式开关。工具的安装和打开写 install:codex、launch:codex。
 * 同一样再写一次就换掉它的范围。
 */
function applyFeaturesOff(current, input) {
  const raw = String(input ?? '').trim()
  if (!raw) return current
  if (raw.toLowerCase() === 'none') return undefined
  const switches = readFeaturesOff(current)
  for (const token of raw.split(/[\s,，]+/).filter(Boolean)) {
    const [head, ...segments] = token.split(/[@＠]/)
    const removing = head.startsWith('-')
    const feature = featureId(removing ? head.slice(1) : head)
    if (!feature) throw new StatusInputError(`没有这样能关的功能（名字照 docs/SERVICE-STATUS.md「远程关功能」那张表写）：${token}`)
    if (removing) {
      if (segments.length) throw new StatusInputError(`放开时只写名字，不带 @：${token}`)
      switches.delete(feature)
      continue
    }
    if (segments.length > 2) throw new StatusInputError(`一样功能最多带两个 @（版本一个、平台一个）：${token}`)
    const scope = {}
    for (const segment of segments) {
      const kind = /^[\d.|｜v\s-]+$/i.test(segment) ? 'versions' : 'platforms'
      if (scope[kind]) throw new StatusInputError(`版本和平台各写一个 @：${token}`)
      scope[kind] = kind === 'versions' ? switchVersions(segment, token) : releasePlatforms(segment, token)
    }
    switches.delete(feature)
    switches.set(feature, { feature, ...scope })
  }
  return switches.size ? [...switches.values()] : undefined
}

// 站点来自工作流固定目录，不能从下载下来的状态文件里取。v1 的 updatedAt 每次改维护都会变，
// 所以 v2 单独记时，三张表都要明确写出来，才能区分「确实放开」和「这部分没拿到」。
const SWITCH_ARRAYS = ['featuresOff', 'paymentMethodsOff', 'knownIssues']
const SWITCH_FIELDS = [...SWITCH_ARRAYS, 'switchesUpdatedAt', 'serviceSwitchesSignature']
const SWITCH_INPUTS = ['features-off', 'payment-methods-off', 'known-issue']

function buildServiceSwitchesPayload(status, site) {
  if (site !== 'xm' && site !== 'api') throw new StatusInputError('签功能开关必须指定本站：--site xm 或 api')
  if (!isRecord(status)) throw new StatusInputError('开关所在的状态文件不是 JSON 对象')
  const { switchesUpdatedAt, featuresOff, paymentMethodsOff, knownIssues } = status
  const fields = { site, switchesUpdatedAt, featuresOff, paymentMethodsOff, knownIssues }
  return 'xingmang-service-switches/v2\n' + canonicalJson(fields) + '\n'
}

// The legacy editors silently skip, normalize and deduplicate rows. Never re-sign a snapshot
// that loses even one field or scope in that round trip: a dropped row may re-enable a feature.
function assertCanonicalSwitches(status) {
  const { switchesUpdatedAt, featuresOff, paymentMethodsOff, knownIssues } = status
  if (typeof switchesUpdatedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(switchesUpdatedAt)
    || !Number.isFinite(Date.parse(switchesUpdatedAt)) || new Date(switchesUpdatedAt).toISOString() !== switchesUpdatedAt) {
    throw new StatusInputError('功能开关需要精确到毫秒的 UTC 时间 switchesUpdatedAt')
  }
  if (!SWITCH_ARRAYS.every((key) => Object.hasOwn(status, key) && Array.isArray(status[key]))) {
    throw new StatusInputError('功能开关必须包含完整的 featuresOff、paymentMethodsOff、knownIssues 三个数组')
  }
  const normalized = {
    featuresOff: [...readFeaturesOff(featuresOff).values()],
    paymentMethodsOff: [...readPaymentMethodsOff(paymentMethodsOff).values()],
    knownIssues: [...readKnownIssues(knownIssues).values()].map((entry) => ({ ...entry, message: knownIssueMessage(entry.message, 'knownIssues') })),
  }
  // Compare the wire representation. Callers in other JS contexts have different array prototypes.
  if (SWITCH_ARRAYS.some((key) => normalized[key].length !== status[key].length || canonicalJson(normalized[key]) !== canonicalJson(status[key]))) {
    throw new StatusInputError('功能开关有重复、超限或客户端不能原样读取的内容，拒绝签名')
  }
}

function assertSignedSwitches(status, site, pinnedKeys) {
  const payload = buildServiceSwitchesPayload(status, site)
  const value = status.serviceSwitchesSignature
  const bytes = typeof value === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(value) ? Buffer.from(value, 'base64') : null
  if (!bytes || bytes.toString('base64') !== value || !pinnedKeys.some((encoded) => {
    try {
      const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' })
      return key.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(payload, 'utf8'), key, bytes)
    } catch {
      return false
    }
  })) throw new StatusInputError('功能开关缺少签名或与本站发布者签名不符，不能照这份修改')
  assertCanonicalSwitches(status)
}

function signServiceSwitches(status, site, privateKey, pinnedKeys) {
  const payload = buildServiceSwitchesPayload(status, site)
  assertCanonicalSwitches(status)
  if (privateKey.asymmetricKeyType !== 'ed25519' || !pinnedKeys.includes(exportPublicKey(privateKey))) {
    throw new StatusInputError('功能开关签名所用的公钥不在客户端内置名单里')
  }
  const serviceSwitchesSignature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  const signed = { ...status, serviceSwitchesSignature }
  assertSignedSwitches(signed, site, pinnedKeys)
  return signed
}

function hasSwitchesMetadata(status) {
  return Object.hasOwn(status, 'switchesUpdatedAt') || Object.hasOwn(status, 'serviceSwitchesSignature')
}

function withoutSwitches(status) {
  const copy = { ...status }
  for (const key of SWITCH_FIELDS) delete copy[key]
  return copy
}

function prepareStatusForSite(current, changes, now, site, pinnedKeys) {
  const inputs = SWITCH_INPUTS.map((key) => String(changes[key] ?? '').trim())
  // No switch edit means no v2 approval or new signature. The upload step still checks
  // the entire source file against the bucket, independently of that approval.
  if (!inputs.some(Boolean)) return applyStatusChanges(current, changes, now)
  if (!site) throw new StatusInputError('修改功能开关必须指定 --site xm 或 api')

  const first = !hasSwitchesMetadata(current)
  if (first) {
    // Missing metadata can also be an old cache entry. A bootstrap must describe all three
    // lists independently of the download, never turn an omitted list into a signed clear.
    if (!inputs.every(Boolean) || inputs.slice(0, 2).some((input) => !/[^\s,，]/.test(input) || /(?:^|[\s,，])-/.test(input))
      || /[:：=＝]\s*none$/i.test(inputs[2])) {
      throw new StatusInputError('首次签功能开关要完整填写远程关功能、藏掉的付款方式、已知问题三栏；某栏没有请明确填 none，不能只删一项')
    }
  } else {
    assertSignedSwitches(current, site, pinnedKeys)
    if (now.toISOString() <= current.switchesUpdatedAt) throw new StatusInputError('本次开关时间没有晚于线上那份，这次不改')
  }
  const next = applyStatusChanges(first ? withoutSwitches(current) : current, changes, now)
  for (const key of SWITCH_ARRAYS) next[key] ??= []

  // Pin both the input revision and the exact output, including its preview time. A stale
  // but correctly signed CDN response must not silently replace the approved basis, nor
  // may rerunning the release job give an old approval a fresh clock.
  const approval = changes['switches-approval']
  const preview = approval === 'preview' && changes.summary
  const publishing = approval !== undefined && !preview
  if (publishing && !/^[^#]{24}#[a-f0-9]{64}$/.test(approval)) throw new StatusInputError('缺少本站功能开关的预览记录，请重新预览')
  if (first || !SWITCH_ARRAYS.every((key) => isDeepStrictEqual(next[key], current[key]))) {
    next.switchesUpdatedAt = publishing ? approval.slice(0, 24) : now.toISOString()
    if (next.switchesUpdatedAt > now.toISOString() || (!first && next.switchesUpdatedAt <= current.switchesUpdatedAt)) {
      throw new StatusInputError('预览的开关时间不在上次修改与当前时间之间，请重新预览')
    }
    delete next.serviceSwitchesSignature
  }
  assertCanonicalSwitches(next)
  if (approval !== undefined) {
    const basis = canonicalJson([current.serviceSwitchesSignature ?? null, buildServiceSwitchesPayload(next, site)])
    const fingerprint = next.switchesUpdatedAt + '#' + createHash('sha256').update(basis, 'utf8').digest('hex')
    if (preview) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, site + '_switches=' + fingerprint + '\n')
    } else if (fingerprint !== approval) {
      throw new StatusInputError('本站开关原签名或待签内容与预览不一致，这次不改，请重新预览')
    }
  }
  return next
}

// This command runs in the existing release signing step only. Compare against the original
// download, not just a missing signature: an unsigned timestamp could itself come from the feed.
function signSwitchesFile({ site, file, current }) {
  if (!file || !current || !Object.hasOwn(SITE_LABELS, site)) throw new StatusInputError('签功能开关需要 --site、--file、--current')
  const before = parseCurrentStatus(fs.existsSync(current) ? fs.readFileSync(current, 'utf8') : null)
  const draft = parseCurrentStatus(fs.readFileSync(file, 'utf8'))
  if (SWITCH_FIELDS.every((key) => isDeepStrictEqual(before[key], draft[key]))) return
  const pinnedKeys = readPinnedPublicKeys()
  if (hasSwitchesMetadata(before)) {
    assertSignedSwitches(before, site, pinnedKeys)
    if (draft.switchesUpdatedAt <= before.switchesUpdatedAt) throw new StatusInputError('本次开关时间没有晚于线上那份，这次不签')
  }
  if (Object.hasOwn(draft, 'serviceSwitchesSignature')) throw new StatusInputError('新开关不能带着旧签名重新签')
  const signed = signServiceSwitches(draft, site, loadSigningKey(process.env.XINGMANG_UPDATE_SIGNING_KEY), pinnedKeys)
  writeStatusFile(file, signed)
}

function writeStatusFile(file, status) {
  const text = JSON.stringify(status, null, 2) + '\n'
  if (Buffer.byteLength(text) > MAX_STATUS_BYTES) throw new StatusInputError('状态文件超过 16 KB，客户端会拒绝读取')
  fs.writeFileSync(file, text)
}

function groupName(role, value) {
  const name = value.trim()
  if (!name) throw new StatusInputError(`${role} 那一项里有空的分组名字（两个 | 挨着了？）`)
  if (name.length > MAX_GROUP_NAME_LENGTH) throw new StatusInputError(`分组名字最多 ${MAX_GROUP_NAME_LENGTH} 个字：${name}`)
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new StatusInputError(`分组名字里不能有控制字符：${name}`)
  return name
}

/**
 * 分组对照：「claude=新名字|老名字; codex=…; grok=…; image=…」。每样用途按先后列名字，客户端在
 * 这个账号能用的分组里挑排在前面的；站上改本名前把新名字写在前、老名字写在后。
 * 只改这次写到的那几样，没写到的照线上保留；「claude=none」去掉一样，整个写 none 清空。
 * 名字原样照抄，不认得的用途、写错的名字直接报错——客户端遇到会悄悄跳过，发布者得当场知道。
 */
function applyAccountGroups(current, input) {
  const raw = String(input ?? '').trim()
  if (!raw) return current
  if (raw.toLowerCase() === 'none') return undefined
  const next = {}
  if (isRecord(current)) {
    for (const role of ACCOUNT_GROUP_ROLES) {
      if (Array.isArray(current[role])) next[role] = current[role].filter((entry) => typeof entry === 'string')
    }
  }
  for (const segment of raw.split(/[;；\n]+/).map((entry) => entry.trim()).filter(Boolean)) {
    const match = segment.match(/^([A-Za-z]+)\s*[=＝]\s*(.*)$/)
    if (!match) throw new StatusInputError(`分组对照要写成「codex=新名字|老名字」，几样之间用分号隔开：${segment}`)
    const role = match[1].toLowerCase()
    if (!ACCOUNT_GROUP_ROLES.includes(role)) {
      throw new StatusInputError(`分组对照只认 ${ACCOUNT_GROUP_ROLES.join(' / ')}：${match[1]}`)
    }
    if (match[2].trim().toLowerCase() === 'none') {
      delete next[role]
      continue
    }
    const names = [...new Set(match[2].split(/[|｜]/).map((entry) => groupName(role, entry)))]
    if (names.length > MAX_GROUP_CANDIDATES) throw new StatusInputError(`${role} 最多写 ${MAX_GROUP_CANDIDATES} 个名字`)
    next[role] = names
  }
  return Object.keys(next).length ? next : undefined
}

function isNonInteractiveCliModel(name) {
  return NON_INTERACTIVE_CLI_MODELS.some((pattern) => pattern.test(name))
}

function cliModelName(tool, value) {
  const name = value.trim()
  if (!name) throw new StatusInputError(`${tool} 那一项里有空的型号名字（两个 | 挨着了？）`)
  if (!CLI_MODEL_NAME.test(name)) throw new StatusInputError(`型号名字只能用字母、数字和 . _ - : / @ +，最多 128 个字：${name}`)
  return name
}

/**
 * 型号表：「codex.default=gpt-7; codex.previous=gpt-6-astra; codex.retired=gpt-5.5|gpt-6-luna」。
 * default 是新配的工具用哪个型号，previous 是上一代默认（账号还没上新默认时先用它，配置还是它的打开前
 * 问一次要不要换），retired 是两个站都下架了的（开机替客户换成默认）。几个名字用 | 隔开，写到的那一样
 * 整样换掉，没写到的照线上保留；「codex.retired=none」去掉一样，「codex=none」去掉一个工具，整个写 none 清空。
 * 名字写错、彼此矛盾（默认又写进下架）直接报错——客户端遇到会悄悄跳过，发布者得当场知道。
 */
function applyCliModels(current, input) {
  const raw = String(input ?? '').trim()
  if (!raw) return current
  if (raw.toLowerCase() === 'none') return undefined
  const next = {}
  if (isRecord(current)) {
    for (const tool of CLI_MODEL_TOOLS) {
      if (!isRecord(current[tool])) continue
      const entry = {}
      if (typeof current[tool].default === 'string') entry.default = current[tool].default
      for (const field of ['previous', 'retired']) {
        if (Array.isArray(current[tool][field])) entry[field] = current[tool][field].filter((name) => typeof name === 'string')
      }
      next[tool] = entry
    }
  }
  for (const segment of raw.split(/[;；\n]+/).map((entry) => entry.trim()).filter(Boolean)) {
    const match = segment.match(/^([A-Za-z]+)(?:\s*[.。]\s*([A-Za-z]+))?\s*[=＝]\s*(.*)$/)
    if (!match) throw new StatusInputError(`型号表要写成「codex.default=gpt-7」，几样之间用分号隔开：${segment}`)
    const tool = match[1].toLowerCase()
    if (!CLI_MODEL_TOOLS.includes(tool)) throw new StatusInputError(`型号表只认 ${CLI_MODEL_TOOLS.join(' / ')}：${match[1]}`)
    const value = match[3].trim()
    if (match[2] === undefined) {
      if (value.toLowerCase() !== 'none') throw new StatusInputError(`要写明改哪一样（${CLI_MODEL_FIELDS.join(' / ')}），例如「${tool}.default=…」：${segment}`)
      delete next[tool]
      continue
    }
    const field = match[2].toLowerCase()
    if (!CLI_MODEL_FIELDS.includes(field)) throw new StatusInputError(`型号表每个工具只有 ${CLI_MODEL_FIELDS.join(' / ')} 三样：${match[2]}`)
    const entry = next[tool] ?? {}
    next[tool] = entry
    if (value.toLowerCase() === 'none') {
      delete entry[field]
      continue
    }
    const names = [...new Set(value.split(/[|｜]/).map((name) => cliModelName(tool, name)))]
    const unusable = field === 'retired' ? [] : names.filter((name) => isNonInteractiveCliModel(name))
    if (unusable.length) throw new StatusInputError(`${tool}.${field} 写的 ${unusable.join('、')} 是画图、视频、语音、向量或审查专用的型号，${CLI_MODEL_TOOL_LABELS[tool]} 拿它答不了话，客户端也不认`)
    if (field === 'default') {
      if (names.length !== 1) throw new StatusInputError(`${tool}.default 只能写一个型号：${value}`)
      entry.default = names[0]
      continue
    }
    const limit = field === 'previous' ? MAX_PREVIOUS_CLI_MODELS : MAX_RETIRED_CLI_MODELS
    if (names.length > limit) throw new StatusInputError(`${tool}.${field} 最多写 ${limit} 个型号`)
    entry[field] = names
  }
  for (const tool of Object.keys(next)) {
    const entry = next[tool]
    for (const field of ['previous', 'retired']) {
      if (Array.isArray(entry[field]) && entry[field].length === 0) delete entry[field]
    }
    if (Object.keys(entry).length === 0) {
      delete next[tool]
      continue
    }
    const retired = entry.retired ?? []
    if (entry.default && retired.includes(entry.default)) throw new StatusInputError(`${tool} 的默认型号 ${entry.default} 同时写在下架名单里，客户端会不认这个默认`)
    if (entry.default && (entry.previous ?? []).includes(entry.default)) throw new StatusInputError(`${tool} 的默认型号 ${entry.default} 不用再写进上一代`)
    const both = (entry.previous ?? []).filter((name) => retired.includes(name))
    if (both.length) throw new StatusInputError(`${tool} 的 ${both.join('、')} 既写在上一代又写在下架名单里，二选一`)
  }
  return Object.keys(next).length ? next : undefined
}

/**
 * maintenance: 'on' | 'off' | 'keep'。message / until 只在打开维护时有意义；
 * 关掉维护时整段删掉，下次打开从干净的一段开始。
 */
function applyStatusChanges(current, changes, now = new Date()) {
  const next = { ...current }
  const mode = changes.maintenance ?? 'keep'
  if (!['on', 'off', 'keep'].includes(mode)) throw new StatusInputError(`维护开关只能是 on / off / keep：${mode}`)
  if (mode === 'off') {
    delete next.maintenance
  } else if (mode === 'on') {
    const maintenance = { active: true }
    const message = normalizeMessage(changes.message)
    if (message) maintenance.message = message
    const until = normalizeUntil(changes.until, now)
    if (until) maintenance.until = until
    next.maintenance = maintenance
  } else if (String(changes.message ?? '').trim() || String(changes.until ?? '').trim()) {
    throw new StatusInputError('只有打开维护时才能填说明和结束时间')
  }
  const withdrawals = applyBadVersions(next.badVersions, changes['bad-versions'], next.badVersionPlatforms)
  const badVersions = withdrawals.versions
  if (badVersions === undefined || (Array.isArray(badVersions) && badVersions.length === 0)) delete next.badVersions
  else next.badVersions = badVersions
  if (withdrawals.platforms === undefined || !next.badVersions) delete next.badVersionPlatforms
  else next.badVersionPlatforms = withdrawals.platforms
  const rollout = applyRollout(next.rollout, changes.rollout)
  if (rollout === undefined) delete next.rollout
  else next.rollout = rollout
  const publishedVersions = String(changes['published-versions'] ?? '').split(/\s+/).filter(Boolean)
  // 「0.2.21@mac-x64」只拦 Intel 版的 Mac 包。0.2.19 及以前的客户端不认平台、对所有平台都拦，所以仍要
  // 不高于每个平台正在发的版本，被拦的人才都有新版本可装。
  const minimumInput = splitReleasePlatforms(changes['minimum-version'])
  const minimumVersion = applyMinimumVersion(next.minimumVersion, minimumInput.value, publishedVersions)
  if (minimumInput.platforms && typeof minimumVersion === 'string') {
    assertPlatformsReachClients(minimumVersion, minimumInput.platforms, 'minimum', String(changes['minimum-version']).trim())
  }
  if (minimumVersion === undefined) delete next.minimumVersion
  else next.minimumVersion = minimumVersion
  if (minimumVersion === undefined || (minimumInput.value && !minimumInput.platforms)) delete next.minimumVersionPlatforms
  else if (minimumInput.platforms) next.minimumVersionPlatforms = minimumInput.platforms
  const toolRouteRewrite = changes['tool-route-rewrite'] ?? 'keep'
  if (!['keep', 'targeted', 'merge'].includes(toolRouteRewrite)) throw new StatusInputError(`换线路改配置的方式只能是 keep / targeted / merge：${toolRouteRewrite}`)
  // 缺省就是只改地址（xm 三线路 C9）；只有切回整份重写时才写这个字段，切回来时整个删掉。
  if (toolRouteRewrite === 'targeted') delete next.toolRouteRewrite
  else if (toolRouteRewrite === 'merge') next.toolRouteRewrite = 'merge'
  const accountGroups = applyAccountGroups(next.accountGroups, changes['account-groups'])
  if (accountGroups === undefined) delete next.accountGroups
  else next.accountGroups = accountGroups
  const cliModels = applyCliModels(next.cliModels, changes['cli-models'])
  if (cliModels === undefined) delete next.cliModels
  else next.cliModels = cliModels
  const knownIssues = applyKnownIssues(next.knownIssues, changes['known-issue'], changes['known-issue-scope'])
  if (knownIssues === undefined) delete next.knownIssues
  else next.knownIssues = knownIssues
  const paymentMethodsOff = applyPaymentMethodsOff(next.paymentMethodsOff, changes['payment-methods-off'])
  if (paymentMethodsOff === undefined) delete next.paymentMethodsOff
  else next.paymentMethodsOff = paymentMethodsOff
  const featuresOff = applyFeaturesOff(next.featuresOff, changes['features-off'])
  if (featuresOff === undefined) delete next.featuresOff
  else next.featuresOff = featuresOff
  next.updatedAt = now.toISOString()
  // updatedAt 每次都换，线上那个签名到这里一定对不上了：拿掉，上传前由 service-status-signature.cjs 重新签。
  delete next[SIGNATURE_FIELD]
  // 清完最后一项仍有扩展时，显式写空名单。读取端不能仅凭更新时间信任任意响应。
  const fields = Object.keys(next)
  if (!hasStatusContent(fields) && fields.some(key => !STATUS_FIELDS.has(key)) && hasStatusContent(Object.keys(current))) {
    next.badVersions = []
  }
  const text = `${JSON.stringify(next, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_STATUS_BYTES) throw new StatusInputError('状态文件超过 16 KB，客户端会拒绝读取')
  return next
}

// 0 是手动灰度那一档（docs/SERVICE-STATUS.md「分批放量」）：自动检查一个都不推，
// 「先给 0% 的电脑」读起来像没生效，日志里直接说清谁拿得到。
function summarizeRollout(rollout) {
  if (rollout.percent === 0) return `${rollout.version} 先不自动推，只给自己点「检查更新」的人`
  return `${rollout.version} 先给 ${rollout.percent}% 的电脑`
}

function describeRollout(rollout) {
  if (!isRecord(rollout)) return '分批放量：无（新版本全部放开）'
  const platforms = validReleasePlatforms(rollout.platforms)
  const scope = platforms ? `（只管 ${describePlatforms(platforms)}，别的全放；${PLATFORM_AWARE_CLIENT} 以前的客户端不认平台，对所有平台分批）` : ''
  return `分批放量：${summarizeRollout(rollout)}${scope}`
}

function describeBadVersions(status) {
  if (!Array.isArray(status.badVersions) || status.badVersions.length === 0) return '撤回的版本：无'
  // 照客户端的读法规整以后再说：预览说的得是客户端真会做的。
  const { versions, scoped } = readBadVersions(status.badVersions, status.badVersionPlatforms)
  let any = false
  const parts = [...versions].map((version) => {
    const platforms = scoped.get(version) ?? null
    if (!platforms) return version
    any = true
    return `${version}（只撤 ${describePlatforms(platforms)}）`
  })
  return `撤回的版本：${parts.join('、')}${any ? `（${PLATFORM_AWARE_CLIENT} 以前的客户端不认平台，照旧整版撤回）` : ''}`
}

function describeMinimumVersion(status) {
  if (typeof status.minimumVersion !== 'string') return '最低版本：无'
  const platforms = validReleasePlatforms(status.minimumVersionPlatforms)
  const scope = platforms ? `；只拦 ${describePlatforms(platforms)}，${PLATFORM_AWARE_CLIENT} 以前的客户端不认平台，对所有平台都拦` : ''
  return `最低版本：${status.minimumVersion}（更低的必须先更新，只有 0.2.11 及以后的客户端认${scope}）`
}

function describeAccountGroups(groups) {
  const roles = isRecord(groups) ? ACCOUNT_GROUP_ROLES.filter((role) => Array.isArray(groups[role]) && groups[role].length) : []
  if (roles.length === 0) return '分组对照：无（客户端按写死的名字认）'
  const parts = roles.map((role) => `${ACCOUNT_GROUP_LABELS[role]} 用「${groups[role].join('」，没有再用「')}」`)
  return `分组对照：${parts.join('；')}（只有 0.2.19 及以后的客户端认）`
}

function describeCliModels(models) {
  const tools = isRecord(models) ? CLI_MODEL_TOOLS.filter((tool) => isRecord(models[tool])) : []
  if (tools.length === 0) return '型号表：无（客户端用程序自带的）'
  const parts = tools.map((tool) => {
    const entry = models[tool]
    const fields = []
    if (typeof entry.default === 'string') fields.push(`默认 ${entry.default}`)
    if (Array.isArray(entry.previous) && entry.previous.length) fields.push(`上一代 ${entry.previous.join('、')}`)
    if (Array.isArray(entry.retired) && entry.retired.length) fields.push(`已下架 ${entry.retired.join('、')}`)
    return `${CLI_MODEL_TOOL_LABELS[tool]} ${fields.join('，')}`
  })
  return `型号表：${parts.join('；')}（没写的照程序自带的，只有 0.2.20 及以后的客户端认）`
}

function describeKnownIssues(current) {
  const issues = [...readKnownIssues(current).values()]
  if (issues.length === 0) return '已知问题提示：无'
  const parts = issues.map((issue) => `${KNOWN_ISSUE_PAGE_LABELS[issue.page]}「${issue.message}」${issue.action ? `，带${KNOWN_ISSUE_ACTION_LABELS[issue.action]}按钮` : ''}${describeSwitchScope(issue)}`)
  return `已知问题提示：${parts.join('；')}（只有 ${REMOTE_SWITCH_CLIENT} 及以后的客户端认）`
}

function describePaymentMethodsOff(current) {
  const switches = [...readPaymentMethodsOff(current).values()]
  if (switches.length === 0) return '充值页藏掉的付款方式：无'
  const parts = switches.map((entry) => `${entry.method}${PAYMENT_METHOD_LABELS[entry.method] ? `（${PAYMENT_METHOD_LABELS[entry.method]}）` : ''}${describeSwitchScope(entry)}`)
  return `充值页藏掉的付款方式：${parts.join('、')}（只藏软件里的，网站不受影响；只有 ${REMOTE_SWITCH_CLIENT} 及以后的客户端认）`
}

function describeFeature(feature) {
  const [kind, tool] = feature.split(':')
  if (kind === 'install') return `${FEATURE_TOOL_LABELS[tool]}${/[A-Za-z0-9]$/.test(FEATURE_TOOL_LABELS[tool]) ? ' ' : ''}的安装和更新`
  if (kind === 'launch') return `从星芒打开 ${FEATURE_TOOL_LABELS[tool]}`
  return FEATURE_LABELS[feature]
}

function describeFeaturesOff(current) {
  const switches = [...readFeaturesOff(current).values()]
  if (switches.length === 0) return '关掉的功能：无'
  const parts = switches.map((entry) => `${entry.feature}（${describeFeature(entry.feature)}）${describeSwitchScope(entry)}`)
  return `关掉的功能：${parts.join('、')}（只有 ${REMOTE_SWITCH_CLIENT} 及以后的客户端认）`
}

function describeStatus(status) {
  const lines = []
  const maintenance = isRecord(status.maintenance) && status.maintenance.active === true ? status.maintenance : null
  lines.push(maintenance ? `维护：打开${maintenance.message ? `，说明「${maintenance.message}」` : ''}${maintenance.until ? `，${maintenance.until} 自动结束` : ''}` : '维护：关闭')
  lines.push(describeBadVersions(status))
  lines.push(describeRollout(status.rollout))
  lines.push(describeMinimumVersion(status))
  lines.push(status.toolRouteRewrite === 'merge' ? '换线路时：整份重写工具配置（老办法，只有 0.2.18 及以后的客户端认）' : '换线路时：只改工具配置里的地址')
  lines.push(describeCliModels(status.cliModels))
  lines.push(describeAccountGroups(status.accountGroups))
  lines.push(describeKnownIssues(status.knownIssues))
  lines.push(describePaymentMethodsOff(status.paymentMethodsOff))
  lines.push(describeFeaturesOff(status.featuresOff))
  return lines
}

/**
 * 工作流读更新清单时顺带交来的出包时间：「0.2.19=2026-10-16T18:40:00.000Z 0.2.19=…」，取自各平台
 * latest*.yml 的 releaseDate。同一版本有几份取最新的那份。只用来提醒，读不懂的那一项跳过、不报错。
 */
function parsePublishedDates(input) {
  const dates = new Map()
  for (const token of String(input ?? '').split(/\s+/).filter(Boolean)) {
    const separator = token.indexOf('=')
    if (separator <= 0) continue
    const version = token.slice(0, separator).replace(/^v/i, '')
    const time = Date.parse(token.slice(separator + 1))
    if (!PLAIN_VERSION.test(version) || !Number.isFinite(time)) continue
    dates.set(version, Math.max(dates.get(version) ?? time, time))
  }
  return dates
}

/**
 * #1114：两种改法照样放行，只是多打一行醒目提示，让批准的人看清自己批的是什么。0.2.19 那次一次运行
 * 就清掉了「先给两成」、又把最低版本抬到发出去 12 分钟的版本，所有低于它的电脑当天都被强制更新。
 * 服务端先改了、旧版本已经不能用的时候这样做是对的（docs/RELEASING.md），所以不拦。
 * 只看这次真改了最低版本的运行：原样重填一遍，客户那边什么都不变。
 */
function describeStatusWarnings(current, next, changes, now = new Date()) {
  const minimum = next.minimumVersion
  if (typeof minimum !== 'string' || minimum === current.minimumVersion) return []
  const warnings = []
  const releasedAt = parsePublishedDates(changes['published-dates']).get(minimum)
  if (releasedAt !== undefined && now.getTime() - releasedAt < FRESH_RELEASE_MS) {
    const hours = Math.floor((now.getTime() - releasedAt) / (60 * 60 * 1000))
    const age = hours < 1 ? '还不到 1 小时' : `才 ${hours} 小时`
    warnings.push(`最低版本 ${minimum} 的包出来${age}（按更新清单里的出包时间算），还没在客户手里跑满一天。批下去以后，低于它的电脑（0.2.11 及以后）都会被拦着先更新，关了自动更新的也一样；这一版要是有问题，分批放量也停不住，只能撤回。服务端已经先改了、照 docs/RELEASING.md「服务端已经先改了、旧版本不能用了」那几步在测试电脑上演过的，可以批；不然先 Reject，等它跑满一天再设。`)
  }
  const removed = current.rollout
  if (isRecord(removed) && next.rollout === undefined && typeof removed.version === 'string' && typeof removed.percent === 'number' && removed.percent < 100) {
    warnings.push(`这一次把分批放量（原来是「${summarizeRollout(removed)}」）清掉、全部放开，同时又把最低版本设成 ${minimum}：新版本一次就到所有人手上，分批观察这一步等于跳过。不是非这样不可的，先 Reject，分两次跑：先放开观察，再设最低版本。`)
  }
  return warnings
}

// GitHub 的工作流命令按行解析，这几个字符要转义，否则「20%」这类内容可能被吃掉。
function escapeWorkflowCommand(text) {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

/**
 * 预览作业写进运行页面的摘要。service-status 每次都要在 release 环境点批准，而批准发生在发布作业
 * 开跑之前：只打在发布作业里的提示，批的人点下去以后才看得到。预览不碰凭据、不写线上，先跑完，
 * 批的人在同一个页面上看到「批了以后线上是什么样」和提示，再决定批不批。
 */
function buildApprovalSummary(lines, warnings, siteLabel = null) {
  // 0.2.27 起两个站各一份状态文件，按站各算一遍（--site），摘要里分开写。
  const heading = siteLabel === null ? '### 批准以后，线上的状态文件会是这样' : `### 批准以后，${siteLabel}那套包的状态文件会是这样`
  const parts = [heading, '']
  for (const line of lines) parts.push(`- ${line}`)
  parts.push('', '这次要改的功能开关、付款方式和已知问题，发布时要和预览的原签名、待签内容一致，否则停下重新预览。其他内容按发布时线上那份重算。')
  if (warnings.length) {
    parts.push('', '#### ⚠️ 批之前看一眼', '')
    for (const warning of warnings) parts.push(`- ${warning}`)
  }
  return `${parts.join('\n')}\n`
}

function parseArguments(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (!flag.startsWith('--')) throw new StatusInputError(`不认识的参数：${flag}`)
    const value = argv[index + 1]
    if (value === undefined) throw new StatusInputError(`${flag} 缺少取值`)
    options[flag.slice(2)] = value
    index += 1
  }
  return options
}

const SITE_LABELS = Object.freeze({ xm: '星芒站', api: '历史站' })

function main(argv) {
  if (argv[0] === 'sign-switches') return signSwitchesFile(parseArguments(argv.slice(1)))
  const { site, ...options } = parseArguments(argv)
  if (!options.current || !options.output) throw new StatusInputError('用法：service-status.cjs --current <file> --output <file> [--maintenance on|off|keep] [--message …] [--until …] [--bad-versions …] [--rollout …] [--minimum-version …] [--published-versions …] [--published-dates …] [--tool-route-rewrite keep|targeted|merge] [--account-groups …] [--cli-models …] [--known-issue …] [--known-issue-scope …] [--payment-methods-off …] [--features-off …] [--summary <file>] [--site xm|api] [--api-template <file>] [--switches-approval preview|<预览记录>]')
  // 0.2.27 起两个站各一份状态文件。开关的签名也分站，只有不改开关的旧调用可以不带 --site。
  if (site !== undefined && !Object.hasOwn(SITE_LABELS, site)) throw new StatusInputError(`不认识的站：${site}（只认 xm 或 api）`)
  const label = site === undefined ? null : SITE_LABELS[site]
  const prefix = label === null ? '' : `${label}：`
  try {
    // 工作流只在线上返回 404 时删掉这个文件；文件在就必须读得懂。
    const currentText = fs.existsSync(options.current) ? fs.readFileSync(options.current, 'utf8') : null
    const now = new Date()
    // 历史站第一次建文件时可借用星芒站的其他字段，但不能把星芒站的开关带进历史站。
    const template = options['api-template']
    const seeded = site === 'api' && currentText === null && template && fs.existsSync(template)
    const current = seeded ? withoutSwitches(parseCurrentStatus(fs.readFileSync(template, 'utf8'))) : parseCurrentStatus(currentText)
    assertMinimumReleaseSite(site, current, options['minimum-version'], seeded)
    const pinnedKeys = readPinnedPublicKeys()
    const next = prepareStatusForSite(current, options, now, site, pinnedKeys)
    writeStatusFile(options.output, next)
    const lines = describeStatus(next)
    if (label !== null) console.log(`== ${label}那套包`)
    for (const line of lines) console.log(line)
    const warnings = describeStatusWarnings(current, next, options, now)
    // 线上那份撤回名单那几项没签名或签名对不上：这次签上就等于替它们背书，批之前要知道（D85）。
    const signatureWarning = describeLiveSignatureWarning(currentText === null && !seeded ? null : current, pinnedKeys)
    if (signatureWarning) warnings.push(signatureWarning)
    if (seeded) warnings.push('历史站第一次建文件，只从星芒站复制开关以外的内容。')
    if (!hasSwitchesMetadata(current) && hasSwitchesMetadata(next)) {
      warnings.push('首次签本站开关，只用本次填写的三栏替换旧表。请核对没有遗漏仍需停用的项目。')
    } else if (site && hasSwitchesMetadata(current) && next.switchesUpdatedAt === current.switchesUpdatedAt) {
      try {
        assertSignedSwitches(current, site, pinnedKeys)
      } catch {
        warnings.push('线上功能开关不完整或本站验签未通过。本次保留原样，不为它重新签名。')
      }
    }
    for (const warning of warnings) console.log(`::warning::${escapeWorkflowCommand(`${prefix}${warning}`)}`)
    if (options.summary) fs.appendFileSync(options.summary, buildApprovalSummary(lines, warnings, label))
  } catch (error) {
    if (prefix && error instanceof StatusInputError) throw new StatusInputError(`${prefix}${error.message}`)
    throw error
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

module.exports = { LINK_LIKE, STATUS_FIELDS, StatusInputError, applyAccountGroups, applyBadVersions, applyCliModels, applyFeaturesOff, applyKnownIssues, applyMinimumVersion, applyPaymentMethodsOff, applyRollout, applyStatusChanges, buildApprovalSummary, buildServiceSwitchesPayload, signServiceSwitches, describeStatus, describeStatusWarnings, escapeWorkflowCommand, isNonInteractiveCliModel, isReleaseVersion, normalizeMessage, normalizeUntil, parseCurrentStatus, parsePublishedDates, parseReleaseWithdrawals, validReleasePlatforms }
