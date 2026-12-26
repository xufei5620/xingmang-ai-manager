const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const asar = require('@electron/asar')
const {
  inspectPackagedPanelsDist,
  verifyPanelsDistDirectory,
} = require('./verify-panels-dist.cjs')

function temporaryDir(t, prefix = 'xingmang-panels-dist-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeCleanDist(root) {
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><html><script type="module" src="./assets/app.js"></script></html>\n')
  fs.writeFileSync(path.join(root, 'crash.html'), '<!doctype html><html><script type="module" src="./assets/crash.js"></script></html>\n')
  fs.writeFileSync(path.join(root, 'assets', 'app.js'), 'console.log("xingmangUi ready")\n')
  fs.writeFileSync(path.join(root, 'assets', 'crash.js'), 'console.log("recovery ready")\n')
  fs.writeFileSync(path.join(root, 'assets', 'app.css'), '.xm-app { color: #16243d; }\n')
}

test('verifyPanelsDistDirectory accepts clean host output and rejects preview/fixture leaks or source maps', (t) => {
  const root = temporaryDir(t)
  writeCleanDist(root)
  const summary = verifyPanelsDistDirectory(root)
  assert.equal(summary.fileCount, 5)

  const withMap = temporaryDir(t)
  writeCleanDist(withMap)
  fs.writeFileSync(path.join(withMap, 'assets', 'app.js.map'), '{}')
  assert.throws(() => verifyPanelsDistDirectory(withMap), /app\.js\.map/)

  const withFixtureText = temporaryDir(t)
  writeCleanDist(withFixtureText)
  fs.writeFileSync(path.join(withFixtureText, 'assets', 'app.js'), 'export const demo = "陶艺课预约"\n')
  assert.throws(() => verifyPanelsDistDirectory(withFixtureText), /陶艺课预约/)

  const withQuickStart = temporaryDir(t)
  writeCleanDist(withQuickStart)
  fs.writeFileSync(path.join(withQuickStart, 'assets', 'app.js'), 'export const prompt = "制作一个陶艺课预约网页，支持在线选择时间"\n')
  assert.doesNotThrow(() => verifyPanelsDistDirectory(withQuickStart))

  const withLegacyBridge = temporaryDir(t)
  writeCleanDist(withLegacyBridge)
  fs.writeFileSync(path.join(withLegacyBridge, 'assets', 'app.js'), 'window.xingmang.getSettings()\n')
  assert.throws(() => verifyPanelsDistDirectory(withLegacyBridge), /window\.xingmang/)

  const withPreviewPath = temporaryDir(t)
  writeCleanDist(withPreviewPath)
  fs.mkdirSync(path.join(withPreviewPath, 'fixtures'), { recursive: true })
  fs.writeFileSync(path.join(withPreviewPath, 'fixtures', 'data.js'), 'export const ok = 1\n')
  assert.throws(() => verifyPanelsDistDirectory(withPreviewPath), /fixtures\/data\.js/)
})

test('the recovery page must ship and must not share a script with the interface it replaces', (t) => {
  const missing = temporaryDir(t)
  writeCleanDist(missing)
  fs.rmSync(path.join(missing, 'crash.html'))
  assert.throws(() => verifyPanelsDistDirectory(missing), /缺少入口文件 crash\.html/)

  const shared = temporaryDir(t)
  writeCleanDist(shared)
  fs.writeFileSync(path.join(shared, 'crash.html'), '<!doctype html><html><script type="module" src="./assets/app.js"></script></html>\n')
  assert.throws(() => verifyPanelsDistDirectory(shared), /不能共用脚本：assets\/app\.js/)
})

test('inspectPackagedPanelsDist forbids dist-panels in classic packages and validates it in 1.0 packages', async (t) => {
  const root = temporaryDir(t)
  const classicDir = path.join(root, 'classic-src')
  fs.mkdirSync(classicDir, { recursive: true })
  fs.writeFileSync(path.join(classicDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }))
  const classicAsar = path.join(root, 'classic.asar')
  await asar.createPackage(classicDir, classicAsar)
  assert.deepEqual(inspectPackagedPanelsDist(classicAsar), { enabled: false, fileCount: 0, totalBytes: 0 })

  const leakedClassicDir = path.join(root, 'classic-leaked-src')
  fs.mkdirSync(leakedClassicDir, { recursive: true })
  fs.writeFileSync(path.join(leakedClassicDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }))
  writeCleanDist(path.join(leakedClassicDir, 'dist-panels'))
  const leakedAsar = path.join(root, 'leaked.asar')
  await asar.createPackage(leakedClassicDir, leakedAsar)
  assert.throws(() => inspectPackagedPanelsDist(leakedAsar), /默认经典安装包禁止打入 dist-panels/)

  const nextDir = path.join(root, 'next-src')
  fs.mkdirSync(nextDir, { recursive: true })
  fs.writeFileSync(path.join(nextDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0', xingmangUi: '1.0' }))
  writeCleanDist(path.join(nextDir, 'dist-panels'))
  const nextAsar = path.join(root, 'next.asar')
  await asar.createPackage(nextDir, nextAsar)
  assert.equal(inspectPackagedPanelsDist(nextAsar).enabled, true)
  assert.equal(inspectPackagedPanelsDist(nextAsar).fileCount, 5)

  const missingNextDir = path.join(root, 'missing-next-src')
  fs.mkdirSync(missingNextDir, { recursive: true })
  fs.writeFileSync(path.join(missingNextDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0', xingmangUi: '1.0' }))
  const missingNextAsar = path.join(root, 'missing-next.asar')
  await asar.createPackage(missingNextDir, missingNextAsar)
  assert.throws(() => inspectPackagedPanelsDist(missingNextAsar), /XINGMANG_UI=1\.0 安装包缺少 dist-panels/)
})
