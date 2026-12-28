#!/usr/bin/env node
// publish-release 一开始跑的那一步：这一版的 tag 该怎么办。只做判断，不碰 tag。
//
// 为什么 tag 要在一开始就占上，而不是发完再打：作业用的 GITHUB_TOKEN 是 GitHub App
// 令牌，没有、也拿不到 workflows 权限。GitHub 对这种令牌的规矩是，要建的 ref（0.2.8 的
// git push 撞过：refusing to allow a GitHub App to create or update workflow）和建 Release
// 时的 target_commitish（REST 文档「Create a release」/「Update a release」的原话），只要
// 指向的提交里 .github/workflows/ 下的文件和默认分支对不上，就一律拒绝。出包要一个多小时，
// 两次批准之间可能隔一整夜，这期间 main 合进任何一个改工作流的提交，收尾时就再也打不上
// tag、建不了 Release：0.2.14 的 #774、#776 在出包之后合进 main，publish 作业最后两次都是
// HTTP 403，tag 是事后用产品所有者的账号补推的，Release 也只能手工建。
//
// 本次出包的提交是触发那一刻 main 的最新提交。占 tag 的作业一开始跑就动手，只要 main 的
// 工作流文件在这之前没变，GitHub 就接受；真变了（比如排在前一次发布后面等了很久），那一步
// 停下、说清楚从最新的 main 重新触发，那时什么都还没发。收尾时 tag 已经在了，建 Release
// 不传 target_commitish（缺省按默认分支的最新提交判断，必然一致），挂到这个已有的 tag 上。
//
// 这一步和动手的那一步在同一个作业里，作业拿着写权限，所以不装任何依赖：只用 Node 自带的
// 模块和仓库里不依赖第三方包的脚本，按出包脚本的固定格式读清单。重跑时判断和
// 动手一起重来，不会拿上一次的判断去动 tag。
//
//   create：还没有这个 tag，建在本次出包的提交上。
//   keep：  tag 已经指向本次出包的提交（重跑，或者同一个提交上补发另一个平台）。
//   move：  仅非历史站单发。tag 指向别的提交，但那一版从没发出去过：上一次触发占了 tag，之后取消、
//           合进修复再重新触发（「补进来重出包」）。挪到这次的提交上。
// 其余情况一律停下：这个版本已经被撤回，线上清单已经比它高，或者它已经从别的提交发过
// （GitHub 上有它的 Release，或者线上清单已经是它）。哪一样查不清，都当成「不能动」，
// 不当成「没有」。
//
// 两站共用 tag，必须都查过。单发历史站急修时，星芒站可能已升到下一大版，
// 不妨碍使用新版本号，但也不能据此断定它从未发过一个已经占用的旧版本号。
const fs = require('node:fs')
const path = require('node:path')
const { MAX_METADATA_BYTES, UPDATE_MANIFEST_NAMES, assertReleaseManifestPlatform, compareReleaseVersions, validateLatestMetadata } = require('./update-release-utils.cjs')
const { parseReleaseWithdrawals } = require('./service-status.cjs')

// 与 parseLatestMetadata 认的版本号同一个写法：tag 名就是 v 加它，动手那一步还要把它拼进
// 接口地址。
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const COMMIT_PATTERN = /^[0-9a-f]{40}$/

class ReleaseTagPlanError extends Error {}

function shortCommit(sha) {
  return sha.slice(0, 7)
}

// 写权限作业不能加载 yaml。只认发布器输出的文件列表和单行元数据，别的写法不猜。
// 文件名、大小、摘要和主文件对应关系仍由上传时同一份校验代码核对。
function readBuilderManifest(text) {
  const data = Object.create(null)
  const invalid = new Error('更新清单格式不对')
  let section
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue
    // electron-builder 会把整段更新说明缩进到 releaseNotes 下，里面也可能举清单的例子。
    if (section === 'releaseNotes' && line.startsWith(' ')) continue
    const field = /^(  - |    )?([A-Za-z]\w*):[ \t]*(.*)$/.exec(line)
    if (!field) throw invalid
    const [, indent, key, raw] = field
    let target = data
    if (!indent) {
      section = key
      if (key === 'files') {
        if (data.files || !/^(?:#.*)?$/.test(raw)) throw invalid
        data.files = []
        continue
      }
      if (!['version', 'path', 'sha512'].includes(key)) continue
    } else {
      if (section !== 'files') throw invalid
      if (indent === '  - ') data.files.push(Object.create(null))
      target = data.files.at(-1)
      if (!target) throw invalid
      if (!['url', 'sha512', 'size'].includes(key)) continue
    }
    const scalar = /^(['"]?)([^'"\s#]+)\1[ \t]*(?:#.*)?$/.exec(raw)
    if (!scalar || Object.hasOwn(target, key)) throw invalid
    target[key] = scalar[2]
  }
  return data
}

function manifestVersion(input, name, where = '') {
  try {
    if (Buffer.byteLength(input) > MAX_METADATA_BYTES) throw new Error()
    const text = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true }).decode(input)
    const metadata = validateLatestMetadata(readBuilderManifest(text), name)
    assertReleaseManifestPlatform(metadata, name)
    return metadata.version
  } catch {
    throw new ReleaseTagPlanError(`${where}线上的 ${name} 读回来看不懂，确认不了这个版本有没有发过；tag 没动，过几分钟重新触发`)
  }
}

/** statusText 为 null 表示线上没有状态文件（404），也就没有撤回名单。where 是「历史站」这样的前缀，星芒站为空。 */
function isWithdrawn(version, statusText, where = '') {
  if (statusText === null || statusText === undefined) return false
  try {
    return parseReleaseWithdrawals(statusText).includes(version)
  } catch (error) {
    throw new ReleaseTagPlanError(`${where}线上的 ${error.message}，确认不了这个版本有没有被撤回；tag 没动，过几分钟重新触发`)
  }
}

/**
 * tagTarget：tag 现在指向的 commit（附注 tag 已解引用），没有这个 tag 时为空串。
 * releaseExists：GitHub 上有没有这个 tag 的 Release（草稿也算）。
 * liveManifests：{ 清单名: 线上那一份的文本 }，线上没有（404）的不放进来。
 * statusText：线上的 service-status.json，没有（404）时传 null。
 * apiLiveManifests / apiStatusText：历史站目录里的同样两样。空对象表示查过、没有清单。
 * selectedSites：出包的站。未选站的 Windows、Mac 清单和状态文件同样必须读得到。
 *
 * 返回 { action: 'create' } / { action: 'keep' } / { action: 'move', from }；不能动时抛
 * ReleaseTagPlanError。
 */
function planReleaseTag({
  version, shippedSha, tagTarget = '', releaseExists = false, selectedSites = 'xm api',
  liveManifests = {}, statusText = null, apiLiveManifests = {}, apiStatusText = null,
}) {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    throw new ReleaseTagPlanError(`${version} 不是有效的版本号；tag 没动`)
  }
  if (typeof shippedSha !== 'string' || !COMMIT_PATTERN.test(shippedSha)) {
    throw new ReleaseTagPlanError(`本次出包的提交号不对（${shippedSha}）；tag 没动`)
  }
  if (typeof tagTarget !== 'string' || (tagTarget && !COMMIT_PATTERN.test(tagTarget))) {
    throw new ReleaseTagPlanError(`读不出 v${version} 指向哪个提交（${tagTarget}）；tag 没动`)
  }
  const tag = `v${version}`
  if (!['xm', 'api', 'xm api'].includes(selectedSites) || !liveManifests || !apiLiveManifests) {
    throw new ReleaseTagPlanError('必须指定发布站点并检查两个站的更新目录；tag 没动')
  }
  const sites = [
    { selected: selectedSites !== 'api', where: '', liveManifests, statusText },
    { selected: selectedSites !== 'xm', where: '历史站', liveManifests: apiLiveManifests, statusText: apiStatusText },
  ]
  // #548：撤回的版本不论从哪个提交都不能再发。上传前那道关也会拦，这里早一个多小时拦下。
  for (const site of sites) {
    if (!site.selected && (!site.liveManifests['latest.yml'] || !site.liveManifests['latest-mac.yml'] || !site.statusText)) {
      throw new ReleaseTagPlanError(`${site.where || '星芒站'}的清单或状态文件缺失，确认不了 ${tag} 有没有发过；tag 没动`)
    }
    if (isWithdrawn(version, site.statusText, site.where)) {
      throw new ReleaseTagPlanError(`${version} 已经${site.where ? `在${site.where}` : ''}被撤回，不能再发；修好的版本请提升版本号再发；tag 没动`)
    }
  }
  const shipped = []
  for (const site of sites) {
    for (const name of UPDATE_MANIFEST_NAMES) {
      const text = site.liveManifests[name]
      if (text === undefined || text === null) continue
      const live = manifestVersion(text, name, site.where)
      const comparison = compareReleaseVersions(live, version)
      if (comparison > 0 && site.selected) {
        throw new ReleaseTagPlanError(`${site.where}线上的 ${name} 已经是更高的 ${live}，不能再发 ${version}；tag 没动`)
      }
      if (comparison > 0 && tagTarget && tagTarget !== shippedSha) {
        throw new ReleaseTagPlanError(`${site.where || '星芒站'}的 ${name} 已是 ${live}，无法确认旧的 ${tag} 没有发过，请使用新版本号；tag 没动`)
      }
      if (comparison === 0) shipped.push(`${site.where}线上的 ${name}`)
    }
  }
  // 同一个提交上重跑、补发另一个平台：线上已经是这一版、也有 Release，照样放行。
  if (tagTarget === shippedSha) return { action: 'keep' }

  if (releaseExists && !tagTarget) {
    throw new ReleaseTagPlanError(`GitHub 上已有 ${tag} 的 Release，仓库里却没有这个 tag，无法确认原提交；tag 没动`)
  }
  if (releaseExists) {
    throw new ReleaseTagPlanError(`${tag} 已经从 ${shortCommit(tagTarget)} 发过（GitHub 上有这个版本的 Release），同一个版本号不能从别的提交再发，请先提升版本号；tag 没动`)
  }
  if (shipped.length > 0) {
    // 没有 tag 却已经上过更新源：只有本工作流之前的老版本、或者有人手动删了 tag 才会
    // 这样。说不清当初是从哪个提交发的，把 tag 建在这次的提交上可能就建错了。
    throw new ReleaseTagPlanError(tagTarget
      ? `${tag} 已经从 ${shortCommit(tagTarget)} 上过更新源（${shipped[0]} 就是 ${version}），同一个版本号不能从别的提交再发，请先提升版本号；tag 没动`
      : `${shipped[0]} 已经是 ${version}，仓库里却没有 ${tag}，确认不了它是从哪个提交发的；tag 没动。要在原来的提交上补发，先把 ${tag} 建在那个提交上再触发，否则请先提升版本号`)
  }
  // 历史站单发不建 GitHub Release。即使两站眼下都挂着旧版，也不能证明这个 tag 没用过。
  if (selectedSites === 'api' && tagTarget) {
    throw new ReleaseTagPlanError(`单发历史站急修不能改指已有的 ${tag}，请人工核对或使用新版本号；tag 没动`)
  }
  return tagTarget ? { action: 'move', from: tagTarget } : { action: 'create' }
}

function parseArguments(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    if (!flag.startsWith('--') || argv[index + 1] === undefined) throw new ReleaseTagPlanError(`参数不对：${flag}`)
    options[flag.slice(2)] = argv[index + 1]
  }
  return options
}

function readIfPresent(file) {
  try {
    return fs.readFileSync(file)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

function readLiveManifests(directory) {
  const liveManifests = {}
  for (const name of UPDATE_MANIFEST_NAMES) {
    const text = readIfPresent(path.join(directory, name))
    if (text !== null) liveManifests[name] = text
  }
  return liveManifests
}

function main(argv) {
  const options = parseArguments(argv)
  if (!options.version || !options.shipped || !options.sites || !options['live-dir'] || !options['api-live-dir'] || options['tag-target'] === undefined
    || !['true', 'false'].includes(options['release-exists'])) {
    throw new ReleaseTagPlanError('用法：release-tag-plan.cjs --version <x.y.z> --shipped <commit> --tag-target <commit 或空串> --release-exists <true|false> --sites <xm|api|"xm api"> --live-dir <目录> [--status <文件>] --api-live-dir <目录> [--api-status <文件>]')
  }
  const plan = planReleaseTag({
    version: options.version,
    shippedSha: options.shipped,
    tagTarget: options['tag-target'],
    releaseExists: options['release-exists'] === 'true',
    selectedSites: options.sites,
    liveManifests: readLiveManifests(options['live-dir']),
    statusText: options.status ? fs.readFileSync(options.status) : null,
    apiLiveManifests: readLiveManifests(options['api-live-dir']),
    apiStatusText: options['api-status'] ? fs.readFileSync(options['api-status']) : null,
  })
  // 原样追加进 $GITHUB_OUTPUT：只有这两行，取值都已经在上面对过格式。
  const lines = [`action=${plan.action}`]
  if (plan.from) lines.push(`from=${plan.from}`)
  process.stdout.write(`${lines.join('\n')}\n`)
}

if (require.main === module) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

module.exports = { ReleaseTagPlanError, planReleaseTag }
