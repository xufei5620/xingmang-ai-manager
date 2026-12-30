#!/usr/bin/env node
// 发布与退回工作流共用。scope 校验授权，batch 预检并按批次撤回，legacy-status 只准备旧版状态。
//
//   version --manifest <file> --name <清单名>
//     读出一份更新清单的版本号。发布新版之前，publish-release 用它把线上那份旧清单
//     按版本号备份到 manifests/<版本>/ 下——R2 上的根目录清单一覆盖就没了，没有这份
//     备份，发现坏版本时就没有东西可以退回去。
//
//   plan --live <线上版本> --expect <要退回的版本>
//     一个平台该怎么办：线上已经是要退回的版本就打印 skip，比它新就打印 rollback，
//     比它旧就报错。两个平台分开判断（#547）：只有 Windows 升到了坏版本、Mac 还停在
//     要退回的那一版时，Mac 那一半该跳过，而不是连带挡住 Windows 的回退。
//
//   mac-mode --free <自签线上清单> --developer-id <正式线上清单> --expect <要退回的版本>
//     星芒站从 1.0 起两条 Mac 线路只算一个平台，任一条已上线就要核对另一条。
//     空文件名只表示对应地址返回 404。上一次退到一半断了、只有一条已经是要退回的版本时，
//     打印还没退成的是哪一条（finish-free / finish-developer-id），由工作流核清已退成的那条
//     跟目标原件逐字节相同后补完。别的版本不一致照旧停下。
//
//   check-mac --manifest <备份> --sha256 <发布记录摘要> [--developer-id-live <正式线上清单> --live-sha256 <线上发布记录摘要>]
//     两条线路各自核对原件。正式线路还要核对两次发布使用的是同一张证书。
//
//   verify --manifest <file> --name … --expect <版本> --live <线上版本> --base <更新目录>
//     核对一份备份清单确实是要退回的那个版本、而且比线上的旧，再把它引用的每个安装包
//     从更新目录完整下载一遍，大小、SHA-512、blockmap 全对上才算过（#494）。回滚工作流
//     在撤回版本、覆盖根目录清单**之前**跑它：只确认文件「在」不够，一个返回 200 却
//     被同名覆盖或传坏的安装包，会让退回的人下载到一半校验失败，而此刻线上已经换过了。
//
// 清单名只认 update-release-utils.cjs 的 UPDATE_MANIFEST_NAMES。版本号只收 x.y.z：它要
// 拼进对象路径，任何别的写法都不该出现在这里。
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { macosManifestNames } = require('./macos-artifact-names.cjs')
const {
  MAX_METADATA_BYTES,
  UPDATE_MANIFEST_NAMES,
  compareReleaseVersions,
  parseLatestMetadata,
  resolveUpdateUrlForVersion,
  verifyManifestArtifacts,
} = require('./update-release-utils.cjs')

const MANIFEST_NAMES = new Set(UPDATE_MANIFEST_NAMES)
const PLAIN_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/

class RollbackInputError extends Error {}

function requirePlainVersion(value, label) {
  const version = String(value ?? '').trim().replace(/^v/i, '')
  if (!PLAIN_VERSION.test(version)) throw new RollbackInputError(`${label}必须写成 0.2.9 这样的版本号：${value}`)
  return version
}

function readManifest(file, name) {
  if (!MANIFEST_NAMES.has(name)) throw new RollbackInputError(`不认识的更新清单：${name}`)
  return parseLatestMetadata(fs.readFileSync(file, 'utf8'), name)
}

function manifestVersion(file, name) {
  return requirePlainVersion(readManifest(file, name).version, `${name} 的版本号`)
}

/** 返回 'skip'（线上已经是这个版本）或 'rollback'；线上比要退回的还旧时抛错。 */
function planPlatform(live, expected) {
  const current = requirePlainVersion(live, '线上版本')
  const target = requirePlainVersion(expected, '要退回的版本')
  const comparison = compareReleaseVersions(target, current)
  if (comparison === 0) return 'skip'
  if (comparison > 0) {
    throw new RollbackInputError(`线上是 ${current}，比要退回的 ${target} 还旧，这不是回退；修好的新版本请走正式发布`)
  }
  return 'rollback'
}

function macMode(freeFile, developerFile, expected) {
  const free = freeFile ? readManifest(freeFile, 'latest-mac.yml') : null
  const developer = developerFile ? readManifest(developerFile, 'latest-mac.yml') : null
  if (free) checkFreeMac(free)
  if (![free, developer].some((entry) => entry && compareReleaseVersions(entry.version, '1.0.0-0') >= 0)) return 'single'
  if (developer && !developer.xingmangDeveloperIdSha1) {
    throw new RollbackInputError('线上 Developer ID 清单缺少证书指纹，什么也没改')
  }
  if (free && developer) {
    if (free.version === developer.version) return 'paired'
    if (free.version === expected && compareReleaseVersions(developer.version, expected) > 0) return 'finish-developer-id'
    if (developer.version === expected && compareReleaseVersions(free.version, expected) > 0) return 'finish-free'
  }
  throw new RollbackInputError('星芒站自签和 Developer ID 两条 Mac 线路必须都有线上清单且版本一致，什么也没改')
}

function originalMacManifest(file, digest, label) {
  const bytes = fs.readFileSync(file)
  if (!/^[0-9a-fA-F]{64}$/.test(digest ?? '')) {
    throw new RollbackInputError(`请填写${label}发布记录中的原件 SHA-256（64 位十六进制），什么也没改`)
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest.toLowerCase()) {
    throw new RollbackInputError(`${label}原件 SHA-256 与发布记录不符，什么也没改`)
  }
  return parseLatestMetadata(bytes.toString('utf8'), 'latest-mac.yml')
}

function checkMacArchive(file, digest, developerLiveFile, liveDigest) {
  if (developerLiveFile === undefined) return checkFreeMac(originalMacManifest(file, digest, '自签 Mac 目标版'))
  const current = originalMacManifest(developerLiveFile, liveDigest, 'Developer ID 线上版')
  const archive = originalMacManifest(file, digest, 'Developer ID 目标版')
  checkDeveloperMac(current, archive)
}

function checkFreeMac(metadata) {
  check(metadata.xingmangDeveloperIdSha1 === undefined, '自签线路不能使用 Developer ID 清单，什么也没改')
}

function checkDeveloperMac(current, archive) {
  // The two Ed25519 signatures bind ZIP names and hashes, not the certificate
  // field. Trust neither identity until BOTH raw documents match the digests
  // recorded by their respective release jobs, independently of the bucket.
  macosManifestNames(current)
  macosManifestNames(archive)
  if (!current.xingmangDeveloperIdSha1 || archive.xingmangDeveloperIdSha1 !== current.xingmangDeveloperIdSha1) {
    throw new RollbackInputError('Developer ID 备份与线上版必须使用同一张证书，什么也没改')
  }
}

function inspectBackup(file, name, expected, live) {
  const metadata = readManifest(file, name)
  const target = requirePlainVersion(expected, '要退回的版本')
  const current = requirePlainVersion(live, '线上版本')
  if (requirePlainVersion(metadata.version, `${name} 的版本号`) !== target) {
    throw new RollbackInputError(`备份的 ${name} 写的是 ${metadata.version}，不是要退回的 ${target}`)
  }
  if (compareReleaseVersions(target, current) >= 0) {
    throw new RollbackInputError(`${target} 不比线上的 ${current} 旧，这不是回退；修好的新版本请走正式发布`)
  }
  return metadata.files.map((entry) => entry.encodedPath)
}

async function verifyBackup({ file, name, expected, live, baseUrl, allowLocalHttp = false }) {
  inspectBackup(file, name, expected, live)
  await verifyManifestArtifacts({
    baseUrl,
    metadataText: fs.readFileSync(file, 'utf8'),
    metadataFile: name,
    allowLocalHttp,
  })
}

const ROOTS = {
  'xm/windows': 'latest.yml', 'xm/mac': 'latest-mac.yml',
  'api/windows': 'latest.yml', 'api/mac': 'latest-mac.yml',
  'xm/linux-x64': 'latest-linux.yml', 'xm/linux-arm64': 'latest-linux-arm64.yml',
}
const SLOTS = Object.keys(ROOTS)
const FIRST_BATCH = SLOTS.slice(0, 4)
const STATUS = 'service-status.json'
const DEVELOPER_DIR = 'developer-id/'
const DEVELOPER_MAC = DEVELOPER_DIR + ROOTS['xm/mac']

function pairedMacBatch(version) {
  return compareReleaseVersions(version, '1.0.0') >= 0
}

// Authorization and withdrawal use platform slots. Each physical root has its
// own frozen objects, conditional write and receipt, including on a partial retry.
function batchManifests({ badVersion, roots }) {
  return SLOTS.flatMap((slot) => {
    const entry = roots?.[slot]
    const manifests = [{ slot, entry, prefix: '' }]
    if (slot === 'xm/mac' && pairedMacBatch(badVersion)) {
      manifests.push({ slot, entry: entry?.developerId, prefix: DEVELOPER_DIR })
    }
    return manifests
  })
}

function check(ok, message) {
  if (!ok) throw new RollbackInputError(message)
}

// 裸平台按所选站点展开，也允许 xm/windows,api/mac 这样的不对称授权。
function resolveScope(sites, input) {
  check(['xm', 'api', 'xm api'].includes(sites), '请选择要退回的站点')
  const selected = new Set()
  for (const token of String(input ?? '').split(',')) {
    const parts = token.trim().split('/')
    const platform = parts.pop()
    const matches = SLOTS.filter((slot) => {
      const [site, name] = slot.split('/')
      return sites.split(' ').includes(site) && (!parts.length || parts.length === 1 && parts[0] === site)
        && (platform === name || platform === 'linux' && name.startsWith('linux-'))
    })
    check(matches.length > 0, '请明确填写本站支持的平台，多个用逗号隔开')
    for (const slot of matches) selected.add(slot)
  }
  return SLOTS.filter((slot) => selected.has(slot))
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function matchesRecord(object, expected) {
  return object && expected && object.id && object.id === expected.id && sha256(object.body) === expected.sha256
}

// Only a pre-batch original may use this reference. Its namespace is deliberately
// disjoint from PUT object-id values. Never apply it to a publication or archive.
function classicReference(key, object) {
  check(object && object.id === undefined && typeof object.etag === 'string' && object.etag
    && typeof object.lastModified === 'string' && Number.isFinite(Date.parse(object.lastModified))
    && (object.versionId === undefined || typeof object.versionId === 'string' && object.versionId),
    key + ' 缺少经典版原件的核对依据')
  const digest = sha256(object.body)
  const evidence = { etag: object.etag, lastModified: object.lastModified, sha256: digest }
  if (object.versionId !== undefined) evidence.versionId = object.versionId
  return { id: 'classic:' + sha256(JSON.stringify([key, evidence])), sha256: digest, evidence }
}

function matchesOriginal(key, object, expected) {
  if (typeof expected?.id !== 'string' || !expected.id.startsWith('classic:')) return matchesRecord(object, expected)
  if (!object || object.id !== undefined) return false
  const actual = classicReference(key, object)
  return actual.id === expected.id && actual.sha256 === expected.sha256
}

// service-status 写入的是 UTC 毫秒时间。不能让 Date.parse 自动纠正的日期参与新旧比较。
function statusTime(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN
}

// The publisher supplies the site from its upload destination and the batch from
// the protected release record. Only the latest approved job's value may be
// supplied to rollback. The bucket is never the source of the expected value.
function statusApproval(record, site, body, status = JSON.parse(body.toString('utf8'))) {
  const baseline = record?.statuses?.[site]
  const batch = record?.releaseBatchId
  if (typeof baseline?.id !== 'string' || !baseline.id || !/^[a-f0-9]{64}$/.test(baseline.sha256)
    || typeof batch !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(batch)) return null
  if (status.releaseBatchId !== batch || (status.site !== undefined && status.site !== site)
    || !(statusTime(status.updatedAt) > statusTime(baseline.updatedAt))) return null
  return sha256(JSON.stringify(['rollback-status/v1', site, batch, baseline.id, baseline.sha256, sha256(body)]))
}

// 操作回执与对象同写。重跑时只接受这批、这个键、这份原件产生的回执。
function receipt(batch, key, original, body) {
  return 'rb-' + sha256(JSON.stringify([batch, key, original.id, original.sha256, sha256(body)]))
}

function covers(platforms, platform) {
  return platforms.includes(platform) || platforms.includes(platform.split('-')[0])
    || ['x64', 'arm64'].every((arch) => platforms.includes(platform + '-' + arch))
}

// 撤回坏版本要覆盖整份清单，退回的目标则只要有一种安装包被撤回就不能用。
// Windows 只发 x64，Mac 两种芯片共用一份清单，Linux 两种架构分别发布。
function targetBlocked(platform, blocked) {
  if (!blocked) return true
  if (platform === 'mac') return blocked.some((name) => name === 'mac' || name.startsWith('mac-'))
  const pkg = platform === 'windows' ? 'windows-x64' : platform
  return blocked.includes(pkg) || blocked.includes(pkg.split('-')[0])
}

function withdrawal(status, version, platforms, { site, target }) {
  const { applyBadVersions, validReleasePlatforms } = require('./service-status.cjs')
  // 已有撤回保护也要复核目标，避免重跑时把客户指向装不了的版本。
  const { minimumVersion, minimumVersionPlatforms } = status
  if (minimumVersion !== undefined || minimumVersionPlatforms !== undefined) {
    const scope = validReleasePlatforms(minimumVersionPlatforms)
    check(typeof minimumVersion === 'string' && PLAIN_VERSION.test(minimumVersion)
      && (minimumVersionPlatforms === undefined || scope), site + ' 最低版本或平台范围不明，停止回退')
    if (compareReleaseVersions(minimumVersion, target) > 0) {
      check(scope && !platforms.some((p) => scope.some((v) => v === p || v.startsWith(p + '-') || p.startsWith(v + '-'))),
        site + ' 最低版本与退回范围冲突')
    }
  }
  const versions = status.badVersions ?? []
  const scopes = status.badVersionPlatforms ?? {}
  check(Array.isArray(versions) && versions.length <= 100 && versions.every((v) => typeof v === 'string' && PLAIN_VERSION.test(v))
    && typeof scopes === 'object' && !Array.isArray(scopes), '撤回名单格式不明，停止回退')
  for (const [v, names] of Object.entries(scopes)) {
    check(versions.includes(v) && validReleasePlatforms(names), '撤回范围不明，停止回退')
  }
  if (versions.includes(target)) {
    const blocked = validReleasePlatforms(scopes[target])
    const conflict = platforms.find((platform) => targetBlocked(platform, blocked))
    check(!conflict, `回退目标 ${target} 已在 ${site}/${conflict} 撤回，请核对目标版本和平台，停止回退`)
  }
  const existing = validReleasePlatforms(scopes[version])
  if (versions.includes(version) && (!existing || platforms.every((p) => covers(existing, p)))) return null
  const next = applyBadVersions(versions, version + '@' + platforms.join('|'), scopes)
  check(versions.length < 100 || versions.includes(version), '撤回名单超过客户端上限')
  // 撤回同时阻止自动和手动安装。用唯一一条 rollout 停推会覆盖其他平台的比例。
  return {
    ...status,
    badVersions: versions.includes(version) ? versions : [...versions, version],
    badVersionPlatforms: { ...scopes, [version]: next.platforms[version] },
  }
}

function prepareLegacyStatus(current, withdrawn, alreadySigned, destination) {
  const tokens = withdrawn.trim().split(/\s+/)
  const version = requirePlainVersion(tokens[0].split('@')[0], '撤回版本')
  check(compareReleaseVersions(version, '1.0.0') < 0 && compareReleaseVersions(version, '0.2.20') >= 0,
    '这个版本不能按旧流程撤回')
  const platforms = tokens.map((token) => {
    const [v, platform] = token.split('@')
    check(v === version && token === version + '@' + platform && ['windows', 'mac', 'linux-x64', 'linux-arm64'].includes(platform),
      '旧版撤回必须指定同一版本和明确的平台')
    return platform
  })
  const next = withdrawal(current, version, platforms, destination)
  if (!next && alreadySigned) return null
  return { ...(next ?? current), updatedAt: new Date().toISOString() }
}

// 补发没有写入先发平台。它的原件、回退回执和可选的正式签名摘要都沿用切换前的那一份。
function publishedRoot(entry) {
  return entry?.carriedFrom ? entry.before : entry?.published
}

function checkRootRecord(entry, key, record) {
  const recorded = (object) => typeof object?.id === 'string' && object.id.length > 0
    && typeof object.sha256 === 'string' && /^[a-f0-9]{64}$/.test(object.sha256)
  // The first Developer ID release can start with only a recovery archive.
  // A published root must still be present even when its prior state was absent.
  const firstOfficial = key === 'xm/' + DEVELOPER_MAC && entry?.before === null
  if (entry?.carriedFrom !== undefined) {
    check(['xm/latest.yml', 'xm/latest-mac.yml', 'xm/' + DEVELOPER_MAC].includes(key)
      && /^desktop-[1-9]\d{0,24}-[1-9]\d{0,9}$/.test(entry.carriedFrom)
      && entry.carriedFrom !== record.releaseBatchId && /^[a-f0-9]{40}$/.test(record.commit)
      && pairedMacBatch(record.badVersion) && record.target === '0.2.28'
      && recorded(entry.before) && entry.before.version === record.badVersion && recorded(entry.archive)
      && entry.before.id === entry.carriedFrom + '-' + sha256(key).slice(0, 32)
      && !Object.hasOwn(entry, 'published') && !Object.hasOwn(entry, 'unchanged'),
      key + ' 补发前的批次记录不完整')
    return
  }
  check((firstOfficial || recorded(entry?.before) && PLAIN_VERSION.test(entry.before.version))
    && recorded(entry.archive) && (entry.unchanged === true
      ? !Object.hasOwn(entry, 'published')
      : recorded(entry.published) && entry.published.id !== entry.before?.id),
    key + ' 发布记录不完整')
}

function classifyRoot(current, entry, record, key, version) {
  const { target, badVersion, releaseBatchId } = record
  if (matchesOriginal(key, current, entry.before) && version === entry.before.version
    && (version === target || (target === '0.2.28' ? version === '0.2.27' : compareReleaseVersions(version, target) < 0))) return 'before'
  const published = publishedRoot(entry)
  if (version === target && sha256(current.body) === entry.archive.sha256
    && current.id === receipt(releaseBatchId, key, published, current.body)) return 'restored'
  // 批号必须在原始字节里，不能只放在能单独改的元数据里。这样换批必换条件写的 ETag。
  check(version === badVersion && matchesRecord(current, published)
    && require('yaml').parse(current.body.toString('utf8'), { maxAliasCount: 0 }).releaseBatchId === (entry.carriedFrom ?? releaseBatchId),
    key + ' 版本、摘要、批次或对象身份不符')
  return 'published'
}

async function rollbackBatch({ record, scope, io, approvals = {} }) {
  const { releaseBatchId, target, badVersion, statuses } = record
  check(typeof releaseBatchId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(releaseBatchId), '缺少可信发布批号')
  check(requirePlainVersion(target, '目标') === target && requirePlainVersion(badVersion, '撤回') === badVersion
    && compareReleaseVersions(target, badVersion) < 0, '撤回版本必须高于目标')
  const batch = scope.every((s) => FIRST_BATCH.includes(s)) ? FIRST_BATCH : SLOTS.slice(4)
  check(scope.length && scope.every((slot) => batch.includes(slot)), '每次只退一个发布批次，Linux 单独一批')
  const sites = new Set(batch.map((slot) => slot.split('/')[0]))
  const snapshot = new Map()
  const plans = []
  const changes = []
  const feeds = new Set()
  const audit = (data) => io.log?.({ releaseBatchId, target, badVersion, ...data })
  async function capture(key, optional = false, before) {
    const object = await io.read(key)
    check(optional && object === null || object?.etag && Buffer.isBuffer(object.body)
      && (object.id || matchesOriginal(key, object, before)), key + ' 读取失败或缺少对象身份')
    snapshot.set(key, object)
    return object
  }
  async function recheck() {
    for (const [key, expected] of snapshot) {
      check(isDeepStrictEqual(await io.read(key), expected), key + ' 在回退期间改变，停止后续写入')
    }
  }
  for (const { slot, entry, prefix } of batchManifests(record)) {
    const [site, platform] = slot.split('/')
    if (!sites.has(site)) continue
    const name = ROOTS[slot]
    const relative = prefix + name
    const key = site + '/' + relative
    const outside = !batch.includes(slot)
    if (!outside) checkRootRecord(entry, key, record)
    const unchanged = entry?.unchanged === true
    const current = await capture(key, (outside || unchanged) && entry?.before === null, entry?.before)
    if (outside) {
      check(current === null ? entry.before === null : matchesOriginal(key, current, entry?.before), key + ' 批外对照不符')
      audit({ key, state: 'outside', id: current?.id, sha256: current && sha256(current.body) })
      continue
    }
    // 本批明确不发的根只能与冻结原件完全相同。首次只发 Windows 时，
    // 两条 Mac 线路均未发布，正式线路可仍不存在，回退归档依然必须核对。
    if (prefix === DEVELOPER_DIR) {
      check(unchanged === (record.roots['xm/mac'].unchanged === true), '两条 Mac 线路的发布范围不一致')
      check(entry.carriedFrom === record.roots['xm/mac'].carriedFrom, '两条 Mac 线路的原批次不一致')
    }
    const live = current && parseLatestMetadata(current.body.toString('utf8'), name)
    if (unchanged) {
      check(pairedMacBatch(badVersion) && target === '0.2.28', key + ' 不支持未发布标记')
      const same = current === null ? entry.before === null : matchesOriginal(key, current, entry.before)
        && live.version === entry.before.version && (live.version === target || live.version === '0.2.27')
      check(same, key + ' 未发布的清单与冻结记录不符')
    }
    const state = unchanged ? 'before' : classifyRoot(current, entry, record, key, live.version)
    const selected = scope.includes(slot)
    const backup = await capture(site + '/' + prefix + 'manifests/' + target + '/' + name)
    check(matchesRecord(backup, entry.archive), key + ' 归档与记录不符')
    const archive = parseLatestMetadata(backup.body.toString('utf8'), name)
    check(archive.version === target, key + ' 归档与记录不符')
    if (platform === 'mac') {
      if (relative === DEVELOPER_MAC) {
        if (live) checkDeveloperMac(live, archive)
        else {
          check(unchanged && archive.xingmangDeveloperIdSha1, '未发布的正式线路缺少核准证书记录')
          macosManifestNames(archive)
        }
      } else {
        checkFreeMac(live)
        checkFreeMac(archive)
      }
      if (slot === 'xm/mac' && state === 'published' && pairedMacBatch(badVersion)) {
        await io.verifyLiveMac(site, relative, current.body)
      }
    }
    audit({ key, state, selected, id: current?.id, sha256: current && sha256(current.body) })
    plans.push({ key, site, name: relative, platform, backup, state, selected, entry })
  }

  for (const site of sites) {
    const key = site + '/' + STATUS
    const current = await io.read(key)
    check(current?.etag && Buffer.isBuffer(current.body), key + ' 状态读取失败或缺少条件写入依据')
    const baseline = statuses[site]
    const status = JSON.parse(current.body.toString('utf8'))
    check(baseline?.id && /^[a-f0-9]{64}$/.test(baseline.sha256), key + ' 缺少状态发布记录')
    const approval = approvals[site]?.trim().toLowerCase()
    // A newer approval supersedes the frozen bytes and any earlier rollback receipts.
    const original = approval ? { id: baseline.id, sha256: approval } : baseline
    const prior = current.id === receipt(releaseBatchId, key, original, current.body)
    const updated = !prior && (Boolean(approval) || !matchesOriginal(key, current, baseline))
    if (updated) {
      check(current.id === undefined && approval && approval === statusApproval(record, site, current.body, status)
        && statusTime(status.updatedAt) <= Date.now(), key + ' 无法核对本站本批最新获批状态，停止回退')
    }
    const local = plans.filter((p) => p.site === site)
    const restored = [...new Set(local.filter((p) => p.state === 'restored').map((p) => p.platform))]
    const platforms = [...new Set(local.filter((p) => p.selected && p.state === 'published').map((p) => p.platform))]
    if (prior || restored.length || platforms.length) {
      check(status.releaseBatchId === releaseBatchId, key + ' 状态批号不符')
      feeds.add(key)
    }
    io.verifyStatus(status)
    snapshot.set(key, current)
    if (updated) audit({ key, state: 'updated', updatedAt: status.updatedAt, sha256: sha256(current.body) })
    if (restored.length) {
      check(!withdrawal(status, badVersion, restored, { site, target }), key + ' 已恢复但缺少撤回保护，转人工处理')
    }
    // A published half can be paired with an untouched or already restored
    // half. Only write the former, but read back both through their own feeds.
    for (const plan of local) {
      if (!restored.includes(plan.platform) && !platforms.includes(plan.platform)) continue
      check(plan.state !== 'published' || plan.selected, '星芒站 Mac 只恢复了一条线路，请按原授权范围包含 xm/mac 重跑')
      feeds.add(plan.key)
    }
    if (!platforms.length) continue
    const next = withdrawal(status, badVersion, platforms, { site, target })
    if (next) changes.push({ key, next, original })
    audit({ key, platforms, action: next ? 'withdraw' : 'protected' })
  }
  // 本批整组先验完。未切换的旧根不送进 planPlatform，更不拿旧根的版本当坏版本。
  for (const plan of plans) {
    const { site, name, backup, selected, state } = plan
    if (selected && state === 'published') check(planPlatform(badVersion, target) === 'rollback', '目标版本不对')
    await io.verifyArchive(site, name, backup.body)
  }
  // Archive verification can take minutes. Check both sites again before the first signature.
  if (changes.length) await recheck()
  for (const change of changes) {
    const now = new Date()
    check(!change.next.updatedAt || Date.parse(change.next.updatedAt) < now.getTime(), '状态时间异常，停止签写')
    const signed = io.sign({ ...change.next, updatedAt: now.toISOString() })
    io.verifyStatus(signed)
    change.body = Buffer.from(JSON.stringify(signed, null, 2) + '\n')
    check(change.body.length <= 16384, '签名状态超过客户端上限')
  }
  for (const plan of plans.filter((p) => p.selected && p.state === 'published')) {
    changes.push({ key: plan.key, body: plan.backup.body, original: publishedRoot(plan.entry) })
  }
  for (const { key, body, original } of changes) {
    await recheck()
    const previous = snapshot.get(key)
    const id = receipt(releaseBatchId, key, original, body)
    audit({ key, action: 'conditional', before: previous.id, etag: previous.etag, id, sha256: sha256(body) })
    try {
      await io.write(key, body, id, previous)
    } catch (error) {
      const actual = await io.read(key)
      audit({ key, action: actual?.id === id && body.equals(actual.body) ? 'committed' : 'unconfirmed' })
      throw error
    }
    const actual = await io.read(key)
    check(actual?.id === id && actual.etag && body.equals(actual.body), key + ' 写后读回不符，停止后续写入')
    if (key.endsWith(STATUS)) io.verifyStatus(JSON.parse(actual.body))
    snapshot.set(key, actual)
    audit({ key, action: 'committed', id, sha256: sha256(actual.body) })
  }
  await recheck()
  for (const key of feeds) await io.verifyFeed(key, snapshot.get(key).body)
  audit({ action: 'verified', writes: changes.length })
}

function dispatch(env) {
  const scope = resolveScope(env.SITES, env.PLATFORMS)
  const bad = requirePlainVersion(env.BAD_VERSION, '撤回版本')
  const target = requirePlainVersion(env.TO_VERSION, '回退目标')
  check(compareReleaseVersions(bad, '0.2.20') >= 0 && compareReleaseVersions(bad, target) > 0, '版本太早不支持按平台撤回，或回退目标不低于坏版本')
  const batchId = env.BATCH_ID?.trim()
  const mode = batchId || compareReleaseVersions(target, '0.2.28') >= 0 || compareReleaseVersions(bad, '1.0.0') >= 0 ? 'batch' : 'legacy'
  check(mode === 'legacy' || batchId, '本次回退必须指定发布批号')
  return { scope, bad, target, mode }
}

// ROLLBACK_RECORD 由 release 环境保管，发布前冻结，与本次授权的批号和版本分别核对。
// roots[站/平台] = { before: { version, id, sha256 }, published: { id, sha256 }, archive: { id, sha256 } }
// 1.0 起 roots['xm/mac'].developerId 同结构，单独记录正式签名线路，不增加可选平台。
// 整批预检中未出包的项写 unchanged: true，保留 before、archive，禁止带 published 或改写。
// 批外只提供 before（确认不存在时为 null）；statuses[站] = { id, sha256, updatedAt }。id 是同一次
// PUT 附带的唯一 object-id。补发时先发平台用 carriedFrom 记录获批原批号，只保留 before 和 archive。
// 经典版切换前的只读对照可用 classicReference。批内新清单及状态的正文也要有 releaseBatchId。
function approvedRecord(env, request) {
  check(request.mode === 'batch' && env.ROLLBACK_RECORD, '没有受信发布记录，停止回退')
  check(sha256(env.ROLLBACK_RECORD) === env.RECORD_SHA256?.trim().toLowerCase(), '获批发布记录摘要缺失或不符，停止回退')
  const record = JSON.parse(env.ROLLBACK_RECORD)
  check(record.releaseBatchId === env.BATCH_ID?.trim() && record.badVersion === request.bad && record.target === request.target,
    '批号或版本与受信发布记录不符')
  const mac = record.roots?.['xm/mac']
  const paired = pairedMacBatch(request.bad)
  const linux = request.scope.some((slot) => slot.startsWith('xm/linux-'))
  for (const [field, expected] of [
    ['XM_MAC_SHA256', mac?.archive],
    ['API_MAC_SHA256', record.roots?.['api/mac']?.archive],
    ['XM_DEVELOPER_ID_SHA256', paired && mac?.developerId?.archive],
    ['XM_LIVE_DEVELOPER_ID_SHA256', paired && publishedRoot(mac?.developerId)],
  ]) {
    const digest = env[field]?.trim()
    if (!digest) continue
    check(!linux, 'Linux 批次请留空 Mac 归档摘要')
    check(expected?.sha256 === digest.toLowerCase(), field + ' 与批次记录摘要不符')
  }
  if (paired) check(mac?.developerId, '缺少星芒站 Mac Developer ID 发布记录，停止回退')
  return record
}

function createOrigin(env, run = require('node:child_process').spawnSync) {
  const path = require('node:path')
  check(/^[a-f0-9]{32}$/.test(env.R2_ACCOUNT_ID) && env.R2_BUCKET && env.RUNNER_TEMP, '源站参数不完整')
  const dir = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'rollback-'))
  const file = path.join(dir, 'object')
  const endpoint = 'https://' + env.R2_ACCOUNT_ID + '.r2.cloudflarestorage.com'
  function request(key, command, args) {
    const [site, ...rest] = key.split('/')
    const prefix = site === 'xm' ? env.OBJECT_PREFIX : env.API_OBJECT_PREFIX
    const result = run('aws', ['s3api', command, '--endpoint-url', endpoint, '--bucket', env.R2_BUCKET,
      '--key', [prefix, ...rest].join('/'), '--output', 'json', '--no-cli-pager', ...args], {
      encoding: 'utf8', timeout: 60000, maxBuffer: 65536,
      env: { PATH: env.PATH, AWS_DEFAULT_REGION: 'auto', AWS_MAX_ATTEMPTS: '1',
        AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY },
    })
    if (command === 'get-object' && !result.error && result.status !== 0 && /\(NoSuchKey\)/.test(result.stderr)) return null
    check(result.status === 0, key + ' 源站读写失败或条件不满足，停止操作')
    return JSON.parse(result.stdout || '{}')
  }
  function put(key, body, id, condition) {
    fs.writeFileSync(file, body)
    request(key, 'put-object', ['--body', file, ...condition, '--metadata', 'object-id=' + id,
      '--cache-control', 'no-cache', '--content-type', key.endsWith(STATUS) ? 'application/json; charset=utf-8' : 'text/yaml'])
  }
  return {
    close() {
      fs.rmSync(dir, { recursive: true, force: true })
    },
    read(key) {
      const limit = key.endsWith(STATUS) ? 16384 : MAX_METADATA_BYTES
      const meta = request(key, 'get-object', ['--range', 'bytes=0-' + limit, file])
      if (!meta) return null
      const body = fs.readFileSync(file)
      check(body.length > 0 && body.length <= limit && body.length === meta.ContentLength && meta.ETag, key + ' 缺少内容或条件写入依据')
      const object = { id: meta.Metadata?.['object-id'], etag: meta.ETag, body }
      if (object.id === undefined) {
        if (meta.LastModified) object.lastModified = meta.LastModified
        if (meta.VersionId) object.versionId = meta.VersionId
      }
      return object
    },
    write(key, body, id, previous) {
      check(previous?.etag, key + ' 缺少条件写入依据')
      put(key, body, id, ['--if-match', previous.etag])
    },
    // 仅供发布首次创建。回退始终用上面的 write，不得在条件失败后调用 create。
    create(key, body, id) {
      put(key, body, id, ['--if-none-match', '*'])
    },
  }
}

async function verifyFeedBytes(key, expected, baseUrl) {
  const name = key.slice(key.indexOf('/') + 1)
  check(name === STATUS || MANIFEST_NAMES.has(name) || key === 'xm/' + DEVELOPER_MAC, '不认识的更新线路')
  const response = await fetch(new URL(name, baseUrl), {
    redirect: 'error', signal: AbortSignal.timeout(30000), headers: { 'cache-control': 'no-cache' },
  })
  check(response.status === 200 && response.body, key + ' 更新线路读取失败')
  let offset = 0
  for await (const chunk of response.body) {
    check(expected.subarray(offset, offset + chunk.length).equals(chunk), key + ' 更新线路尚未同步')
    offset += chunk.length
  }
  check(offset === expected.length, key + ' 更新线路内容不完整')
}

function releaseIO(env) {
  const { readPinnedPublicKeys, verifyManifestText, loadSigningKey } = require('./update-manifest-signature.cjs')
  const { inspectStatusSignature, signStatus } = require('./service-status-signature.cjs')
  const pinned = readPinnedPublicKeys()
  const base = (site) => resolveUpdateUrlForVersion(require('../package.json').version, site)
  function verifyManifest(site, relative, body) {
    const name = relative === DEVELOPER_MAC ? 'latest-mac.yml' : relative
    const text = body.toString('utf8')
    verifyManifestText(text, pinned, { site, name })
    return { metadataText: text, metadataFile: name }
  }
  return {
    ...createOrigin(env),
    verifyStatus(status) {
      check(inspectStatusSignature(status, pinned) === 'signed', '源站状态验签不通过')
    },
    sign(status) {
      return signStatus(status, loadSigningKey(env.XINGMANG_UPDATE_SIGNING_KEY), pinned)
    },
    verifyLiveMac: verifyManifest,
    async verifyArchive(site, relative, body) {
      const baseUrl = relative === DEVELOPER_MAC ? new URL(DEVELOPER_DIR, base(site)).href : base(site)
      await verifyManifestArtifacts({ baseUrl, ...verifyManifest(site, relative, body) })
    },
    async verifyFeed(key, body) {
      const [site] = key.split('/')
      await verifyFeedBytes(key, body, base(site))
      if (key === 'xm/' + STATUS || key === 'xm/latest.yml') {
        await verifyFeedBytes(key, body, 'https://xm-direct.solov.cc/xingmang-manager/')
      }
    },
    log(event) {
      console.log(JSON.stringify({ time: new Date().toISOString(), actor: env.GITHUB_ACTOR, ...event }))
    },
  }
}

function parseArguments(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]
    if (!flag.startsWith('--') || rest[index + 1] === undefined) throw new RollbackInputError(`参数不对：${flag}`)
    options[flag.slice(2)] = rest[index + 1]
  }
  return { command, options }
}

async function main(argv) {
  const { command, options } = parseArguments(argv)
  if (command === 'status-approval') {
    const { site, file } = options
    check(site === 'xm' || site === 'api', '请选择发布状态的站点')
    // 发布流程也服务没有批次记录的旧版。只在有对应批次时输出固定格式的核对值。
    if (!process.env.ROLLBACK_RECORD) return
    let record
    try {
      record = JSON.parse(process.env.ROLLBACK_RECORD)
    } catch {
      console.warn('::warning::发布记录无法读取，本次不生成状态核对值')
      return
    }
    const approval = statusApproval(record, site, fs.readFileSync(file))
    if (approval) console.log('ROLLBACK_STATUS_' + site.toUpperCase() + ' = ' + approval + '\n')
    else console.warn('::warning::本次状态与冻结记录无法核对，未生成 ' + site + ' 的状态核对值')
    return
  }
  if (command === 'legacy-status') {
    const { parseCurrentStatus, describeStatus } = require('./service-status.cjs')
    const { inspectStatusSignature } = require('./service-status-signature.cjs')
    const { readPinnedPublicKeys } = require('./update-manifest-signature.cjs')
    const { site } = options
    check(site === 'xm' || site === 'api', '请选择要退回的站点')
    const target = requirePlainVersion(options.target, '回退目标')
    const text = fs.existsSync(options.current) ? fs.readFileSync(options.current, 'utf8') : null
    const current = parseCurrentStatus(text)
    const signature = text === null ? null : inspectStatusSignature(current, readPinnedPublicKeys())
    const seeded = options.seed === 'yes'
    const next = prepareLegacyStatus(current, options.withdrawn, !seeded && signature === 'signed', { site, target })
    if (next) {
      // stdout 只留给工作流读取动作。只展示待签的发布设置，不输出公告等自由文本。
      console.warn(`== ${site === 'api' ? '历史站' : '星芒站'} 将签写的设置（${next.updatedAt}）`)
      for (const line of describeStatus(next)) {
        if (/^(撤回的版本|分批放量|最低版本)：/.test(line)) console.warn(line.replace(/[\r\n]/g, ' '))
      }
    }
    if (signature === 'unsigned' || signature === 'signature') {
      const source = seeded ? '历史站沿用的星芒站' : site === 'api' ? '历史站' : '星芒站'
      const reason = signature === 'unsigned' ? '还没有发布者签名' : '跟发布者签名对不上'
      // 工作流用命令替换读取 stdout 的 sign / protected，提醒要单独送到日志。
      console.warn(`::warning::${source}状态文件中的撤回名单、分批放量和最低版本${reason}，本次将重新签名，请核对这些设置。`)
    }
    if (next) fs.writeFileSync(options.output, JSON.stringify(next, null, 2) + '\n')
    console.log(next ? 'sign' : 'protected')
    return
  }
  if (command === 'scope' || command === 'batch') {
    const request = dispatch(process.env)
    if (command === 'scope') {
      console.log('mode=' + request.mode)
      console.log('scope=' + request.scope.join(' '))
      console.log('bad=' + request.bad)
    } else {
      const record = approvedRecord(process.env, request)
      const approvals = { xm: process.env.ROLLBACK_STATUS_XM, api: process.env.ROLLBACK_STATUS_API }
      await rollbackBatch({ record, scope: request.scope, io: releaseIO(process.env), approvals })
    }
    return
  }
  if (command === 'version') {
    console.log(manifestVersion(options.manifest, options.name))
    return
  }
  if (command === 'plan') {
    console.log(planPlatform(options.live, options.expect))
    return
  }
  if (command === 'mac-mode') {
    console.log(macMode(options.free, options['developer-id'], options.expect))
    return
  }
  if (command === 'check-mac') {
    checkMacArchive(options.manifest, options.sha256, options['developer-id-live'], options['live-sha256'])
    return
  }
  if (command === 'verify') {
    await verifyBackup({
      file: options.manifest,
      name: options.name,
      expected: options.expect,
      live: options.live,
      baseUrl: options.base,
    })
    return
  }
  throw new RollbackInputError('用法：rollback-release.cjs scope|batch|status-approval|legacy-status|version|plan|mac-mode|check-mac|verify')
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}

module.exports = {
  RollbackInputError, checkMacArchive, inspectBackup, macMode, manifestVersion, planPlatform, requirePlainVersion, verifyBackup,
  resolveScope, dispatch, approvedRecord, rollbackBatch, createOrigin, verifyFeedBytes, prepareLegacyStatus,
  classicReference, publishedRoot,
}
