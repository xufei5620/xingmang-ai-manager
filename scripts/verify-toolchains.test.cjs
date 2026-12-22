const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  parseAllYamlDocuments,
  runVerifyToolchains,
  verifyOrcaPatchesAndLock,
  verifyRootToolchain,
} = require('./verify-toolchains.cjs')
const { requiresCodeChecks } = require('./ci-change-scope.cjs')

const repoRoot = path.resolve(__dirname, '..')
const tempDirs = []

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

test.afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('real repository passes root and vendor/infinite-canvas toolchain checks', () => {
  const report = runVerifyToolchains(repoRoot, { requireOrca: false })
  assert.equal(report.root.nvmrc, '22')
  assert.equal(report.root.electronVersion, '45.7.0')
  assert.equal(report.infiniteCanvas.packageManager, 'pnpm@12.6.0')
  assert.equal(report.orca.status, 'pending-m0-12b')
})

test('rejects root package.json workspaces pointing at vendor/*', () => {
  const dir = makeTempDir('xm-tc-root-')
  fs.writeFileSync(path.join(dir, '.nvmrc'), '22\n')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ workspaces: ['tooling/legacy-renderer', 'vendor/*'] }))
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/electron': { version: '45.7.0' } } }))
  assert.throws(() => verifyRootToolchain(dir), /workspaces 严禁收编/)
})

test('parseAllYamlDocuments and verifyOrcaPatchesAndLock validate multi-document YAML lockfile and reject key drift', () => {
  const orcaDir = makeTempDir('xm-tc-orca-')
  const patch1 = 'config/patches/a.patch'
  const patch2 = 'config/patches/b.patch'
  fs.mkdirSync(path.join(orcaDir, 'config', 'patches'), { recursive: true })
  fs.writeFileSync(path.join(orcaDir, patch1), 'diff a\n')
  fs.writeFileSync(path.join(orcaDir, patch2), 'diff b\n')
  const hash1 = crypto.createHash('sha256').update('diff a\n').digest('hex')
  const hash2 = crypto.createHash('sha256').update('diff b\n').digest('hex')

  fs.writeFileSync(path.join(orcaDir, 'LICENSE'), 'MIT License\n')
  fs.writeFileSync(path.join(orcaDir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.18.0+sha512.fake' }))
  fs.writeFileSync(
    path.join(orcaDir, 'pnpm-workspace.yaml'),
    `patchedDependencies:\n  pkg-a@1.0.0: ${patch1}\n  pkg-b@2.0.0: ${patch2}\n`,
  )
  // 模拟真实 Orca 锁：第一段 lockfile 无 patchedDependencies，第二段含完整补丁映射与 hash
  fs.writeFileSync(
    path.join(orcaDir, 'pnpm-lock.yaml'),
    [
      '---',
      "lockfileVersion: '9.0'",
      'importers:',
      '  .: {}',
      '---',
      "lockfileVersion: '9.0'",
      'patchedDependencies:',
      '  pkg-a@1.0.0:',
      `    hash: ${hash1}`,
      `    path: ${patch1}`,
      '  pkg-b@2.0.0:',
      `    hash: ${hash2}`,
      `    path: ${patch2}`,
      '',
    ].join('\n'),
  )

  const docs = parseAllYamlDocuments(path.join(orcaDir, 'pnpm-lock.yaml'))
  assert.equal(docs.length, 2)

  const result = verifyOrcaPatchesAndLock(orcaDir, ['pkg-a@1.0.0', 'pkg-b@2.0.0'])
  assert.equal(result.patchCount, 2)
  assert.equal(result.lockDocumentCount, 2)

  // 反例 1：受审基线被等量替换为同名不同键，必须拒绝
  assert.throws(
    () => verifyOrcaPatchesAndLock(orcaDir, ['pkg-a@1.0.0', 'pkg-c@3.0.0']),
    /偏离受审基线/,
  )

  // 反例 2：补丁内容被改写 1 个字节，SHA-256 不匹配必须拒绝
  fs.writeFileSync(path.join(orcaDir, patch2), 'diff b!\n')
  assert.throws(
    () => verifyOrcaPatchesAndLock(orcaDir, ['pkg-a@1.0.0', 'pkg-b@2.0.0']),
    /SHA-256 与 pnpm-lock\.yaml 不匹配/,
  )
})

test('ci-change-scope requiresCodeChecks covers new 1.0 vendor, core, adapter, catalog and gate paths', () => {
  const v1Files = [
    'vendor/infinite-canvas/pnpm-lock.yaml',
    'xingmang/core/workbench-contract.ts',
    'electron/adapters/orca.ts',
    'bundled-catalog/model-capabilities.json',
    'scripts/verify-toolchains.cjs',
  ]
  for (const file of v1Files) {
    assert.equal(requiresCodeChecks([file]), true, `requiresCodeChecks([${file}]) 必须为 true`)
  }
})
