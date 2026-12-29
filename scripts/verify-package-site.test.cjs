const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const asar = require('@electron/asar')
const YAML = require('yaml')
const { PackageSiteError, assertPackageSite } = require('./verify-package-site.cjs')

const XM_URL = 'https://updatesnew.shenfengwl.fun/xingmang-manager/'
const API_URL = 'https://updatesnew.shenfengwl.fun/xingmang-manager-api/'

function updateConfig(url, extra = {}) {
  return YAML.stringify({ provider: 'generic', url, updaterCacheDirName: 'xingmang-ai-manager-updater', ...extra })
}

function packageJson(fields = {}) {
  return JSON.stringify({ name: 'xingmang-ai-manager', version: '0.2.26', main: 'dist-electron/main.js', ...fields })
}

test('each set passes only with its own feed and its own marker', () => {
  assert.deepEqual(
    assertPackageSite({ site: 'xm', version: '0.2.26', updateConfigText: updateConfig(XM_URL), packageJsonText: packageJson() }),
    { label: '星芒站', updateUrl: XM_URL },
  )
  assert.deepEqual(
    assertPackageSite({ site: 'api', version: '0.2.26', updateConfigText: updateConfig(API_URL), packageJsonText: packageJson({ xingmangPackageSite: 'api' }) }),
    { label: '历史站', updateUrl: API_URL },
  )
})

test('a history-site leg that built the xm set again is refused', () => {
  // 出包那一步没带上 XINGMANG_PACKAGE_SITE：更新地址和标记都是星芒站的。
  assert.throws(
    () => assertPackageSite({ site: 'api', version: '0.2.26', updateConfigText: updateConfig(XM_URL), packageJsonText: packageJson() }),
    (error) => error instanceof PackageSiteError && /应该是历史站的/.test(error.message) && /XINGMANG_PACKAGE_SITE/.test(error.message),
  )
  // 更新地址对了、标记没写：客户装上照样默认星芒账号。
  assert.throws(
    () => assertPackageSite({ site: 'api', version: '0.2.26', updateConfigText: updateConfig(API_URL), packageJsonText: packageJson() }),
    /没写历史站的标记/,
  )
  assert.throws(
    () => assertPackageSite({ site: 'api', version: '0.2.26', updateConfigText: updateConfig(API_URL), packageJsonText: packageJson({ xingmangPackageSite: 'API' }) }),
    /没写历史站的标记/,
  )
})

test('an xm leg carrying anything of the history site is refused', () => {
  assert.throws(
    () => assertPackageSite({ site: 'xm', version: '0.2.26', updateConfigText: updateConfig(API_URL), packageJsonText: packageJson() }),
    /应该是星芒站的/,
  )
  // 星芒站那套跟加开关以前的包一样，一个字都不写，写了 xm 也不行。
  assert.throws(
    () => assertPackageSite({ site: 'xm', version: '0.2.26', updateConfigText: updateConfig(XM_URL), packageJsonText: packageJson({ xingmangPackageSite: 'xm' }) }),
    /不该有 xingmangPackageSite/,
  )
})

test('anything unreadable or off-version is refused instead of passed', () => {
  const ok = { site: 'xm', version: '0.2.26', updateConfigText: updateConfig(XM_URL), packageJsonText: packageJson() }
  assert.throws(() => assertPackageSite({ ...ok, site: 'API' }), /不认识的站/)
  assert.throws(() => assertPackageSite({ ...ok, packageJsonText: packageJson({ version: '0.2.25' }) }), /版本是 "0\.2\.25"/)
  assert.throws(() => assertPackageSite({ ...ok, packageJsonText: '<html>' }), /package\.json 读不懂/)
  assert.throws(() => assertPackageSite({ ...ok, updateConfigText: 'provider: generic\nprovider: github\n' }), /app-update\.yml 读不懂/)
  assert.throws(() => assertPackageSite({ ...ok, updateConfigText: updateConfig(XM_URL, { provider: 'github' }) }), /不是 generic/)
  assert.throws(() => assertPackageSite({ ...ok, updateConfigText: updateConfig('http://updatesnew.shenfengwl.fun/xingmang-manager/') }), /更新地址读不懂/)
  assert.throws(() => assertPackageSite({ ...ok, updateConfigText: '- a\n- b\n' }), /顶层不是对象/)
})

// 真打一个 app.asar、真跑脚本：出包作业里就是这么调的。
async function packagedResources(t, { url, fields }) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-package-site-'))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const app = path.join(workspace, 'app')
  const resources = path.join(workspace, 'resources')
  fs.mkdirSync(app)
  fs.mkdirSync(resources)
  fs.writeFileSync(path.join(app, 'package.json'), packageJson(fields))
  fs.writeFileSync(path.join(app, 'main.js'), '')
  await asar.createPackage(app, path.join(resources, 'app.asar'))
  fs.writeFileSync(path.join(resources, 'app-update.yml'), updateConfig(url))
  return resources
}

function runScript(args) {
  return spawnSync(process.execPath, [path.join(__dirname, 'verify-package-site.cjs'), ...args], { encoding: 'utf8' })
}

test('the Developer ID channel requires the dedicated xm feed and cannot weaken the regular checks', async t => {
  const dedicated = await packagedResources(t, { url: XM_URL + 'developer-id/' })
  const args = ['--site', 'xm', '--version', '0.2.26', '--resources', dedicated]
  const result = runScript([...args, '--channel', 'developer-id'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(runScript(args).status, 1)
  const privateUrl = await packagedResources(t, { url: 'https://example.org/private-diagnostic/' })
  const failed = runScript([...args.slice(0, -1), privateUrl, '--channel', 'developer-id'])
  assert.equal(failed.status, 1)
  assert.doesNotMatch(failed.stderr, /private-diagnostic/)
  const regular = { site: 'xm', version: '0.2.26', updateConfigText: updateConfig(XM_URL), packageJsonText: packageJson() }
  assert.throws(() => assertPackageSite({ ...regular, channel: 'developer-id' }), PackageSiteError)
  assert.throws(() => assertPackageSite({ ...regular, channel: 'typo' }), PackageSiteError)
  assert.throws(() => assertPackageSite({
    ...regular, channel: 'developer-id', site: 'api', updateConfigText: updateConfig(API_URL),
    packageJsonText: packageJson({ xingmangPackageSite: 'api' }),
  }), PackageSiteError)
})

test('the command reads the packaged feed and the package.json inside app.asar', async (t) => {
  const history = await packagedResources(t, { url: API_URL, fields: { xingmangPackageSite: 'api' } })
  const passed = runScript(['--site', 'api', '--version', '0.2.26', '--resources', history])
  assert.equal(passed.status, 0, passed.stderr)
  assert.match(passed.stdout, /确认是历史站那套包：更新地址 https:\/\/updatesnew\.shenfengwl\.fun\/xingmang-manager-api\//)

  const wrong = runScript(['--site', 'xm', '--version', '0.2.26', '--resources', history])
  assert.equal(wrong.status, 1)
  assert.match(wrong.stderr, /^::error::这套包应该是星芒站的/m)

  const missing = runScript(['--site', 'xm', '--version', '0.2.26', '--resources', path.join(history, 'nowhere')])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /^::error::在 .+ 里读不到 app-update\.yml 或 app\.asar 里的 package\.json/m)

  const usage = runScript(['--site', 'api', '--version', '0.2.26'])
  assert.equal(usage.status, 1)
  assert.match(usage.stderr, /用法：verify-package-site\.cjs/)
})
