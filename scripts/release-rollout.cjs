#!/usr/bin/env node
// 发版时的分批放量（商业级差距报告 G02 第 1 步）：publish-release 触发时选「上传以后先推给多少」，
// 发布作业在换更新清单之前把它写进 service-status.json。
//
// 原来放量是另一条工作流（service-status），要人记着在触发发版之前先跑一次；0.2.20、0.2.21 都忘了，
// 等于全量发（10-27 遗漏盘点第 1 条）。现在比例是发版本身的一项输入，默认两成，写入和换清单在同一个
// 作业里、按先后两步走，顺序由工作流保证，不靠人记。
//
// 晚几秒写、不提前几小时写也够：0.2.19 起客户端每次检查更新都先重读一遍状态文件再读清单
// （electron/updater.ts 的 check），写完、核对客户读得到以后才换清单，换完以后来检查的都先看到放量。
//
// 这个脚本有两处用：
// - release-tag 作业（批准之前、不装依赖）用 describe 把这次选的比例写到运行页面上，批的人两次批准
//   之前都看得到；
// - publish 作业用 plan 算出要不要改状态文件、改成什么，真要改时写出新文件，交给工作流上传。
const fs = require('node:fs')
const path = require('node:path')
// update-release-utils.cjs 顶层不引第三方包（yaml 到 parseLatestMetadata 真用时才加载），release-tag 作业只跑
// describe、不装依赖也能 require 这个脚本。
const {
  MAX_METADATA_BYTES, UPDATE_MANIFEST_NAMES, assertMacosUpdateArchitectureInventory, compareReleaseVersions, parseLatestMetadata,
} = require('./update-release-utils.cjs')
const { StatusInputError, applyStatusChanges, describeStatus, parseCurrentStatus, validReleasePlatforms } = require('./service-status.cjs')
const { inspectStatusSignature } = require('./service-status-signature.cjs')
const { readPinnedPublicKeys } = require('./update-manifest-signature.cjs')

const PLAIN_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/
const DEVELOPER_ID_MANIFEST = 'developer-id/latest-mac.yml'
// 每份清单是哪个平台的，写法与 service-status.cjs 的平台表一致（只对这几种安装包分批时用）。
const MANIFEST_PLATFORMS = {
  'latest.yml': 'windows',
  'latest-mac.yml': 'mac',
  'latest-linux.yml': 'linux',
  'latest-linux-arm64.yml': 'linux',
}

class RolloutInputError extends Error {}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 工作流的选项写成「20: 先推给两成电脑（平时都选这个）」，冒号前面是百分比。也收只写数字的
 * （从接口触发时）。0 是「先不自动推」，100 是全部放开。
 */
function parseRolloutChoice(value) {
  const raw = String(value ?? '').trim()
  const match = /^(\d{1,3})\s*%?(?:\s*[:：].*)?$/s.exec(raw)
  const percent = match ? Number(match[1]) : Number.NaN
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new RolloutInputError(`「上传以后先推给多少」要选一个 0 到 100 的比例：${raw || '（空）'}`)
  }
  return percent
}

function plainVersion(value) {
  const version = String(value ?? '').trim().replace(/^v/i, '')
  if (!PLAIN_VERSION.test(version)) throw new RolloutInputError(`版本号要写成 0.2.23 这样：${value}`)
  return version
}

function describePercent(percent) {
  if (percent >= 100) return '全部放开，所有自动检查更新的电脑都会拿到'
  if (percent === 0) return '先不自动推，只给自己点「检查更新」的人'
  return `先自动推给 ${percent}% 的电脑，哪几台是固定的；自己点「检查更新」的不受限`
}

/**
 * release-tag 作业写到运行页面上的一段。批的人第一次批准（Mac 出包）和第二次批准（上传）之前都看得到。
 * 选了 100 另给一条黄色提示：那是快修通道里客户正卡着才用的，平时选了等于跳过分批。
 */
function describeRolloutChoice(version, percent) {
  const lines = [
    '### 上传以后先推给多少',
    '',
    `- ${plainVersion(version)}：${describePercent(percent)}。`,
  ]
  let warning = null
  if (percent >= 100) {
    warning = '这次选了「100：全部放开」：上传一完成，所有自动检查更新的电脑都会拿到这一版，没有先放两成观察这一步。只有快修通道里客户正卡着、要强制更新的才这样发（docs/RELEASING.md「热修版本」）；不是的话，取消这次运行，重新触发时选 20。'
  } else {
    lines.push('- 发布作业在换更新清单之前写好，第二天中午 rollout-health 会给出「放开还是停住」的建议；放开要再跑一次 service-status，「分批放量」填 `none`。')
  }
  if (warning) lines.push('', `> ⚠️ ${warning}`)
  return { lines, warning }
}

function readLiveVersions(directory, batch) {
  const live = new Map()
  // 工作流核过正式线路后才会留下这个目录。首次发版读到 404 可以没有文件，不能把漏查当 404。
  if (batch && (!directory || !fs.lstatSync(path.join(directory, 'developer-id'), { throwIfNoEntry: false })?.isDirectory())) {
    throw new RolloutInputError('没有核对 Mac 正式线路的线上清单，算不清分批放量')
  }
  if (!directory) return live
  for (const relative of batch ? [...UPDATE_MANIFEST_NAMES, DEVELOPER_ID_MANIFEST] : UPDATE_MANIFEST_NAMES) {
    const file = path.join(directory, relative)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    if (batch && (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_METADATA_BYTES)) {
      throw new RolloutInputError(`${relative} 不是有效的线上清单，算不清分批放量`)
    }
    const name = path.basename(relative)
    const metadata = parseLatestMetadata(fs.readFileSync(file, 'utf8'), name)
    if (batch && name === 'latest-mac.yml') {
      if (Object.hasOwn(metadata, 'xingmangDeveloperIdSha1') !== (relative === DEVELOPER_ID_MANIFEST)) {
        throw new RolloutInputError(`${relative} 与 Mac 签名线路不符，算不清分批放量`)
      }
      assertMacosUpdateArchitectureInventory(metadata)
    }
    live.set(relative, metadata.version)
  }
  return live
}

function publishingManifests(directory) {
  const names = UPDATE_MANIFEST_NAMES.filter((name) => fs.existsSync(path.join(directory, name)))
  if (names.length === 0) throw new RolloutInputError('产物里没有任何更新清单，不知道这次发哪些平台，线上什么都没改')
  return names
}

function rolloutOf(status) {
  const rollout = status.rollout
  if (!isRecord(rollout) || typeof rollout.version !== 'string' || typeof rollout.percent !== 'number') return null
  return rollout
}

function sameVersion(left, right) {
  try {
    return compareReleaseVersions(String(left).trim().replace(/^v/i, ''), right) === 0
  } catch {
    return false
  }
}

/**
 * 算这次发布要把状态文件里的分批放量改成什么，返回 { input, message }。input 是交给 service-status.cjs
 * 的「分批放量」写法（「0.2.23 20」「none」「0.2.23 20@linux」），null 表示状态文件不用动。
 *
 * - 这次要发的清单线上全都已经是这个版本，或 1.0 起这批包含 Mac、已有一条 Mac 线路切换：
 *   同一次发布被重跑（Re-run failed jobs）。放量照线上不动：
 *   这期间可能已经有人填过 0 停住，重跑一次收尾不能又把它放回两成。
 * - 这个版本哪个平台都还没发出去：照这次选的写。线上要是已经有这一版的放量（以前的做法是发布之前先跑
 *   service-status，或者上一次触发写了、没发出去就取消了），也换成这次选的：批的人看着这次的选项批的。
 *   选 100 就清掉放量（线上本来没有就不动）。
 * - 别的平台已经发出去了、这次补发一个平台：线上有这一版的放量，就照它走（可能正停着）；没有
 *   （已经全部放开了），就只对这次新发的平台分批，已经全放的平台不受影响。线上的放量只管某几个平台、
 *   又不含这次补发的（比如全放以后补发过 Linux，留下「0.2.23 20@linux」，现在又补发 Mac），把补发的
 *   平台并进去、比例照线上的：不并的话补发的平台不在名单里，等于全放（#1525 R29-04）。
 */
function planReleaseRollout({ version, percent, current = {}, publishing, live }) {
  const target = plainVersion(version)
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw new RolloutInputError(`放量比例要在 0 到 100 之间：${percent}`)
  if (!Array.isArray(publishing) || publishing.length === 0) throw new RolloutInputError('不知道这次发哪些平台，线上什么都没改')
  const isLive = (name) => live.has(name) && sameVersion(live.get(name), target)
  const existing = rolloutOf(current)
  const existingForTarget = existing && sameVersion(existing.version, target) ? existing : null
  const currentLine = describeStatus(current).find((line) => line.startsWith('分批放量'))
  // 两条 Mac 线路共用一次放量。首次切正式线路可能早于 Windows 和普通版，
  // 重跑不能把剩下的清单当成补发，连后来收窄到某个架构的范围也要原样保留。
  const macShipped = !target.startsWith('0.') && (isLive('latest-mac.yml') || isLive(DEVELOPER_ID_MANIFEST))
  if (macShipped && publishing.includes('latest-mac.yml')) {
    return { input: null, message: `已有 Mac 线路发出 ${target}（同一次发布重跑），分批放量照线上不动。现在线上的${currentLine}` }
  }
  if (publishing.every(isLive)) {
    return { input: null, message: `这次要发的清单线上已经都是 ${target}（同一次发布重跑），分批放量照线上不动。现在线上的${currentLine}` }
  }
  if (!macShipped && !UPDATE_MANIFEST_NAMES.some(isLive)) {
    if (percent < 100) return { input: `${target} ${percent}`, message: `分批放量写成「${target} ${percent}」：${describePercent(percent)}` }
    if (!existing) return { input: null, message: '这次选了全部放开，线上本来就没有分批放量，状态文件不用改' }
    return { input: 'none', message: `这次选了全部放开，清掉线上原来的${currentLine}` }
  }
  const platforms = [...new Set(publishing.filter((name) => !isLive(name)).map((name) => MANIFEST_PLATFORMS[name]))]
  if (existingForTarget) {
    // 照客户端的读法：平台表读不懂就是对所有平台分批。只管「mac-x64」这类一种架构的，补发的整个平台也要
    // 并进去，并进去以后它就是多余的。
    const scoped = validReleasePlatforms(existingForTarget.platforms)
    const missing = scoped ? platforms.filter((name) => !scoped.includes(name)) : []
    if (missing.length === 0) {
      return { input: null, message: `${target} 已经有平台发出去了，这次补发的平台照线上的放量走，不改。现在线上的${currentLine}` }
    }
    const merged = [...scoped.filter((name) => !missing.includes(name.split('-')[0])), ...missing]
    const input = `${target} ${existingForTarget.percent}@${merged.join('|')}`
    return {
      input,
      message: `${target} 已经有平台发出去了，线上的放量没管到这次补发的 ${missing.join('、')}，不并进去就是全放；并进去照线上的比例走，写成「${input}」。原来线上的${currentLine}`,
    }
  }
  if (percent >= 100) return { input: null, message: `${target} 已经有平台发出去、也已经全部放开了，这次补发的平台照样全部放开，状态文件不用改` }
  return {
    input: `${target} ${percent}@${platforms.join('|')}`,
    message: `${target} 已经有平台发出去、全部放开了；分批放量只管这次新发的 ${platforms.join('、')}，写成「${target} ${percent}@${platforms.join('|')}」，已经发出去的平台不受影响`,
  }
}

/**
 * 放量不用改、可线上那份撤回名单那几项没签上发布者签名（或签名对不上）时，照原样重写一份交给下一步签名再传
 * （D85）：0.2.25 起的客户端只认签过名的撤回名单、放量、最低版本。第一个带签名校验的版本发出去时，线上那份
 * 必须已经签好，不然新客户端一装上就把这几项当没读到；选 100、线上又没有放量的快修也不能漏掉这一步。
 * 签名对得上就返回 null，状态文件照旧不动。
 */
function describeResign(current, pinnedKeys) {
  const state = inspectStatusSignature(current, pinnedKeys)
  if (state === 'signed') return null
  const reason = state === 'unsigned' ? '还没有发布者签名' : '跟发布者签名对不上（有人没走工作流改过）'
  return `线上状态文件的撤回名单、分批放量、最低版本${reason}，0.2.25 起的客户端不认它们。这次照原样重写一份、签上再传，内容不变。`
}

function siteLabel(site) {
  if (site === 'xm') return '星芒站'
  if (site === 'api') return '历史站'
  throw new RolloutInputError(`不认识的站：${site}（只认 xm 或 api）`)
}

function parseArguments(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]
    if (!flag.startsWith('--') || rest[index + 1] === undefined) throw new RolloutInputError(`参数不对：${flag}`)
    options[flag.slice(2)] = rest[index + 1]
  }
  return { command, options }
}

function main(argv) {
  const { command, options } = parseArguments(argv)
  if (command === 'describe') {
    const { lines, warning } = describeRolloutChoice(options.version, parseRolloutChoice(options.rollout))
    if (warning) console.log(`::warning::${warning}`)
    if (options.summary) fs.appendFileSync(options.summary, `${lines.join('\n')}\n`)
    else console.log(lines.join('\n'))
    return
  }
  if (command === 'plan') {
    if (!options.version || !options.artifacts || !options.current || !options.output) {
      throw new RolloutInputError('用法：release-rollout.cjs plan --version <版本> --rollout <比例> --artifacts <产物目录> --live <线上清单目录> --current <状态文件> --output <新状态文件> [--summary <file>] [--site xm|api] [--seed <星芒站线上那份>]')
    }
    // 0.2.27 起两个站各有一份状态文件，按站各算一遍（--site xm|api），说的话和作业摘要里带上是哪个站。
    const label = options.site === undefined ? null : siteLabel(options.site)
    if (options.seed !== undefined && options.site !== 'api') throw new RolloutInputError('--seed 只给历史站（--site api）用：它线上还没有状态文件时照星芒站线上那份抄')
    // 工作流只在线上返回 404 时删掉这个文件；文件在就必须读得懂，读不懂就停在换清单之前。
    const currentText = fs.existsSync(options.current) ? fs.readFileSync(options.current, 'utf8') : null
    // 历史站目录里还没有状态文件时（第一次两站一起发），照星芒站线上那份整份抄过来再写放量：历史站那套的
    // 维护提示、远程开关、分组对照、型号表全按这一份，只写了放量的半份会把它们都丢掉。
    // 星芒站那份也没有（--seed 指的文件不在）才从空白开始。抄过来的这份不管放量改不改都要写。
    const seedText = currentText === null && options.seed !== undefined && fs.existsSync(options.seed) ? fs.readFileSync(options.seed, 'utf8') : null
    const current = parseCurrentStatus(currentText ?? seedText)
    const plan = planReleaseRollout({
      version: options.version,
      percent: parseRolloutChoice(options.rollout),
      current,
      publishing: publishingManifests(options.artifacts),
      live: readLiveVersions(options.live, !plainVersion(options.version).startsWith('0.')),
    })
    const resign = currentText !== null && plan.input === null ? describeResign(current, readPinnedPublicKeys()) : null
    const seeded = seedText === null ? null : '线上还没有状态文件，照星芒站线上那份整份抄过来（维护提示、远程开关、分组对照、型号表、撤回名单、最低版本都跟它一样），再在上面写分批放量。'
    const message = [seeded, plan.message, resign].filter(Boolean).join('\n\n')
    const heading = label === null ? '### 分批放量' : `### 分批放量（${label}那套包）`
    console.log(label === null ? message : `${label}：${message}`)
    if (options.summary) fs.appendFileSync(options.summary, `${heading}\n\n${message}\n`)
    if (plan.input === null && !resign && !seeded) return
    const next = applyStatusChanges(current, plan.input === null ? {} : { rollout: plan.input })
    fs.writeFileSync(options.output, `${JSON.stringify(next, null, 2)}\n`)
    for (const line of describeStatus(next)) console.log(line)
    return
  }
  throw new RolloutInputError('用法：release-rollout.cjs describe|plan …')
}

if (require.main === module) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    const known = error instanceof RolloutInputError || error instanceof StatusInputError || error?.name === 'ReleaseValidationError'
    console.error(`::error::${known ? error.message : '算分批放量时脚本自身出错，线上什么都没改，看上面的日志'}`)
    if (!known) console.error(error)
    process.exit(1)
  }
}

module.exports = { RolloutInputError, describeResign, describeRolloutChoice, parseRolloutChoice, planReleaseRollout }
