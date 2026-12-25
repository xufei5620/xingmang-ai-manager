const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const {
  MANIFEST_FILENAME,
  WORKER_OUTPUT_NAME,
  assertCodexhostDependenciesReady,
  buildCodexhost,
  collectBundledPackagesFromMetafile,
} = require('./build-codexhost.cjs')

const tempDirs = []
function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-build-codexhost-'))
  tempDirs.push(dir)
  return dir
}

test.afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function seedCodexhostFixture(rootDir) {
  const codexhostDir = path.join(rootDir, 'vendor', 'codexhost')
  fs.mkdirSync(path.join(codexhostDir, 'runtime'), { recursive: true })
  fs.writeFileSync(path.join(codexhostDir, 'runtime', 'worker.ts'), 'export const ok = true\n')
  fs.writeFileSync(path.join(codexhostDir, 'tsconfig.runtime.json'), '{}\n')
  fs.writeFileSync(
    path.join(codexhostDir, 'SOURCE.json'),
    JSON.stringify({ upstream: { repository: 'https://github.com/BytePioneer-AI/codex-host', commit: '52fc58dc6618bbd53e3c15e3086efa5ac8466582', license: 'LGPL-3.0-only' } }),
  )
  const lockPackages = {}
  for (const [name, version, license] of [
    ['@anthropic-ai/claude-agent-sdk', '0.3.273', 'SEE LICENSE IN README.md'],
    ['diff', '8.0.2', 'BSD-3-Clause'],
    ['ws', '8.21.3', 'MIT'],
    ['zod', '4.6.7', 'MIT'],
    ['typescript', '6.0.3', 'Apache-2.0'],
  ]) {
    const pkgDir = path.join(codexhostDir, 'node_modules', ...name.split('/'))
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version, license }))
    lockPackages[`node_modules/${name}`] = { version }
  }
  fs.writeFileSync(path.join(codexhostDir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: lockPackages }))
  return codexhostDir
}

test('rejects root node_modules fallback and @anthropic-ai/claude-agent-sdk-* platform binaries in metafile', () => {
  const root = makeTempRoot()
  const codexhostDir = seedCodexhostFixture(root)
  const rootZod = path.join(root, 'node_modules', 'zod')
  fs.mkdirSync(rootZod, { recursive: true })
  fs.writeFileSync(path.join(rootZod, 'index.js'), '')

  assert.throws(
    () => collectBundledPackagesFromMetafile({ 'node_modules/zod/index.js': {} }, root, codexhostDir),
    /回退解析根目录 node_modules/,
  )
  assert.throws(
    () =>
      collectBundledPackagesFromMetafile(
        { 'vendor/codexhost/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/cli.exe': {} },
        root,
        codexhostDir,
      ),
    /禁止的原生二进制文件|禁止打入平台原生包/,
  )

  const sdkEntry = path.join(codexhostDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs')
  fs.writeFileSync(sdkEntry, '')
  const collected = collectBundledPackagesFromMetafile(
    {
      'vendor/codexhost/runtime/worker.ts': {},
      'vendor/codexhost/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs': {},
    },
    root,
    codexhostDir,
  )
  assert.deepEqual(collected.map((p) => `${p.name}@${p.version}`), ['@anthropic-ai/claude-agent-sdk@0.3.273'])
})

test('assertCodexhostDependenciesReady rejects platform SDK binary dirs and builds manifest with mock esbuild', async () => {
  const root = makeTempRoot()
  const codexhostDir = seedCodexhostFixture(root)
  assert.doesNotThrow(() => assertCodexhostDependenciesReady(codexhostDir))

  const nativeDir = path.join(codexhostDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-darwin-arm64')
  fs.mkdirSync(nativeDir, { recursive: true })
  assert.throws(() => assertCodexhostDependenciesReady(codexhostDir), /禁止安装或打包平台原生二进制包/)
  fs.rmSync(nativeDir, { recursive: true, force: true })

  let capturedOptions
  const fakeEsbuild = {
    async build(opts) {
      capturedOptions = opts
      fs.writeFileSync(opts.outfile, 'console.log("worker")\n', 'utf8')
      return {
        metafile: {
          inputs: {
            'vendor/codexhost/runtime/worker.ts': {},
            'vendor/codexhost/node_modules/zod/index.js': {},
          },
        },
      }
    },
  }
  const zodIdx = path.join(codexhostDir, 'node_modules', 'zod', 'index.js')
  fs.writeFileSync(zodIdx, '')

  const result = await buildCodexhost({
    projectRoot: root,
    skipCompile: true,
    esbuildModule: fakeEsbuild,
  })
  assert.equal(capturedOptions.define['import.meta.url'], '__xingmang_import_meta_url')
  assert.match(capturedOptions.banner.js, /pathToFileURL\(__filename\)\.href/)
  assert.equal(fs.existsSync(path.join(root, 'dist-codexhost', WORKER_OUTPUT_NAME)), true)
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dist-codexhost', MANIFEST_FILENAME), 'utf8'))
  assert.equal(manifest.workerSha256, result.workerSha256)
  assert.deepEqual(manifest.bundledPackages.map((p) => p.name), ['zod'])
})
