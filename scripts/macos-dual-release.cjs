// The old and the notarized build share a version and public DMG names. Only
// the protected macOS build may label its verified output, before the signing
// job receives it. Never infer the channel from which files happened to arrive.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { createRequire } = require('node:module')
const { isDeepStrictEqual } = require('node:util')
const { gunzipSync } = require('node:zlib')
const YAML = require('yaml')
const { ARCHITECTURES, releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')
const { assertMacosReleaseManifest } = require('./merge-macos-free-artifacts.cjs')
const {
  assertBlockmap, MAX_ARTIFACT_BYTES, MAX_BLOCKMAP_BYTES, MAX_METADATA_BYTES, sha512File,
  parseLatestMetadata, resolveUpdateUrlForVersion, verifyManifestArtifacts,
} = require('./update-release-utils.cjs')

const manifest = 'latest-mac.yml'

function sizeOf(file, limit) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || !stat.size || stat.size > limit) {
    throw new Error('Mac 缺少有效的 ' + path.basename(file))
  }
  return stat.size
}

function readCandidate(directory, version, official) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error('缺少 Mac 产物目录')
  const file = path.join(directory, manifest)
  sizeOf(file, MAX_METADATA_BYTES)
  const doc = YAML.parse(fs.readFileSync(file, 'utf8'), { uniqueKeys: true, maxAliasCount: 0 })
  if (doc?.version !== version || Object.hasOwn(doc, 'xingmangDeveloperIdSha1') !== official) {
    throw new Error('Mac 清单的版本或签名线路不符')
  }
  assertMacosReleaseManifest(doc, { requireSignatures: false })
  return doc
}

async function dmgRecord(file) {
  const size = sizeOf(file, MAX_ARTIFACT_BYTES)
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return { size, sha256: hash.digest('hex') }
}

// A differential update copies the ranges this map says are unchanged. Taken
// from the other chip or the other line it still parses, and only customers
// would find out. So hash every block the way electron-builder wrote it.
function assertBlockmapDescribesZip(zip, map, name) {
  const { blake2b } = createRequire(require.resolve('app-builder-lib'))('@noble/hashes/blake2.js')
  const { files } = JSON.parse(gunzipSync(map, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8'))
  const [{ offset, sizes, checksums }] = files
  const total = sizes.reduce((sum, size) => sum + size, 0)
  const largest = sizes.reduce((max, size) => Math.max(max, size), 0)
  let matches = files.length === 1 && offset === 0 && largest <= 1024 * 1024 && total === fs.statSync(zip).size
  const block = Buffer.alloc(matches ? largest : 0)
  const file = fs.openSync(zip, 'r')
  try {
    for (let index = 0; matches && index < sizes.length; index += 1) {
      const read = fs.readSync(file, block, 0, sizes[index], null)
      const digest = blake2b(block.subarray(0, read), { dkLen: 18 })
      matches = read === sizes[index] && Buffer.from(digest).toString('base64') === checksums[index]
    }
  } finally {
    fs.closeSync(file)
  }
  if (!matches) throw new Error(name + ' 不是这份更新包的差分索引')
}

async function prepareDeveloperId(directory, version, fingerprint) {
  const doc = readCandidate(directory, version, false)
  if (doc.files.some(file => Object.hasOwn(file, 'xingmangSignature') || Object.hasOwn(file, 'xingmangSiteSignature'))) {
    throw new Error('已签发的 Mac 清单不能改名')
  }
  doc.xingmangDeveloperIdSha1 = fingerprint
  doc.xingmangDeveloperIdDmgs = {}
  const renames = []
  for (const arch of ARCHITECTURES) {
    const before = releaseArtifactNames(version, arch)
    const after = developerIdArtifactNames(version, arch)
    doc.xingmangDeveloperIdDmgs[after.dmg] = await dmgRecord(path.join(directory, before.dmg))
    doc.files.find(file => file.url === before.zip).url = after.zip
    if (doc.path === before.zip) doc.path = after.zip
    for (const key of ['zip', 'blockmap']) {
      const source = path.join(directory, before[key])
      const destination = path.join(directory, after[key])
      sizeOf(source, key === 'zip' ? MAX_ARTIFACT_BYTES : MAX_BLOCKMAP_BYTES)
      if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('正式线路的文件已存在')
      renames.push([source, destination])
    }
  }
  assertMacosReleaseManifest(doc, { requireSignatures: false })
  for (const [source, destination] of renames) fs.renameSync(source, destination)
  fs.writeFileSync(path.join(directory, manifest), YAML.stringify(doc, { lineWidth: 0 }))
}

async function checkPair(classic, official, version) {
  const previous = readCandidate(classic, version, false)
  const current = readCandidate(official, version, true)
  for (const field of ['releaseNotes', 'releaseName', 'minimumSystemVersion']) {
    if (!isDeepStrictEqual(previous[field], current[field])) throw new Error('Mac 两条线路的更新说明或系统要求不同')
  }
  const digests = new Set(previous.files.map(file => file.sha512))
  if (current.files.some(file => digests.has(file.sha512))) throw new Error('Mac 两条线路的更新包相同')
  const classicImages = new Set()
  const officialImages = {}
  for (const [dir, doc, names] of [[classic, previous, releaseArtifactNames], [official, current, developerIdArtifactNames]]) {
    const allowed = new Set([manifest])
    for (const arch of ARCHITECTURES) {
      const files = names(version, arch)
      for (const name of Object.values(files)) allowed.add(name)
      const entry = doc.files.find(file => file.url === files.zip)
      const zip = path.join(dir, files.zip)
      if (sizeOf(zip, MAX_ARTIFACT_BYTES) !== entry.size || await sha512File(zip) !== entry.sha512) {
        throw new Error(files.zip + ' 与清单不符')
      }
      const map = path.join(dir, files.blockmap)
      sizeOf(map, MAX_BLOCKMAP_BYTES)
      const blockmap = fs.readFileSync(map)
      assertBlockmap(blockmap, files.blockmap, 'MACOS_BLOCKMAP_INVALID')
      assertBlockmapDescribesZip(zip, blockmap, files.blockmap)
      const image = await dmgRecord(path.join(dir, files.dmg))
      if (dir === classic) classicImages.add(image.sha256)
      else {
        if (classicImages.has(image.sha256)) throw new Error('Mac 两条线路的安装包相同')
        officialImages[files.dmg] = image
      }
    }
    // The legacy directory can contain the Windows and Linux artifacts too.
    if (fs.readdirSync(dir).some(name => !allowed.has(name) && (dir === official || /\.(dmg|zip)(\.blockmap)?$/i.test(name)))) {
      throw new Error('Mac 目录夹带了未核对的安装包')
    }
  }
  if (!isDeepStrictEqual(current.xingmangDeveloperIdDmgs, officialImages)) throw new Error('正式版安装包与构建记录不符')
}

async function identifyChannels(classic, official, version, readChannel) {
  readCandidate(classic, version, false)
  const current = readCandidate(official, version, true)
  for (const arch of ARCHITECTURES) {
    for (const kind of ['zip', 'dmg']) {
      const free = path.join(classic, releaseArtifactNames(version, arch)[kind])
      const signed = path.join(official, developerIdArtifactNames(version, arch)[kind])
      sizeOf(free, MAX_ARTIFACT_BYTES)
      sizeOf(signed, MAX_ARTIFACT_BYTES)
      if ((await readChannel(free))?.kind !== 'free') throw new Error(`${arch} 自签 ${kind} 签名线路不符`)
      const channel = await readChannel(signed)
      if (channel?.kind !== 'developer-id' || channel.certificateSha1 !== current.xingmangDeveloperIdSha1) {
        throw new Error(`${arch} 正式版 ${kind} 签名线路不符`)
      }
    }
  }
}

async function checkRecovery(current, text, { verifySignature, verifyAssets }) {
  verifySignature(text)
  const target = parseLatestMetadata(text, manifest)
  if (target.version !== '0.2.28' || !target.xingmangDeveloperIdSha1
    || target.xingmangDeveloperIdSha1 !== current.xingmangDeveloperIdSha1) {
    throw new Error('正式版缺少同一张证书签发的 0.2.28 回退包')
  }
  await verifyAssets({
    baseUrl: new URL('developer-id/', resolveUpdateUrlForVersion(current.version)).href,
    metadataText: text, metadataFile: manifest, timeoutMs: 900_000,
  })
}

async function main(action) {
  const { version } = require('../package.json')
  if (version !== process.env.PACKAGE_VERSION) throw new Error('Mac 打包版本与检出版本不符')
  if (action === 'prepare') {
    const directory = path.join(process.env.RUNNER_TEMP, 'developer-id-xm-' + version)
    const proof = directory + '.sha1'
    if (sizeOf(proof, 40) !== 40) throw new Error('正式版缺少本次签名的证书记录')
    await prepareDeveloperId(directory, version, fs.readFileSync(proof, 'utf8'))
  } else if (action === 'identify') {
    if (process.platform !== 'darwin') throw new Error('请在打包的 Mac 上核对签名线路')
    const { inspectMacUpdateChannel } = require('../dist-electron/macos-update-channel.js')
    const { inspectMacArtifactChannel } = require('./verify-macos-free-artifacts.cjs')
    const directory = path.join(process.env.RUNNER_TEMP, 'developer-id-xm-' + version)
    await identifyChannels(path.resolve('release-free-' + version), directory, version,
      file => inspectMacArtifactChannel(file, inspectMacUpdateChannel))
  } else if (action === 'check') {
    await checkPair('release-artifacts', 'release-artifacts-developer-id', version)
  } else if (action === 'rollback') {
    const { readPinnedPublicKeys, verifyManifestText } = require('./update-manifest-signature.cjs')
    const current = readCandidate('release-artifacts-developer-id', version, true)
    const file = path.join(process.env.RUNNER_TEMP, 'developer-id-rollback.yml')
    sizeOf(file, MAX_METADATA_BYTES)
    await checkRecovery(current, fs.readFileSync(file, 'utf8'), {
      verifySignature: text => verifyManifestText(text, readPinnedPublicKeys(), { name: manifest, site: 'xm' }),
      verifyAssets: verifyManifestArtifacts,
    })
  } else throw new Error('未指定 Mac 正式版核对步骤')
}

if (require.main === module) {
  main(process.argv[2]).catch(error => {
    console.error('::error::Mac 两条线路核对失败，请检查签名、版本、清单及双架构文件')
    process.exitCode = 1
  })
}

module.exports = { prepareDeveloperId, checkPair, checkRecovery, identifyChannels }
