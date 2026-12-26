// 像客户那样装、打开、关掉、再打开，可选再走一遍「升上来 → 退回旧版 → 再升上来」。只在一次性的 CI 机器上跑。
//
//   node e2e/installed-app-smoke.mjs --installer <Setup.exe|dmg> --version <版本号> --expected-ui 1.0 \
//     [--old-installer <Setup.exe|dmg> --old-version 0.2.27] [--require login,chat --tools <目录>] [--out output/installed-app]
//
// This starts the shipped executable exactly as it is installed: no switches, no
// environment, the real data directory. It therefore cannot click anything
// (installed-app-walk.mjs does that against the same app.asar) and judges by
// what the application writes: runtime.jsonl, its data directory, and whether
// the process stays up. ci-block-production-hosts.cjs has to run first.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { applyCustomerSettings, findLostSettings } = require('../scripts/upgrade-smoke-support.cjs')
const { findChangedWork, hasLoadedPage, parseExpectedUi, parseOptions, parseRequiredSteps, readPackagedVersion, readSelectedUi, writeOldVersionWork } = require('../scripts/installed-app-support.cjs')

const productName = '星芒AI管理工具'
const packageName = 'xingmang-ai-manager'
const readyBudgetMs = 120_000
const stayAliveMs = 5_000

const options = parseOptions(process.argv.slice(2), ['--installer', '--version', '--expected-ui', '--old-installer', '--old-version', '--require', '--tools', '--out'])
for (const name of ['--installer', '--version']) if (!options[name]) throw new Error(`缺 ${name}`)
if (Boolean(options['--old-installer']) !== Boolean(options['--old-version'])) throw new Error('--old-installer 和 --old-version 要一起给')
const expectedUi = parseExpectedUi(options['--expected-ui'] ?? '1.0')
const requiredSteps = parseRequiredSteps(options['--require'])
const out = path.resolve(options['--out'] ?? 'output/installed-app')

function report(message) {
  process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${message}\n`)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function run(executable, args, { allowFailure = false, timeoutMs = 60_000, ...rest } = {}) {
  const result = spawnSync(executable, args, { encoding: 'utf8', shell: false, windowsHide: true, timeout: timeoutMs, ...rest })
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(`${path.basename(executable)} 没成功（退出码 ${result.status}）：${result.error?.message || String(result.stderr || '').trim()}`)
  }
  return result
}

async function waitFor(label, budgetMs, probe) {
  const deadline = Date.now() + budgetMs
  while (!await probe()) {
    if (Date.now() > deadline) throw new Error(`${label}（等了 ${budgetMs / 1000} 秒）`)
    await delay(500)
  }
}

function systemTool(...segments) {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...segments)
}

function windowsPlatform() {
  const directory = path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', packageName)
  const executable = path.join(directory, `${productName}.exe`)
  return {
    resources: path.join(directory, 'resources'),
    userData: path.join(process.env.APPDATA, packageName),
    installed: () => fs.existsSync(executable),
    install(installer) { run(installer, ['/S'], { timeoutMs: 15 * 60_000 }) },
    launch() { spawn(executable, [], { detached: true, stdio: 'ignore' }).unref() },
    alive() {
      // tasklist prints in the console code page; only the ASCII PID column is read.
      return /^"[^"\r\n]*","\d+"/m.test(run(systemTool('tasklist.exe'), ['/FI', `IMAGENAME eq ${productName}.exe`, '/FO', 'CSV', '/NH']).stdout)
    },
    kill() { run(systemTool('taskkill.exe'), ['/F', '/T', '/IM', `${productName}.exe`], { allowFailure: true }) },
    screenshot(file) {
      const script = 'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $i.Save($env:XINGMANG_SMOKE_SCREENSHOT)'
      run(systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, XINGMANG_SMOKE_SCREENSHOT: file } })
    },
    async uninstall() {
      const name = fs.readdirSync(directory).find((entry) => /^Uninstall .*\.exe$/.test(entry))
      assert.ok(name, '装好的目录里没有卸载程序')
      // The uninstaller copies itself to a temporary folder and returns at once.
      run(path.join(directory, name), ['/S'], { timeoutMs: 5 * 60_000 })
      await waitFor('卸载以后程序文件还在', 120_000, () => !fs.existsSync(executable))
    },
  }
}

function macPlatform() {
  const application = path.join('/Applications', `${productName}.app`)
  return {
    resources: path.join(application, 'Contents', 'Resources'),
    userData: path.join(os.homedir(), 'Library', 'Application Support', packageName),
    installed: () => fs.existsSync(application),
    install(installer) {
      const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-installed-dmg-'))
      run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, installer], { timeoutMs: 5 * 60_000 })
      try {
        const bundles = fs.readdirSync(mount).filter((name) => name.endsWith('.app'))
        assert.equal(bundles.length, 1, '磁盘映像里应当正好有一个 .app')
        // Dragging onto an existing copy replaces it; ditto alone would merge the two.
        fs.rmSync(application, { recursive: true, force: true })
        run('/usr/bin/ditto', [path.join(mount, bundles[0]), application], { timeoutMs: 10 * 60_000 })
      } finally {
        run('/usr/bin/hdiutil', ['detach', mount, '-force'], { allowFailure: true })
      }
      // The Safe Storage key admits only the build that created it. Another
      // build waits on a password prompt nobody on a runner answers, so the
      // key goes and the new build makes its own. The saved sign-in is thus
      // not covered across versions on macOS.
      run('/usr/bin/security', ['delete-generic-password', '-s', `${packageName} Safe Storage`], { allowFailure: true })
    },
    launch() { run('/usr/bin/open', [application]) },
    alive: () => run('/usr/bin/pgrep', ['-f', `${application}/Contents/MacOS/`], { allowFailure: true }).status === 0,
    kill() { run('/usr/bin/pkill', ['-9', '-f', `${application}/Contents/`], { allowFailure: true }) },
    screenshot(file) { run('/usr/sbin/screencapture', ['-x', file]) },
    async uninstall() { fs.rmSync(application, { recursive: true, force: true }) },
  }
}

const platforms = { win32: windowsPlatform, darwin: macPlatform }

async function start(platform, label, { version, ui }) {
  assert.equal(readPackagedVersion(path.join(platform.resources, 'app.asar')), version, `${label}：装着的版本不对`)
  const logPath = path.join(platform.userData, 'logs', 'runtime.jsonl')
  const offset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0
  // Only this start's lines count. A log that shrank was rotated, so all of it is new.
  function readLog() {
    if (!fs.existsSync(logPath)) return ''
    const content = fs.readFileSync(logPath)
    return content.subarray(content.length >= offset ? offset : 0).toString('utf8')
  }
  report(`${label}：打开 ${version}`)
  platform.launch()
  try {
    await waitFor(`${label}：界面没打开`, readyBudgetMs, () => hasLoadedPage(readLog()))
    for (const until = Date.now() + stayAliveMs; Date.now() < until; await delay(500)) assert.ok(platform.alive(), `${label}：打开以后又自己退了`)
    if (ui) assert.equal(readSelectedUi(readLog()), ui, `${label}：打开的不是该开的那套界面`)
  } finally {
    // A picture is evidence for a person, never the verdict.
    try {
      platform.screenshot(path.join(out, `${label}.png`))
    } catch (error) {
      report(`没截到图：${error.message}`)
    }
    platform.kill()
    await waitFor(`${label}：关不掉`, 60_000, () => !platform.alive())
  }
  report(`${label}：通过`)
}

async function roundTrip(platform, next) {
  const old = { version: options['--old-version'], ui: null }
  const settingsPath = path.join(platform.userData, 'settings.json')
  platform.install(path.resolve(options['--old-installer']))
  await start(platform, '1-旧版本', old)
  const settings = applyCustomerSettings(fs.readFileSync(settingsPath, 'utf8'))
  fs.writeFileSync(settingsPath, settings)
  writeOldVersionWork(platform.userData)
  function assertKept(label) {
    assert.deepEqual(findLostSettings(settings, fs.readFileSync(settingsPath, 'utf8')), [], `${label}：设置没留住`)
    assert.deepEqual(findChangedWork(platform.userData), [], `${label}：没做完的作品被动过`)
  }
  for (const [label, installer, expected] of [
    ['2-升上来', options['--installer'], next],
    ['3-退回旧版本', options['--old-installer'], old],
    ['4-再升上来', options['--installer'], next],
  ]) {
    platform.install(path.resolve(installer))
    await start(platform, label, expected)
    assertKept(label)
  }
}

// Clicks through the copy that is installed right now, on data of its own.
function walk(platform) {
  const script = path.join(import.meta.dirname, 'installed-app-walk.mjs')
  const args = [script, '--resources', platform.resources, '--expected-ui', expectedUi, '--require', requiredSteps.join(','), '--out', path.join(out, 'walk')]
  if (options['--tools']) args.push('--tools', path.resolve(options['--tools']))
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', shell: false, timeout: 480_000 })
  assert.equal(result.status, 0, '登录、对话那一遍没走通')
}

async function freshInstall(platform, next) {
  platform.install(path.resolve(options['--installer']))
  await start(platform, '1-第一次打开', next)
  await start(platform, '2-再打开', next)
  if (expectedUi === '1.0') {
    const preference = path.join(platform.userData, 'ui-trial-preference.json')
    fs.writeFileSync(preference, '{"version":1,"ui":"classic"}\n')
    await start(platform, '3-退回经典界面', { ...next, ui: 'classic' })
    fs.writeFileSync(preference, '{"version":1,"ui":"1.0"}\n')
    await start(platform, '4-换回新界面', next)
  }
  walk(platform)
}

async function main() {
  const createPlatform = platforms[process.platform]
  if (!createPlatform) throw new Error('只在 Windows 和 macOS 上跑')
  // It installs over, and removes, whatever copy the machine has.
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('这个脚本会装、会卸本机的星芒，只许在一次性的 CI 机器上跑')
  const platform = createPlatform()
  if (platform.installed() || fs.existsSync(platform.userData)) throw new Error('这台机器上已经有星芒或它的数据，不是干净的')
  fs.mkdirSync(out, { recursive: true })
  const next = { version: options['--version'], ui: expectedUi }
  try {
    await (options['--old-installer'] ? roundTrip : freshInstall)(platform, next)
    const settingsPath = path.join(platform.userData, 'settings.json')
    const settings = fs.readFileSync(settingsPath)
    report('卸载')
    await platform.uninstall()
    assert.ok(!platform.installed(), '卸载以后程序还在')
    assert.ok(fs.readFileSync(settingsPath).equals(settings), '卸载动了客户的设置')
    if (options['--old-installer']) assert.deepEqual(findChangedWork(platform.userData), [], '卸载动了没做完的作品')
    report('全部通过')
  } finally {
    platform.kill()
    const logs = path.join(platform.userData, 'logs')
    if (fs.existsSync(logs)) fs.cpSync(logs, path.join(out, 'logs'), { recursive: true })
    // The next run on this machine starts from nothing again, also after a failure.
    if (platform.installed()) await platform.uninstall()
    fs.rmSync(platform.userData, { recursive: true, force: true, maxRetries: 5 })
  }
}

await main()
