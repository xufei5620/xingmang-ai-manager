const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { verifyVendorLicenses } = require('./verify-vendor-licenses.cjs')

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

function scaffoldCleanRoot() {
  const dir = makeTempDir('xm-lic-')
  fs.writeFileSync(path.join(dir, 'LICENSE'), '星芒AI管理工具\nCopyright © 2026 星芒文化。保留所有权利。\n本软件是专有软件。\n')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'root-clean',
    workspaces: ['tooling/legacy-renderer'],
    dependencies: { yaml: '2.9.0' },
  }))
  fs.mkdirSync(path.join(dir, 'tooling', 'legacy-renderer'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'tooling', 'legacy-renderer', 'package.json'), JSON.stringify({
    name: 'legacy-clean',
    dependencies: { react: '18.3.1' },
  }))
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { yaml: '2.9.0' } },
      'node_modules/yaml': { version: '2.9.0' },
    },
  }))
  fs.mkdirSync(path.join(dir, 'vendor', 'demo'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'vendor', 'demo', 'LICENSE'), 'MIT License\n')
  fs.writeFileSync(path.join(dir, 'vendor', 'demo', 'package.json'), JSON.stringify({ dependencies: { react: '19.0.0' } }))
  fs.writeFileSync(path.join(dir, 'vendor', 'demo', 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages:\n  react@19.0.0: {}\n")
  return dir
}

test('real repository passes vendor license isolation and zero-forbidden-package check', () => {
  const res = verifyVendorLicenses(repoRoot)
  assert.equal(res.ok, true)
  assert.ok(res.vendors.includes('infinite-canvas'))
  assert.ok(res.vendors.includes('orca'))
  assert.ok(res.vendors.includes('codexhost'))
})

test('blocks LGPL heic-to in package.json, lockfile, or source import, and requires vendor MIT LICENSE', () => {
  const dir1 = scaffoldCleanRoot()
  fs.writeFileSync(path.join(dir1, 'vendor', 'demo', 'package.json'), JSON.stringify({ dependencies: { 'heic-to': '1.6.7' } }))
  assert.throws(() => verifyVendorLicenses(dir1), /命中禁止依赖/)

  const dir2 = scaffoldCleanRoot()
  fs.writeFileSync(path.join(dir2, 'vendor', 'demo', 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages:\n  heic-to@1.6.7: {}\n")
  assert.throws(() => verifyVendorLicenses(dir2), /命中禁止依赖/)

  const dir3 = scaffoldCleanRoot()
  fs.mkdirSync(path.join(dir3, 'vendor', 'demo', 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir3, 'vendor', 'demo', 'src', 'conv.ts'), "export async function f() { return import('heic-to/csp') }\n")
  assert.throws(() => verifyVendorLicenses(dir3), /源码导入禁止的包 heic-to\/csp/)

  const dir4 = scaffoldCleanRoot()
  fs.rmSync(path.join(dir4, 'vendor', 'demo', 'LICENSE'))
  assert.throws(() => verifyVendorLicenses(dir4), /缺少上游 LICENSE 文件/)
})

test('blocks LGPL heic-to declared directly in root package.json, root workspace, or transitively in package-lock.json', () => {
  // 1. 根 package.json 直接声明
  const dirRootPkg = scaffoldCleanRoot()
  fs.writeFileSync(path.join(dirRootPkg, 'package.json'), JSON.stringify({
    name: 'root-bad',
    workspaces: ['tooling/legacy-renderer'],
    dependencies: { 'heic-to': '^1.0.0' },
  }))
  assert.throws(() => verifyVendorLicenses(dirRootPkg), /package\.json.*命中禁止依赖/)

  // 2. 根 package.json 干净，但 package-lock.json 含传递依赖
  const dirLockTransitive = scaffoldCleanRoot()
  fs.writeFileSync(path.join(dirLockTransitive, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { somepkg: '1.0.0' } },
      'node_modules/somepkg': { dependencies: { 'heic-to': '^1.0.0' } },
      'node_modules/somepkg/node_modules/heic-to': { version: '1.2.3' },
    },
  }))
  assert.throws(() => verifyVendorLicenses(dirLockTransitive), /package-lock\.json.*命中禁止依赖/)

  // 3. 根工作区 (tooling/legacy-renderer/package.json) 声明
  const dirWorkspacePkg = scaffoldCleanRoot()
  fs.writeFileSync(path.join(dirWorkspacePkg, 'tooling', 'legacy-renderer', 'package.json'), JSON.stringify({
    name: 'legacy-bad',
    dependencies: { 'heic-to': '1.0.0' },
  }))
  assert.throws(() => verifyVendorLicenses(dirWorkspacePkg), /legacy-renderer\/package\.json.*命中禁止依赖/)
})

test('allows LGPL-3.0 only for isolated vendor/codexhost and blocks proprietary imports or tampering', () => {
  const lgplHeader = 'GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n'

  const dirClean = scaffoldCleanRoot()
  fs.mkdirSync(path.join(dirClean, 'vendor', 'codexhost'), { recursive: true })
  fs.writeFileSync(path.join(dirClean, 'vendor', 'codexhost', 'LICENSE'), lgplHeader)
  fs.writeFileSync(path.join(dirClean, 'vendor', 'codexhost', 'package.json'), JSON.stringify({ name: 'codexhost-vendor' }))
  fs.writeFileSync(path.join(dirClean, 'vendor', 'codexhost', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }))
  assert.equal(verifyVendorLicenses(dirClean).vendors.includes('codexhost'), true)

  const dirWrongLic = scaffoldCleanRoot()
  fs.mkdirSync(path.join(dirWrongLic, 'vendor', 'codexhost'), { recursive: true })
  fs.writeFileSync(path.join(dirWrongLic, 'vendor', 'codexhost', 'LICENSE'), 'MIT License\n')
  assert.throws(() => verifyVendorLicenses(dirWrongLic), /vendor\/codexhost\/LICENSE 非预期的独立 LGPL-3\.0 协议/)

  const dirNonCodexhostLgpl = scaffoldCleanRoot()
  fs.writeFileSync(path.join(dirNonCodexhostLgpl, 'vendor', 'demo', 'LICENSE'), lgplHeader)
  assert.throws(() => verifyVendorLicenses(dirNonCodexhostLgpl), /vendor\/demo\/LICENSE 非预期的上游 MIT 协议/)

  for (const [subDir, importLine] of [
    ['electron', "import { worker } from '../vendor/codexhost/runtime/worker'\n"],
    ['src', "import { HarnessAdapter } from '@codexhost/harness-adapter'\n"],
    ['xingmang/core', "const mod = require('../../vendor/codexhost/runtime/protocol.js')\n"],
  ]) {
    const dirImport = scaffoldCleanRoot()
    fs.mkdirSync(path.join(dirImport, subDir), { recursive: true })
    fs.writeFileSync(path.join(dirImport, subDir, 'leak.ts'), importLine)
    assert.throws(() => verifyVendorLicenses(dirImport), /禁止直接导入 LGPL 隔离区/)
  }

  const dirBadLock = scaffoldCleanRoot()
  fs.mkdirSync(path.join(dirBadLock, 'vendor', 'codexhost'), { recursive: true })
  fs.writeFileSync(path.join(dirBadLock, 'vendor', 'codexhost', 'LICENSE'), lgplHeader)
  fs.writeFileSync(
    path.join(dirBadLock, 'vendor', 'codexhost', 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: { 'node_modules/heic-to': { version: '1.6.7' } },
    }),
  )
  assert.throws(() => verifyVendorLicenses(dirBadLock), /vendor\/codexhost\/package-lock\.json.*命中禁止依赖/)
})
