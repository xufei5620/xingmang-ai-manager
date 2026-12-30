const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { gunzipSync } = require('node:zlib')
const {
  ARCHITECTURES: MACOS_ARCHITECTURES,
  builderArtifactNames,
  macosManifestNames,
  releaseArtifactNames,
} = require('./macos-artifact-names.cjs')
const {
  ARCHITECTURES: LINUX_ARCHITECTURES,
  debFileName,
  manifestArchitecture: linuxManifestArchitecture,
  updateManifestName: linuxUpdateManifestName,
} = require('./linux-artifact-names.cjs')

const LEGACY_UPDATE_URL = 'https://updates.shenfengwl.fun/xingmang-manager/'
const NEW_UPDATE_URL = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
// 历史站那套包（XINGMANG_PACKAGE_SITE=api，yoyo 2026-12-03 选「两包」）的更新目录：同一个桶、同一个域名，
// 另开一个目录。两套包的安装文件同名，放进同一个目录就互相覆盖，所以清单和 service-status.json 也各一份。
const API_SITE_UPDATE_URL = 'https://updatesnew.shenfengwl.fun/xingmang-manager-api/'
const UPDATE_MIGRATION_VERSION = '0.1.3'
// Keep the old export name for callers that intentionally validate the legacy
// feed or build fixtures for pre-migration packages.
const DEFAULT_UPDATE_URL = LEGACY_UPDATE_URL
const MAX_METADATA_BYTES = 1024 * 1024
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024
const MAX_BLOCKMAP_BYTES = 16 * 1024 * 1024
const MAX_BLOCKMAP_DECOMPRESSED_BYTES = 64 * 1024 * 1024
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
// 每个平台的更新清单。发布前检查、清单备份、回滚和发布后复核都只认这里列出的名字，
// 新加平台只改这一处，不会有哪个脚本悄悄漏掉它。Linux 每个架构一份
// （electron-updater 按 process.arch 找），Mac 两个架构合在一份里。
const UPDATE_MANIFESTS = Object.freeze({
  windows: Object.freeze(['latest.yml']),
  macos: Object.freeze(['latest-mac.yml']),
  linux: Object.freeze(LINUX_ARCHITECTURES.map(linuxUpdateManifestName)),
})
const UPDATE_MANIFEST_NAMES = Object.freeze(Object.values(UPDATE_MANIFESTS).flat())

// LaunchServices reads the product version from Info.plist. Older clients
// compare the feed with os.release(), so publish the matching Darwin version.
function macosMinimumVersions(version) {
  if (Number.parseInt(version, 10) >= 1) return { product: '13.4', darwin: '22.5.0' }
  return { product: '13.0', darwin: version === '0.2.28' ? '22.0.0' : undefined }
}

class ReleaseValidationError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReleaseValidationError'
    this.code = code
  }
}

function validationError(code, message) {
  return new ReleaseValidationError(code, message)
}

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

// The URL parser drops some control characters before it resolves anything, so
// a check on the raw text and the address fetch() finally requests can
// disagree. Refuse them outright: every later check must see exactly what the
// request will use.
const URL_CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/

// files[].url is resolved against this placeholder directory before anything is
// requested. A relative reference that lands on another origin or above this
// directory does the same against the real update directory, whatever its depth.
const ARTIFACT_PATH_PROBE_BASE = new URL('https://updates.invalid/feed/')

function normalizeUpdateBaseUrl(rawUrl, { allowLocalHttp = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw validationError('UPDATE_URL_MISSING', '更新地址不能为空')
  }

  if (URL_CONTROL_CHARACTERS.test(rawUrl.trim())) {
    throw validationError('UPDATE_URL_INVALID', '更新地址不能包含控制字符')
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw validationError('UPDATE_URL_INVALID', '更新地址不是有效 URL')
  }

  const loopback = isLoopback(parsed.hostname)
  const localHttp = allowLocalHttp && parsed.protocol === 'http:' && loopback
  if (loopback && !localHttp) {
    throw validationError('UPDATE_URL_LOOPBACK', '正式更新地址不得使用 loopback 主机')
  }
  if (parsed.protocol !== 'https:' && !localHttp) {
    throw validationError(
      'UPDATE_URL_INSECURE',
      '正式更新地址必须使用 HTTPS；仅开发测试允许 loopback HTTP',
    )
  }
  if (parsed.username || parsed.password) {
    throw validationError('UPDATE_URL_CREDENTIALS', '更新地址不得内嵌用户名或密码')
  }
  if (parsed.search || parsed.hash) {
    throw validationError('UPDATE_URL_SUFFIX', '更新地址不得包含查询参数或片段')
  }

  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

function safeRelativeArtifactPath(value, fieldName = 'files[].url') {
  if (typeof value !== 'string' || !value.trim()) {
    throw validationError('METADATA_FILE_MISSING', `${fieldName} 不能为空`)
  }
  const raw = value.trim()
  if (URL_CONTROL_CHARACTERS.test(raw)) {
    throw validationError('METADATA_FILE_UNSAFE', `${fieldName} 不能包含控制字符`)
  }
  if (raw.includes('\\') || raw.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(raw)) {
    throw validationError('METADATA_FILE_UNSAFE', `${fieldName} 必须是更新目录内的相对路径`)
  }

  let decoded
  try {
    const rawPath = decodeURIComponent(raw.split(/[?#]/, 1)[0])
    if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) {
      throw validationError('METADATA_FILE_TRAVERSAL', `${fieldName} 包含不安全的路径段`)
    }
    const artifactUrl = new URL(raw, ARTIFACT_PATH_PROBE_BASE)
    if (artifactUrl.origin !== ARTIFACT_PATH_PROBE_BASE.origin
      || !artifactUrl.pathname.startsWith(ARTIFACT_PATH_PROBE_BASE.pathname)) {
      throw validationError('METADATA_FILE_UNSAFE', `${fieldName} 必须是更新目录内的相对路径`)
    }
    if (artifactUrl.search || artifactUrl.hash) {
      throw validationError('METADATA_FILE_SUFFIX', `${fieldName} 不得包含查询参数或片段`)
    }
    decoded = decodeURIComponent(artifactUrl.pathname.slice(ARTIFACT_PATH_PROBE_BASE.pathname.length))
  } catch (error) {
    if (error instanceof ReleaseValidationError) throw error
    throw validationError('METADATA_FILE_INVALID', `${fieldName} 包含无效的 URL 编码`)
  }

  const segments = decoded.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw validationError('METADATA_FILE_TRAVERSAL', `${fieldName} 包含不安全的路径段`)
  }
  if (decoded.includes('\\') || /[<>:"|?*\u0000-\u001F]/.test(decoded)) {
    throw validationError('METADATA_FILE_UNSAFE', `${fieldName} 解码后包含 Windows 不允许的文件名字符`)
  }
  return decoded
}

function assertBlockmap(buffer, label, code) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
    throw validationError(code, `${label} 不是有效的 gzip blockmap`)
  }
  let parsed
  try {
    const unpacked = gunzipSync(buffer, { maxOutputLength: MAX_BLOCKMAP_DECOMPRESSED_BYTES })
    parsed = JSON.parse(unpacked.toString('utf8'))
  } catch {
    throw validationError(code, `${label} 无法安全解压或解析`)
  }
  const valid = parsed
    && typeof parsed === 'object'
    && !Array.isArray(parsed)
    && parsed.version === '2'
    && Array.isArray(parsed.files)
    && parsed.files.length > 0
    && parsed.files.every((file) => (
      file
      && typeof file === 'object'
      && !Array.isArray(file)
      && typeof file.name === 'string'
      && file.name.length > 0
      && Number.isSafeInteger(file.offset)
      && file.offset >= 0
      && Array.isArray(file.sizes)
      && file.sizes.length > 0
      && file.sizes.every((size) => Number.isSafeInteger(size) && size > 0)
      && Array.isArray(file.checksums)
      && file.checksums.length === file.sizes.length
      && file.checksums.every((checksum) => (
        typeof checksum === 'string'
        && /^[A-Za-z0-9+/]+={0,2}$/.test(checksum)
      ))
    ))
  if (!valid) throw validationError(code, `${label} 的结构无效`)
}

function parseReleaseVersion(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (!match) return null
  const numbers = match.slice(1, 4).map(Number)
  if (numbers.some((part) => !Number.isSafeInteger(part))) return null
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : null
  if (prerelease?.some((part) => typeof part === 'number' && !Number.isSafeInteger(part))) return null
  return { numbers, prerelease }
}

/** Compare the public release version without treating build metadata as precedence. */
function compareReleaseVersions(left, right) {
  const leftParsed = parseReleaseVersion(left)
  const rightParsed = parseReleaseVersion(right)
  if (!leftParsed || !rightParsed) {
    throw validationError('RELEASE_VERSION_INVALID', '发布版本号无效，无法比较')
  }
  for (let index = 0; index < leftParsed.numbers.length; index += 1) {
    if (leftParsed.numbers[index] !== rightParsed.numbers[index]) {
      return leftParsed.numbers[index] < rightParsed.numbers[index] ? -1 : 1
    }
  }
  const leftPre = leftParsed.prerelease
  const rightPre = rightParsed.prerelease
  if (!leftPre && !rightPre) return 0
  if (!leftPre) return 1
  if (!rightPre) return -1
  const length = Math.max(leftPre.length, rightPre.length)
  for (let index = 0; index < length; index += 1) {
    if (index >= leftPre.length) return -1
    if (index >= rightPre.length) return 1
    const leftPart = leftPre[index]
    const rightPart = rightPre[index]
    if (leftPart === rightPart) continue
    if (typeof leftPart === 'number' && typeof rightPart === 'number') {
      return leftPart < rightPart ? -1 : 1
    }
    if (typeof leftPart === 'number') return -1
    if (typeof rightPart === 'number') return 1
    return leftPart < rightPart ? -1 : 1
  }
  return 0
}

/**
 * Resolve the feed that gets embedded into a package at build time.
 *
 * The updater URL is part of app-update.yml, so changing this at runtime would
 * strand already-installed clients or silently move them between buckets.
 * Versions before 0.1.3 stay on the legacy bucket; 0.1.3 and newer use the
 * new R2 route. Explicit XINGMANG_UPDATE_URL overrides this resolver.
 */
function resolveUpdateUrlForVersion(version, site = 'xm') {
  const comparison = compareReleaseVersions(version, UPDATE_MIGRATION_VERSION)
  if (site === 'api') return API_SITE_UPDATE_URL
  if (site !== 'xm') throw validationError('PACKAGE_SITE_INVALID', `不认识的站：${site}`)
  return comparison >= 0 ? NEW_UPDATE_URL : LEGACY_UPDATE_URL
}

/**
 * 这一包是哪个站的（yoyo 2026-12-03 选「两包」）：XINGMANG_PACKAGE_SITE 只认精确的 xm 或 api，
 * 不写算 xm，也就是星芒站那套，跟加这个开关以前打出来的包一样。拼错了不能悄悄当成星芒站：
 * 历史站那套被打成星芒站的包，客户装上就默认星芒账号、读星芒站的更新目录。
 */
function resolvePackageSite(env = process.env) {
  const raw = env.XINGMANG_PACKAGE_SITE
  if (raw === undefined || raw === '' || raw === 'xm') return 'xm'
  if (raw === 'api') return 'api'
  throw validationError('PACKAGE_SITE_INVALID', 'XINGMANG_PACKAGE_SITE 只接受精确的 xm 或 api')
}

/**
 * 显式给的更新地址（XINGMANG_UPDATE_URL）不能是另一个站的标准目录：历史站那套写进星芒站的目录，
 * 两套同名的安装文件就落进同一份清单；星芒站那套写进历史站的目录也一样。本机测试用的假目录不受限。
 */
function assertUpdateUrlMatchesPackageSite(updateUrl, site) {
  const otherSiteFeeds = site === 'api' ? [NEW_UPDATE_URL, LEGACY_UPDATE_URL] : [API_SITE_UPDATE_URL]
  if (otherSiteFeeds.includes(updateUrl)) {
    throw validationError(
      'PACKAGE_SITE_UPDATE_URL_MISMATCH',
      site === 'api'
        ? `历史站的包不能用星芒站的更新目录：${updateUrl}`
        : `星芒站的包不能用历史站的更新目录：${updateUrl}；打历史站的包请设 XINGMANG_PACKAGE_SITE=api`,
    )
  }
}

/**
 * 打包时写进 app-update.yml 的更新地址：显式给的 XINGMANG_UPDATE_URL 优先，没给按版本和站推出来。
 * electron-builder.config.cjs 和 Mac 的出包脚本都从这里取，出包后的核对拿同一个值去比。
 */
function resolvePackageUpdateUrl(env, version, { allowLocalHttp = false } = {}) {
  const site = resolvePackageSite(env)
  const updateUrl = normalizeUpdateBaseUrl(
    env.XINGMANG_UPDATE_URL?.trim() || resolveUpdateUrlForVersion(version, site),
    { allowLocalHttp },
  )
  assertUpdateUrlMatchesPackageSite(updateUrl, site)
  return updateUrl
}

function assertRemoteReleaseIsOlder(remoteVersion, localVersion) {
  const comparison = compareReleaseVersions(remoteVersion, localVersion)
  if (comparison >= 0) {
    throw validationError(
      comparison === 0 ? 'REMOTE_VERSION_ALREADY_PUBLISHED' : 'REMOTE_VERSION_NEWER_THAN_LOCAL',
      comparison === 0
        ? `远端已经发布 v${remoteVersion}，不能覆盖同版本；请先提升 package.json 版本`
        : `远端已经发布更高版本 v${remoteVersion}，当前本地版本 v${localVersion} 不能回退发布`,
    )
  }
}

function validSha512(value, fieldName) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value)) {
    throw validationError('METADATA_SHA512_INVALID', `${fieldName} 不是有效的 SHA-512 Base64 摘要`)
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length !== 64 || decoded.toString('base64') !== value) {
    throw validationError('METADATA_SHA512_INVALID', `${fieldName} 不是有效的 SHA-512 Base64 摘要`)
  }
  return value
}

function parseLatestMetadata(text, metadataFile = 'latest.yml') {
  const label = UPDATE_MANIFEST_NAMES.includes(metadataFile) ? metadataFile : 'latest.yml'
  if (typeof text !== 'string' || !text.trim()) {
    throw validationError('METADATA_EMPTY', `${label} 为空`)
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_METADATA_BYTES) {
    throw validationError('METADATA_TOO_LARGE', `${label} 超过 1 MiB 限制`)
  }
  const prefix = text.trimStart().slice(0, 256).toLowerCase()
  if (prefix.startsWith('<!doctype html') || prefix.startsWith('<html') || prefix.includes('<head>')) {
    throw validationError(
      'METADATA_IS_HTML',
      `${label} 返回了 HTML 页面；请把更新目录配置为静态文件源，不能回退到官网 SPA`,
    )
  }

  // yaml 到用时才加载：publish-release 占 tag 的作业不装任何依赖，也要用这个模块里的版本
  // 比较和更新地址。放在 try 外面，缺依赖时报的是缺依赖，不是「清单不是 YAML」。
  const YAML = require('yaml')
  let value
  try {
    value = YAML.parse(text, { maxAliasCount: 0, uniqueKeys: true })
  } catch {
    throw validationError('METADATA_YAML_INVALID', `${label} 不是有效且唯一键的 YAML`)
  }
  return validateLatestMetadata(value, label)
}

function validateLatestMetadata(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('METADATA_SHAPE_INVALID', `${label} 顶层必须是对象`)
  }
  if (typeof value.version !== 'string'
    || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value.version)) {
    throw validationError('METADATA_VERSION_INVALID', `${label}.version 必须是有效版本号`)
  }
  if (!Array.isArray(value.files) || value.files.length === 0) {
    throw validationError('METADATA_FILES_INVALID', `${label}.files 必须包含至少一个更新文件`)
  }

  const seen = new Set()
  const files = value.files.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw validationError('METADATA_FILE_INVALID', `${label}.files[${index}] 必须是对象`)
    }
    const relativePath = safeRelativeArtifactPath(entry.url, `files[${index}].url`)
    if (seen.has(relativePath.toLowerCase())) {
      throw validationError('METADATA_FILE_DUPLICATE', `${label}.files 包含重复文件：${relativePath}`)
    }
    seen.add(relativePath.toLowerCase())
    const size = entry.size === undefined ? null : Number(entry.size)
    if (size !== null && (!Number.isSafeInteger(size) || size <= 0)) {
      throw validationError('METADATA_SIZE_INVALID', `files[${index}].size 必须是正整数`)
    }
    return {
      relativePath,
      rawUrl: entry.url,
      encodedPath: entry.url.trim(),
      sha512: validSha512(entry.sha512, `files[${index}].sha512`),
      size,
    }
  })

  const primaryPath = safeRelativeArtifactPath(value.path, 'path')
  const primary = files.find((entry) => entry.relativePath.toLowerCase() === primaryPath.toLowerCase())
  if (!primary) {
    throw validationError('METADATA_PRIMARY_MISSING', `${label}.path 必须对应 files 中的文件`)
  }
  const primarySha512 = validSha512(value.sha512, 'sha512')
  if (primary.sha512 !== primarySha512) {
    throw validationError('METADATA_PRIMARY_HASH_MISMATCH', `${label}.sha512 与主更新文件摘要不一致`)
  }

  return {
    version: value.version,
    ...(Object.hasOwn(value, 'xingmangDeveloperIdSha1') ? { xingmangDeveloperIdSha1: value.xingmangDeveloperIdSha1 } : {}),
    ...(Object.hasOwn(value, 'xingmangDeveloperIdDmgs') ? { xingmangDeveloperIdDmgs: value.xingmangDeveloperIdDmgs } : {}),
    rawPrimaryPath: value.path,
    primaryPath,
    files,
  }
}

function assertMacosUpdateArchitectureInventory(metadata) {
  const names = macosManifestNames(metadata)
  const expectedPaths = []
  for (const architecture of MACOS_ARCHITECTURES) {
    const expectedPath = names(metadata.version, architecture).zip
    expectedPaths.push(expectedPath)
    if (!metadata.files.some((file) => file.relativePath === expectedPath)) {
      throw validationError(
        'MACOS_UPDATE_ARCHITECTURE_INCOMPLETE',
        `latest-mac.yml 缺少 ${architecture} 架构更新文件：${expectedPath}`,
      )
    }
  }
  const expected = new Set(expectedPaths)
  if (!expected.has(metadata.primaryPath)) {
    throw validationError(
      'MACOS_UPDATE_PRIMARY_INVALID',
      'latest-mac.yml 主更新文件必须是当前版本的 arm64 或 x64 ZIP',
    )
  }
  const zipPaths = metadata.files
    .map((file) => file.relativePath)
    .filter((filePath) => filePath.toLowerCase().endsWith('.zip'))
  if (zipPaths.length !== expected.size || zipPaths.some((filePath) => !expected.has(filePath))) {
    throw validationError(
      'MACOS_UPDATE_ZIP_INVENTORY_INVALID',
      'latest-mac.yml 必须且只能包含当前版本的 arm64 与 x64 ZIP 更新文件',
    )
  }
}

// 一份 Linux 清单只能列它自己那个架构、这个版本的一个 deb：x64 机器装 arm64 的包
// dpkg 直接拒绝，而 electron-updater 不看架构，清单给什么就下什么。
function assertLinuxUpdateArchitectureInventory(metadata, metadataFile) {
  const arch = linuxManifestArchitecture(metadataFile)
  if (!arch) throw validationError('VERIFY_PLATFORM_INVALID', `不认识的 Linux 更新清单：${metadataFile}`)
  const expectedPath = debFileName(metadata.version, arch)
  if (metadata.files.length !== 1
    || metadata.files[0].relativePath !== expectedPath
    || metadata.primaryPath !== expectedPath) {
    throw validationError(
      'LINUX_UPDATE_INVENTORY_INVALID',
      `${metadataFile} 必须且只能列出当前版本的 ${arch} 安装包 ${expectedPath}`,
    )
  }
  if (metadata.files[0].size === null) {
    throw validationError('LINUX_UPDATE_SIZE_MISSING', `${metadataFile} 没有写 ${expectedPath} 的大小`)
  }
}

function assertUpdateManifestInventory(metadata, metadataFile, baseUrl) {
  if (metadataFile === 'latest-mac.yml') {
    if (new URL(baseUrl).pathname.endsWith('/developer-id/') !== Object.hasOwn(metadata, 'xingmangDeveloperIdSha1')) {
      throw validationError('MACOS_UPDATE_CHANNEL_MISMATCH', 'Mac 更新清单与当前签名线路不符')
    }
    assertMacosUpdateArchitectureInventory(metadata)
  }
  if (UPDATE_MANIFESTS.linux.includes(metadataFile)) assertLinuxUpdateArchitectureInventory(metadata, metadataFile)
}

// 两站可能停在不同年代的版本。旧 Mac 还有单架构清单和改用芯片名之前的 ZIP，
// 这里核对平台，不把当前出包要求倒推到旧清单上。
function assertReleaseManifestPlatform(metadata, name) {
  const { version, primaryPath, files } = metadata
  if (UPDATE_MANIFESTS.linux.includes(name)) return assertLinuxUpdateArchitectureInventory(metadata, name)
  if (name === 'latest.yml' && files.length === 1 && primaryPath === `XingMang-AI-Manager-${version}-Setup.exe`) return
  if (name === 'latest-mac.yml' && primaryPath.endsWith('.zip')) {
    const allowed = new Set()
    for (const arch of MACOS_ARCHITECTURES) {
      for (const { zip, dmg } of [releaseArtifactNames(version, arch), builderArtifactNames(version, arch)]) {
        allowed.add(zip)
        allowed.add(dmg)
      }
      allowed.add(`XingMang-AI-Manager-${version}-${arch}-mac.zip`)
    }
    if (files.every(file => allowed.has(file.relativePath))) return
  }
  throw validationError('METADATA_PLATFORM_INVALID', `${name} 与安装包的平台不符`)
}

async function sha512File(filePath) {
  const hash = createHash('sha512')
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk)
  return hash.digest('base64')
}

async function validateLocalRelease(directory, { expectedVersion = null } = {}) {
  const releaseDirectory = path.resolve(directory)
  const metadataPath = path.join(releaseDirectory, 'latest.yml')
  let text
  try {
    text = await fs.promises.readFile(metadataPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw validationError('LOCAL_METADATA_MISSING', `未找到 ${metadataPath}`)
    }
    throw error
  }
  const metadata = parseLatestMetadata(text)
  if (expectedVersion !== null && metadata.version !== expectedVersion) {
    throw validationError(
      'LOCAL_VERSION_MISMATCH',
      `latest.yml 版本 ${metadata.version} 与当前 package.json 版本 ${expectedVersion} 不一致`,
    )
  }

  for (const file of metadata.files) {
    const artifactPath = path.resolve(releaseDirectory, file.relativePath)
    const relative = path.relative(releaseDirectory, artifactPath)
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw validationError('LOCAL_ARTIFACT_TRAVERSAL', `更新文件超出 release 目录：${file.relativePath}`)
    }
    let stat
    try {
      stat = await fs.promises.stat(artifactPath)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        throw validationError('LOCAL_ARTIFACT_MISSING', `更新文件不存在：${file.relativePath}`)
      }
      throw error
    }
    if (!stat.isFile() || stat.size === 0) {
      throw validationError('LOCAL_ARTIFACT_EMPTY', `更新文件为空或不是文件：${file.relativePath}`)
    }
    if (file.size !== null && file.size !== stat.size) {
      throw validationError('LOCAL_ARTIFACT_SIZE_MISMATCH', `更新文件大小不匹配：${file.relativePath}`)
    }
    const versionInName = /(?:^|[-_])v?(\d+\.\d+\.\d+)(?:[-_.]|$)/.exec(path.basename(file.relativePath))?.[1]
    // The pattern only captures x.y.z, so a prerelease like 1.2.4-beta.1 needs
    // the filename to carry the full metadata version to pass.
    if (
      versionInName
      && versionInName !== metadata.version
      && !(metadata.version.startsWith(`${versionInName}-`)
        && path.basename(file.relativePath).includes(metadata.version))
    ) {
      throw validationError(
        'LOCAL_ARTIFACT_VERSION_MISMATCH',
        `更新文件 ${file.relativePath} 的版本 ${versionInName} 与 latest.yml ${metadata.version} 不一致`,
      )
    }
    if (await sha512File(artifactPath) !== file.sha512) {
      throw validationError('LOCAL_ARTIFACT_HASH_MISMATCH', `更新文件 SHA-512 不匹配：${file.relativePath}`)
    }
  }

  const blockmapPath = path.join(releaseDirectory, `${metadata.primaryPath}.blockmap`)
  const blockmap = await fs.promises.stat(blockmapPath).catch(() => null)
  if (!blockmap?.isFile() || blockmap.size === 0) {
    throw validationError('LOCAL_BLOCKMAP_MISSING', `缺少主安装程序 blockmap：${metadata.primaryPath}.blockmap`)
  }
  if (blockmap.size > MAX_BLOCKMAP_BYTES) {
    throw validationError('LOCAL_BLOCKMAP_TOO_LARGE', `主安装程序 blockmap 超过 ${MAX_BLOCKMAP_BYTES} 字节上限`)
  }
  assertBlockmap(
    await fs.promises.readFile(blockmapPath),
    `主安装程序 blockmap ${metadata.primaryPath}.blockmap`,
    'LOCAL_BLOCKMAP_INVALID',
  )

  return { releaseDirectory, metadata, metadataPath, blockmapPath }
}

// 本地出包目录里的 Linux 清单要和旁边那个 deb 对得上：发布时清单与 deb 一起上传，
// 清单里的大小或 SHA-512 一旦和 deb 不符，客户端下完就校验失败，一个也装不上。
async function validateLocalLinuxRelease(directory, { arch, expectedVersion = null } = {}) {
  const metadataFile = linuxUpdateManifestName(arch)
  const releaseDirectory = path.resolve(directory)
  const metadataPath = path.join(releaseDirectory, metadataFile)
  let text
  try {
    text = await fs.promises.readFile(metadataPath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw validationError('LOCAL_METADATA_MISSING', `未找到 ${metadataPath}`)
    }
    throw error
  }
  const metadata = parseLatestMetadata(text, metadataFile)
  if (expectedVersion !== null && metadata.version !== expectedVersion) {
    throw validationError(
      'LOCAL_VERSION_MISMATCH',
      `${metadataFile} 版本 ${metadata.version} 与当前 package.json 版本 ${expectedVersion} 不一致`,
    )
  }
  assertLinuxUpdateArchitectureInventory(metadata, metadataFile)
  const [deb] = metadata.files
  const debPath = path.join(releaseDirectory, deb.relativePath)
  let stat
  try {
    stat = await fs.promises.lstat(debPath)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw validationError('LOCAL_ARTIFACT_MISSING', `更新文件不存在：${deb.relativePath}`)
    }
    throw error
  }
  if (!stat.isFile() || stat.size === 0) {
    throw validationError('LOCAL_ARTIFACT_EMPTY', `更新文件为空或不是普通文件：${deb.relativePath}`)
  }
  if (deb.size !== stat.size) {
    throw validationError('LOCAL_ARTIFACT_SIZE_MISMATCH', `更新文件大小不匹配：${deb.relativePath}`)
  }
  if (await sha512File(debPath) !== deb.sha512) {
    throw validationError('LOCAL_ARTIFACT_HASH_MISMATCH', `更新文件 SHA-512 不匹配：${deb.relativePath}`)
  }
  return { releaseDirectory, metadata, metadataPath, debPath }
}

async function cancelResponseBody(response) {
  try {
    await response.body?.cancel()
  } catch {
    // The connection may already be closed by the remote server.
  }
}

function declaredResponseSize(response, label) {
  const raw = response.headers.get('content-length')
  if (raw === null) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw validationError('REMOTE_CONTENT_LENGTH_INVALID', `${label} 的 Content-Length 无效`)
  }
  const size = Number(trimmed)
  if (!Number.isSafeInteger(size)) {
    throw validationError('REMOTE_CONTENT_LENGTH_INVALID', `${label} 的 Content-Length 超出安全整数范围`)
  }
  return size
}

async function readBoundedResponse(response, {
  label,
  absoluteLimit,
  expectedSize = null,
  collect = false,
  hashAlgorithm = null,
  tooLargeCode = 'REMOTE_BODY_TOO_LARGE',
  sizeMismatchCode = 'REMOTE_BODY_SIZE_MISMATCH',
  emptyCode = null,
}) {
  const failBeforeRead = async (code, message) => {
    await cancelResponseBody(response)
    throw validationError(code, message)
  }
  const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  if (contentEncoding && contentEncoding !== 'identity') {
    await failBeforeRead(
      'REMOTE_CONTENT_ENCODING_UNSUPPORTED',
      `${label} 未遵守 Accept-Encoding: identity（实际为 ${contentEncoding}）`,
    )
  }
  if (expectedSize !== null && expectedSize > absoluteLimit) {
    await failBeforeRead(tooLargeCode, `${label} 的声明大小超过允许上限`)
  }

  let declaredSize
  try {
    declaredSize = declaredResponseSize(response, label)
  } catch (error) {
    await cancelResponseBody(response)
    throw error
  }
  if (declaredSize !== null && declaredSize > absoluteLimit) {
    await failBeforeRead(tooLargeCode, `${label} 的 Content-Length 超过允许上限`)
  }
  if (expectedSize !== null && declaredSize !== null && declaredSize !== expectedSize) {
    await failBeforeRead(sizeMismatchCode, `${label} 的 Content-Length 与声明大小不一致`)
  }
  if (emptyCode && declaredSize === 0) {
    await failBeforeRead(emptyCode, `${label} 为空`)
  }
  if (!response.body) {
    throw validationError('REMOTE_BODY_MISSING', `${label} 响应没有正文`)
  }

  const reader = response.body.getReader()
  const chunks = collect ? [] : null
  const hash = hashAlgorithm ? createHash(hashAlgorithm) : null
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > absoluteLimit) {
        await reader.cancel()
        throw validationError(tooLargeCode, `${label} 正文超过允许上限`)
      }
      if (expectedSize !== null && total > expectedSize) {
        await reader.cancel()
        throw validationError(sizeMismatchCode, `${label} 正文超过声明大小`)
      }
      if (chunks) chunks.push(chunk)
      hash?.update(chunk)
    }
  } catch (error) {
    if (error instanceof ReleaseValidationError) throw error
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw validationError('REMOTE_TIMEOUT', `读取 ${label} 超时`)
    }
    throw validationError('REMOTE_BODY_READ_FAILED', `读取 ${label} 失败：${error?.message || 'unknown error'}`)
  } finally {
    reader.releaseLock()
  }

  if (expectedSize !== null && total !== expectedSize) {
    throw validationError(sizeMismatchCode, `${label} 正文大小与声明不一致`)
  }
  if (declaredSize !== null && total !== declaredSize) {
    throw validationError('REMOTE_CONTENT_LENGTH_MISMATCH', `${label} 正文大小与 Content-Length 不一致`)
  }
  if (emptyCode && total === 0) {
    throw validationError(emptyCode, `${label} 为空`)
  }
  return {
    buffer: chunks ? Buffer.concat(chunks, total) : null,
    digest: hash ? hash.digest('base64') : null,
    size: total,
  }
}

async function responseBuffer(response, byteLimit, label = '更新服务器响应') {
  const result = await readBoundedResponse(response, {
    label,
    absoluteLimit: byteLimit,
    collect: true,
  })
  return result.buffer
}

function assertUrlWithinUpdateBase(url, normalizedBaseUrl) {
  const target = new URL(url)
  const base = new URL(normalizedBaseUrl)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)
    || target.username || target.password || target.search || target.hash) {
    throw validationError('REMOTE_URL_OUTSIDE_BASE', '更新资源 URL 超出配置的更新目录')
  }
}

function assertSafeResponseUrl(response, requestedUrl, normalizedBaseUrl) {
  assertUrlWithinUpdateBase(requestedUrl, normalizedBaseUrl)
  let responseUrl
  try {
    responseUrl = new URL(response.url).href
  } catch {
    throw validationError('REMOTE_RESPONSE_URL_INVALID', '更新服务器返回了无效响应 URL')
  }
  if (responseUrl !== new URL(requestedUrl).href) {
    throw validationError('REMOTE_REDIRECT_FORBIDDEN', '更新服务器响应 URL 与请求地址不一致')
  }
}

// The directory check runs before fetch(), not only on the response: a target
// outside the update directory must cost no request at all, rather than one
// whose answer is thrown away afterwards.
async function fetchWithinUpdateBase(url, normalizedBaseUrl, options, timeoutMs) {
  assertUrlWithinUpdateBase(url, normalizedBaseUrl)
  try {
    const headers = new Headers(options.headers)
    headers.set('Accept-Encoding', 'identity')
    const response = await fetch(url, {
      ...options,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (REDIRECT_STATUS_CODES.has(response.status)) {
      await cancelResponseBody(response)
      throw validationError(
        'REMOTE_REDIRECT_FORBIDDEN',
        `更新服务器返回 HTTP ${response.status} 重定向；发布源验证不允许重定向`,
      )
    }
    return response
  } catch (error) {
    if (error instanceof ReleaseValidationError) throw error
    if (error?.name === 'TimeoutError') {
      throw validationError('REMOTE_TIMEOUT', '连接更新服务器超时')
    }
    throw validationError('REMOTE_UNREACHABLE', `无法连接更新服务器：${error?.message || 'unknown error'}`)
  }
}

// 逐个下载清单引用的安装包，核对大小与 SHA-512，再按平台要求核 blockmap。清单本身
// 从哪里读来不归它管：发布后复核读的是根目录那份，回滚读的是 manifests/<版本>/ 下
// 的备份，两边核对安装包的口径必须一模一样。
async function verifyRemoteArtifacts({ normalizedBaseUrl, metadata, metadataFile, requireBlockmap, timeoutMs }) {
  for (const file of metadata.files) {
    if (file.size !== null && file.size > MAX_ARTIFACT_BYTES) {
      throw validationError(
        'REMOTE_ARTIFACT_TOO_LARGE',
        `${file.relativePath} 的声明大小超过安装包允许上限`,
      )
    }
    const assetUrl = new URL(file.encodedPath, normalizedBaseUrl).href
    const response = await fetchWithinUpdateBase(assetUrl, normalizedBaseUrl, {}, timeoutMs)
    assertSafeResponseUrl(response, assetUrl, normalizedBaseUrl)
    if (!response.ok) {
      await cancelResponseBody(response)
      throw validationError('REMOTE_ARTIFACT_STATUS', `${file.relativePath} 返回 HTTP ${response.status}`)
    }
    const artifact = await readBoundedResponse(response, {
      label: file.relativePath,
      absoluteLimit: MAX_ARTIFACT_BYTES,
      expectedSize: file.size,
      hashAlgorithm: 'sha512',
      tooLargeCode: 'REMOTE_ARTIFACT_TOO_LARGE',
      sizeMismatchCode: 'REMOTE_ARTIFACT_SIZE_MISMATCH',
    })
    if (artifact.digest !== file.sha512) {
      throw validationError('REMOTE_ARTIFACT_HASH_MISMATCH', `${file.relativePath} 远端 SHA-512 不匹配`)
    }
  }

  if (requireBlockmap) {
    const primary = metadata.files.find((file) => (
      file.relativePath.toLowerCase() === metadata.primaryPath.toLowerCase()
    ))
    if (!primary) throw validationError('METADATA_PRIMARY_MISSING', `${metadataFile} 主更新文件缺失`)
    const blockmapFiles = requireBlockmap === 'all-zips'
      ? metadata.files.filter((file) => file.relativePath.toLowerCase().endsWith('.zip'))
      : [primary]
    for (const file of blockmapFiles) {
      const blockmapPath = `${file.relativePath}.blockmap`
      const blockmapUrl = new URL(`${file.encodedPath}.blockmap`, normalizedBaseUrl).href
      const blockmapResponse = await fetchWithinUpdateBase(blockmapUrl, normalizedBaseUrl, {}, timeoutMs)
      assertSafeResponseUrl(blockmapResponse, blockmapUrl, normalizedBaseUrl)
      if (!blockmapResponse.ok) {
        await cancelResponseBody(blockmapResponse)
        throw validationError('REMOTE_BLOCKMAP_STATUS', `${blockmapPath} 返回 HTTP ${blockmapResponse.status}`)
      }
      const blockmapContentType = blockmapResponse.headers.get('content-type')?.toLowerCase() || ''
      if (blockmapContentType.includes('text/html')) {
        await cancelResponseBody(blockmapResponse)
        throw validationError('REMOTE_BLOCKMAP_INVALID', `${blockmapPath} 返回了 HTML 页面`)
      }
      const blockmap = await readBoundedResponse(blockmapResponse, {
        label: blockmapPath,
        absoluteLimit: MAX_BLOCKMAP_BYTES,
        collect: true,
        tooLargeCode: 'REMOTE_BLOCKMAP_TOO_LARGE',
        emptyCode: 'REMOTE_BLOCKMAP_EMPTY',
      })
      assertBlockmap(blockmap.buffer, `ZIP blockmap ${blockmapPath}`, 'REMOTE_BLOCKMAP_INVALID')
    }
  }
}

async function verifyRemoteChannel({
  normalizedBaseUrl,
  metadataFile,
  allowMissing = false,
  verifyAssets = true,
  requireBlockmap = false,
  timeoutMs = 30_000,
}) {
  const metadataUrl = new URL(metadataFile, normalizedBaseUrl).href
  const metadataResponse = await fetchWithinUpdateBase(metadataUrl, normalizedBaseUrl, {
    headers: { Accept: 'application/yaml, text/yaml, text/plain;q=0.9, */*;q=0.1' },
  }, timeoutMs)
  assertSafeResponseUrl(metadataResponse, metadataUrl, normalizedBaseUrl)
  if (metadataResponse.status === 404 && allowMissing) {
    await cancelResponseBody(metadataResponse)
    return { missing: true, metadata: null }
  }
  if (!metadataResponse.ok) {
    await cancelResponseBody(metadataResponse)
    throw validationError('REMOTE_METADATA_STATUS', `${metadataFile} 返回 HTTP ${metadataResponse.status}`)
  }
  const contentType = metadataResponse.headers.get('content-type')?.toLowerCase() || ''
  if (contentType.includes('text/html')) {
    await cancelResponseBody(metadataResponse)
    throw validationError(
      'REMOTE_METADATA_HTML',
      `${metadataFile} 返回了 text/html；更新路径仍被官网 SPA 接管`,
    )
  }
  const metadataText = (await responseBuffer(
    metadataResponse,
    MAX_METADATA_BYTES,
    metadataFile,
  )).toString('utf8')
  const metadata = parseLatestMetadata(metadataText, metadataFile)
  assertUpdateManifestInventory(metadata, metadataFile, normalizedBaseUrl)

  if (verifyAssets) {
    await verifyRemoteArtifacts({ normalizedBaseUrl, metadata, metadataFile, requireBlockmap, timeoutMs })
  }

  return { missing: false, metadata }
}

// 回滚用：清单是本地文件（从 manifests/<版本>/ 取回的备份，也正是随后要写回根目录的
// 那几个字节），安装包在线上。任何一个安装包的大小、SHA-512 或 blockmap 不对都抛错，
// 调用方据此在改动线上任何东西之前停下（#494）。
async function verifyManifestArtifacts({
  baseUrl,
  metadataText,
  metadataFile,
  allowLocalHttp = false,
  timeoutMs = 30_000,
}) {
  if (!UPDATE_MANIFEST_NAMES.includes(metadataFile)) {
    throw validationError('VERIFY_PLATFORM_INVALID', `不认识的更新清单：${metadataFile}`)
  }
  const normalizedBaseUrl = normalizeUpdateBaseUrl(baseUrl, { allowLocalHttp })
  const metadata = parseLatestMetadata(metadataText, metadataFile)
  assertUpdateManifestInventory(metadata, metadataFile, normalizedBaseUrl)
  await verifyRemoteArtifacts({
    normalizedBaseUrl,
    metadata,
    metadataFile,
    requireBlockmap: manifestBlockmapPolicy(metadataFile),
    timeoutMs,
  })
  return metadata
}

// Windows 的安装程序旁边有一个 .blockmap；Mac 每个 ZIP 各有一个；deb 根本没有
// （electron-builder 的 FpmTarget 只写 sha512 与大小），差分下载在 Linux 上不存在。
function manifestBlockmapPolicy(metadataFile) {
  if (metadataFile === 'latest.yml') return true
  if (metadataFile === 'latest-mac.yml') return 'all-zips'
  return false
}

async function verifyRemoteFeed({
  baseUrl,
  allowLocalHttp = false,
  allowMissing = false,
  verifyAssets = true,
  timeoutMs = 30_000,
  platform = 'all',
}) {
  // 发布后用 linux 一次核两个架构。回退可能只切了一份清单，只复核实际切换的架构。
  // 「all」仍只指 Windows 与 macOS，Linux 还没对外发时不能因为它 404 而报红。
  const linuxArchitectures = LINUX_ARCHITECTURES.filter((arch) => platform === 'linux' || platform === `linux-${arch}`)
  if (!linuxArchitectures.length && !['all', 'windows', 'macos'].includes(platform)) {
    throw validationError('VERIFY_PLATFORM_INVALID', `不支持的更新通道：${platform}`)
  }
  const normalizedBaseUrl = normalizeUpdateBaseUrl(baseUrl, { allowLocalHttp })
  if (linuxArchitectures.length) {
    const linux = {}
    for (const arch of linuxArchitectures) {
      linux[arch] = await verifyRemoteChannel({
        normalizedBaseUrl,
        metadataFile: linuxUpdateManifestName(arch),
        allowMissing,
        verifyAssets,
        requireBlockmap: false,
        timeoutMs,
      })
    }
    return {
      baseUrl: normalizedBaseUrl,
      skipped: true,
      missing: true,
      metadata: null,
      mac: { skipped: true, missing: true, metadata: null },
      linux,
    }
  }
  const windows = platform === 'macos'
    ? { skipped: true, missing: true, metadata: null }
    : await verifyRemoteChannel({
        normalizedBaseUrl,
        metadataFile: 'latest.yml',
        allowMissing,
        verifyAssets,
        requireBlockmap: true,
        timeoutMs,
      })
  const mac = platform === 'windows'
    ? { skipped: true, missing: true, metadata: null }
    : await verifyRemoteChannel({
        normalizedBaseUrl,
        metadataFile: 'latest-mac.yml',
        allowMissing,
        verifyAssets,
        requireBlockmap: 'all-zips',
        timeoutMs,
      })
  return { baseUrl: normalizedBaseUrl, ...windows, mac }
}

// 发布前置检查用：只读一份清单，不下载安装包。Linux 出包作业每个架构只关心自己
// 那一份，用不着把别的平台也读一遍。
async function readRemoteManifest({ baseUrl, metadataFile, allowLocalHttp = false, allowMissing = false, timeoutMs = 30_000 }) {
  if (!UPDATE_MANIFEST_NAMES.includes(metadataFile)) {
    throw validationError('VERIFY_PLATFORM_INVALID', `不认识的更新清单：${metadataFile}`)
  }
  const normalizedBaseUrl = normalizeUpdateBaseUrl(baseUrl, { allowLocalHttp })
  return verifyRemoteChannel({ normalizedBaseUrl, metadataFile, allowMissing, verifyAssets: false, timeoutMs })
}

function validateReleaseEnvironment(env = process.env, packageVersion = null) {
  // 发布前置检查读的远端清单必须是这一包要发去的那个目录：历史站那套比的是历史站目录里的版本。
  const site = resolvePackageSite(env)
  const defaultUrl = packageVersion
    ? resolveUpdateUrlForVersion(packageVersion, site)
    : site === 'api' ? API_SITE_UPDATE_URL : DEFAULT_UPDATE_URL
  const updateUrl = normalizeUpdateBaseUrl(env.XINGMANG_UPDATE_URL?.trim() || defaultUrl)
  assertUpdateUrlMatchesPackageSite(updateUrl, site)
  const releaseMode = env.XINGMANG_RELEASE === '1'
  // 产品决定(2026-09-05):Windows 对外发布暂时没有代码签名证书,固定走无签名
  // 模式。它与 XINGMANG_RELEASE 互斥(electron-builder.config.cjs 同样拒绝两者
  // 并存),但它仍然是一次面向付费客户、带自动更新的正式发布 —— 除了
  // Authenticode 签名主体比对之外,每一道发布门禁都必须照跑,「远端版本必须低于
  // 本地」尤其不能漏,否则可以把同版本或更旧的包推上更新源。
  const unsignedReleaseMode = env.XINGMANG_UNSIGNED_RELEASE === '1'
  const publicReleaseMode = releaseMode || unsignedReleaseMode
  const allowUnsigned = env.XINGMANG_ALLOW_UNSIGNED_RELEASE === '1'
  const certificate = env.WIN_CSC_LINK?.trim() || env.CSC_LINK?.trim() || null
  const expectedPublisher = env.XINGMANG_SIGNING_PUBLISHER?.trim() || null
  if (releaseMode && unsignedReleaseMode) {
    throw validationError(
      'UNSIGNED_RELEASE_MODE_CONFLICT',
      'XINGMANG_UNSIGNED_RELEASE=1 不能与 XINGMANG_RELEASE=1 同时启用',
    )
  }
  if (publicReleaseMode && allowUnsigned) {
    throw validationError(
      'UNSIGNED_RELEASE_OVERRIDE_FORBIDDEN',
      '正式发布不能使用未签名覆盖；仅允许在未设置 XINGMANG_RELEASE 与 XINGMANG_UNSIGNED_RELEASE 时进行本地调试构建',
    )
  }
  if (releaseMode && !certificate) {
    throw validationError(
      'SIGNING_CERTIFICATE_MISSING',
      '正式发布缺少 Windows 代码签名证书，请配置 WIN_CSC_LINK 或 CSC_LINK',
    )
  }
  if (releaseMode && !expectedPublisher) {
    throw validationError(
      'SIGNING_PUBLISHER_MISSING',
      '正式发布缺少固定签名发布者，请配置 XINGMANG_SIGNING_PUBLISHER',
    )
  }
  return {
    updateUrl,
    signing: {
      releaseMode,
      unsignedReleaseMode,
      publicReleaseMode,
      allowUnsigned,
      certificateConfigured: Boolean(certificate),
      expectedPublisher,
    },
  }
}

function resolveEmptyReleaseOutputDirectory(rootDirectory, version, configuredPath = '') {
  const root = path.resolve(rootDirectory)
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw validationError('RELEASE_VERSION_INVALID', '发布版本号无效，无法创建隔离输出目录')
  }
  const requested = typeof configuredPath === 'string' && configuredPath.trim()
    ? configuredPath.trim()
    : `release-${version}`
  const outputDirectory = path.resolve(root, requested)
  const relative = path.relative(root, outputDirectory)
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw validationError('RELEASE_OUTPUT_UNSAFE', '正式发布输出目录必须位于项目目录内且不能是项目根目录')
  }

  const realRoot = fs.realpathSync(root)
  let existingAncestor = outputDirectory
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor)
    if (parent === existingAncestor) break
    existingAncestor = parent
  }
  const realAncestor = fs.realpathSync(existingAncestor)
  const realRelative = path.relative(realRoot, realAncestor)
  if (path.isAbsolute(realRelative) || realRelative === '..' || realRelative.startsWith(`..${path.sep}`)) {
    throw validationError('RELEASE_OUTPUT_UNSAFE', '正式发布输出目录的父目录链接指向项目目录外')
  }

  let stats
  try {
    stats = fs.lstatSync(outputDirectory)
  } catch (error) {
    if (error?.code === 'ENOENT') return outputDirectory
    throw error
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw validationError('RELEASE_OUTPUT_UNSAFE', '正式发布输出路径必须是普通目录，不能是文件或链接')
  }
  const entries = fs.readdirSync(outputDirectory)
  if (entries.length > 0) {
    throw validationError(
      'RELEASE_OUTPUT_NOT_EMPTY',
      `正式发布输出目录不是空目录：${outputDirectory}；确认其中没有需要保留的产物后删除该目录，或指定新的空目录`,
    )
  }
  return outputDirectory
}

module.exports = {
  API_SITE_UPDATE_URL,
  DEFAULT_UPDATE_URL,
  LEGACY_UPDATE_URL,
  NEW_UPDATE_URL,
  UPDATE_MIGRATION_VERSION,
  MAX_ARTIFACT_BYTES,
  MAX_BLOCKMAP_BYTES,
  MAX_METADATA_BYTES,
  ReleaseValidationError,
  UPDATE_MANIFESTS,
  UPDATE_MANIFEST_NAMES,
  assertBlockmap,
  assertLinuxUpdateArchitectureInventory,
  assertMacosUpdateArchitectureInventory,
  assertReleaseManifestPlatform,
  assertRemoteReleaseIsOlder,
  compareReleaseVersions,
  macosMinimumVersions,
  normalizeUpdateBaseUrl,
  parseLatestMetadata,
  readRemoteManifest,
  safeRelativeArtifactPath,
  resolveEmptyReleaseOutputDirectory,
  resolvePackageSite,
  resolvePackageUpdateUrl,
  resolveUpdateUrlForVersion,
  sha512File,
  validateLatestMetadata,
  validateLocalLinuxRelease,
  validateLocalRelease,
  validateReleaseEnvironment,
  verifyManifestArtifacts,
  verifyRemoteFeed,
}
