const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const { createRequire } = require('node:module')
const plist = createRequire(require.resolve('app-builder-lib'))('plist')
const {
  HOLDERS_SCRIPT_PATH,
  PRELOAD_PATH,
  RETRY_DELAYS_MS,
  createDmgbuildRetryExec,
  installDmgBusyRetry,
  isBusyDetachFailure,
  loadDmgBuilderUtil,
  parseHolderPrograms,
} = require('./macos-dmg-busy-retry.cjs')
const { runFreeMacBuild } = require('./run-macos-free-build.cjs')

const root = path.resolve(__dirname, '..')
const IMAGE_NAME = 'XingMang-AI-Manager-1.2.3-x64.dmg'
const VOLUME_NAME = '星芒AI管理工具 1.2.3'

// The end of what dmgbuild really printed (macos-intel, run 52007337833).
const BUSY_STDERR = [
  'Traceback (most recent call last):',
  '  File "python/lib/python3.14/site-packages/dmgbuild/core.py", line 853, in build_dmg',
  '    raise DMGError(callback, f"Unable to detach device cleanly: {output}")',
  'dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: couldn\'t eject "disk2" - Resource busy',
  '',
].join('\n')

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-dmg-retry-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function busyError(programs) {
  const holders = programs ? `XINGMANG_DMG_HOLDERS ${JSON.stringify({ programs })}\n` : ''
  return new Error(`dmgbuild process failed 1\nExit code:\n1\nOutput:\n${holders}${BUSY_STDERR}`)
}

/** Runs one scripted outcome per dmgbuild start and records everything around it. */
function harness(t, outcomes, overrides = {}) {
  const directory = overrides.directory || temporaryDirectory(t)
  const imagePath = path.join(directory, IMAGE_NAME)
  const calls = []
  const waits = []
  const lines = []
  const dmgbuild = path.join(directory, 'toolset', 'dmgbuild')
  const args = ['-s', path.join(directory, 'settings.json'), VOLUME_NAME, imagePath]
  const exec = createDmgbuildRetryExec(async (file, callArgs, options, logOutput) => {
    if (file === '/usr/bin/hdiutil' && callArgs[0] === 'info') {
      assert.deepEqual(callArgs, ['info', '-plist'])
      assert.equal(logOutput, false)
      return overrides.info()
    }
    calls.push({ file, args: callArgs, options, directory: fs.readdirSync(directory).sort() })
    if (path.basename(file) === 'hdiutil') return overrides.detach?.()
    return outcomes[calls.filter((call) => path.basename(call.file) !== 'hdiutil').length - 1]({ directory, imagePath })
  }, {
    fileExists: overrides.fileExists || (() => false),
    volumesRoot: overrides.volumesRoot,
    wait: async (milliseconds) => {
      waits.push(milliseconds)
      overrides.onWait?.(milliseconds)
    },
    writeLine: (line) => { lines.push(line) },
  })
  return { args, calls, directory, dmgbuild, exec, imagePath, lines, waits }
}

const busy = (programs) => () => { throw busyError(programs) }
const image = (content) => ({ imagePath }) => {
  fs.writeFileSync(imagePath, content)
  return 'done'
}

test('only a detach refused as busy counts as the failure worth another attempt', () => {
  assert.equal(isBusyDetachFailure(busyError()), true)
  assert.equal(isBusyDetachFailure(new Error(BUSY_STDERR.replace('eject', 'unmount'))), true)
  // hdiutil may say what it did manage before it refuses.
  assert.equal(isBusyDetachFailure(new Error(BUSY_STDERR.replace('hdiutil:', '"disk2" unmounted.\nhdiutil:'))), true)

  for (const message of [
    // dmgbuild and hdiutil failing at anything else.
    'dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: detach: timeout for DiskArbitration expired',
    'dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: detach failed - No such file or directory',
    'dmgbuild.core.DMGError: Unable to create disk image: {}\nhdiutil: create failed - Resource busy',
    'dmgbuild.core.DMGError: Unable to convert: {}\nhdiutil: convert failed - Resource busy',
    'dmgbuild.core.DMGError: Unable to attach disk image: {}\nhdiutil: attach failed - Resource busy',
    "subprocess.CalledProcessError: Command '['/usr/bin/ditto']' returned non-zero exit status 1.",
    'hdiutil: couldn\'t eject "disk2" - Resource busy',
    'codesign: errSecInternalComponent',
    '',
  ]) assert.equal(isBusyDetachFailure(new Error(message)), false, message)
  for (const value of [undefined, null, {}, 'text']) assert.equal(isBusyDetachFailure(value), false)
})

test('waits and rebuilds only the busy image, and says which programs held it', async (t) => {
  const run = harness(t, [busy(['mds_stores', 'XprotectService']), image('second')])
  const options = { env: { PATH: '/usr/bin' } }

  assert.equal(await run.exec(run.dmgbuild, run.args, options), 'done')

  assert.deepEqual(run.calls.map((call) => [call.file, call.args, call.options]), [
    [run.dmgbuild, run.args, options],
    [run.dmgbuild, run.args, options],
  ])
  assert.deepEqual(run.waits, [RETRY_DELAYS_MS[0]])
  assert.equal(fs.readFileSync(run.imagePath, 'utf8'), 'second')
  assert.deepEqual(run.lines, [
    `${IMAGE_NAME} 第 1 次弹出映像时被占用，占着它的程序：XprotectService、mds_stores`,
    `${IMAGE_NAME} 等 15 秒后只重打这一个映像，应用不重新签名`,
  ])
  // The log carries names only.
  assert.equal(run.lines.join('\n').includes(run.directory), false)
})

test('any other failure stops at once with its own error', async (t) => {
  const failure = new Error('dmgbuild.core.DMGError: Unable to convert: hdiutil: convert failed - No space left on device')
  const run = harness(t, [() => { throw failure }, image('never')])

  await assert.rejects(run.exec(run.dmgbuild, run.args, {}), (error) => error === failure)

  assert.equal(run.calls.length, 1)
  assert.deepEqual(run.waits, [])
  assert.deepEqual(run.lines, [])
})

test('a different failure during a later attempt is not retried either', async (t) => {
  const failure = new Error('dmgbuild.core.DMGError: Unable to attach disk image')
  const run = harness(t, [busy(), () => { throw failure }, image('never')])

  await assert.rejects(run.exec(run.dmgbuild, run.args, {}), (error) => error === failure)

  assert.equal(run.calls.length, 2)
})

test('an image still busy after two more attempts fails the build and leaves nothing behind', async (t) => {
  const last = busyError(['mds'])
  const run = harness(t, [
    busy(),
    busy(['fseventsd']),
    ({ imagePath }) => {
      fs.writeFileSync(imagePath, 'half written')
      throw last
    },
    image('never'),
  ])

  await assert.rejects(run.exec(run.dmgbuild, run.args, {}), (error) => error === last)

  assert.equal(run.calls.length, 3)
  assert.deepEqual(run.waits, [15_000, 30_000])
  assert.deepEqual(fs.readdirSync(run.directory), [])
  assert.match(run.lines[0], /第 1 次弹出映像时被占用，没查到占着它的程序$/)
  assert.match(run.lines.at(-2), /第 3 次弹出映像时被占用，占着它的程序：mds$/)
  assert.match(run.lines.at(-1), /重打 2 次还是被占用，这次构建停在这里$/)
})

test('a half-made image never survives into the next attempt, and nothing else is removed', async (t) => {
  const run = harness(t, [
    ({ directory, imagePath }) => {
      fs.writeFileSync(imagePath, 'half written')
      fs.writeFileSync(path.join(directory, `.tempk3v9_x1a${IMAGE_NAME}`), 'writable')
      throw busyError()
    },
    // An attempt that reports success without an image must not be saved by the
    // half-written one before it: dmg-builder then fails reading the image.
    () => 'done',
  ])
  const kept = [
    'XingMang-AI-Manager-1.2.3-arm64.dmg',
    'XingMang-AI-Manager-1.2.3-x64.zip',
    '.tempk3v9_x1aXingMang-AI-Manager-1.2.3-arm64.dmg',
    `${IMAGE_NAME}.blockmap`,
  ].sort()
  for (const name of kept) fs.writeFileSync(path.join(run.directory, name), 'other')

  await run.exec(run.dmgbuild, run.args, {})

  assert.deepEqual(run.calls[1].directory, kept)
  assert.equal(fs.existsSync(run.imagePath), false)
})

test('a leftover that cannot be removed ends the build instead of being built over', async (t) => {
  const run = harness(t, [
    ({ imagePath }) => {
      fs.mkdirSync(imagePath)
      throw busyError()
    },
    image('never'),
  ])

  await assert.rejects(run.exec(run.dmgbuild, run.args, {}), (error) => {
    assert.match(error.message, /打到一半的映像删不掉，不再重打/)
    assert.equal(isBusyDetachFailure(error.cause), true)
    return true
  })
  assert.equal(run.calls.length, 1)
  assert.deepEqual(run.waits, [])
})

function attachment(image, mount, disk = '/dev/disk2') {
  return { 'image-path': image, 'system-entities': [
    { 'dev-entry': disk }, { 'dev-entry': disk + 's1', 'mount-point': mount },
  ] }
}

test('a same-name volume appearing or changing during either wait is never detached', async t => {
  const volumesRoot = temporaryDirectory(t)
  const mountPoint = path.join(volumesRoot, VOLUME_NAME)
  for (const delay of RETRY_DELAYS_MS) {
    for (const change of ['appeared', 'device', 'image', 'mount', 'ambiguous', 'unreadable', 'replaced', 'unrelated']) {
      let mounted = false
      let changed = false
      let temporary
      const fail = ({ directory }) => {
        temporary = path.join(directory, '.temp12345678' + IMAGE_NAME)
        fs.writeFileSync(temporary, 'incomplete')
        mounted = change !== 'appeared'
        throw busyError()
      }
      const attempts = delay === RETRY_DELAYS_MS[0] ? [fail] : [busy(), fail]
      const run = harness(t, [...attempts, image('never')], {
        volumesRoot, fileExists: file => file === mountPoint && mounted,
        onWait: ms => {
          if (ms !== delay) return
          changed = mounted = true
          if (change === 'replaced') {
            fs.renameSync(temporary, temporary + '.old')
            fs.writeFileSync(temporary, 'another image')
          }
        },
        info: () => {
          const other = path.join(run.directory, '.temp87654321' + IMAGE_NAME)
          const own = attachment(temporary, mountPoint)
          const foreign = attachment(other, mountPoint)
          if (change === 'unrelated') return plist.build({ images: [foreign] })
          if (!changed) return plist.build({ images: [own] })
          if (change === 'unreadable') throw new Error('cannot read mounts')
          const images = change === 'device' ? [attachment(temporary, mountPoint, '/dev/disk22')]
            : change === 'image' ? [foreign] : change === 'ambiguous' ? [own, foreign]
              : change === 'mount' ? [attachment(temporary, mountPoint + ' 1')] : [own]
          return plist.build({ images })
        },
        detach: () => { mounted = false },
      })
      await assert.rejects(run.exec(run.dmgbuild, run.args, {}), isBusyDetachFailure, change)
      assert.equal(run.calls.filter(call => call.file === '/usr/bin/hdiutil').length, 0, change)
      assert.equal(run.calls.length, attempts.length, change)
    }
  }
})

for (const delay of RETRY_DELAYS_MS) {
  for (const phase of ['first lookup', 'automatic eject', 'forced eject', 'unchanged']) {
    test(`cleanup after the ${delay} ms wait checks the original image (${phase})`, async t => {
      const volumesRoot = temporaryDirectory(t)
      const mountPoint = path.join(volumesRoot, VOLUME_NAME)
      const failure = busyError()
      let mounted = false
      let temporary
      const fail = ({ directory }) => {
        temporary = path.join(directory, '.temp12345678' + IMAGE_NAME)
        fs.writeFileSync(temporary, 'first image')
        mounted = true
        throw failure
      }
      function replace() {
        fs.renameSync(temporary, temporary + '.old')
        fs.writeFileSync(temporary, 'other image')
      }
      const attempts = delay === RETRY_DELAYS_MS[0] ? [fail] : [busy(), fail]
      const run = harness(t, [...attempts, image('next')], {
        volumesRoot, fileExists: file => file === mountPoint && mounted,
        info: () => {
          if (phase === 'first lookup' && !fs.existsSync(temporary + '.old')) replace()
          return plist.build({ images: [attachment(temporary, mountPoint)] })
        },
        onWait: ms => {
          if (ms !== delay || phase === 'forced eject') return
          mounted = false
          if (phase === 'automatic eject') replace()
        },
        detach: () => {
          mounted = false
          if (phase === 'forced eject') replace()
        },
      })

      if (phase === 'unchanged') {
        assert.equal(await run.exec(run.dmgbuild, run.args, {}), 'done')
        assert.equal(fs.existsSync(temporary), false)
        assert.equal(fs.readFileSync(run.imagePath, 'utf8'), 'next')
      } else {
        await assert.rejects(run.exec(run.dmgbuild, run.args, {}), error => error === failure || error.cause === failure)
        assert.equal(fs.readFileSync(temporary, 'utf8'), 'other image')
        assert.equal(fs.readFileSync(temporary + '.old', 'utf8'), 'first image')
        assert.equal(fs.existsSync(run.imagePath), false)
      }
      assert.equal(run.calls.filter(call => call.file === run.dmgbuild).length, attempts.length + Number(phase === 'unchanged'))
      assert.equal(run.calls.filter(call => call.file === '/usr/bin/hdiutil').length, Number(phase === 'forced eject'))
    })
  }
}

test('multiple new temporary images stop cleanup even when nothing is mounted', async t => {
  const names = ['.temp12345678', '.temp87654321'].map(prefix => prefix + IMAGE_NAME)
  const failure = busyError()
  const run = harness(t, [({ directory }) => {
    for (const name of names) fs.writeFileSync(path.join(directory, name), name)
    throw failure
  }, image('never')])

  await assert.rejects(run.exec(run.dmgbuild, run.args, {}), error => error === failure || error.cause === failure)
  for (const name of names) assert.equal(fs.readFileSync(path.join(run.directory, name), 'utf8'), name)
  assert.equal(run.calls.length, 1)
  assert.deepEqual(run.waits, [])
})

test('a matching disk from a previous build is neither removed nor detached', async t => {
  const directory = temporaryDirectory(t)
  const volumesRoot = temporaryDirectory(t)
  const mountPoint = path.join(volumesRoot, VOLUME_NAME)
  const previous = path.join(directory, '.temp12345678' + IMAGE_NAME)
  fs.writeFileSync(previous, 'previous')
  let mounted = false
  const run = harness(t, [() => {
    mounted = true
    throw busyError()
  }, image('never')], {
    directory, volumesRoot, fileExists: file => mounted && file === mountPoint,
    info: () => plist.build({ images: [attachment(previous, mountPoint)] }),
  })
  await assert.rejects(run.exec(run.dmgbuild, run.args, {}), isBusyDetachFailure)
  assert.equal(run.calls.length, 1)
  assert.equal(fs.readFileSync(previous, 'utf8'), 'previous')
})

test('a volume left mounted by the failed attempt is released first, or there is no next attempt', async (t) => {
  const volumesRoot = temporaryDirectory(t)
  const mountPoint = path.join(volumesRoot, VOLUME_NAME)
  let mounted = false
  let temporary
  const overrides = {
    volumesRoot, fileExists: (file) => file === mountPoint && mounted,
    info: () => plist.build({ images: [attachment(temporary, mountPoint)] }),
  }
  const busyAndMounted = ({ directory }) => {
    temporary = path.join(directory, '.temp12345678' + IMAGE_NAME)
    fs.writeFileSync(temporary, 'writable')
    mounted = true
    throw busyError()
  }

  const released = harness(t, [busyAndMounted, image('second')], { ...overrides, detach: () => { mounted = false } })
  await released.exec(released.dmgbuild, released.args, {})
  assert.deepEqual(released.calls.map((call) => path.basename(call.file)), ['dmgbuild', 'hdiutil', 'dmgbuild'])
  assert.equal(released.calls[1].file, '/usr/bin/hdiutil')
  assert.deepEqual(released.calls[1].args, ['detach', '-force', '/dev/disk2'])
  assert.equal(fs.existsSync(temporary), false)

  const stuck = harness(t, [busyAndMounted, image('never')], {
    ...overrides,
    detach: () => { throw new Error('hdiutil: couldn\'t unmount "disk2" - Resource busy') },
  })
  await assert.rejects(stuck.exec(stuck.dmgbuild, stuck.args, {}), isBusyDetachFailure)
  assert.deepEqual(stuck.calls.map((call) => path.basename(call.file)), ['dmgbuild', 'hdiutil'])
  assert.match(stuck.lines.at(-1), /上一次的映像还挂着，不再重打$/)

  // Mounted before this build started: not ours to eject.
  assert.equal(mounted, true)
  const foreign = harness(t, [busy(), image('second')], { ...overrides, detach: () => assert.fail('must not detach') })
  await foreign.exec(foreign.dmgbuild, foreign.args, {})
  assert.deepEqual(foreign.calls.map((call) => path.basename(call.file)), ['dmgbuild', 'dmgbuild'])
})

test('every other command goes through untouched, however it ends', async (t) => {
  const seen = []
  const failure = busyError()
  const exec = createDmgbuildRetryExec((...args) => {
    seen.push(args)
    return Promise.reject(failure)
  }, { wait: async () => assert.fail('must not wait') })
  const imagePath = path.join(temporaryDirectory(t), IMAGE_NAME)
  const calls = [
    ['codesign', ['--sign', 'x', imagePath], { env: {} }, false],
    ['/usr/bin/hdiutil', ['detach', '-quiet', '/dev/disk2']],
    ['/toolset/dmgbuild', ['--help']],
    ['/toolset/dmgbuild', ['-s', '/settings.json', VOLUME_NAME, 'relative.dmg']],
    ['/toolset/dmgbuild', ['-s', '/settings.json', '../other', imagePath]],
    ['/toolset/dmgbuild', undefined],
  ]
  for (const call of calls) await assert.rejects(exec(...call), (error) => error === failure)
  assert.deepEqual(seen, [
    calls[0],
    ...calls.slice(1).map(([file, args]) => [file, args, undefined]),
  ])
})

test('only bare program names are taken from what the lookup reported', () => {
  const line = (programs) => `XINGMANG_DMG_HOLDERS ${JSON.stringify({ programs })}`
  assert.deepEqual(parseHolderPrograms([
    line(['mds_stores', 'XprotectService']),
    'noise',
    // Terminal colours wrap each line electron-builder prints.
    `\x1b[31m${line(['mds_stores', 'Finder Helper'])}\x1b[39m`,
  ].join('\n')), ['Finder Helper', 'XprotectService', 'mds_stores'])
  assert.deepEqual(parseHolderPrograms(line(['/Users/someone/tool', 'a\nb', '\x1b[2J', '', 7, 'x'.repeat(65)])), [])
  for (const text of ['XINGMANG_DMG_HOLDERS {broken}', 'XINGMANG_DMG_HOLDERS {"programs":"mds"}', '', undefined]) {
    assert.deepEqual(parseHolderPrograms(text), [])
  }
})

test('uses the interpreter dmgbuild ships with so the holders can be looked up, and the launcher otherwise', async (t) => {
  const python = (run) => path.join(run.directory, 'toolset', 'python', 'bin', 'python3')
  const run = harness(t, [image('first')], { fileExists: () => true })
  await run.exec(run.dmgbuild, run.args, { env: { PATH: '/usr/bin' }, cwd: '/somewhere' })
  assert.equal(run.calls[0].file, python(run))
  assert.deepEqual(run.calls[0].args, [HOLDERS_SCRIPT_PATH, ...run.args])
  assert.deepEqual(run.calls[0].options, {
    cwd: '/somewhere',
    env: { PATH: '/usr/bin', PYTHONPATH: path.join(run.directory, 'toolset', 'python', 'lib') },
  })
  assert.equal(fs.existsSync(HOLDERS_SCRIPT_PATH), true)

  const plain = harness(t, [image('first')], { fileExists: (file) => file !== python(plain) })
  await plain.exec(plain.dmgbuild, plain.args, {})
  assert.equal(plain.calls[0].file, plain.dmgbuild)
})

test('refuses to install over a builder-util it no longer recognizes', () => {
  assert.throws(() => installDmgBusyRetry({}), /打映像的重试接不上/)
  const builderUtil = { exec: async () => 'plain' }
  const original = builderUtil.exec
  const uninstall = installDmgBusyRetry(builderUtil)
  assert.notEqual(builderUtil.exec, original)
  uninstall()
  assert.equal(builderUtil.exec, original)
})

// Stands in for the electron-builder CLI: the installed dmg-builder really
// builds the image and builder-util really reports the failure; only the
// programs they would start are scripted, one outcome per dmgbuild start.
const FAKE_CLI = `
const childProcess = require('child_process')
const fs = require('fs')
const path = require('path')
const { createRequire } = require('module')
const load = createRequire(${JSON.stringify(path.join(root, 'package.json'))})
const outcomes = process.env.FAKE_OUTCOMES.split(',')
const outputDirectory = process.env.XINGMANG_OUTPUT_DIR
const imagePath = path.join(outputDirectory, ${JSON.stringify(IMAGE_NAME)})
// The two waits between attempts are real; do not sit through them here.
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = (run, delay, ...rest) => realSetTimeout(run, delay === 15000 || delay === 30000 ? 1 : delay, ...rest)
childProcess.execFile = (file, args, options, callback) => {
  const outcome = path.basename(file) === 'dmgbuild' ? outcomes.shift() : 'unexpected program ' + file
  console.log('STARTED ' + path.basename(file) + ' ' + outcome)
  if (outcome === 'ok') {
    fs.writeFileSync(args.at(-1), 'image')
    return void setImmediate(() => callback(null, '', ''))
  }
  if (outcome === 'busy') fs.writeFileSync(args.at(-1), 'half written')
  const stderr = outcome === 'busy' ? ${JSON.stringify(BUSY_STDERR)} : 'dmgbuild.core.DMGError: ' + outcome
  setImmediate(() => callback(Object.assign(new Error('Command failed: ' + file), { code: 1 }), '', stderr))
}
const settingsFile = path.join(path.dirname(outputDirectory), 'settings.json')
load('dmg-builder').customizeDmg({
  appPath: path.join(outputDirectory, 'mac', 'App.app'),
  artifactPath: imagePath,
  volumeName: ${JSON.stringify(VOLUME_NAME)},
  specification: { backgroundColor: '#ffffff', format: 'UDZO', contents: [] },
  licenseData: null,
  packager: {
    getResource: async () => null,
    getTempFile: async () => settingsFile,
    info: { getWorkspaceRoot: async () => path.dirname(outputDirectory) },
    packagerOptions: {},
  },
}).then(() => console.log('IMAGE ' + fs.readFileSync(imagePath, 'utf8')), (error) => {
  console.error(error.message)
  process.exitCode = 1
})
`

async function buildThroughRealDmgBuilder(t, outcomes) {
  const projectRoot = temporaryDirectory(t)
  const electronBuilderCliPath = path.join(projectRoot, 'fake-electron-builder.cjs')
  const dmgbuildPath = path.join(projectRoot, 'dmgbuild')
  fs.writeFileSync(electronBuilderCliPath, FAKE_CLI)
  fs.writeFileSync(dmgbuildPath, '')
  const builds = []
  const outputDirectory = path.join(projectRoot, 'release-free-1.2.3')
  const result = await runFreeMacBuild({
    projectRoot,
    platform: 'darwin',
    packageVersion: '1.2.3',
    skipChecks: true,
    electronBuilderCliPath,
    env: {
      ...process.env,
      CSC_NAME: 'XingMang Free Update Identity',
      XINGMANG_MAC_SIGNING_SHA256: 'AB'.repeat(32),
      CUSTOM_DMGBUILD_PATH: dmgbuildPath,
      FAKE_OUTCOMES: outcomes,
    },
    verifySigning: () => {},
    commandRunner: async (spec) => {
      const child = spawnSync(spec.executable, spec.argv, { cwd: spec.cwd, env: spec.env, encoding: 'utf8', timeout: 60_000 })
      builds.push(child)
      if (child.status !== 0) throw new Error(`${spec.label} 失败`)
    },
    prepareDualCandidate: () => {},
    renameArtifacts: async () => {},
    assertRenamedCandidate: () => {},
    compressDmgs: async () => {},
    verifyArtifacts: async () => ({ image: fs.readFileSync(path.join(outputDirectory, IMAGE_NAME), 'utf8') }),
  }).then((value) => ({ value }), (error) => ({ error }))
  assert.equal(builds.length, 1, 'electron-builder, and with it signing, must run once')
  return {
    ...result,
    outputDirectory,
    log: `${builds[0].stdout}${builds[0].stderr}`,
    started: [...builds[0].stdout.matchAll(/^STARTED (.*)$/gm)].map(([, line]) => line),
  }
}

test('the real build path recovers from a busy image without a second electron-builder run', async (t) => {
  const build = await buildThroughRealDmgBuilder(t, 'busy,ok')
  assert.equal(build.error, undefined, build.log)
  assert.deepEqual(build.started, ['dmgbuild busy', 'dmgbuild ok'])
  assert.equal(build.value.image, 'image')
  assert.match(build.log, /\[macOS DMG\] XingMang-AI-Manager-1\.2\.3-x64\.dmg 第 1 次弹出映像时被占用/)
})

test('the real build path still fails on anything else, and on an image that stays busy', async (t) => {
  const other = await buildThroughRealDmgBuilder(t, 'Unable to convert: No space left on device,ok')
  assert.match(other.error.message, /构建 macOS 免费分发包 失败；失败的构建输出已删除/)
  assert.deepEqual(other.started, ['dmgbuild Unable to convert: No space left on device'])
  assert.match(other.log, /Unable to convert: No space left on device/)

  const stuck = await buildThroughRealDmgBuilder(t, 'busy,busy,busy,ok')
  assert.match(stuck.error.message, /构建 macOS 免费分发包 失败；失败的构建输出已删除/)
  assert.deepEqual(stuck.started, ['dmgbuild busy', 'dmgbuild busy', 'dmgbuild busy'])
  assert.match(stuck.log, /重打 2 次还是被占用，这次构建停在这里/)
  assert.match(stuck.log, /couldn't eject "disk2" - Resource busy/)
  assert.equal(fs.existsSync(stuck.outputDirectory), false)
})

test('the preload wraps the builder-util that dmg-builder loads', () => {
  const plain = loadDmgBuilderUtil().exec
  const probe = `process.stdout.write(String(require(${JSON.stringify(require.resolve('./macos-dmg-busy-retry.cjs'))}).loadDmgBuilderUtil().exec))`
  const child = spawnSync(process.execPath, ['--require', PRELOAD_PATH, '-e', probe], { cwd: root, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.notEqual(child.stdout, String(plain))
  assert.match(child.stdout, /parseDmgbuildCall/)
})

function findPython() {
  for (const command of ['python3', 'python']) {
    const probe = spawnSync(command, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' })
    if (probe.status === 0 && probe.stdout.trim() === '3') return command
  }
  return null
}

// A dmgbuild with the shape of the bundled one (75c8a6c): main() parses the
// arguments and calls the build_dmg it imported, which tells its callback about
// every attach and detach, detaches by force and only then raises.
const FAKE_DMGBUILD_MAIN = `
import argparse
from .core import build_dmg

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("volume_name")
    parser.add_argument("filename")
    parser.add_argument("-s", "--settings")
    args = parser.parse_args()
    build_dmg(args.filename, args.volume_name, args.settings, defines={}, lookForHiDPI=True, detach_retries=5)

if __name__ == "__main__":
    main()
`
const FAKE_DMGBUILD_CORE = `
import json
import os

class DMGError(Exception):
    pass

def quiet_callback(info):
    pass

def build_dmg(filename, volume_name, settings_file=None, settings=None, defines=None, lookForHiDPI=True, detach_retries=12, callback=quiet_callback):
    print(json.dumps([filename, volume_name, settings_file, detach_retries]))
    mount_point = "/Volumes/" + volume_name
    callback({"type": "build::started"})
    callback({"type": "command::finished", "command": "hdiutil::attach", "ret": 0, "output": {"system-entities": [
        {"dev-entry": "/dev/disk2"}, {"dev-entry": "/dev/disk2s1", "mount-point": mount_point}]}})
    refusals = int(os.environ["FAKE_REFUSALS"])
    for attempt in range(detach_retries):
        busy = attempt < refusals
        output = 'hdiutil: couldn\\'t eject "disk2" - Resource busy' if busy else ""
        callback({"type": "command::start", "command": "hdiutil::detach"})
        callback({"type": "command::finished", "command": "hdiutil::detach", "ret": 1 if busy else 0, "output": output})
        if not busy:
            return
    raise DMGError("Unable to detach device cleanly: " + output)
`
// Loads the script the way the interpreter would, with the open-file listing
// answered from the fixture instead of from this computer.
const HOLDERS_HARNESS = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("holders", sys.argv[1])
holders = importlib.util.module_from_spec(spec)
spec.loader.exec_module(holders)
listings = json.loads(os.environ["FAKE_LISTINGS"])
def list_open_files():
    listing = listings.pop(0)
    if listing is None:
        raise RuntimeError("lookup failed")
    return listing
holders.list_open_files = list_open_files
sys.argv = [sys.argv[1]] + sys.argv[2:]
holders.main()
`

function runHolders(t, python, { refusals, listings }) {
  const library = temporaryDirectory(t)
  fs.mkdirSync(path.join(library, 'dmgbuild'))
  fs.writeFileSync(path.join(library, 'dmgbuild', '__init__.py'), '')
  fs.writeFileSync(path.join(library, 'dmgbuild', '__main__.py'), FAKE_DMGBUILD_MAIN)
  fs.writeFileSync(path.join(library, 'dmgbuild', 'core.py'), FAKE_DMGBUILD_CORE)
  return spawnSync(python, ['-c', HOLDERS_HARNESS, HOLDERS_SCRIPT_PATH, '-s', 'settings.json', 'App 1.2.3', '/out/App.dmg'], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: library, PYTHONIOENCODING: 'utf8', FAKE_REFUSALS: String(refusals), FAKE_LISTINGS: JSON.stringify(listings) },
  })
}

const python = findPython()
// Every hosted runner has Python 3; only a developer's own computer may not.
const pythonOptions = { skip: !python && !process.env.CI ? 'needs Python 3' : false }

test('names what holds the image at each refused detach, then leaves the outcome to dmgbuild', pythonOptions, (t) => {
  const listings = [
    ['p1', 'cmds_stores', 'f3', 'n/dev/rdisk2s1', 'p2', 'cXprotectService', 'f4', 'n/Volumes/App 1.2.3/App.app/Contents/x',
      'p3', 'cTerminal', 'f5', 'n/dev/disk21', 'f6', 'n/Volumes/App 1.2.3 other/file', 'f7', 'n/Users/someone/secret', 'p4', 'f8', 'n/dev/disk2'].join('\n'),
    'p9\ncmds\nf1\nn/dev/disk2\n',
    '', '', '',
  ]
  const failed = runHolders(t, python, { refusals: 5, listings })
  assert.equal(failed.status, 1)
  assert.deepEqual(JSON.parse(failed.stdout), ['/out/App.dmg', 'App 1.2.3', 'settings.json', 5])
  assert.equal(isBusyDetachFailure(new Error(failed.stderr)), true)
  assert.deepEqual(parseHolderPrograms(failed.stderr), ['XprotectService', 'mds', 'mds_stores'])
  const reported = failed.stderr.split(/\r?\n/).filter((line) => line.startsWith('XINGMANG_DMG_HOLDERS'))
  assert.equal(reported.length, 5)
  assert.doesNotMatch(reported.join('\n'), /Users|someone|Volumes|disk/)

  const recovered = runHolders(t, python, { refusals: 1, listings: [''] })
  assert.equal(recovered.status, 0, recovered.stderr)
  const clean = runHolders(t, python, { refusals: 0, listings: [] })
  assert.equal(clean.status, 0, clean.stderr)
  assert.equal(clean.stderr, '')
})

test('a lookup that fails changes nothing about the build and is not repeated', pythonOptions, (t) => {
  const recovered = runHolders(t, python, { refusals: 3, listings: [null, 'p9\ncmds\nf1\nn/dev/disk2\n', ''] })
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.equal(recovered.stderr, '')
})

test('recognizes a Chinese volume name in the form lsof prints outside UTF-8', pythonOptions, () => {
  const escaped = [...Buffer.from('星芒')].map((byte) => `\\x${byte.toString(16)}`).join('')
  const program = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("holders", sys.argv[1])',
    'holders = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(holders)',
    'print(json.dumps(holders.programs_holding(sys.argv[2], {"/dev/disk2"}, {"/Volumes/\\u661f\\u8292AI 1.2.3"})))',
  ].join('\n')
  const child = spawnSync(python, ['-c', program, HOLDERS_SCRIPT_PATH, `p1\ncmds\nf1\nn/Volumes/${escaped}AI 1.2.3/App.app\n`], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), ['mds'])
})
