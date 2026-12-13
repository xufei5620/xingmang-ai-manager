// node src/renderer-v2/testing/usage-traffic.mjs dist 5 [--measure-only]
// 启动正式构建，只用 app-fixture 的假宿主。整个浏览器禁止访问网络和本机其他文件。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { buildSync } from 'esbuild'

const dist = resolve(process.argv[2] || 'dist')
const runs = Number(process.argv[3] || 1)
assert.ok(Number.isSafeInteger(runs) && runs > 0)
const origin = 'http://127.0.0.1'
const fixture = resolve('src/renderer-v2/testing/app-fixture.tsx')
// 只取假宿主。StrictMode 的夹具外壳可以在安装宿主后、挂载 React 前声明。
const source = readFileSync(fixture, 'utf8').match(/^[\s\S]*?^window\.xingmang = api\r?$/m)?.[0].trimEnd() ?? ''
assert.ok(!source.includes('createRoot(document.'))
assert.ok(source.endsWith('window.xingmang = api'))
const host = buildSync({
  stdin: { contents: source, sourcefile: fixture, resolveDir: dirname(fixture), loader: 'tsx' },
  bundle: true, format: 'iife', loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' }, write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text

// 登录直接成功，本地会话读取不排队。只记录方法、看板区间和相对时间，绝不记录账号输入或返回值。
function instrument({ limit, delay }) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
  const pending = []
  const stats = window.traffic = { events: [], peak: 0, dashboardPeak: 0, sessions: 0 }
  let active = 0
  let dashboards = 0
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 10) / 10
  window.xingmang = new Proxy(window.xingmang, { get(api, name) {
    const call = Reflect.get(api, name)
    if (name === 'loginAccount') return (...args) => { stats.login = elapsed(); return call(...args) }
    if (name === 'getAccountSession') return () => { stats.sessions++; return call() }
    if (typeof name !== 'string' || (!name.startsWith('getAccount') && !['syncManagedCliKeys', 'configureManagedCliKeys'].includes(name))) return call
    return async (...args) => {
      const dashboard = name === 'getAccountDashboard'
      const event = { name, requested: elapsed() }
      stats.events.push(event)
      if (dashboard) event.window = [args[0].startTimestamp, args[0].endTimestamp, Boolean(args[1])]
      if (limit && active >= limit) await new Promise(resolve => pending.push(resolve))
      else active++
      event.start = elapsed()
      stats.peak = Math.max(stats.peak, active)
      if (dashboard) stats.dashboardPeak = Math.max(stats.dashboardPeak, ++dashboards)
      try {
        await new Promise(resolve => setTimeout(resolve, delay))
        return await call(...args)
      } finally {
        event.end = elapsed()
        if (dashboard) dashboards--
        if (pending.length) pending.shift()()
        else active--
      }
    }
  } })
}

const delay = 240
async function sample(browser, limit, historical, trial) {
  const context = await browser.newContext({ timezoneId: 'Asia/Shanghai', viewport: { width: 1280, height: 820 }, serviceWorkers: 'block' })
  try {
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => { errors.push(error.name); console.error(error.name, error.message.slice(0, 120)) })
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin || !/^\/(index\.html|assets\/[\w.-]+)$/.test(url.pathname)) return route.abort()
      return route.fulfill({ path: dist + url.pathname })
    })
    await page.clock.install({ time: new Date('2026-12-12T02:00:00Z') })
    await page.addInitScript({ content: host + '\n;(' + instrument.toString() + ')(' + JSON.stringify({ limit, delay }) + ')' })
    const id = name => page.getByTestId(name)
    const base = origin + '/index.html?' + (historical ? 'apiPackage=1&sub2api=1' : '')
    const checkpoints = []
    async function record(name) {
      await page.waitForFunction(() => window.traffic.events.length && window.traffic.events.every(e => e.end !== undefined))
      checkpoints.push([name, await page.evaluate(() => window.traffic.events.filter(e => e.window).length)])
    }
    async function visit(warm) {
      if (!historical) await id('home-week-spend').locator('.v2-home-week-bar > i').nth(6).waitFor({ state: 'attached' })
      else await id('sidebar-account-open').waitFor()
      await page.waitForFunction(() => window.traffic.events.some(e => e.name === 'syncManagedCliKeys' && e.end !== undefined))
      await record(warm ? 'restart' : 'home')
      for (let index = 1; index <= (warm ? 1 : 3); index++) {
        await id('sidebar-account-open').click()
        await id('account-overview-balance').waitFor()
        if (!historical) await id('account-overview-week').locator('.v2-acct-week-track > i').nth(6).waitFor({ state: 'attached' })
        await record(warm ? 'restart-overview' : 'overview-' + index)
        await id('account-back').click()
        await id('sidebar-account-open').waitFor()
      }
      await record(warm ? 'restart-back' : 'back')
      const stats = await page.evaluate(() => window.traffic)
      if (!warm) {
        assert.ok(stats.login > 0)
        for (const event of stats.events) {
          for (const stamp of ['requested', 'start', 'end']) event[stamp] = Math.round((event[stamp] - stats.login) * 10) / 10
        }
      }
      return stats
    }
    page.setDefaultTimeout(12000)
    await page.goto(base + '&guest=1')
    await id('welcome-login').click()
    await id('login-account').fill(historical ? 'fixture@example.test' : 'fixture-user')
    await id('login-password').fill('fixture-password')
    await id('auth-agree').check()
    await id('login-submit').click()
    await id('guide-pause').click()
    const cold = await visit(false)
    await page.goto(base)
    const warm = await visit(true)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ trial, browser: browser.version(), limit, delay, historical, checkpoints, cold, warm }))
    if (!process.argv.includes('--measure-only')) {
      for (const stats of [cold, warm]) {
        const sync = stats.events.filter(e => e.name === 'syncManagedCliKeys')
        assert.equal(sync.length, 1)
        assert.ok(stats.dashboardPeak <= 2)
        for (const event of stats.events.filter(e => e.window)) {
          assert.ok(event.window[2])
          assert.ok(event.requested >= sync[0].end)
          const configure = stats.events.find(e => e.name === 'configureManagedCliKeys')
          if (configure) assert.ok(event.requested >= configure.requested)
        }
      }
      for (const [name, count] of checkpoints) assert.equal(count, historical ? 0 : name.startsWith('restart') ? 1 : 7, name)
    }
  } catch (error) {
    const [page] = context.pages()
    console.error(await page.evaluate(() => ({ calls: window.traffic?.events.map(e => e.name), elements: [...document.querySelectorAll('[data-testid]')].slice(0, 25).map(el => el.dataset.testid) })))
    throw error
  } finally { await context.close() }
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
try {
  await sample(browser, 0, false, 0)
  for (let trial = 1; trial <= runs; trial++) await sample(browser, 4, false, trial)
  await sample(browser, 4, true, 1)
} finally { await browser.close() }
