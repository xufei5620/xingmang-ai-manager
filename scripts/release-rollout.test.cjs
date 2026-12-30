const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const YAML = require('yaml')
const { releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')
const { RolloutInputError, describeResign, describeRolloutChoice, parseRolloutChoice, planReleaseRollout } = require('./release-rollout.cjs')
const { signStatus } = require('./service-status-signature.cjs')
const { PRESERVE_SYMLINKS, createPinnedWorkspace, createTestSigner } = require('./service-status-signature.test-support.cjs')

// 状态文件签名用测试那把钥匙：命令行在只钉它的临时目录里跑（service-status-signature.test-support.cjs）。
const signer = createTestSigner()

function signedStatus(status) {
  return JSON.stringify(signStatus(status, signer.privateKey, [signer.publicKey]))
}

const root = path.resolve(__dirname, '..')
const workflow = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'publish-release.yml'), 'utf8'))
const rolloutInput = workflow.on.workflow_dispatch.inputs.rollout
const officialMac = 'developer-id/latest-mac.yml'

function live(entries) {
  return new Map(Object.entries(entries))
}

function plan(options) {
  return planReleaseRollout({ version: '0.2.23', percent: 20, current: {}, publishing: ['latest.yml', 'latest-mac.yml'], live: live({}), ...options })
}

function manifestText(version, name = 'latest.yml') {
  const sha512 = require('node:crypto').createHash('sha512').update(version).digest('base64')
  const names = name === officialMac ? developerIdArtifactNames : releaseArtifactNames
  const urls = name.endsWith('latest-mac.yml')
    ? ['arm64', 'x64'].map(arch => names(version, arch).zip)
    : [`XingMang-AI-Manager-${version}-Setup.exe`]
  return YAML.stringify({
    version, files: urls.map(url => ({ url, sha512, size: 7 })), path: urls[0], sha512, releaseDate: '2026-10-28T00:00:00.000Z',
    ...(name === officialMac ? { xingmangDeveloperIdSha1: 'A'.repeat(40) } : {}),
  })
}

test('every option the publish workflow offers reads as a percentage, and the default is two in ten', () => {
  // 默认值就是「平时」：触发的人什么都不选，也是先放两成。
  assert.equal(parseRolloutChoice(rolloutInput.default), 20)
  assert.equal(rolloutInput.required, true)
  assert.equal(rolloutInput.type, 'choice')
  assert.deepEqual(rolloutInput.options.map(parseRolloutChoice), [20, 5, 50, 0, 100])
  // 全量那一项要在选项里就说清是给谁用的。
  assert.match(rolloutInput.options.find((option) => parseRolloutChoice(option) === 100), /快修/)
  // 从接口触发时只写数字也认。
  assert.equal(parseRolloutChoice('20'), 20)
  assert.equal(parseRolloutChoice(' 5% '), 5)
})

test('a percentage outside 0 to 100, or no percentage at all, stops the run', () => {
  for (const value of ['', '101', '-1', 'abc', '20.5', 'twenty: 两成', undefined]) {
    assert.throws(() => parseRolloutChoice(value), RolloutInputError, String(value))
  }
})

test('the approver sees how far the release reaches, with a warning only for a full push', () => {
  const usual = describeRolloutChoice('0.2.23', 20)
  assert.equal(usual.warning, null)
  assert.match(usual.lines.join('\n'), /0\.2\.23：先自动推给 20% 的电脑/)
  // 告诉批的人第二天在哪看建议、放开要做什么。
  assert.match(usual.lines.join('\n'), /rollout-health/)
  assert.match(usual.lines.join('\n'), /`none`/)

  assert.match(describeRolloutChoice('0.2.23', 0).lines.join('\n'), /先不自动推，只给自己点「检查更新」的人/)

  const full = describeRolloutChoice('v0.2.23', 100)
  assert.match(full.lines.join('\n'), /0\.2\.23：全部放开/)
  assert.match(full.warning, /快修通道/)
  assert.match(full.warning, /重新触发时选 20/)
  assert.throws(() => describeRolloutChoice('0.2', 20), RolloutInputError)
})

test('a first release of the version writes the chosen percentage, replacing whatever rollout was there', () => {
  assert.deepEqual(plan({}).input, '0.2.23 20')
  // 以前的做法是发布之前先跑 service-status，或者上一次触发写了、没发出去：这次选的为准。
  assert.equal(plan({ current: { rollout: { version: '0.2.23', percent: 0 } } }).input, '0.2.23 20')
  assert.equal(plan({ current: { rollout: { version: '0.2.22', percent: 20 } }, live: live({ 'latest.yml': '0.2.22' }) }).input, '0.2.23 20')
  assert.equal(plan({ percent: 0 }).input, '0.2.23 0')
  assert.match(plan({}).message, /先自动推给 20% 的电脑/)
})

test('a full push clears an old rollout and leaves a status file without one alone', () => {
  assert.equal(plan({ percent: 100, current: { rollout: { version: '0.2.22', percent: 20 } } }).input, 'none')
  const untouched = plan({ percent: 100, current: { badVersions: ['0.2.10'] } })
  assert.equal(untouched.input, null)
  assert.match(untouched.message, /不用改/)
})

test('a rerun of the same publish never touches the rollout, even one paused since', () => {
  // 收尾那一步红了、Re-run failed jobs：这期间有人填过 0 停住，重跑不能又放回两成。
  const rerun = plan({
    current: { rollout: { version: '0.2.23', percent: 0 } },
    live: live({ 'latest.yml': '0.2.23', 'latest-mac.yml': '0.2.23' }),
  })
  assert.equal(rerun.input, null)
  assert.match(rerun.message, /重跑/)
  assert.match(rerun.message, /0\.2\.23 先不自动推/)
  assert.equal(plan({ percent: 100, live: live({ 'latest.yml': 'v0.2.23', 'latest-mac.yml': '0.2.23' }) }).input, null)
})

test('a platform published later joins the rollout already running, or is rolled out on its own', () => {
  const linux = { publishing: ['latest-linux.yml', 'latest-linux-arm64.yml'] }
  const shipped = live({ 'latest.yml': '0.2.23', 'latest-mac.yml': '0.2.23' })
  // 这一版还在分批（可能正停着）：补发的平台照它走，不改。
  const joining = plan({ ...linux, live: shipped, current: { rollout: { version: '0.2.23', percent: 0 } } })
  assert.equal(joining.input, null)
  assert.match(joining.message, /照线上的放量走/)
  // 已经全部放开了：只对补发的平台分批，已经全放的平台不被拉回两成。
  const alone = plan({ ...linux, live: shipped })
  assert.equal(alone.input, '0.2.23 20@linux')
  assert.match(alone.message, /已经发出去的平台不受影响/)
  assert.equal(plan({ publishing: ['latest-mac.yml'], live: live({ 'latest.yml': '0.2.23' }) }).input, '0.2.23 20@mac')
  // 补发选了全部放开：本来就全放了，不用改。
  assert.equal(plan({ ...linux, live: shipped, percent: 100 }).input, null)
})

test('a platform published later is added to a rollout that only covers other platforms', () => {
  // 全放以后补发过 Linux，线上留着「0.2.23 0@linux」（正停着），现在补发 Mac：不并进去，Mac 不在名单里就是全放（#1525 R29-04）。
  const mac = { publishing: ['latest-mac.yml'], live: live({ 'latest.yml': '0.2.23', 'latest-linux.yml': '0.2.23', 'latest-linux-arm64.yml': '0.2.23' }) }
  const paused = { rollout: { version: '0.2.23', percent: 0, platforms: ['linux'] } }
  const joined = plan({ ...mac, current: paused })
  assert.equal(joined.input, '0.2.23 0@linux|mac')
  assert.match(joined.message, /没管到这次补发的 mac/)
  assert.match(joined.message, /只管 Linux/)
  // 比例照线上的：这次选的是给头一次发这个版本用的，补发选 100 也不能把停着的放开。
  assert.equal(plan({ ...mac, current: paused, percent: 100 }).input, '0.2.23 0@linux|mac')
  // 这次产物里有已经发出去的平台，只并没发出去的。
  assert.equal(plan({
    publishing: ['latest.yml', 'latest-mac.yml'],
    live: live({ 'latest.yml': '0.2.23' }),
    current: { rollout: { version: 'v0.2.23', percent: 20, platforms: ['windows'] } },
  }).input, '0.2.23 20@windows|mac')
  // 只管 Intel 版 Mac 的：整个 Mac 并进去，mac-x64 那一项就多余了。
  assert.equal(plan({ ...mac, current: { rollout: { version: '0.2.23', percent: 20, platforms: ['mac-x64', 'linux'] } } }).input, '0.2.23 20@linux|mac')
})

test('a platform published later that the scoped rollout already covers leaves it alone', () => {
  const mac = { publishing: ['latest-mac.yml'], live: live({ 'latest.yml': '0.2.23' }) }
  const covered = plan({ ...mac, current: { rollout: { version: '0.2.23', percent: 20, platforms: ['linux', 'mac'] } } })
  assert.equal(covered.input, null)
  assert.match(covered.message, /照线上的放量走/)
  // 跟客户端一样规整大小写；平台表里有一项读不懂，客户端当成对所有平台分批，补发的平台已经管到了。
  assert.equal(plan({ ...mac, current: { rollout: { version: '0.2.23', percent: 20, platforms: [' MAC '] } } }).input, null)
  assert.equal(plan({ ...mac, current: { rollout: { version: '0.2.23', percent: 20, platforms: ['windows', 'mac-m1'] } } }).input, null)
})

test('the plan refuses what it cannot reason about', () => {
  assert.throws(() => plan({ percent: 101 }), RolloutInputError)
  assert.throws(() => plan({ publishing: [] }), RolloutInputError)
  assert.throws(() => plan({ version: 'latest' }), RolloutInputError)
})

// 发布作业里那样跑一遍命令行：产物目录、线上清单目录、线上状态文件，写出新的状态文件。
function runPlan({ version = '0.2.23', rollout = '20: 先推给两成电脑（平时都选这个）', artifacts = ['latest.yml'], liveManifests = {}, current = null, site = null, seed = undefined }) {
  const workspace = createPinnedWorkspace('xingmang-release-rollout-', [signer.publicKey])
  const artifactsDirectory = path.join(workspace, 'release-artifacts')
  const liveDirectory = path.join(workspace, 'live')
  fs.mkdirSync(artifactsDirectory)
  fs.mkdirSync(liveDirectory)
  for (const name of artifacts) fs.writeFileSync(path.join(artifactsDirectory, name), manifestText(version, name))
  for (const [name, value] of Object.entries(liveManifests)) {
    const file = path.join(liveDirectory, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // null 是确实读到 404；不传这一项则没有核过正式线路。
    if (value !== null) fs.writeFileSync(file, Buffer.isBuffer(value) ? value : manifestText(value, name))
  }
  const currentPath = path.join(workspace, 'current.json')
  if (current !== null) fs.writeFileSync(currentPath, current)
  const outputPath = path.join(workspace, 'next.json')
  const summaryPath = path.join(workspace, 'summary.md')
  // seed：null 是给了 --seed 但那份文件不在（星芒站线上也没有），字符串是星芒站线上那份的内容。
  const seedPath = path.join(workspace, 'seed.json')
  if (typeof seed === 'string') fs.writeFileSync(seedPath, seed)
  const result = spawnSync(process.execPath, [
    ...PRESERVE_SYMLINKS,
    path.join(workspace, 'scripts', 'release-rollout.cjs'), 'plan',
    '--version', version, '--rollout', rollout,
    '--artifacts', artifactsDirectory, '--live', liveDirectory,
    '--current', currentPath, '--output', outputPath, '--summary', summaryPath,
    ...(site === null ? [] : ['--site', site]),
    ...(seed === undefined ? [] : ['--seed', seedPath]),
  ], { encoding: 'utf8' })
  const next = fs.existsSync(outputPath) ? JSON.parse(fs.readFileSync(outputPath, 'utf8')) : null
  const summary = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : ''
  fs.rmSync(workspace, { recursive: true, force: true })
  return { status: result.status, output: result.stdout + result.stderr, next, summary }
}

for (const [platforms, artifacts] of [['both', ['latest.yml', 'latest-mac.yml']], ['macos', ['latest-mac.yml']]]) {
  for (const first of [officialMac, 'latest-mac.yml']) {
    test(`rerunning ${platforms} preserves the exact pause after only ${first} switched`, () => {
      const version = '1.0.0'
      const paused = { version, percent: 0, platforms: ['mac-x64'] }
      const liveManifests = { 'latest.yml': '0.2.28', 'latest-mac.yml': '0.2.28', [officialMac]: null, [first]: version }
      const run = runPlan({ version, site: 'xm', artifacts, liveManifests, current: JSON.stringify({ rollout: paused }) })
      assert.equal(run.status, 0, run.output)
      assert.deepEqual(run.next.rollout, paused)
    })
  }
}

test('later interruption points keep a signed pause untouched even when the rerun requests 100 percent', () => {
  const version = '1.0.0'
  const current = signedStatus({ rollout: { version, percent: 0, platforms: ['mac-arm64'] } })
  const both = ['latest.yml', 'latest-mac.yml']
  for (const [artifacts, switched] of [[both, ['latest.yml']], [both, both], [['latest-mac.yml'], ['latest-mac.yml']]]) {
    const liveManifests = { 'latest.yml': '0.2.28', 'latest-mac.yml': '0.2.28', [officialMac]: version }
    for (const name of switched) liveManifests[name] = version
    const run = runPlan({ version, site: 'xm', artifacts, current, liveManifests, rollout: '100' })
    assert.equal(run.status, 0, run.output)
    assert.equal(run.next, null)
    assert.match(run.summary, /重跑/)
  }
})

test('a batch reads both Mac feeds before acting on either, including a confirmed first-time 404', () => {
  const version = '1.0.0'
  const options = { version, site: 'xm', artifacts: ['latest-mac.yml'], current: JSON.stringify({ rollout: { version, percent: 0 } }) }
  const first = runPlan({ ...options, liveManifests: { 'latest-mac.yml': '0.2.28', [officialMac]: null } })
  assert.equal(first.status, 0, first.output)
  assert.deepEqual(first.next.rollout, { version, percent: 20 })
  for (const [liveManifests, reason] of [
    [{ 'latest-mac.yml': version }, /没有核对 Mac 正式线路/],
    [{ 'latest-mac.yml': version, [officialMac]: Buffer.from('<html>unavailable</html>') }, /HTML/],
    [{ 'latest-mac.yml': Buffer.from('<html>unavailable</html>'), [officialMac]: version }, /HTML/],
    [{ 'latest-mac.yml': version, [officialMac]: Buffer.from(manifestText(version, 'latest-mac.yml')) }, /签名线路不符/],
    [{ 'latest-mac.yml': Buffer.from(manifestText(version, officialMac)), [officialMac]: version }, /签名线路不符/],
  ]) {
    const blocked = runPlan({ ...options, liveManifests })
    assert.equal(blocked.status, 1, blocked.output)
    assert.match(blocked.output, reason)
    assert.equal(blocked.next, null)
  }
})

test('a legacy release only consults its own root manifests', () => {
  const version = '0.2.28'
  const liveManifests = { 'latest-mac.yml': '0.2.27', [officialMac]: version }
  const run = runPlan({ version, site: 'xm', artifacts: ['latest-mac.yml'], liveManifests })
  assert.equal(run.status, 0, run.output)
  assert.deepEqual(run.next.rollout, { version, percent: 20 })
})

test('shipping only Windows later still extends the scope without resuming a paused Mac feed', () => {
  const version = '1.0.1'
  const current = JSON.stringify({ rollout: { version, percent: 0, platforms: ['mac-x64'] } })
  const liveManifests = { 'latest.yml': '0.2.28', 'latest-mac.yml': '0.2.28', [officialMac]: version }
  const run = runPlan({ version, site: 'xm', current, liveManifests })
  assert.equal(run.status, 0, run.output)
  assert.deepEqual(run.next.rollout, { version, percent: 0, platforms: ['mac-x64', 'windows'] })
})

test('the command line writes the new rollout and keeps every other switch as it was', () => {
  const current = JSON.stringify({ badVersions: ['0.2.10'], minimumVersion: '0.2.22', updatedAt: '2026-10-27T04:22:00.000Z' })
  const run = runPlan({ current, liveManifests: { 'latest.yml': '0.2.22' } })
  assert.equal(run.status, 0, run.output)
  assert.deepEqual(run.next.rollout, { version: '0.2.23', percent: 20 })
  assert.deepEqual(run.next.badVersions, ['0.2.10'])
  assert.equal(run.next.minimumVersion, '0.2.22')
  assert.notEqual(run.next.updatedAt, '2026-10-27T04:22:00.000Z')
  assert.match(run.output, /分批放量：0\.2\.23 先给 20% 的电脑/)
  assert.match(run.summary, /### 分批放量/)

  // 线上还没有状态文件（404，工作流删掉了那份）：从空白开始。
  const first = runPlan({})
  assert.equal(first.status, 0, first.output)
  assert.deepEqual(Object.keys(first.next).sort(), ['rollout', 'updatedAt'])
})

// 0.2.27 起两个站各算一份：说的话和作业摘要里带上是哪个站，内容照旧。
test('the command line labels which site the rollout is for', () => {
  const history = runPlan({ site: 'api' })
  assert.equal(history.status, 0, history.output)
  assert.deepEqual(history.next.rollout, { version: '0.2.23', percent: 20 })
  assert.match(history.output, /^历史站：分批放量写成「0\.2\.23 20」/m)
  assert.match(history.summary, /^### 分批放量（历史站那套包）$/m)
  const xm = runPlan({ site: 'xm' })
  assert.match(xm.summary, /^### 分批放量（星芒站那套包）$/m)
  // 拼错的站在算之前就停下，不写新状态文件。
  const typo = runPlan({ site: 'API' })
  assert.notEqual(typo.status, 0)
  assert.match(typo.output, /::error::不认识的站：API/)
  assert.equal(typo.next, null)
})

// 历史站那套整份状态文件都按它来，历史站第一次写时不能只有放量那一项。
test('a history site without a status file starts from a full copy of the live xm one', () => {
  const xm = JSON.stringify({ badVersions: ['0.2.10'], minimumVersion: '0.2.22', maintenance: { active: true }, rollout: { version: '0.2.22', percent: 20 } })
  const seeded = runPlan({ site: 'api', seed: xm })
  assert.equal(seeded.status, 0, seeded.output)
  assert.deepEqual(seeded.next.badVersions, ['0.2.10'])
  assert.equal(seeded.next.minimumVersion, '0.2.22')
  assert.deepEqual(seeded.next.maintenance, { active: true })
  assert.deepEqual(seeded.next.rollout, { version: '0.2.23', percent: 20 })
  assert.match(seeded.output, /^历史站：线上还没有状态文件，照星芒站线上那份整份抄过来（维护提示、远程开关、分组对照、型号表、撤回名单、最低版本都跟它一样），再在上面写分批放量。$/m)
  assert.match(seeded.summary, /照星芒站线上那份整份抄过来/)
  // 全部放开、放量不用改，抄过来的这份照样要写（不然历史站目录里就没有状态文件）。
  const full = runPlan({ site: 'api', seed: xm, rollout: '100' })
  assert.equal(full.status, 0, full.output)
  assert.deepEqual(full.next.badVersions, ['0.2.10'])
  assert.equal(full.next.rollout, undefined)
  // 历史站自己已经有一份：只看它自己的，星芒站那份不抄。
  const own = runPlan({ site: 'api', seed: xm, current: JSON.stringify({ badVersions: ['0.2.5'] }) })
  assert.deepEqual(own.next.badVersions, ['0.2.5'])
  assert.equal(own.next.minimumVersion, undefined)
  assert.doesNotMatch(own.output, /照星芒站线上那份/)
  // 星芒站线上也没有：从空白开始。
  const blank = runPlan({ site: 'api', seed: null })
  assert.equal(blank.status, 0, blank.output)
  assert.deepEqual(Object.keys(blank.next).sort(), ['rollout', 'updatedAt'])
  // 只给历史站用。
  const misuse = runPlan({ site: 'xm', seed: xm })
  assert.notEqual(misuse.status, 0)
  assert.match(misuse.output, /::error::--seed 只给历史站/)
  assert.equal(misuse.next, null)
})

test('the command line adds the platform published later to a rollout scoped to other platforms', () => {
  const current = JSON.stringify({ badVersions: ['0.2.10'], rollout: { version: '0.2.23', percent: 20, platforms: ['windows'] } })
  const run = runPlan({ artifacts: ['latest-mac.yml'], liveManifests: { 'latest.yml': '0.2.23' }, current })
  assert.equal(run.status, 0, run.output)
  assert.deepEqual(run.next.rollout, { version: '0.2.23', percent: 20, platforms: ['windows', 'mac'] })
  assert.deepEqual(run.next.badVersions, ['0.2.10'])
  assert.match(run.summary, /写成「0\.2\.23 20@windows\|mac」/)
})

test('a live status file whose guard is not signed is rewritten as it is, to be signed before it goes up (D85)', () => {
  assert.equal(describeResign(JSON.parse(signedStatus({ badVersions: ['0.2.10'] })), [signer.publicKey]), null)
  assert.match(describeResign({ badVersions: ['0.2.10'] }, [signer.publicKey]), /还没有发布者签名/)
  assert.match(describeResign({ ...JSON.parse(signedStatus({ badVersions: ['0.2.10'] })), badVersions: [] }, [signer.publicKey]), /跟发布者签名对不上/)

  // 重跑、放量不改：内容照旧，只换 updatedAt、拿掉对不上的旧签名，交给下一步签。
  const current = { rollout: { version: '0.2.23', percent: 0 }, badVersions: ['0.2.10'], maintenance: { active: true }, releaseGuardSignature: 'stale' }
  const rerun = runPlan({ current: JSON.stringify(current), liveManifests: { 'latest.yml': '0.2.23' } })
  assert.equal(rerun.status, 0, rerun.output)
  assert.deepEqual(rerun.next.rollout, { version: '0.2.23', percent: 0 })
  assert.deepEqual(rerun.next.badVersions, ['0.2.10'])
  assert.deepEqual(rerun.next.maintenance, { active: true })
  assert.equal(rerun.next.releaseGuardSignature, undefined)
  assert.match(rerun.summary, /跟发布者签名对不上（有人没走工作流改过），0\.2\.25 起的客户端不认它们/)

  // 线上没有这份文件：没什么要签的，照旧不写。
  const blank = runPlan({ rollout: '100' })
  assert.equal(blank.status, 0, blank.output)
  assert.equal(blank.next, null)
})

test('the command line writes nothing on a rerun, and stops on a status file it cannot read', () => {
  const rerun = runPlan({ current: signedStatus({ rollout: { version: '0.2.23', percent: 0 } }), liveManifests: { 'latest.yml': '0.2.23' } })
  assert.equal(rerun.status, 0, rerun.output)
  assert.equal(rerun.next, null)

  // 缓存回了一张网页：硬写会抹掉撤回名单这些，停在换清单之前。
  const unreadable = runPlan({ current: '<html>cached</html>' })
  assert.equal(unreadable.status, 1)
  assert.equal(unreadable.next, null)
  assert.match(unreadable.output, /::error::线上的状态文件读回来不是有效的 JSON 对象/)

  const noManifest = runPlan({ artifacts: [] })
  assert.equal(noManifest.status, 1)
  assert.match(noManifest.output, /::error::产物里没有任何更新清单/)

  const bad = runPlan({ rollout: '120' })
  assert.equal(bad.status, 1)
  assert.match(bad.output, /::error::「上传以后先推给多少」要选一个 0 到 100 的比例/)
})
