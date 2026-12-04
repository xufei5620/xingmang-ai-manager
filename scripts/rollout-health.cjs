#!/usr/bin/env node
// 放量体检（商业级差距报告 G02 第 2 步）：正在分批放量时，拿新版本和其余版本的每天打卡比一比，出一句
// 「建议放开 / 建议停住 / 再等等」。只在 GitHub Actions 的 rollout-health 工作流里跑，怎么用见
// docs/RELEASING.md「分批放量」。
//
// 做法照谷歌 SRE 的金丝雀：同一段时间里，拿到新版的那一小批（金丝雀）和还在旧版的其余电脑（对照）
// 比出错率，新版明显更差就停下交给人判断。数据是每天打卡（electron/usage-stats.ts，0.2.23 起），从
// update-feed-stats.cjs 借查询和解码；打卡不带电脑编号，一天一条就是一台电脑。
//
// 为什么每天中午跑、不跟早上 6:17 的版本统计一起：打卡按 UTC 分天、一天只发一次。新版装上的那天，电脑
// 早上多半已经用旧版发过当天那条了，新版这一天出的错要到第二天北京时间 8 点以后打开时才发出来。早上 6:17
// 正好赶在这之前，几乎看不到新版的打卡；中午时上午开过机的电脑都发过了。
//
// 只给建议，不动线上：放开、停住都要产品所有者在 service-status 那里批一次。
//
// 仓库公开，运行页谁都能看，所以和版本统计一样只写每 100 台·天几次和「样本够不够」，不写台数。
//
// 两个站（0.2.27 起，yoyo 2026-12-03 选「两包」）：星芒站、历史站各有一份状态文件，放量各放各的，工作流按站
// 各体检一次（--site）。每天打卡不分两套包（electron/usage-stats.ts 的地址两套一样），比的数是合在一起的。
const fs = require('node:fs')
const { UPDATE_MANIFESTS, compareReleaseVersions } = require('./update-release-utils.cjs')
const { StatusInputError, parseCurrentStatus, parsePublishedDates } = require('./service-status.cjs')
const { StatsError, collectUsageSince } = require('./update-feed-stats.cjs')

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
// 发出去不满这么久不建议放开：上面说的打卡要隔天才到，满 20 小时才覆盖到第二天上午开机的那一批。
const MIN_OBSERVATION_HOURS = 20
// 样本一直攒不够（客户少、放量比例小）时，满两天、又没看出问题就照样建议放开，只是写明只能粗看：
// 一直等下去，分批就成了不发。
const LONG_OBSERVATION_HOURS = 44
// 新版的打卡加起来不到这么多台·天时只算「样本少」；对照组也要这么多才拿来比。和版本统计的 SMALL_SAMPLE 一致。
const MIN_MACHINE_DAYS = 20
// 放量挂了很久没放开时只看最近这几天，Cloudflare 也只留这么久左右。
const MAX_WINDOW_DAYS = 7
// 新版比对照差到两倍以上、每 100 台·天多出 2 次以上、新版自己出过至少 3 次，才算明显变差：
// 单台电脑反复出错、或者一两次的波动，不该让一整版停下。
const RELATIVE_FACTOR = 2
const MIN_RATE_GAP = 2
const MIN_EVENTS = 3
// 没有可比的对照时（0.2.23 是第一版打卡的，它的上一版不发）只拦明摆着坏掉的：
// 每 10 台电脑一天就有 1 次闪退。
const CRASH_CEILING = 10
// 下好了新版、试着装过还停在旧版的，占「试过的」两成以上算装不上。
const INSTALL_FAILURE_SHARE = 0.2

function countOf(items, codes) {
  return items.reduce((sum, item) => sum + (codes.includes(item.code) ? item.count : 0), 0)
}

function totalOf(items) {
  return items.reduce((sum, item) => sum + item.count, 0)
}

// 比的几样都是新版本身出不出问题。「星芒更新出错」不比：对照组那边正在往新版升，升不上去算在它头上，
// 两边不对等；升新版升不上去单独看下面的 installFailures。
const METRICS = [
  { id: 'crash', label: '意外退出（闪退）', count: (record) => countOf(record.hangs, ['e']) },
  { id: 'freeze', label: '卡住（窗口没响应、整个界面卡 2 秒以上）', count: (record) => countOf(record.hangs, ['w', 's']) },
  { id: 'payment', label: '付款页没打开', count: (record) => countOf(record.hangs, ['pf']) },
  { id: 'tools', label: '装工具失败', count: (record) => totalOf(record.installs) },
]
const SCOPES = [['all', '合计'], ['windows', 'Windows'], ['mac', 'Mac'], ['linux', 'Linux']]
const PLATFORM_IDS = SCOPES.map(([id]) => id).filter((id) => id !== 'all')
const PLAIN_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/

class RolloutHealthError extends Error {}

// 跟 service-status.cjs、publish-guard.cjs 里的叫法一样。
const SITE_LABELS = { xm: '星芒站', api: '历史站' }

function siteLabelOf(site) {
  if (site === undefined || site === null) return null
  if (!Object.hasOwn(SITE_LABELS, site)) throw new RolloutHealthError(`不认识的站：${site}（只认 xm 或 api）`)
  return SITE_LABELS[site]
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeVersion(value) {
  return typeof value === 'string' ? value.trim().replace(/^v/i, '') : ''
}

function compareVersions(left, right) {
  try {
    return compareReleaseVersions(left, right)
  } catch {
    return null
  }
}

/**
 * 线上状态文件里正在进行的分批放量；没有、版本号读不懂、或者已经是 100（等于全放）时是 null。
 * 只管某几种安装包的（「@linux」这类）照样体检，样本够不够按它管的那几个平台算（见 controlledPlatformsOf）。
 */
function readActiveRollout(status) {
  const rollout = isRecord(status) ? status.rollout : null
  if (!isRecord(rollout) || typeof rollout.percent !== 'number' || !Number.isFinite(rollout.percent)) return null
  const version = normalizeVersion(rollout.version)
  // 自己跟自己比不出 0 就是读不懂的版本号。
  if (compareVersions(version, version) !== 0 || rollout.percent >= 100) return null
  const platforms = Array.isArray(rollout.platforms) ? rollout.platforms.filter((name) => typeof name === 'string') : []
  return { version, percent: Math.max(0, rollout.percent), ...(platforms.length ? { platforms } : {}) }
}

/**
 * 放量只管某几种安装包时，它管的是哪几个平台；不限平台是 null。打卡只分得出 Windows / Mac / Linux，
 * 「mac-arm64」这类按 Mac 算。其余平台已经全放了，它们的新版打卡再好也说明不了放量管着的这几个。
 */
function controlledPlatformsOf(rollout) {
  if (!rollout.platforms) return null
  const names = [...new Set(rollout.platforms.map((name) => name.toLowerCase().split('-')[0]))]
  const known = names.filter((name) => SCOPES.some(([id]) => id !== 'all' && id === name))
  return known.length ? known : null
}

/** 一份更新清单对应打卡里的哪个平台（打卡把 macOS 记成 mac）；不是更新清单是 null。 */
function manifestPlatformOf(name) {
  const entry = Object.entries(UPDATE_MANIFESTS).find(([, names]) => names.includes(name))
  if (!entry) return null
  return entry[0] === 'macos' ? 'mac' : entry[0]
}

/**
 * 工作流传进来的「清单名=版本号」（latest.yml=0.2.24 latest-mac.yml=0.2.24 …），返回清单名 → 版本号。
 * 认不出的清单名、版本号整条不要；404 的清单工作流本来就不传。
 */
function parseManifestVersions(input) {
  const versions = new Map()
  for (const token of String(input ?? '').split(/\s+/).filter(Boolean)) {
    const separator = token.indexOf('=')
    if (separator <= 0) continue
    const name = token.slice(0, separator)
    const version = normalizeVersion(token.slice(separator + 1))
    if (manifestPlatformOf(name) && PLAIN_VERSION.test(version)) versions.set(name, version)
  }
  return versions
}

/**
 * 线上更新清单已经是放量这一版的平台。Linux 两个架构各一份，有一份到了就算。不知道清单（没传）时是 null，
 * 当每个平台都发了。
 */
function publishedPlatformsOf(manifestVersions, version) {
  if (!manifestVersions || manifestVersions.size === 0) return null
  const platforms = [...manifestVersions].filter(([, live]) => compareVersions(live, version) === 0).map(([name]) => manifestPlatformOf(name))
  return PLATFORM_IDS.filter((id) => platforms.includes(id))
}

function describeScopes(ids) {
  return ids.map((id) => SCOPES.find(([scope]) => scope === id)[1]).join('、')
}

function sumWeights(records) {
  return records.reduce((sum, record) => sum + record.weight, 0)
}

function measure(records, metric) {
  const machineDays = sumWeights(records)
  const events = records.reduce((sum, record) => sum + metric.count(record) * record.weight, 0)
  return { machineDays, events, rate: machineDays > 0 ? events * 100 / machineDays : null }
}

function failedToInstall(record, version) {
  return record.update.state === 'ff' && record.update.version === version
}

/**
 * 对照组电脑里，下好了新版、试着装过还停在旧版的（打卡里「新版装上没有」是 ff~新版本号）占「试过的」多少。
 * 试过的 = 这些 + 已经在新版上打卡的。新装的客户也算进后者，只会让比例偏低一点。对照组都不打卡
 * （上一版早于 0.2.23）时看不出，是 null。
 */
function measureInstallFailures(newRecords, baselineRecords, version) {
  const failed = sumWeights(baselineRecords.filter((record) => failedToInstall(record, version)))
  const tried = failed + sumWeights(newRecords)
  if (sumWeights(baselineRecords) === 0) return { failed, tried, share: null }
  return { failed, tried, share: tried > 0 ? failed / tried : null }
}

function formatRate(value) {
  return value === null ? '-' : value.toFixed(1)
}

function formatHours(hours) {
  return hours < 1 ? '不到 1' : String(Math.floor(hours))
}

/**
 * 体检本身，纯函数。records 是 update-feed-stats.cjs 的 summarizeUsage 认出来的打卡（带 weight）；
 * releasedAt 是新版发出去的时刻（毫秒），approximate 表示只知道出包时间、实际发出去可能更晚。
 * publishedPlatforms 是线上清单已经是这一版的平台（publishedPlatformsOf），null 表示不知道、当都发了。
 * 返回 { verdict, rollout, headline, reasons, notes, table, silent }，verdict 是 open / stop / wait / unknown；
 * silent 是该有新版打卡、却一条都没有的平台。
 */
function assessRolloutHealth({ rollout, releasedAt, approximate = false, records, now, publishedPlatforms = null }) {
  const version = rollout.version
  const hours = (now.getTime() - releasedAt) / HOUR_MS
  const newRecords = records.filter((record) => record.app === version)
  const baselineRecords = records.filter((record) => record.app !== null && compareVersions(record.app, version) === -1)
  const controlled = controlledPlatformsOf(rollout)
  // 平台那几格不能只看新版有没有打卡：某个平台一台都没升上去时，新版那边一条它的打卡也没有，它装不上的
  // 那些会被别的平台升上去的摊薄在合计里（R29-05，#1380 那次就是 Mac 大半停在旧版）。所以有电脑试着装过
  // 新版的平台、这次放量管着的平台都单列一格。
  const seen = [...newRecords, ...baselineRecords.filter((record) => failedToInstall(record, version))]
  // 只看「试着装过」还不够：新版下不下来、装之前就挂了的平台，打卡里连「装没装上」都没有，新版那边也一条
  // 都没有，样本够不够又按合计算，别的平台升上去的照样把它顶过去（R29-05 复查时剩下的那一半）。所以这次放量
  // 该推到的平台要各自有新版打卡：放量管着的平台都算；不限平台时，有电脑还停在旧版打卡的平台（有客户）算。
  // 线上清单还不是这一版的平台（Linux 先不发，Linux 清单停在旧版）那边的电脑本来拿不到，不算。
  const expected = PLATFORM_IDS.filter((id) => (!publishedPlatforms || publishedPlatforms.includes(id))
    && (controlled ? controlled.includes(id) : baselineRecords.some((record) => record.platform === id)))
  const silent = expected.filter((id) => !newRecords.some((record) => record.platform === id))
  const scopes = SCOPES.filter(([id]) => id === 'all' || controlled?.includes(id) || silent.includes(id) || seen.some((record) => record.platform === id))
  const reasons = []
  // 有电脑下好了新版没装上、可试着装过的还太少，看不出是个别电脑还是整个平台都装不上的平台。
  const unsettled = []
  const table = []
  let comparable = false
  for (const [id, label] of scopes) {
    const scopeNew = id === 'all' ? newRecords : newRecords.filter((record) => record.platform === id)
    const scopeBase = id === 'all' ? baselineRecords : baselineRecords.filter((record) => record.platform === id)
    const newDays = sumWeights(scopeNew)
    const baseDays = sumWeights(scopeBase)
    const enoughNew = newDays >= MIN_MACHINE_DAYS
    const enoughBase = baseDays >= MIN_MACHINE_DAYS
    if (id === 'all' && enoughBase) comparable = true
    const where = id === 'all' ? '' : `${label} 上`
    const rows = []
    for (const metric of METRICS) {
      const fresh = measure(scopeNew, metric)
      const base = measure(scopeBase, metric)
      rows.push({ id: metric.id, label: metric.label, fresh: fresh.rate, base: base.rate })
      if (!enoughNew || fresh.events < MIN_EVENTS) continue
      if (enoughBase) {
        if (fresh.rate >= base.rate * RELATIVE_FACTOR && fresh.rate - base.rate >= MIN_RATE_GAP) {
          reasons.push(`${where}${metric.label}：新版每 100 台·天 ${formatRate(fresh.rate)} 次，还在旧版的 ${formatRate(base.rate)} 次`)
        }
      } else if (metric.id === 'crash' && fresh.rate >= CRASH_CEILING) {
        reasons.push(`${where}${metric.label}：新版每 100 台·天 ${formatRate(fresh.rate)} 次，平均每 10 台电脑一天就闪退一次以上`)
      }
    }
    const install = measureInstallFailures(scopeNew, scopeBase, version)
    // 一台都没升上去（试过的全没装上）时不等攒够 20 台·天：停住只是先不自动推、交给人看，再等一天，
    // 这个平台又多一批电脑下了新版装不上。
    if (install.share !== null && install.failed >= MIN_EVENTS && install.share >= INSTALL_FAILURE_SHARE && (install.tried >= MIN_MACHINE_DAYS || newDays === 0)) {
      const stuck = newDays === 0 ? '全都还停在旧版，一台都没升上去' : `里 ${(install.share * 100).toFixed(0)}% 还停在旧版`
      reasons.push(`${where}升新版没装上：下好了新版、试着装过的电脑${stuck}`)
    } else if (id !== 'all' && install.failed > 0 && install.tried < MIN_MACHINE_DAYS) {
      unsettled.push({ id, installed: newDays > 0 })
    }
    table.push({ id, label, enoughNew, enoughBase, rows, installShare: install.share })
  }
  // 样本够不够、有没有打卡，按这次放量管着的平台算；不限平台时就是全部。
  const subjectRecords = controlled ? newRecords.filter((record) => controlled.includes(record.platform)) : newRecords
  const subject = controlled ? `${describeScopes(controlled)} 上` : ''
  const newDays = sumWeights(subjectRecords)
  // 别的平台升上去的再多，也顶不了这几个平台装不装得上：一台都没升上去的一直等，有升上去的满 44 小时才照
  // 「样本少」那样放开。
  const pending = unsettled.filter((spot) => !spot.installed || hours < LONG_OBSERVATION_HOURS)
  const notes = []
  if (approximate) notes.push('查不到 GitHub 上这一版的发布时间，「发出去多久」按更新清单里的出包时间算，实际发出去可能更晚。')
  if (!comparable) notes.push('没有可比的对照：还在旧版的电脑打卡太少，或者它们的版本早于 0.2.23、本来就不打卡（0.2.23 自己放量时就是这样）。这次只看了新版自己有没有明摆着坏掉。')
  if (rollout.percent === 0) notes.push('现在是停住的（只给自己点「检查更新」的人），新版的样本会比平时少。')
  let verdict
  let headline
  if (reasons.length) {
    verdict = 'stop'
    headline = `建议停住 ${version}：${reasons.join('；')}。`
  } else if (newDays === 0 && hours >= LONG_OBSERVATION_HOURS) {
    verdict = 'unknown'
    headline = `看不出 ${version} 稳不稳：发出去 ${formatHours(hours)} 小时，${subject}新版一条打卡都没收到。照老办法看客服群和反馈报告再定。`
  } else if (hours < MIN_OBSERVATION_HOURS) {
    verdict = 'wait'
    headline = `再等等，${version} 先不放开：发出去才 ${formatHours(hours)} 小时，新版装上那天的问题要第二天上午才报上来，满 ${MIN_OBSERVATION_HOURS} 小时再看。`
  } else if (pending.length) {
    verdict = 'wait'
    headline = `再等等，${version} 先不放开：${describeScopes(pending.map((spot) => spot.id))} 上有电脑下好了新版没装上，试着装过的还不到 ${MIN_MACHINE_DAYS} 台·天，看不出是个别电脑的问题还是都装不上。`
  } else if (newDays < MIN_MACHINE_DAYS && hours < LONG_OBSERVATION_HOURS) {
    verdict = 'wait'
    headline = `再等等，${version} 先不放开：发出去 ${formatHours(hours)} 小时，${subject}新版的打卡还不到 ${MIN_MACHINE_DAYS} 台·天，看不准。`
  } else if (silent.length && hours < LONG_OBSERVATION_HOURS) {
    verdict = 'wait'
    headline = `再等等，${version} 先不放开：发出去 ${formatHours(hours)} 小时，${describeScopes(silent)} 上新版一条打卡都还没有，别的平台升得好顶不了它。`
  } else if (silent.length) {
    // 和整个新版一条打卡都没有一样，两天后说看不出、交给人看：可能是新版没推到这个平台、装不上，也可能只是
    // 这个平台的客户少、正好没轮到，打卡里分不出来。
    verdict = 'unknown'
    headline = `看不出 ${version} 在 ${describeScopes(silent)} 上稳不稳：发出去 ${formatHours(hours)} 小时，${describeScopes(silent)} 上新版一条打卡都没收到，别的平台升得好顶不了它。照老办法看客服群和反馈报告再定。`
  } else {
    verdict = 'open'
    let rough = ''
    if (newDays < MIN_MACHINE_DAYS) rough = `（${subject}样本少，只能粗看）`
    else if (unsettled.length) rough = `（${describeScopes(unsettled.map((spot) => spot.id))} 上试着装新版的还少，装不装得上只能粗看）`
    headline = `建议放开 ${version}：发出去 ${formatHours(hours)} 小时，${comparable ? '和还在旧版的电脑比' : '只看新版自己'}，闪退、卡住、付款页、装工具都没有明显变差${rough}。`
  }
  return { verdict, rollout, hours, headline, reasons, notes, table, silent }
}

const NEXT_STEPS = {
  open: (version) => `要放开就跑一次 **service-status**，「分批放量」填 \`none\`，批一次（docs/RELEASING.md「分批放量」）。不急的话也可以再看一天，${version} 照现在的比例继续推。`,
  stop: (version) => `先跑一次 **service-status**，「分批放量」填 \`${version} 0\` 停住：自动检查一个都不推，已经装上的不受影响。再照 docs/RELEASING.md 第 8 节看要不要撤回或退回。`,
  wait: () => '不用动，明天中午这一次会再看。',
  unknown: (version, result) => (result.silent?.length
    ? `去 update-feed-stats 的「还停在旧版本的电脑下过新版没有」看 ${describeScopes(result.silent)} 那边：下过新版却没升上来是装不上，没下过是新版没推到它们。拿不准先跑一次 **service-status**，「分批放量」填 \`${version} 0\` 停住，再照老办法看客服群和反馈报告。`
    : '看看每天打卡是不是整个没收到（update-feed-stats 最后一节）：都没有的话是打卡出了问题，不是这一版的问题。'),
}
const VERDICT_TITLES = { open: '建议放开', stop: '建议停住', wait: '再等等', unknown: '看不出' }

function renderTable(table) {
  const columns = table.flatMap((scope) => [[scope, 'fresh', `${scope.label} 新版`], [scope, 'base', `${scope.label} 还在旧版`]])
  const lines = [
    `| 每 100 台·天几次 | ${columns.map(([, , title]) => title).join(' | ')} |`,
    `|---|${columns.map(() => '---:').join('|')}|`,
  ]
  for (const [index, metric] of METRICS.entries()) {
    lines.push(`| ${metric.label} | ${columns.map(([scope, side]) => formatRate(scope.rows[index][side])).join(' | ')} |`)
  }
  lines.push(`| 样本 | ${columns.map(([scope, side]) => ((side === 'fresh' ? scope.enoughNew : scope.enoughBase) ? '够' : `不到 ${MIN_MACHINE_DAYS} 台·天`)).join(' | ')} |`)
  const installs = table.filter((scope) => scope.installShare !== null).map((scope) => `${scope.label} ${(scope.installShare * 100).toFixed(1)}%`)
  lines.push('', `- **升新版没装上**（下好了新版、试着装过还停在旧版的，占试过的比例）：${installs.length ? installs.join('、') : '看不出（还在旧版的电脑不打卡）'}`)
  return lines
}

/**
 * 写到运行摘要页的一节。第一行是一句话结论，早上的日汇总和巡检照抄它。
 * 给了站（xm / api）时第一行写明是哪套包，下一步提醒 service-status 选对「改哪套包」。
 */
function renderRolloutHealth(result, checkedAt, site = null) {
  const label = siteLabelOf(site)
  const where = label ? `${label}那套包，` : ''
  const time = new Date(checkedAt.getTime() + 8 * HOUR_MS).toISOString().slice(5, 16).replace('T', ' ')
  if (result.verdict === 'none') return `**放量体检（${where}北京时间 ${time}）：${result.headline}**\n`
  const choose = label && (result.verdict === 'open' || result.verdict === 'stop')
    ? ` 跑 service-status 时「改哪套包」选只改${label}那套；两个站这次结论一样就选两套都改。`
    : ''
  const lines = [
    `**放量体检（${where}北京时间 ${time}）：${VERDICT_TITLES[result.verdict]}。** ${result.headline}`,
    '',
    `现在${label ? `${label}` : ''}线上：${result.rollout.version} ${result.rollout.percent === 0 ? '先不自动推，只给自己点「检查更新」的人' : `先推给 ${result.rollout.percent}% 的电脑`}${result.rollout.platforms ? `（只管 ${result.rollout.platforms.join('、')}）` : ''}。`,
    '',
    `**下一步**：${NEXT_STEPS[result.verdict](result.rollout.version, result)}${choose}`,
    '',
  ]
  if (result.table.length) lines.push('### 新版和还在旧版的电脑比', '', ...renderTable(result.table), '')
  lines.push(
    '### 怎么比的',
    '',
    `- 数的是新版发出去以后的每天打卡（最多最近 ${MAX_WINDOW_DAYS} 天），新版和比它旧、还开着打卡的版本各算一份。同一段时间、同一批客户，两边差得多才算问题。`,
    `- 停住的条件：新版自己出过至少 ${MIN_EVENTS} 次、样本够，又比还在旧版的多出一倍以上、每 100 台·天多 ${MIN_RATE_GAP} 次以上；没有可比的对照时，只拦每 100 台·天闪退 ${CRASH_CEILING} 次以上的。`
      + `升新版没装上的占两成以上也停住。`,
    `- 放开的条件：发出去满 ${MIN_OBSERVATION_HOURS} 小时、新版样本够、没有上面的情况；样本一直不够的，满 ${LONG_OBSERVATION_HOURS} 小时也建议放开，写明只能粗看。`,
    `- 每个平台单独算：有新版打卡的、有电脑下好了新版没装上的、这次放量管着的平台各占一格。某个平台试着装的一台都没升上去，攒到 ${MIN_EVENTS} 台·天就停住；`
      + '试着装的还太少就再等等，不拿别的平台升得好顶它。放量只管某几个平台时，样本够不够按那几个平台算。',
    `- 该推到的平台（放量管着的；不限平台时是有电脑还停在旧版、线上清单已经是新版的）新版一条打卡都没有，满 ${LONG_OBSERVATION_HOURS} 小时以前再等等，之后说看不出，不建议放开。`,
    '- Sentry 上新冒出来的报错没算进来：发版用的 Sentry 令牌只能传对照表、读不了报错（商业级差距报告 G06）。放量期间去 Sentry 按这一版的 release 筛一眼；同一个报错一小时超过 10 次 Sentry 会直接发邮件。',
  )
  if (label) {
    lines.push('- 每天打卡不分两套包（两套包打卡用的是同一个地址），上面的数是星芒站、历史站两套包的电脑合在一起算的。两套是同一份代码，只差默认账号和更新目录；两个站放量的版本或比例不一样时，这份结论只能粗看。')
  }
  for (const note of result.notes) lines.push(`- ${note}`)
  return `${lines.join('\n')}\n`
}

/**
 * 读不到放量、线上清单不是放量那一版时直接给结论，不用查 Cloudflare。返回 null 表示要往下查。
 * publishedDates 是线上各份清单「版本 → 出包时间」，releasedAt 是 GitHub 上这一版 Release 的发布时间（可能没有）。
 */
function planRolloutHealth({ status, publishedDates, releasedAt, now }) {
  const rollout = readActiveRollout(status)
  if (!rollout) return { done: { verdict: 'none', headline: '现在没有在分批放量（新版本已经全部放开），没有要体检的。' } }
  const packagedAt = publishedDates.get(rollout.version)
  if (packagedAt === undefined) {
    return { done: { verdict: 'none', headline: `状态文件里的分批放量写的是 ${rollout.version}，线上更新清单不是这一版（还没发出去，或者已经退回），没有要体检的。` } }
  }
  const published = Number.isFinite(releasedAt) && releasedAt >= packagedAt ? releasedAt : null
  const start = published ?? packagedAt
  return {
    rollout,
    releasedAt: start,
    approximate: published === null,
    from: Math.max(start, now.getTime() - MAX_WINDOW_DAYS * DAY_MS),
  }
}

function parseArguments(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    if (!flag.startsWith('--') || argv[index + 1] === undefined) throw new RolloutHealthError(`参数不对：${flag}`)
    options[flag.slice(2)] = argv[index + 1]
  }
  return options
}

function readStatus(file) {
  return parseCurrentStatus(file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
}

/** 工作流要先知道放量的是哪一版，才能去 GitHub 查它的发布时间；没在放量时输出空行。 */
function rolloutVersion(file) {
  return readActiveRollout(readStatus(file))?.version ?? ''
}

async function runRolloutHealth({ status, publishedDates, manifestVersions = new Map(), releasedAt, now = new Date(), collectUsage, site = null }) {
  const label = siteLabelOf(site)
  const plan = planRolloutHealth({ status, publishedDates, releasedAt, now })
  if (plan.done) return { verdict: plan.done.verdict, report: renderRolloutHealth(plan.done, now, site) }
  const publishedPlatforms = publishedPlatformsOf(manifestVersions, plan.rollout.version)
  // 刚发出去一个小时以内，Cloudflare 里还没有新版的打卡，也省一次查询。
  if (now.getTime() - plan.releasedAt < HOUR_MS) {
    const result = assessRolloutHealth({ rollout: plan.rollout, releasedAt: plan.releasedAt, approximate: plan.approximate, records: [], now, publishedPlatforms })
    return { verdict: result.verdict, report: renderRolloutHealth(result, now, site) }
  }
  const { usage } = await collectUsage(plan.from, now)
  if (!usage) {
    return { verdict: 'unknown', report: `**放量体检${label ? `（${label}那套包）` : ''}：看不出。** 这个套餐的 Cloudflare 统计不能按请求路径分，每天打卡没法数。照老办法看客服群和反馈报告再定 ${plan.rollout.version} 放不放开。\n` }
  }
  const result = assessRolloutHealth({ rollout: plan.rollout, releasedAt: plan.releasedAt, approximate: plan.approximate, records: usage.records, now, publishedPlatforms })
  let report = renderRolloutHealth(result, now, site)
  if (usage.sampleInterval > 1) report += `- 这段时间 Cloudflare 是抽样记的（最多每 ${Math.round(usage.sampleInterval)} 次记 1 次），每条按抽样倍数折算，数字有误差。\n`
  return { verdict: result.verdict, report }
}

async function main(argv) {
  const [command, ...rest] = argv
  const options = parseArguments(rest)
  if (command === 'rollout-version') {
    console.log(rolloutVersion(options.status))
    return
  }
  if (command !== 'check') throw new RolloutHealthError('用法：rollout-health.cjs rollout-version --status <file> | check --status <file> --published-dates <…> [--manifest-versions <…>] [--released-at <ISO 时间>] [--site xm|api]')
  const { verdict, report } = await runRolloutHealth({
    site: options.site ?? null,
    status: readStatus(options.status),
    publishedDates: parsePublishedDates(options['published-dates']),
    manifestVersions: parseManifestVersions(options['manifest-versions']),
    releasedAt: Date.parse(String(options['released-at'] ?? '')),
    collectUsage: (from, now) => collectUsageSince({ token: process.env.CLOUDFLARE_ANALYTICS_TOKEN, from, now }),
  })
  // 停住的那一条另打一行黄色提示：运行页面上一眼看得到。
  if (verdict === 'stop') console.log(`::warning::${report.split('\n')[0].replace(/\*/g, '')}`)
  process.stdout.write(report)
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    const known = error instanceof RolloutHealthError || error instanceof StatsError || error instanceof StatusInputError
    console.error(`::error::${known ? error.message : '放量体检脚本自身出错，看上面的日志'}`)
    if (!known) console.error(error)
    process.exit(1)
  })
}

module.exports = {
  CRASH_CEILING,
  LONG_OBSERVATION_HOURS,
  MIN_MACHINE_DAYS,
  MIN_OBSERVATION_HOURS,
  RolloutHealthError,
  assessRolloutHealth,
  parseManifestVersions,
  planRolloutHealth,
  readActiveRollout,
  renderRolloutHealth,
  rolloutVersion,
  runRolloutHealth,
}
