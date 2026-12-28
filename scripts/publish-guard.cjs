#!/usr/bin/env node
// publish-release 在往更新目录写任何东西之前的最后一道关（#493）：
//
//   --local <本次出的清单> --live <线上那一份> --name <清单名>
//
// 清单名只认 update-release-utils.cjs 的 UPDATE_MANIFEST_NAMES（Windows、Mac、Linux 两个
// 架构各一份）。
//
// 线上那一份不存在（工作流拿到 404）时不传 --live，这个平台是第一次发，放行。
// 线上比本次旧：正常的升级，放行。线上比本次新：拒绝，这不是发布而是降级。
// 线上正好是这个版本：只有当它和本次出的清单引用的是同一批字节（逐个文件比 SHA-512
// 和大小）才放行——那是同一次出包的发布作业被重跑，重传一遍一模一样的文件没有害处。
// 否则拒绝：同一个版本号换一批字节，正在下载的人会校验失败，已经装上的人和新装的人
// 拿到的又不是同一个程序。
//
// 另外带上 --status <线上的 service-status.json>（#548）：本次要发的版本已经在撤回
// 名单里，一律拒绝。回退之后线上清单是旧版本，只比版本号会把「重跑一次坏版本的
// 发布」当成正常升级放行，清单又指回坏版本，还停在坏版本上的人就没有可退的版本了。
// 真要让它重新上线，先用 service-status 工作流把它移出撤回名单，再来发。状态文件
// 读回来看不懂时同样停下：不知道撤回名单里有什么，就不能断定这一版没被撤回。
//
// Windows 出包时 release:build:unsigned 自己会拒绝同版本，但 macOS 那条路没有这一步，
// 只发 Mac 时原来要到最后打 tag 那一步才发现，线上的 Mac 包那时已经被覆盖了。
//
// 发布范围必须用实际清单的版本再查一次，不能只相信出包时的站点选择。
// 两站一起发时，历史站那份再带 --other-site <星芒站同名的那份>：两套包的安装文件同名，出包时少传一个
// 开关，出来的就是两套一模一样的星芒站包，历史站目录里放的是星芒站那套。逐个文件比 SHA-512，有一个
// 一样就停下。
const fs = require('node:fs')
const { UPDATE_MANIFEST_NAMES, compareReleaseVersions, parseLatestMetadata } = require('./update-release-utils.cjs')
const { parseCurrentStatus } = require('./service-status.cjs')
const { assertReleaseSite } = require('./release-sites.cjs')

const MANIFEST_NAMES = new Set(UPDATE_MANIFEST_NAMES)

class PublishGuardError extends Error {}

const SITE_LABELS = Object.freeze({ xm: '星芒站', api: '历史站' })

function siteLabel(site) {
  if (!Object.hasOwn(SITE_LABELS, site)) throw new PublishGuardError(`不认识的站：${site}（只认 xm 或 api）`)
  return SITE_LABELS[site]
}

function fileFingerprints(metadata) {
  return metadata.files
    .map((file) => `${file.relativePath.toLowerCase()}\n${file.sha512}\n${file.size ?? ''}`)
    .sort()
    .join('\n\n')
}

/** 返回 'first' / 'upgrade' / 'same'；不能发时抛 PublishGuardError。 */
function assessPublish(localText, liveText, name, site) {
  if (!MANIFEST_NAMES.has(name)) throw new PublishGuardError(`不认识的更新清单：${name}`)
  const local = parseLatestMetadata(localText, name)
  try {
    assertReleaseSite(site, local.version)
  } catch (error) {
    throw new PublishGuardError(error.message)
  }
  if (liveText === null || liveText === undefined) return 'first'
  const live = parseLatestMetadata(liveText, name)
  const comparison = compareReleaseVersions(live.version, local.version)
  if (comparison < 0) return 'upgrade'
  if (comparison > 0) {
    throw new PublishGuardError(`线上的 ${name} 已经是更高的 ${live.version}，不能再发 ${local.version}；要退回旧版本请用 rollback-release`)
  }
  if (fileFingerprints(live) !== fileFingerprints(local)) {
    throw new PublishGuardError(`线上已经发布过 ${local.version} 的 ${name}，这次出的包和它不是同一批文件。同一个版本号不能换内容，请先提升版本号`)
  }
  return 'same'
}

/** statusText 为 null 表示线上没有状态文件（404），也就没有撤回名单。 */
function assertNotWithdrawn(localText, statusText, name) {
  if (statusText === null || statusText === undefined) return
  const version = String(parseLatestMetadata(localText, name).version).replace(/^v/i, '')
  let status
  try {
    status = parseCurrentStatus(statusText)
  } catch {
    throw new PublishGuardError('线上的 service-status.json 读回来看不懂，确认不了这一版有没有被撤回，线上什么都没改；过几分钟重跑')
  }
  const badVersions = status.badVersions
  if (badVersions === undefined) return
  if (!Array.isArray(badVersions)) {
    throw new PublishGuardError('线上 service-status.json 的撤回名单格式不对，确认不了这一版有没有被撤回，线上什么都没改')
  }
  if (badVersions.some((entry) => typeof entry === 'string' && entry.trim().replace(/^v/i, '') === version)) {
    throw new PublishGuardError(`${version} 已经被撤回，不能再发它的 ${name}：修好的版本请提升版本号再发；真要让它重新上线，先用 service-status 工作流把它移出撤回名单（填 -${version}）`)
  }
}

/**
 * 历史站那套和星芒站那套是同一次出的两套包：版本一样，引用的安装文件名字一样、字节不能有一个一样。
 * 有一样的，就是两套出成了同一套（多半是出包那一步没带上 XINGMANG_PACKAGE_SITE），一个都不能传。
 */
function assertSitesDiffer(localText, otherSiteText, name) {
  if (!MANIFEST_NAMES.has(name)) throw new PublishGuardError(`不认识的更新清单：${name}`)
  const local = parseLatestMetadata(localText, name)
  const other = parseLatestMetadata(otherSiteText, name)
  if (compareReleaseVersions(local.version, other.version) !== 0) {
    throw new PublishGuardError(`两个站的 ${name} 版本不一样（星芒站 ${other.version}、历史站 ${local.version}），不是同一次出的两套包，线上什么都没改`)
  }
  const otherHashes = new Set(other.files.map((file) => file.sha512))
  const same = local.files.filter((file) => otherHashes.has(file.sha512)).map((file) => file.relativePath)
  if (same.length > 0) {
    throw new PublishGuardError(`历史站的 ${same.join('、')} 和星芒站那套一个字节都不差：两套包出成了同一套（多半是出包时没带上 XINGMANG_PACKAGE_SITE），线上什么都没改`)
  }
}

// 两次快照必须是真能读的文件。解析只为核对格式，工作流仍然比较原始字节。
function checkExcludedFile(site, name, file) {
  siteLabel(site)
  try {
    const text = fs.readFileSync(file, 'utf8')
    if (name === 'latest.yml' || name === 'latest-mac.yml') {
      parseLatestMetadata(text, name)
      return
    }
    if (name === 'service-status.json' && Buffer.byteLength(text) <= 16 * 1024) {
      const { badVersions } = parseCurrentStatus(text)
      if (badVersions === undefined || Array.isArray(badVersions)) return
    }
  } catch {
    // 远端响应和解析器附带的原文都不能写入工作流日志。
  }
  throw new PublishGuardError(`无法解析未发布站点 ${site} 的 ${name}，不能确认原件`)
}

function parseArguments(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    if (!flag.startsWith('--') || argv[index + 1] === undefined) throw new PublishGuardError(`参数不对：${flag}`)
    options[flag.slice(2)] = argv[index + 1]
  }
  return options
}

function main(argv) {
  const options = parseArguments(argv)
  if (options.excluded !== undefined) {
    if (!options.site || !options.name || Object.keys(options).length !== 3) {
      throw new PublishGuardError('--excluded 只和 --site、--name 一起用')
    }
    return checkExcludedFile(options.site, options.name, options.excluded)
  }
  if (!options.local || !options.name) {
    throw new PublishGuardError(`用法：publish-guard.cjs --local <file> --name <${UPDATE_MANIFEST_NAMES.join('|')}> [--live <file>] [--status <file>] [--site xm|api] [--other-site <file>]`)
  }
  // 不带 --site 时说的话和分站以前一字不差。
  const prefix = options.site === undefined ? '' : `${siteLabel(options.site)}：`
  if (options['other-site'] !== undefined && options.site !== 'api') {
    throw new PublishGuardError('--other-site 只给历史站那份用（--site api），拿它和星芒站同名的那份比')
  }
  try {
    const liveText = options.live ? fs.readFileSync(options.live, 'utf8') : null
    const localText = fs.readFileSync(options.local, 'utf8')
    if (options['other-site'] !== undefined) assertSitesDiffer(localText, fs.readFileSync(options['other-site'], 'utf8'), options.name)
    const verdict = assessPublish(localText, liveText, options.name, options.site)
    assertNotWithdrawn(localText, options.status ? fs.readFileSync(options.status, 'utf8') : null, options.name)
    const messages = {
      first: `线上还没有 ${options.name}，这是这个平台的第一次发布`,
      upgrade: `${options.name}：线上是旧版本，可以发`,
      same: `${options.name}：线上已经是同一批文件（重跑发布），重传不改变任何内容`,
    }
    console.log(`${prefix}${messages[verdict]}`)
  } catch (error) {
    if (!prefix) throw error
    throw new PublishGuardError(`${prefix}${error instanceof Error ? error.message : String(error)}`)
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

module.exports = { PublishGuardError, assertNotWithdrawn, assertSitesDiffer, assessPublish }
