const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const {
  buildIsolatedNpmEnvironment,
  ensureCodexhostReady,
  resolveNpmCliPath,
} = require('./ensure-codexhost.cjs')
const {
  PORTED_PACKAGES,
  buildCodexhostSourceManifest,
  MANIFEST_NAME,
} = require('./verify-codexhost-source.cjs')

const tempDirs = []
function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-ensure-codexhost-'))
  tempDirs.push(dir)
  return dir
}

test.afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function seedValidCodexhostRepo(rootDir) {
  const base = path.join(rootDir, 'vendor', 'codexhost')
  fs.mkdirSync(path.join(base, 'runtime'), { recursive: true })
  fs.writeFileSync(path.join(base, 'LICENSE'), 'GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n')
  fs.writeFileSync(path.join(base, 'COPYING.GPL-3.0'), 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n')
  fs.writeFileSync(path.join(base, '.npmrc'), 'omit=optional\n')
  fs.writeFileSync(path.join(base, '.gitignore'), 'node_modules/\n**/dist/\n')
  fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ name: '@xingmang/codexhost-vendor' }))
  fs.writeFileSync(
    path.join(base, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/@anthropic-ai/claude-agent-sdk': { version: '0.3.273' },
        'node_modules/diff': { version: '8.0.2' },
        'node_modules/ws': { version: '8.21.3' },
        'node_modules/zod': { version: '4.6.7' },
        'node_modules/typescript': { version: '6.0.3' },
      },
    }),
  )
  fs.writeFileSync(path.join(base, 'runtime', 'worker.ts'), 'export const worker = true\n')
  for (const pkgRel of PORTED_PACKAGES) {
    const pkgDir = path.join(base, ...pkgRel.split('/'))
    fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: pkgRel }))
    fs.writeFileSync(path.join(pkgDir, 'src', 'index.ts'), 'export const ok = true\n')
  }
  const manifest = buildCodexhostSourceManifest(base)
  fs.writeFileSync(path.join(base, MANIFEST_NAME), JSON.stringify(manifest, null, 2))
  return base
}

test('runs npm ci with --omit=optional --ignore-scripts via absolute node + npm-cli.js when node_modules is missing, and skips install when ready', async () => {
  const root = makeTempRoot()
  const base = seedValidCodexhostRepo(root)
  const fakeNpmCli = path.join(root, 'fake-npm', 'npm-cli.js')
  fs.mkdirSync(path.dirname(fakeNpmCli), { recursive: true })
  fs.writeFileSync(fakeNpmCli, 'console.log("fake-npm")\n')

  const execCalls = []
  let buildCalls = 0
  const populateDeps = () => {
    for (const [name, version] of [
      ['@anthropic-ai/claude-agent-sdk', '0.3.273'],
      ['diff', '8.0.2'],
      ['ws', '8.21.3'],
      ['zod', '4.6.7'],
      ['typescript', '6.0.3'],
    ]) {
      const dir = path.join(base, 'node_modules', ...name.split('/'))
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }))
    }
  }

  const first = await ensureCodexhostReady({
    projectRoot: root,
    env: { npm_execpath: fakeNpmCli, NODE_OPTIONS: '--require=/evil.js', PATH: process.env.PATH || '' },
    execRunner: (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts })
      populateDeps()
    },
    buildRunner: async () => {
      buildCalls += 1
      return { workerPath: path.join(root, 'dist-codexhost', 'worker.cjs') }
    },
  })

  assert.equal(first.installed, true)
  assert.equal(buildCalls, 1)
  assert.equal(execCalls.length, 1)
  assert.equal(execCalls[0].cmd, process.execPath)
  assert.equal(execCalls[0].args[0], fakeNpmCli)
  assert.equal(execCalls[0].args.includes('--omit=optional'), true)
  assert.equal(execCalls[0].args.includes('--ignore-scripts'), true)
  assert.equal('NODE_OPTIONS' in execCalls[0].opts.env, false)

  const second = await ensureCodexhostReady({
    projectRoot: root,
    env: { npm_execpath: fakeNpmCli },
    execRunner: () => {
      throw new Error('should not run npm ci when deps are ready')
    },
    buildRunner: async () => {
      buildCalls += 1
      return { workerPath: path.join(root, 'dist-codexhost', 'worker.cjs') }
    },
  })
  assert.equal(second.installed, false)
  assert.equal(buildCalls, 2)
})

test('resolveNpmCliPath rejects .cmd shims and strips injection keys from env', () => {
  const root = makeTempRoot()
  const badShim = path.join(root, 'npm.cmd')
  fs.writeFileSync(badShim, '@echo off\n')
  const nodeBin = path.join(root, 'bin', 'node.exe')
  assert.throws(() => resolveNpmCliPath(nodeBin, { npm_execpath: badShim }), /找不到 npm-cli\.js/)

  const cleaned = buildIsolatedNpmEnvironment({
    NODE_OPTIONS: '--inspect',
    LD_PRELOAD: '/tmp/x.so',
    DYLD_INSERT_LIBRARIES: '/tmp/x.dylib',
    HOME: root,
  })
  assert.equal(cleaned.NODE_OPTIONS, undefined)
  assert.equal(cleaned.LD_PRELOAD, undefined)
  assert.equal(cleaned.DYLD_INSERT_LIBRARIES, undefined)
  assert.equal(cleaned.HOME, root)
  assert.equal(cleaned.npm_config_omit, 'optional')
  assert.equal(cleaned.npm_config_ignore_scripts, 'true')
})
