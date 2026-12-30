const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { ARCHITECTURES, releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')

const bash = process.platform === 'win32' ? process.env.XINGMANG_TEST_GIT_BASH : '/bin/bash'
const needsBash = { skip: !bash && '需要 Bash，Windows 可指定 XINGMANG_TEST_GIT_BASH' }
const xm = 'xingmang-manager/'
const api = 'xingmang-manager-api/'
const official = xm + 'developer-id/'
const archive = 'manifests/0.2.28/latest-mac.yml'
const installer = 'XingMang-AI-Manager-0.2.28-Setup.exe'

// The helper is sourced so aws always resolves to a local function. Never pass
// host credentials or let a failed conditional PUT fall through to a real CLI.
function mockStorage(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-archive-objects-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  fs.writeFileSync(path.join(cwd, 'candidate'), 'original')
  const script = `
    node() { "$TEST_NODE" "$@"; }
    aws() {
      printf '%s\\n' "$*" >> calls
      case "$1 $2" in
        's3api put-object') [ "$RESULT" = created ] ;;
        's3api get-object') printf '%s' "$RESULT" > "\${!#}" ;;
        *) return 99 ;;
      esac
    }
    source "$HELPER" candidate "$1" "$2" "$3"
  `
  return (key, { result = 'created', existing = false, approved = true } = {}) => {
    const log = path.join(cwd, 'calls')
    fs.writeFileSync(log, '')
    const manifest = key.endsWith('.yml')
    const type = manifest ? 'text/yaml' : 'application/octet-stream'
    const run = spawnSync(bash, ['-c', script, 'fixture', key, type, existing ? 'existing' : ''], {
      cwd, timeout: 10_000, encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin', RUNNER_TEMP: '.', HOME: '.', R2_ACCOUNT_ID: 'stub', R2_BUCKET: 'stub',
        TEST_NODE: process.execPath.replaceAll('\\', '/'),
        HELPER: path.join(__dirname, 'put-rollback-object.sh').replaceAll('\\', '/'), RESULT: result,
      },
    })
    assert.ifError(run.error)
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(run.status, approved && result !== 'different' ? 0 : 1, key + '\n' + run.stdout + run.stderr)
    if (!approved) return assert.deepEqual(calls, [], key)
    const writes = calls.filter(line => line.startsWith('s3api put-object '))
    assert.equal(writes.length, existing ? 0 : 1, key)
    for (const call of calls) assert.ok(call.includes(' --key ' + key + ' '), call)
    for (const write of writes) {
      assert.ok(write.includes(' --if-none-match * '), write)
      assert.equal(write.includes(' --cache-control no-cache'), manifest)
      if (manifest) assert.match(write, / --metadata object-id=[a-zA-Z0-9_-]+(?: |$)/)
    }
    assert.equal(calls.filter(line => line.startsWith('s3api get-object ')).length, result === 'created' ? 0 : 1)
  }
}

test('freezes the separate xm Developer ID archive and never overwrites a racing writer', needsBash, t => {
  const check = mockStorage(t)
  check(official + archive)
  check(official + archive, { result: 'original', existing: true })
  check(official + archive, { result: 'different', existing: true })
  for (const arch of ARCHITECTURES) {
    const { dmg, zip } = releaseArtifactNames('0.2.28', arch)
    const { zip: signedZip } = developerIdArtifactNames('0.2.28', arch)
    check(official + dmg)
    check(official + signedZip, { result: 'original' })
    check(official + signedZip + '.blockmap', { result: 'different' })
    for (const base of [xm, api]) {
      check(base + dmg)
      check(base + zip)
      check(base + zip + '.blockmap')
    }
  }
  for (const base of [xm, api]) {
    check(base + installer)
    check(base + installer + '.blockmap')
    check(base + archive)
    check(base + 'manifests/0.2.28/latest.yml')
  }
})

test('rejects unapproved names, directories and sites before contacting storage', needsBash, t => {
  const check = mockStorage(t)
  const { dmg, zip } = releaseArtifactNames('0.2.28', 'x64')
  const { zip: signedZip } = developerIdArtifactNames('0.2.28', 'x64')
  for (const key of [
    api + 'developer-id/' + signedZip, api + 'developer-id/' + dmg, api + 'developer-id/' + archive,
    official + 'latest-mac.yml', official + 'manifests/0.2.28/latest.yml', official + installer,
    official + 'service-status.json', official + zip, official + zip + '.blockmap',
    official + '../' + signedZip, official + signedZip.replace('0.2.28', '0.2.29'),
    xm + signedZip, api + signedZip, xm + 'other/' + dmg, xm + 'latest.yml',
  ]) check(key, { approved: false })
})
