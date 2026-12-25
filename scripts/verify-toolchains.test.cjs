const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  AUDITED_ORCA_PATCH_KEYS,
  REQUIRED_IC_IMPORTERS,
  parseAllYamlDocuments,
  runVerifyToolchains,
  verifyInfiniteCanvasToolchain,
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

test('real repository passes root, vendor/infinite-canvas, and vendor/orca toolchain checks', () => {
  const report = runVerifyToolchains(repoRoot, { requireOrca: true })
  assert.equal(report.root.nvmrc, '22')
  assert.equal(report.root.electronVersion, '45.7.0')
  assert.equal(report.infiniteCanvas.packageManager, 'pnpm@12.18.0')
  assert.equal(report.orca.status, 'verified')
  assert.equal(report.orca.patchCount, 32)
  assert.ok(report.orca.packageManager.startsWith('pnpm@12.18.0+'))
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

  // 反例 3：锁中缺少 SHA-256 校验值（对象缺失 hash / 空字符串 / 非法 hex），必须拒绝
  fs.writeFileSync(path.join(orcaDir, patch2), 'diff b\n')
  fs.writeFileSync(
    path.join(orcaDir, 'pnpm-lock.yaml'),
    [
      '---',
      "lockfileVersion: '9.0'",
      'patchedDependencies:',
      `  pkg-a@1.0.0: ${hash1}`,
      '  pkg-b@2.0.0:',
      `    path: ${patch2}`,
      '',
    ].join('\n'),
  )
  assert.throws(
    () => verifyOrcaPatchesAndLock(orcaDir, ['pkg-a@1.0.0', 'pkg-b@2.0.0']),
    /缺少合法 SHA-256 校验值/,
  )

  // 正例：pnpm v12 字符串哈希映射也应准确核验通过
  fs.writeFileSync(
    path.join(orcaDir, 'pnpm-lock.yaml'),
    [
      '---',
      "lockfileVersion: '9.0'",
      'patchedDependencies:',
      `  pkg-a@1.0.0: ${hash1}`,
      `  pkg-b@2.0.0: ${hash2}`,
      '',
    ].join('\n'),
  )
  assert.equal(verifyOrcaPatchesAndLock(orcaDir, ['pkg-a@1.0.0', 'pkg-b@2.0.0']).patchCount, 2)
})

test('verifyOrcaPatchesAndLock and runVerifyToolchains enforce audited 32-patch baseline by default', () => {
  assert.equal(AUDITED_ORCA_PATCH_KEYS.length, 32)
  const dir = makeTempDir('xm-tc-orca-default-')
  fs.writeFileSync(path.join(dir, '.nvmrc'), '22\n')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ workspaces: ['tooling/legacy-renderer'] }))
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/electron': { version: '45.7.0' } } }))
  const icDir = path.join(dir, 'vendor', 'infinite-canvas')
  fs.mkdirSync(icDir, { recursive: true })
  fs.writeFileSync(path.join(icDir, 'LICENSE'), 'MIT License\n')
  fs.writeFileSync(path.join(icDir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.18.0', scripts: { 'build:xm': 'node scripts/build-xm-ui.mjs' } }))
  fs.writeFileSync(path.join(icDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
  const importersYaml = REQUIRED_IC_IMPORTERS.map((imp) => `  '${imp}':\n    dependencies:\n      react: 19.0.0`).join('\n')
  fs.writeFileSync(path.join(icDir, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\nimporters:\n${importersYaml}\npackages:\n  react@19.0.0: {}\nsnapshots:\n  react@19.0.0: {}\n`)

  const orcaDir = path.join(dir, 'vendor', 'orca')
  fs.mkdirSync(path.join(orcaDir, 'config', 'patches'), { recursive: true })
  fs.writeFileSync(path.join(orcaDir, 'LICENSE'), 'MIT License\n')
  fs.writeFileSync(path.join(orcaDir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.18.0+sha512.fake' }))
  fs.writeFileSync(path.join(orcaDir, 'config', 'patches', 'a.patch'), 'diff a\n')
  const hashA = crypto.createHash('sha256').update('diff a\n').digest('hex')
  fs.writeFileSync(path.join(orcaDir, 'pnpm-workspace.yaml'), 'patchedDependencies:\n  pkg-a@1.0.0: config/patches/a.patch\n')
  fs.writeFileSync(path.join(orcaDir, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\npatchedDependencies:\n  pkg-a@1.0.0: ${hashA}\n`)

  // 直接运行 runVerifyToolchains 不传 custom expectedKeys，清单与 32 项受审基线不符必须拒绝
  assert.throws(
    () => runVerifyToolchains(dir, { requireOrca: true }),
    /偏离受审基线/,
  )
})

test('verifyInfiniteCanvasToolchain rejects lockfile missing application lock doc or required workspace importers', () => {
  const scaffoldIc = () => {
    const dir = makeTempDir('xm-tc-ic-')
    fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT License\n')
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.18.0', scripts: { 'build:xm': 'node scripts/build-xm-ui.mjs' } }))
    fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
    return dir
  }

  // 反例 1：仅剩第一段 pnpm packageManagerDependencies，无应用锁段
  const icOnlyPm = scaffoldIc()
  fs.writeFileSync(
    path.join(icOnlyPm, 'pnpm-lock.yaml'),
    "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    packageManagerDependencies:\n      pnpm:\n        version: 12.18.0\n",
  )
  assert.throws(() => verifyInfiniteCanvasToolchain(icOnlyPm), /应用锁文档/)

  // 反例 2：有应用锁段，但缺失关键工作区 importer (packages/workbench)
  const icMissingWb = scaffoldIc()
  const partialImporters = REQUIRED_IC_IMPORTERS
    .filter((imp) => imp !== 'packages/workbench')
    .map((imp) => `  '${imp}':\n    dependencies:\n      react: 19.0.0`)
    .join('\n')
  fs.writeFileSync(
    path.join(icMissingWb, 'pnpm-lock.yaml'),
    `---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    packageManagerDependencies:\n      pnpm:\n        version: 12.18.0\n---\nlockfileVersion: '9.0'\nimporters:\n${partialImporters}\npackages:\n  react@19.0.0: {}\nsnapshots:\n  react@19.0.0: {}\n`,
  )
  assert.throws(() => verifyInfiniteCanvasToolchain(icMissingWb), /packages\/workbench/)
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
