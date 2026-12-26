// The approved record comes from an independent release ledger. Never build it
// from the current bucket contents, including on a retry.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const YAML = require('yaml')
const { parseLatestMetadata } = require('./update-release-utils.cjs')
const { assertSitesDiffer } = require('./publish-guard.cjs')
const { inspectStatusSignature, SIGNATURE_FIELD, canonicalJson } = require('./service-status-signature.cjs')
const { parseCurrentStatus } = require('./service-status.cjs')
const { verifyBatchManifest } = require('./release-batch-manifest.cjs')
const { planBatchStatus } = require('./release-batch-status.cjs')

const TARGET = '0.2.28'
const ROOTS = [
  ['desktop', 'xm', 'windows', 'latest.yml'],
  ['desktop', 'xm', 'mac', 'latest-mac.yml'],
  ['desktop', 'api', 'windows', 'latest.yml'],
  ['desktop', 'api', 'mac', 'latest-mac.yml'],
  ['linux', 'xm', 'linux-x64', 'latest-linux.yml'],
  ['linux', 'xm', 'linux-arm64', 'latest-linux-arm64.yml'],
].map(([wave, site, platform, name]) => ({ wave, site, platform, name, key: site + '/' + name }))

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function digest(value) {
  return hash(canonicalJson(value))
}

function validId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)
}

function validObjectVersion(id) {
  // Some adapters stringify missing IDs. An unversioned object can even
  // round-trip as "null" through both current and historical reads.
  return validId(id) && !/^(?:null|undefined)$/i.test(id)
}

function validTime(iso) {
  return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso
}

function check(condition, message) {
  if (!condition) throw Error(message)
}

function stamp(value) {
  check(validObjectVersion(value?.versionId) && validId(value.batchId) && Buffer.isBuffer(value.bytes), '对象版本或批次不可证')
  return { versionId: value.versionId, batchId: value.batchId, sha256: hash(value.bytes) }
}

function identity(pin) {
  if (pin === null) return null
  const { versionId, batchId, sha256 } = pin ?? {}
  check(validObjectVersion(versionId) && validId(batchId) && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), '批准的对象身份不完整')
  return { versionId, batchId, sha256 }
}

async function pinnedVersion(io, key, pin) {
  const expected = identity(pin)
  check(expected, key + ' 缺少批准的对象版本')
  const object = await io.readVersion(key, expected.versionId)
  check(isDeepStrictEqual(stamp(object), expected), key + ' 的批准对象或完整摘要不符')
  return Buffer.from(object.bytes)
}

function readStatus(bytes, keys) {
  check(bytes.length <= 16 * 1024, '站点状态超过客户端上限')
  const status = parseCurrentStatus(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  check(validTime(status.updatedAt) && inspectStatusSignature(status, keys) === 'signed', '站点状态签名或时间不符合要求')
  return status
}

function withoutSignature(status) {
  const copy = { ...status }
  delete copy[SIGNATURE_FIELD]
  return copy
}

async function evidence(io, row, bytes, pin, expected, live, recoveryFiles) {
  check(hash(bytes) === pin.sha256, row.key + ' 的完整清单摘要不符')
  const proof = await verifyBatchManifest({
    site: row.site, name: row.name, bytes, expected, live, pinnedKeys: io.pinnedKeys, recoveryFiles,
    readArtifact: (path) => io.readArtifact(row.site, path),
    verifyArtifact: (item) => io.verifyArtifact(item),
  })
  if (row.platform === 'mac') {
    check(proof.minimumSystemVersion === pin.minimumSystemVersion, row.key + ' 的 Darwin 下限不符')
  }
  return proof
}

function validate(record, request) {
  check(validId(record.batchId) && validId(request.operationId) && validId(request.operator)
    && validTime(request.effectiveAt), '批次、操作者和操作时间必须固定')
  check(['desktop', 'linux'].includes(record.wave) && ['archive', 'withdraw', 'pause', 'rollout'].includes(request.mode), '未知批次操作')
  check(typeof record.version === 'string'
    && (request.mode === 'archive' ? record.version === TARGET : /^1\.0\.(?:0|[1-9]\d{0,4})$/.test(record.version)),
    '归档只接受 0.2.28，发布和撤回只接受获准的 1.0 正式版本')
  check(record.artifacts && typeof record.artifacts === 'object' && !Array.isArray(record.artifacts), '缺少回退制品发布记录')
  const keys = ROOTS.filter((row) => row.wave === record.wave).map((row) => row.key)
  const { targets, mode } = request
  check(Array.isArray(targets) && targets.length > 0 && new Set(targets).size === targets.length
    && [...targets].every((key) => keys.includes(key)) && (mode !== 'archive' || targets.length === keys.length), '批准范围为空、跨批、重复或归档不完整')
  check(Object.keys(record.roots).length === ROOTS.length && ROOTS.every(({ key }) => Object.hasOwn(record.roots, key)), '缺少批内或批外根清单记录')
  check(mode === 'rollout' || (request.minimumVersion === undefined && request.percent === undefined), '不能同时调整放量或最低版本')
  check(request.minimumVersion !== TARGET, '不能用最低版本要求客户先经过 0.2.28')
  check(mode === 'withdraw' || request.featuresOff === undefined, '仅撤回可追加事故开关')
}

// Only names derived from verified release inventories may be written. Never
// iterate untrusted object keys to populate the write set. Stage assets first
// so even an interrupted archive cannot expose a manifest with missing files.
function planArchiveAssets(record, request, items, pins) {
  const uploads = []
  const files = new Set()
  for (const { key: root, proof } of items) {
    const site = root.split('/')[0]
    for (const file of proof.artifacts) {
      const entries = [[file.encodedPath, file]]
      if (file.blockmap) entries.push([file.encodedPath + '.blockmap', file.blockmap])
      for (const [name, { sha256, size }] of entries) {
        const key = site + '/' + name
        const pin = record.artifacts[key]
        check(!files.has(key) && pin?.sha256 === sha256 && pin.size === size, key + ' 的回退制品记录或摘要不符')
        files.add(key)
        if (pin.versionId === null) {
          check(request.mode === 'archive' && pin.batchId === record.batchId && record.roots[root].archive.versionId === null,
            key + ' 的已冻结归档不允许补写制品')
          uploads.push({ key, batchId: record.batchId, asset: { site, name, sha256, size } })
          pins.set(key, null)
        } else pins.set(key, identity(pin))
      }
    }
  }
  check(Object.keys(record.artifacts).length === files.size, '回退制品记录包含批外对象')
  return uploads
}

async function inspectRoots({ record, request, staged }, io, pins) {
  const items = []
  const controls = []
  const changes = []
  const firstSite = new Map()
  function checkPair(row, backup, candidate) {
    if (row.wave !== 'desktop') return
    if (row.site === 'xm') {
      firstSite.set(row.name, { backup, candidate })
      return
    }
    const xm = firstSite.get(row.name)
    assertSitesDiffer(backup.toString('utf8'), xm.backup.toString('utf8'), row.name)
    if (candidate && xm.candidate) assertSitesDiffer(candidate.toString('utf8'), xm.candidate.toString('utf8'), row.name)
  }
  const stagedElsewhere = new Set()
  const stagedRoots = new Set()
  for (const row of ROOTS) {
    const { key, site, name } = row
    const { live, archive, before, candidate } = record.roots[key]
    pins.set(key, identity(live))
    const within = row.wave === record.wave
    if (!within) {
      controls.push(key)
      check(live?.batchId !== record.batchId, '两批不能使用同一批次 ID')
    }
    if (live === null) {
      check(!within && row.wave === 'linux' && record.roots[key].absent === true, key + ' 未获批缺席')
      continue
    }
    const original = await pinnedVersion(io, key, live)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(original)
    check(parseLatestMetadata(text, name).version === live.version, key + ' 根清单版本不符')
    if (request.mode !== 'archive') {
      // The shared parser returns only the release version and artifact inventory.
      const raw = YAML.parse(text, { maxAliasCount: 0, uniqueKeys: true })
      if (Object.hasOwn(raw, 'stagingPercentage')) {
        if (live.batchId !== record.batchId) stagedElsewhere.add(site)
        stagedRoots.add(key)
      }
    }
    if (!within) continue
    const released = live.version === record.version
    const selected = request.targets.includes(key)
    const archiveKey = site + '/manifests/' + TARGET + '/' + name
    if (request.mode === 'archive') {
      const frozen = archive.versionId !== null
      check(frozen || archive.batchId === record.batchId, '批准归档批次不符')
      pins.set(archiveKey, frozen ? identity(archive) : null)
      const bytes = staged.get(key)
      check(bytes, '本批缺少待归档清单')
      const proof = await evidence(io, row, bytes, archive, TARGET, undefined, record.artifacts)
      checkPair(row, bytes)
      if (frozen) {
        const prior = await pinnedVersion(io, archiveKey, archive)
        check(bytes.equals(prior), '已冻结清单与本次批准的原件不符')
      } else {
        changes.push({ key: archiveKey, bytes, batchId: record.batchId })
      }
      items.push({ key, action: frozen ? 'skip' : 'archive', proof })
      continue
    }
    check(released || ['0.2.27', TARGET].includes(live.version), key + ' 版本未获批准')
    check(!released || live.batchId === record.batchId, key + ' 同版本但批次不符')
    check(['0.2.27', TARGET].includes(before?.version) && before.batchId !== record.batchId, key + ' 缺少独立的切前基线')
    const prior = released ? await pinnedVersion(io, key, before) : original
    if (released) {
      check(parseLatestMetadata(new TextDecoder('utf-8', { fatal: true }).decode(prior), name).version === before.version,
        key + ' 切前清单版本不符')
    } else {
      check(before.version === live.version && isDeepStrictEqual(identity(before), identity(live)), key + ' 未切换的根与切前基线不符')
    }
    // A valid archive cannot attest to an earlier root, even on an uncut
    // site. The 0.2.27 baseline predates the classic Mac dual signatures.
    if (before.version === TARGET) await evidence(io, row, prior, before, TARGET)
    check(archive.batchId !== record.batchId, '归档和待撤回批次必须独立')
    pins.set(archiveKey, identity(archive))
    const backup = await pinnedVersion(io, archiveKey, archive)
    check(!(selected && request.mode === 'pause' && !released), key + ' 尚未切换，不能作为停推目标')
    const publishing = request.mode === 'rollout' && request.percent !== undefined && !released
    check(!(selected && request.mode === 'rollout' && !publishing && !released), key + ' 尚未发布，不能单独设置最低版本')
    const hit = selected && (released || publishing)
    const restore = hit && request.mode === 'withdraw'
    let source = released ? await evidence(io, row, original, live, record.version) : null
    if (released) {
      check(candidate?.batchId === record.batchId && candidate.sha256 === source.sha256
        && (row.platform !== 'mac' || candidate.minimumSystemVersion === source.minimumSystemVersion),
        key + ' 已切根的清单与批准候选不一致')
    }
    if (publishing) {
      check(candidate?.batchId === record.batchId && staged.has(key), key + ' 缺少本批待发布的清单')
      source = await evidence(io, row, staged.get(key), candidate, record.version)
    }
    const proof = await evidence(io, row, backup, archive, TARGET, restore ? live.version : undefined, record.artifacts)
    checkPair(row, backup, released ? original : publishing ? staged.get(key) : null)
    if (restore) changes.push({ key, bytes: backup, batchId: archive.batchId })
    items.push({ key, action: hit ? request.mode : 'skip', before: { ...identity(before), version: before.version }, proof, source })
  }
  return { items, controls, changes, stagedElsewhere, stagedRoots }
}

async function prepare({ record, request, staged }, io, writeMode) {
  validate(record, request)
  check(request.mode !== 'archive' || writeMode === 'conditional', '归档制品与清单必须支持条件写入，不能覆盖同名对象')
  const maxTime = (io.now ? io.now() : Date.now()) + 24 * 60 * 60 * 1000
  check(Date.parse(request.effectiveAt) <= maxTime, '生效时间超出客户端接受范围')
  const pins = new Map()
  const { items, controls, changes, stagedElsewhere, stagedRoots } = await inspectRoots({ record, request, staged }, io, pins)
  const uploads = planArchiveAssets(record, request, items, pins)
  const states = []
  const checks = []
  const guards = []
  for (const site of ['xm', 'api']) {
    const key = site + '/service-status.json'
    const pin = record.statuses[site]
    pins.set(key, identity(pin))
    const previous = readStatus(await pinnedVersion(io, key, pin), io.statusKeys)
    check(Date.parse(previous.updatedAt) <= maxTime, '原有保护时间超出客户端接受范围')
    const rows = ROOTS.filter((row) => row.site === site)
    const platforms = rows.filter((row) => items.some((item) => item.key === row.key && item.action === request.mode))
      .map((row) => row.platform)
    if (request.mode === 'archive' || !platforms.length) continue
    const minimum = request.minimumVersion === undefined ? undefined : {
      version: request.minimumVersion, publishedVersions: rows.map((row) => record.roots[row.key].live?.version ?? null),
    }
    const uncut = rows.filter((row) => row.wave === record.wave && record.roots[row.key].live.version !== record.version)
      .map((row) => row.platform)
    const { changed, status } = planBatchStatus({
      site, previous, version: record.version, platforms, mode: request.mode,
      percent: request.percent, minimum, featuresOff: request.featuresOff, uncut,
      restoreVersion: request.mode === 'withdraw' ? TARGET : undefined,
    })
    // A withdrawal or maintenance write may preserve an earlier rollout. Its
    // owner is an independent ledger fact, never inferred from the object writer.
    const ownsRollout = previous.rollout != null && pin.rolloutBatchId === record.batchId
    if (request.percent !== undefined || request.mode === 'pause') {
      check(!previous.rollout || previous.rollout.percent === 100 || ownsRollout,
        site + ' 上批放量归属不明或不是本批，请先处理上批')
      check((request.mode === 'pause' && ownsRollout) || !stagedElsewhere.has(site),
        site + ' 上批清单另有放量比例，请先处理上批')
    }
    if (status.rollout !== previous.rollout && previous.rollout?.percent === 100) {
      check(!rows.some((row) => !platforms.includes(row.platform) && stagedRoots.has(row.key)
        && record.roots[row.key].live.version === previous.rollout.version.trim().replace(/^v/i, '')),
        site + ' 切换放量会重新启用其他平台的清单比例，停止本批操作')
    }
    // v1 does not authenticate featuresOff. Never claim a new switch was signed.
    check(isDeepStrictEqual(status.featuresOff, previous.featuresOff), '缺少独立功能开关签名能力，停止')
    checks.push({ site, key, platforms })
    const guard = { site, platforms, changed }
    for (const field of ['badVersions', 'badVersionPlatforms', 'minimumVersion', 'minimumVersionPlatforms']) {
      if (Object.hasOwn(status, field)) guard[field] = status[field]
    }
    if (status.rollout) {
      const { version, percent, platforms: scope } = status.rollout
      guard.rollout = { version, percent, ...(scope ? { platforms: scope } : {}) }
    }
    guards.push(guard)
    if (changed) {
      check(request.effectiveAt > previous.updatedAt, '新状态时间必须晚于原保护')
      let rolloutBatchId = pin.rolloutBatchId ?? null
      if (status.rollout !== previous.rollout && request.mode === 'withdraw') {
        const owners = new Set(rows.filter((row) => platforms.includes(row.platform)).map((row) => record.roots[row.key].archive.batchId))
        if (previous.rollout && previous.rollout.percent < 100) {
          const oldVersion = previous.rollout.version.trim().replace(/^v/i, '')
          if (oldVersion === TARGET && previous.rollout.percent === 0) owners.add(rolloutBatchId)
          else check(oldVersion === record.version ? ownsRollout : owners.has(rolloutBatchId), site + ' 原放量归属不符')
        }
        rolloutBatchId = owners.size === 1 ? [...owners][0] : null
      } else if (status.rollout !== previous.rollout) rolloutBatchId = record.batchId
      states.push({ key, site, batchId: record.batchId, rolloutBatchId, status: { ...status, updatedAt: request.effectiveAt } })
    }
  }
  const actions = [...uploads, ...states, ...changes]
  const hits = items.filter(({ action }) => action === request.mode).map(({ key }) => key)
  // New, separately approved snapshots for the other wave change the approval
  // digest but cannot change the original operation or detach earlier receipts.
  const initial = items.map(({ key }) => record.roots[key])
  const statuses = checks.map(({ site }) => record.statuses[site])
  const intent = digest({ request, batch: record.batchId, wave: record.wave, version: record.version, initial, statuses, items, states,
    artifacts: record.artifacts })
  const approval = digest({ intent, record, writeMode })
  for (const action of actions) action.token = digest([intent, action.key])
  return { items, controls, hits, actions, checks, guards, pins, digest: approval, intent, writeMode }
}

module.exports = { prepare, stamp, hash, identity, readStatus, withoutSignature, check }
