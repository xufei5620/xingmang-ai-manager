const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const { createPublicKey, sign, verify } = require('node:crypto')
const fc = require('fast-check')
const vm = require('node:vm')
const ts = require('typescript')
const YAML = require('yaml')
const {
  STATUS_FIELDS,
  StatusInputError,
  applyAccountGroups,
  applyBadVersions,
  applyCliModels,
  applyFeaturesOff,
  applyKnownIssues,
  applyMinimumVersion,
  applyPaymentMethodsOff,
  applyRollout,
  applyStatusChanges,
  buildServiceSwitchesPayload,
  signServiceSwitches,
  describeStatus,
  describeStatusWarnings,
  escapeWorkflowCommand,
  isNonInteractiveCliModel,
  normalizeUntil,
  parseCurrentStatus,
  parsePublishedDates,
} = require('./service-status.cjs')
const { inspectStatusSignature, signStatus } = require('./service-status-signature.cjs')
const { PRESERVE_SYMLINKS, createPinnedWorkspace, createTestSigner } = require('./service-status-signature.test-support.cjs')

const now = new Date('2026-09-23T08:00:00.000Z')

const switchesSigner = createTestSigner()
const switchesPins = [switchesSigner.publicKey]
const switchSnapshot = {
  switchesUpdatedAt: '2026-09-23T08:00:00.000Z',
  featuresOff: [{ feature: 'install:codexDesktop', platforms: ['mac-x64', 'linux'], versions: ['1.0.0'] }],
  paymentMethodsOff: [{ method: 'wxpay' }],
  knownIssues: [{ page: 'home', message: '暂时停用', action: 'support' }],
}

function signedSwitches(status = switchSnapshot, site = 'xm') {
  return signServiceSwitches(status, site, switchesSigner.privateKey, switchesPins)
}

function switchesMatch(status, site) {
  return verify(null, Buffer.from(buildServiceSwitchesPayload(status, site)), createPublicKey(switchesSigner.privateKey), Buffer.from(status.serviceSwitchesSignature, 'base64'))
}

test('v2 binds the full canonical switch snapshot to one site, independently of the v1 guard', () => {
  const guarded = signStatus({ ...switchSnapshot, updatedAt: '2026-12-24T00:00:00.000Z', badVersions: ['0.2.25'] }, switchesSigner.privateKey, switchesPins)
  assert.equal(buildServiceSwitchesPayload(guarded, 'xm'),
    'xingmang-service-switches/v2\n{"featuresOff":[{"feature":"install:codexDesktop","platforms":["mac-x64","linux"],"versions":["1.0.0"]}],"knownIssues":[{"action":"support","message":"暂时停用","page":"home"}],"paymentMethodsOff":[{"method":"wxpay"}],"site":"xm","switchesUpdatedAt":"2026-09-23T08:00:00.000Z"}\n')
  const xm = signedSwitches(guarded)
  const api = signedSwitches(guarded, 'api')
  assert.equal(guarded.serviceSwitchesSignature, undefined)
  assert.match(xm.serviceSwitchesSignature, /^[A-Za-z0-9+/]{86}==$/)
  assert.equal(switchesMatch(xm, 'xm'), true)
  assert.equal(switchesMatch(api, 'api'), true)
  assert.equal(switchesMatch(xm, 'api'), false)
  assert.equal(switchesMatch(api, 'xm'), false)
  assert.equal(switchesMatch({ ...xm, badVersions: [], updatedAt: 'changed', releaseGuardSignature: 'bad' }, 'xm'), true)
  assert.equal(inspectStatusSignature({ ...xm, featuresOff: [], serviceSwitchesSignature: 'bad' }, switchesPins), 'signed')
  for (const change of [{ featuresOff: [] }, { knownIssues: [] }, { paymentMethodsOff: [] }, { switchesUpdatedAt: '2026-09-23T08:00:00.001Z' }]) {
    assert.equal(switchesMatch({ ...xm, ...change }, 'xm'), false)
  }
})

test('the same JSON signs identically when the caller runs in a separate context', () => {
  const snapshot = vm.runInNewContext('JSON.parse(text)', { text: JSON.stringify(switchSnapshot) })
  assert.equal(signedSwitches(snapshot).serviceSwitchesSignature, signedSwitches().serviceSwitchesSignature)
})

test('the v2 signer refuses missing, noncanonical or lossy fields before signing', () => {
  for (const site of [null, '', 'both', 'XM', '../api']) assert.throws(() => signedSwitches(switchSnapshot, site), StatusInputError)
  for (const pins of [[], [createTestSigner().publicKey]]) {
    assert.throws(() => signServiceSwitches(switchSnapshot, 'xm', switchesSigner.privateKey, pins), StatusInputError)
  }
  for (const key of Object.keys(switchSnapshot)) {
    const partial = { ...switchSnapshot }
    delete partial[key]
    assert.throws(() => signedSwitches(partial), StatusInputError, key)
  }
  for (const switchesUpdatedAt of ['2026-09-23T08:00:00Z', '2026-02-30T08:00:00.000Z', '2026-09-23T08:00:00.000+00:00', 10]) {
    assert.throws(() => signedSwitches({ ...switchSnapshot, switchesUpdatedAt }), StatusInputError)
  }
  for (const featuresOff of [
    null, {}, Array(1), ['computer-use'], [{ feature: 'install:codexdesktop' }], [{ feature: 'install:opencode' }],
    [{ feature: 'computer-use', extra: true }], [{ feature: 'computer-use' }, { feature: 'computer-use' }],
    ...[[], ['windows', 'windows'], ['MAC'], ['other'], ['mac', 4]].map((platforms) => [{ feature: 'computer-use', platforms }]),
    ...[[], ['v1.0.0'], ['broken'], ['1.0.0', '1.0.0'], Array.from({ length: 21 }, (_, i) => '1.0.' + i)].map((versions) => [{ feature: 'computer-use', versions }]),
  ]) assert.throws(() => signedSwitches({ ...switchSnapshot, featuresOff }), StatusInputError)
  for (const paymentMethodsOff of [[{ method: 'Alipay' }], [{ method: 'a'.repeat(65) }], Array.from({ length: 17 }, (_, i) => ({ method: 'pay' + i }))]) {
    assert.throws(() => signedSwitches({ ...switchSnapshot, paymentMethodsOff }), StatusInputError)
  }
  for (const entry of [
    { message: '未注明页面' }, { page: 'home', message: '请等待', action: 'open' },
    ...['', ' 多个  空格', 'a\u202eb', '链接 www.example.com', '字'.repeat(201)].map((message) => ({ page: 'all', message })),
  ]) assert.throws(() => signedSwitches({ ...switchSnapshot, knownIssues: [entry] }), StatusInputError)
  fc.assert(fc.property(fc.string().filter((name) => !['method', 'versions', 'platforms'].includes(name)), fc.jsonValue(), (name, value) => {
    const paymentMethodsOff = [{ method: 'alipay', [name]: value }]
    assert.throws(() => signedSwitches({ ...switchSnapshot, paymentMethodsOff }), StatusInputError)
  }))
})

// Run the same two local Node commands as the release step, with a fresh test-only pin.
function runSwitches({ current, site = 'xm', template, args, sign = true, approval }) {
  const directory = createPinnedWorkspace('xingmang-status-switches-', switchesPins)
  try {
    const live = path.join(directory, 'current.json')
    const seed = path.join(directory, 'xm-template.json')
    const file = path.join(directory, 'service-status.json')
    const output = path.join(directory, 'step-output')
    if (current !== undefined) fs.writeFileSync(live, JSON.stringify(current))
    if (template !== undefined) fs.writeFileSync(seed, JSON.stringify(template))
    const run = (script, argv, signing = false) => spawnSync(process.execPath, [...PRESERVE_SYMLINKS, path.join(directory, 'scripts', script), ...argv], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...(signing ? { XINGMANG_UPDATE_SIGNING_KEY: switchesSigner.privateKeyText } : {}) },
    })
    const approvalArgs = approval === undefined ? [] : ['--switches-approval', approval]
    if (approval === 'preview') approvalArgs.push('--summary', path.join(directory, 'summary.md'))
    const build = run('service-status.cjs', ['--site', site, '--current', live, '--api-template', seed, '--output', file, ...approvalArgs, ...args])
    if (build.status !== 0) {
      assert.equal(fs.existsSync(file), false)
      return { error: build.stderr }
    }
    const draft = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (approval === 'preview') {
      const line = fs.readFileSync(output, 'utf8').trim()
      assert.ok(line.startsWith(site + '_switches='))
      return { draft, approval: line.slice(line.indexOf('=') + 1) }
    }
    if (!sign) return { draft }
    const v2 = run('service-status.cjs', ['sign-switches', '--site', site, '--file', file, '--current', live], true)
    assert.equal(v2.status, 0, v2.stderr)
    const v1 = run('service-status-signature.cjs', ['sign', '--file', file], true)
    assert.equal(v1.status, 0, v1.stderr)
    return { draft, published: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

const firstSwitches = ['--features-off', 'install:CODEXDESKTOP@mac', '--known-issue', 'home: 暂时停用', '--payment-methods-off', 'Wxpay']

test('an explicit first switch snapshot replaces unsigned input and an explicit release writes three empty arrays', () => {
  const current = { featuresOff: [{ feature: 'video-studio' }], knownIssues: [{ page: 'chat', message: '未签名的内容' }] }
  const first = runSwitches({ current, args: firstSwitches, sign: false })
  assert.equal(first.error, undefined)
  assert.deepEqual(first.draft.featuresOff, [{ feature: 'install:codexDesktop', platforms: ['mac'] }])
  assert.deepEqual(first.draft.paymentMethodsOff, [{ method: 'wxpay' }])
  assert.deepEqual(first.draft.knownIssues, [{ page: 'home', message: '暂时停用' }])
  assert.equal(first.draft.serviceSwitchesSignature, undefined)
  const { published } = runSwitches({ current, args: firstSwitches })
  assert.equal(switchesMatch(published, 'xm'), true)
  assert.equal(inspectStatusSignature(published, switchesPins), 'signed')
  const cleared = runSwitches({ current: published, args: ['--features-off', '-install:codexDesktop', '--payment-methods-off', 'none', '--known-issue', 'home:none'] }).published
  assert.ok(cleared.switchesUpdatedAt > published.switchesUpdatedAt)
  assert.deepEqual([cleared.featuresOff, cleared.paymentMethodsOff, cleared.knownIssues], [[], [], []])
  assert.equal(switchesMatch(cleared, 'xm'), true)
})

test('partial edits never endorse unsigned, damaged, foreign, incomplete or newer snapshots', () => {
  const args = ['--features-off', 'remote-control']
  for (const current of [undefined, { featuresOff: [{ feature: 'computer-use' }] }]) {
    assert.match(runSwitches({ current, args, sign: false }).error ?? '', /首次/)
  }
  const signed = signedSwitches()
  const incomplete = { ...signed }
  delete incomplete.paymentMethodsOff
  const malformed = { ...switchSnapshot, featuresOff: [{ feature: 'computer-use', platforms: ['mac', 'mac'] }] }
  malformed.serviceSwitchesSignature = sign(null, Buffer.from(buildServiceSwitchesPayload(malformed, 'xm')), switchesSigner.privateKey).toString('base64')
  for (const current of [
    switchSnapshot, incomplete, malformed, { ...signed, serviceSwitchesSignature: null }, { ...signed, featuresOff: [] },
    signedSwitches(switchSnapshot, 'api'), signedSwitches({ ...switchSnapshot, switchesUpdatedAt: '9999-12-31T23:59:59.999Z' }),
  ]) assert.match(runSwitches({ current, args, sign: false }).error ?? '', /开关/)
  const edited = runSwitches({ current: { ...signed, releaseGuardSignature: 'bad' }, args }).published
  assert.deepEqual(edited.featuresOff, [...signed.featuresOff, { feature: 'remote-control' }])
  assert.deepEqual(edited.paymentMethodsOff, signed.paymentMethodsOff)
  assert.deepEqual(edited.knownIssues, signed.knownIssues)
  assert.equal(switchesMatch(edited, 'xm'), true)
})

test('maintenance never refreshes or signs old switches, even with an unsigned timestamp', () => {
  const args = ['--maintenance', 'on']
  for (const current of [signedSwitches(), switchSnapshot, { featuresOff: [{ feature: 'computer-use' }] }, { ...switchSnapshot, serviceSwitchesSignature: 'bad' }]) {
    const { published } = runSwitches({ current, args })
    assert.equal(inspectStatusSignature(published, switchesPins), 'signed')
    assert.deepEqual(published.featuresOff, current.featuresOff)
    assert.equal(published.switchesUpdatedAt, current.switchesUpdatedAt)
    assert.equal(published.serviceSwitchesSignature, current.serviceSwitchesSignature)
  }
})

test('repeating an unchanged switch cannot renew an old signed snapshot', () => {
  const current = signedSwitches()
  for (const args of [['--payment-methods-off', 'Wxpay'], ['--features-off', '-computer-use']]) {
    const { draft } = runSwitches({ current, args, sign: false })
    assert.equal(draft.switchesUpdatedAt, current.switchesUpdatedAt)
    assert.equal(draft.serviceSwitchesSignature, current.serviceSwitchesSignature)
  }
})

test('a first snapshot requires an explicit value or none for each list', () => {
  const args = ['--features-off', 'none', '--payment-methods-off', 'none', '--known-issue', 'none']
  const { draft } = runSwitches({ args, sign: false })
  assert.deepEqual([draft.featuresOff, draft.paymentMethodsOff, draft.knownIssues], [[], [], []])
  for (const [position, value] of [[1, '-computer-use'], [3, ',，'], [5, 'home: none']]) {
    const invalid = [...args]
    invalid[position] = value
    assert.match(runSwitches({ args: invalid, sign: false }).error ?? '', /首次/)
  }
})

test('the api fallback copies unrelated fields but never adopts or re-signs the xm switches', () => {
  const template = signedSwitches({ ...switchSnapshot, minimumVersion: '0.2.27', custom: 3 })
  const { draft } = runSwitches({ site: 'api', template, args: ['--maintenance', 'on'], sign: false })
  assert.equal(draft.minimumVersion, '0.2.27')
  assert.equal(draft.custom, 3)
  for (const key of [...Object.keys(switchSnapshot), 'serviceSwitchesSignature']) assert.equal(Object.hasOwn(draft, key), false)
  const { published } = runSwitches({ site: 'api', template, args: firstSwitches })
  assert.equal(switchesMatch(published, 'api'), true)
  assert.equal(switchesMatch(published, 'xm'), false)
  assert.equal(published.minimumVersion, '0.2.27')
})

test('publishing binds the approved switch timestamp, original signature, site and proposed lists without binding v1', () => {
  const current = signedSwitches()
  const args = ['--payment-methods-off', 'alipay']
  const preview = runSwitches({ current, args, approval: 'preview' })
  const { approval } = preview
  const changedGuard = { ...current, updatedAt: '2026-09-23T08:01:00.000Z', minimumVersion: '1.0.0' }
  const { published } = runSwitches({ current: changedGuard, args, approval })
  assert.equal(published.minimumVersion, changedGuard.minimumVersion)
  assert.equal(published.switchesUpdatedAt, preview.draft.switchesUpdatedAt)
  assert.equal(switchesMatch(published, 'xm'), true)

  const cached = signedSwitches({ ...switchSnapshot, switchesUpdatedAt: '2026-09-22T08:00:00.000Z' })
  for (const overrides of [
    { current: cached }, { current: signedSwitches({ ...switchSnapshot, featuresOff: [] }) },
    { site: 'api', current: signedSwitches(switchSnapshot, 'api') }, { args: ['--features-off', 'none'] },
    { approval: '' }, { approval: 'preview-forged' },
  ]) assert.match(runSwitches({ current, args, approval, sign: false, ...overrides }).error ?? '', /预览/)
  assert.equal(runSwitches({ current: cached, args: ['--maintenance', 'off'], approval: '', sign: false }).draft.switchesUpdatedAt, cached.switchesUpdatedAt)
  const bootstrap = runSwitches({ args: firstSwitches, approval: 'preview' })
  assert.match(runSwitches({ args: firstSwitches, approval: bootstrap.approval, site: 'api', sign: false }).error ?? '', /预览/)
})

test('the workflow isolates the api template and signs v2 for each output before the unchanged v1 command', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  for (const job of [workflow.jobs.preview, workflow.jobs.publish]) {
    const fetch = job.steps.find((step) => step.name === 'Fetch the status file that is live now')
    assert.match(fetch.run, /--output "\$RUNNER_TEMP\/api\/xm-template\.json"/)
    assert.equal(fetch.run.match(/--header 'Cache-Control: no-cache'/g)?.length, 2)
    const build = job.steps.find((step) => step.run?.includes('--features-off'))
    assert.match(build.run, /--api-template "\$RUNNER_TEMP\/\$site\/xm-template\.json"/)
  }
  const { preview, publish } = workflow.jobs
  const show = preview.steps.find((step) => step.name === 'Show the approver what this run would publish')
  const build = publish.steps.find((step) => step.name === 'Build the new status file')
  assert.equal(show.id, 'status')
  assert.match(show.run, /switchesApproval=preview/)
  assert.match(show.run, /--switches-approval "\$switchesApproval"/)
  assert.match(build.run, /xm\).*switchesApproval=\$XM_SWITCHES_APPROVAL/)
  assert.match(build.run, /api\).*switchesApproval=\$API_SWITCHES_APPROVAL/)
  for (const site of ['xm', 'api']) {
    assert.equal(preview.outputs[site + '_switches'], '${{ steps.status.outputs.' + site + '_switches }}')
    assert.equal(publish.env[site.toUpperCase() + '_SWITCHES_APPROVAL'], '${{ needs.preview.outputs.' + site + '_switches }}')
  }
  const signing = workflow.jobs.publish.steps.find((step) => step.name === 'Sign the release guard in the new status file')
  assert.deepEqual(Object.keys(signing.env), ['XINGMANG_UPDATE_SIGNING_KEY'])
  assert.match(signing.run, /directory="\$\{file%\/\*\}"\s+node scripts\/service-status\.cjs sign-switches --site "\$\{directory##\*\/\}" --file "\$file" --current "\$directory\/current\.json"\s+node scripts\/service-status-signature\.cjs sign --file "\$file"/)
})

const switchesBash = process.platform === 'win32' ? process.env.XINGMANG_TEST_GIT_BASH : '/bin/bash'

test('every status edit checks all sources before the first upload', {
  skip: !switchesBash && '需要 Bash，Windows 可指定 XINGMANG_TEST_GIT_BASH',
}, () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const upload = workflow.jobs.publish.steps.find((step) => step.name === 'Upload the status file')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-switch-origin-'))
  try {
    for (const site of ['xm', 'api']) {
      fs.mkdirSync(path.join(root, site))
      fs.writeFileSync(path.join(root, site, 'current.json'), site + '-current')
    }
    // Local stand-in for both reads and writes. A failed GET must never count as an absent object.
    const offline = `aws() {
  case "$1 $2" in
    's3api get-object')
      [[ "$*" = *"--range bytes=0-16384"* ]] || return 42
      case "$*" in
        *"--key xm/service-status.json"*) origin=$XM_ORIGIN ;;
        *"--key api/service-status.json"*) origin=$API_ORIGIN ;;
        *) return 43 ;;
      esac
      case "$origin" in
        NoSuchKey|AccessDenied) echo "An error occurred ($origin) when calling the GetObject operation" >&2; return 254 ;;
        16384|16385) printf '%0*d' "$origin" 0 > "\${!#}" ;;
        *) printf '%s' "$origin" > "\${!#}" ;;
      esac ;;
    's3 cp') echo "$4" >> writes ;;
    *) return 44 ;;
  esac
}
${upload.run}`
    function attempt(api, success, { approval, sites = 'xm api', xm = 'xm-current' }) {
      const result = spawnSync(switchesBash, ['--noprofile', '--norc', '-c', offline], {
        cwd: root, encoding: 'utf8', env: {
          PATH: process.env.PATH, HOME: root, RUNNER_TEMP: '.', SITES: sites, R2_BUCKET: 'test', R2_ACCOUNT_ID: 'test',
          OBJECT_PREFIX: 'xm', API_OBJECT_PREFIX: 'api', XM_SWITCHES_APPROVAL: approval, API_SWITCHES_APPROVAL: approval,
          XM_ORIGIN: xm, API_ORIGIN: api,
        },
      })
      assert.ifError(result.error)
      assert.equal(result.status === 0, success, [sites, approval, xm, api, result.stdout, result.stderr].join(' '))
      const writes = path.join(root, 'writes')
      if (success) {
        assert.deepEqual(fs.readFileSync(writes, 'utf8').trim().split('\n'), sites.split(' ').map((site) => 's3://test/' + site + '/service-status.json'))
        fs.unlinkSync(writes)
      } else {
        assert.match(result.stdout, /::error::/)
        assert.equal(fs.existsSync(writes), false)
      }
    }
    // Maintenance and rollout changes have no switch approval, but preserve fields from the same download.
    for (const approval of ['yes', '']) {
      attempt('api-newer', false, { approval })
      attempt('NoSuchKey', false, { approval })
      attempt('AccessDenied', false, { approval })
      attempt('api-current', true, { approval })
    }
    const onlyXm = { approval: '', sites: 'xm' }
    const onlyApi = { approval: '', sites: 'api' }
    attempt('api-current', false, { ...onlyXm, xm: 'xm-newer' })
    attempt('AccessDenied', true, onlyXm)
    attempt('api-current', true, { ...onlyApi, xm: 'AccessDenied' })
    const current = path.join(root, 'api', 'current.json')
    fs.writeFileSync(current, '0'.repeat(16384))
    attempt('16384', true, onlyApi)
    fs.appendFileSync(current, '0')
    attempt('16385', false, onlyApi)
    fs.unlinkSync(current)
    fs.writeFileSync(path.join(root, 'api', 'xm-template.json'), 'xm-current')
    for (const approval of ['yes', '']) {
      attempt('api-current', false, { approval })
      attempt('AccessDenied', false, { approval })
      attempt('NoSuchKey', true, { approval })
    }
    // The first api file can also inherit release fields from a separate xm download.
    attempt('NoSuchKey', false, { ...onlyApi, xm: 'xm-newer' })
    attempt('NoSuchKey', true, onlyApi)
    fs.unlinkSync(path.join(root, 'api', 'xm-template.json'))
    attempt('NoSuchKey', false, onlyApi)
    attempt('NoSuchKey', true, { ...onlyApi, xm: 'NoSuchKey' })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('turning maintenance on writes an active block with the message and a UTC end time', () => {
  const next = applyStatusChanges({}, { maintenance: 'on', message: ' 服务升级中，\n预计 23:00 恢复 ', until: '2026-09-23 23:00' }, now)
  assert.deepEqual(next.maintenance, { active: true, message: '服务升级中， 预计 23:00 恢复', until: '2026-09-23T15:00:00.000Z' })
  assert.equal(next.updatedAt, now.toISOString())
  assert.deepEqual(describeStatus(next).slice(0, 1), ['维护：打开，说明「服务升级中， 预计 23:00 恢复」，2026-09-23T15:00:00.000Z 自动结束'])
})

test('turning maintenance off removes the block but keeps every other field', () => {
  const current = { maintenance: { active: true, message: 'x' }, badVersions: ['0.2.10'], custom: 1 }
  const next = applyStatusChanges(current, { maintenance: 'off' }, now)
  assert.equal(next.maintenance, undefined)
  assert.deepEqual(next.badVersions, ['0.2.10'])
  assert.equal(next.custom, 1)
})

test('every change drops the live signature, which cannot match the new updatedAt, for the workflow to sign again (D85)', () => {
  const current = { badVersions: ['0.2.10'], updatedAt: '2026-09-22T08:00:00.000Z', releaseGuardSignature: 'old' }
  for (const changes of [{}, { maintenance: 'off' }, { 'bad-versions': '0.2.11' }]) {
    const next = applyStatusChanges(current, changes, now)
    assert.equal(Object.hasOwn(next, 'releaseGuardSignature'), false)
    assert.equal(next.updatedAt, now.toISOString())
  }
})

test('keep leaves maintenance alone and refuses a message that would go nowhere', () => {
  const current = { maintenance: { active: true, message: 'x' } }
  assert.deepEqual(applyStatusChanges(current, { maintenance: 'keep', message: '', until: '' }, now).maintenance, current.maintenance)
  assert.throws(() => applyStatusChanges(current, { maintenance: 'keep', message: 'y' }, now), StatusInputError)
})

test('rejects an end time that is unreadable or already past, and an overlong message', () => {
  assert.throws(() => normalizeUntil('tonight', now), /看不懂这个时间/)
  assert.throws(() => normalizeUntil('2026-09-23 15:59', now), /已经过去了/)
  assert.equal(normalizeUntil('2026-09-24T00:00:00+08:00', now), '2026-09-23T16:00:00.000Z')
  assert.throws(() => applyStatusChanges({}, { maintenance: 'on', message: '长'.repeat(201) }, now), /最多 200 个字/)
  assert.throws(() => applyStatusChanges({}, { maintenance: 'maybe' }, now), /on \/ off \/ keep/)
})

test('only a live file that does not exist starts from a blank status', () => {
  assert.deepEqual(parseCurrentStatus(null), {})
  assert.deepEqual(parseCurrentStatus('\uFEFF{"a":1}'), { a: 1 })
  // #500：200 回来却读不懂，多半是缓存或路由回了网页，线上真正的文件里可能还有撤回名单。
  for (const text of ['', '  \n', '<!doctype html><html></html>', 'not json', '[]', 'null', '"text"', '42']) {
    assert.throws(() => parseCurrentStatus(text), StatusInputError, JSON.stringify(text))
  }
})

test('a corrupt live file stops the script before anything is written', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-status-'))
  try {
    const current = path.join(directory, 'current.json')
    const output = path.join(directory, 'service-status.json')
    const script = path.join(__dirname, 'service-status.cjs')
    fs.writeFileSync(current, '<html>502 Bad Gateway</html>')
    const corrupt = spawnSync(process.execPath, [script, '--current', current, '--output', output, '--maintenance', 'off'], { encoding: 'utf8' })
    assert.equal(corrupt.status, 1)
    assert.match(corrupt.stderr, /不是有效的 JSON 对象/)
    assert.equal(fs.existsSync(output), false)

    // 有效的文件：只改这次填的，撤回名单与分批放量原样留着。
    fs.writeFileSync(current, JSON.stringify({ badVersions: ['0.2.10'], rollout: { version: '0.2.11', percent: 20 }, extra: 1 }))
    const valid = spawnSync(process.execPath, [script, '--current', current, '--output', output, '--maintenance', 'off'], { encoding: 'utf8' })
    assert.equal(valid.status, 0, valid.stderr)
    const written = JSON.parse(fs.readFileSync(output, 'utf8'))
    assert.deepEqual(written.badVersions, ['0.2.10'])
    assert.deepEqual(written.rollout, { version: '0.2.11', percent: 20 })
    assert.equal(written.extra, 1)

    // 线上 404：工作流删掉 current.json，从空白开始。
    fs.rmSync(current)
    const missing = spawnSync(process.execPath, [script, '--current', current, '--output', output, '--maintenance', 'off'], { encoding: 'utf8' })
    assert.equal(missing.status, 0, missing.stderr)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('the workflow keeps free text out of the shell and publishes only the status file', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8')
  const workflow = YAML.parse(source)
  const job = workflow.jobs.publish
  assert.equal(job.environment, 'release')
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  for (const step of Object.values(workflow.jobs).flatMap((entry) => entry.steps)) {
    assert.doesNotMatch(step.run ?? '', /\$\{\{\s*(inputs|github\.event)\./, `${step.name} must read inputs through env`)
  }
  const uploads = job.steps.filter((step) => /aws s3/.test(step.run ?? ''))
  assert.equal(uploads.length, 1)
  // 0.2.27 起两个站各传各的目录：前缀只能是这两个之一，和 publish-release 一致。
  assert.match(uploads[0].run, /"s3:\/\/\$R2_BUCKET\/\$prefix\/service-status\.json"/)
  assert.match(uploads[0].run, /^\s*xm\) prefix=\$OBJECT_PREFIX ;;$/m)
  assert.match(uploads[0].run, /^\s*api\) prefix=\$API_OBJECT_PREFIX ;;$/m)
  const release = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'publish-release.yml'), 'utf8')).jobs.publish
  assert.equal(job.env.OBJECT_PREFIX, release.env.OBJECT_PREFIX)
  assert.equal(job.env.API_OBJECT_PREFIX, release.env.API_OBJECT_PREFIX)
  assert.match(uploads[0].run, /--cache-control 'no-cache'/)
  assert.doesNotMatch(uploads[0].run, /latest(?:-[a-z0-9-]+)?\.yml/)
})

test('withdrawn versions are added, removed one by one, or cleared, never silently replaced', () => {
  assert.deepEqual(applyBadVersions(['0.2.8'], '0.2.10, v0.2.11').versions, ['0.2.8', '0.2.10', '0.2.11'])
  assert.deepEqual(applyBadVersions(['0.2.8', '0.2.10'], '-0.2.8').versions, ['0.2.10'])
  assert.deepEqual(applyBadVersions(['0.2.8'], 'none').versions, [])
  assert.deepEqual(applyBadVersions(['0.2.8'], '').versions, ['0.2.8'])
  assert.throws(() => applyBadVersions([], 'latest'), /0\.2\.10 这样/)
  const next = applyStatusChanges({ badVersions: ['0.2.8'] }, { 'bad-versions': 'none' }, now)
  assert.equal(next.badVersions, undefined)
})

test('a withdrawal scoped to some packages still lists the version for clients that do not read platforms (#1155 item 5)', () => {
  const next = applyStatusChanges({ badVersions: ['0.2.8'] }, { 'bad-versions': '0.2.20@mac-x64' }, now)
  // 0.2.19 及以前的客户端只读 badVersions：版本号在里面，它们照旧整版撤回。
  assert.deepEqual(next.badVersions, ['0.2.8', '0.2.20'])
  assert.deepEqual(next.badVersionPlatforms, { '0.2.20': ['mac-x64'] })
  assert.equal(describeStatus(next)[1], '撤回的版本：0.2.8、0.2.20（只撤 Mac Intel 版）（0.2.20 以前的客户端不认平台，照旧整版撤回）')
  // 再加别的平台就合起来；不带 @ 再写一次改回对所有平台撤回。
  const widened = applyStatusChanges(next, { 'bad-versions': '0.2.20@Linux-ARM64|mac-x64' }, now)
  assert.deepEqual(widened.badVersionPlatforms, { '0.2.20': ['mac-x64', 'linux-arm64'] })
  const everywhere = applyStatusChanges(widened, { 'bad-versions': '0.2.20' }, now)
  assert.deepEqual(everywhere.badVersions, ['0.2.8', '0.2.20'])
  assert.equal(everywhere.badVersionPlatforms, undefined)
  assert.equal(describeStatus(everywhere)[1], '撤回的版本：0.2.8、0.2.20')
  // 移出或清空连平台表一起去掉；只留下名单里还有的版本。
  assert.equal(applyStatusChanges(widened, { 'bad-versions': '-0.2.20' }, now).badVersionPlatforms, undefined)
  assert.equal(applyStatusChanges(widened, { 'bad-versions': 'none' }, now).badVersionPlatforms, undefined)
  // 留空 = 不改，平台表照线上原样保留。
  assert.deepEqual(applyStatusChanges(widened, { 'bad-versions': '' }, now).badVersionPlatforms, { '0.2.20': ['mac-x64', 'linux-arm64'] })
})

test('a withdrawal for every package is never narrowed in place, and platforms the client would not read are refused', () => {
  const everywhere = { badVersions: ['0.2.20'] }
  assert.throws(() => applyStatusChanges(everywhere, { 'bad-versions': '0.2.20@mac-x64' }, now), /已经对所有平台撤回了.*-0\.2\.20 0\.2\.20@mac-x64/)
  // 先移出再加，同一次就能改成只撤某几种。
  const narrowed = applyStatusChanges(everywhere, { 'bad-versions': '-0.2.20 0.2.20@mac-x64' }, now)
  assert.deepEqual(narrowed.badVersions, ['0.2.20'])
  assert.deepEqual(narrowed.badVersionPlatforms, { '0.2.20': ['mac-x64'] })
  assert.throws(() => applyBadVersions([], '0.2.20@mac-intel'), /平台只认 windows、mac、linux/)
  assert.throws(() => applyBadVersions([], '0.2.20@'), /平台只认/)
  assert.throws(() => applyBadVersions([], '0.2.20@mac@linux'), /只能写一个 @/)
  assert.throws(() => applyBadVersions(['0.2.20'], '-0.2.20@mac-x64'), /移出撤回名单时只写版本号/)
  // 线上那份里读不懂的平台表，客户端当成对所有平台撤回，这里也一样：不能就地收窄。
  const garbled = { badVersions: ['0.2.20'], badVersionPlatforms: { '0.2.20': ['mac-intel'] } }
  assert.throws(() => applyStatusChanges(garbled, { 'bad-versions': '0.2.20@mac-x64' }, now), /已经对所有平台撤回了/)
  assert.equal(describeStatus(garbled)[1], '撤回的版本：0.2.20')
})

test('windows-arm64 is refused because no Windows machine reports it (#1335 item 7)', () => {
  // Windows 只出 x64 包，ARM 电脑上模拟跑着的也是它，客户端算出来是 windows、windows-x64。
  for (const [field, input] of [['bad-versions', '0.2.21@windows-arm64'], ['rollout', '0.2.21 20@mac-x64|windows-arm64'], ['minimum-version', '0.2.21@Windows-ARM64']]) {
    assert.throws(() => applyStatusChanges({}, { [field]: input, 'published-versions': '0.2.21' }, now), /Windows 目前只有 x64 安装包.*windows-x64/)
  }
  assert.deepEqual(applyBadVersions([], '0.2.21@windows-x64|windows').platforms, { '0.2.21': ['windows-x64', 'windows'] })
})

test('the live file is read the way the client reads it, case and v prefix included (#1335 item 8)', () => {
  // 手改线上文件写成 Mac-X64：客户端规整成 mac-x64、只撤 Intel 版 Mac，预览得照实说，下次运行也不能把它丢掉。
  const handEdited = { badVersions: ['0.2.20'], badVersionPlatforms: { '0.2.20': [' Mac-X64 '] } }
  assert.equal(describeStatus(handEdited)[1], '撤回的版本：0.2.20（只撤 Mac Intel 版）（0.2.20 以前的客户端不认平台，照旧整版撤回）')
  assert.deepEqual(applyStatusChanges(handEdited, { 'bad-versions': '0.2.21' }, now).badVersionPlatforms, { '0.2.20': ['mac-x64'] })
  assert.deepEqual(applyStatusChanges(handEdited, { 'bad-versions': '0.2.20@linux' }, now).badVersionPlatforms, { '0.2.20': ['mac-x64', 'linux'] })
  // 版本号带 v、带空白的，跟客户端一样当成同一个版本，两份平台表合起来。
  const prefixed = { badVersions: ['v0.2.20 '], badVersionPlatforms: { 'v0.2.20': ['mac-x64'], '0.2.20': ['LINUX'] } }
  assert.equal(describeStatus(prefixed)[1], '撤回的版本：0.2.20（只撤 Mac Intel 版、Linux）（0.2.20 以前的客户端不认平台，照旧整版撤回）')
  const merged = applyStatusChanges(prefixed, { 'bad-versions': '0.2.21' }, now)
  assert.deepEqual(merged.badVersions, ['0.2.20', '0.2.21'])
  assert.deepEqual(merged.badVersionPlatforms, { '0.2.20': ['mac-x64', 'linux'] })
  // 其中一份读不懂，客户端就整版撤回：这里也一样，预览不说「只撤」，也不能就地收窄。
  const halfGarbled = { badVersions: ['0.2.20'], badVersionPlatforms: { 'v0.2.20': ['mac-x64'], '0.2.20': ['mac-intel'] } }
  assert.equal(describeStatus(halfGarbled)[1], '撤回的版本：0.2.20')
  assert.throws(() => applyStatusChanges(halfGarbled, { 'bad-versions': '0.2.20@mac-x64' }, now), /已经对所有平台撤回了/)
  // 分批和最低版本的平台表同样规整着读。
  assert.equal(describeStatus({ rollout: { version: '0.2.21', percent: 0, platforms: ['MAC-x64'] } })[2], '分批放量：0.2.21 先不自动推，只给自己点「检查更新」的人（只管 Mac Intel 版，别的全放；0.2.20 以前的客户端不认平台，对所有平台分批）')
  assert.match(describeStatus({ minimumVersion: '0.2.21', minimumVersionPlatforms: ['Mac-X64'] })[3], /只拦 Mac Intel 版/)
})

test('a platform scope is refused where every client it would reach ignores platforms (#1335 item 9)', () => {
  // 撤回看跑着那一版的客户端：0.2.20 以前的都不认平台，带 @ 照样整版撤回。
  assert.throws(() => applyBadVersions([], '0.2.18@mac-x64'), /0\.2\.18 比 0\.2\.20 早.*写「0\.2\.18」/)
  assert.deepEqual(applyBadVersions([], '0.2.18').versions, ['0.2.18'])
  assert.deepEqual(applyBadVersions([], '0.2.20@mac-x64').platforms, { '0.2.20': ['mac-x64'] })
  // 分批和最低版本管的是比它低的客户端：不比 0.2.20 新，被管到的全都不认平台。
  assert.throws(() => applyRollout(undefined, '0.2.20 20@mac-x64'), /分批放量的 0\.2\.20 不比 0\.2\.20 新/)
  assert.deepEqual(applyRollout(undefined, '0.2.21 20@mac-x64'), { version: '0.2.21', percent: 20, platforms: ['mac-x64'] })
  assert.throws(() => applyStatusChanges({}, { 'minimum-version': '0.2.19@mac-x64', 'published-versions': '0.2.21' }, now), /最低版本 0\.2\.19 不比 0\.2\.20 新/)
  assert.equal(applyStatusChanges({}, { 'minimum-version': '0.2.19', 'published-versions': '0.2.21' }, now).minimumVersion, '0.2.19')
  assert.equal(applyStatusChanges({ minimumVersion: '0.2.19' }, { 'minimum-version': 'none@mac-x64' }, now).minimumVersion, undefined)
})

test('a staged rollout names a version and a share of machines', () => {
  assert.deepEqual(applyRollout(undefined, '0.2.11 20'), { version: '0.2.11', percent: 20 })
  assert.deepEqual(applyRollout(undefined, 'v0.2.11 100%'), { version: '0.2.11', percent: 100 })
  assert.equal(applyRollout({ version: '0.2.11', percent: 20 }, 'none'), undefined)
  assert.throws(() => applyRollout(undefined, '0.2.11'), /版本号 空格 百分比/)
  assert.throws(() => applyRollout(undefined, '0.2.11 150'), /最多 100/)
  const next = applyStatusChanges({}, { rollout: '0.2.11 20' }, now)
  assert.deepEqual(describeStatus(next).slice(1), ['撤回的版本：无', '分批放量：0.2.11 先给 20% 的电脑', '最低版本：无', '换线路时：只改工具配置里的地址', '型号表：无（客户端用程序自带的）', '分组对照：无（客户端按写死的名字认）', '已知问题提示：无', '充值页藏掉的付款方式：无', '关掉的功能：无'])
})

test('a staged rollout can hold back only some packages and lets the rest through (#1155 item 5)', () => {
  assert.deepEqual(applyRollout(undefined, '0.2.21 0@mac-x64'), { version: '0.2.21', percent: 0, platforms: ['mac-x64'] })
  assert.deepEqual(applyRollout(undefined, 'v0.2.21 20% @ mac-x64|linux'), { version: '0.2.21', percent: 20, platforms: ['mac-x64', 'linux'] })
  assert.throws(() => applyRollout(undefined, '0.2.21 20@macos'), /平台只认/)
  const next = applyStatusChanges({}, { rollout: '0.2.21 0@mac-x64' }, now)
  // 0.2.19 及以前的客户端只读 version 和 percent：对所有平台分批，只会推得更慢。
  assert.deepEqual(next.rollout, { version: '0.2.21', percent: 0, platforms: ['mac-x64'] })
  assert.equal(describeStatus(next)[2], '分批放量：0.2.21 先不自动推，只给自己点「检查更新」的人（只管 Mac Intel 版，别的全放；0.2.20 以前的客户端不认平台，对所有平台分批）')
  assert.deepEqual(applyStatusChanges(next, { rollout: '0.2.21 50' }, now).rollout, { version: '0.2.21', percent: 50 })
})

test('a zero rollout reads as manual checks only', () => {
  assert.deepEqual(applyRollout(undefined, '0.2.18 0'), { version: '0.2.18', percent: 0 })
  const next = applyStatusChanges({}, { rollout: '0.2.18 0' }, now)
  assert.equal(describeStatus(next)[2], '分批放量：0.2.18 先不自动推，只给自己点「检查更新」的人')
})

test('a minimum version is compared with the feed segment by segment as numbers', () => {
  assert.equal(applyMinimumVersion(undefined, '0.2.9', ['0.2.10']), '0.2.9')
  assert.throws(() => applyMinimumVersion(undefined, '0.2.10', ['0.2.9']), /比线上正在发的 0\.2\.9 还高/)
  assert.equal(applyMinimumVersion(undefined, '0.2.10', ['0.2.10', '0.3.0']), '0.2.10')
  assert.throws(() => applyMinimumVersion(undefined, '0.3.0', ['0.2.99', '1.0.0']), /比线上正在发的 0\.2\.99、1\.0\.0 还高/)
  assert.throws(() => applyMinimumVersion(undefined, '1.0.0', ['0.99999.99999']), /还高/)
  assert.equal(applyMinimumVersion(undefined, '00.02.010', ['0.2.10']), '00.02.010')
  assert.throws(() => applyMinimumVersion(undefined, '0.2.10', ['00.02.009']), /比线上正在发的 00\.02\.009 还高/)
  assert.equal(applyMinimumVersion(undefined, ' V0.2.9 ', ['v0.2.9']), '0.2.9')
  assert.equal(applyMinimumVersion(undefined, '99999.99999.99999', ['99999.99999.99999']), '99999.99999.99999')
  assert.throws(() => applyMinimumVersion(undefined, '0.2.9', ['0.2.9-beta']), /0\.2\.10 这样/)
  assert.throws(() => applyMinimumVersion(undefined, '0.2.9', ['0.2.9+build']), /0\.2\.10 这样/)
  assert.throws(() => applyMinimumVersion(undefined, '123456.0.0', ['0.2.9']), /0\.2\.10 这样/)
})

test('a minimum version never goes above what the feed is publishing', () => {
  assert.equal(applyMinimumVersion(undefined, 'v0.2.12', ['0.2.12', '0.2.13']), '0.2.12')
  assert.equal(applyMinimumVersion('0.2.12', '', []), '0.2.12')
  assert.equal(applyMinimumVersion('0.2.12', 'none', []), undefined)
  assert.throws(() => applyMinimumVersion(undefined, '0.2.13', ['0.2.12', '0.2.13']), /比线上正在发的 0\.2\.12、0\.2\.13 还高/)
  assert.throws(() => applyMinimumVersion(undefined, '0.2.12', []), /读不到线上的更新清单/)
  assert.throws(() => applyMinimumVersion(undefined, '0.2.12-beta', ['0.2.12']), /0\.2\.10 这样/)
  const next = applyStatusChanges({ badVersions: ['0.2.10'] }, { 'minimum-version': '0.2.11', 'published-versions': '0.2.11 0.2.11' }, now)
  assert.equal(next.minimumVersion, '0.2.11')
  assert.deepEqual(next.badVersions, ['0.2.10'])
  assert.equal(describeStatus(next)[3], '最低版本：0.2.11（更低的必须先更新，只有 0.2.11 及以后的客户端认）')
  assert.equal(applyStatusChanges(next, { 'minimum-version': 'none' }, now).minimumVersion, undefined)
})

test('a minimum version can stop only some packages and is still checked against every platform (#1155 item 5)', () => {
  const next = applyStatusChanges({}, { 'minimum-version': '0.2.21@mac-x64', 'published-versions': '0.2.21 0.2.21' }, now)
  // 0.2.19 及以前的客户端只读 minimumVersion，对所有平台都拦，所以仍要每个平台都有不低于它的版本可装。
  assert.equal(next.minimumVersion, '0.2.21')
  assert.deepEqual(next.minimumVersionPlatforms, ['mac-x64'])
  assert.equal(describeStatus(next)[3], '最低版本：0.2.21（更低的必须先更新，只有 0.2.11 及以后的客户端认；只拦 Mac Intel 版，0.2.20 以前的客户端不认平台，对所有平台都拦）')
  assert.throws(() => applyStatusChanges({}, { 'minimum-version': '0.2.21@mac-x64', 'published-versions': '0.2.20 0.2.21' }, now), /比线上正在发的 0\.2\.20、0\.2\.21 还高/)
  // 留空连平台一起保留；不带 @ 重设改回对所有平台；none 一起去掉。
  assert.deepEqual(applyStatusChanges(next, {}, now).minimumVersionPlatforms, ['mac-x64'])
  const everywhere = applyStatusChanges(next, { 'minimum-version': '0.2.21', 'published-versions': '0.2.21' }, now)
  assert.equal(everywhere.minimumVersion, '0.2.21')
  assert.equal(everywhere.minimumVersionPlatforms, undefined)
  const cleared = applyStatusChanges(next, { 'minimum-version': 'none' }, now)
  assert.equal(cleared.minimumVersion, undefined)
  assert.equal(cleared.minimumVersionPlatforms, undefined)
})

test('the workflow checks the live manifests before it sets a minimum version', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  assert.ok(workflow.on.workflow_dispatch.inputs.minimum_version)
  const steps = workflow.jobs.publish.steps
  const build = steps.find((step) => /service-status\.cjs/.test(step.run ?? ''))
  assert.match(build.run, /--minimum-version "\$MINIMUM_VERSION"/)
  // 两个站各比各的清单。
  assert.match(build.run, /--published-versions "\$versions"/)
  assert.match(build.run, /^\s*xm\) versions=\$PUBLISHED_VERSIONS; dates=\$PUBLISHED_DATES ;;$/m)
  assert.match(build.run, /^\s*api\) versions=\$API_PUBLISHED_VERSIONS; dates=\$API_PUBLISHED_DATES ;;$/m)
  assert.equal(build.env.PUBLISHED_VERSIONS, '${{ steps.published.outputs.versions }}')
  assert.equal(build.env.API_PUBLISHED_VERSIONS, '${{ steps.published.outputs.api_versions }}')
  assert.equal(build.env.MINIMUM_VERSION, '${{ inputs.minimum_version }}')
  const manifests = steps.findIndex((step) => /latest-mac\.yml/.test(step.run ?? ''))
  assert.ok(manifests >= 0 && manifests < steps.indexOf(build))
  // 每个平台都要读，Linux 两个架构各一份：漏读 Linux 的话，最低版本可能被设得比线上
  // Linux 正在发的还高，Linux 客户就被挡在门外、又找不到能装的新版本。没发过的平台
  // 404 跳过。
  const { UPDATE_MANIFEST_NAMES } = require('./update-release-utils.cjs')
  assert.ok(steps[manifests].run.includes(`for manifest in ${UPDATE_MANIFEST_NAMES.join(' ')}; do`))
  assert.match(steps[manifests].run, /404\) echo "\$\{label\}线上没有 \$manifest，跳过这个平台"/)
})

test('the tool route rewrite switch writes merge, drops the field for targeted and keeps it otherwise', () => {
  const merged = applyStatusChanges({ badVersions: ['0.2.10'] }, { 'tool-route-rewrite': 'merge' }, now)
  assert.equal(merged.toolRouteRewrite, 'merge')
  assert.deepEqual(merged.badVersions, ['0.2.10'])
  assert.equal(describeStatus(merged)[4], '换线路时：整份重写工具配置（老办法，只有 0.2.18 及以后的客户端认）')
  assert.equal(applyStatusChanges(merged, { 'tool-route-rewrite': 'keep' }, now).toolRouteRewrite, 'merge')
  assert.equal(applyStatusChanges(merged, {}, now).toolRouteRewrite, 'merge')
  assert.equal('toolRouteRewrite' in applyStatusChanges(merged, { 'tool-route-rewrite': 'targeted' }, now), false)
  assert.throws(() => applyStatusChanges({}, { 'tool-route-rewrite': 'full' }, now), StatusInputError)
})

test('the workflow offers the tool route rewrite switch and passes only its keyword to the script', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const input = workflow.on.workflow_dispatch.inputs.tool_route_rewrite
  assert.equal(input.default, 'keep: 不改')
  assert.deepEqual(input.options.map((option) => option.split(':')[0]), ['keep', 'targeted', 'merge'])
  const build = workflow.jobs.publish.steps.find((step) => step.name === 'Build the new status file')
  assert.equal(build.env.TOOL_ROUTE_REWRITE, '${{ inputs.tool_route_rewrite }}')
  assert.match(build.run, /--tool-route-rewrite "\$\{TOOL_ROUTE_REWRITE%%:\*\}"/)
})

test('the account group map sets only the roles it names and keeps the rest of the live file', () => {
  const current = { badVersions: ['0.2.10'], accountGroups: { claude: ['Claude-MAX订阅'], grok: ['Grok-中转/订阅'] } }
  const next = applyStatusChanges(current, { 'account-groups': 'codex=GPT 主力|GPT-中转/订阅； image = 画图专线 | 图片模型-中转/订阅' }, now)
  assert.deepEqual(next.accountGroups, {
    claude: ['Claude-MAX订阅'],
    codex: ['GPT 主力', 'GPT-中转/订阅'],
    grok: ['Grok-中转/订阅'],
    image: ['画图专线', '图片模型-中转/订阅'],
  })
  assert.deepEqual(next.badVersions, ['0.2.10'])
  assert.equal(describeStatus(next)[6], '分组对照：Claude Code 用「Claude-MAX订阅」；Codex 用「GPT 主力」，没有再用「GPT-中转/订阅」；Grok 用「Grok-中转/订阅」；画图 用「画图专线」，没有再用「图片模型-中转/订阅」（只有 0.2.19 及以后的客户端认）')
  assert.deepEqual(applyStatusChanges(next, {}, now).accountGroups, next.accountGroups)
})

test('the account group map drops one role or the whole map on none', () => {
  const current = { accountGroups: { claude: ['Claude 主力'], codex: ['GPT 主力'] } }
  assert.deepEqual(applyAccountGroups(current.accountGroups, 'claude=none'), { codex: ['GPT 主力'] })
  assert.equal(applyAccountGroups({ codex: ['GPT 主力'] }, 'codex=none'), undefined)
  const cleared = applyStatusChanges(current, { 'account-groups': 'none' }, now)
  assert.equal('accountGroups' in cleared, false)
  assert.equal(describeStatus(cleared)[6], '分组对照：无（客户端按写死的名字认）')
})

test('the account group map refuses anything the client would quietly skip', () => {
  for (const input of ['gemini=Gemini-中转/订阅', 'video=视频模型-中转/订阅', 'codex', 'codex=GPT 主力||GPT-中转/订阅', `codex=${'x'.repeat(129)}`, 'codex=坏\u0007名字', `codex=${Array.from({ length: 9 }, (_, index) => `GPT ${index}`).join('|')}`]) {
    assert.throws(() => applyAccountGroups({}, input), StatusInputError, input)
  }
})

test('the workflow offers the account group map and hands it to the script through the environment', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const inputs = workflow.on.workflow_dispatch.inputs
  assert.equal(inputs.account_groups.type, 'string')
  assert.equal(inputs.account_groups.required, false)
  // GitHub 手动运行最多 25 个输入（2025-12-04 起，之前是 10 个），再加之前先合并旧的。
  assert.ok(Object.keys(inputs).length <= 25)
  const build = workflow.jobs.publish.steps.find((step) => step.name === 'Build the new status file')
  assert.equal(build.env.ACCOUNT_GROUPS, '${{ inputs.account_groups }}')
  assert.match(build.run, /--account-groups "\$ACCOUNT_GROUPS"/)
})

test('the model table sets only the fields it names and keeps the rest of the live file', () => {
  const current = { badVersions: ['0.2.10'], cliModels: { claude: { previous: ['claude-opus-5'] }, codex: { default: 'gpt-6-astra', retired: ['gpt-5.5'] } } }
  const next = applyStatusChanges(current, { 'cli-models': 'codex.default=gpt-7； codex.previous = gpt-6-astra ; grok.retired=grok-4.6|grok-4.5' }, now)
  assert.deepEqual(next.cliModels, {
    claude: { previous: ['claude-opus-5'] },
    codex: { default: 'gpt-7', retired: ['gpt-5.5'], previous: ['gpt-6-astra'] },
    grok: { retired: ['grok-4.6', 'grok-4.5'] },
  })
  assert.deepEqual(next.badVersions, ['0.2.10'])
  assert.equal(describeStatus(next)[5], '型号表：Claude Code 上一代 claude-opus-5；Codex 默认 gpt-7，上一代 gpt-6-astra，已下架 gpt-5.5；Grok 已下架 grok-4.6、grok-4.5（没写的照程序自带的，只有 0.2.20 及以后的客户端认）')
  assert.deepEqual(applyStatusChanges(next, {}, now).cliModels, next.cliModels)
})

test('the model table drops a field, a tool or the whole table on none', () => {
  const current = { claude: { default: 'claude-opus-5-5', previous: ['claude-opus-5'] }, codex: { default: 'gpt-7' } }
  assert.deepEqual(applyCliModels(current, 'claude.previous=none'), { claude: { default: 'claude-opus-5-5' }, codex: { default: 'gpt-7' } })
  assert.deepEqual(applyCliModels(current, 'claude=none'), { codex: { default: 'gpt-7' } })
  assert.equal(applyCliModels({ codex: { default: 'gpt-7' } }, 'codex.default=none'), undefined)
  const cleared = applyStatusChanges({ cliModels: current }, { 'cli-models': 'none' }, now)
  assert.equal('cliModels' in cleared, false)
  assert.equal(describeStatus(cleared)[5], '型号表：无（客户端用程序自带的）')
})

test('the model table refuses anything the client would quietly skip or contradict', () => {
  for (const input of [
    'gemini.default=gemini-4', 'image.default=gpt-image-3', 'codex', 'codex=gpt-7', 'codex.latest=gpt-7',
    'codex.default=gpt-7|gpt-8', 'codex.default=gpt 7', 'codex.previous=gpt-6-astra||gpt-6-sol', 'codex.retired=gpt-5.5"',
    `codex.default=${'x'.repeat(129)}`, `codex.previous=${Array.from({ length: 9 }, (_, index) => `gpt-${index}`).join('|')}`,
    'codex.default=gpt-7; codex.retired=gpt-7', 'codex.default=gpt-7; codex.previous=gpt-7', 'codex.previous=gpt-6; codex.retired=gpt-6',
  ]) {
    assert.throws(() => applyCliModels({}, input), StatusInputError, input)
  }
  // 和线上已有的那几样合起来才矛盾，也要当场报出来。
  assert.throws(() => applyCliModels({ codex: { default: 'gpt-7' } }, 'codex.retired=gpt-7'), /同时写在下架名单里/)
})

// #1154 第 3 条：默认、上一代写成画图、向量、审查专用的型号，客户端会悄悄不认。
test('the model table refuses a default or previous model the tool cannot chat with', () => {
  for (const input of [
    'codex.default=gpt-image-2', 'codex.default=codex-auto-review', 'codex.previous=gpt-6-astra|text-embedding-3-large',
    'grok.default=grok-imagine-image', 'claude.previous=dall-e-3',
  ]) {
    assert.throws(() => applyCliModels({}, input), /答不了话/, input)
  }
  assert.deepEqual(applyCliModels({}, 'codex.retired=gpt-image-1|gpt-5.5'), { codex: { retired: ['gpt-image-1', 'gpt-5.5'] } })
})

test('the workflow recognizes the same models the client will not take as a default', () => {
  const file = path.join(__dirname, '..', 'electron', 'cli-model-defaults.ts')
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const client = { exports: {} }
  vm.compileFunction(compiled, ['require', 'module', 'exports'], { filename: file })(require, client, client.exports)
  for (const name of [
    'gpt-6-astra', 'claude-opus-5-5', 'grok-4.6', 'minimax-m2', 'codex-custom', 'codex-auto-review', 'vendor/codex_auto_review',
    'gpt-image-2', 'dall-e-3', 'grok-imagine-video-1.5', 'jimeng_high_aes_general_v21_L', 'minimax-h3-fast', 'sora-2',
    'text-embedding-3-large', 'tts-1', 'whisper-1', 'gpt-4o-transcribe', 'omni-moderation-latest', 'gemini-3.1-flash-image', 'imagen-4',
  ]) {
    assert.equal(isNonInteractiveCliModel(name), client.exports.isNonInteractiveCliModel(name), name)
  }
})

test('the workflow offers the model table and hands it to the script through the environment', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const inputs = workflow.on.workflow_dispatch.inputs
  assert.equal(inputs.cli_models.type, 'string')
  assert.equal(inputs.cli_models.required, false)
  assert.ok(Object.keys(inputs).length <= 25)
  const build = workflow.jobs.publish.steps.find((step) => step.name === 'Build the new status file')
  assert.equal(build.env.CLI_MODELS, '${{ inputs.cli_models }}')
  assert.match(build.run, /--cli-models "\$CLI_MODELS"/)
})

test('release dates from the manifests keep the newest per version and skip what they cannot read', () => {
  const dates = parsePublishedDates(' 0.2.19=2026-10-16T18:00:00.000Z v0.2.19=2026-10-16T18:40:00.000Z 0.2.18=2026-10-10T00:00:00Z =2026-10-16T00:00:00Z 0.2.20= 0.2=2026-10-16T00:00:00Z 0.2.21=yesterday')
  assert.deepEqual([...dates], [['0.2.19', Date.parse('2026-10-16T18:40:00.000Z')], ['0.2.18', Date.parse('2026-10-10T00:00:00Z')]])
  assert.equal(parsePublishedDates(undefined).size, 0)
})

// #1114：0.2.19 发出去 12 分钟，一次运行就清掉「先给两成」、又把最低版本抬到 0.2.19。
const releasedAt = '2026-10-16T18:40:00.000Z'
function minutesAfterRelease(minutes) {
  return new Date(Date.parse(releasedAt) + minutes * 60 * 1000)
}

test('raising the minimum to a package that is not a day old warns but still publishes', () => {
  const current = { minimumVersion: '0.2.11' }
  const changes = { 'minimum-version': '0.2.19', 'published-versions': '0.2.19 0.2.19', 'published-dates': `0.2.19=${releasedAt} 0.2.19=2026-10-16T18:20:00.000Z` }
  const next = applyStatusChanges(current, changes, minutesAfterRelease(29))
  assert.equal(next.minimumVersion, '0.2.19')
  const [warning, ...rest] = describeStatusWarnings(current, next, changes, minutesAfterRelease(29))
  assert.deepEqual(rest, [])
  assert.match(warning, /^最低版本 0\.2\.19 的包出来还不到 1 小时（按更新清单里的出包时间算）/)
  assert.match(warning, /服务端已经先改了、旧版本不能用了/)
  assert.match(describeStatusWarnings(current, next, changes, minutesAfterRelease(23 * 60 + 59))[0], /出来才 23 小时/)
  assert.deepEqual(describeStatusWarnings(current, next, changes, minutesAfterRelease(24 * 60)), [])
})

test('the fresh minimum warning stays quiet when nothing about the minimum changes or its age is unknown', () => {
  const changes = { 'minimum-version': '0.2.19', 'published-versions': '0.2.19', 'published-dates': `0.2.19=${releasedAt}` }
  const now = minutesAfterRelease(12)
  // 原样重填一遍：客户那边什么都不变。
  const same = { minimumVersion: '0.2.19' }
  assert.deepEqual(describeStatusWarnings(same, applyStatusChanges(same, changes, now), changes, now), [])
  // 取消最低版本、这次没碰最低版本，都不提醒。
  assert.deepEqual(describeStatusWarnings(same, applyStatusChanges(same, { 'minimum-version': 'none' }, now), {}, now), [])
  assert.deepEqual(describeStatusWarnings(same, applyStatusChanges(same, { maintenance: 'off' }, now), {}, now), [])
  // 清单里没有出包时间，或者最低版本比线上正在发的旧：看不出它出来多久，不猜。
  const older = { 'minimum-version': '0.2.18', 'published-versions': '0.2.19', 'published-dates': `0.2.19=${releasedAt}` }
  assert.deepEqual(describeStatusWarnings({}, applyStatusChanges({}, older, now), older, now), [])
  const undated = { ...changes, 'published-dates': '0.2.19=' }
  assert.deepEqual(describeStatusWarnings({}, applyStatusChanges({}, undated, now), undated, now), [])
})

test('clearing a staged rollout in the same run that sets a minimum warns and names the rollout it removed', () => {
  const now = minutesAfterRelease(24 * 60 * 3)
  const changes = { rollout: 'none', 'minimum-version': '0.2.19', 'published-versions': '0.2.19', 'published-dates': `0.2.19=${releasedAt}` }
  for (const [rollout, label] of [[{ version: '0.2.19', percent: 20 }, '0.2.19 先给 20% 的电脑'], [{ version: '0.2.19', percent: 0 }, '0.2.19 先不自动推，只给自己点「检查更新」的人']]) {
    const current = { rollout }
    const next = applyStatusChanges(current, changes, now)
    assert.equal(next.rollout, undefined)
    assert.deepEqual(describeStatusWarnings(current, next, changes, now), [`这一次把分批放量（原来是「${label}」）清掉、全部放开，同时又把最低版本设成 0.2.19：新版本一次就到所有人手上，分批观察这一步等于跳过。不是非这样不可的，先 Reject，分两次跑：先放开观察，再设最低版本。`])
  }
  // 已经全放开的、线上本来就没有放量的、只清放量不设最低版本的，都不提醒。
  for (const [current, input] of [[{ rollout: { version: '0.2.19', percent: 100 } }, changes], [{}, changes], [{ rollout: { version: '0.2.19', percent: 20 } }, { rollout: 'none' }]]) {
    assert.deepEqual(describeStatusWarnings(current, applyStatusChanges(current, input, now), input, now), [], JSON.stringify([current, input]))
  }
})

test('the 0.2.19 run raises both warnings', () => {
  const current = { rollout: { version: '0.2.19', percent: 20 }, minimumVersion: '0.2.11' }
  const changes = { rollout: 'none', 'minimum-version': '0.2.19', 'published-versions': '0.2.19 0.2.19 0.2.19', 'published-dates': `0.2.19=${releasedAt} 0.2.19=${releasedAt}` }
  const now = minutesAfterRelease(12)
  const warnings = describeStatusWarnings(current, applyStatusChanges(current, changes, now), changes, now)
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /^最低版本 0\.2\.19 的包出来还不到 1 小时/)
  assert.match(warnings[1], /^这一次把分批放量（原来是「0\.2\.19 先给 20% 的电脑」）清掉/)
})

test('the script prints the warnings as workflow annotations and writes the approval summary', () => {
  assert.equal(escapeWorkflowCommand('先给 20% 的电脑\r\n下一行'), '先给 20%25 的电脑%0D%0A下一行')
  // 线上那份签没签名也会进提示（D85）：脚本在只钉测试钥匙的临时目录里跑。
  const signer = createTestSigner()
  const directory = createPinnedWorkspace('xingmang-status-', [signer.publicKey])
  try {
    const current = path.join(directory, 'current.json')
    const output = path.join(directory, 'service-status.json')
    const summary = path.join(directory, 'summary.md')
    const script = path.join(directory, 'scripts', 'service-status.cjs')
    const run = (...args) => spawnSync(process.execPath, [...PRESERVE_SYMLINKS, script, '--current', current, '--output', output, ...args, '--summary', summary], { encoding: 'utf8' })
    const live = { rollout: { version: '0.2.19', percent: 20 } }
    fs.writeFileSync(current, JSON.stringify(signStatus(live, signer.privateKey, [signer.publicKey])))
    const released = new Date(Date.now() - 2 * 60 * 60 * 1000 - 60 * 1000).toISOString()
    const warned = run('--rollout', 'none', '--minimum-version', '0.2.19', '--published-versions', ' 0.2.19', '--published-dates', ` 0.2.19=${released}`)
    assert.equal(warned.status, 0, warned.stderr)
    assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).minimumVersion, '0.2.19')
    const annotations = warned.stdout.split('\n').filter((line) => line.startsWith('::warning::'))
    assert.equal(annotations.length, 2)
    assert.match(annotations[0], /^::warning::最低版本 0\.2\.19 的包出来才 2 小时/)
    assert.match(annotations[1], /「0\.2\.19 先给 20%25 的电脑」/)
    const markdown = fs.readFileSync(summary, 'utf8')
    assert.match(markdown, /^### 批准以后，线上的状态文件会是这样\n\n- 维护：关闭\n/)
    assert.match(markdown, /\n- 最低版本：0\.2\.19（/)
    assert.match(markdown, /\n#### ⚠️ 批之前看一眼\n\n- 最低版本 0\.2\.19 的包出来才 2 小时/)
    assert.match(markdown, /「0\.2\.19 先给 20% 的电脑」/)

    // 没什么要提醒的：只有摘要，没有警告。
    fs.rmSync(summary)
    const quiet = run('--maintenance', 'off')
    assert.equal(quiet.status, 0, quiet.stderr)
    assert.doesNotMatch(quiet.stdout, /::warning::/)
    assert.doesNotMatch(fs.readFileSync(summary, 'utf8'), /批之前看一眼/)

    // 线上那份还没签过名、或者被人改过撤回名单那几项：批之前提醒，这次签上就等于替它们背书。
    for (const [text, reason] of [
      [JSON.stringify(live), /还没有发布者签名/],
      [JSON.stringify({ ...signStatus(live, signer.privateKey, [signer.publicKey]), badVersions: ['0.2.19'] }), /跟发布者签名对不上/],
    ]) {
      fs.writeFileSync(current, text)
      fs.rmSync(summary, { force: true })
      const flagged = run('--maintenance', 'off')
      assert.equal(flagged.status, 0, flagged.stderr)
      assert.match(flagged.stdout, new RegExp(`::warning::线上这份状态文件的撤回名单、分批放量、最低版本.*${reason.source}`))
      assert.match(fs.readFileSync(summary, 'utf8'), new RegExp(`#### ⚠️ 批之前看一眼\\n\\n- 线上这份状态文件.*${reason.source}`))
    }

    // 线上没有这份文件（404）：从空白开始，没什么要背书的。
    fs.rmSync(current)
    fs.rmSync(summary, { force: true })
    const blank = run('--maintenance', 'off')
    assert.equal(blank.status, 0, blank.stderr)
    assert.doesNotMatch(blank.stdout, /::warning::/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('a preview job shows the approver what will be published before the approval gate, without any credentials', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const { preview, publish } = workflow.jobs
  // 批准挂在 publish 上、等预览跑完才开始等；预览自己不挂环境、不碰 secret、不写线上，权限照全局只读。
  assert.equal(publish.needs, 'preview')
  assert.equal(publish.environment, 'release')
  assert.equal(preview.environment, undefined)
  assert.equal(preview.permissions, undefined)
  assert.equal(preview.concurrency, undefined)
  assert.doesNotMatch(JSON.stringify(preview), /secrets\.|aws |s3:\/\/|AWS_|R2_/)
  for (const step of preview.steps) {
    assert.doesNotMatch(step.run ?? '', /\$\{\{\s*(inputs|github\.event)\./, `${step.name} must read inputs through env`)
  }
  // 读线上的几步与 publish 一字不差，预览算的才是批了以后 publish 会算的。
  for (const name of ['Resolve the address clients read the status file from', 'Fetch the status file that is live now', 'Read the versions the feed is publishing now']) {
    const ours = preview.steps.find((step) => step.name === name)
    assert.ok(ours, name)
    assert.deepEqual(ours, publish.steps.find((step) => step.name === name), name)
  }
  const build = publish.steps.find((step) => step.name === 'Build the new status file')
  const show = preview.steps.find((step) => step.name === 'Show the approver what this run would publish')
  assert.deepEqual(show.env, build.env)
  const argumentsOf = (run) => run.match(/--[a-z-]+ "[^"]*"/g)
  assert.deepEqual(argumentsOf(show.run), [...argumentsOf(build.run), '--summary "$GITHUB_STEP_SUMMARY"'])
  assert.equal(build.env.PUBLISHED_DATES, '${{ steps.published.outputs.dates }}')
  assert.equal(build.env.API_PUBLISHED_DATES, '${{ steps.published.outputs.api_dates }}')
  assert.match(build.run, /--published-dates "\$dates"/)
  const manifests = publish.steps.find((step) => step.id === 'published')
  assert.match(manifests.run, /released=\$\(sed -n 's\/\^releaseDate:/)
  assert.match(manifests.run, /echo "\$\{key\}dates=\$dates" >> "\$GITHUB_OUTPUT"/)
})

test('a known issue is set per page with who sees it and which button it carries', () => {
  const current = { badVersions: ['0.2.10'], knownIssues: [{ page: 'home', message: '首页那条' }] }
  const next = applyStatusChanges(current, { 'known-issue': 'recharge： 支付宝暂时打不开付款页，\n请先用微信付款。', 'known-issue-scope': '0.2.23|v0.2.24 @windows|mac-x64 support' }, now)
  assert.deepEqual(next.knownIssues, [
    { page: 'home', message: '首页那条' },
    { page: 'recharge', message: '支付宝暂时打不开付款页， 请先用微信付款。', action: 'support', versions: ['0.2.23', '0.2.24'], platforms: ['windows', 'mac-x64'] },
  ])
  assert.deepEqual(next.badVersions, ['0.2.10'])
  assert.equal(describeStatus(next)[7], '已知问题提示：首页「首页那条」；充值页「支付宝暂时打不开付款页， 请先用微信付款。」，带「找客服」按钮（只给 0.2.23、0.2.24，只给 Windows、Mac Intel 版）（只有 0.2.23 及以后的客户端认）')
  // 同一页再写一次就换掉，范围和按钮跟着这一次走；没写到的那页照留。
  const replaced = applyStatusChanges(next, { 'known-issue': 'recharge: 换个说法' }, now)
  assert.deepEqual(replaced.knownIssues, [{ page: 'home', message: '首页那条' }, { page: 'recharge', message: '换个说法' }])
  assert.deepEqual(applyStatusChanges(replaced, {}, now).knownIssues, replaced.knownIssues)
  assert.deepEqual(applyStatusChanges(replaced, { 'known-issue': 'RECHARGE=none' }, now).knownIssues, [{ page: 'home', message: '首页那条' }])
  const cleared = applyStatusChanges(replaced, { 'known-issue': 'none' }, now)
  assert.equal('knownIssues' in cleared, false)
  assert.equal(describeStatus(cleared)[7], '已知问题提示：无')
})

test('a known issue refuses what the client would not show or could not reach', () => {
  for (const [input, scope] of [
    ['recharge', ''], ['video: 视频页', ''], ['recharge:   ', ''], [`recharge: ${'字'.repeat(201)}`, ''],
    ['recharge: 请到 https://pay.example.com 付款', ''], ['recharge: 请到 xm-solov.cc 充值', ''], ['recharge: 打开 www.example 看看', ''],
    ['recharge: 一句话', '0.2.22'], ['recharge: 一句话', '0.2.23 0.2.24'], ['recharge: 一句话', '@windows-arm64'], ['recharge: 一句话', 'update support'],
    ['recharge: 一句话', 'open'], ['', '0.2.23'], ['none', '0.2.23'], ['recharge: none', '0.2.23'],
  ]) {
    assert.throws(() => applyKnownIssues(undefined, input, scope), StatusInputError, `${input} / ${scope}`)
  }
  // 版本号里的点、型号名里的点不算网址。
  assert.deepEqual(applyKnownIssues(undefined, 'chat: 0.2.23 的 gpt-5.5 暂时用不了，先换 Claude Code。', ''), [{ page: 'chat', message: '0.2.23 的 gpt-5.5 暂时用不了，先换 Claude Code。' }])
})

test('payment methods are hidden, put back one by one, rescoped or all put back', () => {
  const current = { paymentMethodsOff: [{ method: 'wxpay' }] }
  const next = applyStatusChanges(current, { 'payment-methods-off': 'Alipay@0.2.23|0.2.24@windows, stripe@mac' }, now)
  assert.deepEqual(next.paymentMethodsOff, [
    { method: 'wxpay' },
    { method: 'alipay', versions: ['0.2.23', '0.2.24'], platforms: ['windows'] },
    { method: 'stripe', platforms: ['mac'] },
  ])
  assert.equal(describeStatus(next)[8], '充值页藏掉的付款方式：wxpay（微信）、alipay（支付宝）（只给 0.2.23、0.2.24，只给 Windows）、stripe（Stripe）（只给 Mac）（只藏软件里的，网站不受影响；只有 0.2.23 及以后的客户端认）')
  assert.deepEqual(applyPaymentMethodsOff(next.paymentMethodsOff, 'alipay -wxpay'), [{ method: 'stripe', platforms: ['mac'] }, { method: 'alipay' }])
  assert.equal(applyPaymentMethodsOff(next.paymentMethodsOff, '-wxpay -alipay -stripe'), undefined)
  const cleared = applyStatusChanges(next, { 'payment-methods-off': 'none' }, now)
  assert.equal('paymentMethodsOff' in cleared, false)
  assert.equal(describeStatus(cleared)[8], '充值页藏掉的付款方式：无')
})

test('payment method switches refuse what the client would skip or no client could read', () => {
  for (const input of ['支付宝', 'alipay@0.2.22', 'alipay@0.2.23@0.2.24', 'alipay@windows@mac', 'alipay@0.2.23@windows@mac', '-alipay@windows', 'alipay@windows-arm64', 'alipay@bsd', 'ali pay!']) {
    assert.throws(() => applyPaymentMethodsOff(undefined, input), StatusInputError, input)
  }
})

test('the workflow offers the known issue and payment switches and hands them to the script through the environment', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const inputs = workflow.on.workflow_dispatch.inputs
  const build = workflow.jobs.publish.steps.find((step) => step.name === 'Build the new status file')
  for (const [input, variable, flag] of [['known_issue', 'KNOWN_ISSUE', 'known-issue'], ['known_issue_scope', 'KNOWN_ISSUE_SCOPE', 'known-issue-scope'], ['payment_methods_off', 'PAYMENT_METHODS_OFF', 'payment-methods-off']]) {
    assert.equal(inputs[input].type, 'string')
    assert.equal(inputs[input].required, false)
    assert.equal(build.env[variable], `\${{ inputs.${input} }}`)
    assert.match(build.run, new RegExp(`--${flag} "\\$${variable}"`))
  }
})

test('features are switched off, put back one by one, rescoped or all put back', () => {
  const next = applyStatusChanges({ maintenance: null }, { 'features-off': 'video-studio install:CODEXDESKTOP@0.2.23|0.2.24@mac launch:grok' }, now)
  assert.deepEqual(next.featuresOff, [
    { feature: 'video-studio' },
    { feature: 'install:codexDesktop', versions: ['0.2.23', '0.2.24'], platforms: ['mac'] },
    { feature: 'launch:grok' },
  ])
  assert.equal(describeStatus(next)[9], '关掉的功能：video-studio（视频剪辑）、install:codexDesktop（Codex 桌面端的安装和更新）（只给 0.2.23、0.2.24，只给 Mac）、launch:grok（从星芒打开 Grok CLI）（只有 0.2.23 及以后的客户端认）')
  assert.equal(describeFeaturesLine({ featuresOff: [{ feature: 'install:codex' }] }), '关掉的功能：install:codex（Codex CLI 的安装和更新）（只有 0.2.23 及以后的客户端认）')
  assert.deepEqual(applyFeaturesOff(next.featuresOff, '-video-studio video-studio@windows -launch:grok'), [
    { feature: 'install:codexDesktop', versions: ['0.2.23', '0.2.24'], platforms: ['mac'] },
    { feature: 'video-studio', platforms: ['windows'] },
  ])
  assert.equal(applyFeaturesOff(next.featuresOff, '-video-studio -install:codexDesktop -launch:grok'), undefined)
  assert.equal(applyFeaturesOff(next.featuresOff, ''), next.featuresOff)
  const cleared = applyStatusChanges(next, { 'features-off': 'none' }, now)
  assert.equal('featuresOff' in cleared, false)
  assert.equal(describeStatus(cleared)[9], '关掉的功能：无')
})

test('a live feature switch the client cannot read is dropped from the preview and the rewrite', () => {
  const live = [{ feature: 'video-studio', versions: ['0.2.23'] }, { feature: 'teleport' }, { feature: 'codex-remote', platforms: ['bsd'] }, 'acceleration']
  assert.equal(describeFeaturesLine({ featuresOff: live }), '关掉的功能：video-studio（视频剪辑）（只给 0.2.23）（只有 0.2.23 及以后的客户端认）')
  assert.deepEqual(applyFeaturesOff(live, 'acceleration'), [{ feature: 'video-studio', versions: ['0.2.23'] }, { feature: 'acceleration' }])
})

test('feature switches refuse what the client would skip or no client could read', () => {
  for (const input of ['视频剪辑', 'teleport', 'install:gemini', 'install:', 'video-studio@0.2.22', 'video-studio@0.2.23@0.2.24', 'video-studio@windows@mac', '-video-studio@windows', 'video-studio@bsd', '-teleport']) {
    assert.throws(() => applyFeaturesOff(undefined, input), StatusInputError, input)
  }
})

test('the workflow can switch off exactly the features the client knows', () => {
  const file = path.join(__dirname, '..', 'electron', 'remote-features.ts')
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const client = { exports: {} }
  vm.compileFunction(compiled, ['require', 'module', 'exports'], { filename: file })(require, client, client.exports)
  const all = client.exports.remoteFeatureIds.join(' ')
  assert.deepEqual(applyFeaturesOff(undefined, all).map((entry) => entry.feature), [...client.exports.remoteFeatureIds])
  for (const feature of client.exports.remoteFeatureIds) assert.doesNotMatch(describeFeaturesLine({ featuresOff: [{ feature }] }), /undefined/, feature)
})

test('the workflow offers the feature switches and hands them to the script in both jobs', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const inputs = workflow.on.workflow_dispatch.inputs
  assert.equal(inputs.features_off.type, 'string')
  assert.equal(inputs.features_off.required, false)
  assert.ok(Object.keys(inputs).length <= 25)
  const steps = [
    workflow.jobs.preview.steps.find((step) => step.name === 'Show the approver what this run would publish'),
    workflow.jobs.publish.steps.find((step) => step.name === 'Build the new status file'),
  ]
  for (const step of steps) {
    assert.equal(step.env.FEATURES_OFF, '${{ inputs.features_off }}')
    assert.match(step.run, /--features-off "\$FEATURES_OFF"/)
  }
})

function describeFeaturesLine(status) {
  return describeStatus(status).at(-1)
}

// 0.2.27 起两个站各一份状态文件（yoyo 2026-12-03 选「两包」）：预览那几步真的跑一遍，curl 桩按目录分站。
function runPreview({ site = 'both: 两套包都改（平时选这个）', minimum = '', bad = '', live = {}, historyLive = {} }) {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const steps = workflow.jobs.preview.steps.filter((step) => step.run)
  const directory = createPinnedWorkspace('xingmang-status-sites-', [])
  try {
    const bin = path.join(directory, 'bin')
    const served = path.join(directory, 'served', 'xingmang-manager')
    const historyServed = path.join(directory, 'served', 'xingmang-manager-api')
    for (const entry of [bin, served, historyServed]) fs.mkdirSync(entry, { recursive: true })
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version: '0.2.26' }))
    for (const [name, text] of Object.entries(live)) fs.writeFileSync(path.join(served, name), text)
    for (const [name, text] of Object.entries(historyLive)) fs.writeFileSync(path.join(historyServed, name), text)
    const log = path.join(directory, 'curl.log')
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash
output=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  shift
done
printf '%s\\n' "$1" >> ${JSON.stringify(log)}
key=\${1#https://*/}
if [ -f ${JSON.stringify(path.join(directory, 'served'))}/"$key" ]; then cp ${JSON.stringify(path.join(directory, 'served'))}/"$key" "$output"; printf 200; else printf 404; fi
`)
    fs.chmodSync(path.join(bin, 'curl'), 0o755)
    const outputs = {}
    const summary = path.join(directory, 'summary.md')
    let combined = ''
    for (const step of steps) {
      const outputPath = path.join(directory, `output-${step.id || 'none'}`)
      fs.rmSync(outputPath, { force: true })
      const env = {
        PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: directory,
        RUNNER_TEMP: directory,
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: summary,
        NODE_OPTIONS: PRESERVE_SYMLINKS.join(' '),
      }
      const inputs = { site, minimum_version: minimum, bad_versions: bad, maintenance: 'keep: 不改', tool_route_rewrite: 'keep: 不改' }
      for (const [name, value] of Object.entries(step.env || {})) {
        const input = /^\$\{\{ inputs\.([a-z_]+) \}\}$/.exec(value)
        const output = /^\$\{\{ steps\.([a-z]+)\.outputs\.([a-z_]+) \}\}$/.exec(value)
        env[name] = input ? (inputs[input[1]] ?? '') : output ? (outputs[output[1]]?.[output[2]] ?? '') : value
      }
      const result = spawnSync('/bin/bash', ['-c', step.run], { cwd: directory, encoding: 'utf8', env })
      combined += result.stdout + result.stderr
      if (step.id && fs.existsSync(outputPath)) {
        outputs[step.id] = Object.fromEntries(fs.readFileSync(outputPath, 'utf8').trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
      }
      if (result.status !== 0) return { status: result.status, output: combined, outputs, files: {}, summary: '', requests: '' }
    }
    const files = {}
    for (const name of ['xm', 'api']) {
      const file = path.join(directory, name, 'service-status.json')
      if (fs.existsSync(file)) files[name] = JSON.parse(fs.readFileSync(file, 'utf8'))
    }
    return {
      status: 0,
      output: combined,
      outputs,
      files,
      summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '',
      requests: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '',
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

test('the same change is applied to each site on top of its own live file', { skip: process.platform === 'win32' && '这几步只在 ubuntu-latest 上跑' }, () => {
  const run = runPreview({
    bad: '0.2.26@mac-x64',
    live: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.10'], minimumVersion: '0.2.22' }) },
  })
  assert.equal(run.status, 0, run.output)
  assert.equal(run.outputs.feed.sites, 'xm api')
  // 历史站目录里还没有状态文件：照星芒站线上那份整份抄过来再改。
  assert.deepEqual(run.files.xm.badVersions, ['0.2.10', '0.2.26'])
  assert.equal(run.files.xm.minimumVersion, '0.2.22')
  assert.deepEqual(run.files.api.badVersions, ['0.2.10', '0.2.26'])
  assert.equal(run.files.api.minimumVersion, '0.2.22')
  assert.match(run.output, /历史站线上还没有状态文件，照星芒站线上那份抄一份再改/)
  assert.match(run.summary, /### 批准以后，星芒站那套包的状态文件会是这样/)
  assert.match(run.summary, /### 批准以后，历史站那套包的状态文件会是这样/)
  assert.match(run.requests, /^https:\/\/updatesnew\.shenfengwl\.fun\/xingmang-manager-api\/service-status\.json$/m)

  // 历史站已经有自己那份：各自没提到的字段照各自线上原样，星芒站的最低版本不会抄过去。
  const own = runPreview({
    bad: '0.2.26@mac-x64',
    live: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.10'], minimumVersion: '0.2.22' }) },
    historyLive: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.5'] }) },
  })
  assert.equal(own.status, 0, own.output)
  assert.deepEqual(own.files.api.badVersions, ['0.2.5', '0.2.26'])
  assert.equal(own.files.api.minimumVersion, undefined)

  // 只改一边：另一边连读都不读。
  const only = runPreview({ site: 'api: 只改历史站那套包', bad: '0.2.26', historyLive: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.5'] }) } })
  assert.equal(only.status, 0, only.output)
  assert.deepEqual(Object.keys(only.files), ['api'])
  assert.doesNotMatch(only.requests, /\/xingmang-manager\//)
  // 只改历史站、它又还没有状态文件：照样先抄星芒站那份；星芒站也没有才从空白开始。
  const seeded = runPreview({ site: 'api: 只改历史站那套包', bad: '0.2.26', live: { 'service-status.json': JSON.stringify({ minimumVersion: '0.2.22' }) } })
  assert.equal(seeded.status, 0, seeded.output)
  assert.deepEqual(Object.keys(seeded.files), ['api'])
  assert.equal(seeded.files.api.minimumVersion, '0.2.22')
  const blank = runPreview({ site: 'api: 只改历史站那套包', bad: '0.2.26' })
  assert.equal(blank.status, 0, blank.output)
  assert.deepEqual(blank.files.api.badVersions, ['0.2.26'])
  assert.match(blank.output, /历史站线上还没有状态文件，从空白开始/)

  // 最低版本各比各的清单：历史站还没发过（清单 404），那边就设不了，两边都不改。
  const minimum = runPreview({
    minimum: '0.2.25',
    live: { 'latest.yml': 'version: 0.2.25\n' },
  })
  assert.notEqual(minimum.status, 0)
  assert.match(minimum.output, /::error::历史站：读不到线上的更新清单/)
  const xmOnly = runPreview({ site: 'xm: 只改星芒站那套包', minimum: '0.2.25', live: { 'latest.yml': 'version: 0.2.25\n' } })
  assert.equal(xmOnly.status, 0, xmOnly.output)
  assert.equal(xmOnly.files.xm.minimumVersion, '0.2.25')

  const typo = runPreview({ site: 'all' })
  assert.notEqual(typo.status, 0)
  assert.match(typo.output, /::error::看不懂要改哪套包（all）/)
})

test('the site choice defaults to both and is the only new input', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'service-status.yml'), 'utf8'))
  const { site } = workflow.on.workflow_dispatch.inputs
  assert.equal(site.type, 'choice')
  assert.equal(site.default, 'both: 两套包都改（平时选这个）')
  assert.deepEqual(site.options.map((option) => option.split(':')[0]), ['both', 'xm', 'api'])
  assert.ok(Object.keys(workflow.on.workflow_dispatch.inputs).length <= 25)
  // 上传、核对按这次的站挨个做；签名那步只拿私钥，上一步算出来几份就签几份。
  for (const name of ['Upload the status file', 'Verify clients now read exactly what was uploaded']) {
    const step = workflow.jobs.publish.steps.find((entry) => entry.name === name)
    assert.equal(step.env.SITES, '${{ steps.feed.outputs.sites }}', name)
    assert.match(step.run, /for site in \$SITES; do/, name)
  }
  const sign = workflow.jobs.publish.steps.find((entry) => entry.name === 'Sign the release guard in the new status file')
  assert.deepEqual(Object.keys(sign.env), ['XINGMANG_UPDATE_SIGNING_KEY'])
  assert.match(sign.run, /^\s*for file in "\$RUNNER_TEMP\/xm\/service-status\.json" "\$RUNNER_TEMP\/api\/service-status\.json"; do$/m)
})

// 客户端新认一个字段时，发布流程也要认得，否则只写了那一项的状态文件会被当成报错，发版卡住。
test('knows every status field the client reads', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'electron', 'service-status.ts'), 'utf8')
  const declared = source.match(/export interface ServiceStatus \{\n([\s\S]*?)\n\}/)[1]
  const fields = [...declared.matchAll(/^  (\w+)\??:/gm)].map(([, name]) => name).filter((name) => name !== 'releaseGuardRejected')
  assert.ok(fields.length >= 10, fields.join(' '))
  assert.deepEqual(fields.filter((name) => !STATUS_FIELDS.has(name)), [])
})
