// 只验证已取回的原件。读取器由调用方绑定到本次站点和对象版本，不能在这里补签或重新序列化清单。
const { createHash } = require('node:crypto')
const YAML = require('yaml')
const { ARCHITECTURES, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const { planPlatform, requirePlainVersion } = require('./rollback-release.cjs')
const { SIGNATURE_FIELD, SITE_SIGNATURE_FIELD, verifyManifestText } = require('./update-manifest-signature.cjs')
const {
  MAX_ARTIFACT_BYTES,
  MAX_BLOCKMAP_BYTES,
  MAX_METADATA_BYTES,
  UPDATE_MANIFEST_NAMES,
  UPDATE_MANIFESTS,
  assertBlockmap,
  assertLinuxUpdateArchitectureInventory,
  parseLatestMetadata,
} = require('./update-release-utils.cjs')

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function validateInventory(metadata, name, text) {
  const { version, files, rawPrimaryPath } = metadata
  const document = YAML.parse(text, { maxAliasCount: 0, uniqueKeys: true })
  // An already withdrawn client bypasses the signed rollout, but still runs
  // electron-updater's manifest check. A baked-in 0% would strand it on 1.0.
  if (Object.hasOwn(document, 'stagingPercentage')) {
    throw new Error(`${name} 清单不能另写放量比例，放量只允许写入签名状态`)
  }
  if (UPDATE_MANIFESTS.linux.includes(name)) {
    assertLinuxUpdateArchitectureInventory(metadata, name)
  } else {
    const expected = name === 'latest.yml'
      ? [`XingMang-AI-Manager-${version}-Setup.exe`]
      : ARCHITECTURES.map((arch) => releaseArtifactNames(version, arch).zip)
    if (files.length !== expected.length || !expected.every((url) => files.some((file) => file.rawUrl === url))) {
      throw new Error(`${name} 缺少规定架构的安装包或包含额外文件`)
    }
  }
  // 系统下限不在 Ed25519 载荷内。批准的具体阈值由上层按各版本的原文摘要核对，不能照抄新版到回退档案。
  if (name === 'latest-mac.yml' && (typeof document.minimumSystemVersion !== 'string'
    || !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(document.minimumSystemVersion))) {
    throw new Error('latest-mac.yml 缺少有效的三段式 Darwin 系统下限')
  }
  if (!files.some((file) => file.rawUrl === rawPrimaryPath)) {
    throw new Error(`${name} 的主文件地址与签名条目不一致`)
  }
  files.forEach((file, index) => {
    const item = document.files[index]
    if (file.rawUrl !== file.relativePath || !Number.isSafeInteger(item.size) || file.size > MAX_ARTIFACT_BYTES) {
      throw new Error(`${name} 的安装包地址或大小无效`)
    }
    // Buffer.from(..., 'base64') 会忽略非法字符；批次证明只接受签名工具生成的规范形式。
    for (const field of [SIGNATURE_FIELD, SITE_SIGNATURE_FIELD]) {
      const signature = item[field]
      if (typeof signature !== 'string' || Buffer.from(signature, 'base64').toString('base64') !== signature) {
        throw new Error(`${name} 中安装包的双签名缺失或格式错误`)
      }
    }
  })
  return name === 'latest-mac.yml' ? document.minimumSystemVersion : null
}

async function readBytes(readArtifact, path, maxBytes) {
  let bytes
  try {
    bytes = await readArtifact(path)
  } catch {
    throw new Error(`读取制品失败：${path}`)
  }
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes) {
    throw new Error(`制品内容缺失或大小超限：${path}`)
  }
  return bytes
}

async function verifyPackage(source, { site, name, version, encodedPath, verifyArtifact }, sha512) {
  // 回调不能改动桶里的原件，也不能调换已核对的安装包。独立副本不与小 Buffer 的分配池共享内存。
  const bytes = Buffer.alloc(source.length)
  bytes.set(source)
  if (sha512 && createHash('sha512').update(bytes).digest('base64') !== sha512) {
    throw new Error(`${encodedPath} 的安装包 SHA-512 不匹配`)
  }
  const request = Object.freeze({ site, name, encodedPath, bytes, version })
  const digest = sha256(bytes)
  let accepted
  try {
    accepted = await verifyArtifact(request)
  } catch {
    throw new Error(`${encodedPath} 的安装包签名校验失败`)
  }
  if (accepted !== true || sha256(bytes) !== digest) {
    throw new Error(`${encodedPath} 的安装包签名未通过或校验期间内容发生变化`)
  }

  return { encodedPath, size: bytes.length, sha256: digest }
}

async function verifyInstaller(file, { site, name, version, readArtifact, verifyArtifact }) {
  const { encodedPath, size, sha512 } = file
  const source = await readBytes(readArtifact, encodedPath, MAX_ARTIFACT_BYTES)
  if (source.length !== size) throw new Error(`${encodedPath} 的安装包大小不匹配`)
  const proof = await verifyPackage(source, { site, name, version, encodedPath, verifyArtifact }, sha512)
  let blockmap = null
  if (!UPDATE_MANIFESTS.linux.includes(name)) {
    const path = `${encodedPath}.blockmap`
    const map = await readBytes(readArtifact, path, MAX_BLOCKMAP_BYTES)
    assertBlockmap(map, path, 'BATCH_BLOCKMAP_INVALID')
    blockmap = { size: map.length, sha256: sha256(map) }
  }
  return { ...proof, sha512, blockmap }
}

async function verifyBatchManifest({ site, name, bytes, expected, live, pinnedKeys, readArtifact, verifyArtifact, recoveryFiles }) {
  if (!['xm', 'api'].includes(site) || !UPDATE_MANIFEST_NAMES.includes(name)
    || (site === 'api' && UPDATE_MANIFESTS.linux.includes(name))) {
    throw new Error('发布批次中的站点或清单名无效')
  }
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_METADATA_BYTES) {
    throw new Error(`${name} 的原始字节缺失或大小超限`)
  }
  if (typeof readArtifact !== 'function' || typeof verifyArtifact !== 'function'
    || !Array.isArray(pinnedKeys) || !pinnedKeys.length) {
    throw new Error('缺少制品读取器、签名校验器或可信公钥')
  }

  // Digest and parse the same snapshot before entering any asynchronous callback.
  const snapshot = Buffer.from(bytes)
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(snapshot)
  } catch {
    throw new Error(`${name} 的原文不是有效的 UTF-8`)
  }
  const metadata = parseLatestMetadata(text, name)
  const version = requirePlainVersion(metadata.version, '清单版本')
  if (version !== expected) throw new Error(`${name} 的清单版本与本批要求不一致`)
  // 仅获准回退的命中项传入 live。相等时原计划返回 skip，不能当成可写回的备份。
  if (live !== undefined && (typeof live !== 'string' || planPlatform(live, version) !== 'rollback')) {
    throw new Error(`${name} 的回退版本必须严格低于当前版本`)
  }
  const minimumSystemVersion = validateInventory(metadata, name, text)
  verifyManifestText(text, pinnedKeys, { name, site })
  const result = { version, sha256: sha256(snapshot), minimumSystemVersion, artifacts: [] }
  for (const file of metadata.files) {
    result.artifacts.push(await verifyInstaller(file, { site, name, version, readArtifact, verifyArtifact }))
  }
  // The manual recovery link uses a DMG, not either ZIP in latest-mac.yml.
  // Its independent digest must come from the approved build inventory.
  if (name === 'latest-mac.yml' && recoveryFiles) {
    for (const arch of ARCHITECTURES) {
      const { dmg } = releaseArtifactNames(version, arch)
      const pin = recoveryFiles[site + '/' + dmg]
      const content = await readBytes(readArtifact, dmg, MAX_ARTIFACT_BYTES)
      if (pin?.size !== content.length || pin.sha256 !== sha256(content)) {
        throw new Error(`${dmg} 的归档大小或摘要不符`)
      }
      result.artifacts.push(await verifyPackage(content, { site, name, version, encodedPath: dmg, verifyArtifact }))
    }
  }
  return result
}

module.exports = { verifyBatchManifest }
