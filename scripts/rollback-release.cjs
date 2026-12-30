#!/usr/bin/env node
// 坏版本回退的预检，给 publish-release 与 rollback-release 两个工作流调用：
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
const { macosManifestNames } = require('./macos-artifact-names.cjs')
const {
  UPDATE_MANIFEST_NAMES,
  compareReleaseVersions,
  parseLatestMetadata,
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
  if (free?.xingmangDeveloperIdSha1 !== undefined) {
    throw new RollbackInputError('自签线路不能使用 Developer ID 清单，什么也没改')
  }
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
  if (developerLiveFile === undefined) {
    const archive = originalMacManifest(file, digest, '自签 Mac 目标版')
    if (archive.xingmangDeveloperIdSha1 !== undefined) {
      throw new RollbackInputError('自签线路不能恢复 Developer ID 备份，什么也没改')
    }
    return
  }
  // The two Ed25519 signatures bind ZIP names and hashes, not the certificate
  // field. Trust neither identity until BOTH raw documents match the digests
  // recorded by their respective release jobs, independently of the bucket.
  const current = originalMacManifest(developerLiveFile, liveDigest, 'Developer ID 线上版')
  const archive = originalMacManifest(file, digest, 'Developer ID 目标版')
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
  throw new RollbackInputError(`用法：rollback-release.cjs version|plan|mac-mode|check-mac|verify --manifest <file> --name <${UPDATE_MANIFEST_NAMES.join('|')}> [--expect <版本> --live <版本> --base <更新目录>]`)
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}

module.exports = { RollbackInputError, checkMacArchive, inspectBackup, macMode, manifestVersion, planPlatform, requirePlainVersion, verifyBackup }
