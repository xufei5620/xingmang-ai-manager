#!/usr/bin/env node
// 只在本机运行。沿用 update-feed-stats 的只读权限，不查 IP、账号或设备标识。
// node scripts/problem-report-stats.cjs --output <仓库外的新文件.md> [--days 7] [--details <本机事件数组.json>]
// --details 可选，只统计 extra.problem.checks 里缺证据的比例。不要把文件交给工作流。
const fs = require('node:fs')
const path = require('node:path')
const { collectUsageSince, formatShare, formatUsageDay, parseDays, problemLabels, StatsError } = require('./update-feed-stats.cjs')
const { compareReleaseVersions } = require('./update-release-utils.cjs')

// 对应 electron/problem-reports/codes.ts。报告只显示编号表里的文字。
const plans = {
  P01: ['安装工具', 'os runtime tool disk'],
  P02: ['更新工具', 'os tool network disk'],
  P03: ['打开工具', 'os runtime tool config'],
  P04: ['写入配置', 'config tool disk'],
  P05: ['登录', 'network route auth'],
  P06: ['切换线路', 'network route config'],
  P07: ['发消息', 'network auth config tool'],
  P08: ['生成图片', 'network auth disk'],
  P09: ['生成视频', 'network auth disk'],
  P10: ['微软商店', 'os store network'],
  P11: ['星芒更新', 'os update network disk'],
  P12: ['异常退出', 'exit update'],
  P13: ['中文失效', 'tool language'],
  P14: ['保存', 'write disk'],
  P15: ['升级后功能失效', 'update tool config exit'],
  P16: ['打开付款页', 'network auth'],
  P17: ['卡顿', 'exit update'],
}
const otherReasons = {
  miss: '未找到工具', cfg: '配置异常', auth: '身份验证失败', cert: '证书异常', proxy: '代理异常',
  store: '微软商店异常', lang: '语言设置异常', write: '写入失败', crash: '异常退出', hang: '卡住',
}

function newRanking() {
  return { codes: new Map(), total: 0, unknown: 0, na: 0, checks: 0 }
}

function rankingFor(groups, key) {
  if (!groups.has(key)) groups.set(key, newRanking())
  return groups.get(key)
}

function addCount(ranking, { code, os, version }, weight) {
  const row = ranking.codes.get(code) ?? { code, total: 0, windows: 0, macos: 0, linux: 0, earliest: version }
  if (compareReleaseVersions(version, row.earliest) < 0) row.earliest = version
  row.total += weight
  row[os] += weight
  ranking.codes.set(code, row)
  ranking.total += weight
  if (code.endsWith('-unk')) ranking.unknown += weight
}

function detailKey({ day, version, os, code }) {
  return JSON.stringify([day, version, os, code])
}

// 同一台电脑可能发出日报和明细。明细只解释同日、同版本、同系统、同编号的检查，绝不加进台数。
function addChecks(event, observed, rankings) {
  const item = event?.extra?.problem
  if (item?.schema !== 1 || item.count !== 1 || !observed.has(detailKey(item))) return
  if (!item.checks || typeof item.checks !== 'object' || Array.isArray(item.checks)) return
  const allowed = plans[item.code.slice(0, 3)][1].split(' ')
  const checks = Object.entries(item.checks)
  if (!checks.every(([key, value]) => allowed.includes(key) && ['ok', 'bad', 'time', 'na'].includes(value))) return
  const missing = checks.filter(([, value]) => value === 'na').length
  for (const ranking of [rankings.all, rankings.days.get(item.day), rankings.versions.get(item.version)]) {
    ranking.checks += checks.length
    ranking.na += missing
  }
}

function utcDay(time) {
  return new Date(time).toISOString().slice(0, 10).replaceAll('-', '')
}

function summarize({ records }, window, events) {
  const rankings = { all: newRanking(), days: new Map(), versions: new Map() }
  const first = utcDay(window.start)
  const last = utcDay(window.end - 1)
  const observed = new Set()
  for (const { day, problemCounts, weight } of records) {
    if (day > last || !Number.isFinite(weight) || weight <= 0 || weight > Number.MAX_SAFE_INTEGER) continue
    for (const item of problemCounts) {
      // 客户端按发生日和完整编号每天只报一次。相同的请求可以来自多台电脑，不能再按编号去重。
      if (item.day < first || item.day > day) continue
      addCount(rankings.all, item, weight)
      addCount(rankingFor(rankings.days, item.day), item, weight)
      addCount(rankingFor(rankings.versions, item.version), item, weight)
      if (events.length) observed.add(detailKey(item))
    }
  }
  for (const event of events) addChecks(event, observed, rankings)
  return rankings
}

function share(part, total) {
  return `${Math.round(part)} / ${Math.round(total)}（${formatShare(part, total)}）`
}

function renderRanking(title, ranking, unit) {
  const rows = [...ranking.codes.values()]
    .sort((left, right) => right.total - left.total || left.code.localeCompare(right.code, 'en'))
    .slice(0, 10)
  const lines = [
    `## ${title}（估算${unit}）`, '',
    `- 原因不明 unk 占全部问题记录的 ${share(ranking.unknown, ranking.total)}。`,
    ranking.checks
      ? `- 缺少证据 na 占明细中检查项的 ${share(ranking.na, ranking.checks)}。`
      : '- 缺少证据 na 只在检查明细里。没有可用的明细，无法统计。',
    '',
    `| 编号 | 步骤 | 原因 | ${unit} | Windows | macOS | Linux | 最早观测版本 |`,
    '|---|---|---|---:|---:|---:|---:|---|',
  ]
  for (const row of rows) {
    const { tool, step, reason } = problemLabels(row.code)
    const action = [plans[row.code.slice(0, 3)][0], tool, step].filter(Boolean).join(' · ')
    const why = reason ?? otherReasons[row.code.split('-').at(-1)]
    const counts = [row.total, row.windows, row.macos, row.linux].map(Math.round)
    lines.push(`| ${[row.code, action, why, ...counts, row.earliest].join(' | ')} |`)
  }
  return lines.join('\n')
}

function renderReport({ usage, window }, events) {
  if (!usage) return '无数据。无法读取日报路径或 clientRequestQuery，请 Alex 确认现有只读权限。\n'
  const { all, days, versions } = summarize(usage, window, events)
  const start = new Date(window.start).toISOString().slice(0, 16).replace('T', ' ')
  const end = new Date(window.end).toISOString().slice(0, 16).replace('T', ' ')
  const lines = [
    '# 星芒问题排行（仅供本机查看）', '',
    `查询时段为 UTC ${start} 至 ${end}，不含结束时刻。按发生日统计，每组最多列十种。`,
  ]
  if (window.clamped) lines.push('受统计保留时间限制，查询时段已缩短。')
  if (!all.total) return [...lines, '无数据。没有可用的问题计数，无法判断是否发生过问题。', ''].join('\n')
  lines.push('同一问题一台电脑一天只计一次，跨天按台日累计。当天数据可能未收齐，漏报和延迟会低估影响。最早观测版本指这段时间里见过的最低版本，不能据此认定故障从该版引入。')
  if (usage.sampleInterval > 1) lines.push('已按抽样倍数估算，显示时四舍五入。')
  lines.push('', renderRanking('全部版本', all, '台日'))
  for (const day of [...days.keys()].sort().reverse()) lines.push('', renderRanking(formatUsageDay(day), days.get(day), '台数'))
  for (const version of [...versions.keys()].sort(compareReleaseVersions).reverse()) {
    lines.push('', renderRanking(`版本 ${version}`, versions.get(version), '台日'))
  }
  return lines.join('\n') + '\n'
}

function localFile(value) {
  if (!value || /^[\\/]{2}/.test(value)) throw new Error('请指定本机文件')
  const file = path.resolve(value)
  if (process.platform === 'win32' && (!/^[a-z]:\\/i.test(file) || file.slice(2).includes(':')
    || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(path.basename(file)))) throw new Error('请指定本机文件')
  const parent = path.dirname(file)
  if (path.relative(fs.realpathSync.native(parent), parent)) throw new Error('目录不能是链接')
  return file
}

function parseArguments(argv) {
  const options = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]
    if (!['--output', '--days', '--details'].includes(key) || options.has(key) || !argv[index + 1]) throw new Error('参数无效')
    options.set(key, argv[index + 1])
  }
  const output = localFile(options.get('--output'))
  const relative = path.relative(path.resolve(__dirname, '..'), output)
  if ((!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) || !/\.md$/i.test(output)
    || fs.lstatSync(output, { throwIfNoEntry: false })) throw new Error('请在仓库外指定新的 Markdown 文件')
  return { output, days: parseDays(options.get('--days') ?? '7'), details: options.get('--details') }
}

async function readEvents(details) {
  if (!details) return []
  const { readBoundedRegularFile } = require('./cos-sync-utils.cjs')
  const bytes = await readBoundedRegularFile(localFile(details), { maxBytes: 8 * 1024 * 1024 })
  const events = JSON.parse(bytes.toString('utf8'))
  if (!Array.isArray(events)) throw new Error('请提供事件数组')
  return events
}

async function main(argv, { env = process.env, now = new Date(), fetchImpl = fetch } = {}) {
  if (env.CI || env.GITHUB_ACTIONS || env.GITHUB_STEP_SUMMARY || env.GITHUB_OUTPUT) throw new Error('仅供本机使用')
  const { output, days, details } = parseArguments(argv)
  const events = await readEvents(details)
  const end = Math.floor(now.getTime() / 60000) * 60000
  const dayMs = 86400000
  const from = (Math.floor((end - 1) / dayMs) - days + 1) * dayMs
  let report
  try {
    const data = await collectUsageSince({ token: env.CLOUDFLARE_ANALYTICS_TOKEN, from, now, fetchImpl, includeProblems: true })
    report = renderReport(data, events)
  } catch (error) {
    if (!(error instanceof StatsError)) throw error
    // 服务端错误可能含查询原文。即便只失败了一个时段，也不能用剩下的时段排榜。
    report = '无数据。未能完整读取日报，请检查网络并请 Alex 确认 clientRequestQuery 的只读权限。\n'
  }
  fs.writeFileSync(output, report, { flag: 'wx', mode: 0o600 })
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(() => {
    console.error('未生成报告。请在本机运行，指定仓库外的新文件 --output <文件.md>，可选 --days 1至31 和 --details <事件数组.json>。')
    process.exitCode = 1
  })
}

module.exports = { main }
