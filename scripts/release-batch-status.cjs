// Only plan changes to a verified, site-local JSON document. There is no I/O,
// clock or signer here. The caller owns the conditional write and its readback.
const { StatusInputError, applyBadVersions, applyFeaturesOff, applyMinimumVersion, applyRollout, validReleasePlatforms } = require('./service-status.cjs')
const { GUARD_FIELDS, SIGNATURE_FIELD } = require('./service-status-signature.cjs')
const { compareReleaseVersions } = require('./update-release-utils.cjs')

const DESKTOP = ['windows', 'mac']
const LINUX = ['linux-x64', 'linux-arm64']
// Keep the downgrade floor in sync with rollbackFloorVersion in electron/updater.ts.
const ROLLBACK_FLOOR = '0.2.22'
const RELEASE = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/

function check(ok, message) {
  if (!ok) throw new StatusInputError(message)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function looksSigned(key) {
  return /signature|sig$/i.test(key)
}

// Existing files may use a v prefix or a prerelease. Keep the original spelling
// on disk, including the keys in badVersionPlatforms.
function clientVersion(value) {
  const version = typeof value === 'string' ? value.trim().replace(/^v/i, '') : ''
  check(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,40})?$/.test(version), '原状态含客户端不识别的版本号')
  return version
}

function scopeOf(raw) {
  if (raw === undefined) return undefined
  const names = validReleasePlatforms(raw)
  check(names, '原状态的平台范围无效，不能按全平台处理')
  return names
}

function covers(names, target) {
  if (!names || names.includes(target)) return true
  if (target.includes('-')) return names.includes(target.split('-')[0])
  return names.includes(`${target}-x64`) && (target === 'windows' || names.includes(`${target}-arm64`))
}

// Either side can name a whole platform while the other names just one
// architecture. A desktop root has to be installable on all of its packages.
function intersects(scope, hits) {
  return !scope || hits.some((hit) => covers(scope, hit)) || scope.some((name) => covers(hits, name))
}

function batchScope(hits) {
  return hits.length === 2 && hits.every((name) => LINUX.includes(name)) ? ['linux'] : [...hits]
}

// A shared minimum, or an identical rollout within one batch, can be
// extended losslessly. Replacing it must not silently remove another scope.
function mergeScope(raw, requested, same, label) {
  const old = scopeOf(raw)
  if (!same) {
    check(old && old.every((name) => covers(requested, name)), `本站只有一条${label}规则，无法保留批外平台的${label}，停止本批操作`)
    return requested
  }
  const missing = requested.filter((name) => !covers(old, name))
  if (!missing.length) return raw
  const merged = [...raw, ...missing]
  scopeOf(merged)
  return merged
}

function planRollout(next, version, scope, percent, mode) {
  const target = applyRollout(undefined, `${version} ${percent}@${scope.join('|')}`)
  const old = next.rollout
  if (!old) {
    next.rollout = target
    return
  }
  const current = clientVersion(old.version)
  check(current === version || (mode === 'rollout' && compareReleaseVersions(current, version) < 0), '不能停推别的版本或覆盖更新版本的放量规则')
  const active = scopeOf(old.platforms)
  const linux = scope[0].startsWith('linux')
  const sameBatch = current === version && active?.every((name) => name.startsWith('linux') === linux)
  // A shared percentage cannot represent two independent batches. Only an
  // explicit 100% frees the slot. The caller checks manifest staging too.
  check(old.percent === 100 || sameBatch, '本站上批放量尚未完全放开，不能跨批次改写放量规则')
  const same = current === version && old.percent === percent
  let platforms = scope
  if (same && sameBatch) {
    platforms = mergeScope(old.platforms, scope, true, '放量')
  } else if (old.percent < 100) {
    platforms = mergeScope(old.platforms, scope, false, '放量')
  }
  if (same && platforms === old.platforms) return
  check(!Object.keys(old).some(looksSigned), '原放量规则含未知签名，无法安全改写')
  next.rollout = { ...old, ...target, platforms }
}

function planMinimum(next, minimum, site, scope) {
  // Ordered roots: Windows, macOS, then (xm only) Linux x64, arm64. Only
  // explicit null is evidence of a verified absent, non-target Linux root.
  check(isRecord(minimum) && typeof minimum.version === 'string' && RELEASE.test(minimum.version), '最低版本必须是完整版本号')
  const { version, publishedVersions } = minimum
  check(Array.isArray(publishedVersions) && publishedVersions.length === (site === 'xm' ? 4 : 2)
    && [...publishedVersions].every((entry, index) => entry === null
      ? site === 'xm' && index >= 2 && !covers(scope, LINUX[index - 2])
      : typeof entry === 'string' && RELEASE.test(entry)), '设置最低版本需要本站全部已发布清单')
  check(compareReleaseVersions(version, '0.2.20') > 0, '最低版本过早，客户端无法按平台应用')
  applyMinimumVersion(undefined, version, publishedVersions.filter((entry) => entry !== null))
  let platforms = scope
  if (next.minimumVersion) {
    const current = clientVersion(next.minimumVersion)
    check(compareReleaseVersions(current, version) <= 0, '不能降低已有最低版本')
    platforms = mergeScope(next.minimumVersionPlatforms, scope, current === version, '最低版本')
    if (current === version && platforms === next.minimumVersionPlatforms) return
  }
  next.minimumVersion = version
  next.minimumVersionPlatforms = platforms
}

function readWithdrawals(previous, version) {
  const versions = previous.badVersions === undefined ? [] : previous.badVersions
  const map = previous.badVersionPlatforms === undefined ? {} : previous.badVersionPlatforms
  check(Array.isArray(versions) && versions.length <= 100 && isRecord(map), '原撤回名单格式无效或超过客户端上限')
  const known = new Set(versions.map(clientVersion))
  const names = []
  let key
  for (const [raw, platforms] of Object.entries(map)) {
    const id = clientVersion(raw)
    // An orphan would silently turn into a live withdrawal on the next add.
    check(known.has(id), '撤回平台表中存在未列入撤回名单的版本')
    const scope = scopeOf(platforms)
    if (id === version) {
      key ??= raw
      names.push(...scope)
    }
  }
  return { versions, map, listed: known.has(version), key, names }
}

function isWithdrawnFor(withdrawals, hits) {
  return withdrawals.listed && (!withdrawals.key || intersects(withdrawals.names, hits))
}

function assertRestoreAllowed(previous, restoreVersion, hits) {
  // Also check retries whose withdrawal was already written. A restored root
  // would be unusable if the client refused its package or forced it forward.
  check(!isWithdrawnFor(readWithdrawals(previous, restoreVersion), hits), `恢复版本 ${restoreVersion} 已在本批平台被撤回`)
  // A withdrawn or forced 0.2.27 bypasses the rollout just like a manual check.
  check(!isWithdrawnFor(readWithdrawals(previous, '0.2.27'), hits), '0.2.27 已在本批平台被撤回，无法保证不自动升级')
  if (previous.minimumVersion && intersects(scopeOf(previous.minimumVersionPlatforms), hits)) {
    const minimum = clientVersion(previous.minimumVersion)
    check(compareReleaseVersions(restoreVersion, minimum) >= 0, `恢复版本 ${restoreVersion} 低于本批平台的最低版本`)
    check(compareReleaseVersions('0.2.27', minimum) >= 0, '本批最低版本会强制 0.2.27 自动升级')
  }
}

// One legacy v1 slot must protect 0.2.27 and let the withdrawn version out.
// Uncut siblings are provably still on the classic release. No installed
// sibling that is running this batch may lose its own rollout percentage.
function planRecoveryRollout(next, version, restoreVersion, hits, uncut) {
  const old = next.rollout
  const scope = batchScope(hits)
  const target = applyRollout(undefined, `${restoreVersion} 0@${scope.join('|')}`)
  if (!old) {
    next.rollout = target
    return
  }
  const current = clientVersion(old.version)
  check(compareReleaseVersions(current, version) <= 0, '不能覆盖更新版本的放量规则')
  if (current === restoreVersion && old.percent === 0) {
    const merged = mergeScope(old.platforms, scope, true, '放量')
    if (merged === old.platforms) return
    target.platforms = merged
  } else if (old.percent < 100) {
    const active = scopeOf(old.platforms)
    const allowed = current === version ? [...hits, ...uncut] : hits
    check((current === version || current === restoreVersion) && active?.every((name) => covers(allowed, name)),
      '0% 回退会覆盖其他平台或版本的放量，停止本批操作')
  }
  check(!Object.keys(old).some(looksSigned), '原放量规则含未知签名，无法安全改写')
  next.rollout = { ...old, ...target }
}

function planWithdrawal(next, version, hits, current) {
  const { versions, map, listed, key, names } = current
  if (listed && !key) return // A site-wide withdrawal must never be narrowed.
  const missing = hits.filter((name) => !covers(names, name))
  if (!missing.length) return
  const added = applyBadVersions(undefined, `${version}@${batchScope(missing).join('|')}`)
  const platforms = [...(key ? map[key] : []), ...added.platforms[version]]
  scopeOf(platforms)
  if (!listed) {
    check(versions.length < 100, '新增撤回会超过客户端读取的前 100 条')
    next.badVersions = [...versions, version]
  }
  next.badVersionPlatforms = { ...map, [key ?? version]: platforms }
}

function planFeatures(next, features, version, hits) {
  if (!features.length) return
  const rows = next.featuresOff === undefined ? [] : next.featuresOff
  check(Array.isArray(rows) && rows.length <= 32, '原功能开关格式无效或超过客户端上限')
  const additions = []
  for (const name of features) {
    check(typeof name === 'string' && /^[a-z][a-z0-9:-]*$/i.test(name) && !/^(install|launch):opencode$/i.test(name), '事故开关只能填写客户端支持的功能名')
    // Validate one new row through the existing writer, never pass the old
    // array to it: that path collapses duplicate names and drops unknown rows.
    const [row] = applyFeaturesOff(undefined, `${name}@${version}@${hits.join('|')}`)
    let missing = hits
    for (const entry of [...rows, ...additions]) {
      if (typeof entry?.feature !== 'string' || entry.feature.trim().toLowerCase() !== name.toLowerCase()) continue
      if (entry.versions !== undefined) {
        check(Array.isArray(entry.versions) && entry.versions.length > 0 && entry.versions.length <= 20, '原功能开关的版本范围无效')
        if (!entry.versions.map(clientVersion).includes(version)) continue
      }
      const scope = scopeOf(entry.platforms)
      missing = missing.filter((platform) => !covers(scope, platform))
    }
    if (missing.length) additions.push({ ...row, platforms: batchScope(missing) })
  }
  if (!additions.length) return
  check(!Object.hasOwn(next, 'serviceSwitchesSignature') && !Object.hasOwn(next, 'switchesUpdatedAt'), '不能改写已带独立签名或时间戳的功能开关')
  check(rows.length + additions.length <= 32, '事故开关会超过客户端读取的前 32 条')
  next.featuresOff = [...rows, ...additions]
}

/**
 * previous is the verified JSON document, not the client's filtered view.
 * A changed v1 guard loses only its stale signature. The outer writer must
 * advance updatedAt, sign and enforce the final size before a conditional write.
 * A switch-only change leaves the v1 payload and signature untouched.
 */
function planBatchStatus({ site, previous, version, platforms, mode, percent, minimum, featuresOff = [], restoreVersion, uncut = [] }) {
  check((site === 'xm' || site === 'api') && isRecord(previous) && (previous.site === undefined || previous.site === site), '状态必须来自本批指定的站点')
  check(typeof version === 'string' && RELEASE.test(version) && compareReleaseVersions(version, '0.2.20') >= 0, '本批版本号无效或不支持平台范围')
  check(['rollout', 'pause', 'withdraw'].includes(mode), '不支持的批次状态操作')
  check(Array.isArray(platforms) && new Set(platforms).size === platforms.length
    && ([...platforms].every((name) => DESKTOP.includes(name)) || (site === 'xm' && [...platforms].every((name) => LINUX.includes(name)))), '本批平台重复、跨批或不属于本站')
  check(Array.isArray(featuresOff) && (mode === 'withdraw' || !featuresOff.length), '只有撤回时能追加事故功能开关')
  if (restoreVersion !== undefined) {
    check(mode === 'withdraw' && typeof restoreVersion === 'string' && RELEASE.test(restoreVersion), '只能在撤回时指定完整的恢复版本')
    check(compareReleaseVersions(restoreVersion, ROLLBACK_FLOOR) >= 0 && compareReleaseVersions(restoreVersion, version) < 0,
      '恢复版本必须低于本批版本并符合客户端退回下限')
  }
  if (mode === 'rollout') {
    check((percent === undefined && minimum !== undefined) || (Number.isInteger(percent) && percent >= 0 && percent <= 100),
      '放量百分比必须是 0 到 100 的整数')
  } else {
    check(minimum === undefined && (percent === undefined || (mode === 'pause' && percent === 0)), '停推和撤回不接受额外的放量或最低版本变更')
  }
  if (!platforms.length) {
    check(mode === 'withdraw', '放量和停推必须有明确的目标平台')
    return { changed: false, status: previous }
  }

  const withdrawals = readWithdrawals(previous, version)
  if (previous.rollout != null) {
    const { version: oldVersion, percent: oldPercent, platforms: oldScope } = previous.rollout
    check(isRecord(previous.rollout) && Number.isInteger(oldPercent) && oldPercent >= 0 && oldPercent <= 100, '原放量规则无效')
    clientVersion(oldVersion)
    scopeOf(oldScope)
  }
  if (previous.minimumVersion != null) {
    check(RELEASE.test(clientVersion(previous.minimumVersion)), '原最低版本无效')
    scopeOf(previous.minimumVersionPlatforms)
  } else check(previous.minimumVersionPlatforms === undefined, '原最低版本缺失，无法保留平台范围')

  if (restoreVersion !== undefined) assertRestoreAllowed(previous, restoreVersion, platforms)
  const status = { ...previous }
  if (mode === 'withdraw') {
    planWithdrawal(status, version, platforms, withdrawals)
    if (restoreVersion !== undefined) planRecoveryRollout(status, version, restoreVersion, platforms, uncut)
    planFeatures(status, featuresOff, version, platforms)
  } else {
    const scope = batchScope(platforms)
    if (mode === 'rollout') check(!isWithdrawnFor(withdrawals, platforms), '本批包含已撤回的安装包，不能放量')
    if (mode === 'pause' || percent !== undefined) planRollout(status, version, scope, mode === 'pause' ? 0 : percent, mode)
    if (minimum !== undefined) planMinimum(status, minimum, site, scope)
  }
  const guardChanged = GUARD_FIELDS.some((field) => status[field] !== previous[field])
  if (!guardChanged && status.featuresOff === previous.featuresOff) return { changed: false, status: previous }
  check(!Object.keys(previous).some((key) => looksSigned(key) && key !== SIGNATURE_FIELD && key !== 'serviceSwitchesSignature'), '原状态包含未知签名，无法确认变更范围')
  if (guardChanged) delete status[SIGNATURE_FIELD]
  return { changed: true, status }
}

module.exports = { planBatchStatus }
