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
