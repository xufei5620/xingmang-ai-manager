// 「装上测」要点进界面的那几份脚本共用的一半：拿装好的 app.asar，用开发版 Electron 打开，账号站和模型都是假的。
// 为什么不是直接点装好的那个程序，见 installed-app-walk.mjs 开头。
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
import { killProcessTree } from './smoke-runtime.mjs'

const require = createRequire(import.meta.url)
export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const { loginAccount, loginPassword } = require('./verify-app-fixture.cjs')
export const greeting = '想做什么，交给星芒'

export async function prepareSandbox() {
  // The vault compares real paths, and macOS hands out /var/… for /private/var/….
  const sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-installed-walk-')))
  const userHome = path.join(sandbox, 'home')
  const userData = path.join(sandbox, 'user-data')
  const workspace = path.join(userHome, 'projects')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(userData)
  await fs.mkdir(path.join(userHome, 'Desktop'))
  // 「新电脑」的 PowerShell 没有模块清单缓存，GitHub 的机器装了几百个模块，每次重扫要十几秒，
  // 星芒查「是不是管理员」会等到超时。把机器原有的缓存带过来，跟客户的电脑一样快。
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const cache = path.join('Microsoft', 'Windows', 'PowerShell')
    await fs.cp(path.join(process.env.LOCALAPPDATA, cache), path.join(sandbox, 'local-appdata', cache), { recursive: true }).catch(() => undefined)
  }
  await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({
    version: 2, workspace, theme: 'light', closeBehavior: 'tray', checkUpdatesOnStartup: false,
    runDiagnosticsOnStartup: false, crashReportingNoticeShown: true, usageStatsNoticeShown: true,
  }))
  return { sandbox, userHome, userData, workspace }
}

export function buildLaunchEnvironment({ sandbox, userHome, userData, workspace }, { appRoot, tools, env: extra = {}, fixture = {} }) {
  const env = {
    ...process.env,
    ...extra,
    HOME: userHome,
    USERPROFILE: userHome,
    APPDATA: path.join(sandbox, 'appdata'),
    LOCALAPPDATA: path.join(sandbox, 'local-appdata'),
    XINGMANG_CODEX_HOME_OVERRIDE: path.join(userHome, '.codex'),
    XINGMANG_DISABLE_SINGLE_INSTANCE: '1',
    XINGMANG_VERIFY_APP_CONFIG: JSON.stringify({
      userHome, userData, projectRoot: appRoot, balance: 25, chooseFolder: workspace, ...fixture,
      entry: path.join(appRoot, 'dist-electron', 'platform', 'entry.js'),
      catalog: path.join(appRoot, 'dist-electron', 'catalog.js'),
    }),
  }
  if (tools) {
    // Windows spells it Path; adding a second PATH would leave both in the block.
    const name = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
    env[name] = [process.platform === 'win32' ? tools : path.join(tools, 'bin'), env[name]].filter(Boolean).join(path.delimiter)
  }
  // Which shell opens has to come from the installed package, not from a
  // variable left over from the build.
  for (const key of ['XINGMANG_UI', 'XINGMANG_RENDERER', 'VITE_DEV_SERVER_URL', 'XINGMANG_PANELS_DEV_SERVER_URL', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  for (const key of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|OPENAI)/.test(key)) delete env[key]
  return env
}

export async function openApplication(profile, launch, { stepBudgetMs, withDeadline, trackProcessIds, releaseProcessIds }) {
  const args = [path.join(projectRoot, 'e2e', 'verify-app-fixture.cjs'), `--user-data-dir=${profile.userData}`]
  if (process.platform === 'linux' && process.getuid?.() === 0) args.push('--no-sandbox')
  const application = await withDeadline('launch', stepBudgetMs, () => electron.launch({
    cwd: projectRoot, args, env: buildLaunchEnvironment(profile, launch), timeout: stepBudgetMs,
  }))
  const pid = application.process().pid
  trackProcessIds([pid])
  const page = await withDeadline('first window', stepBudgetMs, () => application.firstWindow({ timeout: stepBudgetMs }))
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const exited = new Promise((resolve) => application.process().once('exit', resolve))
  return {
    application,
    page,
    errors,
    /** 开着的时候改假账号站那一边：断网、下次选哪个文件、出图要多久。 */
    setFixture: (changes) => withDeadline('fixture', stepBudgetMs, () => application.evaluate((_electron, next) => { globalThis.__verifyApp.set(next) }, changes)),
    calls: () => withDeadline('calls', stepBudgetMs, () => application.evaluate(() => globalThis.__verifyApp.calls())),
    dialogs: () => withDeadline('dialogs', stepBudgetMs, () => application.evaluate(() => globalThis.__verifyApp.dialogs())),
    // app.quit runs the application's own shutdown, which is what writes the
    // session a reopen depends on; app.exit would skip it.
    async close() {
      await application.evaluate(({ app }) => { setImmediate(() => app.quit()) }).catch(() => undefined)
      await withDeadline('quit', 45_000, () => exited).catch(() => undefined)
      releaseProcessIds([pid])
    },
    /** 像任务管理器里「结束任务」那样：软件自己的收尾一步都不走。 */
    async kill() {
      killProcessTree(pid)
      await withDeadline('kill', 20_000, () => exited)
      releaseProcessIds([pid])
    },
  }
}

export async function waitVisible(locator, timeout = 15_000) {
  return locator.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false)
}

export async function signIn(page) {
  const region = page.getByRole('region', { name: '账号登录' })
  const passwordTab = region.getByRole('tab', { name: '密码登录' })
  if (await passwordTab.isVisible()) await passwordTab.click()
  await region.getByLabel('邮箱或用户名').fill(loginAccount)
  await region.getByLabel('密码', { exact: true }).fill(loginPassword)
  const agreement = region.getByRole('checkbox', { name: /协议/ })
  if (await agreement.isVisible() && await agreement.getAttribute('aria-checked') !== 'true') await agreement.click()
  await region.getByRole('button', { name: '登录', exact: true }).click()
  if (!await waitVisible(page.getByText(greeting), 30_000)) throw new Error('登录以后没到首页')
  // 刚从登录页换过来的一小会儿不收鼠标点击（use-leftover-clicks.ts），像客户那样看清了再点。
  await page.waitForTimeout(1_000)
}
