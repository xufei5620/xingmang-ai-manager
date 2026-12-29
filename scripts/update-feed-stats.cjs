#!/usr/bin/env node
// 统计各版本的星芒有多少台电脑在用（#28），只在 GitHub Actions 的 update-feed-stats
// 工作流里跑，步骤见 docs/SERVICE-STATUS.md「看各版本有多少人在用」。
//
// 数据从哪来：0.2.10 起客户端打开时和开着的每 15 分钟读一次更新目录上的
// service-status.json。这个请求走 electron-updater 的会话，User-Agent 是 Electron
// 默认那一串，里面带着「xingmang-ai-manager/0.2.15 Chrome/… Electron/…」（package.json 的 name；
// 发给自家站点的请求才带这一段，见 electron/third-party-user-agent.ts）；latest.yml 的
// 请求 UA 是 electron-builder，不带版本，所以版本只能数状态文件，更新清单只拿来按来源 IP
// 看一台电脑新版出来以后查过更新没有。更新目录挂在 Cloudflare
// 上，这里拿只读的 Analytics 令牌查 GraphQL Analytics API，按 UA 和来源 IP 分组。
//
// 来源 IP 只在内存里拿来去重；仓库公开，任何输出（日志、Job Summary）里都只有按版本
// 和系统汇总后的占比，没有 IP。台数只有一处：每天打卡数出来的「每天多少台」（2026-11-21 yoyo 定的，
// 直接写在运行页上）；按 IP 数的「电脑」会多算、不是台数，那几节只写比例。
//
// 下过新版安装包的电脑后来怎样：自动更新从同一个目录下安装包，按来源 IP 和系统把
// 「哪个小时下的」和「之后读状态文件时是哪个版本」对上，分成装上了、还在旧版、没再出现。
// 0.2.18 起 Windows 走洛杉矶线路时更新和状态文件都改读 xm-direct.solov.cc，Cloudflare
// 看不到，口径写在报告里。
//
// 每天打卡（匿名使用统计）：0.2.23 起开着这一项的客户端每天最多发成一条，内容整个写在更新目录 stats/
// 下面的地址里（electron/usage-stats.ts），一天一条就是一台电脑。这一项不查 IP，只按地址分；
// Windows 走洛杉矶线路的也先发到这里，补上面数不到的那一块。按 IP 数的「电脑」会把一台算成好几台
// （服务端 11-21 拿日志核过：走代理换出口、换网络都算新的一台），要台数只看打卡。
//
// 两个站（0.2.27 起，yoyo 2026-12-03 选「两包」）：星芒站那套包读 /xingmang-manager/，历史站那套读
// /xingmang-manager-api/，文件名一样、只差目录。工作流按站各数一次（--site）。每天打卡两套包都发到
// /xingmang-manager/stats/ 下面（electron/usage-stats.ts 的地址是写死的），只在星芒站那一份里数。
const { compareReleaseVersions } = require('./update-release-utils.cjs')

const API_ORIGIN = 'https://api.cloudflare.com'
const ZONE_NAME = 'shenfengwl.fun'
const STATUS_PATH = '/xingmang-manager/service-status.json'
// 自动更新下的安装包：Windows 是 Setup.exe，Mac 是 zip（dmg 是手动下的）。Mac 发出去的名字带芯片名
// （scripts/macos-artifact-names.cjs），改名之前发的版本是 electron-builder 原名，两种都认。Linux 还没对外发。
const INSTALLER_PATH_PATTERN = '/xingmang-manager/XingMang-AI-Manager-%'
const INSTALLER_PATH = /^\/xingmang-manager\/XingMang-AI-Manager-(\d{1,6}\.\d{1,6}\.\d{1,6})-(Setup\.exe|(?:Apple-Silicon-arm64|Intel-x64|arm64|x64)\.zip)$/
// electron-updater 每次查更新都先读更新清单：Windows 是 latest.yml，Mac 是 latest-mac.yml。
const MANIFEST_PATH_PATTERN = '/xingmang-manager/latest%.yml'
const MANIFEST_PATH = /^\/xingmang-manager\/latest(-mac)?\.yml$/
// 每天打卡（匿名使用统计，electron/usage-stats.ts 的 buildUsageStatsPath）：0.2.23 起的星芒开着这项时
// 每天最多发成一条，内容整个写在地址里。下面几张缩写表和那边一一对应，改一边要改另一边；
// 两边的测试都读 scripts/fixtures/usage-stats-path.txt 这份样例，对不上当场就红。
const USAGE_PATH_PATTERN = '/xingmang-manager/stats/v1/%'
const USAGE_PATH_PREFIX = '/xingmang-manager/stats/v1/'
// 上面认路径的几处都按星芒站目录写；数历史站时查它的目录，读回来的路径先换成星芒站目录的写法再认，
// 别的一行不用改。跟 service-status.cjs、publish-guard.cjs 里的叫法一样。
const FEED_PREFIX = '/xingmang-manager/'
const SITE_FEEDS = {
  xm: { site: 'xm', label: '星芒站', prefix: FEED_PREFIX },
  api: { site: 'api', label: '历史站', prefix: '/xingmang-manager-api/' },
}
const USAGE_SEGMENT_LETTERS = ['d', 'a', 'o', 'c', 'k', 'r', 'u', 's', 't', 'i', 'f', 'h']
const USAGE_APP_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,30})?$/
const USAGE_TOOL_VERSION = /^\d{1,6}(?:\.\d{1,6}){0,3}(?:-[0-9A-Za-z.]{1,30})?$/
const USAGE_INSTALL_TARGETS = [
  ['cc', 'Claude Code'], ['cx', 'Codex'], ['gk', 'Grok'], ['cdx', 'Codex 桌面端'], ['cd', 'Claude 桌面端'],
  ['wb', 'WorkBuddy'], ['oc', 'OpenCode'], ['nd', 'Node.js'], ['gt', 'Git'], ['py', 'Python'],
]
// 对应 electron/install-failure-codes.ts。旧路径只认识上面的工具，这张表只解可选明细。
const INSTALL_DETAIL_TOOLS = new Map([...USAGE_INSTALL_TARGETS, ['ds', 'DeepSeek'], ['ag', 'Antigravity'], ['agd', 'Antigravity 桌面端']])
const INSTALL_STEPS = new Map([
  ['ck', '检查电脑'], ['dl', '下载'], ['vf', '核对'], ['in', '安装'], ['cf', '配置'], ['op', '打开'],
])
const INSTALL_REASONS = new Map([
  ['net', '连不上下载地址'], ['cut', '下载中断'], ['perm', '没有权限'], ['blk', '被安全软件或系统策略拦截'],
  ['disk', '磁盘空间不足'], ['hash', '核对未通过'], ['node', '缺少可用的 Node.js'], ['os', '系统版本不支持'],
  ['time', '超时'], ['busy', '正在安装或文件被占用'], ['unk', '原因不明'],
])
const APPX_TOOLS = ['cdx', 'cd']
const APPX_RESULTS = new Set(['ok', 'net', 'cut', 'perm', 'blk', 'disk', 'hash', 'os', 'time', 'busy', 'unk'])
// 与 electron/problem-reports/codes.ts 对齐。安装和更新工具仍只认 INSTALL_REASONS。
const PROBLEM_REASONS = new Set([
  ...INSTALL_REASONS.keys(), 'miss', 'cfg', 'auth', 'cert', 'proxy', 'store', 'lang', 'write', 'crash', 'hang',
])
const USAGE_UPDATE_STEPS = [['chk', '星芒更新：检查失败'], ['dl', '星芒更新：下载失败'], ['ins', '星芒更新：安装失败']]
const USAGE_HANGS = [
  ['w', '窗口没响应'], ['s', '整个界面卡住 2 秒以上'], ['ps', '付款页 10 秒以上才打开'], ['pf', '付款页没打开'], ['e', '上次意外退出（闪退）'],
]
const USAGE_CATEGORIES = [['mac', '电脑本身（磁盘、权限、文件被占用）'], ['crt', '安全证书'], ['net', '网络'], ['src', '下载源那边出错'], ['oth', '其他']]
const USAGE_TOOLS = [
  ['cc', 'Claude Code', 'version'], ['cx', 'Codex', 'version'], ['gk', 'Grok', 'version'], ['gm', 'Gemini CLI（已下线，老客户留着的）', 'flag'],
  ['cdx', 'Codex 桌面端', 'flag'], ['cd', 'Claude 桌面端', 'flag'], ['wb', 'WorkBuddy', 'flag'], ['oc', 'OpenCode', 'flag'],
]
const USAGE_ACCOUNTS = [['xm', '星芒账号'], ['api', '历史账号'], ['no', '没登录']]
const USAGE_ROUTES = [['a2', '自动，正在走线路2'], ['a1', '自动，正在走线路1'], ['m2', '固定线路2'], ['m1', '固定线路1'], ['x', '看不出']]
const USAGE_ARCHES = [['x64', 'x64'], ['arm64', 'arm64'], ['ia32', '32 位'], ['x', '看不出']]
// 打卡跟这一版一起发（0.2.22 是热修，没带）；更早的版本不打卡，算覆盖率按它分。
const USAGE_FIRST_VERSION = '0.2.23'
const REQUEST_TIMEOUT_MS = 30 * 1000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_DAYS = 31
const DEFAULT_MAX_DURATION_SECONDS = 24 * 60 * 60
const DEFAULT_PAGE_SIZE = 10000
// 一段时间里的分组条数顶到上限就对半拆开重查；拆到这么短还顶满，说明不是星芒的流量。
const MIN_WINDOW_MS = 10 * 60 * 1000
// Cloudflare 按查询那一刻算「最早能查多久以前」，留几分钟余量免得卡在边上被拒。
const RETENTION_MARGIN_MS = 10 * 60 * 1000
// 电脑少于这么多台时提醒比例只能粗看；只说「不到」，不暴露具体台数。
const SMALL_SAMPLE = 20
const PLATFORMS = [['windows', 'Windows'], ['mac', 'Mac'], ['linux', 'Linux'], ['other', '其他']]

class StatsError extends Error {}

function siteFeedOf(site) {
  if (!Object.hasOwn(SITE_FEEDS, site)) throw new StatsError(`不认识的站：${site}（只认 xm 或 api）`)
  return SITE_FEEDS[site]
}

// 历史站目录下的路径换成星芒站目录的写法；别的原样。
function canonicalFeedPath(path, feed) {
  if (feed.prefix === FEED_PREFIX || typeof path !== 'string' || !path.startsWith(feed.prefix)) return path
  return `${FEED_PREFIX}${path.slice(feed.prefix.length)}`
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseDays(value) {
  const text = String(value ?? '').trim()
  if (!/^\d{1,2}$/.test(text) || Number(text) < 1 || Number(text) > MAX_DAYS) {
    throw new StatsError(`统计天数要填 1 到 ${MAX_DAYS} 之间的整数`)
  }
  return Number(text)
}

// 令牌只会出现在 Authorization 头里；先挡掉换行之类，免得拼出第二个请求头。
function validateToken(token) {
  if (typeof token !== 'string' || !token) {
    throw new StatsError('仓库 Secrets 里没有 CLOUDFLARE_ANALYTICS_TOKEN，做法见 docs/SERVICE-STATUS.md「看各版本有多少人在用」')
  }
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) {
    throw new StatsError('CLOUDFLARE_ANALYTICS_TOKEN 的格式不对，可能粘贴时多了空格或换行，重新粘一次')
  }
  return token
}

async function readBoundedText(response) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new StatsError('Cloudflare API 返回的内容太大')
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new StatsError('Cloudflare API 返回的内容太大')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function describeApiErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) return ''
  return errors
    .map((entry) => (isRecord(entry) && typeof entry.message === 'string' ? entry.message : ''))
    .filter(Boolean)
    .join('；')
    .slice(0, 500)
}

// 只连 api.cloudflare.com，不跟随重定向：带着令牌被跳去别的主机就等于把令牌交出去。
function createApiClient(token, fetchImpl) {
  async function request(pathname, init) {
    const url = new URL(pathname, API_ORIGIN)
    if (url.origin !== API_ORIGIN) throw new StatsError('只允许请求 Cloudflare API')
    let response
    try {
      response = await fetchImpl(url.href, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { ...init.headers, accept: 'application/json', authorization: `Bearer ${token}` },
      })
    } catch (error) {
      const reason = error instanceof Error && error.name === 'TimeoutError' ? '超时' : '网络错误'
      throw new StatsError(`连不上 Cloudflare API（${reason}），过几分钟重跑`)
    }
    const text = await readBoundedText(response)
    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw new StatsError(`Cloudflare API 返回的不是 JSON（HTTP ${response.status}）`)
    }
    if (response.status === 401 || response.status === 403) {
      const detail = isRecord(body) ? describeApiErrors(body.errors) : ''
      throw new StatsError(`令牌被 Cloudflare 拒绝（HTTP ${response.status}${detail ? `：${detail}` : ''}）。看看令牌是不是过期或被删了，权限要有 Zone / Analytics / Read 和 Zone / Zone / Read`)
    }
    if (!response.ok || !isRecord(body)) {
      const detail = isRecord(body) ? describeApiErrors(body.errors) : ''
      throw new StatsError(`Cloudflare API 出错（HTTP ${response.status}${detail ? `：${detail}` : ''}）`)
    }
    return body
  }

  return {
    get(pathname) {
      return request(pathname, { method: 'GET', headers: {} })
    },
    post(pathname, payload) {
      return request(pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    },
  }
}

async function resolveZoneId(client) {
  const body = await client.get(`/client/v4/zones?name=${encodeURIComponent(ZONE_NAME)}`)
  if (body.success === false) throw new StatsError(`Cloudflare 没列出域名：${describeApiErrors(body.errors) || '没给原因'}`)
  const zones = Array.isArray(body.result) ? body.result : []
  const zone = zones.find((entry) => isRecord(entry) && entry.name === ZONE_NAME)
  // 令牌缺 Zone / Zone / Read 时 Cloudflare 不报错，只回一个空列表。
  if (!zone) throw new StatsError(`令牌看不到 ${ZONE_NAME} 这个域名。去 Cloudflare 编辑这个令牌：权限里要有 Zone / Zone / Read（只有 Zone / Analytics / Read 不够），Zone Resources 要选 ${ZONE_NAME}`)
  if (typeof zone.id !== 'string' || !/^[0-9a-f]{32}$/.test(zone.id)) throw new StatsError('Cloudflare 返回的域名编号格式不对')
  return zone.id
}

async function queryGraphql(client, query, variables) {
  const body = await client.post('/client/v4/graphql', { query, variables })
  const detail = describeApiErrors(body.errors)
  if (detail) throw new StatsError(`Cloudflare 统计接口拒绝了这次查询：${detail}`)
  const zones = isRecord(body.data) && isRecord(body.data.viewer) ? body.data.viewer.zones : null
  if (!Array.isArray(zones) || !isRecord(zones[0])) throw new StatsError('Cloudflare 统计接口没返回这个域名的数据，令牌要有 Zone / Analytics / Read')
  return zones[0]
}

const SETTINGS_QUERY = `query ($zoneTag: string) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      settings {
        httpRequestsAdaptiveGroups { enabled maxDuration notOlderThan maxPageSize availableFields }
      }
    }
  }
}`

// Cloudflare 把可用字段写成 dimensions_userAgent 这样，前缀是字段所在的分组。
function hasField(fields, name) {
  return fields.some((field) => typeof field === 'string' && (field === name || field.endsWith(`_${name}`) || field.endsWith(`.${name}`)))
}

// 套餐不同，能查多久以前、一次能查多长、能按哪些字段分组都不一样（免费版尤其短），
// 每次都先问 Cloudflare，而不是在这里写死。
async function readDatasetLimits(client, zoneTag, { requireUserAgent = true } = {}) {
  const zone = await queryGraphql(client, SETTINGS_QUERY, { zoneTag })
  const settings = isRecord(zone.settings) ? zone.settings.httpRequestsAdaptiveGroups : null
  if (!isRecord(settings)) throw new StatsError('Cloudflare 没告诉这个域名的统计能查多久，没法往下查')
  if (settings.enabled === false) throw new StatsError('这个域名的套餐不提供按请求分组的统计，版本分布查不了')
  const fields = Array.isArray(settings.availableFields) ? settings.availableFields : null
  if (requireUserAgent && fields && !hasField(fields, 'userAgent')) {
    // 字段名是 Cloudflare 的统计口径，不含任何访问数据；列出来才知道这个套餐还能按什么分。
    throw new StatsError(`这个域名的套餐不能按 User-Agent 分组，版本分布查不了。这个套餐能用的字段：${fields.filter((field) => typeof field === 'string').join(', ').slice(0, 3000)}`)
  }
  if (!Number.isSafeInteger(settings.notOlderThan) || settings.notOlderThan <= 0) throw new StatsError('Cloudflare 没告诉这个域名的统计能查多久以前')
  const maxDuration = Number.isSafeInteger(settings.maxDuration) && settings.maxDuration > 0 ? settings.maxDuration : DEFAULT_MAX_DURATION_SECONDS
  const pageSize = Number.isSafeInteger(settings.maxPageSize) && settings.maxPageSize > 0 ? Math.min(settings.maxPageSize, DEFAULT_PAGE_SIZE) : DEFAULT_PAGE_SIZE
  return {
    notOlderThanMs: settings.notOlderThan * 1000,
    maxDurationMs: maxDuration * 1000,
    pageSize,
    withIp: !fields || hasField(fields, 'clientIP'),
    withHour: !fields || hasField(fields, 'datetimeHour'),
    withPath: !fields || hasField(fields, 'clientRequestPath'),
    withQuery: Boolean(fields && hasField(fields, 'clientRequestQuery')),
    withStatus: !fields || hasField(fields, 'edgeResponseStatus'),
  }
}

// 统计结束在这一分钟的开头，往前推 days 天；比 Cloudflare 留的更早的部分截掉。
function planWindow(now, days, limits) {
  const end = Math.floor(now.getTime() / 60000) * 60000
  return planWindowSince(now, end - days * 24 * 60 * 60 * 1000, limits)
}

// 从 from 那一分钟的开头统计到现在这一分钟的开头（放量体检从新版发出去那一刻算起）。
function planWindowSince(now, from, limits) {
  const end = Math.floor(now.getTime() / 60000) * 60000
  const earliest = now.getTime() - limits.notOlderThanMs + RETENTION_MARGIN_MS
  const requested = Math.floor(from / 60000) * 60000
  const start = Math.max(requested, Math.ceil(earliest / 60000) * 60000)
  if (start >= end) throw new StatsError('Cloudflare 留的统计太短，查不出任何一段')
  const pieces = []
  for (let from = start; from < end; from += limits.maxDurationMs) pieces.push({ start: from, end: Math.min(from + limits.maxDurationMs, end) })
  return { start, end, clamped: start > requested, pieces }
}

function formatApiTime(milliseconds) {
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function buildGroupsQuery(pageSize, dimensions) {
  return `query ($zoneTag: string, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      httpRequestsAdaptiveGroups(limit: ${pageSize}, filter: $filter) {
        count
        avg { sampleInterval }
        dimensions { ${dimensions.join(' ')} }
      }
    }
  }
}`
}

// 状态码 Cloudflare 给的是数字，别的维度都是字符串。
function validDimension(name, value) {
  if (name === 'clientRequestQuery' && value == null) return true
  return name === 'edgeResponseStatus' ? Number.isSafeInteger(value) && value >= 100 && value <= 599 : typeof value === 'string'
}

function parseGroupRows(zone, dimensionNames, includeProblems = false) {
  const groups = zone.httpRequestsAdaptiveGroups
  if (!Array.isArray(groups)) throw new StatsError('Cloudflare 统计接口返回的分组格式不对')
  return groups.map((group) => {
    const dimensions = isRecord(group) && isRecord(group.dimensions) ? group.dimensions : null
    if (!dimensions || !Number.isSafeInteger(group.count) || group.count < 0 || dimensionNames.some((name) => !validDimension(name, dimensions[name]))) {
      throw new StatsError('Cloudflare 统计接口返回的分组格式不对')
    }
    const time = dimensionNames.includes('datetimeHour') ? Date.parse(dimensions.datetimeHour) : null
    if (Number.isNaN(time)) throw new StatsError('Cloudflare 统计接口返回的分组格式不对')
    const sampleInterval = isRecord(group.avg) && typeof group.avg.sampleInterval === 'number' && group.avg.sampleInterval >= 1 ? group.avg.sampleInterval : 1
    const path = dimensions.clientRequestPath ?? null
    const details = path && dimensionNames.includes('clientRequestQuery')
      ? parseUsageQuery(dimensions.clientRequestQuery, path.length) : null
    if (includeProblems) return { count: group.count, sampleInterval, path, problemCounts: details?.problemCounts ?? [] }
    return {
      count: group.count,
      sampleInterval,
      userAgent: dimensions.userAgent ?? null,
      clientIP: dimensions.clientIP ?? null,
      path,
      ...(details?.installDetails ? { installDetails: details.installDetails } : {}),
      ...(details?.appxResults ? { appxResults: details.appxResults } : {}),
      status: dimensions.edgeResponseStatus ?? null,
      time,
    }
  })
}

function statusQuery(limits, feed = SITE_FEEDS.xm) {
  return {
    label: '状态文件',
    feed,
    filter: { clientRequestPath: `${feed.prefix}${STATUS_PATH.slice(FEED_PREFIX.length)}` },
    dimensions: ['userAgent', ...(limits.withIp ? ['clientIP'] : []), ...(limits.withIp && limits.withHour ? ['datetimeHour'] : [])],
  }
}

// 要对上「哪台电脑下过」，非得有来源 IP、请求路径和小时；套餐给不全就不查这一项。
function installerQuery(limits, feed = SITE_FEEDS.xm) {
  if (!limits.withIp || !limits.withHour || !limits.withPath) return null
  return {
    label: '安装包',
    feed,
    filter: { clientRequestPath_like: `${feed.prefix}${INSTALLER_PATH_PATTERN.slice(FEED_PREFIX.length)}`, edgeResponseStatus_lt: 400 },
    dimensions: ['clientRequestPath', 'clientIP', 'datetimeHour'],
  }
}

// 和安装包一样要来源 IP、路径和小时才对得上电脑，只在查安装包的时候一起查。
function manifestQuery(feed = SITE_FEEDS.xm) {
  return {
    label: '更新清单',
    feed,
    filter: { clientRequestPath_like: `${feed.prefix}${MANIFEST_PATH_PATTERN.slice(FEED_PREFIX.length)}`, edgeResponseStatus_lt: 400 },
    dimensions: ['clientRequestPath', 'clientIP', 'datetimeHour'],
  }
}

// 被拒的请求（状态码 400 以上）只按路径和状态码分：不用对上电脑，不带 IP。上面两项只数没被拒的，
// Mac 查更新时要是被这边拒了，在那里就成了「没见查过」，得在这里看。每天打卡的地址（stats/ 下面）
// 本来就是 404，也会落进这一项，按路径认不出是哪类更新请求，直接跳过。
function failedRequestQuery(feed = SITE_FEEDS.xm) {
  return {
    label: '被拒的请求',
    feed,
    filter: { clientRequestPath_like: `${feed.prefix}%`, edgeResponseStatus_geq: 400 },
    dimensions: ['clientRequestPath', 'edgeResponseStatus'],
  }
}

// 每天打卡只按地址分：内容整个在地址里，一台电脑一天一条，不用 IP 也不用小时。
function usageQuery(limits, withDetails = false) {
  if (!limits.withPath) return null
  return {
    label: '每天打卡',
    filter: { clientRequestPath_like: USAGE_PATH_PATTERN },
    dimensions: withDetails && limits.withQuery ? ['clientRequestPath', 'clientRequestQuery'] : ['clientRequestPath'],
  }
}

async function queryPiece(client, zoneTag, limits, piece, spec) {
  const filter = { datetime_geq: formatApiTime(piece.start), datetime_lt: formatApiTime(piece.end), ...spec.filter }
  const zone = await queryGraphql(client, buildGroupsQuery(limits.pageSize, spec.dimensions), { zoneTag, filter })
  const rows = spec.feed
    ? parseGroupRows(zone, spec.dimensions).map((row) => ({ ...row, path: canonicalFeedPath(row.path, spec.feed) }))
    : parseGroupRows(zone, spec.dimensions, spec.includeProblems)
  if (rows.length < limits.pageSize) return [{ ...piece, rows }]
  // 分组顶到上限说明这一段没取全，对半拆开分别查，保持时间先后。
  const span = piece.end - piece.start
  if (span <= MIN_WINDOW_MS) throw new StatsError(`${formatApiTime(piece.start)} 起十分钟里${spec.label}的请求就超过 ${limits.pageSize} 组，不像是星芒客户端，先去 Cloudflare 后台看看`)
  const middle = piece.start + Math.floor(span / 2 / 60000) * 60000
  return [
    ...await queryPiece(client, zoneTag, limits, { start: piece.start, end: middle }, spec),
    ...await queryPiece(client, zoneTag, limits, { start: middle, end: piece.end }, spec),
  ]
}

function platformOf(userAgent) {
  if (/Windows NT/.test(userAgent)) return 'windows'
  if (/Macintosh|Mac OS X/.test(userAgent)) return 'mac'
  if (/Linux/.test(userAgent)) return 'linux'
  return 'other'
}

// 匹配 Electron 默认 UA 里「程序名/版本 Chrome/… Electron/…」那一段。只认它后面的版本号和
// Chrome、Electron，不认程序名：程序名哪天换了（比如加上中文的 productName），这里照样数得出来。
function classifyUserAgent(userAgent) {
  const match = /\/(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?) Chrome\/[\d.]+ Electron\/[\d.]+/.exec(userAgent)
  return match ? { version: match[1], platform: platformOf(userAgent) } : null
}

// 一台电脑的 IPv6 临时地址隔一阵就换（系统的隐私扩展），同一台前后两次请求的地址常常不同；
// 网段前 64 位在同一个网络里不变。所以 IPv6 按 /64 网段算一个出口，和 IPv4 一个公网地址算一个出口
// 是同样的口径：同一个出口后面的几台电脑算一台。
function networkOf(address) {
  if (typeof address !== 'string' || !address.includes(':')) return address
  const mappedIpv4 = /^(?:0{0,4}:){0,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address.replace(/^::/, '0:'))
  if (mappedIpv4) return mappedIpv4[1]
  const [head, tail = null] = address.toLowerCase().split('::')
  const headGroups = head ? head.split(':') : []
  const tailGroups = tail ? tail.split(':') : []
  const groups = tail === null ? headGroups : [...headGroups, ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'), ...tailGroups]
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

function machineKey(platform, address) {
  return `${platform}\n${networkOf(address)}`
}

// 有小时就按小时排先后；没有就按所在那一段排（pieces 本来就按时间先后）。
function readTime(row, piece, index) {
  if (Number.isFinite(row.time)) return row.time
  return Number.isFinite(piece.start) ? piece.start : index
}

/**
 * pieces 必须按时间先后排好。每台电脑（来源 IP + 系统）只算它最后出现的那个小时（查不到
 * 小时就是那一段）里的版本；同一时间里出现两个版本取高的那个（多半是这时候升了级）。
 * 键里有 IP，只在脚本里用，不往外交。
 */
function latestClientPerMachine(pieces) {
  const latest = new Map()
  pieces.forEach((piece, index) => {
    for (const row of piece.rows) {
      const client = classifyUserAgent(row.userAgent)
      if (!client) continue
      const key = machineKey(client.platform, row.clientIP)
      const time = readTime(row, piece, index)
      const previous = latest.get(key)
      if (!previous || time > previous.time || (time === previous.time && compareReleaseVersions(client.version, previous.version) > 0)) {
        latest.set(key, { ...client, time })
      }
    }
  })
  return latest
}

/** 按电脑的版本分布（规则见 latestClientPerMachine）和按请求的版本分布。返回值里没有 IP。 */
function aggregateStats(pieces, withIp) {
  const requests = new Map()
  let unrecognized = 0
  let sampleInterval = 1
  for (const piece of pieces) {
    for (const row of piece.rows) {
      sampleInterval = Math.max(sampleInterval, row.sampleInterval)
      const client = classifyUserAgent(row.userAgent)
      if (!client) {
        unrecognized += row.count
        continue
      }
      requests.set(client.version, (requests.get(client.version) || 0) + row.count)
    }
  }
  const machines = new Map()
  if (withIp) {
    for (const client of latestClientPerMachine(pieces).values()) {
      const counts = machines.get(client.version) || { windows: 0, mac: 0, linux: 0, other: 0 }
      counts[client.platform] += 1
      machines.set(client.version, counts)
    }
  }
  return { withIp, machines, requests, unrecognized, sampleInterval }
}

function parseInstallerPath(path) {
  const match = typeof path === 'string' ? INSTALLER_PATH.exec(path) : null
  return match ? { version: match[1], platform: match[2] === 'Setup.exe' ? 'windows' : 'mac' } : null
}

function readInstallerDownloads(installerPieces) {
  let sampleInterval = 1
  const downloads = []
  for (const piece of installerPieces) {
    for (const row of piece.rows) {
      const installer = parseInstallerPath(row.path)
      if (!installer || !Number.isFinite(row.time)) continue
      sampleInterval = Math.max(sampleInterval, row.sampleInterval)
      downloads.push({ ...installer, key: machineKey(installer.platform, row.clientIP), time: row.time, sampleInterval: row.sampleInterval })
    }
  }
  return { downloads, sampleInterval }
}

function parseManifestPath(path) {
  const match = typeof path === 'string' ? MANIFEST_PATH.exec(path) : null
  return match ? { platform: match[1] ? 'mac' : 'windows' } : null
}

/**
 * 每台电脑（来源 IP + 系统）最后一次读更新清单的那个小时，和按抽样倍数折算的读了几次（estimated）。
 * 键里有 IP，只在脚本里用。
 */
function readManifestChecks(manifestPieces) {
  let sampleInterval = 1
  const latest = new Map()
  const estimated = new Map()
  for (const piece of manifestPieces) {
    for (const row of piece.rows) {
      const manifest = parseManifestPath(row.path)
      if (!manifest || !Number.isFinite(row.time)) continue
      sampleInterval = Math.max(sampleInterval, row.sampleInterval)
      const key = machineKey(manifest.platform, row.clientIP)
      const seen = latest.get(key)
      if (seen === undefined || row.time > seen) latest.set(key, row.time)
      estimated.set(key, (estimated.get(key) || 0) + row.count * row.sampleInterval)
    }
  }
  return { latest, estimated, sampleInterval }
}

/** 每台电脑这段时间读状态文件的次数，按抽样倍数折算。键里有 IP，只在脚本里用。 */
function estimateStatusReads(statusPieces) {
  const reads = new Map()
  for (const piece of statusPieces) {
    for (const row of piece.rows) {
      const client = classifyUserAgent(row.userAgent)
      if (!client) continue
      const key = machineKey(client.platform, row.clientIP)
      reads.set(key, (reads.get(key) || 0) + row.count * row.sampleInterval)
    }
  }
  return reads
}

/** 这段时间里被下过的版本，新的在前。 */
function downloadedVersions(installerPieces) {
  return sortVersionsDescending(new Set(readInstallerDownloads(installerPieces).downloads.map((download) => download.version)))
}

// 下好以后星芒不再定时查（electron/main.ts 里 downloaded 阶段跳过例行检查），重开时用缓存里那份、也不再下。
// 同一台隔了这么久又下同一版，多半是上一次没下完或没过校验，回头重下的（推测）。一次下载跨了整点不算。
const REDOWNLOAD_GAP_MS = 2 * 60 * 60 * 1000

/**
 * 看这段时间里被下过的某一版（缺省是最高的那版）。每台电脑（来源 IP + 系统）从它第一次下那个小时往后看：
 * 那之后以这个版本（或更高）读过状态文件算装上了；没有，但晚于那个小时还以旧版本读过，算还没装上；
 * 都没有就是没再出现。还没装上的里面，隔了两小时以上又下过这一版的另记 redownloaded。
 * 返回值里只有各系统的台数，没有 IP。
 */
function summarizeInstallerDownloads(statusPieces, installerPieces, followed = undefined) {
  const { downloads, sampleInterval } = readInstallerDownloads(installerPieces)
  const version = followed === undefined ? sortVersionsDescending(new Set(downloads.map((download) => download.version)))[0] ?? null : followed
  const downloadedAt = new Map()
  const lastDownloadedAt = new Map()
  for (const download of downloads) {
    if (download.version !== version) continue
    const previous = downloadedAt.get(download.key)
    if (previous === undefined || download.time < previous) downloadedAt.set(download.key, download.time)
    const last = lastDownloadedAt.get(download.key)
    if (last === undefined || download.time > last) lastDownloadedAt.set(download.key, download.time)
  }
  const installed = new Set()
  const pending = new Set()
  for (const piece of statusPieces) {
    for (const row of piece.rows) {
      const client = classifyUserAgent(row.userAgent)
      if (!client || !Number.isFinite(row.time)) continue
      const key = machineKey(client.platform, row.clientIP)
      const downloaded = downloadedAt.get(key)
      if (downloaded === undefined) continue
      if (compareReleaseVersions(client.version, version) >= 0) {
        if (row.time >= downloaded) installed.add(key)
      } else if (row.time > downloaded) {
        // 和下载同一个小时里的旧版本请求可能发生在下载之前，不算。
        pending.add(key)
      }
    }
  }
  const outcomes = {
    windows: { installed: 0, pending: 0, gone: 0, redownloaded: 0 },
    mac: { installed: 0, pending: 0, gone: 0, redownloaded: 0 },
  }
  for (const [key, first] of downloadedAt) {
    const outcome = installed.has(key) ? 'installed' : pending.has(key) ? 'pending' : 'gone'
    const platform = key.slice(0, key.indexOf('\n'))
    outcomes[platform][outcome] += 1
    if (outcome === 'pending' && lastDownloadedAt.get(key) - first >= REDOWNLOAD_GAP_MS) outcomes[platform].redownloaded += 1
  }
  return { version, outcomes, sampleInterval }
}

// 开着的星芒每 3 小时查一次更新（electron/main.ts 的 updateCheckIntervalMs）。比它新的版本第一次被人下到以后，
// 它又开了这么久（两轮检查，加上下载的时间）还没下，才算「有机会下却没下」。
const DOWNLOAD_CHANCE_MS = 6 * 60 * 60 * 1000

/**
 * 最后一次读状态文件时还低于这段时间里最新那版的电脑，这段时间里从这里请求过比它自己新的安装包没有。
 * 「下过还停着」是下了没装上（或没下完），「没下过」是根本没去下或下不到；两种的办法不一样，
 * 要不要强制更新先看这个。只按系统和它停在的版本汇总，返回值里没有 IP。
 *
 * 统计时段往往比新版本发出来的时间长：新版还没出（或刚出）时就最后一次出现的电脑没机会下，
 * 算进「没下过」会把下载不通说得比实际严重，单独记在 unexposed 里，不进比例。哪个版本什么时候
 * 「出来」的，按这段时间里第一次有人下到它的那个小时算。
 *
 * 没下过的再看新版出来以后读过更新清单没有（checked）：读过就是查到了新版却没去下（多半关了「自动更新」），
 * 没读过就是开着的时候还没轮到查（或者查的那次没被记下）。
 *
 * Cloudflare 忙的时候抽样记（一次请求只有 1/sampleInterval 的机会被记下），一台只请求一两次
 * 安装包的多半漏记，看到的「下过」只是下限。estimated 把看到的每台按它那几次里最密的抽样
 * 倍数算成几台（一台只请求一次时正好不偏；请求好几次时会估高），和看到的一起给个范围。
 */
function summarizeStaleMachines(statusPieces, installerPieces, manifestPieces = []) {
  const { downloads, sampleInterval } = readInstallerDownloads(installerPieces)
  const checks = readManifestChecks(manifestPieces)
  const byMachine = new Map()
  const firstDownloaded = new Map()
  let target = null
  for (const download of downloads) {
    const list = byMachine.get(download.key) || []
    list.push(download)
    byMachine.set(download.key, list)
    const first = firstDownloaded.get(download.version)
    if (first === undefined || download.time < first) firstDownloaded.set(download.version, download.time)
    if (!target || compareReleaseVersions(download.version, target) > 0) target = download.version
  }
  const versions = new Map()
  const unexposed = { windows: 0, mac: 0 }
  const checkSampleInterval = checks.sampleInterval
  const statusReads = estimateStatusReads(statusPieces)
  const cadence = { windows: { statusReads: 0, manifestReads: 0 }, mac: { statusReads: 0, manifestReads: 0 } }
  if (!target) return { target, versions, unexposed, cadence, sampleInterval, checkSampleInterval }
  for (const [key, client] of latestClientPerMachine(statusPieces)) {
    if (client.platform !== 'windows' && client.platform !== 'mac') continue
    if (compareReleaseVersions(client.version, target) >= 0) continue
    const newer = (byMachine.get(key) || []).filter((download) => compareReleaseVersions(download.version, client.version) > 0)
    // 只看没下过新版的：下好以后星芒就不再定时查，算进来会把数拉低。还没机会下的也算，查得勤不勤和有没有新版无关。
    if (!newer.length) {
      cadence[client.platform].statusReads += statusReads.get(key) || 0
      cadence[client.platform].manifestReads += checks.estimated.get(key) || 0
    }
    const newerOut = newer.length ? null : Math.min(...[...firstDownloaded]
      .filter(([version]) => compareReleaseVersions(version, client.version) > 0)
      .map(([, time]) => time))
    if (newerOut !== null && client.time < newerOut + DOWNLOAD_CHANCE_MS) {
      unexposed[client.platform] += 1
      continue
    }
    const counts = versions.get(client.version) || {
      windows: { downloaded: 0, missing: 0, checked: 0, estimated: 0 },
      mac: { downloaded: 0, missing: 0, checked: 0, estimated: 0 },
    }
    if (newer.length) {
      counts[client.platform].downloaded += 1
      counts[client.platform].estimated += Math.min(...newer.map((download) => download.sampleInterval))
    } else {
      counts[client.platform].missing += 1
      if (checks.latest.get(key) >= newerOut) counts[client.platform].checked += 1
    }
    versions.set(client.version, counts)
  }
  return { target, versions, unexposed, cadence, sampleInterval, checkSampleInterval }
}

// 最新那版刚发出去时大多还没轮到检查，只看它看不出装没装得上，所以连前一版一起看。
const FOLLOWED_VERSIONS = 2

const REQUEST_KINDS = [
  ['macManifest', 'Mac 更新清单（latest-mac.yml）'],
  ['windowsManifest', 'Windows 更新清单（latest.yml）'],
  ['macInstaller', 'Mac 安装包'],
  ['windowsInstaller', 'Windows 安装包'],
  ['status', '状态文件'],
]

function requestKind(path) {
  if (path === STATUS_PATH) return 'status'
  const manifest = parseManifestPath(path)
  if (manifest) return `${manifest.platform}Manifest`
  const installer = parseInstallerPath(path)
  return installer ? `${installer.platform}Installer` : null
}

/**
 * 更新相关的几类请求各被拒了多少（状态码 400 以上），按抽样倍数折算。没被拒的那部分来自前面几次查询：
 * 安装包和更新清单只查了没被拒的；状态文件不分状态码全查了，被拒的要从里面减掉。只有次数，没有 IP。
 */
function summarizeFailedRequests(statusPieces, installerPieces, manifestPieces, failedPieces) {
  const kinds = Object.fromEntries(REQUEST_KINDS.map(([id]) => [id, { ok: 0, failed: 0, codes: new Map() }]))
  for (const piece of failedPieces) {
    for (const row of piece.rows) {
      const kind = requestKind(row.path)
      if (!kind) continue
      const estimate = row.count * row.sampleInterval
      kinds[kind].failed += estimate
      kinds[kind].codes.set(row.status, (kinds[kind].codes.get(row.status) || 0) + estimate)
    }
  }
  for (const piece of [...installerPieces, ...manifestPieces]) {
    for (const row of piece.rows) {
      const kind = requestKind(row.path)
      if (kind) kinds[kind].ok += row.count * row.sampleInterval
    }
  }
  let statusReads = 0
  for (const piece of statusPieces) {
    for (const row of piece.rows) statusReads += row.count * row.sampleInterval
  }
  kinds.status.ok = Math.max(0, statusReads - kinds.status.failed)
  return kinds
}

function summarizeUpdateDownloads(statusPieces, installerPieces, manifestPieces = [], failedPieces = null) {
  return {
    followed: downloadedVersions(installerPieces)
      .slice(0, FOLLOWED_VERSIONS)
      .map((version) => summarizeInstallerDownloads(statusPieces, installerPieces, version)),
    stale: summarizeStaleMachines(statusPieces, installerPieces, manifestPieces),
    failures: failedPieces ? summarizeFailedRequests(statusPieces, installerPieces, manifestPieces, failedPieces) : null,
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

function codesOf(table) {
  return new Set(table.map(([code]) => code))
}

const USAGE_INSTALL_CODES = codesOf(USAGE_INSTALL_TARGETS)
const USAGE_STEP_CODES = codesOf(USAGE_UPDATE_STEPS)
const USAGE_HANG_CODES = codesOf(USAGE_HANGS)
const USAGE_CATEGORY_CODES = codesOf(USAGE_CATEGORIES)

// Never carry the raw query into the report. Old clients omit it, and a
// malformed or future extension must not invalidate a valid daily check-in.
function parseUsageQuery(query, pathLength = 0) {
  // 与 reserveCounts 一样，1500 包括路径和问号。合法的路径和参数都只含 ASCII。
  if (typeof query !== 'string' || pathLength + query.length + (query.startsWith('?') ? 0 : 1) > 1500) return null
  const params = query.replace(/^\?/, '').split('&')
  if (params.length > 3) return null
  let installDetails
  let problemCounts
  let appxResults
  for (const param of params) {
    if (param.startsWith('j=') && !installDetails) {
      installDetails = parseInstallTokens(param.slice(2))
      if (!installDetails.length) return null
    } else if (param.startsWith('p=') && !problemCounts) {
      problemCounts = parseProblemTokens(param.slice(2))
      if (!problemCounts.length) return null
    } else if (param.startsWith('a=') && !appxResults) {
      appxResults = parseAppxTokens(param.slice(2))
      if (!appxResults.length) return null
    } else return null
  }
  return { installDetails, problemCounts, appxResults }
}

function parseInstallDetails(query) {
  return parseUsageQuery(query)?.installDetails ?? []
}

function parseAppxTokens(value) {
  const items = []
  const seen = new Set()
  for (const token of value.split('_')) {
    const parts = token.split('~')
    const [tool, result, count] = parts
    const key = `${tool}~${result}`
    if (parts.length !== 3 || !APPX_TOOLS.includes(tool) || !APPX_RESULTS.has(result)
      || !/^[1-9]\d?$/.test(count) || seen.has(key)) return []
    seen.add(key)
    items.push({ tool, result, count: Number(count) })
  }
  return items
}

function parseInstallTokens(value) {
  if (!/^[a-z0-9~_]+$/.test(value)) return []
  const details = []
  const seen = new Set()
  for (const token of value.split('_')) {
    const parts = token.split('~')
    const [tool, step, reason, count] = parts
    if (parts.length !== 4 || !INSTALL_DETAIL_TOOLS.has(tool) || !INSTALL_STEPS.has(step)
      || !INSTALL_REASONS.has(reason) || !/^[1-9]\d?$/.test(count)) return []
    const label = [INSTALL_DETAIL_TOOLS.get(tool), INSTALL_STEPS.get(step), INSTALL_REASONS.get(reason)].join(' · ')
    if (seen.has(label)) return []
    seen.add(label)
    details.push({ label, count: Number(count) })
  }
  return details
}

// OpenCode 只保留在旧安装明细里。P01、P02 必须有工具和步骤，其他编号允许 app。
function validProblemCode(code) {
  if (code.length > 16) return false
  const parts = code.split('-')
  const [kind, target, stepOrReason, reason] = parts
  const tool = target !== 'oc' && INSTALL_DETAIL_TOOLS.has(target)
  if (kind === 'P01' || kind === 'P02') {
    return parts.length === 4 && tool && INSTALL_STEPS.has(stepOrReason) && INSTALL_REASONS.has(reason)
  }
  return parts.length === 3 && /^P(?:0[3-9]|1[0-7])$/.test(kind)
    && (tool || target === 'app') && PROBLEM_REASONS.has(stepOrReason)
}

function parseProblemTokens(value) {
  const counts = []
  const seen = new Set()
  for (const token of value.split('_')) {
    const fields = token.split('~')
    const [schema, day, version, os, code, count] = fields
    if (fields.length !== 6 || schema !== '1' || count !== '1' || parseUsageDay(day) === null
      || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) || !['windows', 'macos', 'linux'].includes(os)
      || !validProblemCode(code)) return []
    const key = day + '~' + code
    if (seen.has(key)) return []
    seen.add(key)
    counts.push({ schema: 1, day, version, os, code, count: 1 })
  }
  return counts
}

function parseProblemCounts(query) {
  return parseUsageQuery(query)?.problemCounts ?? []
}

// 日期按 UTC：客户端按 UTC 分天，Cloudflare 也是。
function parseUsageDay(value) {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value)
  if (!match) return null
  const start = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return new Date(start).toISOString().slice(0, 10).replaceAll('-', '') === value ? start : null
}

// 「代号~原因~次数」或「代号~次数」用 _ 连起来，0 是一项都没有。次数是 1 到 99。
function parseUsageCounts(value, codes, withCategory) {
  if (value === '0') return []
  const items = []
  for (const item of value.split('_')) {
    const parts = item.split('~')
    if (parts.length !== (withCategory ? 3 : 2)) return null
    const category = withCategory ? parts[1] : null
    const count = parts[parts.length - 1]
    if (!codes.has(parts[0]) || (withCategory && !USAGE_CATEGORY_CODES.has(category)) || !/^[1-9]\d?$/.test(count)) return null
    items.push({ code: parts[0], category, count: Number(count) })
  }
  return items
}

// 版本号；0 = 没装；v = 装了但读不出版本；x = 这次没检测到。桌面端只有 1 / 0 / x。
function parseUsageTools(value) {
  const items = value.split('_')
  if (items.length !== USAGE_TOOLS.length) return null
  const tools = {}
  for (const [index, [code, , kind]] of USAGE_TOOLS.entries()) {
    const separator = items[index].indexOf('~')
    if (separator < 0 || items[index].slice(0, separator) !== code) return null
    const token = items[index].slice(separator + 1)
    if (token === 'x') tools[code] = { seen: false, installed: false, version: null }
    else if (token === '0') tools[code] = { seen: true, installed: false, version: null }
    else if (kind === 'flag' ? token === '1' : token === 'v') tools[code] = { seen: true, installed: true, version: null }
    else if (kind === 'version' && USAGE_TOOL_VERSION.test(token)) tools[code] = { seen: true, installed: true, version: token }
    else return null
  }
  return tools
}

// ok = 没有下好待装的新版；dl~版本 = 下好了还没装；ff~版本 = 试着装过、没装上。
function parseUsageUpdate(value) {
  if (value === 'ok') return { state: 'ok', version: null }
  const match = /^(dl|ff)~(.+)$/.exec(value)
  if (!match || (match[2] !== 'x' && !USAGE_APP_VERSION.test(match[2]))) return null
  return { state: match[1], version: match[2] === 'x' ? null : match[2] }
}

function usagePlatformOf(os) {
  if (/^w/.test(os)) return 'windows'
  if (/^m/.test(os)) return 'mac'
  return os === 'lx' ? 'linux' : 'other'
}

/**
 * 认一条打卡地址，认不出（段数、顺序、哪一个值不在缩写表里）就是 null。地址谁都能请求，
 * 所以每一段都按缩写表或版本号的样子严格认，认不出的整条不算，不会有别的字混进报告。
 */
function parseUsagePath(path) {
  if (typeof path !== 'string' || !path.startsWith(USAGE_PATH_PREFIX) || path.length > 1500) return null
  const segments = path.slice(USAGE_PATH_PREFIX.length).split('/')
  if (segments.length !== USAGE_SEGMENT_LETTERS.length) return null
  const values = {}
  for (const [index, letter] of USAGE_SEGMENT_LETTERS.entries()) {
    if (!segments[index].startsWith(`${letter}-`)) return null
    values[letter] = segments[index].slice(2)
  }
  const dayStart = parseUsageDay(values.d)
  const app = values.a === 'x' ? null : values.a
  const update = parseUsageUpdate(values.s)
  const tools = parseUsageTools(values.t)
  const installs = parseUsageCounts(values.i, USAGE_INSTALL_CODES, true)
  const updates = parseUsageCounts(values.f, USAGE_STEP_CODES, true)
  const hangs = parseUsageCounts(values.h, USAGE_HANG_CODES, false)
  if (
    dayStart === null
    || (app !== null && !USAGE_APP_VERSION.test(app))
    || !/^(?:w10|w11|wx|m\d{1,2}|mx|lx|x)$/.test(values.o)
    || !codesOf(USAGE_ARCHES).has(values.c)
    || !codesOf(USAGE_ACCOUNTS).has(values.k)
    || !codesOf(USAGE_ROUTES).has(values.r)
    || !/^[01]$/.test(values.u)
    || !update || !tools || !installs || !updates || !hangs
  ) return null
  return {
    day: values.d,
    dayStart,
    app,
    os: values.o,
    platform: usagePlatformOf(values.o),
    arch: values.c,
    account: values.k,
    route: values.r,
    autoUpdate: values.u === '1',
    update,
    tools,
    installs,
    updates,
    hangs,
  }
}

/**
 * 拿哪一天看「这一天的电脑」：统计时段里最后一个整天（UTC）；一个整天都没有（只统计 1 天、
 * 跨了两个半天）就拿记录最多的那天。
 */
function pickUsageDay(records, window) {
  const weights = new Map()
  for (const record of records) weights.set(record.day, (weights.get(record.day) || 0) + record.weight)
  const starts = new Map(records.map((record) => [record.day, record.dayStart]))
  const complete = [...weights.keys()]
    .filter((day) => starts.get(day) >= window.start && starts.get(day) + DAY_MS <= window.end)
    .sort()
  if (complete.length) return { day: complete[complete.length - 1], complete: true }
  const busiest = [...weights].sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? 1 : -1))[0]
  return busiest ? { day: busiest[0], complete: false } : null
}

/** 每条打卡按抽样倍数折算成几台·天（weight）。返回值里只有认出来的打卡内容，没有 IP（本来也没查）。 */
function summarizeUsage(usagePieces, window) {
  const records = []
  let unrecognized = 0
  let sampleInterval = 1
  for (const piece of usagePieces) {
    for (const row of piece.rows) {
      const weight = row.count * row.sampleInterval
      sampleInterval = Math.max(sampleInterval, row.sampleInterval)
      if (row.problemCounts) {
        // 本机排行不需要日报里的账号类型、线路、工具版本等字段。
        const daily = parseUsagePath(row.path)
        if (daily) records.push({ day: daily.day, dayStart: daily.dayStart, weight, problemCounts: row.problemCounts })
        else unrecognized += weight
        continue
      }
      const record = parseUsagePath(row.path)
      if (record?.platform === 'windows' && row.appxResults?.length) record.appxResults = row.appxResults
      if (record) records.push({ ...record, weight, ...(row.installDetails?.length ? { installDetails: row.installDetails } : {}) })
      else unrecognized += weight
    }
  }
  return { records, unrecognized, sampleInterval, day: pickUsageDay(records, window) }
}

function floorUtcDay(milliseconds) {
  return Math.floor(milliseconds / DAY_MS) * DAY_MS
}

function emptyPlatformCounts() {
  return { windows: 0, mac: 0, linux: 0, other: 0 }
}

/**
 * 数台数的打卡从统计时段开头那天的 UTC 零点查起：客户端按 UTC 分天、那天的一条在那天当中发出，
 * 从零点查起第一天才数得全。统计时段本身那段上面已经查过，这里只补零点到统计时段开头那一截（gap），
 * 两段接起来不重不漏；多查的这一截只用来数台数，上面几节照旧用统计时段本身。Cloudflare 留得不够时从它留的算起。
 */
function planCountWindow(now, window, limits) {
  const earliest = Math.ceil((now.getTime() - limits.notOlderThanMs + RETENTION_MARGIN_MS) / 60000) * 60000
  const start = Math.min(window.start, Math.max(floorUtcDay(window.start), earliest))
  const gap = []
  for (let from = start; from < window.start; from += limits.maxDurationMs) gap.push({ start: from, end: Math.min(from + limits.maxDurationMs, window.start) })
  return { start, end: window.end, gap }
}

/**
 * 每天多少台：一天一条打卡就是一台电脑，按 UTC 天、系统、版本加起来，抽样时每条按倍数折算。
 *
 * - 抽样时每条只有 1/倍数 的机会被记下，折算出来的台数方差是每条「倍数 ×（倍数 - 1）」，margin 是 95% 的误差范围。
 * - 地址一模一样的几条，可能是一台重发的（发出去 10 秒没回音才重发，usage-stats-reporter.ts），也可能是几台
 *   配置完全一样的电脑，分不开。repeated 是每种地址第一条以外还有几条：就算全是重发，也只多算这么多。
 * - 日期落在查的时段以外的（电脑时钟不准）不算进哪一天，记在 offDays。
 *
 * 返回值里没有 IP（打卡本来就不查）。
 */
function summarizeDailyCounts(countPieces, window) {
  const days = new Map()
  let offDays = 0
  for (const piece of countPieces) {
    for (const row of piece.rows) {
      const record = parseUsagePath(row.path)
      if (!record) continue
      const weight = row.count * row.sampleInterval
      if (record.dayStart + DAY_MS <= window.start || record.dayStart >= window.end) {
        offDays += weight
        continue
      }
      let day = days.get(record.day)
      if (!day) {
        day = { day: record.day, dayStart: record.dayStart, machines: 0, variance: 0, sampleInterval: 1, platforms: emptyPlatformCounts(), versions: new Map(), paths: new Map() }
        days.set(record.day, day)
      }
      day.machines += weight
      day.variance += row.count * row.sampleInterval * (row.sampleInterval - 1)
      day.sampleInterval = Math.max(day.sampleInterval, row.sampleInterval)
      day.platforms[record.platform] += weight
      const versionCounts = day.versions.get(record.app) || emptyPlatformCounts()
      versionCounts[record.platform] += weight
      day.versions.set(record.app, versionCounts)
      const seen = day.paths.get(row.path) || { count: 0, weight: 0 }
      day.paths.set(row.path, { count: seen.count + row.count, weight: seen.weight + weight })
    }
  }
  const summaries = [...days.values()].sort((left, right) => left.dayStart - right.dayStart).map((day) => {
    let repeated = 0
    for (const seen of day.paths.values()) {
      if (seen.count > 1) repeated += (seen.count - 1) * seen.weight / seen.count
    }
    const from = Math.max(day.dayStart, window.start)
    const to = Math.min(day.dayStart + DAY_MS, window.end)
    return {
      day: day.day,
      dayStart: day.dayStart,
      machines: day.machines,
      platforms: day.platforms,
      versions: day.versions,
      sampleInterval: day.sampleInterval,
      margin: 1.96 * Math.sqrt(day.variance),
      repeated,
      from,
      to,
      complete: from === day.dayStart && to === day.dayStart + DAY_MS,
    }
  })
  return { window, days: summaries, offDays }
}

/**
 * 状态文件那张表（按来源 IP + 系统数的电脑）里，各系统有几成已经是打卡起的版本。按 IP 数的「电脑」
 * 会多算，但新旧版本多算得差不多，比例还能当大概。查不到 IP 时没有这张表，返回 null。
 */
function summarizeVersionCoverage(stats) {
  if (!stats.withIp) return null
  const coverage = {}
  for (const [id] of PLATFORMS) {
    let all = 0
    let covered = 0
    for (const [version, counts] of stats.machines) {
      all += counts[id]
      if (compareReleaseVersions(version, USAGE_FIRST_VERSION) >= 0) covered += counts[id]
    }
    coverage[id] = { all, covered }
  }
  return coverage
}

function formatBeijingTime(milliseconds) {
  return new Date(milliseconds + 8 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ')
}

function formatShare(part, total) {
  return total ? `${(part * 100 / total).toFixed(1)}%` : '-'
}

function sortVersionsDescending(versions) {
  return [...versions].sort((left, right) => compareReleaseVersions(right, left))
}

// 只写占比，不写台数和请求次数：按 IP 数的「电脑」会多算，不是台数（台数看每天打卡那一节）。
function renderMachineTable(machines) {
  const columns = PLATFORMS.filter(([id]) => id !== 'other' || [...machines.values()].some((counts) => counts.other > 0))
  const totals = { windows: 0, mac: 0, linux: 0, other: 0 }
  let total = 0
  for (const counts of machines.values()) {
    for (const [id] of PLATFORMS) totals[id] += counts[id]
    total += counts.windows + counts.mac + counts.linux + counts.other
  }
  const lines = [
    `| 版本 | ${columns.map(([, label]) => label).join(' | ')} | 合计 |`,
    `|---|${columns.map(() => '---:').join('|')}|---:|`,
  ]
  for (const version of sortVersionsDescending(machines.keys())) {
    const counts = machines.get(version)
    const sum = counts.windows + counts.mac + counts.linux + counts.other
    lines.push(`| ${version} | ${columns.map(([id]) => formatShare(counts[id], total)).join(' | ')} | **${formatShare(sum, total)}** |`)
  }
  lines.push(`| **合计** | ${columns.map(([id]) => `**${formatShare(totals[id], total)}**`).join(' | ')} | **100%** |`)
  return { lines, total }
}

function renderRequestTable(requests) {
  const total = [...requests.values()].reduce((sum, count) => sum + count, 0)
  const lines = ['| 版本 | 占比 |', '|---|---:|']
  for (const version of sortVersionsDescending(requests.keys())) {
    lines.push(`| ${version} | ${formatShare(requests.get(version), total)} |`)
  }
  return lines
}

const DOWNLOAD_COLUMNS = [['windows', 'Windows'], ['mac', 'Mac']]

// 比例是占同一个系统里下过的电脑，不写台数。
function renderInstallerTable(summary) {
  const outcomes = [
    ['installed', `之后以 ${summary.version} 或更高版本读过状态文件（装上了）`],
    ['pending', '之后还以旧版本读状态文件（还没装上）'],
    ['gone', '之后在这里没再出现'],
  ]
  const totals = Object.fromEntries(DOWNLOAD_COLUMNS.map(([id]) => [id, outcomes.reduce((sum, [outcome]) => sum + summary.outcomes[id][outcome], 0)]))
  const lines = [
    '',
    `### 下过 ${summary.version} 安装包的电脑后来怎样`,
    '',
    `只算这段时间里从这里下过 ${summary.version} 安装包的电脑（Windows 的 Setup.exe、Mac 的 zip，自动更新下的就是这两个），`
      + '同一台下了几次算一次，从它第一次下的那个小时往后看。每格是占同一个系统里下过的电脑的比例。',
    '',
    `| 下完以后 | ${DOWNLOAD_COLUMNS.map(([, label]) => label).join(' | ')} |`,
    `|---|${DOWNLOAD_COLUMNS.map(() => '---:').join('|')}|`,
  ]
  for (const [outcome, label] of outcomes) {
    lines.push(`| ${label} | ${DOWNLOAD_COLUMNS.map(([id]) => formatShare(summary.outcomes[id][outcome], totals[id])).join(' | ')} |`)
  }
  const redownloaded = DOWNLOAD_COLUMNS
    .filter(([id]) => summary.outcomes[id].pending > 0)
    .map(([id, label]) => `${label} ${formatShare(summary.outcomes[id].redownloaded, summary.outcomes[id].pending)}`)
  if (redownloaded.length) {
    lines.push(
      '',
      `还没装上的里面，隔了两小时以上又下过 ${summary.version} 的（${redownloaded.join('、')}）：下好以后星芒不再定时查、重开也用下好的那份，`
        + '回头重下多半是上一次没下完或没过校验（推测）；其余的是下好了在等退出或重开。',
    )
  }
  const small = DOWNLOAD_COLUMNS.filter(([id]) => totals[id] > 0 && totals[id] < SMALL_SAMPLE)
  if (small.length) lines.push('', ...small.map(([, label]) => `- ${label} 下过的电脑不到 ${SMALL_SAMPLE} 台，这一列只能粗看。`))
  return lines
}

// 开着时状态文件 15 分钟读一次（electron/service-status.ts），更新 3 小时查一次（electron/main.ts），
// 每次查更新前还会补读一次状态文件：3 小时里大约 13 次状态文件对 1 次更新清单。
const EXPECTED_CHECKS_PER_100_STATUS_READS = 8

// 停过的版本多了表太长：最近的几个版本单列，更早的并成一行。
const STALE_VERSION_ROWS = 4

// 每格是这一行、这个系统里停着的电脑下过新版、或者没下但查过更新的比例，不写台数。
function renderStaleSection(stale) {
  const lines = ['', '### 还停在旧版本的电脑下过新版没有', '']
  const unexposedReason = '最后一次出现时比它新的版本还没出来，或者出来不到 6 小时（开着的星芒 3 小时查一次更新），没机会下'
  if (!stale.versions.size) {
    lines.push(`这段时间读过状态文件的电脑，最后一次读时都已经是 ${stale.target} 或更高，或者${unexposedReason}。`)
    return lines
  }
  const versions = sortVersionsDescending(stale.versions.keys())
  const rows = versions.slice(0, STALE_VERSION_ROWS).map((version) => [version, stale.versions.get(version)])
  function empty() {
    return { windows: { downloaded: 0, missing: 0, checked: 0, estimated: 0 }, mac: { downloaded: 0, missing: 0, checked: 0, estimated: 0 } }
  }
  function addInto(sum, counts) {
    for (const [id] of DOWNLOAD_COLUMNS) {
      for (const field of ['downloaded', 'missing', 'checked', 'estimated']) sum[id][field] += counts[id][field]
    }
    return sum
  }
  if (versions.length > STALE_VERSION_ROWS) {
    const older = versions.slice(STALE_VERSION_ROWS).reduce((sum, version) => addInto(sum, stale.versions.get(version)), empty())
    rows.push([`${versions[STALE_VERSION_ROWS]} 及更早`, older])
  }
  const total = [...stale.versions.values()].reduce(addInto, empty())
  const sampled = stale.sampleInterval > 1
  function cell(counts, id) {
    const machines = counts[id].downloaded + counts[id].missing
    const seen = formatShare(counts[id].downloaded, machines)
    return sampled && machines ? `${seen}（估 ${formatShare(Math.min(counts[id].estimated, machines), machines)}）` : seen
  }
  function cells(counts) {
    return DOWNLOAD_COLUMNS.flatMap(([id]) => [cell(counts, id), formatShare(counts[id].checked, counts[id].downloaded + counts[id].missing)])
  }
  lines.push(
    `只算这段时间里最后一次读状态文件时还低于 ${stale.target}、而且有机会下新版的电脑。「下过新版」是这段时间从这里请求过`
      + '比自己新的安装包（Windows 的 Setup.exe、Mac 的 zip，下没下完都算）；「没下、查过更新」是一次都没请求过安装包，'
      + '但新版出来以后读过更新清单（Windows 的 latest.yml、Mac 的 latest-mac.yml），也就是查到了新版却没去下。'
      + '每格是占这一行、这个系统里的电脑的比例，剩下的是新版出来以后既没下、也没见它查过更新。',
  )
  const unexposed = DOWNLOAD_COLUMNS
    .filter(([id]) => stale.unexposed[id] > 0)
    .map(([id, label]) => `${label} ${formatShare(stale.unexposed[id], stale.unexposed[id] + total[id].downloaded + total[id].missing)}`)
  if (unexposed.length) lines.push('', `停着的电脑里另有一部分（${unexposed.join('、')}）${unexposedReason}，没算进表里。`)
  if (sampled) {
    lines.push(
      '',
      `**这段时间 Cloudflare 是抽样记的（最多每 ${Math.round(stale.sampleInterval)} 次记 1 次）**：一台只请求一两次安装包的多半漏记，`
        + '所以前面那个数是看到的，只能当下限；括号里把看到的每台按那个小时的抽样倍数算成几台，是估出来的，一台请求了好几次时会估高。'
        + '实际在两个数之间。',
    )
  }
  if (stale.checkSampleInterval > 1) {
    lines.push(
      '',
      `更新清单的请求这段时间也是抽样记的（最多每 ${Math.round(stale.checkSampleInterval)} 次记 1 次），「没下、查过更新」只能当下限。`,
    )
  }
  const columns = DOWNLOAD_COLUMNS.flatMap(([, label]) => [`${label} 下过新版`, `${label} 没下、查过更新`])
  lines.push(
    '',
    `| 停在哪个版本 | ${columns.join(' | ')} |`,
    `|---|${columns.map(() => '---:').join('|')}|`,
  )
  for (const [label, counts] of rows) lines.push(`| ${label} | ${cells(counts).join(' | ')} |`)
  lines.push(`| **合计** | ${cells(total).map((value) => `**${value}**`).join(' | ')} |`)
  lines.push(
    '',
    '- 下过还停着：下了没装上，或者没下完，这里分不开。自动更新下好以后要等退出星芒、或者下次打开时才装，点关闭缩到托盘（Mac 是菜单栏）不算退出。',
    '- 没下、查过更新：查到了新版却没去下。多半是关了「自动更新」（关了只提示、不下），也可能是查完以后出了错（推测）。',
    '- 没下、也没见查过：新版出来以后还没轮到查，查的那次没被抽样记下，或者统计开始以前就下好了、在等装'
      + '（那次下载这里看不到，下好以后也不再查）。只看 1 天这种比上一版发出来以后还短的时段，最后这种会占大头，'
      + '看这一项要选从上一版发出来以前开始的时段（一般 7 天够）。下面「查更新勤不勤」那句能帮着分。'
      + '合盖睡着不耽误：Electron 主进程的定时按真实时间走，醒来时已经过了 3 小时的，十几分钟内就会补查（读代码推断）。',
    '- Mac 的安装包、更新清单和状态文件在同一个地址，读得到状态文件就连得上，Mac「没下过」不是一开始就连不上（下到一半断了的算「下过」）。'
      + 'Windows 走洛杉矶线路的从 xm-direct.solov.cc 查更新、下安装包，这里看不到，Windows 几列偏低。',
    '- 想强制更新（抬最低版本）前先看这一节：强制更新只拦打开了窗口的人，拦住时点「立即更新」会当场下载并装上；'
      + '窗口一直缩着、没去开的照旧停着。',
  )
  const cadence = DOWNLOAD_COLUMNS
    .filter(([id]) => stale.cadence[id].statusReads > 0)
    .map(([id, label]) => `${label} ${(stale.cadence[id].manifestReads * 100 / stale.cadence[id].statusReads).toFixed(1)} 次`)
  if (cadence.length) {
    lines.push(
      '',
      `**停着的电脑查更新勤不勤**：没下过新版的停着的电脑，每读 100 次状态文件读了几次更新清单（${cadence.join('、')}，`
        + `都按抽样倍数折算）。照代码，开着的星芒每 15 分钟读一次状态文件、每 3 小时查一次更新，大约是 ${EXPECTED_CHECKS_PER_100_STATUS_READS} 次。`
        + '统计开始以前就下好、在等装的电脑也算在这里面（那次下载这里看不到），它们不再查，'
        + '时段比上一版发出来以后还短时（比如只看 1 天）这个数会低很多，所以这一项也要看从上一版发出来以前开始的时段。'
        + '那样的时段里还远少于这个数、下面「更新相关的请求有没有被拒」里清单又没怎么被拒，才说明这些电脑开着却没按时查更新，'
        + '「没下、也没见查过」不是抽样漏记。',
    )
  }
  for (const [id, label] of DOWNLOAD_COLUMNS) {
    const machines = total[id].downloaded + total[id].missing
    if (machines > 0 && machines < SMALL_SAMPLE) lines.push(`- ${label} 停在旧版本的电脑不到 ${SMALL_SAMPLE} 台，这一列只能粗看。`)
  }
  return lines
}

// 只写占比：被拒的占这一类请求的几成，被拒的里面各个状态码又占几成。
function renderFailedRequests(failures) {
  const lines = ['', '### 更新相关的请求有没有被拒', '']
  if (!failures) {
    lines.push('这个套餐的 Cloudflare 统计不能按状态码分，这一项没法算。')
    return lines
  }
  lines.push(
    '这段时间各类请求里被这边拒掉（状态码 400 以上）的占几成，按请求次数算、不按电脑，都按抽样倍数折算。'
      + '前面两节只数没被拒的请求：Mac 的更新清单要是被拒得多，「没下、也没见查过」里就有一部分其实查过，只是被拒了。',
    '',
    '| 请求 | 被拒的占比 | 被拒的里面最多的状态码 |',
    '|---|---:|---|',
  )
  for (const [id, label] of REQUEST_KINDS) {
    const kind = failures[id]
    const codes = [...kind.codes]
      .sort((left, right) => right[1] - left[1] || left[0] - right[0])
      .slice(0, 3)
      .map(([code, count]) => `${code}（${formatShare(count, kind.failed)}）`)
    lines.push(`| ${label} | ${formatShare(kind.failed, kind.ok + kind.failed)} | ${codes.join('、') || '-'} |`)
  }
  return lines
}

function renderDownloadSections(downloads) {
  if (!downloads) return ['', '### 下过新版安装包的电脑后来怎样', '', '这个套餐的 Cloudflare 统计查不到来源 IP、请求路径或小时，这一项没法算。']
  if (!downloads.followed.length) return ['', '### 下过新版安装包的电脑后来怎样', '', '这段时间没有电脑从这里下过安装包。']
  const lines = downloads.followed.flatMap((summary) => renderInstallerTable(summary))
  lines.push(
    '',
    '上面几张表都这样读：',
    '',
    '- 这几张表也按「来源 IP + 系统」认电脑，台数会多算（见最上面那张表下面那句），所以只写比例；换了网络的电脑对不上之后的读，会落进「没再出现」。',
    '- 「还没装上」里分不出装失败和下好了还没重启。0.2.18 以前的版本要客户自己点「重启安装」才装。',
    '- Windows「没再出现」的，可能是装好后改走洛杉矶线路、从 xm-direct.solov.cc 读了（0.2.18 起），也可能只是关了星芒没再开，这里分不开。',
    '- Mac 的更新不走洛杉矶，「没再出现」就是之后没再开星芒。拿 Mac 这一格当「关了没再开」的大概比例，'
      + 'Windows 那一格多出来的，大致就是装好后改走洛杉矶的（推测）。',
  )
  if (downloads.followed.some((summary) => summary.sampleInterval > 1)) {
    lines.push('- Cloudflare 这段时间是抽样记录的，一台电脑只下一次的请求可能漏记，这几节的偏差比上面大。')
  }
  lines.push(...renderStaleSection(downloads.stale), ...renderFailedRequests(downloads.failures))
  return lines
}

// 0.2.18 起 Windows 走洛杉矶线路时，更新和状态文件都改读 xm-direct.solov.cc（electron/update-feed-route.ts，
// 只限 win32），Cloudflare 这边看不到它们。结论要带着这个口径读，所以每次都写在报告里。
function renderScope(stats) {
  const lines = ['', '### 口径', '']
  lines.push('- 数的是 updatesnew.shenfengwl.fun 上 service-status.json 的请求：星芒一打开读一次，开着时每 15 分钟读一次，请求里带着自己的版本号。这段时间一次都没开过星芒的电脑不在里面。')
  lines.push('- Mac、Linux：各个版本都从这里读（直连那份更新目录只给 Windows），比例可信。Linux 版还没对外发，Linux 一栏只有测试用的电脑，不是客户。')
  lines.push('- Windows：0.2.18 以前的正式版都从这里读。0.2.18 起走洛杉矶线路的，更新和状态文件都改从 xm-direct.solov.cc 读，只在服务端日志里；走 CF 线路的照常数得到。'
    + '所以 Windows 一栏 0.2.18 及以后偏低；它们升级前读的那一次还算在旧版本上，旧版本偏高。偏多少这里算不出来，要服务端按同样的办法数 xm-direct 的日志。')
  lines.push('- 0.2.8、0.2.9 不读更新状态文件。')
  if (stats.sampleInterval > 1) lines.push(`- Cloudflare 这段时间的统计是抽样的（最多每 ${Math.round(stats.sampleInterval)} 次记 1 次），比例有误差。`)
  return lines
}

function sumWeights(records) {
  return records.reduce((sum, record) => sum + record.weight, 0)
}

function weightsBy(records, labelOf) {
  const weights = new Map()
  for (const record of records) {
    const label = labelOf(record)
    if (label !== null) weights.set(label, (weights.get(label) || 0) + record.weight)
  }
  return weights
}

// 「标签 占比」从高到低用顿号连起来；limit 只留前几个。
function shareList(weights, total, limit = Infinity) {
  const items = [...weights]
    .filter(([, weight]) => weight > 0)
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
    .slice(0, limit)
    .map(([label, weight]) => `${label} ${formatShare(weight, total)}`)
  return items.join('、') || '-'
}

function labelFrom(table, code) {
  const entry = table.find(([id]) => id === code)
  return entry ? entry[1] : code
}

function usageOsLabel(os) {
  const names = { w10: 'Windows 10', w11: 'Windows 11', wx: 'Windows（认不出几）', mx: 'macOS（认不出版本）', lx: 'Linux' }
  if (names[os]) return names[os]
  const mac = /^m(\d{1,2})$/.exec(os)
  return mac ? `macOS ${mac[1]}` : '其他'
}

function usageUpdateLabel(update) {
  if (update.state === 'ok') return '没有下好待装的新版'
  return `${update.state === 'dl' ? '下好了还没装' : '试着装过、没装上'} ${update.version ?? '（认不出版本）'}`
}

function formatUsageDay(day) {
  return `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`
}

// 只写每 100 台·天几次，不写次数和台·天数。
function formatRate(count, machineDays) {
  return machineDays > 0 ? (count * 100 / machineDays).toFixed(1) : '-'
}

// 这一节只写占比，台数在「每天多少台」那一节。
function renderUsageDay(usage) {
  const records = usage.records.filter((record) => record.day === usage.day.day)
  const total = sumWeights(records)
  const machines = new Map()
  for (const record of records) {
    if (record.app === null) continue
    const counts = machines.get(record.app) || { windows: 0, mac: 0, linux: 0, other: 0 }
    counts[record.platform] += record.weight
    machines.set(record.app, counts)
  }
  const lines = [
    '',
    `### ${formatUsageDay(usage.day.day)} 这一天的电脑${usage.day.complete ? '' : '（这段时间没有一个整天，拿记录最多的那天）'}`,
    '',
    '按 UTC 分天，也就是北京时间这天早上 8 点到第二天早上 8 点。下面每个数都是占这一天打卡电脑的比例。',
    '',
  ]
  if (machines.size) lines.push('各版本占比：', '', ...renderMachineTable(machines).lines, '')
  lines.push(
    `- **系统**：${shareList(weightsBy(records, (record) => usageOsLabel(record.os)), total)}`,
    `- **芯片**：${shareList(weightsBy(records, (record) => labelFrom(USAGE_ARCHES, record.arch)), total)}`,
    `- **账号**：${shareList(weightsBy(records, (record) => labelFrom(USAGE_ACCOUNTS, record.account)), total)}`,
    `- **线路**：${shareList(weightsBy(records, (record) => labelFrom(USAGE_ROUTES, record.route)), total)}`,
    `- **自动更新**：${shareList(weightsBy(records, (record) => (record.autoUpdate ? '开着' : '关了')), total)}`,
    `- **新版装上没有**：${shareList(weightsBy(records, (record) => usageUpdateLabel(record.update)), total)}`
      + '（「试着装过、没装上」是打开时、退出时或后台已经装过这一版，还停在旧版）',
    '',
    '| 工具 | 装了的电脑 | 装了的里面最多的版本 |',
    '|---|---:|---|',
  )
  for (const [code, label, kind] of USAGE_TOOLS) {
    const seen = records.filter((record) => record.tools[code].seen)
    const installed = seen.filter((record) => record.tools[code].installed)
    const versions = kind === 'version' ? shareList(weightsBy(installed, (record) => record.tools[code].version), sumWeights(installed), 3) : '-'
    lines.push(`| ${label} | ${formatShare(sumWeights(installed), sumWeights(seen))} | ${versions} |`)
  }
  lines.push('', '「装了的电脑」只算这次检测到了的（首页检测还没跑完的不算）；版本是占装了的电脑的比例。')
  if (total < SMALL_SAMPLE) lines.push('', `这一天打卡的电脑不到 ${SMALL_SAMPLE} 台，比例只能粗看。`)
  return lines
}

function renderUsageRates(usage) {
  const records = usage.records
  const columns = [['total', '合计'], ...PLATFORMS.filter(([id]) => records.some((record) => record.platform === id))]
  const machineDays = Object.fromEntries(columns.map(([id]) => [id, sumWeights(id === 'total' ? records : records.filter((record) => record.platform === id))]))
  const lines = [
    '',
    '### 出错和卡住（每 100 台·天几次）',
    '',
    '这段时间的打卡加在一起算：一台电脑开了一天算 1 台·天，每格是平均每 100 台·天出了几次。',
    '',
    `| 什么 | ${columns.map(([, label]) => label).join(' | ')} | 最多的原因 |`,
    `|---|${columns.map(() => '---:').join('|')}|---|`,
  ]
  function row(label, itemsOf, withReasons) {
    const counts = Object.fromEntries(columns.map(([id]) => [id, 0]))
    const reasons = new Map()
    for (const record of records) {
      for (const item of itemsOf(record)) {
        const weighted = item.count * record.weight
        counts.total += weighted
        counts[record.platform] += weighted
        if (withReasons) reasons.set(labelFrom(USAGE_CATEGORIES, item.category), (reasons.get(labelFrom(USAGE_CATEGORIES, item.category)) || 0) + weighted)
      }
    }
    lines.push(`| ${label} | ${columns.map(([id]) => formatRate(counts[id], machineDays[id])).join(' | ')} | ${withReasons ? shareList(reasons, counts.total, 2) : '-'} |`)
  }
  for (const [code, label] of USAGE_INSTALL_TARGETS) row(`装 ${label} 失败`, (record) => record.installs.filter((item) => item.code === code), true)
  for (const [code, label] of USAGE_UPDATE_STEPS) row(label, (record) => record.updates.filter((item) => item.code === code), true)
  for (const [code, label] of USAGE_HANGS) row(label, (record) => record.hangs.filter((item) => item.code === code), false)
  lines.push(
    '',
    '- 安装失败不算客户自己点了取消的。原因是星芒按报错归的类，报错原文不发。',
    '- 「星芒更新：检查失败」只算客户自己点的那次，开机和每 3 小时自动查的没查成不算；自动装没装上看上面「新版装上没有」。',
    '- 「整个界面卡住」只在星芒窗口在前台时量，2 到 30 秒算一次（再长多半是电脑睡着了）；「窗口没响应」是系统报的那种，同一次只算一回。',
    '- 付款两项只算点了充值或订阅以后打开付款页那一步。',
    '- 每种一天最多记 99 次。没发出去的攒着，最多留 7 天，算在发出去的那天。',
  )
  if (machineDays.total < SMALL_SAMPLE) lines.push(`- 这段时间的打卡加起来不到 ${SMALL_SAMPLE} 台·天，只能粗看。`)
  const breakdown = records.flatMap((record) => (record.installDetails ?? []).map(({ label, count }) => ({ label, weight: count * record.weight })))
  if (breakdown.length) {
    const shares = shareList(weightsBy(breakdown, (item) => item.label), sumWeights(breakdown), 10)
    lines.push('', '### 安装失败明细', '', '只统计带有步骤和原因编号的失败，按占比列出前十项。', '', shares)
  }
  return lines
}

function renderAppxRates(usage) {
  const windows = usage.records.filter((record) => record.platform === 'windows')
  const machineDays = sumWeights(windows)
  const rows = []
  for (const tool of APPX_TOOLS) {
    let successes = 0
    let failures = 0
    const reasons = new Map()
    for (const record of windows) {
      for (const item of record.appxResults ?? []) {
        if (item.tool !== tool) continue
        const weight = item.count * record.weight
        if (item.result === 'ok') successes += weight
        else {
          failures += weight
          const label = INSTALL_REASONS.get(item.result)
          reasons.set(label, (reasons.get(label) || 0) + weight)
        }
      }
    }
    const attempts = successes + failures
    if (attempts) rows.push(`| ${labelFrom(USAGE_INSTALL_TARGETS, tool)} | ${formatShare(successes, attempts)} | ${formatRate(attempts, machineDays)} | ${shareList(reasons, failures, 2)} |`)
  }
  if (!rows.length) return []
  return [
    '',
    '### Appx 部署成功率',
    '',
    '只算这段时间上报的 Windows Appx 部署结果。成功率 = 成功次数 ÷（成功次数 + 失败次数），取消不计。上面的安装失败不参与计算。',
    '尝试次数按全部 Windows 打卡折算，旧版没有上报部署结果，折算值会偏低。失败原因按该工具的部署失败次数算占比。',
    '',
    '| 工具 | 成功率 | 每 100 个 Windows 台·天的尝试次数 | 最多的失败原因 |',
    '|---|---:|---:|---|',
    ...rows,
  ]
}

// 每版健康数（商业级差距报告 G06）：最新的几版各算各的，早上的日汇总拿新版和上一版比。比的三样和放量体检
// （rollout-health.cjs）一样出自每天打卡；那边只在放量期间看，这里天天有。
const HEALTH_VERSIONS = 3
const HEALTH_METRICS = [
  ['意外退出（闪退）', (record) => record.hangs.filter((item) => item.code === 'e')],
  ['卡住（窗口没响应、界面卡 2 秒以上）', (record) => record.hangs.filter((item) => item.code === 'w' || item.code === 's')],
  ['星芒更新出错（检查、下载、安装）', (record) => record.updates],
]

function renderUsageVersions(usage) {
  const versions = sortVersionsDescending([...new Set(usage.records.map((record) => record.app).filter((app) => app !== null))])
    .slice(0, HEALTH_VERSIONS)
  if (!versions.length) return []
  const lines = [
    '',
    '### 每版健康数（每 100 台·天几次）',
    '',
    `最新的 ${versions.length} 版各算各的，这段时间的打卡加在一起。新版明显比上一版高，先去 Sentry 看这一版新冒出来的报错。`,
    '',
    `| 版本 | ${HEALTH_METRICS.map(([label]) => label).join(' | ')} | 样本 |`,
    `|---|${HEALTH_METRICS.map(() => '---:').join('|')}|---|`,
  ]
  for (const version of versions) {
    const records = usage.records.filter((record) => record.app === version)
    const machineDays = sumWeights(records)
    const rates = HEALTH_METRICS.map(([, itemsOf]) => formatRate(
      records.reduce((sum, record) => sum + itemsOf(record).reduce((count, item) => count + item.count, 0) * record.weight, 0),
      machineDays,
    ))
    lines.push(`| ${version} | ${rates.join(' | ')} | ${machineDays >= SMALL_SAMPLE ? '够' : `不到 ${SMALL_SAMPLE} 台·天`} |`)
  }
  lines.push(
    '',
    '- 「星芒更新出错」旧版天然偏高：往新版升的那一步出的错记在旧版头上。闪退和卡住两项才是这一版本身好不好。',
  )
  return lines
}

function formatCount(value) {
  return String(Math.round(value))
}

function countPlatformColumns(rows) {
  return PLATFORMS.filter(([id]) => id !== 'other' || rows.some((counts) => counts.other > 0))
}

function describeDayCoverage(day) {
  if (day.complete) return '整天'
  const parts = []
  if (day.from > day.dayStart) parts.push(`北京时间 ${formatBeijingTime(day.from)} 以前的不在统计时段里，偏少`)
  if (day.to < day.dayStart + DAY_MS) parts.push(`只数到北京时间 ${formatBeijingTime(day.to)}，这天还没过完，偏少`)
  return parts.join('；')
}

function describeCountError(day) {
  const parts = [day.sampleInterval > 1 ? `抽样折算（最多每 ${Math.round(day.sampleInterval)} 次记 1 次），±${formatCount(day.margin)}（95%）` : '没抽样，是数出来的']
  if (Math.round(day.repeated) > 0) parts.push(`重发最多多算 ${formatCount(day.repeated)} 台`)
  return parts.join('；')
}

// 最后一个整天；一个整天都没有就拿最后那天。
function pickCountDay(daily) {
  const complete = daily.days.filter((day) => day.complete)
  return complete.length ? complete[complete.length - 1] : daily.days[daily.days.length - 1]
}

function ipMachineTotals(stats) {
  const totals = emptyPlatformCounts()
  for (const counts of stats.machines.values()) {
    for (const [id] of PLATFORMS) totals[id] += counts[id]
  }
  return totals
}

/**
 * 每天多少台：报表里唯一的台数（2026-11-21 服务端核装机量时要的，yoyo 选了直接写在运行页上、不加密）。
 * 按 IP 数的「电脑」会多算、不是台数，那几节照旧只写比例。
 */
function renderUsageCounts(daily) {
  const lines = [
    '',
    '### 每天多少台',
    '',
    '一天一条打卡就是一台电脑（客户端自己保证一天只发成一条），下面是数出来的台数，不是比例。'
      + '按 UTC 分天，也就是北京时间这天早上 8 点到第二天早上 8 点；从统计时段开头那天的零点数起，第一天也是整天。'
      + '**这些只是打卡的电脑，不是在用的总台数**，哪些电脑不打卡、大约覆盖几成见下面「台数覆盖了多少在用的电脑」。',
    '',
  ]
  const columns = countPlatformColumns(daily.days.map((day) => day.platforms))
  lines.push(
    `| 日期 | ${columns.map(([, label]) => label).join(' | ')} | 合计 | 误差 | 这一天数全了没有 |`,
    `|---|${columns.map(() => '---:').join('|')}|---:|---|---|`,
  )
  for (const day of daily.days) {
    lines.push(`| ${formatUsageDay(day.day)} | ${columns.map(([id]) => formatCount(day.platforms[id])).join(' | ')} | **${formatCount(day.machines)}** | ${describeCountError(day)} | ${describeDayCoverage(day)} |`)
  }

  const versions = sortVersionsDescending(new Set(daily.days.flatMap((day) => [...day.versions.keys()].filter((version) => version !== null))))
  const unreadable = daily.days.some((day) => day.versions.has(null))
  const versionColumns = [...versions.map((version) => [version, version]), ...(unreadable ? [[null, '认不出版本']] : [])]
  lines.push(
    '',
    '各版本每天多少台：',
    '',
    `| 日期 | ${versionColumns.map(([, label]) => label).join(' | ')} |`,
    `|---|${versionColumns.map(() => '---:').join('|')}|`,
  )
  for (const day of daily.days) {
    lines.push(`| ${formatUsageDay(day.day)} | ${versionColumns.map(([version]) => {
      const counts = day.versions.get(version)
      return counts ? formatCount(counts.windows + counts.mac + counts.linux + counts.other) : '0'
    }).join(' | ')} |`)
  }

  const focus = pickCountDay(daily)
  const focusColumns = countPlatformColumns([...focus.versions.values()])
  lines.push(
    '',
    `${formatUsageDay(focus.day)}${focus.complete ? '（最后一个整天）' : '（这段时间没有一个整天，拿最后那天）'}各版本按系统：`,
    '',
    `| 版本 | ${focusColumns.map(([, label]) => label).join(' | ')} | 合计 |`,
    `|---|${focusColumns.map(() => '---:').join('|')}|---:|`,
  )
  for (const version of [...sortVersionsDescending([...focus.versions.keys()].filter((key) => key !== null)), ...(focus.versions.has(null) ? [null] : [])]) {
    const counts = focus.versions.get(version)
    lines.push(`| ${version ?? '认不出版本'} | ${focusColumns.map(([id]) => formatCount(counts[id])).join(' | ')} | **${formatCount(counts.windows + counts.mac + counts.linux + counts.other)}** |`)
  }
  lines.push(`| **合计** | ${focusColumns.map(([id]) => `**${formatCount(focus.platforms[id])}**`).join(' | ')} | **${formatCount(focus.machines)}** |`)

  lines.push(
    '',
    '误差这样读：',
    '',
    '- 「没抽样」的那天，Cloudflare 每条打卡都记下了，台数是一条条数出来的。抽样的那天（请求多的时候 Cloudflare 会抽着记），'
      + '每条按抽样倍数折算，± 后面是 95% 的误差范围。',
    '- 「重发最多多算」：地址一模一样的打卡，可能是一台电脑发出去 10 秒没回音又重发的，也可能是几台配置完全一样的电脑，'
      + '分不开。这个数是假定它们全是重发时最多多算的台数，实际台数在「合计减它」和「合计」之间；'
      + '只有发出去 10 秒没回音才重发，多半接近合计（读代码推断）。',
    '- 「还没过完」「不在统计时段里」的那天偏少，看整天的那几天。',
  )
  if (daily.offDays > 0) lines.push(`- 另有 ${formatCount(daily.offDays)} 条打卡的日期不在统计时段里（多半是电脑时钟不准），没算进哪一天。`)
  return lines
}

// 打卡台数只是在用电脑的一部分：写明哪些不打卡，按状态文件那张表估覆盖率，再折算成在用台数。
function renderUsageCoverage(daily, coverage, stats) {
  const lines = [
    '',
    '### 台数覆盖了多少在用的电脑',
    '',
    '打卡数出来的台数**不是在用的总台数**，下面这几类电脑不打卡、不在台数里：',
    '',
    `- ${USAGE_FIRST_VERSION} 以前的版本（0.2.22 及更早）：没有这项功能。`,
    '- 关掉了「匿名使用统计」的（设置 → 隐私数据，默认开）。关了的有多少，这里看不出来。',
    '- 这天开着星芒不到 3 分钟就关了的（打开 3 分钟后才发）；两处地址一天试 3 次都没连上的；'
      + '一直开着跨过北京时间早上 8 点、没等到下一次检查（最长 6 小时）就关了、这天也没再开的。',
    '- 开发版、自己编的版本、GitHub Actions 里真装真开的打包版，本来就不该算。测试包是正式版号，装了的测试机会打卡。',
    '',
  ]
  if (!coverage) return [...lines, '这个套餐的 Cloudflare 统计查不到来源 IP，状态文件那张表没有按电脑的比例，老版本占几成算不出来，也折算不了在用台数。']
  const focus = pickCountDay(daily)
  lines.push(`头一类能估：最上面状态文件那张表（按来源 IP 数的比例）里，各系统的电脑 ${USAGE_FIRST_VERSION} 及以上的占几成，打卡大约就覆盖几成。`, '')
  const mac = coverage.mac
  const windows = coverage.windows
  lines.push(
    `- **Mac ${formatShare(mac.covered, mac.all)}**：Mac 各个版本都读这里的状态文件，这个比例可信。再扣掉关了统计的，实际覆盖得比这个少。`
      + `${mac.all > 0 && mac.all < SMALL_SAMPLE ? `Mac 的电脑不到 ${SMALL_SAMPLE} 台，只能粗看。` : ''}`,
    `- **Windows ${formatShare(windows.covered, windows.all)}**：0.2.18 起走线路2 的读 xm-direct.solov.cc，这张表里看不到，`
      + '新版本的比例偏低（推测），打卡实际覆盖得比这个多。准数要服务端按 xm-direct 日志里状态文件请求的版本比例补上。',
    '- Linux 还没对外发，不算。',
    '- 关了统计的那一块：0.2.25 起，登录着的星芒每天另给控制台报一次版本（不看这个开关）。铺开以后，拿控制台某天收到的 0.2.25 台数，'
      + '比这边同一天「0.2.25、登录着」的打卡台数，差的就是关了统计的（加上这天没开够 3 分钟的）。要服务端那边数。',
    '',
    `按这个比例折算，${formatUsageDay(focus.day)} 这天${focus.complete ? '' : '（还没过完）'}在用的电脑大约：`,
    '',
  )
  for (const [id, label, note] of [
    ['mac', 'Mac', '还没算关了统计的，实际只会更多。'],
    ['windows', 'Windows', '比例偏低会估多，没算关了统计的又会估少，两头都不准，只能粗看。'],
  ]) {
    const { all, covered } = coverage[id]
    lines.push(covered
      ? `- ${label}：${formatCount(focus.platforms[id])} 台 ÷ ${formatShare(covered, all)} ≈ **${formatCount(focus.platforms[id] * all / covered)} 台**。${note}`
      : `- ${label}：状态文件那张表里没有 ${USAGE_FIRST_VERSION} 及以上的${label}，折算不了。`)
  }
  const totals = ipMachineTotals(stats)
  lines.push(
    '',
    '比例出自按来源 IP 数的表，也有偏差，折算出来的只当大概。对照用：那张表这段时间按「来源 IP + 系统」去重的「电脑」是'
      + ` Windows ${totals.windows}、Mac ${totals.mac}、Linux ${totals.linux}${totals.other ? `、其他 ${totals.other}` : ''}，`
      + `合计 ${totals.windows + totals.mac + totals.linux + totals.other}。走代理换出口、换网络会把一台算成好几台，`
      + '同一个出口后面的几台又只算一台，这个数不是台数，只拿来和服务端日志对口径；0.2.18 起 Windows 走线路2 的不在里面，Linux 一栏只有测试用的电脑。',
  )
  return lines
}

function renderUsageScope(usage) {
  const lines = [
    '',
    '### 打卡的口径',
    '',
    '- 只有 0.2.23 起、开着这一项、这天开过星芒的电脑。0.2.22 及更早的不发，亲手关掉的不发，所以和上面按状态文件数的不是同一批电脑，不能直接比；'
      + '台数大约覆盖几成见上面「台数覆盖了多少在用的电脑」。',
    '- 先发到 updatesnew.shenfengwl.fun，连不上才发洛杉矶那份（xm-direct.solov.cc）。那份的 /xingmang-manager/ 是 nginx 原样转发到这里的'
      + '（服务端 10-17 核过），所以也记在这里。一天最多试 3 次，一直连不上的电脑那天缺一条。',
    '- 只有打包好的正式版发，开发版、自己编的版本和 GitHub Actions 里真装真开的都不发。',
  ]
  if (usage.sampleInterval > 1) lines.push(`- 这段时间 Cloudflare 是抽样记的（最多每 ${Math.round(usage.sampleInterval)} 次记 1 次），每条按抽样倍数折算，比例有误差。`)
  if (usage.unrecognized) {
    lines.push(`- 另有 ${formatShare(usage.unrecognized, usage.unrecognized + sumWeights(usage.records))} 的打卡地址认不出（格式不对，多半不是星芒发的），没算进上面。`)
  }
  return lines
}

// counts 是 { daily, coverage }：daily 来自 summarizeDailyCounts，coverage 来自 summarizeVersionCoverage。
function renderUsageSection(usage, stats = null, counts = null, feed = null) {
  const lines = ['', '## 每天打卡（匿名使用统计）', '']
  if (feed && feed.site !== 'xm') return [...lines, `两套包的每天打卡都发到星芒站那个目录下面，${feed.label}那套包的电脑也在星芒站那一份里数，这里不另数。`]
  if (!usage) return [...lines, '这个套餐的 Cloudflare 统计不能按请求路径分，打卡记录没法数。']
  lines.push(
    '0.2.23 起的星芒开着「匿名使用统计」（设置 → 隐私数据，默认开）时，每天最多发成一条：版本、系统、装了哪些工具、'
      + '安装和更新出没出错、卡住几次，不带账号和电脑编号。一天只发成一条是客户端自己保证的，所以一天一条就是一台电脑。'
      + 'Windows 走线路2 的也先发到这里，和上面那几节不一样，数得到。要台数只看这一节，上面按来源 IP 数的会多算。',
  )
  if (feed) {
    lines.push('', '0.2.27 起每版两套包，两套打卡用的是同一个地址、分不出来：这一节的台数是星芒站、历史站两套包的电脑合在一起的。'
      + '上面那几节只数星芒站目录，历史站那套包的电脑在 update-feed-stats 的另一个作业（括号里是 api）里；下面「台数覆盖」的比例只按星芒站目录算，只能粗看。')
  }
  if (counts && stats && counts.daily.days.length) {
    lines.push(...renderUsageCounts(counts.daily), ...renderUsageCoverage(counts.daily, counts.coverage, stats))
  }
  if (usage.records.length) lines.push(...renderUsageDay(usage), ...renderUsageRates(usage), ...renderAppxRates(usage), ...renderUsageVersions(usage))
  else lines.push('', '这段时间没有认得出的打卡记录：0.2.23 还没发出去，或者装了的都关了这一项。')
  lines.push(...renderUsageScope(usage))
  return lines
}

function renderReport(stats, window, limits, days, downloads = null, usage = undefined, counts = null, feed = null) {
  const lines = [feed ? `## 星芒各版本的占比（${feed.label}那套包，更新目录 ${feed.prefix}）` : '## 星芒各版本的占比', '']
  const covered = (window.end - window.start) / (24 * 60 * 60 * 1000)
  lines.push(`统计时段：北京时间 ${formatBeijingTime(window.start)} 至 ${formatBeijingTime(window.end)}（${Number.isInteger(covered) ? covered : covered.toFixed(1)} 天）`)
  if (window.clamped) lines.push('', `Cloudflare 只留了最近 ${(limits.notOlderThanMs / (24 * 60 * 60 * 1000)).toFixed(1)} 天的统计，要的 ${days} 天查不全，只统计了上面这一段。`)
  lines.push('')
  if (!stats.requests.size) {
    lines.push('这段时间没有星芒客户端读过更新状态文件。')
  } else if (stats.withIp) {
    const table = renderMachineTable(stats.machines)
    lines.push('按电脑算（每格是占全部电脑的比例）：', '', ...table.lines, '')
    lines.push('电脑按「来源 IP + 系统」去重（IPv6 按 /64 网段），每台只算它这段时间里最后一次读更新状态文件时的版本。'
      + '**这里的「电脑」不是真的台数，会多算**：走代理换出口、换网络（家里、公司、手机热点），同一台都会算成好几台'
      + '（服务端 11-21 拿日志核过，按 IP 去重数出来的比实际多出不少）；同一个网络出口下的几台又只算一台。所以这张表只看比例，'
      + '换 IP 勤的电脑分量偏重，比例也有些偏差。要台数看下面「每天打卡」那一节。')
    lines.push('', 'Windows 一栏里 0.2.18 及以后偏低、更早的版本偏高，原因见下面「口径」。')
    if (table.total < SMALL_SAMPLE) lines.push('', `这段时间读到的电脑不到 ${SMALL_SAMPLE} 台，比例只能粗看。`)
  } else {
    lines.push('这个套餐的 Cloudflare 统计查不到来源 IP，没法按电脑去重，只有下面按请求算的占比。')
  }
  lines.push(...renderScope(stats))
  lines.push(...renderDownloadSections(downloads))
  if (stats.requests.size) {
    lines.push('', '### 按请求算', '', ...renderRequestTable(stats.requests), '')
    lines.push('开着的星芒每 15 分钟读一次，一直不关的电脑分量重，这张表只用来对照。')
  }
  const recognized = [...stats.requests.values()].reduce((sum, count) => sum + count, 0)
  if (stats.unrecognized) lines.push('', `另有 ${formatShare(stats.unrecognized, recognized + stats.unrecognized)} 的请求看不出版本（浏览器直接打开、爬虫等），没算进上面的表。`)
  // undefined 是没查（直接调用时），null 是这个套餐查不了。历史站那一份不查，只说去哪看。
  if (usage !== undefined || (feed && feed.site !== 'xm')) lines.push(...renderUsageSection(usage, stats, counts, feed))
  return `${lines.join('\n')}\n`
}

async function queryWindow(client, zoneTag, limits, window, spec) {
  const pieces = []
  for (const piece of window.pieces) pieces.push(...await queryPiece(client, zoneTag, limits, piece, spec))
  return pieces
}

/**
 * site 不给是加站以前的样子（只数星芒站目录，报告不写站）；给了 xm / api 就数那个站的目录、在标题写明。
 * 每天打卡只在星芒站那一份里数（文件开头「两个站」）。
 */
async function collectUpdateFeedStats({ token, days, now = new Date(), fetchImpl = fetch, site = null }) {
  const feed = site === null ? null : siteFeedOf(site)
  const queried = feed ?? SITE_FEEDS.xm
  const client = createApiClient(validateToken(token), fetchImpl)
  const zoneTag = await resolveZoneId(client)
  const limits = await readDatasetLimits(client, zoneTag)
  const window = planWindow(now, days, limits)
  const pieces = await queryWindow(client, zoneTag, limits, window, statusQuery(limits, queried))
  const installers = installerQuery(limits, queried)
  const downloads = installers
    ? summarizeUpdateDownloads(
      pieces,
      await queryWindow(client, zoneTag, limits, window, installers),
      await queryWindow(client, zoneTag, limits, window, manifestQuery(queried)),
      limits.withStatus ? await queryWindow(client, zoneTag, limits, window, failedRequestQuery(queried)) : null,
    )
    : null
  if (feed && feed.site !== 'xm') return renderReport(aggregateStats(pieces, limits.withIp), window, limits, days, downloads, undefined, null, feed)
  const usageSpec = usageQuery(limits)
  let usagePieces = null
  // 只在日报这一段要明细。字段表和实际权限不一致时，整段回到原来的查询，不把两次结果相加。
  if (usageSpec && limits.withQuery) {
    try {
      usagePieces = await queryWindow(client, zoneTag, limits, window, usageQuery(limits, true))
    } catch (error) {
      if (!(error instanceof StatsError)) throw error
    }
  }
  if (usageSpec && !usagePieces) usagePieces = await queryWindow(client, zoneTag, limits, window, usageSpec)
  const usage = usagePieces ? summarizeUsage(usagePieces, window) : null
  const stats = aggregateStats(pieces, limits.withIp)
  let counts = null
  if (usagePieces) {
    const countWindow = planCountWindow(now, window, limits)
    const gapPieces = await queryWindow(client, zoneTag, limits, { pieces: countWindow.gap }, usageSpec)
    counts = { daily: summarizeDailyCounts([...gapPieces, ...usagePieces], countWindow), coverage: summarizeVersionCoverage(stats) }
  }
  return renderReport(stats, window, limits, days, downloads, usage, counts, feed)
}

/**
 * 放量体检（scripts/rollout-health.cjs）用：从 from 起到现在的每天打卡。这个套餐的统计不能按请求路径分时
 * usage 是 null，和 renderReport 的约定一样。
 */
async function collectUsageSince({ token, from, now = new Date(), fetchImpl = fetch, includeProblems = false }) {
  const client = createApiClient(validateToken(token), fetchImpl)
  const zoneTag = await resolveZoneId(client)
  const limits = await readDatasetLimits(client, zoneTag, { requireUserAgent: !includeProblems })
  const window = planWindowSince(now, from, limits)
  // 本机问题排行只查日报的路径和参数。字段不可见时，不能把缺数据当成零次失败。
  if (includeProblems && !limits.withQuery) return { window, usage: null }
  const spec = usageQuery(limits, includeProblems)
  if (spec && includeProblems) spec.includeProblems = true
  return { window, usage: spec ? summarizeUsage(await queryWindow(client, zoneTag, limits, window, spec), window) : null }
}

function parseArguments(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const name = { '--days': 'days', '--site': 'site' }[argv[index]]
    if (!name || argv[index + 1] === undefined || Object.hasOwn(options, name)) {
      throw new StatsError('用法：update-feed-stats.cjs [--days 1~31] [--site xm|api]（令牌从环境变量 CLOUDFLARE_ANALYTICS_TOKEN 读）')
    }
    options[name] = argv[index + 1]
  }
  if (options.site !== undefined) siteFeedOf(options.site)
  return options
}

if (require.main === module) {
  Promise.resolve()
    .then(() => {
      const options = parseArguments(process.argv.slice(2))
      return collectUpdateFeedStats({ token: process.env.CLOUDFLARE_ANALYTICS_TOKEN, days: parseDays(options.days ?? '7'), site: options.site ?? null })
    })
    .then((report) => process.stdout.write(report))
    .catch((error) => {
      console.error(`::error::${error instanceof StatsError ? error.message : '统计失败（脚本自身出错），看上面的日志'}`)
      if (!(error instanceof StatsError)) console.error(error)
      process.exit(1)
    })
}

// 本机排行也沿用安装明细的编号和译名，不另抄一份工具和步骤表。
function problemLabels(code) {
  const [, target, stepOrReason, installReason] = code.split('-')
  const reason = installReason ?? stepOrReason
  return {
    tool: target === 'app' ? '星芒' : INSTALL_DETAIL_TOOLS.get(target),
    step: installReason ? INSTALL_STEPS.get(stepOrReason) : null,
    reason: !installReason && reason === 'net' ? '无法连接服务' : INSTALL_REASONS.get(reason),
  }
}

module.exports = {
  problemLabels,
  formatUsageDay,
  formatShare,
  StatsError,
  aggregateStats,
  classifyUserAgent,
  collectUpdateFeedStats,
  collectUsageSince,
  parseDays,
  networkOf,
  parseInstallerPath,
  parseInstallDetails,
  parseProblemCounts,
  parseUsagePath,
  planCountWindow,
  planWindow,
  renderReport,
  renderUsageCounts,
  summarizeInstallerDownloads,
  summarizeStaleMachines,
  summarizeDailyCounts,
  summarizeUpdateDownloads,
  summarizeUsage,
  summarizeVersionCoverage,
}
