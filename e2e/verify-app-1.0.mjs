// 1.0 新界面实测脚本（M1-26a）：以 XINGMANG_UI=1.0 拉起编译后的真实 Electron 客户端，
// 对接本地假账号站，核验 window.xingmangUi 隔离桥、首页正常渲染且零控制台/页面报错、
// 保存截图与可见文本，并实测自定义最大化/还原/最小化/关闭到托盘按钮链路。
// 打开先是登录页；用假账号登录以后到首页，再从账号菜单退出。
// 加 --tools <目录> 再走一遍对话：那个目录的 bin 里装着真的 codex、claude，从首页发第一句，
// 工具请求假账号站，收到写死的一句回答。装法见 electron/native-chat/real-tools.test.ts 开头。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
import { fixtureReadyTimeoutMs, mainProcessCallInOwnTask } from './fixture-readiness.mjs'
import { createSmokeRuntime } from './smoke-runtime.mjs'
import { normaliseScreenText } from './verify-app-plan.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const fixturePath = path.join(projectRoot, 'e2e', 'verify-app-fixture.cjs')
const { loginAccount, loginPassword } = await import('./verify-app-fixture.cjs').then((module) => module.default ?? module)
const chatQuestion = '用一句话介绍你自己'
const chatAnswer = '你好，我可以帮你**写代码、改文件、整理资料**。想从哪一件开始？'

function parseOptions(argv) {
  let out = 'output/verify-app-1.0'
  let tools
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
    if (token === '--tools') {
      tools = argv[i + 1]
      if (!tools) throw new Error('--tools 需要指定装着 codex、claude 的目录')
      i += 1
      continue
    }
    throw new Error(`未知参数：${token}`)
  }
  return { out: path.resolve(process.cwd(), out), tools: tools === undefined ? undefined : path.resolve(process.cwd(), tools) }
}

// 从目录联接启动时 argv 保留入口路径，模块地址已经解析到了目标目录。
export function isDirectRun(url) {
  const entry = process.argv[1]
  return Boolean(entry && existsSync(entry) && path.relative(realpathSync(entry), realpathSync(fileURLToPath(url))) === '')
}

export function ensureDisplay() {
  if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.XINGMANG_VERIFY_APP_XVFB === '1') return
  const wrapped = spawnSync('xvfb-run', ['-a', process.execPath, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, XINGMANG_VERIFY_APP_XVFB: '1' },
  })
  if (wrapped.error) {
    process.stderr.write(`没有图形界面，也找不到 xvfb-run（${wrapped.error.message}）。\n`)
    process.exit(2)
  }
  process.exit(wrapped.status ?? 1)
}

const direct = isDirectRun(import.meta.url)
if (direct) ensureDisplay()
const { out, tools } = direct ? parseOptions(process.argv.slice(2)) : {}

export function missingBuildFile() {
  return [
    'dist-electron/platform/entry.js',
    'dist-electron/catalog.js',
    'dist-electron/ui-bridge/preload.js',
    'dist-panels/index.html',
  ].find((required) => !existsSync(path.join(projectRoot, required)))
}

if (direct) {
  const required = missingBuildFile()
  if (required) {
    process.stderr.write(`没找到 ${required}：请先执行 npm run compile。\n`)
    process.exit(2)
  }
}

const { stepBudgetMs, progress, withDeadline, trackProcessIds, releaseProcessIds, run } = direct ? createSmokeRuntime({
  name: 'verify-app-1.0',
  stepBudgetMs: Number(process.env.XINGMANG_SMOKE_STEP_TIMEOUT_MS ?? 60_000),
  totalBudgetMs: tools ? 480_000 : 240_000,
}) : {}

const pageErrors = []
const consoleErrors = []
let application
let mainWindow

export async function prepareSandbox(theme = 'light') {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-verify-app-1.0-'))
  const userHome = path.join(sandbox, 'home')
  const userData = path.join(sandbox, 'user-data')
  const workspace = path.join(userHome, 'projects')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(userData, { recursive: true })
  const attachedFile = path.join(workspace, '报名名单.txt')
  const exportedFile = path.join(workspace, '导出的对话.md')
  await fs.writeFile(attachedFile, '张三\n李四\n', 'utf8')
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
      ...(tools ? { chatAnswer, chatFrameDelayMs: 60, chooseFolder: workspace, chooseFile: attachedFile, saveFile: exportedFile } : {}),
      entry: path.join(projectRoot, 'dist-electron/platform/entry.js'),
      catalog: path.join(projectRoot, 'dist-electron/catalog.js'),
    }),
  }
  if (tools) env.PATH = [process.platform === 'win32' ? tools : path.join(tools, 'bin'), env.PATH].filter(Boolean).join(path.delimiter)
  delete env.ELECTRON_RUN_AS_NODE
  delete env.XINGMANG_VERIFY_APP_XVFB
  for (const key of Object.keys(env)) {
    if (/^(ANTHROPIC|CLAUDE|OPENAI)/.test(key)) delete env[key]
  }
  if (process.platform === 'linux' && !env.LANG && !env.LC_ALL) env.LANG = 'C.UTF-8'
  return { sandbox, userData, env, exportedFile }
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

export async function settle(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => undefined)
  await page.waitForTimeout(300)
}

async function shutdown(pid) {
  if (!application) return
  await withDeadline('main process exit', 20_000, () => application.evaluate(({ app }) => app.exit(0))).catch(() => undefined)
  await withDeadline('close', 20_000, () => application.close()).catch(() => undefined)
  if (pid) releaseProcessIds([pid])
}

let shotIndex = 0
async function capture(label) {
  await settle(mainWindow)
  shotIndex += 1
  const base = `${String(shotIndex).padStart(2, '0')}-${label}`
  progress(`capturing ${base}`)
  await withDeadline(`screenshot ${base}`, stepBudgetMs, () => mainWindow.screenshot({ path: path.join(out, `${base}.png`), animations: 'disabled' }))
  const text = normaliseScreenText(await mainWindow.evaluate(() => document.body.innerText))
  await fs.writeFile(path.join(out, `${base}.txt`), `${text}\n`, 'utf8')
  return text
}

export async function signIn(page, captureLogin, timeout = fixtureReadyTimeoutMs) {
  await page.getByRole('heading', { name: '登录星芒 AI' }).waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
  await captureLogin?.('login')
  await page.locator('input[autocomplete="username"]').fill(loginAccount)
  await page.locator('input[autocomplete="current-password"]').fill(loginPassword)
  await page.getByRole('button', { name: '登录', exact: true }).click({ timeout })
  await page.getByText('想做什么，交给星芒').waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
  // 刚从登录页换过来的一小会儿不收鼠标点击（use-leftover-clicks.ts），像客户那样看清了再点。
  await page.waitForTimeout(1_000)
}

// 从首页发第一句，到看见回答为止。选哪一家由调用的人定，免得默认换了这里悄悄改测别家。
async function chatFromHome(providerName) {
  await mainWindow.getByRole('button', { name: '首页', exact: true }).first().click({ timeout: stepBudgetMs })
  const composer = mainWindow.locator('.composer textarea')
  await composer.fill(chatQuestion, { timeout: stepBudgetMs })
  await mainWindow.locator('.composer button.provider').click({ timeout: stepBudgetMs })
  await mainWindow.getByRole('menuitemradio', { name: providerName }).click({ timeout: stepBudgetMs })
  await capture(`home-${providerName}`)
  await mainWindow.locator('.composer-send').click({ timeout: stepBudgetMs })
  const answered = '写代码、改文件、整理资料'
  await mainWindow.locator('.conversation-page, .conversation').first().getByText(answered).waitFor({ state: 'visible', timeout: 90_000 })
  const text = await capture(`answer-${providerName}`)
  assert.ok(text.includes(chatQuestion))
  assert.ok(text.includes(answered))
}

// 带一个附件发出去，再到历史对话里改名、置顶、导出、从列表移除。
async function verifyAttachmentAndHistory(exportedFile) {
  await mainWindow.getByRole('button', { name: '首页', exact: true }).first().click({ timeout: stepBudgetMs })
  await mainWindow.getByRole('button', { name: '添加内容' }).click({ timeout: stepBudgetMs })
  await mainWindow.getByText(/^上传/).click({ timeout: stepBudgetMs })
  await mainWindow.getByRole('button', { name: '移除 报名名单.txt' }).waitFor({ state: 'visible', timeout: stepBudgetMs })
  await capture('home-attachment')
  await chatFromHome('Codex')
  assert.ok((await capture('answer-attachment')).includes('报名名单.txt'))

  await mainWindow.getByRole('button', { name: '历史对话', exact: true }).first().click({ timeout: stepBudgetMs })
  const more = mainWindow.getByRole('button', { name: /，更多$/ }).first()
  async function chooseInMenu(label) {
    await more.click({ timeout: stepBudgetMs })
    await mainWindow.locator('.xm-menu-row').filter({ hasText: label }).click({ timeout: stepBudgetMs })
  }
  await more.waitFor({ state: 'visible', timeout: stepBudgetMs })
  const before = await mainWindow.locator('.history-more').count()
  assert.ok(!(await capture('history')).includes('**'))
  await chooseInMenu('重命名')
  await mainWindow.getByRole('textbox', { name: '对话名称' }).fill('活动名单')
  await mainWindow.keyboard.press('Enter')
  await mainWindow.locator('.history-open').filter({ hasText: '活动名单' }).waitFor({ state: 'visible', timeout: stepBudgetMs })
  await chooseInMenu('置顶')
  await more.click({ timeout: stepBudgetMs })
  await mainWindow.locator('.xm-menu-row').filter({ hasText: '取消置顶' }).waitFor({ state: 'visible', timeout: stepBudgetMs })
  await capture('history-menu')
  await mainWindow.locator('.xm-menu-row').filter({ hasText: '导出对话' }).click({ timeout: stepBudgetMs })
  await waitForFile(exportedFile)
  assert.ok((await fs.readFile(exportedFile, 'utf8')).includes('写代码、改文件、整理资料'))
  await chooseInMenu('从列表移除')
  await capture('history-remove')
  await mainWindow.getByRole('button', { name: '移除', exact: true }).click({ timeout: stepBudgetMs })
  await mainWindow.locator('.history-open').filter({ hasText: '活动名单' }).waitFor({ state: 'detached', timeout: stepBudgetMs })
  assert.equal(await mainWindow.locator('.history-more').count(), before - 1)
}

async function waitForFile(filePath) {
  const deadline = Date.now() + 15_000
  while (!existsSync(filePath)) {
    if (Date.now() > deadline) throw new Error('对话没有导出来')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// 设置逐页打开，哪一页都不许停在读取中或报错。
async function verifySettings() {
  await mainWindow.getByRole('button', { name: /的账号$/ }).click({ timeout: stepBudgetMs })
  await capture('account-menu')
  // 「尚未设置素材文件夹」那条提示的按钮也叫「设置」，会在菜单开着时出来，点它去的是「数据隐私」。
  await mainWindow.getByRole('menu').getByText('设置', { exact: true }).click({ timeout: stepBudgetMs })
  const dialog = mainWindow.getByRole('dialog')
  await dialog.waitFor({ state: 'visible', timeout: stepBudgetMs })
  const pages = await dialog.locator('nav button').allInnerTexts()
  assert.ok(pages.length > 1)
  for (const [index, name] of pages.entries()) {
    await dialog.locator('nav button').nth(index).click({ timeout: stepBudgetMs })
    await capture(`settings-${name.trim().split('\n').at(-1)}`)
  }
  await mainWindow.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached', timeout: stepBudgetMs })
}

// 界面报上来整个画不出来：换成兜底页，点「重新加载」回到首页；紧接着又坏一次，直接摆出客服二维码。
// 界面进程自己退出的那条路 Playwright 接不住（它的连接会断），由 ui-recovery.test.ts 守。
async function verifyRecoveryPage() {
  async function failInterface(title) {
    await mainWindow.evaluate(() => { void window.xingmangUi.recovery.reportFailure({ page: 'interface', message: 'verify-app' }) })
    await mainWindow.getByRole('heading', { name: title }).waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
  }
  async function reload() {
    await mainWindow.getByRole('button', { name: '重新加载' }).click({ timeout: stepBudgetMs })
    await mainWindow.getByText('想做什么，交给星芒').waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
  }
  await failInterface('界面加载失败')
  await capture('recovery-page')
  await mainWindow.getByRole('button', { name: '联系客服' }).click({ timeout: stepBudgetMs })
  await mainWindow.getByRole('img', { name: '客服二维码' }).waitFor({ state: 'visible', timeout: stepBudgetMs })
  await capture('recovery-support')
  await reload()
  await failInterface('界面仍无法加载')
  await capture('recovery-again')
  await reload()
}

// 正在回答时退出：只问一次，点「等待完成」就不退，回答接着写完。系统弹框点不到，换成记下来、替客户选。
async function verifyQuitWhileAnswering(providerName) {
  await mainWindow.getByRole('button', { name: '首页', exact: true }).first().click({ timeout: stepBudgetMs })
  await mainWindow.locator('.composer textarea').fill(chatQuestion, { timeout: stepBudgetMs })
  await mainWindow.locator('.composer button.provider').click({ timeout: stepBudgetMs })
  await mainWindow.getByRole('menuitemradio', { name: providerName }).click({ timeout: stepBudgetMs })
  await mainWindow.locator('.composer-send').click({ timeout: stepBudgetMs })
  await mainWindow.locator('.composer-send[aria-label="停止"]').waitFor({ state: 'visible', timeout: 60_000 })
  await evaluateInMain('quit while answering', ({ app, dialog }) => {
    globalThis.askedBeforeQuit = []
    dialog.showMessageBox = async (...args) => {
      globalThis.askedBeforeQuit.push(args.at(-1).message)
      return { response: 0, checkboxChecked: false }
    }
    app.quit()
  })
  await mainWindow.locator('.conversation-page, .conversation').first().getByText('写代码、改文件、整理资料').waitFor({ state: 'visible', timeout: 90_000 })
  await mainWindow.locator('.composer-send[aria-label="停止"]').waitFor({ state: 'detached', timeout: 60_000 })
  const asked = await evaluateInMain('questions before quit', () => globalThis.askedBeforeQuit)
  assert.equal(asked.length, 1, `退出前问了 ${asked.length} 次：${asked.join('；')}`)
  assert.match(asked[0], /对话还有 1 项未完成/)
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

    await withDeadline('dark login heading visible', fixtureReadyTimeoutMs, () => (
      mainWindow.getByRole('heading', { name: '登录星芒 AI' }).waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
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

    progress('capturing 00-login-dark screenshot')
    await withDeadline('screenshot 00-login-dark', stepBudgetMs, () => (
      mainWindow.screenshot({ path: path.join(out, '00-login-dark.png'), animations: 'disabled' })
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

    const initialStateResult = await mainWindow.evaluate(() => window.xingmangUi.window.getState())
    assert.equal(initialStateResult.ok, true)

    // 屏幕比 1440 窄时客户端第一次打开就最大化，打包机器的桌面只有 1024×768。最大化在窗口显示出来那一刻才做，
    // 早一步还原、改好的大小会被它盖掉，后面就找不到「最大化」那颗按钮。所以等窗口显示出来再动手。
    await waitForMainWindowCondition('window shown', ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
      return Boolean(win?.isVisible())
    }, fixtureReadyTimeoutMs)
    await evaluateInMain('set initial size', ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
      if (!win) return false
      if (win.isMaximized()) win.unmaximize()
      win.setSize(960, 640, false)
      win.center()
      return true
    })
    await waitForMainWindowCondition('window at its initial size', ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
      return Boolean(win && !win.isMaximized())
    })
    await settle(mainWindow)

    progress('signing in against the fixture')
    await withDeadline('sign-in', fixtureReadyTimeoutMs * 2, () => signIn(mainWindow, capture, stepBudgetMs))
    assert.ok((await capture('home')).includes('想做什么，交给星芒'))
    if (tools) {
      for (const providerName of ['Codex', 'Claude Code']) {
        progress(`chatting with ${providerName}`)
        await withDeadline(`chat with ${providerName}`, 150_000, () => chatFromHome(providerName)).catch(async (error) => {
          await capture(`failed-${providerName}`).catch(() => undefined)
          throw error
        })
      }
    }

    if (tools) {
      progress('quitting while an answer is being written')
      await withDeadline('quit question', 180_000, () => verifyQuitWhileAnswering('Codex')).catch(async (error) => {
        await capture('failed-quit').catch(() => undefined)
        throw error
      })
    }

    if (tools) {
      progress('attaching a file and using the history page')
      await withDeadline('attachment and history', 180_000, () => verifyAttachmentAndHistory(sandbox.exportedFile)).catch(async (error) => {
        await capture('failed-history').catch(() => undefined)
        throw error
      })
    }

    progress('opening every settings page')
    await withDeadline('settings', 120_000, verifySettings).catch(async (error) => {
      await capture('failed-settings').catch(() => undefined)
      throw error
    })

    progress('verifying the page shown when the whole interface cannot load')
    await withDeadline('recovery page', 120_000, verifyRecoveryPage).catch(async (error) => {
      await capture('failed-recovery').catch(() => undefined)
      throw error
    })

    // 自己起的 Xvfb 里没有窗口管理器，最大化、最小化谁也不会去做，等多久都一样。
    if (process.env.XINGMANG_VERIFY_APP_XVFB === '1') progress('skipping the window buttons: this virtual display has no window manager')
    else if (process.platform !== 'darwin') {
      progress('verifying custom maximize, restore, minimize, and close-to-tray buttons')
      await mainWindow.locator('button[aria-label="最大化"]').filter({ visible: true }).first().click({ timeout: stepBudgetMs }).catch(async (error) => {
        // 证据要下载附件才看得到，日志里也留一句：窗口当时多大、是不是已经最大化、页面上有哪些按钮。
        const state = await evaluateInMain('window state', ({ BrowserWindow }) => BrowserWindow.getAllWindows()
          .map((win) => ({ page: win.webContents.getURL().split('?')[0], maximized: win.isMaximized(), visible: win.isVisible(), bounds: win.getBounds() }))).catch(() => null)
        const buttons = await mainWindow.locator('button').evaluateAll((all) => all.slice(0, 40).map((button) => button.getAttribute('aria-label') ?? button.textContent)).catch(() => null)
        console.error(`[verify-app-1.0] window buttons: ${JSON.stringify({ state, buttons })}`)
        await capture('failed-window-buttons').catch(() => undefined)
        throw error
      })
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
    `- 检查项：旧桥不在、新桥就绪、登录页、假账号登录以后的首页${tools ? '、Codex 和 Claude Code 各发一句收到回答' : ''}、深色首次启动即呈暗色（无浅色闪烁）、0 页面/控制台报错、${process.env.XINGMANG_VERIFY_APP_XVFB === '1' ? '窗口按钮这次没测（虚拟屏幕没有窗口管理器）' : '自定义窗口按钮链路正常'}。`,
    '',
  ].join('\n'), 'utf8')
  await fs.writeFile(path.join(out, 'steps.json'), `${JSON.stringify({ ok: true, startedAt, finishedAt, pageErrors, consoleErrors }, null, 2)}\n`, 'utf8')
  return { out, passed: true }
}

if (direct) await run(main)
