#!/usr/bin/env node
// 1.0 的发布记录和 rollback-release.cjs 使用相同的站点、平台与物理对象。
// 只读计划在获批的作业中留档以后才能写。切换阶段既不签名，也不能重新批准计划。
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const YAML = require('yaml')
const {
  MAX_METADATA_BYTES, assertReleaseManifestPlatform, assertMacosUpdateArchitectureInventory,
  compareReleaseVersions, parseLatestMetadata,
} = require('./update-release-utils.cjs')
const { requirePlainVersion, classicReference, publishedRoot } = require('./rollback-release.cjs')
const { parseCurrentStatus, parseReleaseWithdrawals } = require('./service-status.cjs')
const { assessPublish } = require('./publish-guard.cjs')
const { buildReleasePlan } = require('./release-sites.cjs')

const TARGET = '0.2.28'
const STATUS = 'service-status.json'
const RECORD = 'ROLLBACK_RECORD.json'
const OFFICIAL = 'developer-id/latest-mac.yml'
const BATCH_ID = /^(desktop|linux)-[1-9]\d{0,24}-[1-9]\d{0,9}$/
const ROOTS = [
  ['xm/windows', 'latest.yml'], ['xm/mac', 'latest-mac.yml'], ['xm/mac', OFFICIAL],
  ['api/windows', 'latest.yml'], ['api/mac', 'latest-mac.yml'],
  ['xm/linux-x64', 'latest-linux.yml'], ['xm/linux-arm64', 'latest-linux-arm64.yml'],
]

function check(ok, message) {
  if (!ok) throw new Error(message)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function local(file, limit = MAX_METADATA_BYTES) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  check(stat?.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit, path.basename(file) + ' 不是有效的发布文件')
  return fs.readFileSync(file)
}

function scope({ directory, env }) {
  const version = requirePlainVersion(env.PACKAGE_VERSION, '发布版本')
  check(version === env.PACKAGE_VERSION && compareReleaseVersions(version, '1.0.0') >= 0 && env.SITES === 'xm',
    '批次只写星芒站 1.0 及以上的正式版本')
  const selected = new Map()
  for (const [slot, relative] of ROOTS) {
    const dir = slot.startsWith('api/') ? 'release-artifacts-api'
      : relative === OFFICIAL ? 'release-artifacts-developer-id' : 'release-artifacts'
    const file = path.join(directory, dir, path.basename(relative))
    if (!fs.existsSync(file)) continue
    check(slot.startsWith('xm/'), '历史站不在本次发布范围')
    selected.set(relative, file)
  }
  const linux = selected.has('latest-linux.yml')
  check(linux === selected.has('latest-linux-arm64.yml'), 'Linux 两种架构必须一起发')
  check(selected.has(OFFICIAL) === selected.has('latest-mac.yml') && String(selected.has(OFFICIAL)) === env.DEVELOPER_ID,
    '星芒站两条 Mac 线路必须同时发布')
  check(selected.size && (!linux || selected.size === 2), 'Linux 与 Windows、Mac 须分别发布和冻结')
  const expected = buildReleasePlan(version, env.PLATFORMS)
  check(expected.sites === env.SITES && expected.developer_id === selected.has(OFFICIAL)
    && (env.PLATFORMS === 'linux') === linux
    && ['windows', 'both', 'all'].includes(env.PLATFORMS) === selected.has('latest.yml'), '本批文件与获准发布的平台不符')
  const releaseBatchId = (linux ? 'linux-' : 'desktop-') + env.GITHUB_RUN_ID + '-' + env.GITHUB_RUN_ATTEMPT
  check(BATCH_ID.test(releaseBatchId), '缺少本次发布的运行编号')
  return { selected, linux, releaseBatchId, version }
}

function stamp(args) {
  const { selected, releaseBatchId, version } = scope(args)
  for (const [relative, file] of selected) {
    const text = local(file).toString('utf8')
    const metadata = parseLatestMetadata(text, path.basename(relative))
    check(metadata.version === version, relative + ' 与发布版本不符')
    const doc = YAML.parseDocument(text)
    check(!doc.has('releaseBatchId'), relative + ' 构建产物已有批号')
    doc.set('releaseBatchId', releaseBatchId)
    fs.writeFileSync(file, doc.toString())
  }
}

function bindStatus(args) {
  const { releaseBatchId } = scope(args)
  const output = path.join(args.env.RUNNER_TEMP, 'rollout-status.json')
  const current = path.join(args.env.RUNNER_TEMP, 'rollout-current.json')
  const file = fs.existsSync(output) ? output : current
  const status = parseCurrentStatus(fs.existsSync(file) ? local(file, 16384).toString('utf8') : null)
  // 即使选了全量、原来没有状态，也要有一份能被后续撤回检查辨认的记录。
  status.badVersions ??= []
  status.releaseBatchId = releaseBatchId
  status.updatedAt = new Date().toISOString()
  fs.writeFileSync(output, JSON.stringify(status, null, 2) + '\n')
}

function identity(object, key) {
  check(typeof object?.id === 'string' && /^[\w-]{1,128}$/.test(object.id), key + ' 缺少对象身份')
  return { id: object.id, sha256: sha256(object.body) }
}

function statusRecord(object, site, io, reference = identity(object, site)) {
  const status = JSON.parse(object.body)
  check((status.site === undefined || status.site === site) && new Date(status.updatedAt).toISOString() === status.updatedAt,
    site + ' 的状态站点或时间不符')
  parseReleaseWithdrawals(object.body)
  io.verifyStatus(status)
  return { ...reference, updatedAt: status.updatedAt }
}

function checkManifest(io, site, relative, body, version) {
  const name = path.basename(relative)
  const metadata = parseLatestMetadata(body.toString('utf8'), name)
  check(metadata.version === version, relative + ' 版本不符')
  if (name === 'latest-mac.yml') {
    check((relative === OFFICIAL) === Object.hasOwn(metadata, 'xingmangDeveloperIdSha1'), 'Mac 清单签名线路不符')
    assertMacosUpdateArchitectureInventory(metadata)
  } else {
    assertReleaseManifestPlatform(metadata, name)
  }
  io.verifyManifest(site, name, body)
  return metadata
}

function backupKey(site, relative, version) {
  return site + '/' + relative.replace(/latest[^/]*$/, 'manifests/' + version + '/$&')
}

function bucketKey(key) {
  return key.replace(/^xm\//, 'xingmang-manager/').replace(/^api\//, 'xingmang-manager-api/')
}

function objectId(batch, key) {
  // 两条 Mac 线路文件名相同，身份还须绑定完整相对路径。
  return batch + '-' + sha256(key).slice(0, 32)
}

function isBatchRoot(reference) {
  return reference && compareReleaseVersions(reference.version, '1.0.0') >= 0
}

// A newer version may change commits. A split release of the same version may not.
function previousRelease(env, record) {
  if (!env.ROLLBACK_RECORD) return null
  const prior = JSON.parse(env.ROLLBACK_RECORD)
  check(BATCH_ID.test(prior?.releaseBatchId)
    && prior.releaseBatchId !== record.releaseBatchId && prior.target === TARGET
    && /^[a-f0-9]{40}$/.test(prior.commit)
    && requirePlainVersion(prior.badVersion, '上一批版本') === prior.badVersion
    && compareReleaseVersions(prior.badVersion, '1.0.0') >= 0
    && (compareReleaseVersions(prior.badVersion, record.badVersion) < 0
      || prior.badVersion === record.badVersion && prior.commit === record.commit),
    '上一批核准记录的批号、版本或提交不符')
  return prior
}

// Desktop and Linux are frozen separately. An out-of-batch root is attested
// by its exact "before" snapshot, never by a write attributed to that batch.
function checkPreviousRoot(prior, previous, key, current, before) {
  const linux = key.startsWith('xm/latest-linux')
  const outside = prior?.releaseBatchId.startsWith('linux-') !== linux
  const expected = outside ? previous?.before : publishedRoot(previous)
  const batch = current && YAML.parse(current.body.toString('utf8'), { maxAliasCount: 0 }).releaseBatchId
  check(prior && expected && current && expected.id === before.id && expected.sha256 === before.sha256
    && typeof batch === 'string' && BATCH_ID.test(batch) && batch.startsWith('linux-') === linux
    && before.id === objectId(batch, key)
    && (outside ? expected.version === before.version
      : batch === (previous.carriedFrom ?? prior.releaseBatchId) && prior.badVersion === before.version),
    key + ' 与上一批核准记录不符')
  return batch
}

async function plan(args, approved) {
  const { io, env } = args
  const { selected, linux, releaseBatchId, version } = scope(args)
  check(/^[a-f0-9]{40}$/.test(env.GITHUB_SHA), '缺少发布提交号')
  const record = { releaseBatchId, commit: env.GITHUB_SHA, badVersion: version, target: TARGET, roots: {}, statuses: {} }
  const snapshot = new Map()
  const changes = []
  const backups = []
  const proofs = approved ? null : JSON.parse(env.ROLLBACK_ARCHIVES || '{}')
  // Freeze must account for every approved key, including objects that no
  // longer look classic. Publish checks the resulting references in the plan.
  const pendingLegacy = new Map(approved ? [] : Object.entries(JSON.parse(env.ROLLBACK_LEGACY || '{}')))
  const prior = approved ? null : previousRelease(env, record)
  function original(object, key) {
    if (object.id !== undefined) return identity(object, key)
    const { id, sha256, evidence } = classicReference(key, object)
    // The frozen bytes bind all three fields (and VersionId if present) to
    // this exact key. Publish re-derives the reference and compares the plan.
    if (!approved) {
      const location = bucketKey(key)
      check(isDeepStrictEqual(pendingLegacy.get(location), evidence), key + ' 与经典版核准记录不符')
      pendingLegacy.delete(location)
    }
    return { id, sha256 }
  }
  function capture(key) {
    const object = io.read(key)
    check(object === null || object?.etag && Buffer.isBuffer(object.body), key + ' 缺少条件写入依据')
    snapshot.set(key, object)
    return object
  }
  function compareLive(object, file) {
    const location = path.join(env.RUNNER_TEMP, file)
    check(object ? object.body.equals(local(location)) : !fs.existsSync(location), file + ' 与源站不符')
  }
  function change(key, body) {
    return { key, body, id: objectId(releaseBatchId, key) }
  }

  for (const [slot, relative] of ROOTS) {
    const [site, platform] = slot.split('/')
    const official = relative === OFFICIAL
    const key = site + '/' + relative
    const current = capture(key)
    const name = path.basename(relative)
    compareLive(current, site === 'api' ? 'excluded-api-before-' + name : 'rollout-live/' + relative)
    const old = current && parseLatestMetadata(current.body.toString('utf8'), name)
    const classic = current && current.id === undefined
    if (classic) {
      check(!official && ['0.2.27', TARGET].includes(old.version)
        && !Object.hasOwn(YAML.parse(current.body.toString('utf8'), { maxAliasCount: 0 }), 'releaseBatchId'),
        key + ' 不能使用经典版原件记录')
      if (platform === 'mac' && old.version === '0.2.27') {
        // v0.2.27 signed the application itself, not its Mac YAML.
        check(!Object.hasOwn(old, 'xingmangDeveloperIdSha1'), '经典版 Mac 线路不符')
        assertMacosUpdateArchitectureInventory(old)
      } else checkManifest(io, site, relative, current.body, old.version)
    }
    const before = current && { ...original(current, key), version: old.version }
    const entry = { before }
    const root = (approved ?? prior)?.roots?.[slot]
    const previous = official ? root?.developerId : root
    let priorBatch
    if (!approved && site === 'xm' && (publishedRoot(previous) || isBatchRoot(previous?.before) || isBatchRoot(before))) {
      priorBatch = checkPreviousRoot(prior, previous, key, current, before)
      pendingLegacy.delete(bucketKey(key))
    }
    if (site === 'xm' && isBatchRoot(before)) checkManifest(io, site, relative, current.body, old.version)
    const copy = backupKey(site, relative, '0.2.27')
    if (classic && old.version === '0.2.27') {
      const saved = capture(copy)
      check(saved?.body.equals(current.body), copy + ' 与经典版原件不同')
      entry.classicBackup = original(saved, copy)
    } else if (previous?.classicBackup || pendingLegacy.has(bucketKey(copy))) {
      // Replacing a root never replaces its independently approved classic copy.
      const saved = capture(copy)
      check(saved, copy + ' 缺少核准记录中的经典版备份')
      entry.classicBackup = original(saved, copy)
      check(!previous?.classicBackup || isDeepStrictEqual(previous.classicBackup, entry.classicBackup),
        copy + ' 与先发批次核准记录不符')
    }
    if (official) record.roots[slot].developerId = entry
    else record.roots[slot] = entry
    const archive = backupKey(site, relative, TARGET)
    if (linux !== platform.startsWith('linux-')) {
      // Only an excluded Linux feed may use an unnumbered 0.2.28 copy.
      // A Linux release still needs an independently identified archive below.
      if (!linux && classic && old.version === TARGET) {
        const saved = capture(archive)
        check(saved?.body.equals(current.body), archive + ' 与经典版备份不符')
        if (saved.id === undefined) entry.classicLinuxBackup = original(saved, archive)
        if (previous?.classicLinuxBackup) {
          check(isDeepStrictEqual(entry.classicLinuxBackup, previous.classicLinuxBackup), archive + ' 与核准记录不符')
        }
      }
      continue
    }

    const file = site === 'xm' && selected.get(relative)
    check(current || official, key + ' 缺少发布前的清单')
    const backup = capture(archive)
    entry.archive = identity(backup, archive)
    const expected = approved ? previous.archive : proofs[bucketKey(archive)]
    check(isDeepStrictEqual(entry.archive, expected), key + ' 的回退归档未获核准或已改变')
    const target = checkManifest(io, site, relative, backup.body, TARGET)
    if (old?.version === TARGET) check(current.body.equals(backup.body), key + ' 与已冻结的回退档案不同')
    if (!approved) await io.verifyArchive(site, relative, backup.body)

    if (!file) {
      if (site === 'xm' && old?.version === version) {
        entry.carriedFrom = approved ? previous.carriedFrom : priorBatch
        check(entry.carriedFrom && entry.carriedFrom !== releaseBatchId && isDeepStrictEqual(previous.archive, entry.archive)
          && (approved || prior.badVersion === version && prior.commit === record.commit),
          key + ' 缺少同一提交、同一版本的获批发布记录')
        continue
      }
      // 整批预检包括没有出包的站点。原件和归档照常冻结，不给未发布的根编造写入记录。
      check(!old || ['0.2.27', TARGET].includes(old.version), key + ' 不是可保持原样的回退基线')
      entry.unchanged = true
      continue
    }

    const body = local(file)
    const text = body.toString('utf8')
    const next = checkManifest(io, site, relative, body, version)
    check(YAML.parse(text, { maxAliasCount: 0 }).releaseBatchId === releaseBatchId, key + ' 不属于本批')
    assessPublish(text, current?.body.toString('utf8'), name, site)
    if (platform === 'mac') {
      check(sha256(body) === (official ? env.XM_DEVELOPER_ID_SHA256 : env.XM_MAC_SHA256), key + ' 与签发摘要不符')
      if (official) check(next.xingmangDeveloperIdSha1 === target.xingmangDeveloperIdSha1, '正式版证书与回退原件不符')
    }
    const item = change(key, body)
    entry.published = identity(item, key)
    check(before?.id !== item.id, key + ' 已经切换，不能复用批号')
    // 首次上线的正式线路没有旧根可供比对。先切这一份，否则中途退出时
    // 回退端无法区分尚未创建和已发布后丢失，必须拒绝恢复其他已切的根。
    if (official && !current) changes.unshift(item)
    else changes.push(item)
    if (classic && old.version === '0.2.27') {
      await io.verifyFeed(backupKey(site, relative, old.version), current.body)
    } else if (old && old.version !== TARGET && old.version !== version) {
      backups.push(change(backupKey(site, relative, requirePlainVersion(old.version, '线上版本')), current.body))
    }
    backups.push(change(backupKey(site, relative, version), body))
  }

  const mac = record.roots['xm/mac']
  check(mac.carriedFrom === mac.developerId.carriedFrom, '两条 Mac 线路须来自同一获批批次')
  check(Boolean(record.roots['xm/linux-x64'].classicLinuxBackup) === Boolean(record.roots['xm/linux-arm64'].classicLinuxBackup),
    '两份 Linux 经典版备份的核准记录须齐全')
  const statusKey = 'xm/' + STATUS
  const previous = capture(statusKey)
  compareLive(previous, 'rollout-current.json')
  if (previous && previous.id === undefined && !Object.hasOwn(JSON.parse(previous.body), 'releaseBatchId')) {
    record.previousStatus = statusRecord(previous, 'xm', io, original(previous, statusKey))
  } else {
    record.previousStatus = previous && { sha256: sha256(previous.body), id: previous.id ?? null }
  }
  if (prior) {
    const previousApproval = prior.statuses?.xm
    check(previous?.id === objectId(prior.releaseBatchId, statusKey)
      && JSON.parse(previous.body).releaseBatchId === prior.releaseBatchId
      && isDeepStrictEqual(statusRecord(previous, 'xm', io), previousApproval),
      '星芒站状态与上一批核准记录不符')
    pendingLegacy.delete(bucketKey(statusKey))
  }
  const status = change(statusKey, local(path.join(env.RUNNER_TEMP, 'rollout-status.json'), 16384))
  check(JSON.parse(status.body).releaseBatchId === releaseBatchId, '状态文件不属于本批')
  check(!parseReleaseWithdrawals(status.body).includes(version), '该版本已撤回')
  record.statuses.xm = statusRecord(status, 'xm', io)
  const other = capture('api/' + STATUS)
  compareLive(other, 'excluded-api-before-' + STATUS)
  check(other && (other.id !== undefined || !Object.hasOwn(JSON.parse(other.body), 'releaseBatchId')),
    '历史站缺少原状态核对依据')
  record.statuses.api = statusRecord(other, 'api', io, original(other, 'api/' + STATUS))
  check(pendingLegacy.size === 0, '经典版核准记录中的原件缺失或身份不符，请重新核对')
  return { record, snapshot, changes, backups, status }
}

async function freeze(args) {
  const { env } = args
  const { record } = await plan(args)
  const raw = JSON.stringify(record)
  const digest = sha256(raw)
  fs.writeFileSync(path.join(env.RUNNER_TEMP, RECORD), raw, { flag: 'wx' })
  fs.appendFileSync(env.GITHUB_OUTPUT, 'sha256=' + digest + '\n')
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, [
    '### 批次回退记录', '', '- 发布批号 ' + record.releaseBatchId, '- 发布记录 SHA-256 ' + digest,
    '- 发布 ' + record.badVersion + '，回退目标 ' + record.target,
    '- 将本次运行的 ROLLBACK_RECORD.json 原文保留到 release 环境的 ROLLBACK_RECORD，换批清除旧状态核对值。', '',
  ].join('\n'))
}

async function publish(args) {
  const { env, io } = args
  const raw = local(path.join(env.RUNNER_TEMP, RECORD), 49152)
  check(sha256(raw) === env.RECORD_SHA256, '冻结记录的摘要不符')
  const { record, snapshot, changes, backups, status } = await plan(args, JSON.parse(raw))
  check(raw.equals(Buffer.from(JSON.stringify(record))), '发布内容或源站与冻结记录不符')
  function recheck() {
    for (const [key, original] of snapshot) {
      check(isDeepStrictEqual(io.read(key), original), key + ' 在发布期间改变，停止后续写入')
    }
  }
  async function write(item, previous) {
    const { key, body, id } = item
    io.write(key, body, id, previous)
    const actual = io.read(key)
    check(actual?.etag && actual.id === id && body.equals(actual.body), key + ' 写后读回不符')
    snapshot.set(key, actual)
    await io.verifyFeed(key, body)
  }

  // 先留好全部旧版和新版。0.2.28 只能读，绝不把某次取到的根清单补成冻结档案。
  recheck()
  for (const item of backups) {
    const previous = io.read(item.key)
    if (previous?.body.equals(item.body)) {
      identity(previous, item.key)
      snapshot.set(item.key, previous)
      await io.verifyFeed(item.key, item.body)
      continue
    }
    if (previous) {
      check(item.key.includes('/manifests/' + record.badVersion + '/'), item.key + ' 已存档且内容不同')
      assessPublish(item.body.toString('utf8'), previous.body.toString('utf8'), path.basename(item.key), 'xm')
    }
    await write(item, previous)
  }
  for (const item of [status, ...changes]) {
    recheck()
    await write(item, snapshot.get(item.key))
  }
  recheck()
}

async function main(action) {
  const env = process.env
  check(env.PACKAGE_VERSION === require('../package.json').version, '发布版本与检出版本不一致')
  const args = { directory: process.cwd(), env }
  if (action === 'stamp') return stamp(args)
  if (action === 'status') return bindStatus(args)
  const { createPublishStorage } = require('./publish-batch-storage.cjs')
  const io = createPublishStorage(env)
  try {
    if (action === 'freeze') return await freeze({ ...args, io })
    if (action === 'publish') return await publish({ ...args, io })
    throw new Error('不认识的批次操作')
  } finally {
    io.close()
  }
}

if (require.main === module) {
  main(process.argv[2]).catch(error => {
    console.error('::error::批次发布已停止，核对发布记录、清单和存储。')
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { stamp, bindStatus, freeze, publish }
