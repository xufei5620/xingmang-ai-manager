const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  NATIVE_PACKAGES,
  WINDOWS_RUNTIME_FILES,
  assertPackagedSpeechEngine,
  downloadLockedTarball,
  listSpeechEngineBinaries,
  readBinaryTargets,
  readLockedPackage,
  speechEnginePackages,
  stageSpeechEngine,
} = require('./stage-speech-engine.cjs')
const { resolvePackageUi } = require('./package-ui-utils.cjs')
const { BUILD_MODE_ENVIRONMENT_NAMES } = require('./run-macos-free-build.cjs')
const { fakeNativeBinary, speechEnginePackageFiles, writeFiles, writePackagedSpeechEngine } = require('./speech-engine-fixture.test-support.cjs')

const projectRoot = path.resolve(__dirname, '..')
const VERSIONS = { koffi: '3.3.6', 'transcribe-cpp': '0.6.0' }
const MICROSOFT = { status: 'Valid', major: 14, minor: 50, subject: 'CN=Microsoft Windows Software Compatibility Publisher, O=Microsoft Corporation, L=Redmond, S=Washington, C=US' }

function versionOf(name) {
  return name.includes('koffi') ? VERSIONS.koffi : VERSIONS['transcribe-cpp']
}

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-speech-engine-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function registryUrl(name) {
  return `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${versionOf(name)}.tgz`
}

function sha512(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

/** A checkout whose node_modules holds what npm ci installs on `host`, and a lock that knows every target. */
function createProject(t, { host = 'win32-x64', tarballs = {} } = {}) {
  const root = temporaryDirectory(t)
  const packages = {}
  for (const target of Object.keys(NATIVE_PACKAGES)) {
    for (const name of speechEnginePackages(...target.split('-'))) {
      packages[`node_modules/${name}`] = { version: versionOf(name), resolved: registryUrl(name), integrity: sha512(tarballs[name] ?? name) }
    }
  }
  writeFiles(root, { 'package-lock.json': JSON.stringify({ packages }) })
  for (const name of speechEnginePackages(...host.split('-'))) {
    writeFiles(path.join(root, 'node_modules', ...name.split('/')), speechEnginePackageFiles(name, versionOf(name)))
  }
  return root
}

function createSystemDirectory(t, target = 'win32-x64') {
  const directory = temporaryDirectory(t)
  writeFiles(directory, Object.fromEntries(WINDOWS_RUNTIME_FILES.map((name) => [name, fakeNativeBinary(target)])))
  return directory
}

function listTree(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (
    entry.isDirectory() ? listTree(path.join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
  )).sort()
}

function packTarball(t, name) {
  const directory = temporaryDirectory(t)
  writeFiles(path.join(directory, 'package'), speechEnginePackageFiles(name, versionOf(name)))
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar'
  const result = spawnSync(tar, ['-czf', path.join(directory, 'package.tgz'), '-C', directory, 'package'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return fs.readFileSync(path.join(directory, 'package.tgz'))
}

test('the repository pins one version of the recognizer and locks every platform it is packaged for', () => {
  const { devDependencies, dependencies } = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(NATIVE_PACKAGES).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'])
  for (const name of ['transcribe-cpp', 'koffi']) {
    // Exact, because the binding refuses native libraries of any other version. Not a production
    // dependency, because electron-builder would put it, with every platform's binaries, into app.asar.
    assert.match(devDependencies[name], /^\d+\.\d+\.\d+$/)
    assert.equal(Object.hasOwn(dependencies, name), false)
    assert.equal(readLockedPackage(projectRoot, name).version, devDependencies[name])
  }
  for (const target of Object.keys(NATIVE_PACKAGES)) {
    const [binding, ffi, ffiNative, native] = speechEnginePackages(...target.split('-')).map((name) => readLockedPackage(projectRoot, name))
    assert.equal(native.version, binding.version)
    assert.equal(ffiNative.version, ffi.version)
  }
  assert.equal(speechEnginePackages('win32', 'arm64'), null)
})

test('a lock entry without an exact version, the official registry or a SHA-512 is refused', (t) => {
  const good = { version: '3.3.6', resolved: registryUrl('koffi'), integrity: sha512('koffi') }
  for (const [change, expected] of [
    [{ version: '^3.3.6' }, /版本/],
    [{ resolved: 'https://registry.npmmirror.com/koffi/-/koffi-3.3.6.tgz' }, /官方源/],
    [{ resolved: 'https://registry.npmjs.org/not-koffi/-/koffi-3.3.6.tgz' }, /官方源/],
    [{ integrity: undefined }, /SHA-512/],
    [{ integrity: 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=' }, /SHA-512/],
  ]) {
    const root = temporaryDirectory(t)
    writeFiles(root, { 'package-lock.json': JSON.stringify({ packages: { 'node_modules/koffi': { ...good, ...change } } }) })
    assert.throws(() => readLockedPackage(root, 'koffi'), expected, JSON.stringify(change))
  }
})

test('the Windows package gets the four packages, no Vulkan backend, no sources, and the Microsoft runtime next to the library', async (t) => {
  const root = createProject(t)
  const resourcesDirectory = path.join(temporaryDirectory(t), 'resources')
  const inspected = []
  const result = await stageSpeechEngine({
    projectRoot: root,
    resourcesDirectory,
    platform: 'win32',
    arch: 'x64',
    systemDirectory: createSystemDirectory(t),
    inspectRuntimeFiles: (files) => { inspected.push(...files); return files.map(() => MICROSOFT) },
    fetch: () => assert.fail('everything Windows needs is already installed'),
  })
  const native = NATIVE_PACKAGES['win32-x64']
  assert.deepEqual(listTree(path.join(resourcesDirectory, 'node_modules')), [
    '@koromix/koffi-win32-x64/LICENSE.txt',
    '@koromix/koffi-win32-x64/index.js',
    '@koromix/koffi-win32-x64/package.json',
    '@koromix/koffi-win32-x64/win32_x64/koffi.node',
    `${native}/contract.json`,
    `${native}/ggml-base.dll`,
    `${native}/ggml-cpu-haswell.dll`,
    `${native}/ggml.dll`,
    `${native}/licenses/LICENSE.ggml`,
    `${native}/msvcp140.dll`,
    `${native}/package.json`,
    `${native}/transcribe.dll`,
    `${native}/vcruntime140.dll`,
    `${native}/vcruntime140_1.dll`,
    'koffi/LICENSE.txt',
    'koffi/index.cjs',
    'koffi/index.js',
    'koffi/package.json',
    'transcribe-cpp/LICENSE',
    'transcribe-cpp/dist/index.js',
    'transcribe-cpp/package.json',
  ].sort())
  assert.equal(inspected.length, 3)
  assert.equal(result.windowsRuntime, '14.50')
  assert.equal(result.files, 21)
  assert.ok(result.packages.every((entry) => entry.downloaded === false))
})

test('a Microsoft runtime that is unsigned, foreign, too old, 32-bit or missing stops the packaging', async (t) => {
  async function stage(details, systemDirectory = createSystemDirectory(t)) {
    return stageSpeechEngine({
      projectRoot: createProject(t),
      resourcesDirectory: path.join(temporaryDirectory(t), 'resources'),
      platform: 'win32',
      arch: 'x64',
      systemDirectory,
      inspectRuntimeFiles: (files) => files.map(() => ({ ...MICROSOFT, ...details })),
    })
  }
  await assert.rejects(stage({ status: 'NotSigned', subject: '' }), /微软数字签名/)
  await assert.rejects(stage({ status: 'HashMismatch' }), /微软数字签名/)
  await assert.rejects(stage({ subject: 'CN=Microsoft Corporation, O=Someone Else, C=US' }), /微软数字签名/)
  await assert.rejects(stage({ minor: 38 }), /14\.38.*14\.40/)
  await assert.rejects(stage({ major: 12, minor: 90 }), /14\.40/)
  await assert.rejects(stage({}, createSystemDirectory(t, 'win32-ia32')), /64 位/)
  await assert.rejects(stage({}, temporaryDirectory(t)), /可再发行组件/)
  assert.equal((await stage({ minor: 40 })).windowsRuntime, '14.40')
})

test('packaging the other architecture takes its two native packages from the locked address, by SHA-512', async (t) => {
  const names = ['@koromix/koffi-darwin-x64', NATIVE_PACKAGES['darwin-x64']]
  const tarballs = Object.fromEntries(names.map((name) => [name, packTarball(t, name)]))
  const root = createProject(t, { host: 'darwin-arm64', tarballs })
  const resourcesDirectory = path.join(temporaryDirectory(t), 'resources')
  const requested = []
  const result = await stageSpeechEngine({
    projectRoot: root,
    resourcesDirectory,
    platform: 'darwin',
    arch: 'x64',
    fetch: async (url, init) => {
      requested.push(url)
      assert.equal(init.redirect, 'error')
      return new Response(tarballs[names.find((name) => registryUrl(name) === url)])
    },
  })
  assert.deepEqual(requested, names.map(registryUrl))
  assert.deepEqual(result.packages.map(({ downloaded }) => downloaded), [false, false, true, true])
  assert.equal(result.windowsRuntime, null)
  const binaries = listSpeechEngineBinaries(resourcesDirectory)
  assert.deepEqual(binaries.map((file) => path.basename(file)).sort(), ['koffi.node', 'libggml.0.dylib', 'libtranscribe.dylib'])
  for (const file of binaries) assert.deepEqual(readBinaryTargets(file), ['darwin-x64'])
})

test('a download that does not match the lock is refused at once, and only network failures are retried', async () => {
  const locked = { name: 'koffi', version: '3.3.6', resolved: registryUrl('koffi'), integrity: sha512('the real bytes') }
  let calls = 0
  await assert.rejects(downloadLockedTarball(locked, { wait: async () => undefined, fetch: async () => { calls += 1; return new Response('something else') } }), /SHA-512/)
  assert.equal(calls, 1)
  calls = 0
  const bytes = await downloadLockedTarball(locked, {
    wait: async () => undefined,
    fetch: async () => {
      calls += 1
      if (calls === 1) throw new Error('socket hang up')
      if (calls === 2) return new Response('busy', { status: 503 })
      return new Response('the real bytes')
    },
  })
  assert.equal(bytes.toString(), 'the real bytes')
  calls = 0
  await assert.rejects(downloadLockedTarball(locked, { wait: async () => undefined, fetch: async () => { calls += 1; throw new Error('offline') } }), /koffi 3\.3\.6.*offline/)
  assert.equal(calls, 3)
})

test('an installed package of another version, an unsupported platform or an occupied target stops the packaging', async (t) => {
  const outdated = createProject(t, { host: 'linux-x64' })
  writeFiles(path.join(outdated, 'node_modules', 'koffi'), { 'package.json': JSON.stringify({ name: 'koffi', version: '3.5.1' }) })
  const resources = () => path.join(temporaryDirectory(t), 'resources')
  await assert.rejects(stageSpeechEngine({ projectRoot: outdated, resourcesDirectory: resources(), platform: 'linux', arch: 'x64' }), /3\.5\.1.*3\.3\.6/)
  await assert.rejects(stageSpeechEngine({ projectRoot: outdated, resourcesDirectory: resources(), platform: 'win32', arch: 'arm64' }), /win32-arm64/)
  const occupied = resources()
  fs.mkdirSync(path.join(occupied, 'node_modules'), { recursive: true })
  await assert.rejects(stageSpeechEngine({ projectRoot: createProject(t, { host: 'linux-x64' }), resourcesDirectory: occupied, platform: 'linux', arch: 'x64' }), /已经有/)
})

test('the packaged check accepts exactly what the staging step writes, on every platform', async (t) => {
  for (const target of Object.keys(NATIVE_PACKAGES)) {
    const [platform, arch] = target.split('-')
    const root = createProject(t, { host: target })
    const resourcesDirectory = path.join(temporaryDirectory(t), 'resources')
    const executablePath = path.join(temporaryDirectory(t), 'main')
    fs.writeFileSync(executablePath, fakeNativeBinary(target))
    const staged = await stageSpeechEngine({
      projectRoot: root, resourcesDirectory, platform, arch, systemDirectory: createSystemDirectory(t), inspectRuntimeFiles: (files) => files.map(() => MICROSOFT),
    })
    assert.deepEqual(assertPackagedSpeechEngine({ resourcesDirectory, executablePath, enabled: true, projectRoot: root }), {
      enabled: true, target, files: staged.files, bytes: staged.bytes,
    })
  }
})

test('the packaged check names what is missing, mixed up or extra', (t) => {
  const root = createProject(t)
  const executablePath = path.join(temporaryDirectory(t), 'main.exe')
  fs.writeFileSync(executablePath, fakeNativeBinary('win32-x64'))
  const native = NATIVE_PACKAGES['win32-x64']
  function inspect(change) {
    const resourcesDirectory = temporaryDirectory(t)
    writePackagedSpeechEngine(resourcesDirectory, 'win32-x64', versionOf)
    change?.(path.join(resourcesDirectory, 'node_modules'))
    return assertPackagedSpeechEngine({ resourcesDirectory, executablePath, enabled: true, projectRoot: root })
  }
  assert.equal(inspect().target, 'win32-x64')
  for (const file of [`${native}/transcribe.dll`, `${native}/contract.json`, `${native}/vcruntime140_1.dll`, 'koffi/index.js', 'transcribe-cpp/dist/index.js']) {
    assert.throws(() => inspect((directory) => fs.rmSync(path.join(directory, file))), new RegExp(`缺 .*${path.basename(file).replace('.', '\\.')}`), file)
    assert.throws(() => inspect((directory) => fs.writeFileSync(path.join(directory, file), '')), /缺/, file)
  }
  assert.throws(() => inspect((directory) => fs.rmSync(path.join(directory, '@koromix/koffi-win32-x64/win32_x64/koffi.node'))), /koffi-win32-x64 的原生文件/)
  assert.throws(() => inspect((directory) => fs.writeFileSync(path.join(directory, native, 'ggml-vulkan.dll'), fakeNativeBinary('win32-x64'))), /显卡/)
  // One Mac packages both architectures, so the easiest mistake is the right files for the wrong one.
  assert.throws(() => inspect((directory) => fs.writeFileSync(path.join(directory, native, 'ggml.dll'), fakeNativeBinary('win32-arm64'))), /ggml\.dll 不是给 win32-x64 用的/)
  assert.throws(() => inspect((directory) => writeFiles(directory, { 'left-pad/package.json': '{}' })), /多了/)
  assert.throws(() => inspect((directory) => writeFiles(directory, { 'koffi/package.json': JSON.stringify({ version: '3.5.1' }) })), /3\.5\.1.*3\.3\.6/)
  fs.writeFileSync(executablePath, '#!/bin/sh\n')
  assert.throws(() => inspect(), /认不出/)
})

test('the classic package carries no recognizer', (t) => {
  const resourcesDirectory = temporaryDirectory(t)
  const check = () => assertPackagedSpeechEngine({ resourcesDirectory, executablePath: 'unused', enabled: false, projectRoot })
  assert.deepEqual(check(), { enabled: false, files: 0, bytes: 0 })
  writePackagedSpeechEngine(resourcesDirectory, 'win32-x64', versionOf)
  assert.throws(check, /经典界面/)
})

test('electron-builder stages the recognizer first thing after packing, for the 1.0 package only', (t) => {
  const appOutDir = temporaryDirectory(t)
  function runAfterPack(ui) {
    const environment = { ...process.env, ...(ui ? { XINGMANG_UI: ui } : {}) }
    for (const name of BUILD_MODE_ENVIRONMENT_NAMES) if (name !== 'XINGMANG_UI' || !ui) delete environment[name]
    // No such recognizer exists, so its refusal shows the hook reached the staging step without staging anything.
    return spawnSync(process.execPath, ['-e', `
      const config = require(${JSON.stringify(path.join(projectRoot, 'electron-builder.config.cjs'))})
      const { Arch } = require('builder-util')
      const packager = { getResourcesDir: (directory) => directory + '/resources' }
      config.afterPack({ electronPlatformName: 'darwin', appOutDir: ${JSON.stringify(appOutDir)}, arch: Arch.universal, packager })
        .then(() => process.stdout.write('packed'))
        .catch((error) => { process.stderr.write(String(error && error.message)); process.exit(3) })
    `], { cwd: projectRoot, encoding: 'utf8', env: environment })
  }
  // From 1.0.0 on there is no classic package left to check.
  if (resolvePackageUi({}) === 'classic') {
    const classic = runAfterPack(null)
    assert.equal(classic.stdout, 'packed', classic.stderr)
  }
  const next = runAfterPack('1.0')
  assert.equal(next.status, 3)
  assert.match(next.stderr, /语音识别库没有 darwin-universal 的版本/)
  assert.deepEqual(fs.readdirSync(appOutDir), [])
})

test('a universal Mac binary names both architectures and a damaged file names none', (t) => {
  const file = path.join(temporaryDirectory(t), 'binary')
  const universal = Buffer.alloc(256)
  universal.writeUInt32BE(0xcafebabe, 0)
  universal.writeUInt32BE(2, 4)
  universal.writeUInt32BE(0x01000007, 8)
  universal.writeUInt32BE(0x0100000c, 28)
  fs.writeFileSync(file, universal)
  assert.deepEqual(readBinaryTargets(file), ['darwin-x64', 'darwin-arm64'])
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(256), Buffer.from('MZ')]) {
    fs.writeFileSync(file, bytes)
    assert.deepEqual(readBinaryTargets(file), [])
  }
})

test('the packaged smoke accepts only the recognizer of the package itself, answering on the processor', () => {
  const { assertSpeechEngineReport } = require('../e2e/packaged-speech-engine/check.cjs')
  // The folder of the platform package is called cpu-vulkan even though the Vulkan backend is left out.
  const windows = { version: '0.6.0', modulesDirectory: 'C:\\t\\resources\\node_modules', platform: 'win32' }
  const engine = ['C:\\T\\resources\\node_modules\\@transcribe-cpp\\win32-x64-cpu-vulkan\\transcribe.dll', 'C:\\t\\resources\\node_modules\\@koromix\\koffi-win32-x64\\win32_x64\\koffi.node']
  const good = {
    version: { version: '0.6.0', commit: 'abc' },
    backends: [{ name: 'CPU', deviceType: 'cpu' }],
    libraries: [...engine, 'C:\\Windows\\System32\\VCRUNTIME140.dll'],
  }
  assert.deepEqual(assertSpeechEngineReport(good, windows), { engine, runtime: ['C:\\Windows\\System32\\VCRUNTIME140.dll'] })
  // Windows reports some loaded modules with the \\?\ prefix. It is the same file, so it still has to be inside the package.
  const prefixed = engine.map((file) => `\\\\?\\${file}`)
  assert.deepEqual(assertSpeechEngineReport({ ...good, libraries: prefixed }, windows).engine, prefixed)
  const share = { ...windows, modulesDirectory: '\\\\build\\t\\node_modules' }
  const shared = engine.map((file) => `\\\\?\\UNC\\build\\t\\node_modules${file.slice(file.indexOf('\\@'))}`)
  assert.deepEqual(assertSpeechEngineReport({ ...good, libraries: shared }, share).engine, shared)
  const mac = { version: '0.6.0', modulesDirectory: '/t/A.app/Contents/Resources/node_modules', platform: 'darwin' }
  const macEngine = ['@transcribe-cpp/darwin-arm64-metal/libtranscribe.dylib', '@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node'].map((file) => `${mac.modulesDirectory}/${file}`)
  assert.deepEqual(assertSpeechEngineReport({ ...good, libraries: macEngine }, mac).engine, macEngine)
  for (const [change, expected] of [
    [{ error: 'dlopen failed' }, /dlopen failed/],
    [{ version: { version: '0.5.0' } }, /0\.5\.0.*0\.6\.0/],
    [{ backends: [{ name: 'Metal', deviceType: 'gpu' }] }, /处理器后端/],
    [{ libraries: engine.slice(0, 1) }, /koffi/],
    [{ libraries: engine.slice(1) }, /语音识别库/],
    [{ libraries: undefined }, /语音识别库/],
    [{ libraries: [...engine, 'C:\\t\\resources\\node_modules-other\\ggml.dll'] }, /安装包以外/],
    [{ libraries: [...engine, '\\\\?\\C:\\elsewhere\\koffi.node'] }, /安装包以外/],
    [{ libraries: [...engine, '\\\\?\\C:\\t\\resources\\node_modules\\..\\ggml.dll'] }, /安装包以外/],
    [{ libraries: [...engine, `${windows.modulesDirectory}\\@transcribe-cpp\\win32-x64-cpu-vulkan\\ggml-vulkan.dll`] }, /显卡/],
  ]) assert.throws(() => assertSpeechEngineReport({ ...good, ...change }, windows), expected)
  assert.throws(() => assertSpeechEngineReport(null, windows), /版本/)
})
