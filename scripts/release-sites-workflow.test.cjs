const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')
const { ARCHITECTURES, releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')

const bash = process.platform === 'win32' ? process.env.XINGMANG_TEST_GIT_BASH : '/bin/bash'
const needsBash = { skip: !bash && '需要 Bash，Windows 可指定 XINGMANG_TEST_GIT_BASH' }
const { jobs } = YAML.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish-release.yml'), 'utf8'))
const publish = jobs.publish
const protectedFiles = ['latest.yml', 'latest-mac.yml', 'service-status.json']
const prefixes = { xm: 'xingmang-manager', api: 'xingmang-manager-api' }
const stages = [
  'protected',
  'Refuse to overwrite a version that already shipped',
  'Upload the installers and their blockmaps',
  'Verify the uploaded files are downloadable and byte-identical',
  'rollout',
  'Sign the release guard before it goes up',
  'Upload the rollout before the manifests switch',
  'Publish the update manifests',
  'protected-check',
]

test('checks the excluded feed before a missing tag could be recreated', () => {
  const snapshot = publish.steps.findIndex(step => step.id === 'protected')
  const recreate = publish.steps.findIndex(step => step.run?.includes('gh api --method POST "repos/$GITHUB_REPOSITORY/git/refs"'))
  assert.ok(snapshot >= 0 && snapshot < recreate)
  assert.equal(publish.steps[snapshot]['continue-on-error'], undefined)
})

// 只执行真实作业里读写更新目录的步骤。每步独立子 shell，保留工作流顺序；不给子进程继承任何凭据。
// 显式用函数挡住 Git Bash 自带的 curl。Node 只许本地检查、计算放量、读取清单版本，不签名。
const offline = `
set -euo pipefail
gh() {
  case "$*" in
    *matching-refs*) if [[ "$FAULT" != substitute* || "$KEEP_TAG" == yes ]]; then echo "refs/tags/v$PACKAGE_VERSION commit $SHIPPED_SHA"; fi ;;
    *'--method POST'*) echo 'create tag' >> operations ;;
    *) return 90 ;;
  esac
}
node() {
  case "$1 $2" in
    'scripts/macos-dual-release.cjs rollback')
      [ -s "$RUNNER_TEMP/developer-id-rollback.yml" ] || return 95
      echo 'checked rollback' >> operations ;;
    'scripts/service-status-signature.cjs sign')
      [[ "$3" == --file && "$#" == 4 && -f "$4" ]] || return 93
      echo "sign \${4##*/}" >> operations
      cp "$4" "$4.signed" ;;
    'scripts/publish-guard.cjs --site'|'scripts/release-rollout.cjs plan'|'scripts/rollback-release.cjs version')
      "$TEST_NODE" "$SCRIPTS/\${1#scripts/}" "\${@:2}" ;;
    *) echo "Unexpected node invocation: $*" >&2; return 90 ;;
  esac
}
bash() {
  [ "$1" = scripts/read-macos-manifest.sh ] && [ "$3" = archive ] || return 96
  case "$2" in
    xm) folder=xingmang-manager ;;
    developer-id) folder=xingmang-manager/developer-id ;;
    *) return 97 ;;
  esac
  local key="$folder/manifests/$PACKAGE_VERSION/latest-mac.yml"
  # macOS runner 的 /usr/bin 里没有 sha256sum。
  local digest
  digest=$("$TEST_NODE" -p 'require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex")' "served/$key")
  [ "$digest" = "$4" ] || return 98
  echo "archive $key" >> operations
}
aws() {
  [[ "$1 $2" == 's3 cp' && "$4" == s3://test/* ]] || return 91
  local key="\${4#s3://test/}"
  if [[ "$key" == *'/service-status.json' ]]; then
    cmp -s "$3" "$3.signed" || return 94
  fi
  echo "put $key" >> operations
  mkdir -p "served/\${key%/*}"
  cp "$3" "served/$key"
}
curl() {
  local output='' code=false
  while [ "$#" -gt 1 ]; do
    case "$1" in
      --output) output=$2; shift ;;
      --write-out) code=true; shift ;;
    esac
    shift
  done
  [[ "$1" == https://updates.test/* && -n "$output" ]] || return 92
  local key="\${1#https://updates.test/}"
  echo "get $PHASE $key" >> operations
  if [ "$FAULT" = "unreadable $PHASE $key" ]; then printf 503; return; fi
  if [ "$FAULT" = "missing $PHASE $key" ] || [ ! -f "served/$key" ]; then
    [ "$code" = true ] || return 22
    printf 404
    return
  fi
  cp "served/$key" "$output"
  if [ "$FAULT" = "substitute $key" ] || [ "$FAULT" = "substitute $PHASE $key" ]; then cp substitute "$output"; fi
  if [ "$FAULT" = "html $key" ]; then printf '<html>maintenance</html>' > "$output"; fi
  if [ "$FAULT" = "broken $PHASE $key" ]; then printf '{"version":"0.2.27"}' > "$output"; fi
  if [ "$FAULT" = "truncated $PHASE $key" ]; then printf '{"badVersions":' > "$output"; fi
  if [ "$FAULT" = "change $PHASE $key" ]; then printf '\\n' >> "$output"; fi
  if [ "$code" = true ]; then printf 200; fi
}
`

function snapshot(directory) {
  return Object.fromEntries(fs.readdirSync(directory, { recursive: true })
    .filter((name) => fs.statSync(path.join(directory, name)).isFile())
    .map((name) => [name, fs.readFileSync(path.join(directory, name))]))
}

function artifacts(site, version) {
  const name = `XingMang-AI-Manager-${version}-Setup.exe`
  const bytes = Buffer.from(`${site}\0${version}`)
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  const manifest = YAML.stringify({ version, files: [{ url: name, sha512, size: bytes.length }], path: name, sha512 })
  return { [name]: bytes, [`${name}.blockmap`]: Buffer.from(`map ${site} ${version}`), 'latest.yml': Buffer.from(manifest) }
}

function macManifest(version) {
  const files = ARCHITECTURES.map(arch => ({
    url: releaseArtifactNames(version, arch).zip, sha512: createHash('sha512').update(arch).digest('base64'), size: 12,
  }))
  return YAML.stringify({ version, files, path: files[0].url, sha512: files[0].sha512, releaseNotes: '- 第一条\n- 第二条' })
}

function fixture(t, sites, { keepTag = false, dualVersion } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'release-sites-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const version = dualVersion ?? (sites === 'xm' ? '1.0.0' : sites === 'api' ? '0.2.29' : '0.2.27')
  const selected = sites.split(' ')
  const feed = (site) => path.join(cwd, 'served', prefixes[site])
  const before = {}
  for (const site of Object.keys(prefixes)) {
    const live = sites === 'api' && site === 'xm' ? '1.0.0' : '0.2.26'
    const files = artifacts(site, live)
    files['latest-mac.yml'] = macManifest(live)
    files['service-status.json'] = JSON.stringify({ badVersions: [site === 'xm' ? '0.2.6' : '0.2.7'] })
    fs.mkdirSync(feed(site), { recursive: true })
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(feed(site), name), content)
    before[site] = snapshot(feed(site))
    if (!selected.includes(site)) continue
    const dir = path.join(cwd, site === 'xm' ? 'release-artifacts' : 'release-artifacts-api')
    fs.mkdirSync(dir)
    for (const [name, content] of Object.entries(artifacts(site, version))) fs.writeFileSync(path.join(dir, name), content)
  }

  const mac = {}
  if (dualVersion) {
    const rollback = path.join(feed('xm'), 'developer-id/manifests/0.2.28')
    fs.mkdirSync(rollback, { recursive: true })
    fs.writeFileSync(path.join(rollback, 'latest-mac.yml'), 'frozen')
    for (const official of [false, true]) {
      const dir = path.join(cwd, official ? 'release-artifacts-developer-id' : 'release-artifacts')
      fs.mkdirSync(dir, { recursive: true })
      const files = ARCHITECTURES.map(arch => {
        const names = (official ? developerIdArtifactNames : releaseArtifactNames)(version, arch)
        const bytes = Buffer.from(version + arch + official)
        for (const name of Object.values(names)) fs.writeFileSync(path.join(dir, name), bytes)
        return { url: names.zip, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      })
      const text = YAML.stringify({
        version, files, path: files[0].url, sha512: files[0].sha512, ...(official ? { xingmangDeveloperIdSha1: 'AB'.repeat(20) } : {}),
      })
      fs.writeFileSync(path.join(dir, 'latest-mac.yml'), text)
      mac[official ? 'XM_DEVELOPER_ID_SHA256' : 'XM_MAC_SHA256'] = createHash('sha256').update(text).digest('hex')
    }
    mac.DEVELOPER_ID = 'true'
  }

  function run(fault = '', only = stages) {
    const steps = publish.steps.filter((step) => only.includes(step.id || step.name))
    assert.deepEqual(steps.map((step) => step.id || step.name), only)
    // 与 Actions 的 always() 一样，快照成功以后，中途停下也要执行末次复核。
    const check = steps.pop()
    assert.match(check.if, /always\(\).*steps\.protected\.outcome == 'success'/)
    const shell = (step) => `(\nPHASE=${step.env.PHASE ?? 'publish'}\n${step.run}\n)\n`
    const input = offline + 'finalCheck() ' + shell(check) + steps.map((step) =>
      shell(step) + (step.id === 'protected' ? 'trap finalCheck EXIT\n' : '')).join('')
    fs.writeFileSync(path.join(cwd, 'operations'), '')
    // 即使另一站的临时文件还在，也不许签它或上传它。
    const temp = fs.mkdtempSync(path.join(cwd, 'run-'))
    if (sites !== 'xm api') {
      fs.writeFileSync(path.join(temp, sites === 'xm' ? 'rollout-status-api.json' : 'rollout-status.json'), '{}')
    }
    const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      cwd, input, encoding: 'utf8',
      env: {
        PATH: process.platform === 'win32' ? path.resolve(path.dirname(bash), '../usr/bin') : '/usr/bin:/bin',
        TEST_NODE: process.execPath.replaceAll('\\', '/'), SCRIPTS: __dirname.replaceAll('\\', '/'),
        HOME: cwd, RUNNER_TEMP: path.basename(temp),
        SITES: sites, PACKAGE_VERSION: version, ROLLOUT: '20', FAULT: fault, KEEP_TAG: keepTag ? 'yes' : 'no', ...mac,
        OBJECT_PREFIX: publish.env.OBJECT_PREFIX, API_OBJECT_PREFIX: publish.env.API_OBJECT_PREFIX,
        PUBLIC_BASE: `https://updates.test/${prefixes.xm}`, API_PUBLIC_BASE: `https://updates.test/${prefixes.api}`,
        GITHUB_OUTPUT: 'out', GITHUB_STEP_SUMMARY: 'summary', GITHUB_REPOSITORY: 'test/fixture',
        GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '158', GITHUB_RUN_ATTEMPT: '1',
        SHIPPED_SHA: 'a'.repeat(40), R2_ACCOUNT_ID: 'test', R2_BUCKET: 'test',
      },
    })
    if (result.error) throw result.error
    const operations = fs.readFileSync(path.join(cwd, 'operations'), 'utf8').trim().split('\n')
    const writes = operations.filter((line) => line.startsWith('put '))
    for (const put of writes) assert.ok(selected.some((site) => put.startsWith(`put ${prefixes[site]}/`)), put)
    for (const site of Object.keys(prefixes)) {
      if (selected.includes(site)) continue
      assert.deepEqual(snapshot(feed(site)), before[site])
    }
    return { status: result.status, output: result.stdout + result.stderr, operations, writes }
  }

  function verify() {
    const { status, output, operations, writes } = run()
    assert.equal(status, 0, output)
    const signatures = selected.map(site => site === 'xm' ? 'sign rollout-status.json' : 'sign rollout-status-api.json')
    assert.deepEqual(operations.filter(line => line.startsWith('sign ')), signatures)
    for (const site of Object.keys(prefixes)) {
      const prefix = prefixes[site]
      if (!selected.includes(site)) {
        for (const name of protectedFiles) {
          const first = operations.indexOf(`get before ${prefix}/${name}`)
          assert.ok(first >= 0 && first < operations.indexOf(writes[0]), `missing preflight for ${prefix}/${name}`)
          assert.ok(operations.indexOf(`get after ${prefix}/${name}`) > operations.indexOf(writes.at(-1)), `missing final check for ${prefix}/${name}`)
        }
        continue
      }
      const actual = snapshot(feed(site))
      const expected = artifacts(site, version)
      for (const [name, bytes] of Object.entries(expected)) {
        assert.deepEqual(actual[name], bytes)
        if (name !== 'latest.yml') assert.ok(operations.includes(`get publish ${prefix}/${name}`))
      }
      assert.deepEqual(actual[path.join('manifests', '0.2.26', 'latest.yml')], before[site]['latest.yml'])
      assert.deepEqual(actual[path.join('manifests', version, 'latest.yml')], expected['latest.yml'])
      assert.deepEqual(actual['latest-mac.yml'], before[site]['latest-mac.yml'])
      const statusFile = JSON.parse(actual['service-status.json'])
      assert.deepEqual(statusFile.rollout, { version, percent: 20 })
      assert.deepEqual(statusFile.badVersions, JSON.parse(before[site]['service-status.json']).badVersions)
      const put = operations.indexOf(`put ${prefix}/service-status.json`)
      assert.ok(operations.indexOf(signatures.at(-1)) < put)
      const checked = operations.indexOf(`get publish ${prefix}/service-status.json`, put + 1)
      assert.ok(put >= 0 && checked > put && checked < operations.indexOf(`put ${prefix}/latest.yml`))
    }
  }
  function substitute(site, name, bytes, phase) {
    fs.writeFileSync(path.join(cwd, 'substitute'), bytes)
    // 首次就异常时让两次读取返回同样的内容，防止只按字节比较就误判成功。
    return run(`substitute ${phase === 'after' ? 'after ' : ''}${prefixes[site]}/${name}`)
  }
  return { run, verify, feed, before, substitute }
}

test('the two xm Mac feeds use different objects and both archives precede either switch', needsBash, t => {
  const { run, feed } = fixture(t, 'xm', { dualVersion: '1.0.0' })
  const result = run()
  assert.equal(result.status, 0, result.output)
  const roots = ['xingmang-manager', 'xingmang-manager/developer-id']
  const firstSwitch = Math.min(...roots.map(root => result.operations.indexOf('put ' + root + '/latest-mac.yml')))
  for (const root of roots) {
    const archive = result.operations.indexOf('archive ' + root + '/manifests/1.0.0/latest-mac.yml')
    assert.ok(archive > 0 && archive < firstSwitch)
  }
  const read = file => YAML.parse(fs.readFileSync(path.join(feed('xm'), file), 'utf8'))
  assert.equal(read('latest-mac.yml').path, releaseArtifactNames('1.0.0', 'arm64').zip)
  assert.equal(read('developer-id/latest-mac.yml').path, developerIdArtifactNames('1.0.0', 'arm64').zip)
  assert.ok(result.operations.indexOf('checked rollback') < result.operations.indexOf(result.writes[0]))
  assert.ok(!result.writes.includes('put xingmang-manager/developer-id/service-status.json'))
})

for (const [channel, names] of [['', releaseArtifactNames], ['developer-id/', developerIdArtifactNames]]) {
  test(`a missing ${channel || 'classic'} Mac ZIP stops all live switches`, needsBash, t => {
    const version = '1.0.1'
    const { run } = fixture(t, 'xm', { dualVersion: version })
    const key = 'xingmang-manager/' + channel + names(version, 'x64').zip
    const result = run('missing publish ' + key)
    assert.notEqual(result.status, 0)
    assert.ok(result.operations.includes('get publish ' + key), result.output)
    assert.ok(!result.writes.some(line => line.endsWith('.yml') || line.endsWith('service-status.json')))
  })
}

for (const sites of ['xm', 'api', 'xm api']) {
  test(`publishes and verifies only the selected Windows feeds (${sites})`, needsBash, (t) => fixture(t, sites).verify())
}

test('a failed installer readback stops before switching feeds and can be retried in place', needsBash, (t) => {
  const job = fixture(t, 'xm')
  const result = job.run('change publish xingmang-manager/XingMang-AI-Manager-1.0.0-Setup.exe')
  assert.equal(result.status, 1, result.output)
  assert.match(result.output, /上传后的内容与本地产物不一致/)
  const interrupted = snapshot(job.feed('xm'))
  for (const name of protectedFiles) {
    assert.deepEqual(interrupted[name], job.before.xm[name])
    assert.ok(result.operations.includes(`get after xingmang-manager-api/${name}`))
  }
  job.verify()
})

for (const [selected, excluded, version] of [['xm', 'api', '1.0.0'], ['api', 'xm', '0.2.29']]) {
  for (const keepTag of [true, false]) {
    test(`stops a late withdrawal on ${excluded} before uploading ${selected} with a ${keepTag ? 'reserved' : 'missing'} tag`, needsBash, (t) => {
      const job = fixture(t, selected, { keepTag })
      const status = JSON.stringify({ badVersions: ['0.2.3', ` V${version} `] })
      const result = job.substitute(excluded, 'service-status.json', status, 'before')
      assert.equal(result.status, 1, result.output)
      assert.match(result.output, /已.*撤回/)
      assert.ok(result.output.includes(version))
      assert.ok(result.operations.includes(`get before ${prefixes[excluded]}/service-status.json`))
      assert.ok(!result.operations.includes('create tag'))
      assert.deepEqual(result.writes, [])
      assert.deepEqual(snapshot(job.feed(selected)), job.before[selected])
    })
  }
  test(`reports a withdrawal first seen during the final check of ${excluded}`, needsBash, (t) => {
    const job = fixture(t, selected, { keepTag: true })
    const result = job.substitute(excluded, 'service-status.json', JSON.stringify({ badVersions: [version] }), 'after')
    assert.equal(result.status, 1, result.output)
    assert.match(result.output, /已.*撤回/)
    assert.ok(result.writes.length > 0)
    assert.ok(result.operations.indexOf(`get after ${prefixes[excluded]}/service-status.json`) > result.operations.indexOf(result.writes.at(-1)))
  })
}

for (const phase of ['before', 'after']) {
  for (const [problem, excluded, name, bytes] of [
    ['Windows manifest in place of Mac', 'xm', 'latest-mac.yml', artifacts('xm', '0.2.28')['latest.yml']],
    ['Mac manifest in place of Windows', 'api', 'latest.yml', macManifest('0.2.27')],
    ['JSON error', 'api', 'service-status.json', '{"error":"Service Unavailable","code":503}'],
    ['an error carrying a timestamp', 'api', 'service-status.json', '{"updatedAt":"2026-12-29T00:00:00Z","detail":"Service Unavailable"}'],
    ['a malformed maintenance notice', 'xm', 'service-status.json', '{"maintenance":{"active":"Service Unavailable"}}'],
    ['a mistyped feature', 'api', 'service-status.json', '{"featuresOff":[{"feature":["install:codex"]}]}'],
    ['a mistyped page', 'xm', 'service-status.json', '{"knownIssues":[{"page":["home"],"message":"维护中"}]}'],
    ['an ambiguous withdrawal', 'xm', 'service-status.json', '{"badVersions":[],"bad_versions":["0.2.29"]}'],
    ['a service failure with a valid status field', 'api', 'service-status.json', '{"failed":true,"maintenance":{"active":false}}'],
    ['an ambiguous withdrawal version', 'api', 'service-status.json', '{"badVersions":["01.0.0"]}'],
    ['an ambiguous manifest version', 'xm', 'latest.yml', artifacts('xm', '01.0.0')['latest.yml']],
    ['duplicate withdrawals', 'xm', 'service-status.json', '{"badVersions":["0.2.29"],"bad\\u0056ersions":[]}'],
    ['invalid UTF-8', 'xm', 'service-status.json', Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}')])],
  ]) {
    test(`rejects HTTP 200 with ${problem} on the excluded site ${phase} upload`, needsBash, (t) => {
      const job = fixture(t, excluded === 'xm' ? 'api' : 'xm')
      const result = job.substitute(excluded, name, bytes, phase)
      assert.equal(result.status, 1, result.output)
      assert.ok(result.operations.includes(`get ${phase} ${prefixes[excluded]}/${name}`))
      assert.ok(result.output.includes(`无法解析未发布站点 ${excluded} 的 ${name}`), result.output)
      assert.doesNotMatch(result.output, /Service Unavailable|badVersions/)
      assert.equal(result.operations.includes('create tag'), phase === 'after')
      if (phase === 'before') assert.deepEqual(result.writes, [])
      else assert.ok(result.writes.length > 0)
    })
  }
}

for (const name of protectedFiles) {
  test(`rejects identical HTTP 200 maintenance pages for the excluded ${name} before any upload`, needsBash, (t) => {
    const result = fixture(t, 'xm').run(`html xingmang-manager-api/${name}`)
    assert.equal(result.status, 1, result.output)
    assert.deepEqual(result.writes, [])
    assert.match(result.output, /无法解析未发布站点 api/)
    assert.doesNotMatch(result.output, /maintenance/)
  })

  for (const phase of ['before', 'after']) {
    test(`rejects a malformed excluded ${name} during ${phase} validation`, needsBash, (t) => {
      const fault = name === 'service-status.json' ? 'truncated' : 'broken'
      const result = fixture(t, 'api').run(`${fault} ${phase} xingmang-manager/${name}`, ['protected', 'protected-check'])
      assert.equal(result.status, 1, result.output)
      assert.match(result.output, /无法解析未发布站点 xm/)
      assert.ok(result.output.includes(name))
    })
  }

  test(`refuses to write if the excluded feed lacks ${name}`, needsBash, (t) => {
    const result = fixture(t, 'xm').run(`missing before xingmang-manager-api/${name}`)
    assert.equal(result.status, 1, result.output)
    assert.ok(result.operations.includes(`get before xingmang-manager-api/${name}`))
    assert.match(result.output, /HTTP 404/)
    assert.deepEqual(result.writes, [])
  })

  for (const [fault, reason] of [['unreadable', 'an HTTP error'], ['change', 'an extra newline']]) {
    test(`rejects ${reason} when rechecking the excluded ${name}`, needsBash, (t) => {
      const result = fixture(t, 'api').run(`${fault} after xingmang-manager/${name}`, ['protected', 'protected-check'])
      assert.equal(result.status, 1, result.output)
      assert.ok(result.operations.includes(`get after xingmang-manager/${name}`))
      assert.match(result.output, fault === 'change' ? /内容发生变化/ : /HTTP 503/)
    })
  }
}

// 演练修改仓库配置的热修分支。两个站共用一个 tag，占它之前也要只读核对未选站。
for (const [sites, version] of [['xm', '1.0.0'], ['api', '0.2.29'], ['xm api', '0.2.27']]) {
  test(`selects, preflights and routes both desktop manifests for ${sites}`, needsBash, (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'release-scope-'))
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
    const scripts = path.join(cwd, 'scripts')
    fs.mkdirSync(scripts)
    fs.mkdirSync(path.join(cwd, 'changes/unreleased'), { recursive: true })
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version }))
    for (const name of [
      'release-sites', 'update-release-utils', 'macos-artifact-names', 'linux-artifact-names', 'changelog-collect',
      'bundle-release-notes', 'extract-release-notes', 'release-tag-plan', 'service-status', 'service-status-signature',
      'update-manifest-signature',
    ]) fs.copyFileSync(path.join(__dirname, name + '.cjs'), path.join(scripts, name + '.cjs'))
    const config = path.join(scripts, 'release-sites.cjs')
    // 即使把 1.0 误记成经典版急修也不能送到历史站。
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/^const apiOnlyHotfixes = .*$/m,
      "const apiOnlyHotfixes = new Set(['0.2.29', '1.0.0'])"))
    const selected = sites.split(' ')
    const expected = []
    if (version === '1.0.0') {
      fs.mkdirSync(path.join(cwd, 'release-artifacts-developer-id'))
      fs.writeFileSync(path.join(cwd, 'release-artifacts-developer-id/latest-mac.yml'), `version: ${version}\n`)
      expected.push('sign --manifest release-artifacts-developer-id/latest-mac.yml --site xm')
    }
    for (const site of selected) {
      const directory = site === 'xm' ? 'release-artifacts' : 'release-artifacts-api'
      fs.mkdirSync(path.join(cwd, directory))
      for (const name of ['latest.yml', 'latest-mac.yml']) {
        fs.writeFileSync(path.join(cwd, directory, name), `version: ${version}\n`)
        expected.push(`sign --manifest ${directory}/${name} --site ${site}`)
      }
    }
    const tag = jobs['release-tag']
    const plan = tag.steps.find(step => step.id === 'plan')
    assert.equal(plan.env.SITES, '${{ steps.targets.outputs.sites }}')
    const targets = tag.steps.find(step => step.id === 'targets')
    const feed = publish.steps.find(step => step.id === 'feed')
    const sign = publish.steps.filter(step => /^Sign the (Windows|macOS) update manifest/.test(step.name))
    const input = `
      set -euo pipefail
      gh() {
        case "$*" in
          *matching-refs*) if [ -n "$OLD_TAG" ]; then echo "refs/tags/v$CONFIRM_VERSION commit $OLD_TAG"; fi ;;
          *'/releases?'*) if [ "$HAS_RELEASE" = yes ]; then echo "v$CONFIRM_VERSION"; fi ;;
          *) return 90 ;;
        esac
      }
      curl() {
        local url="\${@: -1}" site=xm output prefix=selected
        echo "$url" >> reads
        if [[ "$url" == *'/xingmang-manager-api/'* ]]; then site=api; fi
        while [ "$1" != --output ]; do shift; done
        output=$2
        case "$url" in
          *'/latest-linux'*) printf 404; return ;;
          *'/service-status.json') echo '{}' > "$output" ;;
          *) if [[ " $SITES " != *" $site "* ]]; then prefix=other; fi
             cp "$prefix-$(basename "$url")" "$output" ;;
        esac
        printf 200
      }
      node() {
        case "$1" in
          scripts/macos-dual-release.cjs) [ "$2" = check ] && [ -s release-artifacts-developer-id/latest-mac.yml ] || return 91 ;;
          scripts/update-manifest-signature.cjs) shift; echo "$*" >> routed ;;
          -p|scripts/release-sites.cjs|scripts/changelog-collect.cjs|scripts/release-tag-plan.cjs) "$TEST_NODE" "$@" ;;
          *) return 90 ;;
        esac
      }
      ${targets.run}
      SITES=$(sed -n 's/^sites=//p' targets)
      export SITES GITHUB_OUTPUT=plan
      ( ${plan.run} )
      export GITHUB_OUTPUT=feed
      ( ${feed.run} )
      SITES=$(sed -n 's/^sites=//p' feed)
      DEVELOPER_ID=$(sed -n 's/^developer_id=//p' feed)
      ${sign.map(step => step.run).join('\n')}
    `
    function run(oldTag, otherVersion, hasRelease = 'no') {
      for (const [prefix, live] of [['selected', '0.2.26'], ['other', otherVersion]]) {
        fs.writeFileSync(path.join(cwd, prefix + '-latest.yml'), artifacts(prefix, live)['latest.yml'])
        fs.writeFileSync(path.join(cwd, prefix + '-latest-mac.yml'), macManifest(live))
      }
      return runPlan(oldTag, hasRelease)
    }
    const runPlan = (oldTag, hasRelease) => spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      cwd, input, encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin', TEST_NODE: process.execPath.replaceAll('\\', '/'),
        OLD_TAG: oldTag, HAS_RELEASE: hasRelease,
        HOME: cwd, RUNNER_TEMP: '.', GITHUB_OUTPUT: 'targets', GITHUB_REPOSITORY: 'test/fixture',
        DISPATCH_REF: 'refs/heads/main', SHIPPED_SHA: 'a'.repeat(40), CONFIRM_VERSION: version,
        PLATFORMS: 'both', PUBLISH_LINUX: 'true', ARCHIVE_ONLY: 'false',
        OBJECT_PREFIX: publish.env.OBJECT_PREFIX, API_OBJECT_PREFIX: publish.env.API_OBJECT_PREFIX,
      },
    })
    const result = run('', sites === 'api' ? '1.0.0' : '0.2.26')
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const lines = file => fs.readFileSync(path.join(cwd, file), 'utf8').trim().split(/\r?\n/)
    const matrix = lines('targets').find(line => line.startsWith('windows_matrix='))
    assert.deepEqual(JSON.parse(matrix.slice('windows_matrix='.length)).include.map(entry => entry.site), selected)
    assert.ok(lines('plan').includes('action=create'))
    assert.ok(lines('feed').includes('sites=' + sites))
    assert.ok(lines('feed').includes('developer_id=' + (version === '1.0.0')))
    assert.deepEqual(lines('routed').sort(), expected.sort())
    for (const [site, prefix] of Object.entries(prefixes)) {
      const reads = lines('reads').filter(url => url.includes('/' + prefix + '/'))
      assert.equal(reads.length, 5, site)
      assert.deepEqual(reads.map(url => path.basename(url)).sort(), [...protectedFiles, 'latest-linux.yml', 'latest-linux-arm64.yml'].sort())
    }
    if (sites !== 'xm api') {
      const conflicts = [
        ['', version, 'no', /仓库里却没有/],
        ['b'.repeat(40), version, 'no', /上过更新源/],
        ['', '0.2.26', 'yes', /Release.*tag 没动/],
      ]
      if (sites === 'api') conflicts.push(['b'.repeat(40), '0.2.26', 'no', /历史站.*人工.*tag 没动/])
      for (const [oldTag, otherVersion, release, reason] of conflicts) {
        for (const file of ['targets', 'plan', 'routed']) fs.writeFileSync(path.join(cwd, file), '')
        const conflict = run(oldTag, otherVersion, release)
        assert.equal(conflict.status, 1, conflict.stdout + conflict.stderr)
        assert.match(conflict.stderr, reason)
        assert.doesNotMatch(lines('plan').join('\n'), /action=/)
        assert.equal(fs.readFileSync(path.join(cwd, 'routed'), 'utf8'), '')
      }
    }
  })
}
