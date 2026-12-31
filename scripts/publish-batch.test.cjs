const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')
const { releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')
const { debFileName } = require('./linux-artifact-names.cjs')
const { approvedRecord, rollbackBatch, dispatch } = require('./rollback-release.cjs')

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const dual = 'xm/developer-id/latest-mac.yml'
const desktop = ['xm/latest.yml', 'xm/latest-mac.yml', dual, 'api/latest.yml', 'api/latest-mac.yml']
const linux = ['xm/latest-linux.yml', 'xm/latest-linux-arm64.yml']
const archiveKey = (key, version = '0.2.28') => key.replace(/latest[^/]*$/, 'manifests/' + version + '/$&')
const bucketKey = key => key.replace(/^xm\//, 'xingmang-manager/').replace(/^api\//, 'xingmang-manager-api/')

test('freezes the signed batch outside storage before the first status or manifest switch', () => {
  const { jobs } = YAML.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish-release.yml'), 'utf8'))
  const { steps } = jobs.publish
  const find = name => steps.findIndex(s => s.name?.includes(name))
  const stamp = find('Stamp the release batch')
  const freeze = find('Freeze the rollback record')
  const save = find('Retain the rollback record')
  const publish = find('Publish the frozen batch')
  assert.ok(stamp >= 0 && stamp < find('Sign the Windows update manifest'))
  assert.ok(find('Decide how far') < find('Bind the rollout') && find('Bind the rollout') < find('Sign the release guard'))
  assert.ok(freeze > find('Sign the release guard') && freeze < save && save < publish)
  assert.ok(publish < find('Re-verify the published Windows'))
  for (const i of [stamp, find('Bind the rollout'), freeze, save, publish]) {
    assert.match(steps[i].if, /!startsWith\(env.PACKAGE_VERSION, '0\.'\)/)
    assert.doesNotMatch(JSON.stringify(steps[i]), /XINGMANG_UPDATE_SIGNING_KEY/)
    assert.equal(steps[i]['continue-on-error'], undefined)
  }
  for (const i of [find('Publish the update manifests'), find('Upload the rollout')]) {
    assert.match(steps[i].if, /[^!]startsWith\(env.PACKAGE_VERSION, '0\.'\)/)
  }
  assert.match(steps[freeze].env.ROLLBACK_ARCHIVES, /vars\.ROLLBACK_ARCHIVES/)
  assert.equal(steps[freeze].env.ROLLBACK_RECORD, '${{ vars.ROLLBACK_RECORD }}')
  assert.equal(steps[freeze].env.ROLLBACK_LEGACY, '${{ vars.ROLLBACK_LEGACY }}')
  assert.ok(!Object.hasOwn(steps[publish].env, 'ROLLBACK_LEGACY'))
  assert.ok(!Object.hasOwn(steps[publish].env, 'ROLLBACK_RECORD'))
  const decide = steps[find('Decide how far')].run
  assert.match(decide, /developer-id\/latest-mac\.yml/)
  assert.ok(decide.indexOf('developer-id/latest-mac.yml') < decide.indexOf('release-rollout.cjs plan'))
  assert.match(steps[save].uses, /^actions\/upload-artifact@[0-9a-f]{40}$/)
  assert.equal(steps[save].with['if-no-files-found'], 'error')
  assert.match(steps[save].with.path, /\/ROLLBACK_RECORD\.json$/)
  assert.match(steps[publish].env.RECORD_SHA256, /steps\.freeze\.outputs\.sha256/)
  assert.equal(jobs.archive.steps.some(s => s.run?.includes('publish-batch.cjs')), false)
})

function manifest(key, version) {
  const windows = key.endsWith('/latest.yml')
  const mac = key.endsWith('-mac.yml')
  const names = key === dual ? developerIdArtifactNames : releaseArtifactNames
  const files = (mac ? ['arm64', 'x64'] : ['x64']).map(arch => {
    const url = mac ? names(version, arch).zip : windows ? 'XingMang-AI-Manager-' + version + '-Setup.exe'
      : debFileName(version, key.includes('arm64') ? 'arm64' : 'x64')
    return { url, size: 100, sha512: createHash('sha512').update(key + url).digest('base64') }
  })
  return Buffer.from(YAML.stringify({
    version, files, path: files[0].url, sha512: files[0].sha512,
    ...(key === dual ? { xingmangDeveloperIdSha1: 'A'.repeat(40) } : {}),
  }))
}

function fixture(t, selected = desktop.slice(0, 3), version = '1.0.0') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-batch-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const files = new Map()
  const writes = []
  const feeds = []
  const archives = {}
  const env = {
    PACKAGE_VERSION: version, GITHUB_RUN_ID: '982', GITHUB_RUN_ATTEMPT: '2',
    GITHUB_SHA: 'a'.repeat(40),
    SITES: 'xm', RUNNER_TEMP: directory, DEVELOPER_ID: String(selected.includes(dual)),
    PLATFORMS: selected.includes(linux[0]) ? 'linux' : selected.includes(dual)
      ? selected.includes('xm/latest.yml') ? 'both' : 'macos' : 'windows',
    GITHUB_STEP_SUMMARY: path.join(directory, 'summary'), GITHUB_OUTPUT: path.join(directory, 'output'),
  }
  const local = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true })
    fs.writeFileSync(path.join(directory, file), contents)
  }
  function put(key, body, id = 'original-' + files.size) {
    files.set(key, { body, id, etag: '"' + sha(body) + '"' })
    return { id, sha256: sha(body) }
  }
  for (const key of [...desktop, ...linux]) {
    const name = path.basename(key)
    const old = manifest(key, '0.2.27')
    if (key !== dual) {
      put(key, old)
      local(key.startsWith('api/') ? 'excluded-api-before-' + name : 'rollout-live/' + name, old)
    }
    const backup = archiveKey(key)
    archives[bucketKey(backup)] = put(backup, manifest(key, '0.2.28'))
    if (selected.includes(key)) local((key === dual ? 'release-artifacts-developer-id/' : 'release-artifacts/') + name, manifest(key, env.PACKAGE_VERSION))
  }
  for (const site of ['xm', 'api']) {
    const status = Buffer.from(JSON.stringify({ site, fixtureSigned: true, updatedAt: '2026-10-01T00:00:00.000Z', badVersions: ['0.2.20'], rollout: { version: '1.0.0', percent: 0 } }))
    put(site + '/service-status.json', status)
    local(site === 'xm' ? 'rollout-current.json' : 'excluded-api-before-service-status.json', status)
  }
  env.ROLLBACK_ARCHIVES = JSON.stringify(archives)
  const io = {
    read: key => files.get(key) ?? null,
    write(key, body, id, previous) {
      assert.deepEqual(previous, io.read(key))
      writes.push(key)
      put(key, body, id)
    },
    verifyManifest: (site, name, bytes) => assert.ok(bytes.length > 0 && name.endsWith('.yml')),
    verifyArchive: (site, name, bytes) => assert.equal(YAML.parse(bytes.toString()).version, '0.2.28'),
    verifyStatus: status => assert.equal(status.fixtureSigned, true),
    verifyFeed(key, bytes) {
      assert.deepEqual(files.get(key).body, bytes)
      feeds.push(key)
    },
  }
  const { stamp, bindStatus, freeze, publish } = require('./publish-batch.cjs')
  function prepare() {
    stamp({ directory, env })
    bindStatus({ directory, env })
    // 只模拟签名步骤。脚本不得自行调用签名或改动已经核定的清单。
    for (const [name, folder] of [['XM_MAC_SHA256', 'release-artifacts'], ['XM_DEVELOPER_ID_SHA256', 'release-artifacts-developer-id']]) {
      const file = path.join(directory, folder, 'latest-mac.yml')
      if (fs.existsSync(file)) env[name] = sha(fs.readFileSync(file))
    }
    const file = path.join(directory, 'rollout-status.json')
    const status = JSON.parse(fs.readFileSync(file))
    assert.equal(status.rollout.percent, 0)
    local('rollout-status.json', JSON.stringify({ ...status, fixtureSigned: true }))
  }
  const args = { directory, env, io }
  const record = () => fs.readFileSync(path.join(directory, 'ROLLBACK_RECORD.json'), 'utf8')
  async function save() {
    await freeze(args)
    env.RECORD_SHA256 = fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').match(/^sha256=([a-f0-9]{64})$/m)[1]
    assert.equal(env.RECORD_SHA256, sha(record()))
    assert.deepEqual(writes, [])
    return JSON.parse(record())
  }
  return { directory, env, io, files, writes, feeds, local, prepare, record, save, publish: () => publish(args) }
}

function resumeFrom(f, previous) {
  f.env.GITHUB_RUN_ID = String(Number(previous.env.GITHUB_RUN_ID) + 1)
  f.env.ROLLBACK_RECORD = previous.record()
  for (const [key, obj] of previous.files) {
    f.files.set(key, obj)
    if (key === 'xm/service-status.json') f.local('rollout-current.json', obj.body)
    if (key.startsWith('api/') && !key.includes('/manifests/')) f.local('excluded-api-before-' + path.basename(key), obj.body)
    if (key.startsWith('xm/') && !key.includes('/manifests/') && key.endsWith('.yml')) {
      f.local('rollout-live/' + key.slice(3), obj.body)
    }
  }
}

function rollbackFixture(f, platforms) {
  const env = {
    ROLLBACK_RECORD: f.record(), RECORD_SHA256: f.env.RECORD_SHA256,
    BATCH_ID: JSON.parse(f.record()).releaseBatchId, BAD_VERSION: f.env.PACKAGE_VERSION, TO_VERSION: '0.2.28',
    SITES: 'xm', PLATFORMS: platforms,
  }
  const official = JSON.parse(f.record()).roots['xm/mac'].developerId
  if (official.carriedFrom) env.XM_LIVE_DEVELOPER_ID_SHA256 = official.before.sha256
  const request = dispatch(env)
  const record = approvedRecord(env, request)
  const io = { ...f.io, sign: status => ({ ...status, fixtureSigned: true }), verifyLiveMac: f.io.verifyManifest }
  return rollbackBatch({ record, scope: request.scope, io })
}

for (const [initial, added] of [[desktop.slice(0, 1), desktop.slice(1, 3)], [desktop.slice(1, 3), desktop.slice(0, 1)]]) {
  test('retains the approved original when adding ' + added.join(', ') + ' and rolls back only authorized platforms', async t => {
    const first = fixture(t, initial)
    first.prepare()
    await first.save()
    await first.publish()
    const f = fixture(t, added)
    resumeFrom(f, first)
    f.prepare()
    await f.save()
    delete f.env.ROLLBACK_RECORD
    await f.publish()
    assert.deepEqual(f.writes.filter(key => desktop.includes(key)).sort(), [...added].sort())
    for (const key of initial) {
      assert.deepEqual(f.files.get(key), first.files.get(key))
      assert.ok(!f.writes.includes(archiveKey(key, '1.0.0')))
    }
    for (const group of [initial, added]) {
      f.writes.length = 0
      const platforms = group.includes(dual) ? 'mac' : 'windows'
      await rollbackFixture(f, platforms)
      assert.deepEqual(f.writes, ['xm/service-status.json', ...group])
      for (const key of group) assert.deepEqual(f.files.get(key).body, f.files.get(archiveKey(key)).body)
      if (group === initial) for (const key of added) assert.equal(YAML.parse(f.files.get(key).body.toString()).version, '1.0.0')
      f.writes.length = 0
      await rollbackFixture(f, platforms)
      assert.deepEqual(f.writes, [])
    }
  })
}

test('requires the previous approved commit and both exact Mac originals before adding Windows', async t => {
  const first = fixture(t, desktop.slice(1, 3))
  first.prepare()
  await first.save()
  await first.publish()
  function addingWindows() {
    const f = fixture(t, [desktop[0]])
    resumeFrom(f, first)
    f.prepare()
    return f
  }
  const control = await addingWindows().save()
  assert.equal(control.roots['xm/mac'].carriedFrom, JSON.parse(first.record()).releaseBatchId)
  assert.equal(control.roots['xm/mac'].developerId.carriedFrom, control.roots['xm/mac'].carriedFrom)
  assert.ok(control.roots['xm/windows'].published)
  for (const change of [
    f => { delete f.env.ROLLBACK_RECORD },
    f => { f.env.GITHUB_SHA = 'c'.repeat(40) },
    f => { f.files.set(dual, { ...f.files.get(dual), id: 'wrong' }) },
    f => f.local('rollout-live/developer-id/latest-mac.yml', manifest(dual, '0.2.28')),
    f => {
      const key = desktop[1]
      const body = Buffer.concat([f.files.get(key).body, Buffer.from('\n')])
      f.files.set(key, { ...f.files.get(key), body })
      f.local('rollout-live/latest-mac.yml', body)
    },
    f => { f.files.delete(dual); fs.unlinkSync(path.join(f.directory, 'rollout-live', 'developer-id', 'latest-mac.yml')) },
  ]) {
    const f = addingWindows()
    change(f)
    await assert.rejects(f.save)
    assert.deepEqual(f.writes, [])
  }
})

test('checks the served Developer ID feed against the origin on both freeze and publish', async t => {
  for (const after of [false, true]) {
    const f = fixture(t)
    f.prepare()
    if (after) await f.save()
    f.local('rollout-live/developer-id/latest-mac.yml', manifest(dual, '1.0.0'))
    await assert.rejects(after ? f.publish : f.save, /源站/)
    assert.deepEqual(f.writes, [])
  }
})

// v0.2.27 used s3 cp without object-id for both the root and its versioned copy.
// Its Mac YAML was not signed by the manifest signer. The recovery archives are newer.
function classicFixture(t, selected, baseline = '0.2.27') {
  const f = fixture(t, selected)
  const approvals = {}
  function put(key, body) {
    const etag = '"' + sha(body).slice(0, 32) + '"'
    const lastModified = new Date(1796400000000 + Object.keys(approvals).length * 1000).toISOString()
    f.files.set(key, { body, etag, lastModified })
    approvals[bucketKey(key)] = { etag, lastModified, sha256: sha(body) }
  }
  for (const key of [...desktop, ...linux]) {
    if (key === dual) continue
    const { body } = f.files.get(baseline === '0.2.27' ? key : archiveKey(key))
    put(key, body)
    if (baseline === '0.2.27') put(archiveKey(key, baseline), body)
    else f.local(key.startsWith('api/') ? 'excluded-api-before-' + path.basename(key) : 'rollout-live/' + path.basename(key), body)
  }
  for (const site of ['xm', 'api']) {
    const status = JSON.parse(f.files.get(site + '/service-status.json').body)
    delete status.site
    const bytes = Buffer.from(JSON.stringify(status))
    put(site + '/service-status.json', bytes)
    f.local(site === 'api' ? 'excluded-api-before-service-status.json' : 'rollout-current.json', bytes)
  }
  f.env.ROLLBACK_LEGACY = JSON.stringify(approvals)
  const archives = JSON.parse(f.env.ROLLBACK_ARCHIVES)
  if (!selected?.includes(linux[0])) {
    for (const key of linux) delete archives[bucketKey(archiveKey(key))]
  }
  assert.equal(Object.keys(archives).length, selected?.includes(linux[0]) ? 7 : 5)
  f.env.ROLLBACK_ARCHIVES = JSON.stringify(archives)
  const verify = f.io.verifyManifest
  f.io.verifyManifest = (site, name, body) => {
    if (name === 'latest-mac.yml') assert.notEqual(YAML.parse(body.toString()).version, '0.2.27')
    verify(site, name, body)
  }
  return f
}

async function firstRelease(t, selected, baseline = '0.2.27') {
  const f = classicFixture(t, selected, baseline)
  const { inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  f.env.ROLLBACK_LEGACY = copiedLegacyLine(await inspectLegacy(f.io))
  f.prepare()
  await f.save()
  await f.publish()
  return f
}

function followingRelease(t, previous, selected, version = '1.0.1') {
  const { planReleaseRollout } = require('./release-rollout.cjs')
  const { applyStatusChanges } = require('./service-status.cjs')
  const f = fixture(t, selected, version)
  resumeFrom(f, previous)
  f.env.ROLLBACK_LEGACY = previous.env.ROLLBACK_LEGACY
  f.env.GITHUB_SHA = version === previous.env.PACKAGE_VERSION ? previous.env.GITHUB_SHA : 'b'.repeat(40)
  f.prepare()
  const current = JSON.parse(fs.readFileSync(path.join(f.directory, 'rollout-status.json')))
  const live = new Map()
  for (const key of [...desktop.slice(0, 3), ...linux]) {
    if (f.files.has(key)) live.set(key.slice(3), YAML.parse(f.files.get(key).body.toString()).version)
  }
  const publishing = selected.filter(key => key !== dual).map(key => key.slice(3))
  const { input } = planReleaseRollout({ version, percent: 20, current, publishing, live })
  if (input !== null) f.local('rollout-status.json', JSON.stringify(applyStatusChanges(current, { rollout: input })))
  return f
}

for (const [name, selected] of [['windows', [desktop[0]]], ['mac', desktop.slice(1, 3)], ['both', desktop.slice(0, 3)]]) {
  for (const baseline of ['0.2.27', '0.2.28']) {
    test('publishes the next approved version for ' + name + ' after upgrading from ' + baseline, async t => {
      const first = await firstRelease(t, selected, baseline)
      const f = followingRelease(t, first, selected)
      const record = await f.save()
      assert.equal(record.badVersion, '1.0.1')
      assert.notEqual(record.commit, JSON.parse(first.record()).commit)
      delete f.env.ROLLBACK_RECORD
      delete f.env.ROLLBACK_LEGACY
      await f.publish()
      assert.equal(JSON.parse(f.files.get('xm/service-status.json').body).rollout.percent, 20)
      for (const key of selected) assert.equal(YAML.parse(f.files.get(key).body.toString()).version, '1.0.1')
      assert.deepEqual(f.writes.sort(), ['xm/service-status.json', ...selected, ...selected.map(key => archiveKey(key, '1.0.1'))].sort())
      f.writes.length = 0
      await rollbackFixture(f, 'windows,mac')
      assert.deepEqual(f.writes, ['xm/service-status.json', ...selected])
      for (const key of selected) assert.deepEqual(f.files.get(key).body, first.files.get(archiveKey(key)).body)
    })
  }
}

for (const [initial, added] of [[desktop.slice(0, 3), linux], [linux, desktop.slice(0, 3)]]) {
  test('publishes the other batch after ' + initial[0] + ' without replacing its approved originals', async t => {
    const first = await firstRelease(t, initial)
    const f = followingRelease(t, first, added, '1.0.0')
    const record = await f.save()
    delete f.env.ROLLBACK_RECORD
    delete f.env.ROLLBACK_LEGACY
    await f.publish()
    assert.deepEqual(f.writes.sort(), ['xm/service-status.json', ...added, ...added.map(key => archiveKey(key, '1.0.0'))].sort())
    for (const key of initial) assert.deepEqual(f.files.get(key), first.files.get(key))
    assert.equal(JSON.parse(f.files.get('xm/service-status.json').body).releaseBatchId, record.releaseBatchId)
    assert.equal(JSON.parse(f.files.get('xm/service-status.json').body).rollout.percent, 0)
    f.writes.length = 0
    await rollbackFixture(f, added === linux ? 'linux' : 'windows,mac')
    assert.deepEqual(f.writes, ['xm/service-status.json', ...added])
  })
}

for (const stage of ['freeze', 'publish']) {
  test(stage + ' checks the preceding approval, retained copies and both Mac feeds before any write', async t => {
    const selected = desktop.slice(0, 3)
    const first = await firstRelease(t, selected)
    const f = followingRelease(t, first, selected)
    if (stage === 'publish') {
      await f.save()
      delete f.env.ROLLBACK_LEGACY
      delete f.env.ROLLBACK_RECORD
    } else {
      delete f.env.ROLLBACK_RECORD
      await assert.rejects(f.save, /核准记录/)
      f.env.ROLLBACK_RECORD = first.record()
    }
    const run = stage === 'publish' ? f.publish : f.save
    for (const key of [...selected, 'xm/service-status.json', archiveKey(desktop[1], '0.2.27')]) {
      const file = key.endsWith('.json') ? 'rollout-current.json' : 'rollout-live/' + key.slice(3)
      const saved = f.files.get(key)
      const backup = key.includes('/manifests/')
      for (const replacement of [null, { ...saved, id: 'replaced' }, { ...saved, body: Buffer.concat([saved.body, Buffer.from('\n')]) }]) {
        if (replacement) {
          f.files.set(key, replacement)
          if (!backup) f.local(file, replacement.body)
        } else {
          f.files.delete(key)
          if (!backup) fs.unlinkSync(path.join(f.directory, file))
        }
        await assert.rejects(run, /核准记录|冻结记录|批次|缺少发布前/, key)
        assert.deepEqual(f.writes, [])
        f.files.set(key, saved)
        if (!backup) f.local(file, saved.body)
      }
    }
    await run()
  })
}

test('a Linux batch preserves the exact desktop snapshots required for the next desktop release', async t => {
  const selected = desktop.slice(0, 3)
  const first = await firstRelease(t, selected)
  const second = followingRelease(t, first, linux, '1.0.0')
  await second.save()
  await second.publish()
  const f = followingRelease(t, second, selected)
  const saved = f.files.get(dual)
  f.files.delete(dual)
  const file = 'rollout-live/developer-id/latest-mac.yml'
  fs.unlinkSync(path.join(f.directory, file))
  await assert.rejects(f.save, /核准记录/)
  assert.deepEqual(f.writes, [])
  f.files.set(dual, saved)
  f.local(file, saved.body)
  await f.save()
  await f.publish()
  for (const key of linux) assert.deepEqual(f.files.get(key), second.files.get(key))
})

function withClassicLinuxCopies(t, selected) {
  const { classicReference } = require('./rollback-release.cjs')
  const f = classicFixture(t, selected, '0.2.28')
  const approvals = JSON.parse(f.env.ROLLBACK_LEGACY)
  for (const key of linux) {
    const copy = archiveKey(key)
    const object = { ...f.files.get(key), versionId: 'copy-' + path.basename(key) }
    f.files.set(copy, object)
    approvals[bucketKey(copy)] = classicReference(copy, object).evidence
  }
  f.env.ROLLBACK_LEGACY = JSON.stringify(approvals)
  f.prepare()
  return f
}

for (const stage of ['freeze', 'publish']) {
  test(stage + ' verifies both approved 0.2.28 Linux copies without writing them in a desktop batch', async t => {
    const f = withClassicLinuxCopies(t, desktop.slice(0, 3))
    if (stage === 'publish') {
      await f.save()
      delete f.env.ROLLBACK_LEGACY
    } else {
      const raw = f.env.ROLLBACK_LEGACY
      for (const missing of [[linux[0]], [linux[1]], linux]) {
        const partial = JSON.parse(raw)
        for (const key of missing) delete partial[bucketKey(archiveKey(key))]
        f.env.ROLLBACK_LEGACY = JSON.stringify(partial)
        await assert.rejects(f.save, /核准记录/)
        assert.deepEqual(f.writes, [])
      }
      f.env.ROLLBACK_LEGACY = raw
    }
    const run = stage === 'publish' ? f.publish : f.save
    for (const key of linux) {
      const copy = archiveKey(key)
      const saved = f.files.get(copy)
      for (const change of [null, { versionId: 'changed' }, { id: 'other' }, { body: manifest(key, '0.2.27') }]) {
        if (change) f.files.set(copy, { ...saved, ...change })
        else f.files.delete(copy)
        await assert.rejects(run, /核准记录|冻结记录|经典版备份/, copy)
        assert.deepEqual(f.writes, [])
        f.files.set(copy, saved)
      }
    }
    await run()
    assert.ok(!f.writes.some(key => key.includes('linux')))
  })
}

test('ordinary Linux copies cannot replace the separately identified recovery archives', async t => {
  const f = withClassicLinuxCopies(t, linux)
  await assert.rejects(f.save, /对象身份/)
  assert.deepEqual(f.writes, [])
})

function copiedLegacyLine(summary) {
  assert.match(summary, /ROLLBACK_LEGACY/)
  const blocks = [...summary.matchAll(/^```json\n([^\r\n]+)\n```$/gm)]
  assert.equal(blocks.length, 1, 'copying the summary code block must give one JSON value without a variable name')
  return blocks[0][1]
}

test('the read-only inspection hands the exact classic originals to the real batch freeze', async t => {
  const { inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  for (const selected of [desktop.slice(0, 3), [desktop[0]], desktop.slice(1, 3)]) {
    const f = classicFixture(t, selected)
    const expected = JSON.parse(f.env.ROLLBACK_LEGACY)
    delete f.env.ROLLBACK_LEGACY
    const copy = 'api/manifests/0.2.27/latest-mac.yml'
    const physical = { versionId: 'copy-13', lastModified: '2026-12-05T05:23:45+00:00' }
    Object.assign(f.files.get(copy), physical)
    Object.assign(expected[bucketKey(copy)], physical)
    const summary = await inspectLegacy(f.io)
    f.env.ROLLBACK_LEGACY = copiedLegacyLine(summary)
    assert.deepEqual(JSON.parse(f.env.ROLLBACK_LEGACY), expected)
    assert.equal(Object.keys(expected).length, 14)
    assert.deepEqual(f.feeds.map(bucketKey).sort(), Object.keys(expected).sort())
    const rows = summary.split('\n').filter(line => /^\| (星芒站|历史站) /.test(line))
    assert.equal(rows.length, 14)
    for (const [key, value] of Object.entries(expected)) {
      assert.ok(rows.some(row => row.includes(key) && row.includes(value.sha256)), key)
    }
    assert.match(summary, /历史站 \| Mac .*0\.2\.27/)
    assert.match(summary, /星芒站 \| Linux arm64 .*0\.2\.27/)
    assert.doesNotMatch(summary, /fixtureSigned|badVersions|https?:\/\//)
    assert.equal(await inspectLegacy(f.io), summary)
    f.prepare()
    await f.save()
    assert.deepEqual(f.writes, [])
  }
})

test('freeze rejects changed bytes or a changed storage version on each of the fourteen inspected originals', async t => {
  const { inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  const f = classicFixture(t)
  const summary = await inspectLegacy(f.io)
  f.env.ROLLBACK_LEGACY = copiedLegacyLine(summary)
  f.prepare()
  let checked = 0
  for (const [key, object] of f.files) {
    if (object.id !== undefined) continue
    f.files.set(key, { ...object, versionId: 'replaced' })
    await assert.rejects(f.save, error => error.message.includes(key) && error.message.includes('核准记录'))
    // 保持公开副本与改后的源站一致，确认能发现格式和签名都没变的原始字节差异。
    const body = Buffer.concat([object.body, Buffer.from('\n')])
    const live = key.startsWith('api/') ? 'excluded-api-before-' + path.basename(key)
      : key.endsWith('.json') ? 'rollout-current.json' : 'rollout-live/' + path.basename(key)
    const backup = key.includes('/manifests/')
    if (!backup) f.local(live, body)
    f.files.set(key, { ...object, body })
    await assert.rejects(f.save, error => error.message.includes(key) && error.message.includes(backup ? '原件不同' : '核准记录'))
    f.files.set(key, object)
    if (!backup) f.local(live, object.body)
    checked++
  }
  assert.equal(checked, 14)
  assert.deepEqual(f.writes, [])
  await f.save()
})

test('inspection names a missing, mismatched or replaced original without publishing a partial record', async t => {
  const { inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  const root = 'api/latest-mac.yml'
  const backup = archiveKey(root, '0.2.27')
  const status = 'xm/service-status.json'
  for (const [key, change] of [
    [root, f => f.files.delete(root)],
    [backup, f => f.files.delete(backup)],
    [backup, f => { f.files.get(backup).body = Buffer.concat([f.files.get(root).body, Buffer.from('\n')]) }],
    [backup, f => { f.files.get(backup).id = 'new-object' }],
    [root, f => { f.files.get(root).body = manifest(root, '0.2.26') }],
    [root, f => { f.files.get(root).body = Buffer.concat([f.files.get(root).body, Buffer.from('releaseBatchId: later\n')]) }],
    [status, f => { f.files.get(status).body = Buffer.from('{"site":"api"}') }],
    [status, f => { f.io.verifyStatus = () => { throw new Error('private data') } }],
    ['xm/latest.yml', f => { f.io.verifyManifest = () => { throw new Error('private data') } }],
    [linux[1], f => f.files.delete(linux[1])],
    [linux[0], f => { delete f.files.get(linux[0]).lastModified }],
    [root, f => { f.io.verifyFeed = async key => { if (key === root) throw new Error('private data') } }],
    [backup, f => { f.io.verifyFeed = async key => { if (key === backup) throw new Error('private data') } }],
    [status, f => { f.io.verifyFeed = async key => { if (key === status) f.files.get(key).versionId = 'later' } }],
  ]) {
    const f = classicFixture(t)
    change(f)
    await assert.rejects(() => inspectLegacy(f.io), error =>
      error.message.includes(key) && !/private data|ROLLBACK_LEGACY|sha256/.test(error.message), key)
    assert.deepEqual(f.writes, [])
    assert.ok(!fs.existsSync(f.env.GITHUB_STEP_SUMMARY))
  }
})

test('absent Linux feeds need two confirmed public absences and cannot disappear while inspecting', async t => {
  const { inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  const f = classicFixture(t)
  for (const key of linux) {
    f.files.delete(key)
    fs.unlinkSync(path.join(f.directory, 'rollout-live', path.basename(key)))
  }
  const missing = []
  f.io.verifyMissing = key => missing.push(key)
  const summary = await inspectLegacy(f.io)
  assert.deepEqual(missing, linux)
  f.env.ROLLBACK_LEGACY = copiedLegacyLine(summary)
  assert.equal(Object.keys(JSON.parse(f.env.ROLLBACK_LEGACY)).length, 10)
  f.prepare()
  await f.save()
  f.io.verifyMissing = () => { throw new Error('stale public copy') }
  await assert.rejects(() => inspectLegacy(f.io), /xm\/latest-linux.yml/)
  f.io.verifyMissing = key => f.files.set(key, { body: manifest(key, '0.2.27') })
  await assert.rejects(() => inspectLegacy(f.io), /xm\/latest-linux.yml/)
})

test('inspection keeps an identified recovery archive out of the legacy approvals', async t => {
  const { inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  const f = classicFixture(t)
  const key = 'api/latest-mac.yml'
  const copy = archiveKey(key)
  const { body } = f.files.get(copy)
  f.files.set(key, { ...f.files.get(key), body })
  f.local('excluded-api-before-latest-mac.yml', body)
  f.env.ROLLBACK_LEGACY = copiedLegacyLine(await inspectLegacy(f.io))
  const proofs = JSON.parse(f.env.ROLLBACK_LEGACY)
  assert.equal(proofs[bucketKey(key)].sha256, sha(body))
  assert.equal(proofs[bucketKey(copy)], undefined)
  assert.equal(proofs[bucketKey(archiveKey(key, '0.2.27'))], undefined)
  f.prepare()
  await f.save()
  delete f.files.get(copy).id
  await assert.rejects(() => inspectLegacy(f.io), /api\/manifests\/0.2.28\/latest-mac.yml/)
})

test('the inspection reader only gets bounded objects and checks both public routes without credentials', async t => {
  const { createLegacyReader, inspectLegacy } = require('./inspect-rollback-legacy.cjs')
  const f = classicFixture(t)
  const objects = new Map([...f.files].map(([key, object]) => [bucketKey(key), object]))
  const gets = []
  const reader = createLegacyReader({ ...f.env, R2_ACCOUNT_ID: '1'.repeat(32), R2_BUCKET: 'fixture' }, (command, args) => {
    assert.equal(command, 'aws')
    assert.deepEqual(args.slice(0, 2), ['s3api', 'get-object'])
    assert.ok(args.includes('--range'))
    const key = args[args.indexOf('--key') + 1]
    gets.push(key)
    const { etag, lastModified, body } = objects.get(key)
    fs.writeFileSync(args.at(-1), body)
    return { status: 0, stdout: JSON.stringify({ ETag: etag, LastModified: lastModified, ContentLength: body.length }) }
  })
  t.after(reader.close)
  assert.deepEqual(Object.keys(reader).sort(), ['close', 'read', 'verifyFeed', 'verifyManifest', 'verifyMissing', 'verifyStatus'])
  const urls = []
  let stale = false
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    assert.equal(url.protocol, 'https:')
    assert.equal(options.redirect, 'error')
    assert.equal(new Headers(options.headers).has('authorization'), false)
    assert.ok(options.signal)
    urls.push(url.href)
    const { body } = objects.get(url.pathname.slice(1))
    return new Response(stale && url.hostname === 'xm-direct.solov.cc' ? Buffer.concat([body, Buffer.from(' ')]) : body)
  })
  const io = { ...reader, verifyManifest: f.io.verifyManifest, verifyStatus: f.io.verifyStatus }
  const line = copiedLegacyLine(await inspectLegacy(io))
  const keys = Object.keys(JSON.parse(line))
  assert.deepEqual(gets.sort(), [...keys, ...keys].sort())
  assert.deepEqual(urls.sort(), [
    ...keys.map(key => 'https://updatesnew.shenfengwl.fun/' + key),
    'https://xm-direct.solov.cc/xingmang-manager/latest.yml',
    'https://xm-direct.solov.cc/xingmang-manager/service-status.json',
  ].sort())
  stale = true
  await assert.rejects(() => inspectLegacy(io), /xm\/latest.yml.*公开地址/)
})

test('the manual job only emits a copyable summary after all checks succeed and closes on failure', async t => {
  const { runInspection } = require('./inspect-rollback-legacy.cjs')
  const f = classicFixture(t)
  const env = {
    ...f.env, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
    AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: 'fixture',
  }
  delete env.ROLLBACK_LEGACY
  let closed = 0
  const makeReader = () => ({ ...f.io, close() { closed++ } })
  for (const invalid of [{ GITHUB_REF: 'refs/heads/other' }, { GITHUB_EVENT_NAME: 'push' }, { AWS_SECRET_ACCESS_KEY: '' }]) {
    await assert.rejects(() => runInspection({ ...env, ...invalid }, makeReader), /只读配置/)
  }
  assert.equal(closed, 0)
  const last = archiveKey(linux[1], '0.2.27')
  const original = f.files.get(last)
  f.files.delete(last)
  await assert.rejects(() => runInspection(env, makeReader), /latest-linux-arm64.yml/)
  assert.equal(closed, 1)
  assert.ok(!fs.existsSync(env.GITHUB_STEP_SUMMARY))
  f.files.set(last, original)
  await runInspection(env, makeReader)
  assert.equal(closed, 2)
  assert.equal(env.ROLLBACK_LEGACY, undefined)
  assert.ok(!fs.existsSync(env.GITHUB_OUTPUT))
  f.env.ROLLBACK_LEGACY = copiedLegacyLine(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'))
  f.prepare()
  await f.save()
})

test('accepts independently approved classic objects without changing the read-only site or old backups', async t => {
  for (const selected of [desktop.slice(0, 3), [desktop[0]], desktop.slice(1, 3)]) {
    const f = classicFixture(t, selected)
    const before = new Map(f.files)
    f.prepare()
    await f.save()
    delete f.env.ROLLBACK_LEGACY
    await f.publish()
    const active = f.files.get('xm/service-status.json')
    const inactive = f.files.get('api/service-status.json')
    for (const key of ['api/service-status.json', 'api/latest.yml', linux[1]]) {
      const obj = before.get(key)
      f.files.set(key, { ...obj, lastModified: '2026-12-20T00:00:00.000Z' })
      await assert.rejects(rollbackFixture(f, 'windows,mac'))
      assert.deepEqual(f.files.get('xm/service-status.json'), active)
      f.files.set(key, obj)
    }
    await rollbackFixture(f, 'windows,mac')
    for (const key of selected) assert.deepEqual(f.files.get(key).body, before.get(archiveKey(key)).body)
    assert.deepEqual(f.files.get('api/service-status.json'), inactive)
    assert.ok(!f.writes.some(key => key.startsWith('api/') || key.includes('linux') || key.includes('/manifests/0.2.')))
    f.writes.length = 0
    await rollbackFixture(f, 'windows,mac')
    assert.deepEqual(f.writes, [])
  }
})

test('rolls back the added platform first without editing the carried roots or their classic backups', async t => {
  for (const windowsFirst of [true, false]) {
    const windows = desktop.slice(0, 1)
    const mac = desktop.slice(1, 3)
    const first = classicFixture(t, windowsFirst ? windows : mac)
    first.prepare()
    await first.save()
    await first.publish()
    const second = classicFixture(t, windowsFirst ? mac : windows)
    resumeFrom(second, first)
    second.prepare()
    await second.save()
    await second.publish()
    second.writes.length = 0
    const key = windowsFirst ? desktop[0] : dual
    const old = second.files.get(key)
    second.files.set(key, { ...old, id: 'other' })
    await assert.rejects(rollbackFixture(second, windowsFirst ? 'mac' : 'windows'))
    assert.deepEqual(second.writes, [])
    second.files.set(key, old)
    await rollbackFixture(second, windowsFirst ? 'mac' : 'windows')
    assert.deepEqual(second.writes, ['xm/service-status.json', ...(windowsFirst ? mac : windows)])
    assert.deepEqual(second.files.get(key), first.files.get(key))
    second.writes.length = 0
    await rollbackFixture(second, 'windows,mac')
    assert.deepEqual(second.writes, ['xm/service-status.json', ...(windowsFirst ? windows : mac)])
  }
})

test('never infers a classic approval, accepts stale evidence or applies it to a recovery archive', async t => {
  const backup = archiveKey('xm/latest.yml', '0.2.27')
  function preparedClassic() {
    const f = classicFixture(t)
    f.prepare()
    return f
  }
  const control = await preparedClassic().save()
  assert.match(control.roots['xm/windows'].classicBackup.id, /^classic:/)
  assert.match(control.previousStatus.id, /^classic:/)
  for (const change of [
    f => { delete f.env.ROLLBACK_LEGACY },
    f => { f.files.get('api/latest.yml').etag = '"different"' },
    f => { f.files.get('api/service-status.json').lastModified = '2026-12-20T00:00:00.000Z' },
    f => { f.files.get('xm/service-status.json').lastModified = '2026-12-21T00:00:00.000Z' },
    f => { f.files.get('xm/latest-linux.yml').versionId = 'new-version' },
    f => { delete f.files.get(archiveKey(dual)).id },
    f => { f.files.get(backup).body = manifest('xm/latest.yml', '0.2.26') },
    f => { f.files.get(backup).lastModified = f.files.get('xm/latest.yml').lastModified },
    f => { f.files.delete(backup) },
    f => {
      const proofs = JSON.parse(f.env.ROLLBACK_LEGACY)
      proofs[bucketKey(backup)] = proofs[bucketKey('xm/latest.yml')]
      f.env.ROLLBACK_LEGACY = JSON.stringify(proofs)
    },
  ]) {
    const f = preparedClassic()
    change(f)
    await assert.rejects(f.save)
    assert.deepEqual(f.writes, [])
  }
})

for (const stage of ['freeze', 'publish']) {
  async function prepared(t) {
    const f = classicFixture(t)
    f.prepare()
    if (stage === 'publish') {
      await f.save()
      delete f.env.ROLLBACK_LEGACY
    }
    return f
  }

  for (const key of ['xm/service-status.json', ...linux]) {
    test(stage + ' requires the approved original even when both copies are missing for ' + key, async t => {
      const f = await prepared(t)
      const live = key.endsWith('.json') ? 'rollout-current.json' : 'rollout-live/' + path.basename(key)
      f.files.delete(key)
      fs.unlinkSync(path.join(f.directory, live))
      await assert.rejects(stage === 'freeze' ? f.save : f.publish, /核准记录|冻结记录/)
      assert.deepEqual(f.writes, [])
      if (stage === 'freeze') assert.ok(!fs.existsSync(path.join(f.directory, 'ROLLBACK_RECORD.json')))
    })
  }

  test(stage + ' requires the original identity for all fourteen approvals even with identical bytes', async t => {
    const f = await prepared(t)
    const run = stage === 'freeze' ? f.save : f.publish
    let checked = 0
    for (const [key, object] of f.files) {
      if (object.id !== undefined) continue
      f.files.set(key, { ...object, id: 'another-object' })
      await assert.rejects(run, /核准记录|冻结记录/, key)
      assert.deepEqual(f.writes, [])
      f.files.set(key, object)
      checked++
    }
    assert.equal(checked, 14)
    await run()
  })

  test(stage + ' rejects an unapproved batch status in place of the classic original', async t => {
    const f = await prepared(t)
    const key = 'xm/service-status.json'
    const previous = f.files.get(key)
    const body = Buffer.from(JSON.stringify({ ...JSON.parse(previous.body), releaseBatchId: 'desktop-981-1' }))
    f.files.set(key, { ...previous, body })
    f.local('rollout-current.json', body)
    await assert.rejects(stage === 'freeze' ? f.save : f.publish, /核准记录|冻结记录/)
    assert.deepEqual(f.writes, [])
  })

  test(stage + ' rechecks the first batch status and original backup on a supplement', async t => {
    const first = classicFixture(t, [desktop[0]])
    first.prepare()
    await first.save()
    await first.publish()
    const f = classicFixture(t, desktop.slice(1, 3))
    resumeFrom(f, first)
    f.prepare()
    if (stage === 'publish') {
      await f.save()
      delete f.env.ROLLBACK_LEGACY
      delete f.env.ROLLBACK_RECORD
    }
    const run = stage === 'freeze' ? f.save : f.publish
    const backup = archiveKey(desktop[0], '0.2.27')
    const status = 'xm/service-status.json'
    for (const [key, delta] of [[backup, { versionId: 'later' }], [status, { id: 'unrelated' }]]) {
      const original = f.files.get(key)
      f.files.set(key, { ...original, ...delta })
      await assert.rejects(run, /核准记录|冻结记录/, key)
      assert.deepEqual(f.writes, [])
      f.files.set(key, original)
    }
    if (stage === 'freeze') {
      const approvals = JSON.parse(f.env.ROLLBACK_LEGACY)
      const original = f.files.get(backup)
      delete approvals[bucketKey(backup)]
      f.env.ROLLBACK_LEGACY = JSON.stringify(approvals)
      f.files.delete(backup)
      await assert.rejects(run, /核准记录/)
      assert.deepEqual(f.writes, [])
      f.files.set(backup, original)
      f.env.ROLLBACK_LEGACY = first.env.ROLLBACK_LEGACY
    }
    await run()
    assert.ok(!f.writes.includes(backup) && !f.writes.includes(desktop[0]))
  })
}

test('a supplement checks the approved status bytes even with the same object id and random whitespace', async t => {
  const fc = require('fast-check')
  const first = classicFixture(t, desktop.slice(1, 3))
  first.prepare()
  await first.save()
  await first.publish()
  const f = classicFixture(t, [desktop[0]])
  resumeFrom(f, first)
  f.prepare()
  const key = 'xm/service-status.json'
  const original = f.files.get(key)
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 128 }), async count => {
    const body = Buffer.concat([original.body, Buffer.alloc(count, 32)])
    f.files.set(key, { ...original, body })
    f.local('rollout-current.json', body)
    await assert.rejects(f.save, /核准记录/)
    assert.deepEqual(f.writes, [])
  }), { numRuns: 16 })
  f.files.set(key, original)
  f.local('rollout-current.json', original.body)
  await f.save()
})

test('rechecks approved classic evidence before the first write, including an identical old backup', async t => {
  for (const key of ['api/latest-mac.yml', 'api/service-status.json', archiveKey('xm/latest-mac.yml', '0.2.27')]) {
    const f = classicFixture(t)
    f.prepare()
    await f.save()
    f.files.get(key).lastModified = '2026-12-20T00:00:00.000Z'
    await assert.rejects(f.publish)
    assert.deepEqual(f.writes, [])
  }
})

test('a classic backup replaced during verification blocks the first write even with identical bytes', async t => {
  const f = classicFixture(t)
  f.prepare()
  await f.save()
  const oldKey = archiveKey('xm/latest.yml', '0.2.27')
  const verify = f.io.verifyFeed
  f.io.verifyFeed = (key, bytes) => {
    verify(key, bytes)
    if (key === oldKey) f.files.set(key, { ...f.files.get(key), lastModified: '2026-12-20T00:00:00.000Z' })
  }
  await assert.rejects(f.publish, /发布期间改变/)
  assert.deepEqual(f.writes, [])
})

test('ties every published object to the frozen bytes and preserves excluded feeds', async t => {
  const f = fixture(t)
  const before = new Map(f.files)
  f.prepare()
  const record = await f.save()
  await f.publish()
  const status = f.files.get('xm/service-status.json')
  assert.deepEqual(record.statuses.xm, { id: status.id, sha256: sha(status.body), updatedAt: JSON.parse(status.body).updatedAt })
  assert.equal(JSON.parse(status.body).releaseBatchId, record.releaseBatchId)
  assert.equal(record.roots['xm/mac'].developerId.before, null)
  for (const slot of ['api/windows', 'api/mac']) {
    assert.equal(record.roots[slot].unchanged, true)
    assert.equal(record.roots[slot].published, undefined)
  }
  const ids = new Set([status.id])
  for (const [i, entry] of [record.roots['xm/windows'], record.roots['xm/mac'], record.roots['xm/mac'].developerId].entries()) {
    const key = desktop[i]
    const { body, id } = f.files.get(key)
    assert.equal(YAML.parse(body.toString()).releaseBatchId, record.releaseBatchId)
    assert.deepEqual(entry.published, { id, sha256: sha(body) })
    assert.deepEqual(entry.archive, JSON.parse(f.env.ROLLBACK_ARCHIVES)[bucketKey(archiveKey(key))])
    assert.ok(!ids.has(id))
    ids.add(id)
    assert.ok(f.feeds.includes(key))
    for (const backup of desktop.slice(0, 3)) assert.ok(f.writes.indexOf(archiveKey(backup, '1.0.0')) < f.writes.indexOf(key))
    assert.ok(f.writes.indexOf('xm/service-status.json') < f.writes.indexOf(key))
  }
  for (const key of before.keys()) {
    if (key.startsWith('api/') || key.includes('linux') || key.includes('/manifests/')) assert.deepEqual(f.files.get(key), before.get(key))
  }
  assert.equal(f.writes.some(key => key.startsWith('api/')), false)
  assert.equal(f.writes.includes('xm/developer-id/service-status.json'), false)
})

test('rejects incomplete or mismatched evidence without any write', async t => {
  for (const change of [
    f => { delete f.env.ROLLBACK_ARCHIVES },
    f => { delete f.files.get(archiveKey(dual)).id },
    f => { delete f.files.get('api/latest.yml').id },
    f => { f.files.get(archiveKey(dual)).body = Buffer.concat([f.files.get(archiveKey(dual)).body, Buffer.from('\n')]) },
    f => { f.files.get(archiveKey('xm/latest.yml')).id = 'new-object' },
    f => { f.files.delete('xm/latest.yml') },
    f => { f.env.XM_DEVELOPER_ID_SHA256 = f.env.XM_MAC_SHA256 },
    f => f.local('rollout-status.json', '{"fixtureSigned":true}'),
    f => { f.io.verifyArchive = () => { throw new Error('missing package') } },
  ]) {
    const f = fixture(t)
    f.prepare()
    change(f)
    await assert.rejects(f.save)
    assert.deepEqual(f.writes, [])
  }
})

test('rechecks the frozen plan, local files and source objects before switching', async t => {
  for (const change of [
    f => { delete f.env.RECORD_SHA256 },
    f => f.local('ROLLBACK_RECORD.json', f.record() + '\n'),
    f => { f.files.get('xm/latest-linux.yml').id = 'other' },
    f => { f.files.get('api/service-status.json').id = 'other' },
    f => { f.files.get(archiveKey(dual)).id = 'other' },
    f => f.local('release-artifacts/latest.yml', manifest('xm/latest.yml', '1.0.0')),
  ]) {
    const f = fixture(t)
    f.prepare()
    await f.save()
    change(f)
    await assert.rejects(f.publish)
    assert.deepEqual(f.writes, [])
  }
})

test('a failed archive or rollout readback prevents both Mac switches', async t => {
  for (const fail of [archiveKey(dual, '1.0.0'), 'xm/service-status.json']) {
    const f = fixture(t)
    f.prepare()
    await f.save()
    const check = f.io.verifyFeed
    f.io.verifyFeed = (key, bytes) => {
      if (key === fail) throw new Error('readback')
      check(key, bytes)
    }
    await assert.rejects(f.publish, /readback/)
    assert.ok(!f.writes.some(key => desktop.includes(key)))
  }
})

test('keeps Linux in its own batch, and never merges two batches into one status', async t => {
  const f = fixture(t, linux)
  f.prepare()
  const record = await f.save()
  assert.match(record.releaseBatchId, /^linux-/)
  assert.deepEqual(record.roots['xm/mac'].developerId, { before: null })
  await f.publish()
  assert.deepEqual(f.writes.filter(key => !key.includes('/manifests/')), ['xm/service-status.json', ...linux])
  const mixed = fixture(t, [...linux, ...desktop.slice(0, 3)])
  assert.throws(mixed.prepare, /分别发布/)
})

test('uses a new batch for each attempt and refuses to switch a half-pair', async t => {
  const first = fixture(t)
  first.prepare()
  const second = fixture(t)
  second.env.GITHUB_RUN_ATTEMPT = '3'
  second.prepare()
  assert.notEqual((await first.save()).releaseBatchId, (await second.save()).releaseBatchId)
  for (const selected of [[dual], desktop.slice(0, 2)]) {
    const half = fixture(t, selected)
    assert.throws(half.prepare, /两条 Mac/)
  }
  const incomplete = fixture(t, desktop.slice(1, 3))
  incomplete.env.PLATFORMS = 'both'
  assert.throws(incomplete.prepare, /平台/)
})

test('the origin keeps the exact legacy object time and optional storage version for independent approval', t => {
  const { createOrigin } = require('./rollback-release.cjs')
  const f = fixture(t)
  const body = manifest(desktop[0], '0.2.27')
  const env = { ...f.env, R2_ACCOUNT_ID: '1'.repeat(32), R2_BUCKET: 'test', OBJECT_PREFIX: 'xingmang-manager' }
  const lastModified = '2026-12-05T05:23:45+00:00'
  const io = createOrigin(env, (command, argv) => {
    assert.equal(command, 'aws')
    assert.equal(argv[1], 'get-object')
    fs.writeFileSync(argv.at(-1), body)
    return { status: 0, stdout: JSON.stringify({
      ETag: '"abc"', LastModified: lastModified, VersionId: 'older', ContentLength: body.length,
    }) }
  })
  t.after(() => io.close())
  assert.deepEqual(io.read(desktop[0]), { body, etag: '"abc"', id: undefined, lastModified, versionId: 'older' })
})

test('reads identity and ETag with the bytes, then sends identity and conditions in each PUT', t => {
  const { createPublishStorage } = require('./publish-batch-storage.cjs')
  const f = fixture(t)
  const calls = []
  const body = Buffer.from('example')
  const env = { ...f.env, R2_ACCOUNT_ID: '1'.repeat(32), R2_BUCKET: 'test', PATH: '', OBJECT_PREFIX: 'xingmang-manager', API_OBJECT_PREFIX: 'xingmang-manager-api' }
  function run(command, argv, options) {
    assert.equal(command, 'aws')
    assert.equal(argv[0], 's3api')
    assert.equal(argv[argv.indexOf('--key') + 1], bucketKey(dual))
    assert.ok(options.timeout > 0)
    calls.push(argv)
    if (argv[1] === 'get-object') {
      assert.ok(argv.includes('--range'))
      fs.writeFileSync(argv.at(-1), body)
      return { status: 0, stdout: JSON.stringify({ ETag: '"etag"', ContentLength: body.length, Metadata: { 'object-id': 'old' } }) }
    }
    assert.equal(argv[1], 'put-object')
    assert.deepEqual(fs.readFileSync(argv[argv.indexOf('--body') + 1]), body)
    assert.equal(argv[argv.indexOf('--metadata') + 1], 'object-id=new')
    return { status: calls.length > 3 ? 1 : 0 }
  }
  const io = createPublishStorage(env, run)
  t.after(() => io.close())
  const old = io.read(dual)
  assert.deepEqual(old, { body, id: 'old', etag: '"etag"' })
  io.write(dual, body, 'new', old)
  io.write(dual, body, 'new', null)
  assert.equal(calls[1][calls[1].indexOf('--if-match') + 1], old.etag)
  assert.equal(calls[2][calls[2].indexOf('--if-none-match') + 1], '*')
  assert.throws(() => io.write(dual, body, 'new', old), /停止/)
  assert.throws(() => io.write('api/latest.yml', body, 'new', old), /读取/)
  assert.throws(() => io.write(archiveKey(dual), body, 'new', null), /读取/)
  assert.equal(calls.length, 4)
})

for (const selected of [desktop.slice(0, 3), linux, ['xm/latest.yml'], ['xm/latest-mac.yml', dual]]) {
  test('approved publish bytes drive the real rollback and both readbacks for ' + selected.join(', '), async t => {
    const f = fixture(t, selected)
    f.prepare()
    const frozen = await f.save()
    await f.publish()
    const env = {
      ROLLBACK_RECORD: f.record(), RECORD_SHA256: f.env.RECORD_SHA256, BATCH_ID: frozen.releaseBatchId,
      BAD_VERSION: '1.0.0', TO_VERSION: '0.2.28', SITES: 'xm', PLATFORMS: selected === linux ? 'linux'
        : selected.length === 3 ? 'windows,mac' : selected.includes(dual) ? 'mac' : 'windows',
    }
    const request = dispatch(env)
    const record = approvedRecord(env, request)
    const io = { ...f.io, sign: status => ({ ...status, fixtureSigned: true }), verifyLiveMac: f.io.verifyManifest }
    const rollback = () => rollbackBatch({ record, scope: request.scope, io })
    f.writes.length = 0
    f.feeds.length = 0
    const key = archiveKey(selected.at(-1))
    const backup = f.files.get(key)
    f.files.set(key, { ...backup, id: 'other' })
    await assert.rejects(rollback)
    assert.deepEqual(f.writes, [])
    f.files.set(key, backup)
    await rollback()
    assert.deepEqual(f.writes, ['xm/service-status.json', ...selected])
    assert.deepEqual([...f.feeds].sort(), [...f.writes].sort())
    for (const root of selected) assert.deepEqual(f.files.get(root).body, f.files.get(archiveKey(root)).body)
    f.writes.length = 0
    await rollback()
    assert.deepEqual(f.writes, [])
  })
}

test('every interrupted first desktop switch that wrote a root can roll it back without inventing an absent Developer ID root', async t => {
  for (const stopAfter of [1, 2]) {
    const f = fixture(t)
    f.prepare()
    const record = await f.save()
    const write = f.io.write
    let remaining = stopAfter
    f.io.write = (key, ...args) => {
      if (desktop.includes(key) && !remaining--) throw new Error('interruption')
      write(key, ...args)
    }
    await assert.rejects(f.publish, /interruption/)
    const switched = f.writes.filter(key => desktop.includes(key))
    assert.equal(switched.length, stopAfter)
    f.writes.length = 0
    const io = { ...f.io, write, verifyLiveMac: f.io.verifyManifest, sign: status => ({ ...status, fixtureSigned: true }) }
    await rollbackBatch({ record, scope: ['xm/windows', 'xm/mac'], io })
    assert.deepEqual(f.writes.slice(1).sort(), switched.sort())
    assert.equal(f.writes[0], 'xm/service-status.json')
  }
})

test('never accepts a changed or missing read-only site as a published or restored object', async t => {
  const f = fixture(t)
  f.prepare()
  const record = await f.save()
  await f.publish()
  const io = { ...f.io, verifyLiveMac: f.io.verifyManifest, sign: () => assert.fail('unexpected signature') }
  const rollback = () => rollbackBatch({ record, scope: ['xm/mac'], io })
  f.writes.length = 0
  const key = 'api/latest.yml'
  const original = f.files.get(key)
  for (const replacement of [null, { ...original, id: 'changed' }, { ...original, body: manifest(key, '1.0.0') }]) {
    f.files.set(key, replacement)
    await assert.rejects(rollback, /读取失败|未发布/)
  }
  f.files.set(key, original)
  delete record.roots['api/windows'].unchanged
  await assert.rejects(rollback, /发布记录不完整/)
  assert.deepEqual(f.writes, [])
})

test('only an independently approved later notice can replace the frozen status, without losing the rollout', async t => {
  const f = fixture(t)
  f.prepare()
  const file = path.join(f.directory, 'rollout-status.json')
  const initial = JSON.parse(fs.readFileSync(file))
  initial.updatedAt = new Date(Date.now() - 60000).toISOString()
  f.local('rollout-status.json', JSON.stringify(initial))
  const record = await f.save()
  await f.publish()
  const statusKey = 'xm/service-status.json'
  const next = Buffer.from(JSON.stringify({
    ...initial, updatedAt: new Date(Date.now() - 30000).toISOString(),
    maintenance: { active: true, message: 'new notice' }, rollout: { version: '1.0.0', percent: 15 },
  }))
  f.files.set(statusKey, { etag: sha(next), body: next })
  const io = { ...f.io, verifyLiveMac: f.io.verifyManifest, sign: status => ({ ...status, fixtureSigned: true }) }
  const rollback = approvals => rollbackBatch({ record, scope: ['xm/mac'], io, approvals })
  f.writes.length = 0
  await assert.rejects(rollback(), /获批状态/)
  assert.deepEqual(f.writes, [])
  f.local('after.json', next)
  const approval = require('node:child_process').spawnSync(process.execPath,
    [path.join(__dirname, 'rollback-release.cjs'), 'status-approval', '--site', 'xm', '--file', path.join(f.directory, 'after.json')],
    { encoding: 'utf8', env: { ROLLBACK_RECORD: f.record() } })
  assert.equal(approval.status, 0, approval.stderr)
  const xm = approval.stdout.match(/^ROLLBACK_STATUS_XM = ([a-f0-9]{64})/)[1]
  await rollback({ xm })
  const restored = JSON.parse(f.files.get(statusKey).body)
  assert.equal(restored.maintenance.message, 'new notice')
  assert.equal(restored.rollout.percent, 15)
  assert.deepEqual(f.writes, [statusKey, desktop[1], dual])
})

test('reads both Mac archives and live URLs through the storage adapter, including a stale response', async t => {
  const { createPublishStorage } = require('./publish-batch-storage.cjs')
  const f = fixture(t)
  const env = {
    ...f.env, R2_ACCOUNT_ID: '1'.repeat(32), R2_BUCKET: 'test', PATH: '',
    OBJECT_PREFIX: 'xingmang-manager', API_OBJECT_PREFIX: 'xingmang-manager-api',
  }
  const store = createPublishStorage(env, () => assert.fail('unexpected CLI invocation'))
  t.after(() => store.close())
  const reads = []
  let stale = false
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    assert.equal(url.protocol, 'https:')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal)
    const key = url.pathname.replace(/^\/xingmang-manager\//, 'xm/')
    reads.push(key)
    const bytes = f.files.get(key).body
    return new Response(stale ? Buffer.concat([bytes, Buffer.from('\n')]) : bytes)
  })
  f.io.verifyFeed = store.verifyFeed
  f.prepare()
  await f.save()
  await f.publish()
  for (const key of [desktop[1], dual]) {
    assert.ok(reads.includes(archiveKey(key, '1.0.0')))
    assert.ok(reads.includes(key))
  }
  stale = true
  await assert.rejects(store.verifyFeed(dual, f.files.get(dual).body), /同步/)
})

test('a skipped platform and an omitted approval cannot be substituted for a root after freeze', async t => {
  const f = fixture(t)
  f.prepare()
  const record = await f.save()
  await f.publish()
  const io = { ...f.io, verifyLiveMac: f.io.verifyManifest, sign: () => assert.fail('unexpected signature') }
  f.writes.length = 0
  const attempt = () => rollbackBatch({ record, scope: ['xm/mac'], io })
  const mac = record.roots['xm/mac'].developerId
  mac.unchanged = true
  await assert.rejects(attempt, /发布记录不完整/)
  delete mac.published
  await assert.rejects(attempt, /发布范围不一致/)
  assert.deepEqual(f.writes, [])
})
