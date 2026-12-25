const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  EXPECTED_LICENSE,
  MANIFEST_NAME,
  PORTED_PACKAGES,
  UPSTREAM_COMMIT,
  UPSTREAM_REPO,
  buildCodexhostSourceManifest,
  verifyCodexhostSource,
} = require('./verify-codexhost-source.cjs')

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

function scaffoldCleanCodexhostRoot() {
  const root = makeTempDir('xm-codexhost-')
  const base = path.join(root, 'vendor', 'codexhost')
  fs.mkdirSync(path.join(base, 'runtime'), { recursive: true })
  fs.writeFileSync(path.join(base, 'LICENSE'), 'GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n')
  fs.writeFileSync(path.join(base, 'COPYING.GPL-3.0'), 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n')
  fs.writeFileSync(path.join(base, '.npmrc'), 'omit=optional\n')
  fs.writeFileSync(path.join(base, '.gitignore'), 'node_modules/\n**/dist/\n')
  fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ name: '@xingmang/codexhost-vendor' }))
  fs.writeFileSync(path.join(base, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }))
  fs.writeFileSync(path.join(base, 'runtime', 'worker.ts'), 'export const worker = true\n')

  for (const pkgRel of PORTED_PACKAGES) {
    const pkgDir = path.join(base, ...pkgRel.split('/'))
    fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: pkgRel }))
    fs.writeFileSync(path.join(pkgDir, 'src', 'index.ts'), 'export const ok = true\n')
  }

  const manifest = buildCodexhostSourceManifest(base)
  fs.writeFileSync(path.join(base, MANIFEST_NAME), JSON.stringify(manifest, null, 2))
  return root
}

test('real repository passes vendor/codexhost SOURCE.json and isolation hygiene check', () => {
  const res = verifyCodexhostSource(repoRoot)
  assert.equal(res.ok, true)
  assert.equal(res.commit, UPSTREAM_COMMIT)
  assert.equal(res.license, EXPECTED_LICENSE)
  assert.deepEqual(res.portedPackages, PORTED_PACKAGES)
  assert.ok(res.fileCount > 20)
})

test('detects hash tampering, unlisted files, missing omit=optional, non-optional native SDK, and shell:true', () => {
  const dirHash = scaffoldCleanCodexhostRoot()
  fs.writeFileSync(path.join(dirHash, 'vendor', 'codexhost', 'runtime', 'worker.ts'), 'export const worker = false\n')
  assert.throws(() => verifyCodexhostSource(dirHash), /SHA-256 哈希不一致/)

  const dirExtra = scaffoldCleanCodexhostRoot()
  fs.writeFileSync(path.join(dirExtra, 'vendor', 'codexhost', 'runtime', 'rogue.ts'), 'export const rogue = 1\n')
  assert.throws(() => verifyCodexhostSource(dirExtra), /缺少未登记文件: runtime\/rogue\.ts/)

  const dirNpmrc = scaffoldCleanCodexhostRoot()
  fs.writeFileSync(path.join(dirNpmrc, 'vendor', 'codexhost', '.npmrc'), 'save-exact=true\n')
  const updatedManifest1 = buildCodexhostSourceManifest(path.join(dirNpmrc, 'vendor', 'codexhost'))
  fs.writeFileSync(path.join(dirNpmrc, 'vendor', 'codexhost', MANIFEST_NAME), JSON.stringify(updatedManifest1, null, 2))
  assert.throws(() => verifyCodexhostSource(dirNpmrc), /必须包含 omit=optional/)

  const dirNative = scaffoldCleanCodexhostRoot()
  fs.writeFileSync(
    path.join(dirNative, 'vendor', 'codexhost', 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/@anthropic-ai/claude-agent-sdk-win32-x64': {
          name: '@anthropic-ai/claude-agent-sdk-win32-x64',
          version: '0.3.273',
        },
      },
    }),
  )
  const updatedManifest2 = buildCodexhostSourceManifest(path.join(dirNative, 'vendor', 'codexhost'))
  fs.writeFileSync(path.join(dirNative, 'vendor', 'codexhost', MANIFEST_NAME), JSON.stringify(updatedManifest2, null, 2))
  assert.throws(() => verifyCodexhostSource(dirNative), /禁止将平台原生可选二进制/)

  const dirShell = scaffoldCleanCodexhostRoot()
  fs.writeFileSync(path.join(dirShell, 'vendor', 'codexhost', 'runtime', 'worker.ts'), 'const o = { shell: true }\n')
  const updatedManifest3 = buildCodexhostSourceManifest(path.join(dirShell, 'vendor', 'codexhost'))
  fs.writeFileSync(path.join(dirShell, 'vendor', 'codexhost', MANIFEST_NAME), JSON.stringify(updatedManifest3, null, 2))
  assert.throws(() => verifyCodexhostSource(dirShell), /禁止 shell:true/)

  const dirMeta = scaffoldCleanCodexhostRoot()
  const badMeta = JSON.parse(fs.readFileSync(path.join(dirMeta, 'vendor', 'codexhost', MANIFEST_NAME), 'utf8'))
  badMeta.upstream.repository = UPSTREAM_REPO + '-fork'
  fs.writeFileSync(path.join(dirMeta, 'vendor', 'codexhost', MANIFEST_NAME), JSON.stringify(badMeta, null, 2))
  assert.throws(() => verifyCodexhostSource(dirMeta), /upstream\.repository/)

  const dirMissingGpl = scaffoldCleanCodexhostRoot()
  fs.rmSync(path.join(dirMissingGpl, 'vendor', 'codexhost', 'COPYING.GPL-3.0'))
  const updatedManifest4 = buildCodexhostSourceManifest(path.join(dirMissingGpl, 'vendor', 'codexhost'))
  fs.writeFileSync(path.join(dirMissingGpl, 'vendor', 'codexhost', MANIFEST_NAME), JSON.stringify(updatedManifest4, null, 2))
  assert.throws(() => verifyCodexhostSource(dirMissingGpl), /缺少 COPYING\.GPL-3\.0/)

  const dirPreserveOrigin = scaffoldCleanCodexhostRoot()
  const basePreserve = path.join(dirPreserveOrigin, 'vendor', 'codexhost')
  const unchangedPkg = path.join(basePreserve, PORTED_PACKAGES[0], 'src', 'index.ts')
  const manifestBefore = JSON.parse(fs.readFileSync(path.join(basePreserve, MANIFEST_NAME), 'utf8'))
  manifestBefore.files[`${PORTED_PACKAGES[0]}/src/index.ts`].origin = 'upstream-unmodified'
  fs.writeFileSync(path.join(basePreserve, MANIFEST_NAME), JSON.stringify(manifestBefore, null, 2))
  const rebuiltPreserve = buildCodexhostSourceManifest(basePreserve)
  assert.equal(rebuiltPreserve.files[`${PORTED_PACKAGES[0]}/src/index.ts`].origin, 'upstream-unmodified')
  fs.writeFileSync(unchangedPkg, 'export const modified = true\n')
  const rebuiltModified = buildCodexhostSourceManifest(basePreserve, { existingManifest: rebuiltPreserve })
  assert.equal(rebuiltModified.files[`${PORTED_PACKAGES[0]}/src/index.ts`].origin, 'upstream-modified')
})
