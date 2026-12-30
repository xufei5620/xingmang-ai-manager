const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const test = require('node:test')
const YAML = require('yaml')
const { ARCHITECTURES, releaseArtifactNames } = require('./macos-artifact-names.cjs')
const { debFileName, manifestArchitecture } = require('./linux-artifact-names.cjs')
const { liveNodesUrl } = require('./acceleration-nodes.cjs')
const { assertReleaseSite, buildReleasePlan } = require('./release-sites.cjs')
const { planReleaseTag } = require('./release-tag-plan.cjs')
const { assertNotWithdrawn, assessPublish } = require('./publish-guard.cjs')
const { applyStatusChanges, parseReleaseWithdrawals } = require('./service-status.cjs')
const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish-release.yml'), 'utf8'))

test('the repository selects the Windows matrix before building and dispatch has no site override', () => {
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).filter(key => /site/i.test(key)), [])
  assert.equal(workflow.jobs['windows-build'].strategy.matrix, '${{ fromJSON(needs.release-tag.outputs.windows_matrix) }}')
  const tag = workflow.jobs['release-tag']
  const targets = tag.steps.find(step => step.id === 'targets')
  assert.match(targets.run, /node scripts\/release-sites\.cjs >> "\$GITHUB_OUTPUT"/)
  for (const name of ['windows_matrix', 'sites', 'xm', 'api']) {
    assert.equal(tag.outputs[name], '${{ steps.targets.outputs.' + name + ' }}')
  }
  for (const platforms of ['all', 'both', 'windows', 'macos', 'linux']) {
    const plan = buildReleasePlan('1.0.0', platforms)
    assert.deepEqual(JSON.parse(plan.windows_matrix), { include: [{ site: 'xm', artifact: 'windows-release' }] })
    assert.equal(plan.sites, 'xm')
    assert.equal(plan.xm, true)
    assert.equal(plan.api, false)
  }
  for (const version of ['1.0.0-rc.1', '1.0.0+rebuild', '0.2.29-rc.1']) {
    assert.throws(() => buildReleasePlan(version, 'both'), /预发布版/, version)
  }
  assert.throws(() => assertReleaseSite('api', '1.0.0-rc.1'), /未列入/)
  assert.equal(buildReleasePlan('0.2.28', 'both', true).sites, 'xm api')
  assert.throws(() => buildReleasePlan('1.0.0', 'both', true), /只存档/)
  assert.throws(() => buildReleasePlan('0.2.28', 'all', true), /只存档/)
  assert.throws(() => buildReleasePlan('1.0.0', 'unknown'), /平台/)
  assert.throws(() => assertReleaseSite(undefined, '1.0.0'), /未指定站点/)
  assert.throws(() => assertReleaseSite('api', '1.0.0+rebuild'), /未列入/)
  assert.throws(() => assertReleaseSite('api', 'not-a-version'), /版本号无效/)
})

test('the pre-build node check follows the package site instead of always checking xm', () => {
  assert.match(liveNodesUrl({ XINGMANG_PACKAGE_SITE: 'api' }), /\/xingmang-manager-api\/acceleration-nodes\.json$/)
  assert.match(liveNodesUrl({ XINGMANG_PACKAGE_SITE: 'xm' }), /\/xingmang-manager\/acceleration-nodes\.json$/)
  assert.throws(() => liveNodesUrl({ XINGMANG_PACKAGE_SITE: 'other' }), /XINGMANG_PACKAGE_SITE/)
})

test('a classic api-only hotfix checks its own feed and still honors withdrawals', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'api-tag-plan-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const status = path.join(directory, 'service-status.json')
  const args = [path.join(__dirname, 'release-tag-plan.cjs'), '--version', '0.2.29', '--shipped', 'a'.repeat(40), '--tag-target', '', '--release-exists', 'false']
  const run = (...extra) => spawnSync(process.execPath, [...args, ...extra], { encoding: 'utf8' })
  assert.notEqual(run().status, 0)
  const api = ['--sites', 'api', '--api-live-dir', directory, '--api-status', status]
  fs.writeFileSync(status, '{}')
  fs.writeFileSync(path.join(directory, 'latest.yml'), installerManifest('0.2.28', 'windows'))
  assert.notEqual(run(...api).status, 0, 'the shared tag cannot be checked with only one feed')
  const xm = path.join(directory, 'xm')
  fs.mkdirSync(xm)
  for (const [name, text] of Object.entries(desktopFeed('1.0.0'))) fs.writeFileSync(path.join(xm, name), text)
  fs.writeFileSync(path.join(xm, 'service-status.json'), '{}')
  api.push('--live-dir', xm, '--status', path.join(xm, 'service-status.json'))
  const first = run(...api)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /action=create/)
  const xmStatus = path.join(xm, 'service-status.json')
  fs.writeFileSync(xmStatus, Buffer.concat([Buffer.from('{"badVersions":["0.2.29'), Buffer.from([0xff]), Buffer.from('"]}')]))
  const unreadable = run(...api)
  assert.equal(unreadable.status, 1)
  assert.match(unreadable.stderr, /service-status\.json.*tag 没动/)
  assert.doesNotMatch(unreadable.stdout, /action=/)
  fs.writeFileSync(xmStatus, '{}')
  fs.writeFileSync(status, '{"badVersions":["0.2.29"]}')
  assert.match(run(...api).stderr, /历史站.*撤回/)
})

test('an unselected feed cannot lose its shared tag or have it recreated on another commit', () => {
  const shippedSha = 'a'.repeat(40)
  const earlier = 'b'.repeat(40)
  const previous = { ...desktopFeed('0.2.28'), 'latest-mac.yml': desktopFeed('0.2.27')['latest-mac.yml'] }
  for (const selectedSites of ['xm', 'api']) {
    const plan = (tagTarget, other, status = '{}', releaseExists = false) => planReleaseTag({
      version: '0.2.29', shippedSha, tagTarget, selectedSites, releaseExists,
      liveManifests: selectedSites === 'xm' ? previous : other,
      apiLiveManifests: selectedSites === 'api' ? previous : other,
      statusText: selectedSites === 'xm' ? '{}' : status,
      apiStatusText: selectedSites === 'api' ? '{}' : status,
    })
    for (const tagTarget of ['', earlier]) {
      for (const name of ['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml']) {
        const current = desktopFeed('0.2.29')[name] ?? installerManifest('0.2.29', 'deb', debFileName('0.2.29', manifestArchitecture(name)))
        assert.throws(() => plan(tagTarget, { ...previous, [name]: current }), /上过更新源|仓库里却没有/)
      }
      assert.throws(() => plan(tagTarget, {}, '{}'), /tag 没动/)
      assert.throws(() => plan(tagTarget, previous, null), /tag 没动/)
      assert.throws(() => plan(tagTarget, previous, '{"badVersions":["0.2.29"]}'), /撤回/)
      assert.throws(() => plan(tagTarget, previous, '{}', true), /Release/)
      assert.throws(() => plan(tagTarget, { ...previous, 'latest.yml': '<html>maintenance</html>' }), /读回来看不懂/)
    }
    const newer = { ...previous, 'latest.yml': installerManifest('1.0.0', 'newer') }
    assert.deepEqual(plan('', newer), { action: 'create' })
    assert.deepEqual(plan(shippedSha, newer), { action: 'keep' })
    assert.throws(() => plan(earlier, newer), /tag 没动/)
    if (selectedSites === 'api') {
      assert.throws(() => plan(earlier, previous), /历史站.*人工.*tag 没动/)
    } else {
      assert.deepEqual(plan(earlier, previous), { action: 'move', from: earlier })
    }
  }
})

function installerManifest(version, bytes, name = `XingMang-AI-Manager-${version}-Setup.exe`) {
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  return YAML.stringify({ version, files: [{ url: name, sha512, size: Buffer.byteLength(bytes) }], path: name, sha512, releaseDate: '2026-12-01T00:00:00.000Z' })
}

function desktopFeed(version) {
  const files = ARCHITECTURES.map(arch => ({
    url: releaseArtifactNames(version, arch).zip, sha512: createHash('sha512').update(arch).digest('base64'), size: 12,
  }))
  return {
    'latest.yml': installerManifest(version, 'setup'),
    'latest-mac.yml': YAML.stringify({ version, files, path: files[0].url, sha512: files[0].sha512 }),
  }
}

test('reads the builder release notes without mistaking their contents for manifest fields', () => {
  const feed = desktopFeed('0.2.28')
  for (const name of Object.keys(feed)) {
    const manifest = YAML.parse(feed[name])
    manifest.releaseNotes = '- 修复显示\n- 改进下载\nversion: 1.0.0\nfiles:\n  - url: note.txt'
    manifest.files[0].xingmangSiteSignature = 's'.repeat(88)
    feed[name] = YAML.stringify(manifest).replaceAll('\n', '\r\n')
  }
  assert.deepEqual(planReleaseTag({
    version: '0.2.29', shippedSha: 'a'.repeat(40), selectedSites: 'api', liveManifests: feed, statusText: '{}',
  }), { action: 'create' })
})

for (const selectedSites of ['xm', 'api']) {
  const previous = desktopFeed('0.2.28')
  function plan(tagTarget, other = previous, status = '{}') {
    return planReleaseTag({
      version: selectedSites === 'api' ? '0.2.29' : '1.0.0',
      selectedSites, tagTarget, shippedSha: 'a'.repeat(40),
      liveManifests: selectedSites === 'api' ? other : previous,
      apiLiveManifests: selectedSites === 'xm' ? other : previous,
      statusText: selectedSites === 'api' ? status : '{}',
      apiStatusText: selectedSites === 'xm' ? status : '{}',
    })
  }

  test(`refuses tag creation and movement with a mismatched platform (${selectedSites})`, () => {
    for (const tagTarget of ['', 'b'.repeat(40)]) {
      for (const [name, wrong] of [
        ['latest-mac.yml', previous['latest.yml']],
        ['latest.yml', previous['latest-mac.yml']],
        ['latest-mac.yml', 'version: 0.2.28\n'],
        ['latest-mac.yml', previous['latest-mac.yml'].replace('Intel-x64.zip', 'Setup.exe')],
      ]) {
        assert.throws(() => plan(tagTarget, { ...previous, [name]: wrong }), /读回来看不懂.*tag 没动/)
      }
    }
  })

  test(`rejects invalid status fields even alongside a recognized name before reserving a tag (${selectedSites})`, () => {
    for (const value of [
      { updatedAt: '2026-12-29T00:00:00Z', detail: 'Service Unavailable' },
      { badVersions: [], result: 'failure', reason: 'Service Unavailable' },
      { maintenance: { active: 'false' } },
      { badVersionPlatforms: { '1.0.0': ['windows'] } },
      { rollout: { version: '0.2.28', percent: 101 } },
    ]) {
      for (const target of ['', 'b'.repeat(40), 'a'.repeat(40)]) {
        assert.throws(() => plan(target, previous, JSON.stringify(value)), /service-status\.json.*tag 没动/)
      }
    }
  })

  test(`refuses tag creation and movement with an ambiguous status (${selectedSites})`, () => {
    for (const tagTarget of ['', 'b'.repeat(40)]) {
      for (const status of [
        '{"error":"Service Unavailable"}', '{"code":503,"message":"maintenance"}',
        '{"detail":"Service Unavailable"}', '{"msg":"Service Unavailable"}', '{"title":"Service Unavailable","detail":"Try again later"}',
        '{"result":"failure","reason":"Service Unavailable"}',
        '{"success":false,"data":null}', '{"badVersions":["0.2.29"],"badVersions":[]}',
        '{"badVersions":["1.0.0"],"bad\\u0056ersions":[]}', '{"badVersions":[null]}',
        '{"badVersions":["0.2.29\uFFFD"]}', '{"badVersions":["1.0.0"],"error":"maintenance"}',
      ]) {
        assert.throws(() => plan(tagTarget, previous, status), /service-status\.json.*tag 没动/)
      }
    }
    const legitimate = '\uFEFF{"maintenance":{"active":true,"message":"{\\"badVersions\\":[]}"},"extra":{"message":"ok"},"badVersions":[]}'
    assert.equal(plan('', previous, legitimate).action, 'create')
    assert.equal(plan('a'.repeat(40), previous, legitimate).action, 'keep')
  })
}

test('accepts empty status, maintenance, scoped withdrawals and unrelated extensions', () => {
  for (const value of [
    {}, { updatedAt: '2026-12-29T00:00:00.000Z' },
    { maintenance: { active: false } },
    { maintenance: { active: true, message: '维护中', until: '2026-11-13T10:30:00Z' }, extra: { message: 'ok' } },
    { rollout: { version: '0.2.28', percent: 0, platforms: ['mac-x64'] }, minimumVersion: '0.2.27' },
    applyStatusChanges({}, {
      maintenance: 'on', message: '维护中', 'tool-route-rewrite': 'merge',
      'account-groups': 'codex=新名字|老名字', 'cli-models': 'codex.default=gpt-7; codex.previous=gpt-6',
      'payment-methods-off': 'alipay', 'features-off': 'install:codex', 'known-issue': 'home:维护中',
    }),
  ]) {
    assert.deepEqual(parseReleaseWithdrawals(JSON.stringify(value)), [])
  }
  assert.deepEqual(parseReleaseWithdrawals(JSON.stringify({
    badVersions: [' v0.2.28 '], badVersionPlatforms: { '0.2.28': [' Mac-x64 '] }, custom: 1,
  })), ['0.2.28'])
})

test('clearing the last status entry preserves extensions without making the empty status ambiguous', () => {
  const custom = { message: 'ok', nested: [1, 2] }
  const version = '0.2.29'
  const manifest = installerManifest(version, 'setup')
  for (const [start, clear] of [
    [{ maintenance: 'on' }, { maintenance: 'off' }],
    [{ 'bad-versions': '0.2.29@mac' }, { 'bad-versions': '-0.2.29' }],
    [{ rollout: '0.2.29 20' }, { rollout: 'none' }],
  ]) {
    const original = applyStatusChanges({ custom }, start)
    const cleared = applyStatusChanges(original, clear)
    assert.deepEqual(cleared.custom, custom)
    const text = JSON.stringify(cleared)
    assert.deepEqual(parseReleaseWithdrawals(text), [])
    assert.deepEqual(planReleaseTag({
      version, shippedSha: 'a'.repeat(40), statusText: text, apiStatusText: text,
    }), { action: 'create' })
    assert.doesNotThrow(() => assertNotWithdrawn(manifest, text, 'latest.yml'))
  }
  const unknown = { updatedAt: '2026-12-29T00:00:00Z', custom }
  assert.throws(() => parseReleaseWithdrawals(JSON.stringify(unknown)), /看不懂/)
  assert.throws(() => parseReleaseWithdrawals(JSON.stringify(applyStatusChanges(unknown, {}))), /看不懂/)
})

for (const [problem, field] of [
  ['a non-string feature', { featuresOff: [{ feature: ['install:codex'] }] }],
  ['a non-string page', { knownIssues: [{ page: ['home'], message: '维护中' }] }],
  ['a service failure', { failed: true }],
  ['a service error code', { 'error-code': 503 }],
  ['a failed response', { is_success: false, errMsg: 'unavailable' }],
  ['a misspelled withdrawal list', { bad_versions: ['0.2.29'] }],
  ['a second withdrawal list', { BadVersions: ['0.2.29'] }],
  ['an unfamiliar withdrawal list', { withdrawnVersions: ['0.2.29'] }],
  ['an ambiguous platform map', { badVersionsPlatforms: { '0.2.29': ['mac'] } }],
]) {
  test(`rejects ${problem} alongside real status fields at tag and upload time`, () => {
    const version = '0.2.29'
    const body = JSON.stringify({ maintenance: { active: false }, badVersions: [], ...field })
    for (const key of ['statusText', 'apiStatusText']) {
      for (const tagTarget of ['', 'a'.repeat(40), 'b'.repeat(40)]) {
        assert.throws(() => planReleaseTag({
          version, shippedSha: 'a'.repeat(40), tagTarget, [key]: body,
        }), /service-status\.json.*tag 没动/)
      }
    }
    assert.throws(() => assertNotWithdrawn(installerManifest(version, 'setup'), body, 'latest.yml'), /service-status\.json.*看不懂/)
  })
}

test('withdrawal registration and both release checks reject ambiguous versions even without a live feed', () => {
  for (const version of ['0.02.29', '0.2.29+build.1', '0.2.100000', '0.2.29-rc..1', '0.2.29-rc.01', '0.2.29-9007199254740992']) {
    const manifest = installerManifest(version, 'setup')
    assert.throws(() => applyStatusChanges({}, { 'bad-versions': version }), /版本号/, version)
    assert.throws(() => planReleaseTag({ version, shippedSha: 'a'.repeat(40) }), /版本号.*tag 没动/, version)
    assert.throws(() => assessPublish(manifest, null, 'latest.yml', 'xm'), /版本号/, version)
    assert.throws(() => assertNotWithdrawn(manifest, '{}', 'latest.yml'), /版本号/, version)
    assert.throws(() => parseReleaseWithdrawals(JSON.stringify({ badVersions: [version] })), /撤回名单/, version)
  }
})

test('checks the version in live manifests as well as in the candidate and the withdrawal list', () => {
  const ambiguous = installerManifest('0.02.28', 'previous')
  const version = '0.2.29'
  const current = installerManifest(version, 'setup')
  assert.throws(() => planReleaseTag({
    version, shippedSha: 'a'.repeat(40), liveManifests: { 'latest.yml': ambiguous },
  }), /latest\.yml.*tag 没动/)
  assert.throws(() => assessPublish(current, ambiguous, 'latest.yml', 'xm'), /版本号/)
  assert.throws(() => assertNotWithdrawn(current, '{"badVersions":["0.02.29"]}', 'latest.yml'), /撤回名单/)
  const withdrawn = JSON.stringify({ badVersions: [' V0.2.29-rc.1 '] })
  assert.doesNotThrow(() => assertNotWithdrawn(current, withdrawn, 'latest.yml'))
  assert.throws(() => assertNotWithdrawn(installerManifest('0.2.29-rc.1', 'rc'), withdrawn, 'latest.yml'), /已经被撤回/)
})

test('the excluded site check validates the requested version even with an empty status', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'excluded-version-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'service-status.json')
  fs.writeFileSync(file, '{}')
  const run = (version) => spawnSync(process.execPath, [
    path.join(__dirname, 'publish-guard.cjs'), '--site', 'api', '--name', 'service-status.json', '--excluded', file, '--version', version,
  ], { encoding: 'utf8' })
  assert.equal(run('1.0.0').status, 0)
  for (const version of ['1.0.0+custom', '1.00.0', '1.0.0-rc.01']) {
    const refused = run(version)
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /版本号/)
  }
})

test('a familiar field with the wrong value cannot stand in for a status document', () => {
  for (const body of ['', ' \n', '{"releaseGuardSignature":"stale"}', '{"updatedAt":"2026-12-29T00:00:00Z","bad_versions":["1.0.0"]}']) {
    assert.throws(() => parseReleaseWithdrawals(body), /service-status\.json/)
  }
  for (const value of [
    { updatedAt: 'unavailable' }, { maintenance: null }, { maintenance: { message: 'unavailable' } },
    { maintenance: { active: false, message: 500 } }, { badVersions: [], maintenance: 'unavailable' },
    { badVersions: ['0.2.28'], badVersionPlatforms: { '0.2.28': ['unknown'] } },
    { minimumVersion: {} }, { minimumVersionPlatforms: ['mac'] }, { rollout: { percent: 0 } },
    { toolRouteRewrite: false }, { accountGroups: { codex: 1 } }, { cliModels: { codex: 'error' } },
    { cliModels: { codex: { default: 'remote response' } } },
    { knownIssues: [{ error: 'unavailable' }] }, { paymentMethodsOff: 503 }, { featuresOff: [null] },
    { switchesUpdatedAt: false }, { releaseGuardSignature: {} }, { serviceSwitchesSignature: [] },
  ]) {
    assert.throws(() => parseReleaseWithdrawals(JSON.stringify(value)), /^Error: service-status\.json 读回来看不懂$/, Object.keys(value).join(', '))
  }
})

test('the publish guard refuses even a first 1.0 release to the excluded site', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-sites-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'latest.yml')
  function guard(site, version) {
    fs.writeFileSync(file, installerManifest(version, 'setup'))
    return spawnSync(process.execPath, [path.join(__dirname, 'publish-guard.cjs'), '--site', site, '--local', file, '--name', 'latest.yml'], { encoding: 'utf8' })
  }
  assert.equal(guard('xm', '1.0.0').status, 0)
  assert.equal(guard('api', '0.2.28').status, 0)
  for (const version of ['1.0.0', '1.0.1', '2.0.0']) {
    const refused = guard('api', version)
    assert.equal(refused.status, 1, refused.stdout)
    assert.match(refused.stderr, /未列入/)
  }
})

function runMinimumChange(t, { site, minimum, preview, current, template, published = '2.0.0' }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-status-minimum-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const live = path.join(directory, 'current.json')
  const seed = path.join(directory, 'xm-template.json')
  const output = path.join(directory, 'service-status.json')
  const summary = path.join(directory, 'summary.md')
  if (current) fs.writeFileSync(live, JSON.stringify(current))
  if (template) fs.writeFileSync(seed, JSON.stringify(template))
  const result = spawnSync(process.execPath, [
    path.join(__dirname, 'service-status.cjs'), ...(site ? ['--site', site] : []), '--current', live, '--api-template', seed,
    '--output', output, '--minimum-version', minimum, '--published-versions', published,
    '--switches-approval', preview ? 'preview' : '', ...(preview ? ['--summary', summary] : []),
  ], { encoding: 'utf8', env: { PATH: process.env.PATH } })
  if (result.status !== 0) {
    assert.equal(fs.existsSync(output), false)
    assert.equal(fs.existsSync(summary), false)
  }
  return { ...result, draft: fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : null }
}

test('both preview and publish refuse a 1.0 minimum on an excluded site even with matching feeds', (t) => {
  for (const preview of [true, false]) {
    for (const minimum of ['1.0.0', ' v1.0.1@mac-x64 ', 'V02.0.0＠windows｜mac']) {
      const refused = runMinimumChange(t, { site: 'api', minimum, preview })
      assert.equal(refused.status, 1, refused.stdout)
      assert.match(refused.stderr, /::error::历史站：.*未列入/)
    }
  }
})

test('a new api status cannot inherit an excluded minimum from the xm template', (t) => {
  const template = { minimumVersion: 'v1.0.0', minimumVersionPlatforms: ['mac'] }
  const refused = runMinimumChange(t, { site: 'api', minimum: '', template })
  assert.equal(refused.status, 1, refused.stdout)
  assert.match(refused.stderr, /::error::历史站：.*未列入/)
  const cleared = runMinimumChange(t, { site: 'api', minimum: 'none', template })
  assert.equal(cleared.status, 0, cleared.stderr)
  assert.equal(cleared.draft.minimumVersion, undefined)
  assert.equal(cleared.draft.minimumVersionPlatforms, undefined)
})

test('a legacy caller without a site can set only a minimum allowed on both sites', (t) => {
  const older = runMinimumChange(t, { minimum: '0.2.19' })
  assert.equal(older.status, 0, older.stderr)
  assert.equal(older.draft.minimumVersion, '0.2.19')
  const refused = runMinimumChange(t, { minimum: '1.0.0' })
  assert.equal(refused.status, 1, refused.stdout)
  assert.match(refused.stderr, /未列入/)
})

test('site checks preserve allowed minimums, feed checks and unrelated edits', (t) => {
  const allowed = runMinimumChange(t, { site: 'xm', minimum: '1.0.0@mac-x64', preview: true })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(allowed.draft.minimumVersion, '1.0.0')
  assert.deepEqual(allowed.draft.minimumVersionPlatforms, ['mac-x64'])
  const older = runMinimumChange(t, { site: 'api', minimum: '0.2.28' })
  assert.equal(older.status, 0, older.stderr)
  assert.equal(older.draft.minimumVersion, '0.2.28')
  const missing = runMinimumChange(t, { site: 'xm', minimum: '1.0.0', published: '1.0.0 0.2.28' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /比线上正在发的/)
  const keep = runMinimumChange(t, { site: 'api', minimum: '', current: { minimumVersion: '1.0.0' } })
  assert.equal(keep.status, 0, keep.stderr)
  assert.equal(keep.draft.minimumVersion, '1.0.0')
})

test('both status workflow phases pass the target site to the minimum version check', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/service-status.yml'), 'utf8'))
  // 默认两站都改，预览和正式写入都要把实际目标站交给最低版本校验。
  for (const job of [workflow.jobs.preview, workflow.jobs.publish]) {
    const step = job.steps.find((entry) => entry.run?.includes('--minimum-version'))
    assert.match(step.run, /for site in \$SITES; do/)
    assert.match(step.run, /--site "\$site"/)
  }
})
