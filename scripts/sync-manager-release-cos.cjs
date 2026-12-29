#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const {
  MAX_ARTIFACT_BYTES,
  MAX_BLOCKMAP_BYTES,
  MAX_METADATA_BYTES,
  assertBlockmap,
  compareReleaseVersions,
  parseLatestMetadata,
} = require('./update-release-utils.cjs')
const {
  ARCHITECTURES: MAC_ARCHITECTURES, developerIdArtifactNames, macosManifestNames, releaseArtifactNames,
} = require('./macos-artifact-names.cjs')
const { readPinnedPublicKeys, verifyManifestText } = require('./update-manifest-signature.cjs')
const { ARCHITECTURES: LINUX_ARCHITECTURES, debFileName, updateManifestName } = require('./linux-artifact-names.cjs')
const { createManagerSyncDiagnostics, safeManagerSyncFailure } = require('./cos-manager-sync-diagnostics.cjs')

// 两个站各出一套包（0.2.27 起，docs/RELEASING.md「两个站，两套包」）。两套的安装文件同名，所以历史站那套
// 在 COS 上另占一个目录、另有一份清单，教程站 docs-sub 只读它那一份，docs-new 只读星芒站那一份。
// 历史站那套没有 Linux（electron-builder.config.cjs 不让出），清单里也不收。
const MANAGER_SITES = Object.freeze({
  xm: Object.freeze({ objectPrefix: 'xingmang', label: '星芒站', linux: true }),
  api: Object.freeze({ objectPrefix: 'xingmang/api', label: '历史站', linux: false }),
})
const LATEST_KEY = latestKeyFor('xm')
const API_LATEST_KEY = latestKeyFor('api')
const MAX_RELEASE_FILES = 24
// The tutorial download page offers the newest of these older installers while
// the current release is withdrawn; three versions survive two withdrawals.
const MAX_HISTORY_VERSIONS = 3
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
// Release files go up one after another in a job allowed 330 minutes, so one
// slow installer may use more than the 75 minutes that the 90-minute Claude
// official package jobs keep as their default before cleanly aborting their session.
const MULTIPART_DEADLINE_MS = 120 * 60 * 1000

function managerSite(site = 'xm') {
  if (typeof site !== 'string' || !Object.hasOwn(MANAGER_SITES, site)) throw new Error('星芒安装包站点无效，只能是 xm 或 api')
  return MANAGER_SITES[site]
}

function latestKeyFor(site) {
  return `${managerSite(site).objectPrefix}/latest.json`
}

function releaseKey(site, version, fileName) {
  return `${managerSite(site).objectPrefix}/releases/${version}/${fileName}`
}

function validateManagerVersion(version) {
  if (typeof version !== 'string' || version.length > 64
    || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('星芒发布版本号无效')
  }
  compareReleaseVersions(version, version)
  return version
}

function requiresDeveloperId(version, site = 'xm') {
  return site === 'xm' && compareReleaseVersions(version, '1.0.0-0') >= 0
}

function buildAllowedArtifacts(version, site = 'xm') {
  validateManagerVersion(version)
  const { linux } = managerSite(site)
  const files = new Map()
  function add(fileName, platform, architecture, kind, type) {
    const maxBytes = kind === 'manifest' ? MAX_METADATA_BYTES
      : kind === 'blockmap' ? MAX_BLOCKMAP_BYTES : MAX_ARTIFACT_BYTES
    files.set(fileName, { fileName, platform, architecture, kind, type, maxBytes })
  }
  const windowsInstaller = `XingMang-AI-Manager-${version}-Setup.exe`
  add(windowsInstaller, 'windows', 'x64', 'installer', 'application/vnd.microsoft.portable-executable')
  add(`${windowsInstaller}.blockmap`, 'windows', 'x64', 'blockmap', 'application/octet-stream')
  add('latest.yml', 'windows', 'x64', 'manifest', 'text/yaml')
  const macNames = requiresDeveloperId(version, site) ? developerIdArtifactNames : releaseArtifactNames
  for (const architecture of MAC_ARCHITECTURES) {
    const names = macNames(version, architecture)
    add(names.dmg, 'macos', architecture, 'installer', 'application/x-apple-diskimage')
    add(names.zip, 'macos', architecture, 'update', 'application/zip')
    add(names.blockmap, 'macos', architecture, 'blockmap', 'application/octet-stream')
  }
  add('latest-mac.yml', 'macos', 'universal', 'manifest', 'text/yaml')
  if (!linux) return files
  for (const architecture of LINUX_ARCHITECTURES) {
    add(debFileName(version, architecture), 'linux', architecture, 'installer', 'application/vnd.debian.binary-package')
    add(updateManifestName(architecture), 'linux', architecture, 'manifest', 'text/yaml')
  }
  return files
}

function expectedManifestFiles(version, name, site) {
  if (name === 'latest.yml') return [`XingMang-AI-Manager-${version}-Setup.exe`]
  if (name === 'latest-mac.yml') {
    const names = requiresDeveloperId(version, site) ? developerIdArtifactNames : releaseArtifactNames
    return MAC_ARCHITECTURES.map((arch) => names(version, arch).zip)
  }
  return LINUX_ARCHITECTURES
    .filter((arch) => updateManifestName(arch) === name)
    .map((arch) => debFileName(version, arch))
}

// Both channels use identical public DMG names. The approved archive digest
// pins these installer hashes, while the two signatures bind each ZIP to xm.
function assertDeveloperIdDownloads(text, version, files, options) {
  if (files.get('latest-mac.yml').sha256 !== options.expectedMacSha256) {
    throw new Error('缺少发布时核准的 Developer ID 正式清单 latest-mac.yml 的 SHA-256 或内容不符')
  }
  const document = require('yaml').parse(text, { maxAliasCount: 0, uniqueKeys: true })
  if (macosManifestNames(document) !== developerIdArtifactNames) {
    throw new Error('星芒站 1.0 起的 Mac 下载必须使用 Developer ID 正式清单')
  }
  const dmgs = document.xingmangDeveloperIdDmgs
  if (!dmgs || typeof dmgs !== 'object' || Array.isArray(dmgs) || Object.keys(dmgs).length !== MAC_ARCHITECTURES.length) {
    throw new Error('Developer ID 正式清单必须包含两种芯片的 DMG 摘要')
  }
  for (const arch of MAC_ARCHITECTURES) {
    const name = developerIdArtifactNames(version, arch).dmg
    const file = files.get(name)
    if (!file || dmgs[name]?.size !== file.size || dmgs[name]?.sha256 !== file.sha256) {
      throw new Error('Developer ID 正式清单与 ' + arch + ' DMG 大小或 SHA-256 不匹配')
    }
  }
  const verify = options.verifyManifestText || verifyManifestText
  verify(text, readPinnedPublicKeys(), { name: 'latest-mac.yml', site: 'xm' })
}

function assertManifestMatchesFiles(text, name, version, files, site) {
  const metadata = parseLatestMetadata(text, name)
  if (metadata.version !== version) throw new Error(`${name} 的版本与本次星芒发布版本不一致`)
  const expected = new Set(expectedManifestFiles(version, name, site))
  if (metadata.files.length !== expected.size || !expected.has(metadata.primaryPath)
    || metadata.files.some((file) => !expected.has(file.relativePath) || file.rawUrl !== file.relativePath)) {
    throw new Error(`${name} 必须精确引用本次发布的对应平台安装包`)
  }
  for (const reference of metadata.files) {
    const file = files.get(reference.relativePath)
    if (!file || reference.size !== file.size || reference.sha512 !== file.sha512) {
      throw new Error(`${name} 引用的 ${reference.relativePath} 大小或 SHA-512 不匹配`)
    }
  }
}

async function buildManagerReleasePlan(directory, version, options = {}) {
  validateManagerVersion(version)
  const site = options.site === undefined ? 'xm' : options.site
  managerSite(site)
  if (options.installersOnly !== undefined && typeof options.installersOnly !== 'boolean') {
    throw new Error('星芒安装包导入模式无效')
  }
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error('星芒发布产物目录无效')
  }
  const utilities = options.utilities || require('./cos-sync-utils.cjs')
  const root = path.resolve(directory)
  const rootStat = await fs.promises.lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('星芒发布产物目录必须是普通目录')
  const names = await fs.promises.readdir(root)
  if (names.length === 0 || names.length > MAX_RELEASE_FILES) throw new Error('星芒发布产物数量无效')
  const allowed = buildAllowedArtifacts(version, site)
  const platforms = new Set()
  const files = new Map()
  for (const name of names.sort()) {
    const descriptor = allowed.get(name)
    if (!descriptor || (options.installersOnly === true && descriptor.kind !== 'installer')) {
      throw new Error(`星芒发布目录包含不允许同步的文件：${name}`)
    }
    platforms.add(descriptor.platform)
  }
  if (requiresDeveloperId(version, site)) {
    if (options.expectedMacSha256 && !platforms.has('macos')) throw new Error('星芒站镜像缺少已核准的 Developer ID 正式产物')
    if (options.installersOnly && platforms.has('macos')) {
      throw new Error('星芒站 1.0 起不能只凭同名 DMG 导入，请同步完整的 Developer ID 正式产物')
    }
  }
  for (const descriptor of allowed.values()) {
    // GitHub Releases carry installers only. Importing those published bytes
    // must not invent updater manifests or weaken the full publish hook.
    if (options.installersOnly !== true && platforms.has(descriptor.platform) && !names.includes(descriptor.fileName)) {
      throw new Error(`星芒发布产物不完整，缺少 ${descriptor.fileName}`)
    }
  }
  for (const name of names) {
    const descriptor = allowed.get(name)
    const filePath = path.join(root, name)
    const digest = await utilities.hashFile(filePath, { maxBytes: descriptor.maxBytes })
    files.set(name, {
      ...descriptor,
      path: filePath,
      version,
      key: releaseKey(site, version, name),
      size: digest.bytes,
      sha256: digest.sha256,
      sha512: digest.sha512,
    })
  }
  for (const file of files.values()) {
    if (file.kind !== 'manifest' && file.kind !== 'blockmap') continue
    const buffer = await utilities.readBoundedRegularFile(file.path, { maxBytes: file.maxBytes })
    if (createHash('sha256').update(buffer).digest('hex') !== file.sha256) {
      throw new Error(`星芒产物在校验期间发生变更：${file.fileName}`)
    }
    if (file.kind === 'blockmap') {
      assertBlockmap(buffer, file.fileName, 'COS_BLOCKMAP_INVALID')
      continue
    }
    const text = buffer.toString('utf8')
    assertManifestMatchesFiles(text, file.fileName, version, files, site)
    if (file.fileName === 'latest-mac.yml' && requiresDeveloperId(version, site)) {
      assertDeveloperIdDownloads(text, version, files, options)
    }
  }
  return { site, version, platforms: [...platforms].sort(), files: [...files.values()] }
}

function publicObjectUrl(publicBaseUrl, key) {
  const base = new URL(publicBaseUrl)
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error('COS 公开下载地址必须是无凭据的 HTTPS 地址')
  }
  const prefix = base.href.endsWith('/') ? base.href : `${base.href}/`
  return new URL(key.split('/').map(encodeURIComponent).join('/'), prefix).href
}

function publicEntry(file, publicBaseUrl) {
  return {
    fileName: file.fileName,
    version: file.version,
    platform: file.platform,
    architecture: file.architecture,
    kind: file.kind,
    key: file.key,
    url: publicObjectUrl(publicBaseUrl, file.key),
    size: file.size,
    sha256: file.sha256,
    type: file.type,
  }
}

function validateIndexEntry(entry, indexVersion, publicBaseUrl, site) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('COS 星芒索引文件条目无效')
  validateManagerVersion(entry.version)
  const descriptor = buildAllowedArtifacts(entry.version, site).get(entry.fileName)
  const key = releaseKey(site, entry.version, entry.fileName)
  if (!descriptor || entry.key !== key || entry.url !== publicObjectUrl(publicBaseUrl, key)
    || entry.type !== descriptor.type || entry.platform !== descriptor.platform
    || entry.architecture !== descriptor.architecture || entry.kind !== descriptor.kind
    || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > descriptor.maxBytes
    || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)
    || compareReleaseVersions(entry.version, indexVersion) > 0) {
    throw new Error('COS 星芒索引包含无效文件地址、版本或摘要，未更新最新指针')
  }
  return publicEntry(entry, publicBaseUrl)
}

// history is optional: indexes written before it existed simply have none.
function validateManagerHistory(value, files, publicBaseUrl, site) {
  if (value.history === undefined) return []
  if (!Array.isArray(value.history) || value.history.length > MAX_RELEASE_FILES) {
    throw new Error('COS 星芒历史版本清单格式无效，未更新最新指针')
  }
  const seen = new Set(files.map((file) => file.fileName))
  const history = value.history.map((entry) => {
    const file = validateIndexEntry(entry, value.version, publicBaseUrl, site)
    if (file.kind !== 'installer' || compareReleaseVersions(file.version, value.version) >= 0 || seen.has(file.fileName)) {
      throw new Error('COS 星芒历史版本清单只能记录比当前版本低、且不重复的安装包，未更新最新指针')
    }
    seen.add(file.fileName)
    return file
  })
  if (new Set(history.map((file) => file.version)).size > MAX_HISTORY_VERSIONS) {
    throw new Error(`COS 星芒历史版本清单超过 ${MAX_HISTORY_VERSIONS} 个版本，未更新最新指针`)
  }
  return history
}

function validateManagerIndex(value, publicBaseUrl, site = 'xm') {
  managerSite(site)
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.schemaVersion !== 1 || value.product !== 'xingmang-ai-manager'
    || !Array.isArray(value.files) || value.files.length === 0 || value.files.length > MAX_RELEASE_FILES) {
    throw new Error('COS 星芒版本索引格式无效，未更新最新指针')
  }
  validateManagerVersion(value.version)
  const seen = new Set()
  const files = value.files.map((entry) => {
    const file = validateIndexEntry(entry, value.version, publicBaseUrl, site)
    if (seen.has(file.fileName)) throw new Error('COS 星芒索引包含无效文件地址、版本或摘要，未更新最新指针')
    seen.add(file.fileName)
    return file
  })
  return withHistory({ schemaVersion: 1, product: 'xingmang-ai-manager', version: value.version, files },
    validateManagerHistory(value, files, publicBaseUrl, site))
}

// Plans built before the two sites existed carry no site and are 星芒站 plans.
function planSite(plan) {
  return plan.site === undefined ? 'xm' : plan.site
}

function withHistory(index, history) {
  return history.length ? { ...index, history } : index
}

// Installers that left the current files stay listed, newest version first, so
// a withdrawn release can fall back to them. Entries point at the immutable
// release objects already published; nothing is recomputed or copied.
function retainHistory(version, files, candidates) {
  const current = new Set(files.map((file) => file.fileName))
  const retained = new Map()
  for (const file of candidates) {
    if (file.kind !== 'installer' || compareReleaseVersions(file.version, version) >= 0
      || current.has(file.fileName) || retained.has(file.fileName)) continue
    retained.set(file.fileName, file)
  }
  const versions = [...new Set([...retained.values()].map((file) => file.version))]
    .sort((left, right) => compareReleaseVersions(right, left))
    .slice(0, MAX_HISTORY_VERSIONS)
  return [...retained.values()]
    .filter((file) => versions.includes(file.version))
    .sort((left, right) => compareReleaseVersions(right.version, left.version) || left.fileName.localeCompare(right.fileName, 'en'))
}

function buildManagerIndex(plan, previous, publicBaseUrl) {
  const existing = validateManagerIndex(previous, publicBaseUrl, planSite(plan))
  if (existing && compareReleaseVersions(plan.version, existing.version) < 0) {
    throw new Error(`COS 已同步更高版本 ${existing.version}，不能回退到 ${plan.version}`)
  }
  const incoming = plan.files.map((file) => publicEntry(file, publicBaseUrl))
  const incomingPlatforms = new Set(incoming.map((file) => file.platform))
  const kept = (existing?.files || []).filter((file) => (
    file.version === plan.version || !incomingPlatforms.has(file.platform)
  ))
  const files = new Map(kept.map((file) => [file.fileName, file]))
  for (const entry of incoming) {
    const old = files.get(entry.fileName)
    if (old && (old.size !== entry.size || old.sha256 !== entry.sha256 || old.type !== entry.type)) {
      throw new Error(`COS 已发布同版本文件 ${entry.fileName}，不能替换内容`)
    }
    files.set(entry.fileName, entry)
  }
  const current = [...files.values()].sort((left, right) => left.fileName.localeCompare(right.fileName, 'en'))
  const replaced = (existing?.files || []).filter((file) => !kept.includes(file))
  return withHistory({ schemaVersion: 1, product: 'xingmang-ai-manager', version: plan.version, files: current },
    retainHistory(plan.version, current, [...replaced, ...(existing?.history || [])]))
}

// Adds an older, already published release to history only. The current
// version and files stay exactly as they are, and every installer has to be on
// COS already with the bytes verified from its GitHub Release.
function buildManagerHistoryIndex(plan, previous, publicBaseUrl) {
  const existing = validateManagerIndex(previous, publicBaseUrl, planSite(plan))
  if (!existing) throw new Error('COS 还没有星芒下载清单，不能只补历史版本')
  if (compareReleaseVersions(plan.version, existing.version) >= 0) {
    throw new Error(`只能补比 COS 当前版本 ${existing.version} 低的版本，${plan.version} 请走正常同步`)
  }
  const incoming = plan.files.map((file) => publicEntry(file, publicBaseUrl))
  const listed = new Map([...existing.files, ...(existing.history || [])].map((file) => [file.fileName, file]))
  for (const entry of incoming) {
    const old = listed.get(entry.fileName)
    if (old && (old.size !== entry.size || old.sha256 !== entry.sha256 || old.type !== entry.type)) {
      throw new Error(`COS 下载清单已记录 ${entry.fileName}，内容不一致，未更新最新指针`)
    }
  }
  const history = retainHistory(existing.version, existing.files, [...(existing.history || []), ...incoming])
  const kept = new Set([...existing.files, ...history].map((file) => file.fileName))
  if (incoming.some((entry) => !kept.has(entry.fileName))) {
    throw new Error(`${plan.version} 比下载清单保留的 ${MAX_HISTORY_VERSIONS} 个旧版本都旧，补进去也会被挤掉`)
  }
  return withHistory({ schemaVersion: 1, product: 'xingmang-ai-manager', version: existing.version, files: existing.files }, history)
}

async function syncManagerRelease(options) {
  const utilities = options.utilities || require('./cos-sync-utils.cjs')
  let latestState = 'not-written-by-this-run'
  const stage = createManagerSyncDiagnostics(options.onDiagnostic, function () { return latestState })
  const { config, plan, store } = await stage('prepare-manager-plan', { version: options.version }, async function () {
    if (options.historyOnly !== undefined && typeof options.historyOnly !== 'boolean') throw new Error('星芒只补历史模式无效')
    if (options.historyOnly === true && options.installersOnly !== true) throw new Error('只补历史只能核对已发布的安装包')
    const env = options.env || process.env
    const config = options.config || utilities.readCosConfiguration(env)
    const plan = await buildManagerReleasePlan(options.directory, options.version, {
      utilities, installersOnly: options.installersOnly, site: options.site, verifyManifestText: options.verifyManifestText,
      expectedMacSha256: env.EXPECTED_MAC_SHA256,
    })
    return { config, plan, store: options.store || utilities.createCosStore(config, { multipartDeadlineMs: MULTIPART_DEADLINE_MS }) }
  })
  const historyOnly = options.historyOnly === true
  const buildIndex = historyOnly ? buildManagerHistoryIndex : buildManagerIndex
  const latestKey = latestKeyFor(planSite(plan))
  const previous = await stage('cos-read-latest', { version: plan.version }, function (report) { return store.readJson(latestKey, { onRetry: report.retry }) })
  await stage('cos-validate-index', { version: plan.version }, function () { return buildIndex(plan, previous, config.publicBaseUrl) })
  // The updater manifests belong beside their relative payloads. The root
  // pointer is an independent JSON index with absolute URLs and is touched
  // only after every immutable object has passed a full readback.
  const ordered = [...plan.files].sort((left, right) => Number(left.kind === 'manifest') - Number(right.kind === 'manifest'))
  for (const file of ordered) {
    const context = { version: plan.version, platform: file.platform, architecture: file.architecture }
    await stage(historyOnly ? 'cos-verify-history-file' : 'cos-publish-file', context, async function (report) {
      const input = {
        contentType: file.type,
        expectedBytes: file.size,
        expectedSha256: file.sha256,
        onProgress: report.transfer,
        onRetry: report.retry,
      }
      // History only ever points at objects that are already public, so this
      // mode reads them back in full and never writes a release object.
      const published = historyOnly ? await store.verifyFile(file.key, input)
        : await store.publishFile(file.key, file.path, { ...input, cacheControl: IMMUTABLE_CACHE_CONTROL })
      if (published.bytes !== file.size || published.sha256 !== file.sha256 || published.contentType !== file.type
        || published.url !== publicObjectUrl(config.publicBaseUrl, file.key)) {
        throw new Error(`COS ${historyOnly ? '核对' : '上传'}回读与已验证产物不一致：${file.fileName}，未更新最新指针`)
      }
    })
  }
  // Re-read before the mutable write so a CLI run or a platform supplement
  // cannot silently discard another successfully published platform.
  const index = await stage('cos-recheck-latest', { version: plan.version }, async function (report) {
    const current = await store.readJson(latestKey, { onRetry: report.retry })
    return buildIndex(plan, current, config.publicBaseUrl)
  })
  const candidateDigest = createHash('sha256').update(JSON.stringify(index)).digest('hex')
  const candidateKey = releaseKey(planSite(plan), index.version, `indexes/${candidateDigest}.json`)
  await stage('cos-publish-candidate', { version: plan.version }, function (report) { return store.publishJson(candidateKey, index, { cacheControl: IMMUTABLE_CACHE_CONTROL, onRetry: report.retry }) })
  await stage('cos-recheck-candidate-state', { version: plan.version }, async function (report) {
    const beforeSwitch = await store.readJson(latestKey, { onRetry: report.retry })
    if (JSON.stringify(buildIndex(plan, beforeSwitch, config.publicBaseUrl)) !== JSON.stringify(index)) {
      throw new Error('COS 平台索引在候选清单核验期间发生变更，请重跑同步；未覆盖最新指针')
    }
  })
  latestState = 'write-unconfirmed'
  await stage('cos-publish-latest', { version: plan.version }, async function (report) {
    const result = await store.publishJson(latestKey, index, { overwrite: true, cacheControl: 'no-cache', onRetry: report.retry })
    latestState = 'published-and-read-back'
    return result
  })
  return index
}

function parseArguments(argv) {
  const options = {}
  const accepted = new Set(['--directory', '--version', '--site'])
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    if (!accepted.has(flag) || argv[index + 1] === undefined || options[flag.slice(2)] !== undefined) {
      throw new Error('用法：sync-manager-release-cos.cjs --directory <发布目录> --version <版本号> [--site xm|api]')
    }
    options[flag.slice(2)] = argv[index + 1]
  }
  if (!options.directory || !options.version) throw new Error('星芒 COS 同步必须指定发布目录和版本号')
  if (options.site !== undefined) managerSite(options.site)
  return options
}

async function main(argv) {
  const result = await syncManagerRelease({ ...parseArguments(argv), onDiagnostic: function (event) { console.log(`[manager-sync] ${JSON.stringify(event)}`) } })
  const { label } = managerSite(parseArguments(argv).site)
  console.log(`星芒 ${result.version}（${label}那套）已同步 COS，共 ${result.files.length} 个文件；现有客户端更新源保持不变`)
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    // COS errors can carry signed request details. The Actions log must never
    // include an upstream exception or credentials when publication fails.
    console.error(`::error::星芒 COS 同步失败；安全诊断：${JSON.stringify(safeManagerSyncFailure(error))}`)
    process.exitCode = 1
  })
}

module.exports = {
  API_LATEST_KEY,
  LATEST_KEY,
  MAX_HISTORY_VERSIONS,
  buildAllowedArtifacts,
  buildManagerHistoryIndex,
  buildManagerIndex,
  buildManagerReleasePlan,
  parseArguments,
  requiresDeveloperId,
  syncManagerRelease,
  validateManagerIndex,
}
