const assert = require('node:assert/strict')
const test = require('node:test')
const YAML = require('yaml')
const { fakeRelease, archive, desktop, linux, roots, pin, hash } = require('./release-batch.test-support.cjs')
const { runReleaseBatch } = require('./release-batch.cjs')

const xm = 'xm/service-status.json'
const api = 'api/service-status.json'
const view = (fixture) => runReleaseBatch(fixture.input, fixture.host)
const apply = (fixture, plan) => runReleaseBatch(fixture.input, fixture.host, plan.digest)
const read = (fixture, key) => JSON.parse(fixture.objects.get(key).bytes)
const pins = (fixture, keys) => keys.map((key) => pin(fixture.objects.get(key)))
async function rejectBeforeWriting(fixture, pattern, plan) {
  await assert.rejects(plan ? apply(fixture, plan) : view(fixture), pattern)
  assert.deepEqual(fixture.writes, [])
  assert.deepEqual(fixture.signatures, [])
}

test('archives verified installers first and never changes roots, guards, tutorial downloads or GitHub Latest', async () => {
  for (const [wave, keys] of [['desktop', desktop], ['linux', linux]]) {
    const f = fakeRelease({ wave, archiveOnly: true, status: { xm: {
      rollout: { version: '0.2.27', percent: 57, platforms: ['windows'] },
      minimumVersion: '0.2.25', minimumVersionPlatforms: ['mac'],
    } } })
    const anchors = ['tutorial/downloads', 'github/Latest']
    for (const key of anchors) f.replace(key, Buffer.from('0.2.27'), 'published')
    const controls = [...roots, xm, api, ...anchors]
    const saved = pins(f, controls)
    const assets = Object.keys(f.input.record.artifacts)
    assert.equal(assets.length, wave === 'desktop' ? 16 : 2)
    delete f.host.signStatus
    delete f.host.verifyClients
    const plan = await view(f)
    assert.equal(plan.items.length, keys.length)
    assert.equal(plan.controls.length, 6 - keys.length)
    assert.equal(f.writes.length, 0)
    assert.equal((await apply(f, plan)).state, 'verified')
    assert.deepEqual(f.writes.slice(-keys.length), keys.map(archive))
    assert.deepEqual(f.writes.slice(0, assets.length).sort(), assets.sort())
    assert.deepEqual(pins(f, controls), saved)
    for (const key of assets) assert.deepEqual(f.objects.get(key).bytes, f.packages.get(key))
    for (const key of keys) assert.deepEqual(f.objects.get(archive(key)).bytes, f.input.staged.get(key))
    assert.equal((await apply(f, plan)).state, 'verified')
    assert.equal(f.writes.length, keys.length + assets.length)
    assert.equal(f.signatures.length, 0)
  }
})

test('a missing, unapproved or occupied recovery asset aborts before any archive write', async () => {
  for (const failure of ['missing', 'hash', 'unapproved', 'collision', 'dmg-signature', 'wrong-version']) {
    const f = fakeRelease({ archiveOnly: true })
    const key = Object.keys(f.input.record.artifacts).at(-1)
    if (failure === 'missing') f.packages.delete(key)
    if (failure === 'hash') f.packages.get(key)[0] ^= 1
    if (failure === 'unapproved') f.input.record.artifacts['github/Latest'] = f.input.record.artifacts[key]
    if (failure === 'collision') f.replace(key, f.packages.get(key), 'unknown-owner')
    if (failure === 'dmg-signature') f.host.verifyArtifact = async (item) => !item.encodedPath.endsWith('.dmg')
    if (failure === 'wrong-version') f.input.record.version = '1.0.0'
    await rejectBeforeWriting(f, /制品|摘要|归档|对象|签名|版本/)
  }
})

test('correctly signed site manifests cannot disguise identical Windows or Mac packages at the two sites', async () => {
  for (const key of [desktop[2], desktop[3]]) {
    const f = fakeRelease({ archiveOnly: true })
    const bytes = f.manifest(key, '0.2.28', { contentSite: 'xm' })
    f.input.staged.set(key, bytes)
    f.input.record.roots[key].archive.sha256 = hash(bytes)
    for (const [path, value] of Object.entries(f.input.record.artifacts)) {
      const payload = f.packages.get(path)
      value.size = payload.length
      value.sha256 = hash(payload)
    }
    await rejectBeforeWriting(f, /两套包|两站/)
  }
})

test('an archive interrupted after its packages resumes without rewriting a package or promoting the release', async () => {
  const f = fakeRelease({ archiveOnly: true })
  const plan = await view(f)
  const initial = pins(f, [...roots, xm, api])
  const put = f.host.compareExchange
  f.host.compareExchange = async (action) => {
    if (action.key === archive(desktop[0])) throw Error('stop')
    return put(action)
  }
  await assert.rejects(apply(f, plan), /L2/)
  assert.equal(f.writes.length, 16)
  const frozen = pins(f, f.writes)
  f.host.compareExchange = put
  assert.deepEqual((await view(f)).remaining, desktop.map(archive))
  assert.deepEqual((await apply(f, plan)).written, desktop.map(archive))
  assert.deepEqual(pins(f, f.writes.slice(0, 16)), frozen)
  assert.deepEqual(pins(f, [...roots, xm, api]), initial)
})

test('every cut prefix, every authorized subset, old roots stay byte-for-byte on their original versions', async () => {
  for (const [wave, keys, outside] of [['desktop', desktop, linux], ['linux', linux, desktop]]) {
    for (let cuts = 0; cuts <= keys.length; cuts++) {
      for (let mask = 1; mask < (1 << keys.length); mask++) {
        const targets = keys.filter((_, i) => mask & (1 << i))
        const before = keys.map((_, i) => mask & (1 << i) ? '0.2.27' : '0.2.28')
        const f = fakeRelease({ wave, cuts, targets, before, otherVersion: '1.0.0' })
        const hits = keys.slice(0, cuts).filter((key) => targets.includes(key))
        const sites = [...new Set(hits.map((key) => key.split('/')[0] + '/service-status.json'))]
        const unchanged = [...outside, ...keys.filter((key) => !hits.includes(key)), ...[xm, api].filter((key) => !sites.includes(key))]
        const original = pins(f, unchanged)
        const plan = await view(f)
        assert.equal(plan.items.length, keys.length)
        assert.deepEqual(plan.hits, hits)
        assert.deepEqual(f.signatures, [])
        assert.deepEqual(f.writes, [])
        const result = await apply(f, plan)
        assert.equal(result.state, 'verified')
        assert.deepEqual(f.writes, [...sites, ...hits])
        assert.deepEqual(pins(f, unchanged), original)
        for (const key of hits) assert.deepEqual(f.objects.get(key).bytes, f.objects.get(archive(key)).bytes)
        const retry = await view(f)
        assert.equal(retry.digest, plan.digest)
        assert.deepEqual(retry.remaining, [])
        assert.equal((await apply(f, retry)).state, 'verified')
        assert.deepEqual(f.writes, [...sites, ...hits])
        assert.equal(f.signatures.length, sites.length)
      }
    }
  }
})

test('unknown patch first or last, same bytes with another owner or replacement object are never rollback candidates', async () => {
  for (const [wave, keys] of [['desktop', desktop], ['linux', linux]]) {
    for (const index of [0, keys.length - 1]) {
      const f = fakeRelease({ wave, cuts: 0, before: keys.map(() => '0.2.28') })
      const key = keys[index]
      const patch = f.manifest(key, '1.0.1')
      f.input.record.roots[key].live = { ...f.replace(key, patch, 'new-batch'), version: '1.0.1' }
      for (let i = 0; i < 2; i++) await rejectBeforeWriting(f, /版本|批次/)
      assert.deepEqual(read(f, xm).badVersions, [])
      assert.deepEqual(f.objects.get(key).bytes, patch)
    }
    for (const other of [true, false]) {
      const f = fakeRelease({ wave })
      const plan = await view(f)
      const key = keys.at(-1)
      f.replace(key, f.objects.get(key).bytes, other ? 'another-batch' : f.input.record.batchId)
      await rejectBeforeWriting(f, /对象|批次/, plan)
    }
  }
})

test('both sites must keep original Darwin metadata, package signatures and complete archive evidence before any write', async () => {
  for (const key of [desktop[1], desktop[3]]) {
    for (const field of ['live', 'archive']) {
      const f = fakeRelease()
      const object = field === 'live' ? key : archive(key)
      const expected = f.input.record.roots[key][field]
      // Tamper after signing. The 0.2.28 signer already refuses a different Darwin floor.
      const changed = Buffer.from(f.objects.get(object).bytes.toString().replace(expected.minimumSystemVersion, '23.1.2'))
      Object.assign(expected, f.replace(object, changed, expected.batchId))
      await rejectBeforeWriting(f, /Darwin/)
    }
    const f = fakeRelease()
    const late = key.split('/')[0]
    f.host.verifyArtifact = async ({ site, name, version }) => !(site === late && name === 'latest-mac.yml' && version === '0.2.28')
    await rejectBeforeWriting(f, /签名|验签/)
  }
  const f = fakeRelease({ archiveOnly: true })
  f.input.staged.get(desktop.at(-1))[3] ^= 1
  await rejectBeforeWriting(f, /摘要/)
})

test('a single Windows withdrawal verifies both Mac sites, both chips and both signatures before any write', async () => {
  for (const root of [desktop[1], desktop[3]]) {
    for (const chip of [0, 1]) {
      for (const field of ['xingmangSignature', 'xingmangSiteSignature']) {
        const f = fakeRelease({ targets: [desktop[0]] })
        const key = archive(root)
        const doc = YAML.parse(f.objects.get(key).bytes.toString())
        doc.files[chip][field] = Buffer.alloc(64, 8).toString('base64')
        const bytes = Buffer.from(YAML.stringify(doc))
        const pin = f.input.record.roots[root].archive
        Object.assign(pin, f.replace(key, bytes, pin.batchId))
        await rejectBeforeWriting(f, /签名/)
        assert.deepEqual(f.objects.get(key).bytes, bytes)
      }
    }
  }
})

// Keep ledger and object digests consistent so the independent signature
// and Darwin checks must reject the tampered original on their own.
function editPriorManifest(f, key, change) {
  const { before, live } = f.input.record.roots[key]
  const prior = f.versions.get(before.versionId).object
  const doc = YAML.parse(prior.bytes.toString())
  change(doc)
  prior.bytes = Buffer.from(YAML.stringify(doc))
  before.sha256 = hash(prior.bytes)
  if (live.versionId === before.versionId) {
    live.sha256 = before.sha256
    f.objects.get(key).bytes = Buffer.from(prior.bytes)
  }
}

test('both uncut and historical 0.2.28 Mac originals must pass both signatures and Darwin independently of the good backup', async () => {
  for (const key of [desktop[3], desktop[1]]) {
    for (const cuts of [1, 4]) {
      for (const field of ['xingmangSiteSignature', 'xingmangSignature', 'minimumSystemVersion']) {
        const f = fakeRelease({ cuts, targets: [desktop[0]], before: desktop.map(() => '0.2.28') })
        editPriorManifest(f, key, (doc) => {
          if (field === 'minimumSystemVersion') doc.minimumSystemVersion = '23.1.2'
          else delete doc.files.find((file) => file.url.includes('x64'))[field]
        })
        assert.notEqual(f.input.record.roots[key].before.sha256, hash(f.objects.get(archive(key)).bytes))
        await rejectBeforeWriting(f, field === 'minimumSystemVersion' ? /Darwin/ : /签名/)
      }
    }
  }
})

test('an old in-wave 0.2.28 installer still needs its original signature even when it is not a Mac package', async () => {
  for (const [wave, keys] of [['desktop', desktop], ['linux', linux]]) {
    const f = fakeRelease({ wave, before: keys.map(() => '0.2.28') })
    editPriorManifest(f, keys[0], (doc) => { delete doc.files[0].xingmangSiteSignature })
    await rejectBeforeWriting(f, /签名/)
  }
})

test('the classic 0.2.27 Mac baseline does not retroactively require the 0.2.28 dual signatures', async () => {
  for (const cuts of [1, 4]) {
    const f = fakeRelease({ cuts, targets: [desktop[0]] })
    editPriorManifest(f, desktop[3], (doc) => {
      for (const file of doc.files) {
        delete file.xingmangSignature
        delete file.xingmangSiteSignature
      }
    })
    await apply(f, await view(f))
    assert.deepEqual(f.writes, [xm, desktop[0]])
  }
})

test('the approved pre-cut and candidate digests are checked independently of the claimed live snapshot', async () => {
  for (const cuts of [0, 4]) {
    const f = fakeRelease({ cuts })
    const key = desktop.at(-1)
    const live = f.input.record.roots[key].live
    const previous = f.objects.get(key).bytes
    const changed = Buffer.concat([previous, Buffer.from('# silently changed\n')])
    Object.assign(live, f.replace(key, changed, live.batchId))
    await rejectBeforeWriting(f, /切前|候选|批准/)
  }
})

test('the same approved cut is recoverable from all-classic, mixed and all-recovery starting points', async () => {
  for (const [wave, keys] of [['desktop', desktop], ['linux', linux]]) {
    for (const kind of ['old', 'mixed', 'recovery']) {
      const before = keys.map((_, index) => kind === 'recovery' || (kind === 'mixed' && index % 2) ? '0.2.28' : '0.2.27')
      for (let cuts = 1; cuts <= keys.length; cuts++) {
        const f = fakeRelease({ wave, cuts, before })
        const plan = await view(f)
        assert.deepEqual(plan.items.map((item) => item.before.version), before)
        assert.deepEqual(plan.hits, keys.slice(0, cuts))
        const preserved = pins(f, roots.filter((key) => !plan.hits.includes(key)))
        await apply(f, plan)
        assert.deepEqual(pins(f, roots.filter((key) => !plan.hits.includes(key))), preserved)
        for (const key of plan.hits) assert.deepEqual(f.objects.get(key).bytes, f.objects.get(archive(key)).bytes)
      }
    }
  }
})

test('an approved plan does not allow a later replacement of a frozen package, even with identical bytes', async () => {
  const f = fakeRelease()
  const plan = await view(f)
  const key = Object.keys(f.input.record.artifacts).at(-1)
  f.replace(key, f.objects.get(key).bytes, 'other')
  await rejectBeforeWriting(f, /对象|批次/, plan)
})

test('the archive must be visible through the mirror and updater routes after the last successful write', async () => {
  const f = fakeRelease({ archiveOnly: true, wave: 'linux' })
  const plan = await view(f)
  const read = f.host.read
  f.host.read = (key, route) => key === archive(linux[1]) && route === 'mirror' ? null : read(key, route)
  await assert.rejects(apply(f, plan), /L2/)
  assert.equal(f.writes.length, 4)
  f.host.read = read
  assert.deepEqual((await apply(f, plan)).written, [])
})

test('one ledger can archive 0.2.28, stage a direct 0.2.27 to 1.0 rollout and recover a single interrupted cut', async () => {
  const f = fakeRelease({ archiveOnly: true })
  const { request, record, staged } = f.input
  const original = pins(f, roots)
  function committed(key) {
    const entry = f.audits.find((event) => event.state === 'committed' && event.key === key)
    return { ...entry.after, ...(entry.rolloutBatchId ? { rolloutBatchId: entry.rolloutBatchId } : {}) }
  }
  await apply(f, await view(f))
  for (const [key, asset] of Object.entries(record.artifacts)) Object.assign(asset, committed(key))
  Object.assign(record, { version: '1.0.0', batchId: 'desktop-batch-2' })
  Object.assign(request, { mode: 'rollout', operationId: 'stage-1', percent: 25, effectiveAt: '2026-01-03T03:00:00.000Z' })
  for (const key of desktop) {
    const row = record.roots[key]
    Object.assign(row.archive, committed(archive(key)))
    const bytes = f.manifest(key, record.version)
    staged.set(key, bytes)
    row.candidate = { batchId: record.batchId, sha256: hash(bytes) }
    if (key.endsWith('-mac.yml')) row.candidate.minimumSystemVersion = '22.5.0'
  }
  assert.deepEqual((await apply(f, await view(f))).written, [xm, api])
  assert.deepEqual(pins(f, roots), original)
  for (const site of ['xm', 'api']) {
    record.statuses[site] = committed(site + '/service-status.json')
    assert.equal(read(f, site + '/service-status.json').rollout.version, '1.0.0')
  }
  // Simulate the external publisher's first cut. The batch tool never runs a
  // publication workflow or promotes a recovery archive on its own.
  const first = desktop[0]
  record.roots[first].live = { ...f.replace(first, staged.get(first), record.batchId), version: record.version }
  staged.clear()
  Object.assign(request, { mode: 'withdraw', operationId: 'recover-1', effectiveAt: '2026-01-04T03:00:00.000Z' })
  delete request.percent
  const rollback = await view(f)
  assert.deepEqual(rollback.hits, [first])
  assert.deepEqual(rollback.controlEvidence.map((entry) => entry.key), [...linux, api])
  assert.deepEqual((await apply(f, rollback)).written, [xm, first])
  assert.deepEqual(read(f, xm).rollout, { version: '0.2.28', percent: 0, platforms: ['windows'] })
  assert.deepEqual(f.objects.get(first).bytes, f.objects.get(archive(first)).bytes)
  assert.deepEqual(pins(f, roots.slice(1)), original.slice(1))
  assert.deepEqual((await apply(f, await view(f))).written, [])
})

test('a partial or sparse archive scope, a non-conditional store and a forced intermediate update are all rejected', async () => {
  for (const targets of [desktop.slice(0, 3), [desktop[0], desktop[1], , desktop[3]]]) {
    await rejectBeforeWriting(fakeRelease({ archiveOnly: true, targets }), /范围|归档/)
  }
  const f = fakeRelease({ archiveOnly: true })
  f.host.conditionalWrites = false
  f.host.manualWritesExcluded = true
  await rejectBeforeWriting(f, /条件写入/)
  const g = fakeRelease({ mode: 'rollout', otherVersion: '1.0.0' })
  g.input.request.percent = 20
  g.input.request.minimumVersion = '0.2.28'
  await rejectBeforeWriting(g, /最低版本/)
})

test('a preview exposes the exact guard scope before signing, with no unrelated status fields', async () => {
  const f = fakeRelease({ targets: [desktop[3]], status: { api: { privateNote: 'keep this out of the approval' } } })
  const plan = await view(f)
  assert.deepEqual(plan.guards, [{
    site: 'api', platforms: ['mac'], changed: true,
    badVersions: ['1.0.0'], badVersionPlatforms: { '1.0.0': ['mac'] },
    rollout: { version: '0.2.28', percent: 0, platforms: ['mac'] },
  }])
  assert.equal(JSON.stringify(plan).includes('privateNote'), false)
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.signatures, [])
})

test('a digest approval cannot be reused after in-place batch ownership changes between the last read and the put', async () => {
  const f = fakeRelease()
  const plan = await view(f)
  const put = f.host.compareExchange
  f.host.compareExchange = (action) => {
    f.objects.get(action.key).batchId = 'new-batch'
    return put(action)
  }
  await assert.rejects(apply(f, plan), /L2/)
  assert.deepEqual(f.writes, [])
})

test('a failed conditional write at any boundary stops later changes, recovery verifies receipts without undoing protections', async () => {
  for (const [wave, count] of [['desktop', 6], ['linux', 3]]) {
    for (let after = 1; after <= count; after++) {
      const f = fakeRelease({ wave })
      const plan = await view(f)
      const put = f.host.compareExchange
      let interrupted = false
      f.host.compareExchange = async (action) => {
        const stamp = await put(action)
        if (f.writes.length === after) {
          interrupted = true
          throw Error('lost response')
        }
        return stamp
      }
      const getReceipt = f.host.receipt
      f.host.receipt = async (token) => {
        if (interrupted) throw Error('disconnected')
        return getReceipt(token)
      }
      await assert.rejects(apply(f, plan), /L2/)
      assert.equal(f.writes.length, after)
      const signed = pins(f, f.writes.filter((key) => key.endsWith('.json')))
      interrupted = false
      const retry = await view(f)
      assert.equal(retry.remaining.length, count - after)
      assert.equal((await apply(f, plan)).state, 'verified')
      assert.deepEqual(pins(f, f.writes.slice(0, after).filter((key) => key.endsWith('.json'))), signed)
      assert.equal(new Set(f.writes).size, count)
      assert.equal(f.writes.length, count)
    }
  }
})

test('a timed-out write with an exact receipt continues, but a concurrent change halts even after a successful write', async () => {
  for (const race of ['none', 'prior', 'remaining', 'outside']) {
    const f = fakeRelease()
    const plan = await view(f)
    const put = f.host.compareExchange
    f.host.compareExchange = async (action) => {
      const stamp = await put(action)
      if (f.writes.length !== 1) return stamp
      if (race !== 'none') {
        const key = { prior: xm, remaining: desktop.at(-1), outside: linux[0] }[race]
        f.replace(key, f.objects.get(key).bytes, 'concurrent')
      }
      throw Error('lost response')
    }
    if (race === 'none') {
      assert.equal((await apply(f, plan)).state, 'verified')
      assert.equal(f.writes.length, 6)
    } else {
      await assert.rejects(apply(f, plan), /L2/)
      assert.deepEqual(f.writes, [xm])
      assert.ok(f.audits.some((row) => row.key === xm))
    }
  }
})

test('both safety signals and all read paths are mandatory, including after the final write', async () => {
  const f = fakeRelease({ wave: 'linux', cuts: 1 })
  const plan = await view(f)
  const get = f.host.read
  f.host.read = async (key, route) => route === 'mirror' && key === xm ? null : get(key)
  await assert.rejects(apply(f, plan), /L2/)
  assert.deepEqual(f.writes, [xm])
  assert.deepEqual(read(f, xm).badVersionPlatforms['1.0.0'], ['linux-x64'])
  f.host.read = get
  f.host.verifyClients = async () => false
  await assert.rejects(apply(f, plan), /L2/)
  assert.deepEqual(f.writes, [xm])
  f.host.verifyClients = async () => true
  assert.equal((await apply(f, plan)).state, 'verified')
  const original = f.writes.slice()
  f.host.read = async (key, route) => route === 'update' && key === linux[0] ? null : get(key)
  await assert.rejects(apply(f, plan), /L2/)
  assert.deepEqual(f.writes, original)
})

test('a later Linux release on one architecture leaves the earlier wave untouched, even at the same version', async () => {
  for (const [cuts, targets, expected] of [[1, linux, ['linux-x64']], [2, [linux[1]], ['linux-arm64']], [2, linux, ['linux']]]) {
    // The earlier wave has completed its rollout. A partial 20% rule is
    // exercised separately below: it must block the entire write.
    const rollout = { version: '1.0.0', percent: 100, platforms: ['windows', 'mac'] }
    const f = fakeRelease({ wave: 'linux', version: cuts === 1 ? '1.0.1' : '1.0.0', otherVersion: '1.0.0', cuts, targets, status: { xm: { rollout } } })
    const plan = await view(f)
    const controls = [...roots.filter((key) => !plan.hits.includes(key)), api]
    const previous = pins(f, controls)
    await apply(f, plan)
    const status = read(f, xm)
    assert.deepEqual(status.rollout, { version: '0.2.28', percent: 0, platforms: expected })
    assert.deepEqual(status.badVersionPlatforms[f.input.record.version], expected)
    assert.deepEqual(pins(f, controls), previous)
    assert.deepEqual((await apply(f, await view(f))).written, [])
    assert.deepEqual(f.writes, [xm, ...plan.hits])
    assert.equal(f.signatures.length, 1)
    if (cuts === 1) {
      const original = f.writes.slice()
      for (const [version, batchId, suffix] of [['1.0.1', 'other', ''], ['1.0.1', f.input.record.batchId, '\n'], ['1.0.2', 'newer', '']]) {
        f.replace(linux[0], Buffer.concat([f.manifest(linux[0], version), Buffer.from(suffix)]), batchId)
        await assert.rejects(view(f), /对象|摘要|批次/)
        assert.deepEqual(f.writes, original)
      }
    }
  }
})

test('Linux x64 pause is status-only, never replaces an existing desktop rollout or lifts its minimum', async () => {
  const rollout = { version: '1.0.0', percent: 20, platforms: ['windows', 'mac'] }
  const f = fakeRelease({ wave: 'linux', mode: 'pause', targets: [linux[0]], status: { xm: { rollout } } })
  await rejectBeforeWriting(f, /范围|放量|平台/)
  const next = fakeRelease({ wave: 'linux', mode: 'pause', targets: [linux[0]], status: { xm: {
    minimumVersion: '0.2.26', minimumVersionPlatforms: ['windows', 'mac'],
  } } })
  const saved = pins(next, [...roots, api])
  const plan = await view(next)
  await apply(next, plan)
  assert.deepEqual(next.writes, [xm])
  assert.deepEqual(pins(next, [...roots, api]), saved)
  assert.deepEqual(read(next, xm).rollout, { version: '1.0.0', percent: 0, platforms: ['linux-x64'] })
  assert.deepEqual(read(next, xm).minimumVersionPlatforms, ['windows', 'mac'])
})

test('rollout is explicitly scoped, and the release floor still checks all live platform versions', async () => {
  const f = fakeRelease({ mode: 'rollout' })
  f.input.request.percent = 16
  f.input.request.minimumVersion = '1.0.0'
  await rejectBeforeWriting(f, /最低版本|下限/)
  delete f.input.request.minimumVersion
  const plan = await view(f)
  await apply(f, plan)
  assert.deepEqual(f.writes, [xm, api])
  for (const key of [xm, api]) {
    assert.deepEqual(read(f, key).rollout, { version: '1.0.0', percent: 16, platforms: ['windows', 'mac'] })
  }
})

test('fail closed on absent lock, receipts, immutable identity or scope, tampered approval, or mutated signed content', async () => {
  for (const property of ['withReleaseLock', 'compareExchange', 'receipt', 'verifyClients', 'audit']) {
    const f = fakeRelease()
    delete f.host[property]
    await rejectBeforeWriting(f, /能力|缺少/)
  }
  const f = fakeRelease({ targets: [...desktop, linux[0]] })
  await rejectBeforeWriting(f, /范围/)
  const next = fakeRelease()
  const plan = await view(next)
  next.input.request.targets = [desktop[1]]
  await rejectBeforeWriting(next, /批准/, plan)
  const bad = fakeRelease()
  const approved = await view(bad)
  bad.host.signStatus = async (_, value) => bad.sign({ ...value, badVersions: [] })
  await rejectBeforeWriting(bad, /签名|签后/, approved)
})

test('prepare scoped rollout against the approved release candidates before the first switch', async () => {
  const f = fakeRelease({ cuts: 0, mode: 'rollout' })
  const initial = pins(f, roots)
  f.input.request.percent = 20
  await rejectBeforeWriting(f, /待发布/)
  for (const key of desktop) {
    const bytes = f.manifest(key, '1.0.0')
    f.input.staged.set(key, bytes)
    const candidate = { sha256: hash(bytes), batchId: f.input.record.batchId }
    if (key.endsWith('-mac.yml')) candidate.minimumSystemVersion = '22.5.0'
    f.input.record.roots[key].candidate = candidate
  }
  const plan = await view(f)
  assert.deepEqual(plan.hits, desktop)
  assert.deepEqual(plan.remaining, [xm, api])
  await apply(f, plan)
  assert.deepEqual(f.writes, [xm, api])
  assert.deepEqual(pins(f, roots), initial)
  const paused = fakeRelease({ wave: 'linux', cuts: 1, mode: 'pause' })
  await rejectBeforeWriting(paused, /未切换/)
})

test('separate batches, explicit absences, and immutable pre-existing recovery manifests', async () => {
  const f = fakeRelease()
  const row = f.input.record.roots[linux[0]]
  const previous = f.objects.get(linux[0])
  Object.assign(row.live, f.replace(linux[0], previous.bytes, f.input.record.batchId))
  await rejectBeforeWriting(f, /批次/)
  f.objects.delete(linux[0])
  row.live = null
  await rejectBeforeWriting(f, /缺席/)
  row.absent = true
  await view(f)
  const saved = fakeRelease({ archiveOnly: true })
  const key = desktop[0]
  const prior = saved.replace(archive(key), saved.input.staged.get(key), 'frozen')
  saved.input.record.roots[key].archive = prior
  for (const asset of Object.keys(saved.input.record.artifacts)) {
    const bytes = saved.packages.get(asset)
    saved.input.record.artifacts[asset] = { ...saved.replace(asset, bytes, 'frozen'), size: bytes.length }
  }
  const plan = await view(saved)
  await apply(saved, plan)
  assert.deepEqual(saved.writes, desktop.slice(1).map(archive))
  assert.deepEqual(pin(saved.objects.get(archive(key))), prior)
})

test('an approved new control object needs new approval but preserves earlier receipts and scope', async () => {
  const f = fakeRelease({ wave: 'linux' })
  const first = await view(f)
  const put = f.host.compareExchange
  f.host.compareExchange = async (action) => {
    if (action.key === linux[1]) throw Error('unavailable')
    return put(action)
  }
  await assert.rejects(apply(f, first), /L2/)
  f.host.compareExchange = put
  const nextVersion = '1.0.2'
  f.input.record.roots[desktop[0]].live = {
    ...f.replace(desktop[0], f.manifest(desktop[0], nextVersion), 'desktop-fix'), version: nextVersion,
  }
  const numeric = f.replace(api, f.objects.get(api).bytes, 'desktop-republish')
  f.input.record.statuses.api = numeric
  const second = await view(f)
  assert.notEqual(first.digest, second.digest)
  await assert.rejects(apply(f, first), /批准/)
  assert.deepEqual(second.remaining, [linux[1]])
  await apply(f, second)
  assert.deepEqual(f.writes, [xm, ...linux])
  assert.deepEqual(f.signatures, ['xm'])
  f.input.request.targets = [linux[1]]
  await assert.rejects(view(f), /原操作|批准/)
})

test('a confirmed version remains committed in the audit if the next read fails', async () => {
  const f = fakeRelease({ wave: 'linux' })
  const plan = await view(f)
  const get = f.host.read
  f.host.read = async (key, line) => key === xm && f.writes.length ? null : get(key, line)
  await assert.rejects(apply(f, plan), /L2/)
  const last = f.audits.at(-1)
  assert.deepEqual(last.written, [xm])
  assert.deepEqual(last.remaining, linux)
  assert.ok(f.audits.find((e) => e.state === 'committed' && e.after.versionId === f.objects.get(xm).versionId))
  f.host.read = get
  await apply(f, plan)
  assert.deepEqual(f.writes, [xm, ...linux])
  assert.ok(f.audits.find((e) => e.state === 'recovered' && e.key === xm))
})

test('approved re-verification records L2 on loss of a previously verified status, root or receipt journal', async () => {
  for (const lost of [xm, linux[0], 'first-receipt', 'journal', 'history']) {
    const f = fakeRelease({ wave: 'linux', targets: [linux[0]] })
    const plan = await view(f)
    await apply(f, plan)
    assert.equal(f.audits.at(-1).state, 'verified')
    const count = f.audits.length
    if (lost === 'journal') f.receipts.clear()
    else if (lost === 'first-receipt') f.receipts.delete(f.receipts.keys().next().value)
    else if (lost === 'history') f.versions.delete(f.objects.get(xm).versionId)
    else f.objects.delete(lost)
    await assert.rejects(view(f))
    assert.equal(f.audits.length, count)
    await assert.rejects(apply(f, plan), /L2/)
    const incident = f.audits.at(-1)
    assert.equal(f.audits.length, count + 1)
    assert.equal(incident.state, 'L2')
    assert.equal(incident.digest, plan.digest)
    assert.equal(incident.operationId, f.input.request.operationId)
    assert.deepEqual(incident.written, [])
    assert.ok([incident.unconfirmed, ...incident.remaining].includes(lost === linux[0] ? linux[0] : xm))
    assert.deepEqual(f.writes, [xm, linux[0]])
    assert.deepEqual(f.signatures, ['xm'])
  }
})

test('a failed first preflight or an unrelated approval cannot append an incident to the ledger', async () => {
  for (const committed of [false, true]) {
    const f = fakeRelease({ wave: 'linux', targets: [linux[0]] })
    const plan = await view(f)
    if (committed) await apply(f, plan)
    const previous = f.audits.slice()
    f.objects.delete(xm)
    await assert.rejects(apply(f, committed ? { digest: 'other-approval' } : plan))
    assert.deepEqual(f.audits, previous)
    assert.deepEqual(f.writes, committed ? [xm, linux[0]] : [])
    assert.deepEqual(f.signatures, committed ? ['xm'] : [])
  }
})

test('freshness is bounded by the old client clock, including the exact 24-hour limit', async () => {
  const f = fakeRelease()
  const limit = Date.parse(f.input.request.effectiveAt) - 24 * 60 * 60 * 1000
  f.host.now = () => limit
  await view(f)
  f.host.now = () => limit - 1
  await rejectBeforeWriting(f, /时间/)
})

test('all roots already on the recovery version are never refreshed and an invalid floor cannot force a downgrade', async () => {
  for (const [wave, keys] of [['desktop', desktop], ['linux', linux]]) {
    const f = fakeRelease({ wave, cuts: 0, before: keys.map(() => '0.2.28') })
    const plan = await view(f)
    assert.deepEqual(plan.hits, [])
    await apply(f, plan)
    assert.deepEqual(f.writes, [])
    assert.deepEqual(f.signatures, [])
    assert.equal(f.audits.some((row) => row.state === 'pending'), false)
  }
  const f = fakeRelease({ wave: 'linux', targets: [linux[0]], status: { xm: {
    badVersions: ['0.2.28'], badVersionPlatforms: { '0.2.28': ['linux'] },
  } } })
  await rejectBeforeWriting(f, /撤回/)
  const g = fakeRelease({ status: { api: { minimumVersion: '1.0.0', minimumVersionPlatforms: ['mac'] } } })
  await rejectBeforeWriting(g, /最低版本/)
})

test('only trusted absent Linux controls can be skipped while checking the desktop floor', async () => {
  const f = fakeRelease({ mode: 'rollout' })
  f.input.request.percent = 50
  f.input.request.minimumVersion = '1.0.0'
  f.input.record.roots[linux[0]] = { live: null, absent: true }
  f.objects.delete(linux[0])
  await rejectBeforeWriting(f, /最低版本/)
  f.input.record.roots[linux[1]] = { live: null, absent: true }
  await rejectBeforeWriting(f, /对象/)
  f.objects.delete(linux[1])
  await apply(f, await view(f))
  assert.deepEqual(f.writes, [xm, api])
  for (const key of [xm, api]) assert.deepEqual(read(f, key).minimumVersionPlatforms, ['windows', 'mac'])
})

test('read failure and a stale conditional version cannot write, incident switches cannot piggyback on a v1 signature', async () => {
  const f = fakeRelease()
  const get = f.host.read
  f.host.read = async (key) => key === desktop[3] ? Promise.reject(Error('offline')) : get(key)
  await rejectBeforeWriting(f, /offline/)
  const g = fakeRelease()
  g.input.request.featuresOff = ['video-studio']
  await rejectBeforeWriting(g, /独立功能开关签名/)
  const h = fakeRelease()
  const plan = await view(h)
  const put = h.host.compareExchange
  h.host.compareExchange = (action) => {
    h.replace(action.key, h.objects.get(action.key).bytes, 'intervening')
    return put(action)
  }
  await assert.rejects(apply(h, plan), /L2/)
  assert.deepEqual(h.writes, [])
  assert.equal(h.audits.at(-1).unconfirmed, xm)
})

test('an independent manifest rollout blocks the other wave on that site even at 100% or after clearing the rule', async () => {
  for (const [wave, key, platforms] of [
    ['linux', desktop[0], ['windows', 'mac']], ['desktop', linux[1], ['linux']],
  ]) {
    for (const rule of [null, { version: '1.0.0', platforms, percent: 100 }]) {
      const f = fakeRelease({
        wave, mode: 'rollout', otherVersion: '1.0.0', status: { xm: rule ? { rollout: rule } : {} },
      })
      f.input.request.percent = 25
      const current = f.objects.get(key)
      const live = f.input.record.roots[key].live
      Object.assign(live, f.replace(key, Buffer.concat([current.bytes, Buffer.from('\n"stagingPercentage": 25\n')]), current.batchId))
      await rejectBeforeWriting(f, /清单.*比例/)
      assert.deepEqual(f.signatures, [])
      if (wave === 'desktop') {
        f.input.request.targets = desktop.slice(2)
        await apply(f, await view(f))
        assert.deepEqual(f.writes, [api])
      }
    }
  }
})

test('even an explicit 100% in the other wave manifest cannot count as an absent staging rule', async () => {
  for (const mode of ['rollout', 'withdraw']) {
    const rollout = { version: '1.0.0', platforms: ['windows', 'mac'], percent: 100 }
    const f = fakeRelease({ wave: 'linux', mode, otherVersion: '1.0.0', status: { xm: { rollout } } })
    if (mode === 'rollout') f.input.request.percent = 20
    const root = f.objects.get(desktop[0])
    const bytes = Buffer.concat([root.bytes, Buffer.from('\nstagingPercentage: 100\n')])
    Object.assign(f.input.record.roots[desktop[0]].live, f.replace(desktop[0], bytes, root.batchId))
    await rejectBeforeWriting(f, /放量|比例/)
  }
})

test('equal percentages still require the previous batch to finish before writing a new status', async () => {
  const f = fakeRelease({ wave: 'linux', mode: 'rollout', status: { xm: {
    rollout: { version: '1.0.0', percent: 25, platforms: ['windows', 'mac'] },
  } } })
  f.input.request.percent = 25
  await rejectBeforeWriting(f, /上批/)
  assert.deepEqual(f.signatures, [])
})

test('a pause never adds an unapproved architecture when an active sibling shares the percentage', async () => {
  const make = (cuts) => {
    const f = fakeRelease({
      wave: 'linux', cuts, mode: 'pause', targets: [linux[0]],
      status: { xm: { rollout: { version: '1.0.0', platforms: ['linux-arm64'], percent: 25 } } },
    })
    f.input.record.statuses.xm.rolloutBatchId = f.input.record.batchId
    return f
  }
  await rejectBeforeWriting(make(1), /放量/)
  const f = make(2)
  await rejectBeforeWriting(f, /放量/)
  f.input.request.targets = linux
  const inspected = []
  f.host.verifyClients = async ({ platforms }) => { inspected.push(platforms); return true }
  const plan = await view(f)
  assert.deepEqual(plan.hits, linux)
  assert.deepEqual(plan.items.map(({ action }) => action), ['pause', 'pause'])
  assert.deepEqual(f.input.request.targets, linux)
  assert.deepEqual(f.writes, [])
  await apply(f, plan)
  assert.deepEqual(f.writes, [xm])
  assert.deepEqual(inspected, [['linux-x64', 'linux-arm64']])
  assert.deepEqual(read(f, xm).rollout, { version: '1.0.0', percent: 0, platforms: ['linux'] })
})

test('update-feed lock, explicit storage capabilities and no concurrent manual changes are mandatory', async () => {
  for (const options of [
    { lockName: 'other' }, { conditionalWrites: undefined },
    { conditionalWrites: false, manualWritesExcluded: false },
    { conditionalWrites: false, manualWritesExcluded: true, putUnderLock: undefined },
  ]) {
    const f = fakeRelease()
    Object.assign(f.host, options)
    await rejectBeforeWriting(f, /update-feed|条件写入|手工修改|putUnderLock/)
  }
})

test('the target version and digest are checked last and passed to the conditional writer', async () => {
  const f = fakeRelease()
  const get = f.host.read
  let last
  f.host.read = async (key, route) => { last = key; return get(key, route) }
  const put = f.host.compareExchange
  f.host.compareExchange = async (action) => {
    assert.equal(last, action.key)
    const object = f.objects.get(action.key)
    assert.equal(action.expected, object.versionId)
    assert.equal(action.expectedBatchId, object.batchId)
    assert.equal(action.expectedSha256, hash(object.bytes))
    assert.equal(action.ifMatch, object.etag)
    return put(action)
  }
  await apply(f, await view(f))
  assert.equal(f.writes.length, 6)
})

test('a conditional conflict never falls back to a blind write or to a different mode after approval', async () => {
  const f = fakeRelease()
  let fallback = 0
  f.host.manualWritesExcluded = true
  f.host.putUnderLock = async () => { fallback++ }
  f.host.compareExchange = async () => { throw Error('412') }
  const plan = await view(f)
  await assert.rejects(apply(f, plan), /L2/)
  assert.deepEqual(f.writes, [])
  assert.equal(fallback, 0)
  f.host.conditionalWrites = false
  await assert.rejects(apply(f, plan), /批准/)
  assert.deepEqual(f.writes, [])
  assert.equal(fallback, 0)
})

test('a lock-only store requires its own approval, object versions, receipts and a successful readback', async () => {
  const f = fakeRelease({ wave: 'linux' })
  f.host.conditionalWrites = false
  f.host.manualWritesExcluded = true
  delete f.host.compareExchange
  const plan = await view(f)
  assert.equal(plan.writeMode, 'locked')
  await apply(f, plan)
  assert.deepEqual(f.writes, [xm, ...linux])
  const g = fakeRelease()
  g.host.conditionalWrites = false
  g.host.manualWritesExcluded = true
  delete g.objects.get(xm).versionId
  await rejectBeforeWriting(g, /对象版本/)
})

test('the lock-only bucket serializes two approved pauses and rejects the stale second plan before signing', async () => {
  const f = fakeRelease({ wave: 'linux', mode: 'pause', targets: [linux[0]] })
  Object.assign(f.host, { conditionalWrites: false, manualWritesExcluded: true })
  const g = { host: f.host, input: structuredClone(f.input) }
  g.input.request.targets = [linux[1]]
  g.input.request.operationId = 'approved-2'
  const first = await view(f)
  const second = await view(g)
  const [one, two] = await Promise.allSettled([apply(f, first), apply(g, second)])
  assert.deepEqual(f.writes, [xm])
  assert.deepEqual(f.signatures, ['xm'])
  assert.equal(one.value?.state, 'verified')
  assert.match(two.reason?.message, /对象身份/)
  assert.deepEqual(read(f, xm).rollout.platforms, ['linux-x64'])
  assert.equal((await view(f)).completed, 1)
})

// Model an unversioned object even if the adapter and ledger agree on its placeholder.
function setPlaceholder(f, key, record, value) {
  const stored = f.versions.get(record.versionId)
  const active = f.objects.get(key)
  if (active.versionId === record.versionId) active.versionId = value
  f.versions.delete(record.versionId)
  stored.object.versionId = value
  record.versionId = value
  f.versions.set(value, stored)
}

test('a sentinel version never identifies a live or historical object, even in a matching ledger', async () => {
  for (const field of ['live', 'before']) {
    for (const id of ['null', 'NULL', 'undefined']) {
      const f = fakeRelease({ wave: 'linux' })
      setPlaceholder(f, linux[0], f.input.record.roots[linux[0]][field], id)
      const versions = []
      const get = f.host.readVersion
      f.host.readVersion = async (key, version) => {
        versions.push(version)
        return get(key, version)
      }
      await rejectBeforeWriting(f, /对象版本|对象身份/)
      assert.ok(!versions.includes(id))
    }
  }
})

test('a sentinel from the current or historical store stops preflight even with a valid ledger', async () => {
  for (const field of ['live', 'before']) {
    const f = fakeRelease({ wave: 'linux' })
    const { before } = f.input.record.roots[linux[0]]
    const object = field === 'live' ? f.objects.get(linux[0]) : f.versions.get(before.versionId).object
    object.versionId = 'null'
    await rejectBeforeWriting(f, /对象版本/)
  }
})

test('a sentinel in a receipt or post-write historical read stops before either root, including on retry', async () => {
  for (const field of ['receipt', 'history']) {
    const f = fakeRelease({ wave: 'linux' })
    const plan = await view(f)
    const put = f.host.compareExchange
    f.host.compareExchange = async (action) => {
      const receipt = await put(action)
      if (action.key === xm) {
        if (field === 'receipt') setPlaceholder(f, xm, receipt, 'null')
        else f.versions.get(receipt.versionId).object.versionId = 'null'
      }
      return receipt
    }
    await assert.rejects(apply(f, plan), (error) => /L2/.test(error.message) && /对象版本|对象身份/.test(error.cause?.message))
    assert.equal(f.audits.at(-1).unconfirmed, xm)
    await assert.rejects(view(f), /对象版本|对象身份/)
    assert.deepEqual(f.writes, [xm])
  }
})

test('creating archives requires If-None-Match star, overwrites require a live ETag', async () => {
  const f = fakeRelease({ wave: 'linux', archiveOnly: true })
  const put = f.host.compareExchange
  f.host.compareExchange = async (action) => {
    assert.equal(action.ifNoneMatch, '*')
    assert.equal(action.expected, null)
    assert.equal(action.ifMatch, undefined)
    return put(action)
  }
  await apply(f, await view(f))
  assert.equal(f.writes.length, 4)
  const g = fakeRelease()
  delete g.objects.get(xm).etag
  await rejectBeforeWriting(g, /ETag/)
})

test('a partial rule must belong to this exact batch even if the version and platforms match', async () => {
  for (const rolloutBatchId of ['linux-batch-0', undefined, 'linux-batch-1']) {
    const f = fakeRelease({ wave: 'linux', mode: 'rollout', cuts: 0, status: { xm: {
      rollout: { version: '1.0.0', percent: 25, platforms: ['linux'] },
    } } })
    f.input.request.percent = 75
    const current = f.objects.get(xm)
    f.input.record.statuses.xm = f.replace(xm, current.bytes, 'unrelated-status-maintenance')
    if (rolloutBatchId) f.input.record.statuses.xm.rolloutBatchId = rolloutBatchId
    for (const key of linux) {
      const bytes = f.manifest(key, '1.0.0')
      f.input.staged.set(key, bytes)
      f.input.record.roots[key].candidate = { batchId: f.input.record.batchId, sha256: hash(bytes) }
    }
    if (rolloutBatchId === f.input.record.batchId) {
      await apply(f, await view(f))
      assert.deepEqual(f.writes, [xm])
      assert.equal(read(f, xm).rollout.percent, 75)
      assert.equal(f.audits.find((e) => e.state === 'committed').rolloutBatchId, rolloutBatchId)
    } else {
      await rejectBeforeWriting(f, /放量归属/)
    }
  }
})

test('a cross-batch pause cannot bypass the manifest rollout check', async () => {
  const f = fakeRelease({
    wave: 'linux', mode: 'pause', targets: [linux[0]], otherVersion: '1.0.0',
    status: { xm: { rollout: { version: '1.0.0', percent: 100, platforms: ['windows', 'mac'] } } },
  })
  const key = desktop[0]
  const current = f.objects.get(key)
  const bytes = Buffer.concat([current.bytes, Buffer.from('\nstagingPercentage: 20\n')])
  Object.assign(f.input.record.roots[key].live, f.replace(key, bytes, current.batchId))
  await rejectBeforeWriting(f, /清单.*比例/)
})

test('a withdrawal cannot steal a partial legacy rollout slot from a different wave', async () => {
  const rollout = { version: '1.0.0', percent: 25, platforms: ['windows', 'mac'] }
  const f = fakeRelease({ wave: 'linux', otherVersion: '1.0.0', status: { xm: { rollout } } })
  f.input.record.statuses.xm.rolloutBatchId = 'desktop-batch-7'
  const before = pins(f, [...roots, xm, api])
  await rejectBeforeWriting(f, /放量/)
  assert.deepEqual(read(f, xm).rollout, rollout)
  assert.deepEqual(pins(f, [...roots, xm, api]), before)
})

test('a minimum-only write on a released platform preserves the original rollout, including its owner', async () => {
  const rollout = { version: '1.0.0', percent: 25, platforms: ['windows', 'mac'] }
  const f = fakeRelease({ wave: 'linux', mode: 'rollout', targets: [linux[1]], otherVersion: '1.0.0', status: { xm: { rollout } } })
  f.input.record.statuses.xm.rolloutBatchId = 'desktop-batch-7'
  f.input.request.minimumVersion = '0.2.27'
  const plan = await view(f)
  await apply(f, plan)
  await apply(f, plan)
  assert.deepEqual(f.writes, [xm])
  assert.deepEqual(read(f, xm).rollout, rollout)
  assert.deepEqual(read(f, xm).minimumVersionPlatforms, ['linux-arm64'])
  for (const state of ['committed', 'recovered']) {
    assert.equal(f.audits.find((e) => e.key === xm && e.state === state).rolloutBatchId, 'desktop-batch-7')
  }
})

test('an interrupted first wave replaces only the installed portion of its prior signed rollout with a recovery hold', async () => {
  const rollout = { version: '1.0.0', percent: 15, platforms: ['windows', 'mac'] }
  const f = fakeRelease({ cuts: 1, status: { xm: { rollout }, api: { rollout } } })
  f.input.record.statuses.xm.rolloutBatchId = f.input.record.batchId
  const before = pins(f, [...roots.slice(1), api])
  const plan = await view(f)
  await apply(f, plan)
  assert.deepEqual(f.writes, [xm, desktop[0]])
  assert.deepEqual(read(f, xm).rollout, { version: '0.2.28', percent: 0, platforms: ['windows'] })
  assert.deepEqual(read(f, xm).badVersionPlatforms, { '1.0.0': ['windows'] })
  assert.deepEqual(pins(f, [...roots.slice(1), api]), before)
  assert.equal(f.audits.find((e) => e.key === xm && e.state === 'committed').rolloutBatchId, 'recovery-28')
  const unapproved = fakeRelease({ cuts: 2, targets: [desktop[0]], status: { xm: { rollout } } })
  unapproved.input.record.statuses.xm.rolloutBatchId = unapproved.input.record.batchId
  await rejectBeforeWriting(unapproved, /放量/)
})

test('a successful 0% write cannot expose a hidden staging rule on an unrelated platform', async () => {
  const rollout = { version: '1.0.0', percent: 100, platforms: ['windows', 'mac'] }
  const f = fakeRelease({ wave: 'linux', otherVersion: '1.0.0', status: { xm: { rollout } } })
  const key = desktop[0]
  const root = f.objects.get(key)
  const bytes = Buffer.concat([root.bytes, Buffer.from('\nstagingPercentage: 12\n')])
  Object.assign(f.input.record.roots[key].live, f.replace(key, bytes, root.batchId))
  await rejectBeforeWriting(f, /放量/)
})

test('losing the lock or the manual-change exclusion mid-run stops before the next put', async () => {
  for (const conditionalWrites of [true, false]) {
    const f = fakeRelease()
    Object.assign(f.host, { conditionalWrites, manualWritesExcluded: true })
    const audit = f.host.audit
    f.host.audit = async (event) => {
      await audit(event)
      if (event.state === 'pending' && event.key === api) {
        if (conditionalWrites) f.host.lockName = 'lost'
        else f.host.manualWritesExcluded = false
      }
    }
    await assert.rejects(apply(f, await view(f)), /L2/)
    assert.deepEqual(f.writes, [xm])
    assert.equal(f.audits.at(-1).unconfirmed, null)
    assert.equal(f.audits.at(-1).remaining[0], api)
  }
})
