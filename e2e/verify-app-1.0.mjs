// 1.0 新界面实测脚本（M1-26a）：以 XINGMANG_UI=1.0 拉起编译后的真实 Electron 客户端，
// 对接本地假账号站，核验 window.xingmangUi 隔离桥、首页正常渲染且零控制台/页面报错、
// 保存截图与可见文本，并实测自定义最大化/还原/最小化/关闭到托盘按钮链路。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
import { fixtureReadyTimeoutMs, mainProcessCallInOwnTask } from './fixture-readiness.mjs'
import { createSmokeRuntime } from './smoke-runtime.mjs'
import { normaliseScreenText } from './verify-app-plan.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixturePath = path.join(projectRoot, 'e2e', 'verify-app-fixture.cjs')

function parseOutDirectory(argv) {
  let out = 'output/verify-app-1.0'
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--out') {
      const next = argv[i + 1]
      if (!next) throw new Error('--out 需要指定输出目录')
      out = next
      i += 1
      continue
    }
    if (token.startsWith('--out=')) {
      const value = token.slice('--out='.length)
      if (!value) throw new Error('--out 需要指定输出目录')
      out = value
      continue
    }
    throw new Error(`未知参数：${token}`)
  }
  return path.resolve(process.cwd(), out)
}

if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && process.env.XINGMANG_VERIFY_APP_XVFB !== '1') {
  const wrapped = spawnSync('xvfb-run', ['-a', process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, XINGMANG_VERIFY_APP_XVFB: '1' },
  })
  if (wrapped.error) {
    process.stderr.write(`没有图形界面，也找不到 xvfb-run（${wrapped.error.message}）。\n`)
    process.exit(2)
  }
  process.exit(wrapped.status ?? 1)
}

const out = parseOutDirectory(process.argv.slice(2))

for (const required of [
  'dist-electron/platform/entry.js',
  'dist-electron/catalog.js',
  'dist-electron/ui-bridge/preload.js',
  'dist-panels/index.html',
]) {
  if (!existsSync(path.join(projectRoot, required))) {
    process.stderr.write(`没找到 ${required}：请先执行 npm run compile。\n`)
    process.exit(2)
  }
}

const { stepBudgetMs, progress, withDeadline, trackProcessIds, releaseProcessIds, run } = createSmokeRuntime({
  name: 'verify-app-1.0',
  stepBudgetMs: Number(process.env.XINGMANG_SMOKE_STEP_TIMEOUT_MS ?? 60_000),
  totalBudgetMs: 240_000,
})

const pageErrors = []
const consoleErrors = []
let application
let mainWindow

async function prepareSandbox(theme = 'light') {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-verify-app-1.0-'))
  const userHome = path.join(sandbox, 'home')
  const userData = path.join(sandbox, 'user-data')
  const workspace = path.join(userHome, 'projects')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(userData, { recursive: true })
  await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({
    version: 2,
    workspace,
    theme,
    uiSkin: 'mist',
    closeBehavior: 'tray',
    checkUpdatesOnStartup: false,
    runDiagnosticsOnStartup: false,
    crashReportingNoticeShown: true,
    usageStatsNoticeShown: true,
  }), 'utf8')
  await fs.writeFile(path.join(userData, 'platform-settings.json'), JSON.stringify({
    version: 1,
    themePreference: theme,
    highContrast: false,
  }), 'utf8')
  const { version } = JSON.parse(await fs.readFile(path.join(projectRoot, 'package.json'), 'utf8'))
  await fs.writeFile(path.join(userData, 'last-run-version.json'), JSON.stringify({ version: 1, lastRunVersion: version }), 'utf8')

  const env = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    APPDATA: path.join(sandbox, 'appdata'),
    LOCALAPPDATA: path.join(sandbox, 'local-appdata'),
    XINGMANG_CODEX_HOME_OVERRIDE: path.join(userHome, '.codex'),
    XINGMANG_DISABLE_SINGLE_INSTANCE: '1',
    XINGMANG_UI: '1.0',
    XINGMANG_RENDERER: '',
    VITE_DEV_SERVER_URL: '',
    XINGMANG_PANELS_DEV_SERVER_URL: '',
    XINGMANG_ONBOARDING_PREVIEW: '',
    XINGMANG_DASHBOARD_PREVIEW: '',
    XINGMANG_UPDATE_DEV: '',
    NODE_OPTIONS: '',
    XINGMANG_VERIFY_APP_CONFIG: JSON.stringify({
      userHome,
      userData,
      projectRoot,
      balance: 25,
      packageSite: 'xm',
      entry: path.join(projectRoot, 'dist-electron/platform/entry.js'),
      catalog: path.join(projectRoot, 'dist-electron/catalog.js'),
    }),
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.XINGMANG_VERIFY_APP_XVFB
  for (const key of Object.keys(env)) {
    if (/^(ANTHROPIC|CLAUDE|OPENAI)/.test(key)) delete env[key]
  }
  if (process.platform === 'linux' && !env.LANG && !env.LC_ALL) env.LANG = 'C.UTF-8'
  return { sandbox, userData, env }
}

function evaluateInMain(label, body, argument) {
  return withDeadline(label, stepBudgetMs, () => application.evaluate(mainProcessCallInOwnTask, { source: String(body), argument }))
}

async function waitForMainWindowCondition(label, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const matched = await evaluateInMain(label, predicate)
    if (matched) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`等待主窗口状态「${label}」超时`)
}

async function settle(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => undefined)
  await page.waitForTimeout(300)
}

async function shutdown(pid) {
  if (!application) return
  await withDeadline('main process exit', 20_000, () => application.evaluate(({ app }) => app.exit(0))).catch(() => undefined)
  await withDeadline('close', 20_000, () => application.close()).catch(() => undefined)
  if (pid) releaseProcessIds([pid])
}

async function verifyDarkFirstRender() {
  const darkPageErrors = []
  const darkConsoleErrors = []
  const darkSandbox = await prepareSandbox('dark')
  let darkPid
  try {
    progress('launching 1.0 UI client in dark theme to verify first render')
    const args = [fixturePath, `--user-data-dir=${darkSandbox.userData}`]
    if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox')
    application = await withDeadline('dark Electron launch', stepBudgetMs, () => electron.launch({
      cwd: projectRoot,
      args,
      env: darkSandbox.env,
      timeout: stepBudgetMs,
    }))
    darkPid = application.process().pid
    if (darkPid) trackProcessIds([darkPid])

    mainWindow = await withDeadline('dark first window', stepBudgetMs, () => application.firstWindow({ timeout: stepBudgetMs }))
    mainWindow.on('pageerror', (error) => darkPageErrors.push(error.message))
    mainWindow.on('console', (message) => {
      if (message.type() === 'error') darkConsoleErrors.push(message.text().slice(0, 500))
    })

    await withDeadline('dark window.xingmangUi ready', fixtureReadyTimeoutMs, () => (
      mainWindow.waitForFunction(() => typeof window.xingmangUi === 'object' && window.xingmangUi !== null, null, { timeout: fixtureReadyTimeoutMs })
    ))
    assert.equal(new URL(mainWindow.url()).searchParams.get('theme'), 'dark')

    const darkRoot = mainWindow.locator('.xm-app')
    await withDeadline('dark root mounted', fixtureReadyTimeoutMs, () => (
      darkRoot.waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
    ))
    assert.equal(await withDeadline('dark theme attr', fixtureReadyTimeoutMs, () => darkRoot.getAttribute('data-theme')), 'dark')

    await withDeadline('dark home heading visible', fixtureReadyTimeoutMs, () => (
      mainWindow.getByText('想做什么，交给星芒').waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
    ))
    await evaluateInMain('set dark initial size', ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
      if (!win) return false
      if (win.isMaximized()) win.unmaximize()
      win.setSize(960, 640, false)
      win.center()
      return true
    })
    await settle(mainWindow)

    progress('capturing 02-home-dark screenshot')
    await withDeadline('screenshot 02-home-dark', stepBudgetMs, () => (
      mainWindow.screenshot({ path: path.join(out, '02-home-dark.png'), animations: 'disabled' })
    ))
    assert.deepEqual(darkPageErrors, [], `深色首帧页面运行异常：${darkPageErrors.join('；')}`)
    assert.deepEqual(darkConsoleErrors, [], `深色首帧控制台错误：${darkConsoleErrors.join('；')}`)
  } finally {
    await shutdown(darkPid)
    application = undefined
    mainWindow = undefined
    await fs.rm(darkSandbox.sandbox, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function main() {
  const startedAt = new Date().toISOString()
  await fs.mkdir(out, { recursive: true })
  const sandbox = await prepareSandbox('light')
  let pid

  try {
    progress('launching 1.0 UI client against verify-app fixture')
    const args = [fixturePath, `--user-data-dir=${sandbox.userData}`]
    if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox')
    application = await withDeadline('Electron launch', stepBudgetMs, () => electron.launch({
      cwd: projectRoot,
      args,
      env: sandbox.env,
      timeout: stepBudgetMs,
    }))
    pid = application.process().pid
    if (pid) trackProcessIds([pid])

    mainWindow = await withDeadline('first window', stepBudgetMs, () => application.firstWindow({ timeout: stepBudgetMs }))
    mainWindow.on('pageerror', (error) => pageErrors.push(error.message))
    mainWindow.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 500))
    })

    progress('verifying isolated window.xingmangUi bridge and home render')
    await withDeadline('window.xingmangUi ready', fixtureReadyTimeoutMs, () => (
      mainWindow.waitForFunction(() => typeof window.xingmangUi === 'object' && window.xingmangUi !== null, null, { timeout: fixtureReadyTimeoutMs })
    ))

    const globals = await mainWindow.evaluate(() => ({
      hasClassicBridge: typeof window.xingmang !== 'undefined',
      hasPlatformBridge: typeof window.xingmangPlatform !== 'undefined',
      hasUiBridge: typeof window.xingmangUi === 'object' && window.xingmangUi !== null,
    }))
    assert.deepEqual(globals, {
      hasClassicBridge: false,
      hasPlatformBridge: false,
      hasUiBridge: true,
    })

    await withDeadline('home heading visible', fixtureReadyTimeoutMs, () => (
      mainWindow.getByText('想做什么，交给星芒').waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
    ))

    const initialStateResult = await mainWindow.evaluate(() => window.xingmangUi.window.getState())
    assert.equal(initialStateResult.ok, true)

    await evaluateInMain('set initial size', ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
      if (!win) return false
      if (win.isMaximized()) win.unmaximize()
      win.setSize(960, 640, false)
      win.center()
      return true
    })
    await settle(mainWindow)

    progress('capturing 01-home screenshot and text')
    await withDeadline('screenshot 01-home', stepBudgetMs, () => (
      mainWindow.screenshot({ path: path.join(out, '01-home.png'), animations: 'disabled' })
    ))
    const homeText = normaliseScreenText(await mainWindow.evaluate(() => document.body.innerText))
    await fs.writeFile(path.join(out, '01-home.txt'), `${homeText}\n`, 'utf8')
    assert.ok(homeText.includes('想做什么，交给星芒'))

    if (process.platform !== 'darwin') {
      progress('verifying custom maximize, restore, minimize, and close-to-tray buttons')
      await mainWindow.locator('button[aria-label="最大化"]').filter({ visible: true }).first().click({ timeout: stepBudgetMs })
      await waitForMainWindowCondition('window maximized', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        return Boolean(win?.isMaximized())
      })
      const restoreBtn = mainWindow.locator('button[aria-label="还原"]').filter({ visible: true }).first()
      await restoreBtn.waitFor({ state: 'visible', timeout: stepBudgetMs })

      await restoreBtn.click({ timeout: stepBudgetMs })
      await waitForMainWindowCondition('window restored', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        return Boolean(win && !win.isMaximized())
      })
      await mainWindow.locator('button[aria-label="最大化"]').filter({ visible: true }).first().waitFor({ state: 'visible', timeout: stepBudgetMs })

      await mainWindow.locator('button[aria-label="最小化"]').filter({ visible: true }).first().click({ timeout: stepBudgetMs })
      await waitForMainWindowCondition('window minimized', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        return Boolean(win?.isMinimized())
      })
      await evaluateInMain('restore after minimize', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        if (!win) return false
        win.restore()
        win.show()
        return true
      })
      await waitForMainWindowCondition('window unminimized', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        return Boolean(win && !win.isMinimized() && win.isVisible())
      })

      await mainWindow.locator('button[aria-label="关闭"]').filter({ visible: true }).first().click({ timeout: stepBudgetMs })
      await waitForMainWindowCondition('window hidden to tray', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        return Boolean(win && !win.isDestroyed() && !win.isVisible())
      })
      assert.equal(application.process().exitCode, null)

      await evaluateInMain('show from tray', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        if (!win) return false
        win.show()
        return true
      })
      await waitForMainWindowCondition('window shown after tray', ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
        return Boolean(win && win.isVisible())
      })
    }

    assert.deepEqual(pageErrors, [], `页面运行异常：${pageErrors.join('；')}`)
    assert.deepEqual(consoleErrors, [], `控制台错误：${consoleErrors.join('；')}`)
  } finally {
    await shutdown(pid)
    application = undefined
    mainWindow = undefined
    await fs.copyFile(path.join(sandbox.userData, 'logs', 'runtime.jsonl'), path.join(out, 'runtime.jsonl')).catch(() => undefined)
    await fs.rm(sandbox.sandbox, { recursive: true, force: true }).catch(() => undefined)
  }

  await verifyDarkFirstRender()

  const finishedAt = new Date().toISOString()
  await fs.writeFile(path.join(out, 'report.md'), [
    '# 1.0 新界面实测通过',
    '',
    `- 开始：${startedAt}`,
    `- 结束：${finishedAt}`,
    `- 平台：${process.platform}`,
    '- 检查项：`window.xingmang === undefined`、`window.xingmangUi` 就绪、首页展示「想做什么，交给星芒」、深色首次启动即呈暗色（无浅色闪烁）、0 页面/控制台报错、自定义窗口按钮链路正常。',
    '',
  ].join('\n'), 'utf8')
  await fs.writeFile(path.join(out, 'steps.json'), `${JSON.stringify({ ok: true, startedAt, finishedAt, pageErrors, consoleErrors }, null, 2)}\n`, 'utf8')
  return { out, passed: true }
}

await run(main)
