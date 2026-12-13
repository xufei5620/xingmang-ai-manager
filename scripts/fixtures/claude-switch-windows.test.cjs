// After tsc -p tsconfig.electron.json, run node --test scripts/fixtures/claude-switch-windows.test.cjs.
// File samples only. No npm, Claude, Git, PowerShell, elevation or network.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { test } = require('node:test')
const { createCliInstallService } = require('../../dist-electron/cli-install-service.js')
const { resolveCliInstallation } = require('../../dist-electron/tool-installation.js')
const { InstallationQueue, resolveInstallationQueueClaims } = require('../../dist-electron/installation-queue.js')
const { InstallCancellationRegistry } = require('../../dist-electron/install-cancellation.js')

const name = '@anthropic-ai/claude-code'
const version = '2.1.277'
const integrity = 'sha512-' + Buffer.alloc(64, 41).toString('base64')

// Only a PE header, never executable.
const program = Buffer.alloc(512)
program.write('MZ')
program.writeUInt32LE(0x80, 0x3c)
program.writeUInt32LE(0x4550, 0x80)
program.writeUInt16LE(0x8664, 0x84)

for (const scenario of ['cancel', 'download', 'write', 'wrong-version', 'missing-bin', 'placeholder', 'locked', 'replaced', 'changed-target', 'changed-shim', 'success']) {
  test('Windows same-user Claude switch with fake npm: ' + scenario, async t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-switch-fixture-')))
    const prefix = path.join(home, 'npm')
    const env = { HOME: home, USERPROFILE: home, npm_config_prefix: prefix, npm_config_userconfig: path.join(home, '.npmrc') }
    for (const [key, value] of Object.entries(env)) {
      const old = process.env[key]
      process.env[key] = value
      t.after(() => {
        if (old === undefined) delete process.env[key]
        else process.env[key] = old
      })
    }
    t.after(() => fs.rmSync(home, { recursive: true, force: true }))
    assert.equal(os.homedir(), home)
    const native = path.join(home, '.local', 'bin', 'claude.exe')
    const binary = path.join(home, '.local', 'share', 'claude', 'versions', '2.0.1.exe')
    const modules = path.join(prefix, 'node_modules')
    const root = path.join(modules, name)
    const shim = path.join(prefix, 'claude.cmd')
    const entry = path.join(root, 'bin', 'claude.exe')
    const npm = path.join(home, 'fake-npm.cmd')
    function write(file, content) {
      assert.ok(file.startsWith(home + path.sep))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    }
    write(native, 'original command')
    write(binary, 'original version')
    const events = []
    const manifest = JSON.stringify({ name, version, bin: { claude: 'bin/claude.exe' } })
    async function inspectCliTool() {
      if (!fs.existsSync(shim)) return {
        status: { installed: true, installSource: 'native', version: '2.0.1', uninstall: { available: true } },
        installation: { commandPath: native, installDirectory: path.dirname(native), source: 'native' },
      }
      const reported = scenario === 'wrong-version' ? '2.1.0' : version
      return {
        status: { installed: true, installSource: 'npm', version: reported },
        installation: { commandPath: shim, installDirectory: root, packageRoot: root, npmPrefix: prefix, packageVersion: reported, source: 'npm' },
      }
    }
    const service = createCliInstallService({
      platform: 'win32', windowsExecutionMode: 'same-user', providerRoots: { userHome: home },
      installationQueue: new InstallationQueue({ claimsOf: resolveInstallationQueueClaims }),
      installCancellations: new InstallCancellationRegistry(), installing: new Set(), installRequestedVersions: new Map(),
      serviceOptions: {}, store: { read: () => ({}) },
      findInstalledExecutable: async () => npm, findExecutableForService: async () => npm,
      preferredNodeDirectories: async () => [], resolveServiceNpmGlobalRoot: async () => modules,
      withDownloadAcceleration: (_, run) => run(), acceleratedDownloadCount: () => 0,
      releaseRemoteCodex: async () => {}, assertInstallDiskSpace: async () => {},
      registryMetadataFetch: async () => new Response(JSON.stringify({ name, version, dist: { integrity } })),
      resolveSubprocessProxyEnvironment: async () => ({}), withoutDeadLoopbackProxies: async () => ({}),
      createInstallTemporaryDirectory: async () => fs.mkdtempSync(path.join(home, 'transaction-')),
      cliTerminalAccess: { prepare: async () => {
        if (scenario === 'changed-target') write(entry, 'other program')
        if (scenario === 'changed-shim') write(shim, 'another command')
      } },
      executeCommand: async ({ executable, argv }, { cwd }) => {
        assert.equal(executable, npm)
        assert.ok(cwd.startsWith(home + path.sep))
        if (argv.includes('--package-lock-only')) {
          const source = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))
          write(path.join(cwd, 'package-lock.json'), JSON.stringify({
            name: source.name, version: source.version, lockfileVersion: 3,
            packages: { '': { dependencies: source.dependencies }, ['node_modules/' + name]: { version, integrity } },
          }))
        } else if (argv[0] === 'ci') {
          events.push('download')
          if (scenario === 'download') throw new Error('simulated download error')
          if (scenario === 'cancel') assert.equal(service.cancelCliInstall('claude').cancelled, true)
          write(path.join(cwd, 'node_modules', name, 'package.json'), manifest)
        } else {
          assert.ok(argv.includes('--global') && argv.includes('--offline'))
          events.push('write')
          assert.equal(service.cancelCliInstall('claude').cancelled, false)
          assert.equal(fs.readFileSync(native, 'utf8'), 'original command')
          assert.equal(fs.readFileSync(binary, 'utf8'), 'original version')
          write(path.join(root, 'package.json'), manifest)
          if (scenario === 'write') throw new Error('simulated npm write error')
          if (scenario !== 'missing-bin') write(entry, scenario === 'placeholder' ? 'postinstall failed' : program)
          write(shim, '@echo off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n')
          if (scenario === 'replaced') write(native, 'another installer')
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    }, {
      inspectNetworkRegion: async () => 'outside-mainland-china', inspectCliTool,
      refreshOutdatedManagedNodeRuntime: async () => {}, invalidateCliUpdateCache() {},
      installGitRuntime: async () => ({ action: 'unchanged' }), withToolCertificateHint: async message => message,
      removeNativeClaude: async commit => {
        await commit()
        return { outcome: 'uninstalled', previousVersion: '2.0.1' }
      },
    })
    if (scenario === 'locked') {
      const rename = fs.promises.rename
      t.mock.method(fs.promises, 'rename', async (from, to) => {
        if (from === native) throw Object.assign(new Error('locked'), { code: 'EBUSY' })
        return rename(from, to)
      })
    }
    const task = service.installCli('claude', { send() {}, isDestroyed: () => false }, version, () => events.push('removed'))
    if (scenario === 'success') {
      await task
      assert.deepEqual(events, ['download', 'write', 'removed'])
      assert.equal(fs.existsSync(native), false)
      assert.equal(fs.existsSync(binary), false)
      assert.equal((await inspectCliTool()).status.version, version)
      assert.deepEqual(fs.readFileSync(entry), program)
    } else {
      await assert.rejects(task)
      assert.equal(events.includes('removed'), false)
      assert.equal(events.includes('download'), true)
      assert.equal(events.includes('write'), !['cancel', 'download'].includes(scenario))
      assert.equal(fs.readFileSync(native, 'utf8'), scenario === 'replaced' ? 'another installer' : 'original command')
      assert.equal(fs.readFileSync(binary, 'utf8'), 'original version')
      if (scenario === 'changed-target') assert.equal(fs.readFileSync(entry, 'utf8'), 'other program')
      if (scenario === 'changed-shim') assert.equal(fs.readFileSync(shim, 'utf8'), 'another command')
    }
    if (['write', 'missing-bin', 'placeholder', 'success', 'cancel', 'download'].includes(scenario)) {
      const detected = await resolveCliInstallation('claude', {
        env: { ...env, PATH: [prefix, path.dirname(native)].join(path.delimiter), APPDATA: home },
        platform: 'win32', npmGlobalRoot: modules, npmExecutable: npm,
      })
      assert.equal(detected?.source, scenario === 'success' ? 'npm' : 'native')
      assert.equal(detected?.commandPath, scenario === 'success' ? shim : native)
    }
  })
}
