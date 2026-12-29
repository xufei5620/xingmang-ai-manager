// node --test e2e/windows-profile-check.test.cjs (no elevated operations)
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const entry = path.join(__dirname, 'windows-profile-check.cjs')
const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const claudeName = '@anthropic-ai/claude-code-win32-x64'
const versions = { 'node-win-x64': '22.1.0', [claudeName]: '2.1.2' }

function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-profile-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

test('requires a new main and renderer startup in the expected profile', () => {
  assert.ok(fs.existsSync(entry), 'no Windows profile verifier')
  const { checkStartup } = require(entry)
  const main = JSON.stringify({ source: 'main', event: 'ui.shell.selected', detail: { activeUi: '1.0' } })
  const page = JSON.stringify({ source: 'renderer', event: 'page.loaded' })
  const valid = [main, page].join('\n')
  assert.equal(checkStartup(valid), true)
  assert.equal(checkStartup(main), false)
  assert.equal(checkStartup(page), false)
  assert.equal(checkStartup(valid.replace('1.0', 'classic')), false)
  assert.equal(checkStartup(valid.replace('renderer', 'main')), false)
  assert.equal(checkStartup(valid + '\n' + main.replace('1.0', 'classic')), false)
  assert.equal(checkStartup(page + '\n' + main), false)
  assert.equal(checkStartup(valid + '\n' + main), false)
  assert.equal(checkStartup(valid + '\n{"partial":'), true)
})

test('will not start if any production name has no local block or resolves externally', async () => {
  const { verifyIsolation } = require(entry)
  const hosts = ['fake.example', 'second.example']
  const lines = hosts.map(host => '127.0.0.1 ' + host + '\r\n::1 ' + host).join('\r\n')
  const resolve = async () => [{ address: '127.0.0.1' }, { address: '::1' }]
  await verifyIsolation(hosts, lines, resolve)
  await assert.rejects(verifyIsolation(hosts, '', resolve), /隔离/)
  await assert.rejects(verifyIsolation(hosts, lines.replace('::1 second', '# ::1 second'), resolve), /隔离/)
  await assert.rejects(verifyIsolation([], lines, resolve), /隔离/)
  await assert.rejects(verifyIsolation(hosts, lines, async () => []), /隔离/)
  await assert.rejects(verifyIsolation(hosts, lines, async () => [...await resolve(), { address: '192.0.2.1' }]), /隔离/)
})

test('checks both pinned artifacts before serving only those bytes', async t => {
  const { verifyPackages } = require(entry)
  const dir = temp(t)
  const records = Object.entries(versions).map(([name, version], i) => {
    const filename = 'package-' + i + '.tgz'
    fs.writeFileSync(path.join(dir, filename), 'local')
    const integrity = 'sha512-' + require('node:crypto').createHash('sha512').update('local').digest('base64')
    return { name, version, filename, integrity, size: 5 }
  })
  assert.equal((await verifyPackages(dir, records, versions)).length, 2)
  for (const delta of [{ name: 'extra' }, { version: '0.0.1' }, { filename: '../other.tgz' }, { size: 10 }, { integrity: 'sha512-abc' }]) {
    await assert.rejects(verifyPackages(dir, [records[0], { ...records[1], ...delta }], versions))
  }
  await assert.rejects(verifyPackages(dir, [records[0], records[0]], versions))
  await assert.rejects(verifyPackages(dir, [records[0], { ...records[1], filename: records[0].filename }], versions))
  fs.writeFileSync(path.join(dir, records[1].filename), 'xxxxx')
  await assert.rejects(verifyPackages(dir, records, versions), /SHA-512/)
})

test('installs from loopback with real npm into Chinese, spaced and plain fixture directories without lifecycle scripts', async t => {
  const { installTools, verifyPackages } = require(entry)
  const dir = temp(t)
  const files = ['bin/node.exe', 'claude.exe']
  const packages = Object.entries(versions).map(([name, version], i) => {
    const folder = path.join(dir, 'package' + i)
    fs.mkdirSync(path.dirname(path.join(folder, files[i])), { recursive: true })
    fs.writeFileSync(path.join(folder, files[i]), name)
    fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({
      name, version, scripts: { postinstall: 'exit 99' },
    }))
    return folder
  })
  const metadata = execFileSync(process.execPath, [npm, 'pack', '--offline', '--ignore-scripts', '--json', ...packages],
    { cwd: dir, encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, npm_config_cache: path.join(dir, 'cache') } })
  const artifacts = await verifyPackages(dir, JSON.parse(metadata), versions)
  for (const name of ['星芒测试', 'XM Space', 'XMUser']) {
    const root = path.join(dir, name)
    const installed = await installTools(npm, root, artifacts)
    assert.deepEqual(installed.map(file => fs.readFileSync(file, 'utf8')), Object.keys(versions))
    for (const file of installed) assert.ok(file.startsWith(root + path.sep))
    await assert.rejects(installTools(npm, root, artifacts), /EEXIST/)
  }
})

test('accepts only the two installed versions', () => {
  const { checkVersion } = require(entry)
  assert.equal(checkVersion('node-win-x64', '22.1.0', 'v22.1.0\r\n'), true)
  assert.equal(checkVersion(claudeName, '2.1.2', '2.1.2 (Claude Code)\n'), true)
  assert.equal(checkVersion(claudeName, '2.1.2', '2.1.20 (Claude Code)'), false)
  assert.equal(checkVersion('node-win-x64', '22.1.0', 'v22.1.0-preview'), false)
})

test('checks the ordinary Windows entry point and account cleanup paths without elevation', { skip: process.platform !== 'win32' }, () => {
  const ps = process.env.XM_TEST_PWSH || path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe')
  const args = ['-NoProfile', '-NonInteractive', '-File']
  const options = { windowsHide: true, timeout: 45000, env: { ...process.env, GITHUB_ACTIONS: 'false' }, encoding: 'utf8', stdio: 'pipe' }
  assert.throws(() => execFileSync(ps, [...args, path.join(__dirname, 'windows-profile-check.ps1')], options),
    error => error.status === 1 && error.stderr.includes('GitHub'))
  const result = execFileSync(ps, [...args, path.join(__dirname, 'windows-profile-check.test.ps1')], options)
  assert.match(result, /eight cleanup paths passed/)
})
