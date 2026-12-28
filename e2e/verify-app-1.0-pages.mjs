// 本机单独跑：node e2e/verify-app-1.0-pages.mjs [--out 输出目录]。只逛页面，不启动任务、安装或付款。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from '@playwright/test'
import { fixtureReadyTimeoutMs, mainProcessCallInOwnTask } from './fixture-readiness.mjs'
import { createSmokeRuntime } from './smoke-runtime.mjs'
import { fixturePath, missingBuildFile, prepareSandbox, settle, signIn } from './verify-app-1.0.mjs'
import { normaliseScreenText } from './verify-app-plan.mjs'

export const sizes = [[1210, 760], [960, 560]]
const main = 'main.xm-main'
const settings = '.xm-settings-content'
const center = '.app-center-grid[aria-label="应用"]'
const sidebar = '.xm-sidebar'
const account = '.xm-popover[aria-label="账号"]'
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 在页面里执行。侧栏、设置标题和应用自己的导航即使在正文没画出来时也有字。
export function inspectPage(selector) {
  const errors = []
  const panel = document.querySelector(selector)
  const text = (panel?.closest('[role="dialog"]') ?? panel ?? document.body).innerText
  const content = panel?.querySelector('.xm-settings-body, .xm-app-content') ?? panel
  function visible(element) {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight
  }
  function hasText(root) {
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const parent = node.parentElement
      if (!node.data.trim() || parent.closest('.xm-window-controls, .xm-page-header, .xm-settings-header, .xm-column, nav, style, script')) continue
      if (visible(parent)) return true
    }
    return false
  }
  if (!content || !visible(content) || !hasText(content)) errors.push('正文空白')
  // 有些错误直接画在卡片里，没有抛异常。只认错误所在的控件，不搜整页的“失败”（帮助文章里也有）。
  const failures = [
    '.xm-page-error', '[role="alert"]', '.help-services-state:has(button)',
    '.settings-update-summary [role="status"]:has(.failed)', '.rec-empty > b',
  ]
  for (const problem of panel?.querySelectorAll(failures.join(',')) ?? []) {
    const message = problem.innerText.trim().replace(/\s+/g, ' ')
    if (problem.matches('.rec-empty > b') && message !== '加载失败') continue
    if (problem.getClientRects().length && message) errors.push(message.slice(0, 180))
  }
  // 整页和正文容器都要量。外框会裁掉超出的部分，仅看 document 会漏掉被截断的内容。
  const containers = new Set([
    document.documentElement, document.body, document.querySelector('.xm-app'),
    panel, panel?.closest('.xm-settings'), content, ...(panel?.querySelectorAll('.xm-scroll-view, .page-surface') ?? []),
  ])
  for (const element of containers) {
    if (!element || !visible(element)) continue
    const rect = element.getBoundingClientRect()
    if (element.scrollWidth > element.clientWidth + 1 || rect.left < -1 || rect.right > innerWidth + 1) {
      errors.push(`横向溢出 ${element.className || element.tagName}（内容 ${element.scrollWidth}，可用 ${element.clientWidth}）`)
    }
  }
  return { text, errors, viewport: [innerWidth, innerHeight] }
}

export function recordVisits(page, out, capture, progress = () => {}) {
  const results = []
  let errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text().slice(0, 500))
  })
  page.on('crash', () => errors.push('界面进程异常退出'))

  async function visit(group, name, open, selector = main) {
    const label = `${group}-${name}`
    const base = `${String(results.length + 1).padStart(2, '0')}-${label.replace(/[\\/:*?"<>|]/g, '-')}`
    progress(base)
    if (results.length) errors = []
    const result = { group, name, screenshot: `${base}.png`, textFile: `${base}.txt`, errors }
    results.push(result)
    try {
      await open()
      const panel = page.locator(selector)
      await panel.waitFor({ state: 'visible' })
      // 应用自己的导航先出现，右侧正文要等主进程返回。再让合成器画完，避免原生截图仍是切页的第一帧。
      await page.mouse.move(0, 0)
      await page.waitForFunction((root) => {
        const area = document.querySelector(root)
        const body = area?.querySelector('.xm-settings-body, .xm-app-content') ?? area
        return Boolean(body?.innerText.trim())
      }, selector, { polling: 50 })
      await panel.locator('.rec-skeleton, .page-status .page-working').first().waitFor({ state: 'hidden' })
      await panel.locator('[role="status"]').filter({ hasText: /^正在(读取|加载|打开)/ }).first().waitFor({ state: 'hidden' })
      await page.waitForFunction(() => document.fonts.status === 'loaded' && !document.getAnimations().some((animation) =>
        animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().endTime)), null, { polling: 50 })
      await settle(page)
    } catch (error) {
      errors.push(error.message.split('\n')[0])
    }
    // 一页坏了也要留证据、接着查后面几页。截图失败时文字仍有用。
    try {
      await capture(path.join(out, result.screenshot))
    } catch (error) {
      errors.push(`截图失败 ${error.message.split('\n')[0]}`)
    }
    try {
      const view = await page.evaluate(inspectPage, selector)
      result.viewport = view.viewport
      errors.push(...view.errors)
      await fs.writeFile(path.join(out, result.textFile), `${normaliseScreenText(view.text)}\n`, 'utf8')
    } catch (error) {
      errors.push(`检查正文失败 ${error.message.split('\n')[0]}`)
    }
    if (errors.length) progress(`${label} 未通过，${errors.join('，')}`)
  }
  return { results, visit }
}

async function visitPages(page, visit) {
  const rail = page.locator(sidebar)
  const links = rail.locator('nav button[data-tip], button.minor[data-tip]')
  const apps = page.locator(center)
  const menu = page.locator(account)
  const sections = page.locator('.xm-settings-nav button')
  const labels = await links.evaluateAll((buttons) => buttons.map((button) => button.dataset.tip))
  const appNames = []

  async function waitForActive(name) {
    await page.waitForFunction((label) => document.querySelector('.xm-sidebar [aria-current="page"]')?.dataset.tip === label, name)
  }
  async function openCenter() {
    await rail.locator('button[data-tip="应用中心"]').click()
    await apps.waitFor()
  }
  async function openAccount() {
    if (!await menu.isVisible()) await rail.locator('button.account').click()
    await menu.waitFor()
  }
  async function choose(name) {
    await openAccount()
    await menu.getByText(name, { exact: true }).click()
    await menu.waitFor({ state: 'hidden' })
  }
  async function closeOverlay() {
    await page.keyboard.press('Escape')
    await page.locator('.xm-overlay-root [role="dialog"], .xm-popover').first().waitFor({ state: 'hidden' })
  }

  for (const [index, name] of labels.entries()) {
    await visit('侧栏', name, async () => {
      const link = links.nth(index)
      assert.equal(await link.getAttribute('data-tip'), name)
      await link.click()
      await waitForActive(name)
      if (name === '应用中心') {
        await apps.waitFor()
        appNames.push(...await apps.locator('.app-card-text b').allTextContents())
        assert.ok(appNames.length, '应用中心没有应用')
      }
    })
  }
  if (!labels.includes('应用中心')) await visit('侧栏', '应用中心', async () => { throw new Error('侧栏缺少应用中心') })
  for (const name of appNames) {
    await visit('应用中心', name, async () => {
      await openCenter()
      // 按名称找打开按钮，不能顺手点到固定、移除或导入。
      const card = apps.locator('.app-card-open').filter({ has: page.getByText(name, { exact: true }) })
      assert.equal(await card.evaluate((element) => element.tagName), 'BUTTON', `${name} 没有开放`)
      await card.click()
      await apps.waitFor({ state: 'hidden' })
      if (name === '多 AI 分工') await page.locator('.teamwork-start').waitFor()
      else await waitForActive(name)
    })
  }

  await visit('侧栏', '搜索', async () => {
    await rail.locator('.xm-brand').click()
    const search = rail.getByRole('button', { name: '搜索', exact: true })
    if (await search.isVisible()) await search.click()
    else await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  }, '.xm-search')
  await closeOverlay()
  await visit('侧栏', '消息中心', async () => {
    await rail.locator('button.messages').click()
    const all = page.locator('.xm-messages-all')
    await page.locator('.message-center, .xm-messages-all').first().waitFor()
    if (await all.isVisible()) await all.click()
    await page.locator('.message-center').waitFor()
  })
  const recharge = rail.getByRole('button', { name: '充值', exact: true })
  if (await recharge.isVisible()) {
    await visit('侧栏', '充值', async () => {
      await recharge.click()
      await page.locator(settings).getByRole('heading', { name: '余额充值' }).waitFor()
    }, settings)
    await closeOverlay()
  }
  await visit('侧栏', '账号菜单', openAccount, account)
  // 只打开菜单里的页面，不点击外观选项、切换账号或退出登录。窄窗把充值入口放在此处。
  for (const name of ['余额充值', '订阅套餐', '用量明细', '订单发票', '版本更新']) {
    if (name === '余额充值' && await recharge.isVisible()) continue
    await visit('账号菜单', name, async () => {
      await choose(name)
      await page.locator(settings).getByRole('heading', { level: 1, name, exact: true }).waitFor()
    }, settings)
    await closeOverlay()
  }
  for (const [name, selector] of [['邀请好友', '.invite-page'], ['帮助与客服', '.help-page']]) {
    await visit('账号菜单', name, async () => {
      await choose(name)
      await page.locator(selector).waitFor()
    })
  }

  let sectionNames = []
  await visit('账号菜单', '设置', async () => {
    await choose('设置')
    await sections.first().waitFor()
    sectionNames = await sections.evaluateAll((buttons) => buttons.map((button) => (button.querySelector('small') ?? button).innerText.trim()))
    assert.ok(sectionNames.length > 1, '设置导航不完整')
  }, settings)
  for (const [index, name] of sectionNames.entries()) {
    await visit('设置', name, async () => {
      await sections.nth(index).click()
      await page.locator(settings).getByRole('heading', { level: 1, name, exact: true }).waitFor()
    }, settings)
  }
}

async function checkSize(width, height, folder, runtime, results) {
  const { progress, withDeadline, stepBudgetMs, trackProcessIds, releaseProcessIds } = runtime
  const { sandbox, userData, env } = await prepareSandbox()
  let app
  let pid
  try {
    await fs.mkdir(folder, { recursive: true })
    progress(`启动 ${width}×${height}`)
    // 在 Windows 走原有的托盘启动路径，窗口在后台渲染，不抢走正在用的桌面。
    const args = [fixturePath, `--user-data-dir=${userData}`]
    // 系统缩放下窗口边缘按物理像素取整会多出 1 DIP。只固定测试进程的屏幕比例，保留应用自己的自动缩放。
    if (process.platform === 'win32') args.push('--launched-at-login', '--force-device-scale-factor=1', '--disable-background-timer-throttling')
    app = await withDeadline('启动 Electron', stepBudgetMs, () => electron.launch({
      cwd: projectRoot, args, env, timeout: stepBudgetMs,
    }))
    pid = app.process().pid
    trackProcessIds([pid])
    const page = await app.firstWindow({ timeout: stepBudgetMs })
    // Playwright 按 CSS 视口截图，在客户端自动缩放时可能多出一圈空白。直接取主窗口渲染的画面。
    async function capture(file) {
      const png = await withDeadline('截取窗口', stepBudgetMs, () => app.evaluate(mainProcessCallInOwnTask, {
        source: String(async ({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().startsWith('xingmang://app/'))
          return (await window.capturePage()).toPNG().toString('base64')
        }),
      }))
      const bytes = Buffer.from(png, 'base64')
      await fs.writeFile(file, bytes)
      if (process.platform === 'win32') {
        assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height], '截图尺寸不符')
      }
    }
    const recorded = recordVisits(page, folder, capture, progress)
    results.pages = recorded.results
    await page.getByRole('heading', { name: '登录星芒 AI' }).waitFor({ timeout: fixtureReadyTimeoutMs })
    results.size = await withDeadline('调整窗口', stepBudgetMs, () => app.evaluate(mainProcessCallInOwnTask, {
      source: String(({ BrowserWindow }, dimensions) => {
        const window = BrowserWindow.getAllWindows().find((item) => item.webContents.getURL().startsWith('xingmang://app/'))
        if (!window) throw new Error('找不到 1.0 主窗口')
        window.webContents.setBackgroundThrottling(false)
        if (window.isMaximized()) window.unmaximize()
        window.setContentSize(...dimensions, false)
        return window.getContentSize()
      }),
      argument: [width, height],
    }))
    assert.deepEqual(results.size, [width, height], '实际窗口尺寸与要求不符')
    await settle(page)
    await withDeadline('假账号登录', fixtureReadyTimeoutMs * 2, () => signIn(page))
    page.setDefaultTimeout(8_000)
    await visitPages(page, recorded.visit)
  } finally {
    if (app) {
      await withDeadline('退出客户端', 20_000, () => app.evaluate(({ app }) => app.exit(0))).catch(() => undefined)
      await withDeadline('关闭连接', 20_000, () => app.close()).catch(() => undefined)
      releaseProcessIds([pid])
    }
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function runSweep(runtime) {
  const missing = missingBuildFile()
  if (missing) throw new Error(`没找到 ${missing}，请先执行 npm run compile`)
  const args = process.argv.slice(2)
  if (args.length && (args[0] !== '--out' || args.length !== 2 || !args[1])) {
    throw new Error('用法 node e2e/verify-app-1.0-pages.mjs [--out 输出目录]')
  }
  const out = path.resolve(args[1] ?? 'output/verify-app-1.0-pages')
  const checks = []
  const lines = []
  for (const [width, height] of sizes) {
    const folder = `${width}x${height}`
    const result = { folder, pages: [] }
    checks.push(result)
    try {
      await checkSize(width, height, path.join(out, folder), runtime, result)
    } catch (error) {
      result.failure = error.message
    }
    lines.push('', `## ${width}×${height}`, '')
    if (result.failure) lines.push(`未完成 — ${result.failure}`, '')
    for (const { group, name, errors, screenshot, textFile } of result.pages) {
      lines.push(`- ${group} › ${name}　[截图](${folder}/${encodeURIComponent(screenshot)}) [文字](${folder}/${encodeURIComponent(textFile)})　${errors.length ? errors.join('，') : '通过'}`)
    }
  }
  const pages = checks.flatMap((check) => check.pages)
  const failed = pages.filter((page) => page.errors.length)
  const incomplete = checks.filter((check) => check.failure || !check.pages.length)
  const ok = failed.length === 0 && incomplete.length === 0
  lines.unshift('# 1.0 逐页检查', '', `平台 ${process.platform}，本地假账号。窗口尺寸按客户区计算。共检查 ${pages.length} 个入口，${failed.length} 个未通过，${incomplete.length} 组未完成。`)
  await fs.writeFile(path.join(out, 'steps.json'), JSON.stringify({ ok, checks }, null, 2) + '\n')
  await fs.writeFile(path.join(out, 'report.md'), lines.join('\n') + '\n')
  if (!ok) throw new Error(`${failed.length} 个入口未通过，${incomplete.length} 组未完成。详见 ${path.join(out, 'report.md')}`)
  return { out, pages: pages.length, ok }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runtime = createSmokeRuntime({ name: 'verify-app-1.0-pages', totalBudgetMs: 480_000 })
  await runtime.run(() => runSweep(runtime))
}
