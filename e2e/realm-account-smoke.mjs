import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron, expect } from '@playwright/test'
import { collectedPromiseAttempts, collectedPromiseBackoffFor, fixtureReadyTimeoutMs, mainProcessCallInOwnTask } from './fixture-readiness.mjs'
import { createSmokeRuntime, debuggerReleaseBudgetMs, whenOnlyDebuggerHoldsProcess } from './smoke-runtime.mjs'

// Run after npm run compile. Every network transport is replaced before the
// application entry is loaded; the fixture never contacts either real site.
//
// This smoke drives three cold Electron starts and roughly thirty main- and
// renderer-process evaluations, none of which carry a Playwright timeout of
// their own. Before it joined the Windows required job that was only a latent
// risk; inside the job it would be the same failure mode as #131 and #133, so
// every wait below goes through the shared smoke runtime instead.
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const reviewDirectory = path.join(projectRoot, 'output/realm-account-review')
const resultPath = path.join(reviewDirectory, 'result.json')

const { stepBudgetMs, progress, withDeadline, trackProcessIds, releaseProcessIds, attachEvidence, run } = createSmokeRuntime({
  name: 'realm-account-smoke',
  stepBudgetMs: Number(process.env.XINGMANG_SMOKE_STEP_TIMEOUT_MS ?? 90_000),
  // Three cold starts plus the whole dual-site login walk. A Windows runner
  // needs ~16s for each start alone, so the budget is roughly twice the
  // observed run rather than a tight fit.
  totalBudgetMs: Number(process.env.XINGMANG_SMOKE_TOTAL_TIMEOUT_MS ?? 480_000),
})
attachEvidence(resultPath)

function bootFixture(config) {
  const { app, net, safeStorage, session, shell } = require('electron')
  const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
  const { managedCliKeyProfiles, sub2ApiManagedCliKeyProfiles } = require(config.catalog)
  if (require('node:path').resolve(require('node:os').homedir()) !== require('node:path').resolve(config.userHome)) throw new Error('Fixture home isolation failed')
  if (typeof app.setAppPath === 'function') app.setAppPath(config.projectRoot)
  else app.getAppPath = () => config.projectRoot
  app.setPath('userData', config.userData)
  app.setPath('home', config.userHome)
  const cipherKey = Buffer.alloc(32, 23)
  safeStorage.isEncryptionAvailable = () => true
  safeStorage.getSelectedStorageBackend = () => 'realm-smoke-aes'
  safeStorage.encryptString = (plaintext) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', cipherKey, iv)
    const bytes = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), bytes])
  }
  safeStorage.decryptString = (encrypted) => {
    const decipher = createDecipheriv('aes-256-gcm', cipherKey, encrypted.subarray(0, 12))
    decipher.setAuthTag(encrypted.subarray(12, 28))
    return Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8')
  }
  const calls = []
  const blocked = []
  const rendererBlocked = []
  let loginOutcome = 'success'
  const keys = { xm: [], api: [] }
  const groups = Object.values(sub2ApiManagedCliKeyProfiles).map((entry, index) => ({ id: index + 1,
    name: entry.group, platform: 'openai', status: 'active', rate_multiplier: 1 }))
  groups.push({ id: 5, name: 'GPT-image2', platform: 'openai', status: 'active', rate_multiplier: 1 })
  // 显示名称是用户自己填的，个人中心「基本资料」会照原样写出来。v4 的切换账号从个人中心页头打开，
  // 加第二个账号时登录框下面就是这一页；名字里带平台名，下面的界面扫描就会把用户的名字当成界面泄漏。
  const xmUser = { id: 7, username: 'same@example.test', email: 'same@example.test', display_name: 'Fixture User',
    group: 'default', role: 1, status: 1, quota: 50000000, used_quota: 0, request_count: 0,
    aff_code: '', aff_count: 0, aff_quota: 0, aff_history_quota: 0 }
  const apiUser = { id: 7, username: 'same@example.test', email: 'same@example.test', balance: 100, status: 'active', role: 'user' }
  const xmAuth = { access_token: 'fixture-xm-access', access_expires_at: null, user: xmUser }
  const apiAuth = { access_token: 'fixture-api-access', refresh_token: 'fixture-api-refresh', expires_in: 3600, token_type: 'Bearer', user: apiUser }
  function reply(url, payload, cookie) {
    const response = Response.json(payload, cookie ? { headers: { 'set-cookie': cookie } } : undefined)
    Object.defineProperty(response, 'url', { value: url })
    return response
  }
  function rejected(url, api = false) {
    const response = Response.json(api ? { code: 401, message: 'Invalid email or password', data: null }
      : { success: false, message: '用户名或密码错误', data: null }, { status: 401 })
    Object.defineProperty(response, 'url', { value: url })
    return response
  }
  function deny(origin, route) {
    blocked.push({ origin, route })
    throw new Error('Network unavailable in isolated realm fixture')
  }
  // 星芒账号默认走直连，直连连不上才悄悄退回默认线路（yoyo 10-8）：两条线路后面是同一个站，照同一套答。
  const xmOrigins = ['https://xm-direct.solov.cc', 'https://xm.solov.cc']
  const serveRequest = async (input, init) => {
    const raw = typeof input === 'string' ? input : input.url ?? String(input)
    const url = new URL(raw)
    const method = init.method ?? 'GET'
    const route = url.pathname
    const headers = new Headers(init.headers)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
    const xm = (data, cookie) => reply(raw, { success: true, message: '', data }, cookie)
    const api = (data) => reply(raw, { code: 0, data })
    if (xmOrigins.includes(url.origin)) {
      if (headers.get('authorization')?.includes('fixture-api')) throw new Error('Cross-domain bearer leak')
      if (route === '/api/status') return xm({ system_name: 'Fixture NewAPI', version: 'fixture', setup: true,
        quota_per_unit: 500000, quota_display_type: 'USD', usd_exchange_rate: 1,
        register_enabled: true, password_register_enabled: true, email_verification: false, turnstile_check: false })
      if (route === '/api/user/login') return body.password === 'fixture-shared-password-123'
        ? xm(xmAuth, 'refresh_token=fixture-xm-cookie; HttpOnly; Path=/') : rejected(raw)
      if (route === '/api/user/auth/refresh') return xm(xmAuth, 'refresh_token=fixture-xm-restored; HttpOnly; Path=/')
      // 显式退出时主进程会尽力通知服务端注销这台设备（全面检测 Q11）。
      if (route === '/api/user/auth/logout' && method === 'POST') return xm(null)
      if (route === '/api/user/self') return xm(xmUser)
      if (route === '/api/log/self') return xm({ items: [], total: 0, page: 1, page_size: 20 })
      if (route === '/api/log/self/stat') return xm({ quota: 0, rpm: 0, tpm: 0 })
      if (route === '/api/notice' || route === '/api/user-agreement' || route === '/api/privacy-policy') return xm('Fixture document')
      if (route === '/api/reset_password') return xm(null)
      if (route === '/api/user/self/groups') return xm(Object.fromEntries(Object.values(managedCliKeyProfiles).map((entry) => [entry.group, { desc: entry.group, ratio: 1 }])))
      if (route === '/api/token/' && method === 'GET') return xm({ items: keys.xm, total: keys.xm.length })
      if (route === '/api/token/' && method === 'POST') {
        keys.xm.push({ ...body, id: keys.xm.length + 1, user_id: 7, status: 1, used_quota: 0, created_time: 1700000000, accessed_time: 0, key: 'masked' })
        return xm(null)
      }
      const reveal = route.match(/^\/api\/token\/(\d+)\/key$/)
      if (reveal && method === 'POST') return xm({ key: `sk-fixture-xm-${reveal[1]}` })
    } else if (url.origin === 'https://api.solov.cc') {
      if (headers.has('cookie') || headers.has('new-api-user') || headers.get('authorization')?.includes('fixture-xm')) throw new Error('Cross-domain cookie leak')
      if (route === '/api/v1/settings/public') return api({ site_name: 'Fixture Sub2API', turnstile_enabled: false })
      if (route === '/api/v1/auth/login') {
        if (loginOutcome === 'two-factor') return api({ requires_2fa: true, temp_token: 'fixture-private-2fa-token' })
        return loginOutcome === 'success' && body.password === 'fixture-shared-password-123' ? api(apiAuth) : rejected(raw, true)
      }
      if (route === '/api/v1/auth/refresh') return api(apiAuth)
      if (route === '/api/v1/auth/me' || route === '/api/v1/user/profile') return api(apiUser)
      if (route === '/api/v1/groups/available') return api(groups)
      if (route === '/api/v1/keys' && method === 'GET') return api({ items: keys.api, total: keys.api.length })
      if (route === '/api/v1/keys' && method === 'POST') {
        const key = { ...body, id: keys.api.length + 1, user_id: 7, status: 'active', quota: 0, quota_used: 0,
          key: `sk-fixture-api-${keys.api.length + 1}`, created_at: '2026-09-01T00:00:00Z', expires_at: null, last_used_at: null }
        keys.api.push(key)
        return api(key)
      }
      const reveal = route.match(/^\/api\/v1\/keys\/(\d+)$/)
      if (reveal && method === 'GET') return api(keys.api.find((key) => key.id === Number(reveal[1])))
    }
    if ([...xmOrigins, 'https://api.solov.cc'].includes(url.origin) && route === '/v1/models') {
      return reply(raw, { object: 'list', data: ['gpt-5.6-sol', 'gemini-3.7-flash', 'gpt-image-2'].map((id) => ({ id, object: 'model' })) })
    }
    return deny(url.origin, route)
  }
  // Each request records how it ended instead of the evidence file asserting the
  // outcome afterwards: a route that stops being mocked has to surface as a
  // refusal rather than still counting as one the fixture answered (T-G8).
  const fetchMock = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input))
    const record = { origin: url.origin, route: url.pathname, method: init.method ?? 'GET', outcome: 'denied' }
    calls.push(record)
    const response = await serveRequest(input, init)
    record.outcome = 'served'
    return response
  }
  net.fetch = fetchMock
  globalThis.fetch = fetchMock
  // 要拿到跳转本身（redirect: 'manual'）的请求，main.ts 让它们走 net.request（manual-redirect-fetch.ts，#1064）。
  // 打到两个站的照样交给上面那套答复（Set-Cookie 照 Electron 交成数组），别的地址照旧当场拒绝。
  const { EventEmitter } = require('node:events')
  const { PassThrough } = require('node:stream')
  net.request = (options) => {
    const target = typeof options === 'string' ? options : options.url
    if (![...xmOrigins, 'https://api.solov.cc'].includes(new URL(target).origin)) return deny('electron-net', 'request')
    const request = new EventEmitter()
    const headers = new Headers()
    const chunks = []
    let aborted = false
    request.setHeader = (name, value) => { headers.set(name, value) }
    request.write = (chunk) => { chunks.push(Buffer.from(chunk)) }
    request.abort = () => { aborted = true }
    request.end = () => {
      const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined
      fetchMock(target, { method: options.method ?? 'GET', headers, body }).then(async (response) => {
        const bytes = Buffer.from(await response.arrayBuffer())
        if (aborted) return
        const head = {}
        for (const [name, value] of response.headers) head[name] = name === 'set-cookie' ? response.headers.getSetCookie() : value
        const message = Object.assign(new PassThrough(), { statusCode: response.status, statusMessage: response.statusText, headers: head })
        request.emit('response', message)
        message.end(bytes)
      }, (error) => { if (!aborted) request.emit('error', error) })
    }
    return request
  }
  shell.openExternal = async () => deny('external-browser', 'open')
  for (const protocol of ['node:http', 'node:https']) {
    const transport = require(protocol)
    transport.request = () => deny(protocol, 'request')
    transport.get = () => deny(protocol, 'get')
  }
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
      rendererBlocked.push(new URL(details.url).origin)
      callback({ cancel: true })
    })
  })
  globalThis.__realmSmoke = {
    setLoginOutcome: (value) => { loginOutcome = value },
    isolation: async () => {
      if (net.fetch !== fetchMock || globalThis.fetch !== fetchMock) throw new Error('Fixture fetch isolation changed')
      const denied = []
      const probes = {
        globalFetch: () => globalThis.fetch('https://isolated.invalid/probe'),
        electronFetch: () => net.fetch('https://isolated.invalid/probe'),
        electronRequest: () => net.request('https://isolated.invalid/probe'),
        http: () => require('node:http').get('http://isolated.invalid/probe'),
        https: () => require('node:https').request('https://isolated.invalid/probe'),
        externalBrowser: () => shell.openExternal('https://isolated.invalid/probe'),
      }
      for (const [name, probe] of Object.entries(probes)) {
        try { await probe() } catch (error) {
          if (error.message !== 'Network unavailable in isolated realm fixture') throw error
          denied.push(name)
        }
      }
      return { denied, home: require('node:os').homedir(), userData: app.getPath('userData'), appHome: app.getPath('home') }
    },
    stats: () => ({ calls, blocked, rendererBlocked, groups: { xm: keys.xm.map((key) => key.group),
      api: keys.api.map((key) => groups.find((group) => group.id === key.group_id)?.name) } }),
  }
  // 两套包各认一种账号（yoyo 2026-12-04）：历史站那套是包里的 package.json 多一项 xingmangPackageSite: 'api'，
  // 主进程开机 require('../package.json') 读它。这里先替那次 require 放好一份带标记的，其余照原样。
  if (config.packageSite === 'api') {
    const Module = require('node:module')
    const manifestPath = require('node:path').join(config.projectRoot, 'package.json')
    const manifest = new Module(manifestPath, null)
    manifest.filename = manifestPath
    manifest.loaded = true
    manifest.exports = { ...JSON.parse(require('node:fs').readFileSync(manifestPath, 'utf8')), xingmangPackageSite: 'api' }
    require.cache[manifestPath] = manifest
  }
  require(config.entry)
}

let sandbox
let userHome
let userData
let bootstrap
let historyBootstrap
let env
let application
let currentProcessId
let stderr = ''
let stage = 'initial startup'
let isolationChecks = 0
let customerUiScans = 0
let applicationStarts = 0
const errors = []
const processIds = []

// A request the fixture must never route, because answering one would be the
// fixture paying for real generation. Declared once so the mid-run assertion and
// the measurement written into the evidence file cannot drift apart.
const generationRoute = /images\/generations|chat\/completions|\/responses|\/videos/

// T-G8, and the same treatment the other three evidence producers already got:
// this file used to be a wall of literal `true` written after the last
// assertion, which reads like a measurement once it is pasted into a review
// document. Two of them were not even verdicts — the request count and the
// "no paid generation" flag were constants with no counter behind them. Only a
// name pushed by the step that proved it reaches the evidence now, and every
// number in it is read back out of the fixture.
// 2026-12-04 起两套包各认一种账号（yoyo 定），一个程序里不再登两种账号、也不再在两种账号之间切换，
// 原来的 explicit-source-selection、saved-switch、remembered-routing 三项随之换成 package-bound-login、
// other-package-refused、other-package-not-restored：每套包只连它认的那个账号后端，另一种账号登不进去，
// 本机存着另一种账号时不恢复它、照平常显示欢迎页（yoyo 2026-12-04「照办」：不加提示屏，不提另一种账号）。
const expectedAssertions = ['dual-realm-login', 'package-bound-login', 'identical-credentials',
  'no-fallback-on-rejection', 'two-factor-preserves-session', 'source-bound-recovery', 'other-package-refused',
  'other-package-not-restored', 'platform-details-hidden', 'key-stores-separated', 'canvas-realm-events', 'restore-and-logout']
const passedAssertions = []

// Each restart launches a fresh Electron process with a fresh fixture, so the
// counters inside it only ever describe the instance currently running. Reading
// them once at the end would report the last of three as though it covered the
// whole run — the same "looks like a measurement but is not one" problem T-G8 is
// about. Every instance is folded in here before it is shut down instead.
const fixtureTotals = { served: 0, refused: 0, egressDenied: 0, generation: 0,
  rendererOrigins: new Set(), keyGroups: { solov: [], solovApi: [] } }

function recordPass(name) {
  // A typo would otherwise drop a name from the evidence with nothing failing.
  if (!expectedAssertions.includes(name)) throw new Error(`Unknown smoke assertion: ${name}`)
  if (!passedAssertions.includes(name)) passedAssertions.push(name)
}

function beginStage(label) {
  stage = label
  progress(label)
}

async function prepareSandbox() {
  await fs.access(path.join(projectRoot, 'dist', 'renderer-v2.flag'))
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'xingmang-realm-smoke-'))
  userHome = path.join(sandbox, 'home')
  userData = path.join(sandbox, 'user-data')
  bootstrap = path.join(sandbox, 'bootstrap.cjs')
  historyBootstrap = path.join(sandbox, 'bootstrap-history.cjs')
  await fs.mkdir(userHome)
  await fs.mkdir(userData)
  await fs.mkdir(reviewDirectory, { recursive: true })
  // A settings file without a workspace is not one the client ever wrote: it is
  // kept as found and never saved over (app-settings.ts), so a preference this
  // run writes later, closing without asking included, would not be read back.
  await fs.writeFile(path.join(userData, 'settings.json'), JSON.stringify({ version: 2, workspace: userHome, theme: 'dark',
    checkUpdatesOnStartup: false, runDiagnosticsOnStartup: false, crashReportingNoticeShown: true, usageStatsNoticeShown: true }), 'utf8')
  for (const [file, packageSite] of [[bootstrap, 'xm'], [historyBootstrap, 'api']]) {
    await fs.writeFile(file, `(${bootFixture.toString()})(${JSON.stringify({ userHome, userData, projectRoot, packageSite,
      entry: path.join(projectRoot, 'dist-electron/platform/entry.js'), catalog: path.join(projectRoot, 'dist-electron/catalog.js') })})\n`, 'utf8')
  }
  env = { ...process.env, HOME: userHome, USERPROFILE: userHome, APPDATA: path.join(sandbox, 'appdata'),
    LOCALAPPDATA: path.join(sandbox, 'local-appdata'), XINGMANG_RENDERER: '', VITE_DEV_SERVER_URL: '',
    XINGMANG_CODEX_HOME_OVERRIDE: path.join(userHome, '.codex'), XINGMANG_DISABLE_SINGLE_INSTANCE: '1', NODE_OPTIONS: '',
    XINGMANG_ONBOARDING_PREVIEW: '', XINGMANG_DASHBOARD_PREVIEW: '', XINGMANG_UPDATE_DEV: '' }
  delete env.ELECTRON_RUN_AS_NODE
}

// Playwright drives ElectronApplication.evaluate through the main process's
// Node inspector, and V8 can collect the inspector's promise wrapper while that
// process is busy. Windows runners hit it where macOS never does (#124, #128,
// #139). Everything routed through here either reads fixture state or repaints
// a window, so replaying one changes nothing; the single evaluation that drives
// the quit lifecycle stays out of it and is bounded without a retry.
//
// Every call routed through here now starts and settles in tasks of its own
// (mainProcessCallInOwnTask), which is what stops the collection: the third
// start of #934 and #939 lost all four replays below to it. The replays stay as
// the last line, so a collected line on one of these calls means something new.
//
// The replays back off rather than repeating on a fixed interval: what collects
// the wrapper is the main process being stalled, and a stall long enough to take
// one attempt is long enough to take three that follow 500ms apart. Run #236
// spent all three between 131.0s and 132.0s on one stall. Both the attempt count
// and the backoff come from the shared readiness budget, and every line below
// names the attempt and the wait so a CI log says how much patience was spent.
async function evaluateInMainProcess(label, body, argument) {
  let collected
  let backedOffMs = 0
  for (let attempt = 1; attempt <= collectedPromiseAttempts; attempt += 1) {
    try {
      return await withDeadline(`${label} (attempt ${attempt}/${collectedPromiseAttempts})`, stepBudgetMs,
        () => application.evaluate(mainProcessCallInOwnTask, { source: String(body), argument }))
    }
    catch (error) {
      if (!/Resulting promise was garbage collected/.test(String(error?.message))) throw error
      collected = error
      if (attempt === collectedPromiseAttempts) break
      const backoffMs = collectedPromiseBackoffFor(attempt)
      progress(`${label}: the inspector promise was collected on attempt ${attempt}/${collectedPromiseAttempts}, retrying in ${backoffMs}ms (${backedOffMs}ms of backoff spent so far)`)
      await new Promise((resolve) => setTimeout(resolve, backoffMs))
      backedOffMs += backoffMs
    }
  }
  throw new Error(`${label}: the inspector promise was collected on all ${collectedPromiseAttempts} attempts, spread over ${backedOffMs}ms of backoff`,
    { cause: collected })
}

function evaluateInRenderer(target, label, body, argument) {
  return withDeadline(label, stepBudgetMs, () => target.evaluate(body, argument))
}

function readFixtureStats() {
  return evaluateInMainProcess('fixture network statistics', () => globalThis.__realmSmoke.stats())
}

// Reads the running instance's counters and adds them to the run's totals. Every
// request the application made ends up in exactly one of served or refused, so a
// request that had escaped to a real site would have to be missing from both.
async function foldFixtureStats() {
  const stats = await readFixtureStats()
  fixtureTotals.served += stats.calls.filter((call) => call.outcome === 'served').length
  fixtureTotals.refused += stats.calls.filter((call) => call.outcome === 'denied').length
  fixtureTotals.egressDenied += stats.blocked.length
  fixtureTotals.generation += stats.calls.filter((call) => generationRoute.test(call.route)).length
  for (const origin of stats.rendererBlocked) fixtureTotals.rendererOrigins.add(origin)
  fixtureTotals.keyGroups.solov.push(...stats.groups.xm)
  fixtureTotals.keyGroups.solovApi.push(...stats.groups.api)
  return stats
}

function loginCallOrigins(stats) {
  return stats.calls.filter((call) => call.route.endsWith('/login'))
}

async function start(packageSite = 'xm') {
  progress(`launching the isolated fixture application (${packageSite === 'api' ? 'history-site' : 'main'} package)`)
  applicationStarts++
  application = await withDeadline('Electron launch', stepBudgetMs, () => electron.launch({
    cwd: projectRoot, args: [packageSite === 'api' ? historyBootstrap : bootstrap, `--user-data-dir=${userData}`], env, timeout: stepBudgetMs }))
  currentProcessId = application.process().pid
  if (currentProcessId) {
    processIds.push(currentProcessId)
    trackProcessIds([currentProcessId])
  }
  application.process().stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-64000) })
  progress('waiting for the first window')
  const page = await withDeadline('first window', stepBudgetMs, () => application.firstWindow({ timeout: stepBudgetMs }))
  page.on('pageerror', (error) => errors.push(error.message))
  await withDeadline('preload bridge', fixtureReadyTimeoutMs,
    () => page.waitForFunction(() => Boolean(window.xingmang), { timeout: fixtureReadyTimeoutMs }))
  assert.equal(path.resolve(await evaluateInMainProcess('user data path', ({ app }) => app.getPath('userData'))), path.resolve(userData))
  assert.ok(page.url().startsWith('xingmang://app/'))
  const isolated = await evaluateInMainProcess('network isolation probes', () => globalThis.__realmSmoke.isolation())
  assert.deepEqual(isolated.denied, ['globalFetch', 'electronFetch', 'electronRequest', 'http', 'https', 'externalBrowser'])
  assert.equal(path.resolve(isolated.home), path.resolve(userHome))
  assert.equal(path.resolve(isolated.appHome), path.resolve(userHome))
  assert.equal(path.resolve(isolated.userData), path.resolve(userData))
  isolationChecks++
  await evaluateInRenderer(page, 'initial account session', () => window.xingmang.getAccountSession())
  return page
}

// A start with a saved account is the one that restores the session and warms
// the home-page scan at the same time (#372). On an elevated Windows token that scan
// used to hold the main thread on synchronous Program Files ACL probes, so a
// window closed in those first seconds took longer than the close-race smoke's
// budget to exit. This start is deliberately not counted in applicationStarts:
// it closes before the isolation probes could run, and it never reaches a step
// that talks to the fixture beyond what start-up does on its own.
//
// Two budgets, because they measure different things. The window has to be gone
// within the close-race smoke's 5 seconds: that is what the user sees, and every
// step up to it runs on the main thread, so a wedged main thread fails it. The
// process then has longer to end: the quit path itself allows 2 seconds of
// cleanup and 2 more before it forces the exit, so a process-exit budget of 5
// seconds left a loaded runner under a second for Windows to tear the process
// down, and failed PRs that never touched start-up (#400).
const restoredCloseBudgetMs = 5_000
const restoredExitBudgetMs = 10_000
async function closeWhileRestoring(packageSite = 'xm') {
  progress('launching an instance that is closed while it restores the saved account')
  // The settings file seeded above says nothing about closing, and the default
  // is to ask: a modal dialog, not an exit. Only this start needs to quit on
  // close, so only it gets the preference, written onto whatever the earlier
  // starts left behind.
  const settingsPath = path.join(userData, 'settings.json')
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'))
  await fs.writeFile(settingsPath, JSON.stringify({ ...settings, closeBehavior: 'quit' }), 'utf8')
  const runtimeLogLinesBefore = (await fs.readFile(path.join(userData, 'logs/runtime.jsonl'), 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).length
  const instance = await withDeadline('Electron launch', stepBudgetMs, () => electron.launch({
    cwd: projectRoot, args: [packageSite === 'api' ? historyBootstrap : bootstrap, `--user-data-dir=${userData}`], env, timeout: stepBudgetMs }))
  const child = instance.process()
  if (child.pid) trackProcessIds([child.pid])
  try {
    const page = await withDeadline('first window', stepBudgetMs, () => instance.firstWindow({ timeout: stepBudgetMs }))
    await withDeadline('preload bridge', fixtureReadyTimeoutMs,
      () => page.waitForFunction(() => Boolean(window.xingmang), { timeout: fixtureReadyTimeoutMs }))
    // Wait for the restore itself to land so the forced exit cannot interrupt a
    // credential rotation the next start depends on. The scan warmed alongside
    // it is still running at this point on a Windows runner.
    await expect.poll(() => withDeadline('restored session', stepBudgetMs,
      () => page.evaluate(() => window.xingmang.getAccountSession())).then((state) => state.authenticated === true),
    { timeout: fixtureReadyTimeoutMs }).toBe(true)
    // How long a trivial main-process round trip takes right before the close:
    // a main thread stuck in synchronous work shows up here, not in the close.
    const pingStartedAt = Date.now()
    const mainPingMs = await withDeadline('main-process ping', stepBudgetMs, () => instance.evaluate(() => 1))
      .then(() => `${Date.now() - pingStartedAt}ms`, (error) => {
        // Evidence only: a collected answer says nothing about the main thread.
        if (!/Resulting promise was garbage collected/.test(String(error?.message))) throw error
        return 'unknown (answer collected)'
      })
    let closeRequestedAt = 0
    let exitedAlready = false
    const windowClosed = new Promise((resolve) => page.once('close', () => resolve(Date.now() - closeRequestedAt)))
    const exited = new Promise((resolve) => child.once('exit', (code) => {
      exitedAlready = true
      resolve({ code, closeLatency: Date.now() - closeRequestedAt })
    }))
    const debuggerOnly = whenOnlyDebuggerHoldsProcess(child)
    // The close is scheduled rather than run inside the evaluation, so the
    // evaluation answers before app.quit() can tear the inspector down. An
    // answer that never comes back ("Resulting promise was garbage collected",
    // which this fixture hits routinely) does not prove the close ran: the first
    // CI run of this check swallowed exactly that and then waited on a window
    // nobody had asked to close. So it is retried, and a second close on a
    // window that is already quitting is a no-op in the lifecycle.
    let closeScheduled = false
    for (let attempt = 1; attempt <= collectedPromiseAttempts && !closeScheduled && !exitedAlready; attempt += 1) {
      closeRequestedAt = Date.now()
      try {
        closeScheduled = await withDeadline(`close request (attempt ${attempt}/${collectedPromiseAttempts})`, stepBudgetMs,
          () => instance.evaluate(({ BrowserWindow }) => {
            const window = BrowserWindow.getAllWindows()[0]
            if (!window || window.isDestroyed()) return false
            setTimeout(() => { if (!window.isDestroyed()) window.close() }, 0)
            return true
          }))
        if (!closeScheduled) throw new Error('the main window was gone before the close request')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/Target|closed|destroyed/i.test(message) && !/garbage collected/.test(message)) break
        if (!/Resulting promise was garbage collected/.test(message) || attempt === collectedPromiseAttempts) throw error
        progress(`close request: the inspector promise was collected on attempt ${attempt}/${collectedPromiseAttempts}, asking again`)
      }
    }
    const windowLatency = await Promise.race([windowClosed, new Promise((resolve) => setTimeout(() => resolve(null), restoredCloseBudgetMs))])
    // The exit budget is the application's. It ends at the exit, or where only
    // Playwright's inspector connection is left keeping the process alive: on a
    // busy runner that connection alone has held a finished process past 10 s
    // (main at fc90ce8), with the window gone 701 ms after the request.
    const applicationDone = Promise.race([exited.then(() => Date.now()), debuggerOnly]).then((at) => at - closeRequestedAt)
    const doneLatency = windowLatency === null
      ? null
      : await Promise.race([applicationDone, new Promise((resolve) => setTimeout(() => resolve(null), Math.max(0, closeRequestedAt + restoredExitBudgetMs - Date.now())))])
    if (doneLatency === null) {
      // Without this the failure only says "too slow"; whether the main thread
      // is wedged, the window is still up, or quit is waiting on something is
      // what decides the fix.
      const state = await withDeadline('main-process state after the close budget', 3_000, () => instance.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((window) => ({ destroyed: window.isDestroyed(), visible: !window.isDestroyed() && window.isVisible() }))))
        .then((windows) => JSON.stringify(windows), (error) => `main process did not answer: ${error instanceof Error ? error.message : String(error)}`)
      const runtimeLog = await fs.readFile(path.join(userData, 'logs/runtime.jsonl'), 'utf8').catch(() => '')
      const recent = runtimeLog.split(/\r?\n/).slice(runtimeLogLinesBefore).filter(Boolean).map((line) => {
        try {
          const entry = JSON.parse(line)
          return `${entry.timestamp} ${entry.level} ${entry.source}/${entry.event}${entry.detail?.durationMs !== undefined ? ` ${entry.detail.durationMs}ms` : ''}${entry.event === 'cli.execution-mode' ? ` ${JSON.stringify(entry.detail)}` : ''}`
        } catch {
          return line.slice(0, 200)
        }
      })
      progress(`close request at ${new Date(closeRequestedAt).toISOString()}, main-process ping before it ${mainPingMs}, window ${windowLatency === null ? `still up after ${restoredCloseBudgetMs}ms` : `gone ${windowLatency}ms after the request`}, windows now ${state}`)
      progress(`runtime log since this launch:\n${recent.slice(-120).join('\n')}`)
    }
    assert.ok(windowLatency !== null, 'closing the window while the saved account restores must not wait on the start-up scan')
    assert.ok(doneLatency !== null, `the application must finish quitting within ${restoredExitBudgetMs}ms of the close request once the window is gone`)
    const result = await withDeadline('inspector release after the application quit', debuggerReleaseBudgetMs, () => exited)
    assert.equal(result.code, 0)
    progress(`window gone ${windowLatency}ms, application done ${doneLatency}ms and process ended ${result.closeLatency}ms after the request (main-process ping before it ${mainPingMs})`)
  } finally {
    await withDeadline('main process exit', 20_000, () => instance.evaluate(({ app }) => app.exit(0))).catch(() => undefined)
    await withDeadline('close', 20_000, () => instance.close()).catch(() => undefined)
    if (child.pid) releaseProcessIds([child.pid])
  }
}

async function stop() {
  if (!application) return
  // Named after the stage it interrupts: a failure anywhere above unwinds
  // through here, so a bare 'stopping' would overwrite the failing step in the
  // runtime's report with the cleanup that merely followed it.
  progress(`shutting down after ${stage}`)
  // Bounded but never retried: this drives the quit lifecycle, so a replay
  // would be asking an application that already exited to exit again.
  await withDeadline('main process exit', stepBudgetMs, () => application.evaluate(({ app }) => app.exit(0))).catch(() => undefined)
  await withDeadline('close', 20_000, () => application.close()).catch(() => undefined)
  if (currentProcessId) releaseProcessIds([currentProcessId])
  currentProcessId = undefined
  application = undefined
}

async function assertCustomerUi(page) {
  assert.doesNotMatch(await page.locator('body').innerText(), /new[ -]?api|sub2api|xm(?:-direct)?\.solov\.cc|api\.solov\.cc/i)
  customerUiScans++
  recordPass('platform-details-hidden')
}
// 本机存着另一种账号时照平常显示欢迎页：标题、按钮跟没登录过一样，一个字都不提另一种账号（yoyo 2026-12-04「照办」）。
async function assertOrdinaryWelcome(page, other) {
  const welcome = page.getByTestId('welcome-page')
  await welcome.waitFor({ timeout: fixtureReadyTimeoutMs })
  assert.equal(await welcome.locator('h1').innerText(), '安装即用的\nAI 编程工具')
  assert.equal(await page.getByTestId('welcome-login').innerText(), '登录')
  assert.doesNotMatch(await welcome.innerText(), other)
}
// 每套包的登录框只登它认的那种账号，没有账号来源可选（yoyo 2026-12-04）。
async function assertPackageLoginForm(page, siteId) {
  await page.getByTestId('login-dialog').getByRole('heading', { name: siteId === 'solov' ? '登录星芒账号' : '登录历史账号', exact: true })
    .waitFor({ timeout: fixtureReadyTimeoutMs })
  assert.equal(await page.getByTestId('auth-source').count(), 0)
  assert.equal(await page.getByTestId('auth-source-expand').count(), 0)
}
async function openLoginWithUi(page) {
  await page.getByRole('button', { name: '登录', exact: true }).click({ timeout: fixtureReadyTimeoutMs })
  const dialog = page.getByTestId('login-dialog')
  const accountLogin = page.getByRole('button', { name: '登录账号', exact: true })
  await dialog.or(accountLogin).first().waitFor({ state: 'visible', timeout: fixtureReadyTimeoutMs })
  if (!await dialog.isVisible()) await accountLogin.click()
}
// 新账号登录后先盖一层开始引导，「稍后继续」在引导替账号核对 Key 时是灰的。夹具不答历史账号的直连线路，
// 程序起来 30 秒出头「自动」改走默认线路，界面重读设置后会再核对一轮 Key，按钮又灰下去几百毫秒。Playwright
// 的 click 先确认按钮能点、再发鼠标事件，按钮正好在这两步之间变灰，浏览器就把这次点击丢掉，click() 照样
// 返回；引导一直盖着，等不到登录后的界面（#530 两次、#942 一次，这一步都在第 29.7 秒前后开始）。所以点完
// 要看引导真的收起了，没收起就再点。
const startGuideCloseMs = 5_000
async function pauseStartGuide(page) {
  const pause = page.getByTestId('guide-pause')
  const deadline = Date.now() + fixtureReadyTimeoutMs
  let clicks = 0
  while (await pause.count()) {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error(`the start guide stayed open through ${clicks} clicks on 稍后继续 within ${fixtureReadyTimeoutMs}ms`)
    if (clicks) progress(`the start guide is still open after click ${clicks} on 稍后继续, clicking again`)
    await pause.click({ timeout: left })
    clicks += 1
    // Never hand Playwright a zero: it reads that as no timeout at all.
    await pause.waitFor({ state: 'detached', timeout: Math.max(1, Math.min(deadline - Date.now(), startGuideCloseMs)) }).catch(() => undefined)
  }
}
async function loginWithUi(page, siteId) {
  await assertPackageLoginForm(page, siteId)
  await page.getByTestId('login-account').fill('same@example.test')
  await page.getByTestId('login-password').fill('fixture-shared-password-123')
  await page.getByTestId('login-remember').check()
  await page.getByTestId('auth-agree').check()
  await assertCustomerUi(page)
  await evaluateInMainProcess('raise the fixture window', ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
    window?.show()
    window?.focus()
  })
  await evaluateInRenderer(page, 'settle two animation frames',
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const capture = await evaluateInMainProcess('capture the login window', async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL().startsWith('xingmang://app/'))
    if (!window) throw new Error('Main fixture window is unavailable')
    return (await window.capturePage()).toPNG().toString('base64')
  })
  await fs.writeFile(path.join(reviewDirectory, `login-${siteId}.png`), Buffer.from(capture, 'base64'))
  await page.getByTestId('login-submit').click()
  await page.getByTestId('login-dialog').waitFor({ state: 'hidden', timeout: fixtureReadyTimeoutMs })
  await expect.poll(() => evaluateInRenderer(page, 'account session after login', () => window.xingmang.getAccountSession()),
    { timeout: fixtureReadyTimeoutMs }).toMatchObject({ authenticated: true, siteId, account: { userId: 7 } })
  await pauseStartGuide(page)
  // 侧栏账号卡登录后读屏念「个人中心：名字…」，没登录时念「登录」。
  await page.getByRole('button', { name: /^个人中心：/ }).waitFor({ timeout: fixtureReadyTimeoutMs })
  // The UI performs the first sync; explicitly repeating it checks reuse.
  const synchronized = await evaluateInRenderer(page, 'managed CLI key sync', () => window.xingmang.syncManagedCliKeys())
  assert.deepEqual(synchronized.failed, [])
  assert.equal(synchronized.storageWarning, undefined)
  const profile = await evaluateInRenderer(page, 'account profile', () => window.xingmang.getAccountProfile())
  assert.equal(profile.userId, 7)
  assert.equal(profile.email, 'same@example.test')
  const balance = await evaluateInRenderer(page, 'account balance', () => window.xingmang.getAccountBalance())
  assert.equal(balance.displayAmount, 100)
  assert.equal(balance.quotaPerUnit, siteId === 'solov' ? 500000 : 1)
  await assertCustomerUi(page)
}
// v4 侧栏账号卡上没有「切换账号」了，它在个人中心「账号概览」底下那条「当前登录」上。
// 切换框里的东西都在框里找。
async function openAccountSwitcher(page) {
  await page.getByTestId('sidebar-account-open').click()
  await page.getByTestId('account-switch').click()
  const switcher = page.getByRole('dialog', { name: '切换账号', exact: true })
  await switcher.waitFor({ timeout: fixtureReadyTimeoutMs })
  return switcher
}
async function switchWithUi(page, origin) {
  const accounts = await evaluateInRenderer(page, 'saved accounts', () => window.xingmang.listSavedAccounts())
  const target = accounts.find((account) => account.origin === origin)
  assert.ok(target)
  const switcher = await openAccountSwitcher(page)
  await assertCustomerUi(page)
  const row = switcher.getByTestId(`saved-account-row-${target.id}`)
  await row.getByRole('button', { name: '切换', exact: true }).click()
  await switcher.getByTestId('saved-accounts-list').waitFor({ state: 'hidden', timeout: fixtureReadyTimeoutMs })
}

async function main() {
  progress('preparing the isolated fixture state')
  await prepareSandbox()
  try {
    let page = await start()
    beginStage('new-api UI login')
    await openLoginWithUi(page)
    await loginWithUi(page, 'solov')
    beginStage('open an existing canvas in the main package')
    const canvasOpened = application.waitForEvent('window')
    await evaluateInRenderer(page, 'open the canvas window', () => window.xingmang.openCanvasWindow())
    const canvas = await withDeadline('canvas window', stepBudgetMs, () => canvasOpened)
    await withDeadline('canvas url', fixtureReadyTimeoutMs, () => canvas.waitForURL('xingmang-canvas://app/**', { timeout: fixtureReadyTimeoutMs }))
    await withDeadline('canvas host bridge', fixtureReadyTimeoutMs,
      () => canvas.waitForFunction(() => Boolean(window.xingmangCanvasHost), { timeout: fixtureReadyTimeoutMs }))
    await evaluateInRenderer(canvas, 'subscribe to canvas account changes', () => {
      window.__realmEvents = []
      window.xingmangCanvasHost.onAccountChange((event) => window.__realmEvents.push(event))
    })
    beginStage('the main package refuses a historical login')
    // The add-account form has no historical source to pick, and the main process
    // refuses one asked for by hand before any request leaves the machine.
    await (await openAccountSwitcher(page)).getByTestId('account-add').click()
    await assertPackageLoginForm(page, 'solov')
    await page.getByTestId('login-cancel').click()
    await page.getByTestId('login-dialog').waitFor({ state: 'hidden', timeout: fixtureReadyTimeoutMs })
    const mainSession = await evaluateInRenderer(page, 'session before the historical login', () => window.xingmang.getAccountSession())
    const loginsBeforeRefusal = loginCallOrigins(await readFixtureStats()).length
    const refusal = await evaluateInRenderer(page, 'historical login in the main package', async () => {
      try {
        await window.xingmang.loginAccount({ username: 'same@example.test', password: 'fixture-shared-password-123', siteId: 'solov-api' })
        return ''
      } catch (error) { return error.message }
    })
    assert.match(refusal, /本软件不支持该账号/)
    assert.deepEqual(loginCallOrigins(await readFixtureStats()).slice(loginsBeforeRefusal), [])
    assert.deepEqual(await evaluateInRenderer(page, 'session after the refused login', () => window.xingmang.getAccountSession()), mainSession)
    assert.deepEqual(await evaluateInRenderer(canvas, 'canvas realm events after the refusal', () => window.__realmEvents), [])
    recordPass('other-package-refused')
    beginStage('main account recovery')
    await evaluateInRenderer(page, 'password recovery on the official site', () => window.xingmang.sendPasswordResetCode('same@example.test', 'solov'))
    assert.equal((await readFixtureStats()).calls
      .filter((call) => call.route === '/api/reset_password' && call.origin === 'https://xm-direct.solov.cc').length, 1)
    // Both instances' key stores are checked after the history package has run.
    await foldFixtureStats()
    await stop()

    beginStage('history package with the main account stored')
    page = await start('api')
    // The stored main account is not restored here: the ordinary welcome page
    // shows, nothing on it names the stored account, and the record stays.
    await assertOrdinaryWelcome(page, /星芒账号|专用版|下载/)
    await expect.poll(() => evaluateInRenderer(page, 'session with the other package account stored', () => window.xingmang.getAccountSession()),
      { timeout: fixtureReadyTimeoutMs }).toMatchObject({ authenticated: false, account: null, siteId: 'solov-api' })
    assert.deepEqual(await evaluateInRenderer(page, 'saved accounts the history package lists', () => window.xingmang.listSavedAccounts()), [])
    await assertCustomerUi(page)
    recordPass('other-package-not-restored')
    const historyCanvasOpened = application.waitForEvent('window')
    await evaluateInRenderer(page, 'open the canvas window signed out', () => window.xingmang.openCanvasWindow())
    const historyCanvas = await withDeadline('canvas window', stepBudgetMs, () => historyCanvasOpened)
    await withDeadline('canvas host bridge', fixtureReadyTimeoutMs,
      () => historyCanvas.waitForFunction(() => Boolean(window.xingmangCanvasHost), { timeout: fixtureReadyTimeoutMs }))
    await evaluateInRenderer(historyCanvas, 'subscribe to canvas account changes', () => {
      window.__realmEvents = []
      window.xingmangCanvasHost.onAccountChange((event) => window.__realmEvents.push(event))
    })
    beginStage('sub2api UI login')
    await page.getByTestId('welcome-login').click()
    await assertPackageLoginForm(page, 'solov-api')
    const originalSession = await evaluateInRenderer(page, 'session before the historical login', () => window.xingmang.getAccountSession())
    await page.getByTestId('login-account').fill('same@example.test')
    await page.getByTestId('login-password').fill('fixture-shared-password-123')
    await page.getByTestId('auth-agree').check()
    for (const outcome of ['rejected', 'two-factor']) {
      beginStage(`historical login ${outcome}`)
      const before = loginCallOrigins(await readFixtureStats()).length
      await evaluateInMainProcess('select the fixture login outcome',
        (_electron, value) => globalThis.__realmSmoke.setLoginOutcome(value), outcome)
      await page.getByTestId('login-submit').click()
      await page.getByTestId('auth-error').filter({ hasText: outcome === 'two-factor' ? '双重验证' : '账号或密码' }).waitFor()
      assert.deepEqual(await evaluateInRenderer(page, 'session after a refused login', () => window.xingmang.getAccountSession()), originalSession)
      const attempts = loginCallOrigins(await readFixtureStats())
      assert.deepEqual(attempts.slice(before).map((call) => call.origin), ['https://api.solov.cc'])
      assert.equal(await page.getByTestId('login-password').inputValue(), 'fixture-shared-password-123')
      recordPass(outcome === 'two-factor' ? 'two-factor-preserves-session' : 'no-fallback-on-rejection')
    }
    await evaluateInMainProcess('restore the fixture login outcome', () => globalThis.__realmSmoke.setLoginOutcome('success'))
    beginStage('historical account recovery isolation')
    await page.getByTestId('login-forgot').click()
    await page.getByTestId('forgot-official-help').waitFor()
    assert.equal(await page.getByTestId('forgot-send').count(), 0)
    await page.getByTestId('forgot-back-login').click()
    beginStage('sub2api UI login')
    await loginWithUi(page, 'solov-api')
    const historyLoginCalls = loginCallOrigins(await readFixtureStats())
    assert.deepEqual(historyLoginCalls.map((call) => call.origin), ['https://api.solov.cc', 'https://api.solov.cc', 'https://api.solov.cc'])
    // Both realms have now accepted the same identifier and the same password,
    // each one in the package that takes it and nowhere else.
    recordPass('dual-realm-login')
    recordPass('identical-credentials')
    recordPass('package-bound-login')
    for (const explicit of [true, false]) {
      const rejectedRecovery = await evaluateInRenderer(page, 'refused password recovery', async (selected) => {
        try {
          await window.xingmang.sendPasswordResetCode('same@example.test', selected ? 'solov-api' : undefined)
          return false
        } catch (error) { return error.message.includes('所选账号暂不支持') }
      }, explicit)
      assert.equal(rejectedRecovery, true)
    }
    assert.equal((await readFixtureStats()).calls.some((call) => call.route === '/api/reset_password'), false)
    recordPass('source-bound-recovery')
    await expect.poll(() => evaluateInRenderer(historyCanvas, 'latest canvas realm event', () => window.__realmEvents.at(-1)),
      { timeout: fixtureReadyTimeoutMs }).toMatchObject({ siteId: 'solov-api', userId: 7 })
    const canvasGroups = await evaluateInRenderer(historyCanvas, 'canvas groups', () => window.xingmangCanvasHost.listGroups())
    assert.ok(canvasGroups.some((group) => group.name === 'Codex_pro'))
    recordPass('canvas-realm-events')
    const summaries = await evaluateInRenderer(page, 'saved account summaries', () => window.xingmang.listSavedAccounts())
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].origin, 'https://api.solov.cc')
    assert.equal(summaries[0].userId, 7)
    assert.doesNotMatch(JSON.stringify(summaries), /fixture-(xm|api)|cookie|accessToken|refreshToken/)
    const stats = await foldFixtureStats()
    // Gemini CLI 下线后只替三家签 Key，两个站都不再要 Gemini 分组；历史账号的画图技能另签出图分组那一把（#2364）。
    assert.deepEqual(new Set(stats.groups.api), new Set(['Codex_pro', 'Claude-MAX(不限客户端)', 'grok-heavy', 'GPT-image2']))
    assert.equal(stats.groups.api.length, 4)
    // The image skill writes the historical account's own key toward the historical line, without a Codex key.
    const historySkillPath = path.join(userHome, '.agents', 'skills', 'images', 'config.json')
    const readHistorySkill = () => fs.readFile(historySkillPath, 'utf8').then((raw) => JSON.parse(raw), () => null)
    await expect.poll(readHistorySkill, { timeout: fixtureReadyTimeoutMs })
      .toMatchObject({ baseUrl: 'https://api.solov.cc', group: 'GPT-image2', apiKey: expect.stringMatching(/^sk-/) })
    const historySkill = await readHistorySkill()
    assert.equal(historySkill.codexApiKey, undefined)
    assert.equal(stats.groups.xm.length, 0)
    assert.deepEqual(new Set(fixtureTotals.keyGroups.solov).size, 3)
    assert.deepEqual(stats.calls.filter((call) => generationRoute.test(call.route)), [])
    await fs.access(path.join(userData, 'managed-cli-keys.dat'))
    await fs.access(path.join(userData, 'realms/api-account/managed-cli-keys.dat'))
    recordPass('key-stores-separated')
    beginStage('close while the saved account restores')
    await stop()
    await closeWhileRestoring('api')
    beginStage('restart with sub2api active')
    page = await start('api')
    assert.equal((await evaluateInRenderer(page, 'restored session', () => window.xingmang.getAccountSession())).siteId, 'solov-api')
    assert.equal((await evaluateInRenderer(page, 'restored saved accounts', () => window.xingmang.listSavedAccounts())).length, 1)
    beginStage('the main package with the historical account active')
    await foldFixtureStats()
    await stop()
    // The old historical customer's first start on the main package: the
    // historical account is not restored, and the stored main account is not
    // promoted in its place either.
    page = await start()
    await assertOrdinaryWelcome(page, /历史|专用版|下载/)
    await expect.poll(() => evaluateInRenderer(page, 'main package session with the historical account active', () => window.xingmang.getAccountSession()),
      { timeout: fixtureReadyTimeoutMs }).toMatchObject({ authenticated: false, account: null, siteId: 'solov' })
    const mainSaved = await evaluateInRenderer(page, 'saved accounts the main package lists', () => window.xingmang.listSavedAccounts())
    assert.deepEqual(mainSaved.map((entry) => entry.origin), ['https://xm.solov.cc'])
    await assertCustomerUi(page)
    beginStage('logout and restart')
    await foldFixtureStats()
    await stop()
    page = await start('api')
    await evaluateInRenderer(page, 'logout', () => window.xingmang.logoutAccount())
    await foldFixtureStats()
    await stop()
    page = await start('api')
    const afterLogoutSession = await evaluateInRenderer(page, 'session after logout', () => window.xingmang.getAccountSession())
    assert.equal(afterLogoutSession.authenticated, false)
    assert.deepEqual(await evaluateInRenderer(page, 'saved accounts after logout', () => window.xingmang.listSavedAccounts()), [])
    recordPass('restore-and-logout')
    beginStage('preferred backend after logout and restart')
    await openLoginWithUi(page)
    await expect.poll(() => page.getByTestId('login-password').inputValue().then((value) => value === 'fixture-shared-password-123'),
      { timeout: fixtureReadyTimeoutMs }).toBe(true)
    await expect(page.getByTestId('login-remember')).toBeChecked()
    await loginWithUi(page, 'solov-api')
    const preferredLoginCalls = loginCallOrigins(await readFixtureStats())
    assert.deepEqual(preferredLoginCalls.map((call) => call.origin), ['https://api.solov.cc'])
    await evaluateInRenderer(page, 'final logout', () => window.xingmang.logoutAccount())
    assert.deepEqual(errors, [])
    // The third instance's fold, which completes the run's totals.
    const finalStats = await foldFixtureStats()
    assert.deepEqual(finalStats.calls.filter((call) => generationRoute.test(call.route)), [],
      'the fixture must never route a paid generation request')
    assert.equal(fixtureTotals.generation, 0, 'no instance may route a paid generation request')
    // Keeps a future edit from starting the application without proving, in that
    // process, that every network transport is still closed.
    assert.equal(isolationChecks, applicationStarts, 'every application start must run the isolation probes')
    // A run that quietly stopped reaching a step would otherwise ship a shorter
    // list and still exit 0.
    assert.deepEqual([...passedAssertions].sort(), [...expectedAssertions].sort())
    const result = {
      passedAssertions,
      // Every number here was counted during the run, summed over all three
      // application instances. "Refused" is the fixture's normal answer to any
      // route it does not mock, not a failure; what matters is that answered
      // plus refused is every HTTP request the application made, so a request
      // that had escaped to a real site would be missing from both.
      // egressAttemptsDenied additionally covers the non-fetch transports the
      // fixture replaces with a refusal.
      measured: {
        applicationStarts,
        requestsAnsweredByFixture: fixtureTotals.served,
        requestsRefusedByFixture: fixtureTotals.refused,
        egressAttemptsDenied: fixtureTotals.egressDenied,
        rendererOriginsBlocked: [...fixtureTotals.rendererOrigins],
        generationRequests: fixtureTotals.generation,
        isolationProbeRuns: isolationChecks,
        customerUiScans,
        managedKeyGroups: fixtureTotals.keyGroups,
      },
      fixtureProcessIds: processIds,
    }
    await fs.writeFile(resultPath, JSON.stringify(result, null, 2) + '\n', 'utf8')
    return result
  } catch (error) {
    console.error(`Realm smoke failed during: ${stage}`)
    const startupLog = await fs.readFile(path.join(userData, 'logs/startup-failure.log'), 'utf8').catch(() => '')
    const runtimeLog = await fs.readFile(path.join(userData, 'logs/runtime.jsonl'), 'utf8').catch(() => '')
    const recent = runtimeLog.split('\n').filter((line) => line.includes('"level":"error"')).slice(-6).join('\n')
    const diagnostics = `${stderr}\n${startupLog}\n${recent}`
      .replace(/(?:sk-)?fixture-(?:password|xm|api)[A-Za-z0-9_-]*/g, '[fixture-secret]')
      .replace(/((?:password|token|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    console.error(diagnostics)
    throw error
  } finally {
    await stop()
    const relative = path.relative(os.tmpdir(), sandbox)
    if (path.isAbsolute(relative) || relative.startsWith('..') || !path.basename(sandbox).startsWith('xingmang-realm-smoke-')) throw new Error('Invalid fixture cleanup root')
    await fs.rm(sandbox, { recursive: true, force: true })
  }
}

await run(main)
