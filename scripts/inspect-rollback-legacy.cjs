#!/usr/bin/env node
// 只生成供批准人独立核准的记录。发布时仍由 publish-batch 从受保护的变量重新核对。
const fs = require('node:fs')
const { isDeepStrictEqual } = require('node:util')
const YAML = require('yaml')
const { createPublishStorage } = require('./publish-batch-storage.cjs')
const { classicReference } = require('./rollback-release.cjs')
const { parseReleaseWithdrawals } = require('./service-status.cjs')
const {
  assertMacosUpdateArchitectureInventory, assertReleaseManifestPlatform, readRemoteManifest,
  resolveUpdateUrlForVersion, validateLatestMetadata,
} = require('./update-release-utils.cjs')

const PREFIX = { xm: 'xingmang-manager', api: 'xingmang-manager-api' }
const DESKTOP = [['latest.yml', 'Windows'], ['latest-mac.yml', 'Mac']]
const LINUX = [['latest-linux.yml', 'Linux x64'], ['latest-linux-arm64.yml', 'Linux arm64']]

class InspectionError extends Error {}

function createLegacyReader(env, run = require('node:child_process').spawnSync) {
  const version = require('../package.json').version
  const { close, read, verifyFeed, verifyStatus, verifyManifest } = createPublishStorage({
    ...env, PACKAGE_VERSION: version, OBJECT_PREFIX: PREFIX.xm, API_OBJECT_PREFIX: PREFIX.api,
  }, (command, argv, options) => {
    if (command !== 'aws' || argv[0] !== 's3api' || argv[1] !== 'get-object') {
      throw new InspectionError('核对原件只允许读取对象')
    }
    return run(command, argv, options)
  })
  return {
    close, read, verifyFeed, verifyStatus, verifyManifest,
    async verifyMissing(key) {
      const result = await readRemoteManifest({
        baseUrl: resolveUpdateUrlForVersion(version, 'xm'), metadataFile: key.slice(3), allowMissing: true,
      })
      if (!result.missing) throw new InspectionError(key + ' 的公开地址仍有清单')
    },
  }
}

function inspectManifest(io, site, name, body) {
  const document = YAML.parse(body.toString('utf8'), { maxAliasCount: 0, uniqueKeys: true })
  const metadata = validateLatestMetadata(document, name)
  const { version } = metadata
  if (!['0.2.27', '0.2.28'].includes(version) || Object.hasOwn(document, 'releaseBatchId')
    || Object.hasOwn(metadata, 'xingmangDeveloperIdSha1')) throw new Error('非经典版清单')
  if (name === 'latest-mac.yml') assertMacosUpdateArchitectureInventory(metadata)
  else assertReleaseManifestPlatform(metadata, name)
  // 0.2.27 只签了 Mac 应用，清单本身尚未签名。其余清单与发布端一样逐站验签。
  if (version !== '0.2.27' || name !== 'latest-mac.yml') io.verifyManifest(site, name, body)
  return version
}

function inspectStatus(io, site, body) {
  parseReleaseWithdrawals(body)
  const status = JSON.parse(body)
  if ((status.site !== undefined && status.site !== site) || Object.hasOwn(status, 'releaseBatchId')
    || new Date(status.updatedAt).toISOString() !== status.updatedAt) throw new Error('非经典版状态')
  io.verifyStatus(status)
  return status.updatedAt
}

async function inspectLegacy(io) {
  const originals = {}
  const rows = []
  const snapshot = new Map()

  function read(key) {
    try {
      const object = io.read(key)
      snapshot.set(key, object === null ? null : { ...object, body: Buffer.from(object.body) })
      return object
    } catch {
      throw new InspectionError(key + ' 源站读取失败')
    }
  }

  async function checkFeed(key, object) {
    try {
      if (object) await io.verifyFeed(key, object.body)
      else await io.verifyMissing(key)
    } catch {
      throw new InspectionError(key + ' 公开地址与源站不一致或无法读取')
    }
  }

  function record(site, relative, object, platform, version) {
    const key = site + '/' + relative
    const path = PREFIX[site] + '/' + relative
    let evidence
    try {
      evidence = classicReference(key, object).evidence
    } catch {
      throw new InspectionError(key + ' 缺少经典版原件或身份信息不符')
    }
    originals[path] = evidence
    rows.push(`| ${site === 'xm' ? '星芒站' : '历史站'} | ${platform} | ${version} | ${path} | ${evidence.sha256} |`)
  }

  async function checkRoot(site, name, platform, root) {
    const key = site + '/' + name
    if (!root) throw new InspectionError(key + ' 缺少根清单')
    let version
    try {
      version = inspectManifest(io, site, name, root.body)
    } catch {
      throw new InspectionError(key + ' 版本、平台或签名核对失败')
    }
    record(site, name, root, platform, version)
    await checkFeed(key, root)
    const relative = 'manifests/' + version + '/' + name
    const backupKey = site + '/' + relative
    const backup = read(backupKey)
    if (!backup?.body.equals(root.body)) throw new InspectionError(backupKey + ' 缺失或与 ' + key + ' 内容不一致')
    // 常规作业给 0.2.28 Linux 留的是普通副本。只认确实没写编号的副本，
    // 不能用旧版依据替代编号损坏的归档，也不能把桌面归档算进来。
    const linuxCopy = site === 'xm' && version === '0.2.28' && backup.id === undefined
      && LINUX.some(([file]) => file === name)
    if (version === '0.2.27' || linuxCopy) record(site, relative, backup, platform, version)
    else if (typeof backup.id !== 'string' || !/^[\w-]{1,128}$/.test(backup.id)) {
      throw new InspectionError(backupKey + ' 缺少存档对象编号')
    }
    await checkFeed(backupKey, backup)
    return { version, linuxCopy }
  }

  for (const site of ['xm', 'api']) {
    for (const [name, platform] of DESKTOP) await checkRoot(site, name, platform, read(site + '/' + name))
    const key = site + '/service-status.json'
    const object = read(key)
    let updatedAt
    try {
      updatedAt = inspectStatus(io, site, object.body)
    } catch {
      throw new InspectionError(key + ' 状态缺失或核对失败')
    }
    record(site, 'service-status.json', object, '状态', updatedAt)
    await checkFeed(key, object)
  }
  const linux = LINUX.map(([name, platform]) => [name, platform, read('xm/' + name)])
  const hasLinux = linux.some(([, , root]) => root)
  let linuxBackup
  for (const [name, platform, root] of linux) {
    if (!hasLinux) {
      await checkFeed('xm/' + name, null)
      continue
    }
    const backup = await checkRoot('xm', name, platform, root)
    if (linuxBackup && !isDeepStrictEqual(linuxBackup, backup)) {
      throw new InspectionError('xm/latest-linux.yml 与 xm/latest-linux-arm64.yml 的版本或备份类型不一致')
    }
    linuxBackup = backup
  }

  // 不占用发布作业的并发组。读公开地址期间源站有任何变动，整份结果都作废。
  for (const [key, original] of snapshot) {
    let current
    try {
      current = io.read(key)
    } catch {
      throw new InspectionError(key + ' 源站复读失败')
    }
    if (!isDeepStrictEqual(current, original)) throw new InspectionError(key + ' 在核对期间改变')
  }
  const line = JSON.stringify(originals)
  if (Buffer.byteLength(line) > 49152) throw new InspectionError('原件记录超过变量大小限制')
  return [
    '### 经典版原件待核准', '',
    '请批准人对照独立留存的发布记录核准下表，再把下面这行 JSON 原样存入 release 环境变量 `ROLLBACK_LEGACY`。', '',
    '```json', line, '```', '',
    '| 站点 | 平台 | 版本或状态更新时间 | 存储路径 | SHA-256 |',
    '| --- | --- | --- | --- | --- |', ...rows, '',
    ...(linuxBackup?.linuxCopy ? ['Linux 0.2.28 两份常规备份请按原件逐份核准。它们不能替代 `ROLLBACK_ARCHIVES` 里的回退归档。', ''] : []),
    ...(hasLinux ? [] : ['星芒站两个 Linux 架构的源站和公开地址都没有清单。', '']),
  ].join('\n')
}

async function runInspection(env, makeReader = createLegacyReader) {
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main'
    || !env.GITHUB_STEP_SUMMARY || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
    throw new InspectionError('请在 main 手动运行并检查 release 环境的只读配置')
  }
  const io = makeReader(env)
  let summary
  try {
    summary = await inspectLegacy(io)
  } finally {
    io.close()
  }
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary)
}

if (require.main === module) {
  runInspection(process.env).catch(error => {
    console.error('::error::' + (error instanceof InspectionError ? error.message : '无法完成原件核对，请检查只读配置'))
    process.exitCode = 1
  })
}

module.exports = { createLegacyReader, inspectLegacy, runInspection }
