// Offline, injected object-store interface. No credentials, CLI or default write transport.
const { isDeepStrictEqual } = require('node:util')
const { prepare, stamp, hash, identity, readStatus, withoutSignature, check } = require('./release-batch-plan.cjs')

function verifyOutput(action, bytes, io) {
  const signed = readStatus(bytes, io.statusKeys)
  check(isDeepStrictEqual(withoutSignature(signed), withoutSignature(action.status)), '签后状态和批准计划不同')
}

async function validateResult(io, action, receipt) {
  const confirmed = identity(receipt)
  check(confirmed && confirmed.batchId === action.batchId, '写入回执的批次不符')
  const object = await io.readVersion(action.key, confirmed.versionId)
  check(isDeepStrictEqual(stamp(object), confirmed), '回执与实际对象版本不符')
  if (action.status) verifyOutput(action, object.bytes, io)
  else if (action.asset) check(confirmed.sha256 === action.asset.sha256 && object.bytes.length === action.asset.size, '回读的归档制品与批准原件不符')
  else check(object.bytes.equals(action.bytes), '回读的清单与已验原件不符')
  return confirmed
}

// A write ID resolves through the immutable object-version journal, never through
// a mutable marker next to a root. Only a contiguous prefix may have committed.
async function reconcile(io, plan, review) {
  let completed = 0
  for (const [index, action] of plan.actions.entries()) {
    review.key = plan.actions[completed].key
    const receipt = await io.receipt(action.token)
    if (receipt === null) continue
    check(index === completed, '对象回执顺序冲突')
    const confirmed = await validateResult(io, action, receipt)
    check(confirmed.versionId !== plan.pins.get(action.key)?.versionId, '缺少新对象版本')
    plan.pins.set(action.key, confirmed)
    completed++
  }
  return completed
}

async function reread(io, pins, routes = ['origin'], targets = [], review) {
  const tags = new Map()
  for (const [key, expected] of pins) {
    if (review) review.key = key
    for (const route of routes) {
      const value = await io.read(key, route)
      check(isDeepStrictEqual(value === null ? null : stamp(value), expected), key + ' 对象身份、批次或摘要变化')
      if (route === 'origin' && value !== null && targets.includes(key)) {
        check(typeof value.etag === 'string' && /^"[^"\x00-\x20\x7f]+"$/.test(value.etag), key + ' 缺少可用的强 ETag')
        tags.set(key, value.etag)
      }
    }
  }
  return tags
}

function storageMode(io) {
  check(io.lockName === 'update-feed', '必须持有 update-feed 发布锁')
  check(typeof io.conditionalWrites === 'boolean', '未确认条件写入能力')
  if (io.conditionalWrites) return 'conditional'
  check(io.manualWritesExcluded === true, '仅用锁写入时必须排除同时手工修改')
  return 'locked'
}

async function verifyGuards(io, plan, input) {
  for (const { site, key, platforms } of plan.checks) {
    await reread(io, new Map([[key, plan.pins.get(key)]]), ['origin', 'mirror', 'update'])
    const verdict = await io.verifyClients({
      site, platforms: platforms.slice(), version: input.record.version, mode: input.request.mode,
      status: { ...plan.pins.get(key) },
    })
    check(verdict === true, '未确认目标和非目标客户端的自动、手动检查结果')
  }
}

async function readUpload(io, asset) {
  // Reopen only this package and compare with the preflight digest. Holding
  // all installers for both sites in memory throughout the run is unnecessary.
  const source = await io.readArtifact(asset.site, asset.name)
  check(Buffer.isBuffer(source) && source.length === asset.size, '待归档制品大小已改变')
  const bytes = Buffer.from(source)
  check(hash(bytes) === asset.sha256, '待归档制品摘要已改变')
  return bytes
}

function auditContext(plan, { request, record }) {
  return {
    operationId: request.operationId, operator: request.operator, effectiveAt: request.effectiveAt,
    version: record.version, batchId: record.batchId, digest: plan.digest,
    writeMode: plan.writeMode,
  }
}

async function verifyLedger(io, plan, input, approval) {
  const prior = await io.readOperation(input.request.operationId)
  check(prior === null || prior === plan.intent, '原操作已绑定其他批准范围')
  const review = { key: null }
  try {
    const completed = await reconcile(io, plan, review)
    check(!completed || prior === plan.intent, '原操作回执缺少可信记录')
    const pending = plan.actions.slice(completed)
    const targets = plan.writeMode === 'conditional' ? pending.map(({ key }) => key) : []
    await reread(io, plan.pins, ['origin'], targets, review)
    return { completed, pending }
  } catch (cause) {
    // Only an approved retry bound to a trusted operation can supersede a
    // previous verdict. A preview or a failed initial preflight never writes.
    if (prior !== plan.intent || approval !== plan.digest) throw cause
    const remaining = plan.actions.map(({ key }) => key).filter((key) => key !== review.key)
    await io.audit({
      ...auditContext(plan, input), state: 'L2', phase: 'reverify', written: [], unconfirmed: review.key, remaining,
    })
    throw Error('L2：原操作回执或对象复验失败，停止写入并保留原有保护', { cause })
  }
}

async function execute(io, plan, input, pending) {
  const { request, record } = input
  const audit = auditContext(plan, input)
  for (const action of pending) {
    if (action.status) {
      const signed = await io.signStatus(action.site, structuredClone(action.status))
      action.bytes = Buffer.from(JSON.stringify(signed) + '\n')
      verifyOutput(action, action.bytes, io)
    }
  }
  const written = []
  let unconfirmed = null
  try {
    if (plan.actions.length) {
      check(await io.reserveOperation(request.operationId, plan.intent) === true, '原操作已绑定其他批准范围')
    }
    for (const { key, token, rolloutBatchId } of plan.actions.slice(0, plan.actions.length - pending.length)) {
      const after = plan.pins.get(key)
      await io.audit({ ...audit, state: 'recovered', key, token, rolloutBatchId, after: { ...after } })
    }
    let guarded = false
    for (const action of pending) {
      if (!guarded && !action.status && request.mode === 'withdraw') {
        await verifyGuards(io, plan, input)
        guarded = true
      }
      const { key, token, batchId } = action
      const bytes = action.asset ? await readUpload(io, action.asset) : action.bytes
      const before = plan.pins.get(key)
      const event = { ...audit, key, token, rolloutBatchId: action.rolloutBatchId, before: before && { ...before } }
      await io.audit({ ...event, state: 'pending' })
      // Read this target last. An ETag cannot rule out a same-byte replacement.
      const pins = new Map(plan.pins)
      pins.delete(key)
      pins.set(key, before)
      const conditional = plan.writeMode === 'conditional'
      const tags = await reread(io, pins, ['origin'], conditional ? [key] : [])
      check(storageMode(io) === plan.writeMode, '存储写入能力发生变化')
      const put = { key, token, batchId, bytes: action.asset ? bytes : Buffer.from(bytes),
        expected: before?.versionId ?? null, expectedBatchId: before?.batchId ?? null, expectedSha256: before?.sha256 ?? null }
      unconfirmed = key
      try {
        if (conditional) {
          await io.compareExchange(before ? { ...put, ifMatch: tags.get(key) } : { ...put, ifNoneMatch: '*' })
        } else {
          await io.putUnderLock(put)
        }
      } catch {
        // A timeout may follow a successful commit. Require the exact receipt.
      }
      const after = await validateResult(io, action, await io.receipt(token))
      check(after.versionId !== before?.versionId, '未返回新对象版本')
      plan.pins.set(key, after)
      written.push(key)
      unconfirmed = null
      await io.audit({ ...event, state: 'committed', after: { ...after } })
      await reread(io, new Map([[key, after]]))
    }
    await reread(io, plan.pins)
    if (request.mode === 'archive') {
      const archives = new Map([...plan.pins].filter(([key]) => key.includes('/manifests/') || Object.hasOwn(record.artifacts, key)))
      await reread(io, archives, ['mirror', 'update'])
    } else {
      await verifyGuards(io, plan, input)
      const roots = new Map(plan.items.map(({ key }) => [key, plan.pins.get(key)]))
      await reread(io, roots, ['mirror', 'update'])
    }
    await io.audit({ ...audit, state: 'verified', written: written.slice() })
    return written
  } catch (cause) {
    const remaining = pending.slice(written.length + (unconfirmed ? 1 : 0)).map(({ key }) => key)
    await io.audit({ ...audit, state: 'L2', written: written.slice(), unconfirmed, remaining })
    throw Error('L2：回退或传播尚未确认，保留原有保护并核对对象回执', { cause })
  }
}

async function runReleaseBatch({ request, record, staged }, host, approval) {
  const input = {
    request: structuredClone(request), record: structuredClone(record),
    staged: new Map(Array.from(staged ?? [], ([key, bytes]) => [key, Buffer.from(bytes)])),
  }
  check(typeof host.withReleaseLock === 'function', '缺少发布互斥能力')
  return host.withReleaseLock('update-feed', async (io) => {
    const writeMode = storageMode(io)
    const writer = writeMode === 'conditional' ? 'compareExchange' : 'putUnderLock'
    const methods = ['read', 'readVersion', 'readOperation', 'reserveOperation', 'receipt', writer, 'readArtifact', 'verifyArtifact', 'audit']
    if (input.request.mode !== 'archive') methods.push('verifyClients')
    for (const method of methods) {
      check(typeof io[method] === 'function', '缺少批次能力 ' + method)
    }
    const plan = await prepare(input, io, writeMode)
    const { completed, pending } = await verifyLedger(io, plan, input, approval)
    const { digest, items, hits, controls, guards } = plan
    const untouchedStatuses = ['xm', 'api'].filter((site) => !plan.checks.some((row) => row.site === site))
      .map((site) => site + '/service-status.json')
    const controlEvidence = [...controls, ...untouchedStatuses].map((key) => ({ key, identity: plan.pins.get(key) }))
    const result = { digest, items, hits, controls, controlEvidence, guards, completed, writeMode, remaining: pending.map(({ key }) => key) }
    if (approval === undefined) return result
    check(approval === digest, '批准的批次计划发生变化')
    if (input.request.mode === 'withdraw' && !hits.length) return { ...result, state: 'verified', written: [] }
    const written = await execute(io, plan, input, pending)
    return { ...result, state: 'verified', written, remaining: [], completed: plan.actions.length }
  })
}

module.exports = { runReleaseBatch }
