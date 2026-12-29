import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import path from 'node:path'
import fs from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { createFixtureServer, observeFixtureBootstrap } from '../../../../e2e/harness.mjs'
import { openFixturePage } from '../../../../e2e/fixture-readiness.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const output = path.join(root, '.project-surgeon/audits/20260907-auth-v2')
let server
let browser
let base
before(async () => {
  await fs.mkdir(output, { recursive: true })
  ;({ server, origin: base } = await createFixtureServer({ root, configFile: false, esbuild: { jsx: 'automatic' } }))
  browser = await chromium.launch({ headless: true, executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
})
after(async () => { await browser?.close(); await server?.close() })
async function open(query = '', app = false) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.hostname !== '127.0.0.1') return route.abort()
    await route.continue()
  })
  const bootstrap = observeFixtureBootstrap(page, server)
  try {
    // Vite transforms the module graph on demand, so first paint can take seconds on
    // a cold Windows runner. Assertions like count() and getAttribute() do not retry,
    // so a test whose first statement is one of them reads an empty page and fails on
    // the value rather than on a timeout. Wait for the mount before handing the page over.
    //
    // Quality run 37146053083 (#806) lost this open outright: the request for
    // Splash.tsx failed with net::ERR_NO_BUFFER_SPACE, nothing mounted, and the one
    // navigation spent the whole budget on an empty page while the next login case
    // passed in a second. openFixturePage spends the same budget as up to three
    // navigations instead.
    await openFixturePage(page, `${base}/src/renderer-v2/${app ? 'testing/app.html' : 'features/auth/browser-fixture.html'}?${query}`,
      (timeout) => page.locator('#root > *').first().waitFor({ timeout }), { label: 'auth fixture' })
    return page
  } catch (error) {
    const evidence = await bootstrap.snapshot().catch(() => ({ diagnosticsUnavailable: true }))
    try { process.stderr.write(`[fixture-bootstrap] auth ${JSON.stringify(evidence)}\n`) } catch {}
    await page.close().catch(() => {})
    throw error
  } finally { try { bootstrap.dispose() } catch {} }
}

test('bootstrap diagnostics capture failed modules without fixture secrets or filesystem details', async () => {
  class DiagnosticPage extends EventEmitter {
    mainFrame() { return null }
    async evaluate() { return { readyState: 'complete', rootChildren: 0 } }
  }
  const page = new DiagnosticPage()
  const bootstrap = observeFixtureBootstrap(page, { environments: { client: { depsOptimizer: { metadata: { optimized: {}, discovered: {} } } } } })
  const privateValue = 'do-not-record-fixture-details'
  const request = { resourceType: () => 'script', url: () => `http://127.0.0.1:1234/node_modules/.vite/deps/react.js?private=${privateValue}`, failure: () => ({ errorText: `net::ERR_ABORTED ${privateValue}` }) }
  page.emit('request', request)
  page.emit('response', { request: () => request, status: () => 504, url: request.url, statusText: () => 'Outdated Optimize Dep' })
  page.emit('requestfailed', request)
  page.emit('pageerror', new TypeError(privateValue))
  page.emit('console', { type: () => 'error', text: () => `Failed to load module script ${privateValue}`, location: () => ({ url: `http://127.0.0.1:1234/@fs/${privateValue}` }) })
  const socket = new EventEmitter()
  page.emit('websocket', socket)
  socket.emit('framereceived', { payload: JSON.stringify({ type: 'full-reload', private: privateValue }) })
  const evidence = await bootstrap.snapshot()
  assert.equal(evidence.failedResponses, 1)
  assert.equal(evidence.requestFailures, 1)
  assert.equal(evidence.pageErrors, 1)
  assert.equal(evidence.fullReloads, 1)
  assert.equal(evidence.events.find(event => event.kind === 'module-http-error').outdatedOptimizeDep, true)
  assert.equal(JSON.stringify(evidence).includes(privateValue), false)
  bootstrap.dispose()
  assert.equal(page.listenerCount('response'), 0)
  assert.equal(socket.listenerCount('framereceived'), 0)
})
// Windows「对比度主题」（forced colors）会把作者写的 transparent 换成系统字色：底下那个原生输入框的字和占位字
// 就压在 6 个格子上重影。原生框要退出强制配色保持透明，当前格的金边和光标也得换成系统色画出来。
test('6-slot OTP keeps the native field invisible under Windows high contrast and still marks the current slot', async () => {
  const page = await open('scenario=register')
  try {
    await page.emulateMedia({ forcedColors: 'active' })
    const otp = page.getByTestId('register-code-otp')
    const input = page.getByTestId('register-code')
    await otp.waitFor()
    const paint = (pseudo) => input.evaluate((el, which) => getComputedStyle(el, which).color, pseudo)
    assert.equal(await paint('::placeholder'), 'rgba(0, 0, 0, 0)', 'the placeholder must not draw over the empty slots')
    await input.click()
    await page.keyboard.type('3fa')
    assert.equal(await paint(null), 'rgba(0, 0, 0, 0)', 'typed characters show only in the slots')
    await input.selectText()
    assert.equal(await paint('::selection'), 'rgba(0, 0, 0, 0)')
    await page.keyboard.press('End')
    const active = await otp.locator('.auth-otp-slot[data-active="true"]').evaluate((el) => {
      const style = getComputedStyle(el)
      const caret = el.querySelector('.auth-otp-caret')
      return { outline: style.outlineStyle, caret: caret ? getComputedStyle(caret).backgroundColor : null }
    })
    assert.equal(active.outline, 'solid', 'the current slot is marked without the box-shadow ring forced colors drops')
    const canvasText = await page.evaluate(() => {
      const probe = document.createElement('i')
      probe.style.color = 'CanvasText'
      document.body.append(probe)
      const value = getComputedStyle(probe).color
      probe.remove()
      return value
    })
    assert.equal(active.caret, canvasText, 'the blinking caret stays visible')
  } finally { await page.close() }
})
// 两套包各认一种账号、互不提对方（yoyo 2026-12-04）：历史账号的用例开历史站那套（packageSite=api），登录框里没有账号来源可选。
async function calls(page) { return page.evaluate(() => JSON.parse(document.documentElement.dataset.calls || '[]')) }

test('login preserves drafts through legal documents and only authenticates after explicit agreement', async () => {
  const page = await open()
  try {
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('login-submit').click()
    // 没勾协议：跟注册一样弹框问一句，不再只报一句红字；点「取消」什么都不发，勾也不替他打。
    const prompt = page.getByTestId('login-agree-prompt')
    await prompt.waitFor()
    assert.equal(await page.getByTestId('auth-error').count(), 0)
    assert.deepEqual(await calls(page), [])
    await prompt.getByRole('button', { name: '取消' }).click()
    await page.waitForFunction(() => document.querySelector('[data-testid="login-agree-prompt"]') === null)
    assert.equal(await page.getByTestId('auth-agree').isChecked(), false)
    assert.deepEqual(await calls(page), [])
    await page.getByTestId('auth-terms').click()
    await page.getByRole('heading', { name: 'Test Agreement' }).waitFor()
    await page.getByTestId('legal-document-close').click()
    assert.equal(await page.getByTestId('login-account').inputValue(), 'fixture-member')
    assert.equal(await page.getByTestId('login-password').inputValue(), 'fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-remember').check()
    await page.getByTestId('login-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).map((item) => item.method), ['login', 'remember', 'authenticated', 'notice'])
    assert.equal((await calls(page)).find((item) => item.method === 'notice').input, '欢迎回来，fixture-member')
  } finally { await page.close() }
})

test('logging in without ticking the agreement asks once in a prompt and goes on from 同意并登录', async () => {
  const page = await open()
  try {
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('login-submit').click()
    const prompt = page.getByTestId('login-agree-prompt')
    await prompt.waitFor()
    assert.equal((await prompt.getByRole('heading').innerText()).trim(), '登录前请阅读并同意《用户协议》和《隐私政策》。')
    assert.equal(await page.getByText('请先同意用户协议和隐私政策').count(), 0)
    // Reading an agreement from the prompt comes back to the prompt with the form intact.
    await page.getByTestId('login-agree-terms').click()
    await page.getByRole('heading', { name: 'Test Agreement' }).waitFor()
    await page.getByTestId('legal-document-close').click()
    await prompt.waitFor()
    assert.equal(await page.getByTestId('login-password').inputValue(), 'fixture-password')
    assert.deepEqual(await calls(page), [])
    await prompt.getByRole('button', { name: '同意并登录' }).click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).find((item) => item.method === 'login').input, { username: 'fixture-member', password: 'fixture-password', siteId: 'solov' })
  } finally { await page.close() }
  // 同意并登录 ticks the box for real: a failed login leaves it ticked, so the next try does not ask again.
  const failing = await open('fail=1')
  try {
    await failing.getByTestId('login-account').fill('person@example.test')
    await failing.getByTestId('login-password').fill('fixture-password')
    await failing.getByTestId('login-submit').click()
    await failing.getByTestId('login-agree-prompt').getByRole('button', { name: '同意并登录' }).click()
    await failing.getByTestId('auth-error').filter({ hasText: '账号或密码不正确' }).waitFor()
    assert.equal(await failing.getByTestId('auth-agree').isChecked(), true)
    await failing.getByTestId('login-submit').click()
    await failing.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls || '[]').filter((item) => item.method === 'login').length === 2)
    assert.equal(await failing.getByTestId('login-agree-prompt').count(), 0)
  } finally { await failing.close() }
})

test('registration status read retries once, names proxy software, and offers the retry on the same red line', async () => {
  const page = await open('scenario=register&statusFail=timeout&statusFailures=2')
  try {
    await page.getByTestId('register-status-loading').filter({ hasText: '正在重试' }).waitFor()
    await page.getByTestId('register-status-error').filter({ hasText: '如开启了加速器或代理软件，请先关闭' }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.statusSites), 'solov,solov')
    assert.equal(await page.getByTestId('register-submit').isDisabled(), true)
    // 连不上只在顶上说一次：「重新读取」在红字同一行的右边，按钮上方不再另写一行「需连接账号服务后才能…」。
    const line = page.locator('.auth-status-error')
    assert.equal(await line.getByTestId('register-status-retry').count(), 1)
    const text = await line.getByTestId('register-status-error').boundingBox()
    const retry = await line.getByTestId('register-status-retry').boundingBox()
    assert.ok(retry.x >= text.x + text.width - 1, 'the retry button sits to the right of the red text')
    assert.ok(retry.y < text.y + text.height && retry.y + retry.height > text.y, 'the retry button shares the red text line')
    assert.equal(await page.getByTestId('register-submit-hint').count(), 0)
    assert.equal(await page.getByText('需连接账号服务后才能', { exact: false }).count(), 0)
    await page.getByTestId('register-status-retry').click()
    await page.getByTestId('register-send-code').waitFor()
    assert.equal(await page.getByTestId('register-submit').isDisabled(), false)
  } finally { await page.close() }
})

test('registration status read says the computer is offline and reloads when the network returns', async () => {
  const page = await open('scenario=register&statusFail=offline')
  try {
    await page.getByTestId('register-status-error').filter({ hasText: '网络未连接' }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.statusSites), 'solov')
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await page.getByTestId('register-send-code').waitFor()
    assert.equal(await page.getByTestId('register-status-error').count(), 0)
  } finally { await page.close() }
})

test('registration preserves its completed result when the following real login attempt fails', async () => {
  const page = await open('scenario=register&fail=1')
  try {
    assert.equal(await page.getByTestId('register-email').getAttribute('placeholder'), '常用邮箱（如 QQ 邮箱）')
    await page.getByTestId('register-email').fill('person@163.com')
    assert.equal(await page.getByTestId('register-user').inputValue(), 'person')
    // v4：「获取验证码」放在邮箱框里面的右端。
    assert.equal(await page.getByTestId('register-email').locator('xpath=..').getByTestId('register-send-code').count(), 1)
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.getByText('请先点「获取验证码」，再填写邮件中的验证码', { exact: true }).waitFor()
    await page.getByTestId('auth-agree').uncheck()
    await page.getByTestId('register-send-code').click()
    await page.getByTestId('register-send-code').filter({ hasText: '秒后重发' }).waitFor()
    assert.equal(await page.getByTestId('register-send-code').isDisabled(), true)
    await page.getByTestId('register-user').fill('fixture-member')
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.getByText('请填写邮件中的验证码', { exact: true }).waitFor()
    // 表单 F8：邮件里的验证码是字母数字混着的，格子不再说「6 位数字」；大写、全角、夹着的空格提交前替他理顺。
    assert.equal(await page.getByTestId('register-code').getAttribute('placeholder'), '邮件里的 6 位验证码')
    // 提示字跟着等宽字体走时数字两边空出一大块（「邮件里的  6  位验证码」）：提示字跟旁边的普通框同一种字体，输进去的码照旧等宽。
    const fonts = await page.getByTestId('register-code').evaluate((el) => ({ value: getComputedStyle(el).fontFamily, placeholder: getComputedStyle(el, '::placeholder').fontFamily, plain: getComputedStyle(document.querySelector('[data-testid="register-user"]')).fontFamily }))
    assert.equal(fonts.placeholder, fonts.plain)
    assert.notEqual(fonts.value, fonts.plain)
    await page.getByTestId('register-code').fill(' ３ＦＡ 9C1 ')
    await page.getByTestId('register-submit').click()
    await page.getByTestId('login-dialog').waitFor()
    assert.equal(await page.getByTestId('login-account').inputValue(), 'fixture-member')
    assert.equal(await page.getByTestId('login-password').inputValue(), '')
    assert.deepEqual((await calls(page)).map((item) => item.method), ['verification', 'register', 'login'])
    assert.equal((await calls(page)).find((item) => item.method === 'register').input.verificationCode, '3fa9c1')
  } finally { await page.close() }
})

test('recovery validates reset links and keeps the generated password available after clipboard failure', async () => {
  const page = await open('scenario=recovery&copyFail=1')
  try {
    assert.equal(await page.getByTestId('forgot-email').getAttribute('placeholder'), 'name@example.com')
    await page.getByTestId('forgot-email').fill('person@gmail.com')
    await page.getByTestId('forgot-send').click()
    await page.getByTestId('forgot-token').fill('https://xm.solov.cc/reset?token=one&token=two')
    await page.getByTestId('forgot-reset').click()
    // 填错的红字挂在重置码那一格下面、框变红，跟注册框一样，不再是框外面单独一条红条。
    await page.waitForFunction(() => document.getElementById('forgot-token')?.getAttribute('aria-invalid') === 'true')
    assert.match(await fieldError(page, 'forgot-token'), /多个重置码/)
    assert.equal(await page.getByTestId('auth-error').count(), 0)
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset'])
    await page.getByTestId('forgot-token').fill('https://api.solov.cc/reset?token=one%2Btwo')
    assert.equal(await page.getByTestId('forgot-token').getAttribute('aria-invalid'), 'false')
    await page.getByTestId('forgot-reset').click()
    await page.waitForFunction(() => document.getElementById('forgot-token')?.getAttribute('aria-invalid') === 'true')
    assert.match(await fieldError(page, 'forgot-token'), /不属于所选账号来源/)
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset'])
    await page.getByTestId('forgot-token').fill('https://xm.solov.cc/reset?token=one%2Btwo')
    await page.getByTestId('forgot-reset').click()
    await page.getByTestId('forgot-use-temp').click()
    await page.getByTestId('forgot-new-password').waitFor()
    assert.equal(await page.getByTestId('forgot-new-password').getAttribute('type'), 'password')
    await page.getByTestId('forgot-copy-password').click()
    await page.getByTestId('auth-error').filter({ hasText: '手动复制' }).waitFor()
    assert.equal(await page.getByTestId('forgot-new-password').inputValue(), 'new-test-password')
    assert.equal(await page.getByTestId('forgot-new-password').getAttribute('type'), 'text')
    // v4：「用临时密码登录」直接拿找回邮箱和临时密码登录，不再先退回登录框。
    await page.getByTestId('forgot-finish').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('notice'))
    const recorded = await calls(page)
    assert.deepEqual(recorded.find((item) => item.method === 'reset').input, { email: 'person@gmail.com', token: 'one+two', siteId: 'solov' })
    assert.deepEqual(recorded.find((item) => item.method === 'login').input, { username: 'person@gmail.com', password: 'new-test-password', siteId: 'solov' })
    assert.equal(recorded.find((item) => item.method === 'notice').input, '已使用临时密码登录，请及时修改密码')
  } finally { await page.close() }
})

// 一格下面那句红字：Input 用 aria-describedby 指过去，按它读，不靠样式类名。
async function fieldError(page, testId) {
  return page.getByTestId(testId).evaluate((el) => (el.getAttribute('aria-describedby') || '').split(' ').filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim())
}

test('recovery says where the reset mail went above the code box and puts a missing field under its own box', async () => {
  const page = await open('scenario=recovery')
  try {
    assert.deepEqual(await page.locator('.auth-stepper li span').allInnerTexts(), ['填写邮箱', '输入重置码', '设置新密码'])
    await page.getByTestId('forgot-send').click()
    await page.waitForFunction(() => document.getElementById('forgot-email')?.getAttribute('aria-invalid') === 'true')
    assert.equal(await fieldError(page, 'forgot-email'), '请填写注册邮箱')
    assert.equal(await page.getByTestId('auth-error').count(), 0)
    assert.deepEqual(await calls(page), [])
    await page.getByTestId('forgot-email').fill('person@example.test')
    assert.equal(await page.getByTestId('forgot-email').getAttribute('aria-invalid'), 'false')
    await page.clock.install()
    await page.getByTestId('forgot-send').click()
    // 发到了哪个邮箱、收到以后做什么，写在输入框上面；按钮上方不再另挂一块灰底提示。
    const lead = page.getByTestId('forgot-sent-lead')
    await lead.waitFor()
    assert.equal((await lead.innerText()).trim(), '如 person@example.test 已注册，数分钟内将收到重置邮件。请将邮件中的重置码或链接粘贴到下方；如未收到，请检查垃圾邮件。')
    const leadBox = await lead.boundingBox()
    const tokenBox = await page.getByTestId('forgot-token').boundingBox()
    assert.ok(leadBox.y + leadBox.height <= tokenBox.y, 'the note sits above the code box')
    assert.equal(await page.getByTestId('auth-message').count(), 0)
    await page.getByTestId('forgot-reset').click()
    await page.waitForFunction(() => document.getElementById('forgot-token')?.getAttribute('aria-invalid') === 'true')
    assert.equal(await fieldError(page, 'forgot-token'), '请粘贴邮件里的重置码或链接')
    assert.equal(await page.getByTestId('auth-error').count(), 0)
    // 等冷却过了再点「重新发送」：下面说一句已重新发送，上面那句照旧。
    await page.clock.fastForward(61_000)
    await page.getByTestId('forgot-resend').filter({ hasText: '重新发送' }).waitFor()
    await page.getByTestId('forgot-resend').click()
    await page.getByTestId('auth-message').filter({ hasText: '重置邮件已重新发送。' }).waitFor()
    assert.equal(await lead.count(), 1)
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'send-reset'])
  } finally { await page.close() }
})

async function reachNewPasswordStep(page, email = 'person@example.test') {
  await page.getByTestId('forgot-email').fill(email)
  await page.getByTestId('forgot-send').click()
  await page.getByTestId('forgot-token').fill('a-valid-reset-token')
  await page.getByTestId('forgot-reset').click()
  // The step focuses its first field one frame after the request settles. Filling before
  // that lets the late focus pull the second field's text into the first one.
  await page.waitForFunction(() => document.activeElement?.id === 'forgot-set-password')
}

test('recovery lets the user set their own password and signs in without ever showing the temporary one', async () => {
  const page = await open('scenario=recovery')
  try {
    await reachNewPasswordStep(page)
    assert.equal(await page.getByTestId('forgot-new-password').count(), 0)
    assert.equal(await page.getByTestId('forgot-back-login').count(), 0)
    await page.getByTestId('forgot-set-password').fill('short')
    await page.getByTestId('forgot-set-confirm').fill('short')
    await page.getByTestId('forgot-set-submit').click()
    await page.getByText('新密码至少 8 位').waitFor()
    await page.getByTestId('forgot-set-password').fill('my-own-password')
    await page.getByTestId('forgot-set-confirm').fill('my-own-passwor')
    await page.getByTestId('forgot-set-submit').click()
    await page.getByText('两次密码不一致').waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset'])
    await page.getByTestId('forgot-set-confirm').fill('my-own-password')
    await page.getByTestId('forgot-remember').check()
    await page.getByTestId('forgot-set-confirm').press('Enter')
    await page.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls || '[]').some((item) => item.method === 'notice'))
    const recorded = await calls(page)
    assert.deepEqual(recorded.map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password', 'remember', 'authenticated', 'notice'])
    assert.deepEqual(recorded.find((item) => item.method === 'login').input, { username: 'person@example.test', password: 'new-test-password', siteId: 'solov' })
    assert.deepEqual(recorded.find((item) => item.method === 'change-password').input, { originalPassword: 'new-test-password', newPassword: 'my-own-password' })
    assert.deepEqual(recorded.find((item) => item.method === 'remember').input, { identifier: 'person@example.test', password: 'my-own-password' })
    assert.equal(recorded.find((item) => item.method === 'notice').input, '密码已重设，已自动登录')
  } finally { await page.close() }
})

// F1：密码框以前带 maxLength 20，粘进来的长密码被悄悄截成前 20 位，账号按截短的设好，
// 客户之后拿原密码就登不上。框里要留着整串，由长度规则当场拦下，一个请求都不发。
const pastedLongPassword = 'pasted-from-a-password-manager'

test('recovery keeps a pasted password longer than twenty characters whole and refuses it instead of cutting it short', async () => {
  const page = await open('scenario=recovery')
  try {
    await reachNewPasswordStep(page)
    await page.getByTestId('forgot-set-password').fill(pastedLongPassword)
    await page.getByTestId('forgot-set-confirm').fill(pastedLongPassword)
    assert.equal(await page.getByTestId('forgot-set-password').inputValue(), pastedLongPassword)
    assert.equal(await page.getByTestId('forgot-set-confirm').inputValue(), pastedLongPassword)
    await page.getByTestId('forgot-set-submit').click()
    await page.getByText('新密码不能超过 20 位', { exact: true }).waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset'])
  } finally { await page.close() }
})

test('recovery shows the temporary password when the change fails after signing in, and continuing still completes the login', async () => {
  const page = await open('scenario=recovery&changeFail=1')
  try {
    await reachNewPasswordStep(page)
    await page.getByTestId('forgot-set-password').fill('my-own-password')
    await page.getByTestId('forgot-set-confirm').fill('my-own-password')
    await page.getByTestId('forgot-set-submit').click()
    await page.getByTestId('forgot-new-password').waitFor()
    assert.equal(await page.getByTestId('forgot-new-password').inputValue(), 'new-test-password')
    await page.getByTestId('auth-message').filter({ hasText: '新密码设置失败' }).waitFor()
    assert.equal(await page.getByTestId('forgot-finish').count(), 0)
    assert.equal(await page.getByTestId('forgot-back-login').count(), 0)
    // 说不清是什么错，先拿新密码试登一次：登不上，才说新密码没设上。
    const probed = await calls(page)
    assert.deepEqual(probed.map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password', 'login'])
    assert.equal(probed.at(-1).input.password, 'my-own-password')
    await page.getByTestId('forgot-continue').click()
    await page.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls || '[]').some((item) => item.method === 'authenticated'))
    const recorded = await calls(page)
    assert.deepEqual(recorded.map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password', 'login', 'remember', 'authenticated', 'notice'])
    assert.equal(recorded.find((item) => item.method === 'remember').input, null)
    assert.equal(recorded.find((item) => item.method === 'notice').input, '已使用临时密码登录，请及时修改密码')
  } finally { await page.close() }
})

// 2026-10-27：密码其实已经改好，这次登录却在改的半路被服务端结束了，改密码报了失败。
// 以前软件说「新密码没设上」、记住临时密码、把界面摆成已登录；现在拿新密码试登一次，登上了就照改成功处理。
test('recovery keeps the new password when the change failed only because the login was ended halfway', async () => {
  const page = await open('scenario=recovery&changeLost=1')
  try {
    await reachNewPasswordStep(page)
    await page.getByTestId('forgot-set-password').fill('my-own-password')
    await page.getByTestId('forgot-set-confirm').fill('my-own-password')
    await page.getByTestId('forgot-remember').check()
    await page.getByTestId('forgot-set-submit').click()
    await page.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls || '[]').some((item) => item.method === 'notice'))
    const recorded = await calls(page)
    assert.deepEqual(recorded.map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password', 'login', 'remember', 'authenticated', 'notice'])
    assert.deepEqual(recorded.filter((item) => item.method === 'login').map((item) => item.input.password), ['new-test-password', 'my-own-password'])
    assert.deepEqual(recorded.find((item) => item.method === 'remember').input, { identifier: 'person@example.test', password: 'my-own-password' })
    assert.equal(recorded.find((item) => item.method === 'notice').input, '密码已重设，已自动登录')
    assert.equal(await page.getByTestId('forgot-new-password').count(), 0)
  } finally { await page.close() }
})

test('recovery takes a refusal the server spelled out at its word, and continuing does not enter once that login has ended', async () => {
  const page = await open('scenario=recovery&changeRefused=1')
  try {
    await reachNewPasswordStep(page)
    await page.getByTestId('forgot-set-password').fill('my-own-password')
    await page.getByTestId('forgot-set-confirm').fill('my-own-password')
    await page.getByTestId('forgot-set-submit').click()
    await page.getByTestId('forgot-continue').waitFor()
    await page.getByTestId('auth-message').filter({ hasText: '已使用以下临时密码登录' }).waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password'])
    await page.evaluate(() => window.authHarness.endSession())
    await page.getByTestId('forgot-continue').click()
    await page.getByTestId('forgot-finish').waitFor()
    await page.getByTestId('auth-message').filter({ hasText: '请复制后登录' }).waitFor()
    assert.equal(await page.getByTestId('forgot-new-password').inputValue(), 'new-test-password')
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password'])
    await page.getByTestId('forgot-finish').click()
    await page.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls || '[]').some((item) => item.method === 'notice'))
    const recorded = await calls(page)
    assert.deepEqual(recorded.map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password', 'login', 'remember', 'authenticated', 'notice'])
    assert.equal(recorded.at(-4).input.password, 'new-test-password')
    assert.equal(recorded.find((item) => item.method === 'notice').input, '已使用临时密码登录，请及时修改密码')
  } finally { await page.close() }
})

test('recovery remembers nothing and hands over to the login form when it cannot tell which password took', async () => {
  const page = await open('scenario=recovery&changeFail=1&probeFail=timeout')
  try {
    await reachNewPasswordStep(page)
    await page.getByTestId('forgot-set-password').fill('my-own-password')
    await page.getByTestId('forgot-set-confirm').fill('my-own-password')
    await page.getByTestId('forgot-remember').check()
    await page.getByTestId('forgot-set-submit').click()
    await page.getByTestId('login-dialog').waitFor()
    await page.getByTestId('auth-message').filter({ hasText: '无法确认新密码是否生效' }).waitFor()
    await page.getByTestId('auth-error').waitFor()
    assert.equal(await page.getByTestId('login-account').inputValue(), 'person@example.test')
    assert.equal(await page.getByTestId('login-password').inputValue(), 'my-own-password')
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset', 'login', 'change-password', 'login'])
  } finally { await page.close() }
})

test('Esc pressed while a login is pending keeps the dialog, so a failed login still shows its error', async () => {
  const page = await open('pending=login&fail=1')
  try {
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    assert.equal(await page.getByTestId('login-account').isDisabled(), true)
    const dialog = page.getByTestId('login-dialog')
    // Everything in the dialog is disabled while it waits, so focus has dropped out onto the page.
    assert.equal(await dialog.evaluate((element) => element.contains(document.activeElement)), false)
    for (let press = 0; press < 6; press += 1) await page.keyboard.press('Escape')
    assert.equal(await dialog.evaluate((element) => element.open), true)
    await page.evaluate(() => window.authHarness.release('login'))
    await page.getByTestId('auth-error').waitFor()
    assert.equal(await page.getByTestId('auth-error').isVisible(), true)
    assert.equal(await page.getByTestId('login-password').inputValue(), 'fixture-password')
    assert.deepEqual((await calls(page)).map((item) => item.method), ['login'])
  } finally { await page.close() }
})

test('login stays in the dialog with the password kept when the main process is no longer signed in at the end', async () => {
  const page = await open('sessionLost=1')
  try {
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-remember').check()
    await page.getByTestId('login-submit').click()
    await page.getByTestId('auth-message').filter({ hasText: '登录状态未能保持' }).waitFor()
    assert.equal(await page.getByTestId('login-password').inputValue(), 'fixture-password')
    assert.deepEqual((await calls(page)).map((item) => item.method), ['login'])
  } finally { await page.close() }
})

test('recovery falls back to the temporary password and the login page when signing in with it fails', async () => {
  const page = await open('scenario=recovery&fail=1')
  try {
    await reachNewPasswordStep(page)
    await page.getByTestId('forgot-set-password').fill('my-own-password')
    await page.getByTestId('forgot-set-confirm').fill('my-own-password')
    await page.getByTestId('forgot-set-submit').click()
    await page.getByTestId('forgot-new-password').waitFor()
    await page.getByTestId('auth-error').waitFor()
    await page.getByTestId('auth-message').filter({ hasText: '请复制后登录' }).waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset', 'login'])
    // 「用临时密码登录」再试一次还是没登上：退回登录框，账号和临时密码都已填好，红字跟过去。
    await page.getByTestId('forgot-finish').click()
    await page.getByTestId('login-dialog').waitFor()
    assert.equal(await page.getByTestId('login-account').inputValue(), 'person@example.test')
    assert.equal(await page.getByTestId('login-password').inputValue(), 'new-test-password')
    await page.getByTestId('auth-error').filter({ hasText: '账号或密码不正确' }).waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset', 'login', 'login'])
  } finally { await page.close() }
})

test('recovery on an account with two-step verification asks for the code before changing the password', async () => {
  const page = await open('scenario=recovery&totp=1')
  try {
    await reachNewPasswordStep(page)
    await page.getByTestId('forgot-set-password').fill('my-own-password')
    await page.getByTestId('forgot-set-confirm').fill('my-own-password')
    await page.getByTestId('forgot-set-submit').click()
    await page.getByTestId('login-2fa-code').waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['send-reset', 'reset', 'login'])
    assert.equal(await page.getByTestId('login-cancel').count(), 0)
    await page.getByTestId('login-2fa-back').click()
    await page.getByTestId('forgot-set-password').waitFor()
    await page.getByTestId('forgot-set-submit').click()
    await page.getByTestId('login-2fa-code').fill('123456')
    await page.getByTestId('login-2fa-submit').click()
    await page.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls || '[]').some((item) => item.method === 'notice'))
    const recorded = await calls(page)
    assert.deepEqual(recorded.map((item) => item.method), ['send-reset', 'reset', 'login', 'login', 'two-factor', 'change-password', 'remember', 'authenticated', 'notice'])
    assert.deepEqual(recorded.find((item) => item.method === 'change-password').input, { originalPassword: 'new-test-password', newPassword: 'my-own-password' })
  } finally { await page.close() }
})

test('chat guide keeps all four steps and never installs a runtime or tool', async () => {
  const page = await open('scenario=guide&loggedOut=1')
  try {
    // 四个工具（Gemini CLI 已下线，不再列）加「在星芒中直接提问」「生成图片和视频」。
    assert.equal(await page.locator('input[type=radio]').count(), 6)
    assert.equal(await page.getByTestId('guide-route-gemini').count(), 0)
    assert.equal(await page.getByText('Gemini').count(), 0)
    // 第十一批 1：默认选中推荐的 Codex 桌面端并排在第一位，「下一步」一开始就能点。
    assert.equal(await page.locator('input[type=radio]:checked').getAttribute('value'), 'codexDesktop')
    assert.equal(await page.locator('input[type=radio]').first().getAttribute('value'), 'codexDesktop')
    assert.equal(await page.getByTestId('guide-recommended').count(), 1)
    assert.equal(await page.getByText(/Node\.js|Python/).count(), 0)
    assert.equal(await page.getByTestId('guide-next').isEnabled(), true)
    await page.getByTestId('guide-route-chat').check()
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'prepare')
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('guide-next').isDisabled(), true)
    await page.getByTestId('guide-login').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-chat').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('complete'))
    assert.deepEqual((await calls(page)).map((item) => item.method), ['guide-login', 'launch', 'complete'])
  } finally { await page.close() }
})

test('the images-and-videos choice installs nothing and finishes on the video page once signed in', async () => {
  const page = await open('scenario=guide&loggedOut=1')
  try {
    // 排在「在星芒中直接提问」后面，是最后一项。
    assert.equal(await page.locator('input[type=radio]').last().getAttribute('value'), 'create')
    const choice = page.locator('.auth-guide-choice').filter({ has: page.getByTestId('guide-route-create') })
    assert.equal(await choice.locator('strong').innerText(), '生成图片和视频')
    assert.match(await choice.innerText(), /无需安装，在「创作」中使用画布和视频/)
    await page.getByTestId('guide-route-create').check()
    await page.getByTestId('guide-next').click()
    // 没登录先去登录；登好了不再停在哪一步，直接走完、进视频剪辑页。
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('complete'))
    assert.deepEqual(await calls(page), [{ method: 'guide-login' }, { method: 'complete', input: 'create' }])
    assert.equal(await page.evaluate(() => document.documentElement.dataset.guideLanding), 'video')
  } finally { await page.close() }
  const signedIn = await open('scenario=guide')
  try {
    await signedIn.getByTestId('guide-route-create').check()
    await signedIn.getByTestId('guide-next').click()
    await signedIn.waitForFunction(() => document.documentElement.dataset.calls?.includes('complete'))
    assert.deepEqual(await calls(signedIn), [{ method: 'complete', input: 'create' }])
    assert.equal(await signedIn.evaluate(() => document.documentElement.dataset.guideLanding), 'video')
  } finally { await signedIn.close() }
  // 用不了视频剪辑的账号（历史账号）不给这一项。
  const unavailable = await open('scenario=guide&noCreate=1')
  try {
    assert.equal(await unavailable.locator('input[type=radio]').count(), 5)
    assert.equal(await unavailable.getByTestId('guide-route-create').count(), 0)
  } finally { await unavailable.close() }
})

test('a signed-out guide asks for the login where the connection waits and offers sign-up at the end', async () => {
  const waiting = await open('scenario=guide&installed=1&loggedOut=1')
  try {
    await waiting.getByTestId('guide-next').click()
    await waiting.getByTestId('guide-next').click()
    await waiting.locator('.auth-guide-state').filter({ hasText: '登录后自动连接' }).waitFor()
    assert.equal(await waiting.getByTestId('guide-next').isDisabled(), true)
    await waiting.getByTestId('guide-login').click()
    assert.deepEqual((await calls(waiting)).map((item) => item.method).filter((method) => method !== 'detect'), ['guide-login'])
  } finally { await waiting.close() }
  const connected = await open('scenario=guide&installed=1&connected=1&loggedOut=1')
  try {
    // 已经连好的会跳过第 3 步，点到第 4 步为止。
    while (await connected.getByTestId('start-guide').getAttribute('data-guide-step') !== 'ready') await connected.getByTestId('guide-next').click()
    assert.equal(await connected.getByTestId('guide-pause').count(), 0)
    assert.equal(await connected.getByTestId('guide-next').count(), 0)
    assert.match(await connected.locator('.auth-guide-count').innerText(), /第 4 步，共 4 步/)
    await connected.getByTestId('guide-ready-register').click()
    await connected.getByTestId('guide-ready-login').click()
    assert.deepEqual((await calls(connected)).map((item) => item.method).filter((method) => method !== 'detect'), ['guide-register', 'guide-login'])
  } finally { await connected.close() }
})

test('desktop route avoids Node and unknown configuration requires an explicit configuration action', async () => {
  const page = await open('scenario=guide&installed=1&unknown=1')
  try {
    await page.getByTestId('guide-route-codexDesktop').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('guide-node').count(), 0)
    assert.equal(await page.getByTestId('guide-next').isDisabled(), true)
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect'])
    await page.getByTestId('guide-config').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-open-tool').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('complete'))
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'configure', 'launch', 'complete'])
  } finally { await page.close() }
})

test('a key from another site switches to the signed-in account in one click and moves on', async () => {
  const page = await open('scenario=guide&installed=1&unknown=1&switchable=1')
  try {
    await page.getByTestId('guide-route-codexDesktop').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-foreign-key').waitFor()
    assert.equal(await page.getByTestId('guide-next').count(), 0)
    assert.equal(await page.getByTestId('guide-config').count(), 0)
    assert.equal((await page.getByTestId('guide-switch-account').textContent())?.trim(), '改用 peaker')
    await page.getByTestId('guide-switch-account').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="start-guide"]')?.getAttribute('data-guide-step') === 'ready')
    assert.match(await page.getByTestId('guide-switched-note').textContent() ?? '', /原设置已备份，可在「设置 › 备份迁移」中恢复/)
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'switch'])
  } finally { await page.close() }
})

// 主路卡点 F14：装完自动写密钥没写成时，第 3 步说首页那句、主按钮是「重新同步」，写好了接着到最后一步。
test('a key that was not written offers resync on the connect step and moves on once it is written', async () => {
  const page = await open('scenario=guide&installed=1&runtime=1&keySyncFail=1')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-key-sync-failure').waitFor()
    assert.equal(await page.getByTestId('guide-key-sync-failure').textContent(), 'Claude Code：密钥写入失败，请点击「重新同步」')
    assert.equal((await page.getByTestId('guide-key-sync-retry').textContent())?.trim(), '重新同步')
    assert.match(await page.getByTestId('guide-key-sync-retry').getAttribute('class') ?? '', /xm-btn-primary/)
    assert.match(await page.getByTestId('guide-config').getAttribute('class') ?? '', /xm-btn-secondary/)
    assert.equal(await page.getByTestId('guide-next').isDisabled(), true)
    await page.getByTestId('guide-key-sync-retry').click()
    await page.locator('[data-guide-step="ready"]').waitFor()
    assert.equal(await page.getByTestId('guide-key-sync-failure').count(), 0)
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'resync'])
  } finally { await page.close() }
})

test('a resync that still did not write the key keeps the step and the button', async () => {
  const page = await open('scenario=guide&installed=1&runtime=1&keySyncFail=1&keySyncFailAgain=1')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-key-sync-retry').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('resync'))
    await page.waitForFunction(() => !document.querySelector('[data-testid="guide-key-sync-retry"]')?.hasAttribute('disabled'))
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'connect')
    assert.equal(await page.getByTestId('guide-key-sync-failure').count(), 1)
    assert.equal(await page.getByTestId('guide-error').count(), 0)
  } finally { await page.close() }
})

test('a failed switch keeps the step and offers the matching way out', async () => {
  const page = await open('scenario=guide&installed=1&runtime=1&unknown=1&switchable=1&switchFail=1')
  try {
    await page.getByTestId('guide-route-codex').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-switch-account').click()
    await page.getByTestId('guide-error').waitFor()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'connect')
    await page.getByTestId('guide-exit-support').click()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'switch', 'exit'])
  } finally { await page.close() }
})

// 已知29：写不进配置文件时不再叫人去查安装目录。出口按「写不进」那一类走，D14 起是「联系客服」。
test('a switch that cannot write the config file says what to close and offers support', async () => {
  const page = await open('scenario=guide&installed=1&runtime=1&unknown=1&switchable=1&switchDenied=1')
  try {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { window.copiedSupport = value } } }))
    await page.getByTestId('guide-route-codex').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-switch-account').click()
    await page.getByTestId('guide-error').waitFor()
    assert.equal(await page.getByTestId('guide-error').textContent(), '改用当前账号失败：无法写入配置文件。通常是安全软件拦截或文件被其他程序占用。请关闭正在使用该工具的窗口后点击「重试」，如仍失败，请点击「复制给客服」并发送给客服。')
    assert.equal((await page.getByTestId('guide-retry').textContent())?.trim(), '重试')
    assert.equal((await page.getByTestId('guide-copy-support').textContent())?.trim(), '复制给客服')
    assert.equal((await page.getByTestId('guide-exit-support').textContent())?.trim(), '联系客服')
    assert.equal(await page.getByTestId('guide-exit-log').count(), 0)
    const failure = JSON.parse(await page.evaluate(() => document.documentElement.dataset.guideFailure ?? '{}'))
    assert.equal(failure.reason, '无法写入配置文件')
    assert.match(failure.detail, /EPERM/)
    assert.doesNotMatch(failure.detail, /Users/)
    await page.getByTestId('guide-copy-support').click()
    await page.getByTestId('guide-copy-support-status').filter({ hasText: '已复制，请发送给客服' }).waitFor()
    const copied = await page.evaluate(() => window.copiedSupport)
    assert.match(copied, /做什么：新手引导 · Codex CLI 改用当前账号/)
    assert.match(copied, /原因：无法写入配置文件/)
    assert.doesNotMatch(copied, /无法写入安装目录|Users/)
    await page.getByTestId('guide-retry').click()
    await page.locator('[data-guide-step="ready"]').waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'switch', 'switch'])
  } finally { await page.close() }
})

// 第十九批 1：引导里装工具失败也要有出口。Node.js 太旧认不了证书时，「更新 Node.js」
// 当主按钮，换完引导接着装刚才那个工具；换不了（Mac）时只给「联系客服」这类出口。
test('an install that fails on an outdated Node.js offers the replacement and carries on', async () => {
  const page = await open('scenario=guide&auto=1&switchable=1&certFail=1&replaceNode=1')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-install').click()
    await page.getByTestId('guide-error').filter({ hasText: '请点击「更新 Node.js」，更新后将自动继续安装' }).waitFor()
    assert.match(await page.getByTestId('guide-exit-replaceNode').getAttribute('class') ?? '', /primary/)
    await page.getByTestId('guide-exit-replaceNode').click()
    await page.locator('[data-guide-step="connect"]').waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'install', 'exit', 'install'])
  } finally { await page.close() }
})

test('an install failure without a Node.js replacement still leaves a way out', async () => {
  const page = await open('scenario=guide&auto=1&switchable=1&certFail=1')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-install').click()
    await page.getByTestId('guide-error').waitFor()
    assert.equal(await page.getByTestId('guide-exit-replaceNode').count(), 0)
    await page.getByTestId('guide-exit-support').click()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'install', 'exit'])
  } finally { await page.close() }
})

// 第二十一批 1：引导里认不出原因的失败也留原话、能「复制给客服」，和错误框一个待遇，
// 并记进帮助框的「最近一次出错」。
test('an unrecognised install failure keeps the raw text and copies it for support', async () => {
  const page = await open('scenario=guide&auto=1&switchable=1&oddFail=1')
  try {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { window.copiedSupport = value } } }))
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-install').click()
    await page.getByTestId('guide-error').filter({ hasText: 'Claude Code 安装失败（未能识别问题类型，原始信息如下）。请点击「重试」；如仍失败，请点击「复制给客服」并发送给客服。' }).waitFor()
    const raw = page.getByTestId('guide-error-raw')
    assert.equal(await raw.getAttribute('open'), '')
    assert.match(await raw.textContent() ?? '', /原始信息（供客服查看）.*E999/)
    assert.doesNotMatch(await raw.textContent() ?? '', /abcdefghijklmnop/)
    const failure = JSON.parse(await page.evaluate(() => document.documentElement.dataset.guideFailure ?? '{}'))
    assert.equal(failure.action, '新手引导 · 安装 Claude Code')
    await page.getByTestId('guide-copy-support').click()
    await page.getByTestId('guide-copy-support-status').filter({ hasText: '已复制，请发送给客服' }).waitFor()
    const copied = await page.evaluate(() => window.copiedSupport)
    assert.match(copied, /^星芒AI管理工具 · 给客服的信息\n账号 peaker（ID 7）/)
    assert.match(copied, /做什么：新手引导 · 安装 Claude Code/)
    assert.match(copied, /原因：未能识别问题类型，原始信息如下/)
    assert.match(copied, /原话：npm ERR! code E999/)
    assert.doesNotMatch(copied, /abcdefghijklmnop/)
    await page.getByTestId('guide-retry').click()
    await page.locator('[data-guide-step="connect"]').waitFor()
    assert.equal(await page.getByTestId('guide-copy-support').count(), 0)
  } finally { await page.close() }
})

test('a withheld support copy never offers the blocked text for manual sending', async () => {
  const page = await open('scenario=guide&auto=1&switchable=1&oddFail=1&withholdSupport=1')
  try {
    await page.evaluate(() => {
      window.guideWrites = 0
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { window.guideWrites++ } } })
    })
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-install').click()
    await page.getByTestId('guide-copy-support').click()
    const status = page.getByTestId('guide-copy-support-status')
    await status.waitFor()
    assert.match(await status.innerText(), /隐私检查/)
    assert.doesNotMatch(await status.innerText(), /手动|发送/)
    assert.doesNotMatch(await page.locator('body').innerText(), /发送给客服|供客服查看|原始信息如下/)
    assert.equal(await page.getByTestId('guide-copy-support-text').count(), 0)
    assert.equal(await page.evaluate(() => window.guideWrites), 0)
  } finally { await page.close() }
})

async function holdGuideChecks(page) {
  await page.evaluate(() => {
    window.guideWrites = []
    window.guideChecks = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { window.guideWrites.push(value) } } })
    window.xingmang.copyFeedbackReport = () => new Promise((resolve) => {
      window.guideChecks.push((allowed) => resolve({ entries: 0, supportTextChecked: allowed }))
    })
  })
}

async function pendingGuideCopy(page) {
  await holdGuideChecks(page)
  await page.getByTestId('guide-route-claude').check()
  await page.getByTestId('guide-next').click()
  await page.getByTestId('guide-install').click()
  await page.getByTestId('guide-copy-support').click()
}

// 用完整的离线界面，关掉登录或注册框后还是原来那一页引导。
async function pendingGuestGuideCopy(page) {
  await holdGuideChecks(page)
  await page.getByTestId('welcome-steps').click()
  await page.getByTestId('guide-route-codexDesktop').check()
  await page.getByTestId('guide-next').click()
  await page.getByTestId('guide-next').click()
  if (await page.getByTestId('start-guide').getAttribute('data-guide-step') === 'connect') await page.getByTestId('guide-next').click()
  await page.getByTestId('guide-open-tool').click()
  await page.getByTestId('guide-error').filter({ hasText: 'Codex 打开失败' }).waitFor()
  await page.getByTestId('guide-copy-support').click()
  await page.getByTestId('guide-copy-support-status').filter({ hasText: '正在检查' }).waitFor()
  assert.equal(await page.evaluate(() => window.guideChecks.length), 1)
}

for (const mode of ['login', 'register']) {
  test('a guest guide copy is canceled when opening ' + mode + ' and stays canceled on return', async () => {
    const page = await open('guest=1&existing=1&codexLaunchFailure=generic', true)
    try {
      await pendingGuestGuideCopy(page)
      await page.getByTestId('guide-ready-' + mode).click()
      await page.getByTestId(mode + '-cancel').click()
      await page.getByTestId(mode + '-dialog').waitFor({ state: 'hidden' })
      assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'ready')
      assert.equal(await page.getByTestId('guide-copy-support-status').count(), 0)
      await page.evaluate(() => window.guideChecks[0](true))
      assert.deepEqual(await page.evaluate(() => window.guideWrites), [])
      assert.doesNotMatch(await page.locator('body').innerText(), /正在检查要复制|已复制|发送给客服/)
      assert.equal(await page.getByTestId('guide-copy-support').isEnabled(), true)
    } finally { await page.close() }
  })
}

test('a guest guide copy cannot overwrite the identity copied in Help after a late approval', async () => {
  const page = await open('guest=1&existing=1&codexLaunchFailure=generic', true)
  try {
    await pendingGuestGuideCopy(page)
    await page.getByTestId('guide-help').click()
    const help = page.getByTestId('support-dialog')
    const identity = await help.getByTestId('support-identity-line').innerText()
    const failure = await help.getByTestId('support-last-failure').innerText()
    await help.getByTestId('support-identity').getByRole('button', { name: '复制' }).click()
    await page.evaluate(() => window.guideChecks[1](true))
    await page.locator('.xm-toasts .xm-toast').filter({ hasText: '已复制，请发送给客服' }).waitFor()
    await page.keyboard.press('Escape')
    await help.waitFor({ state: 'detached' })
    await page.evaluate(() => window.guideChecks[0](true))
    assert.deepEqual(await page.evaluate(() => window.guideWrites), [identity + '\n' + failure])
    assert.equal(await page.getByTestId('guide-copy-support-status').count(), 0)
    assert.equal(await page.getByTestId('guide-copy-support').isEnabled(), true)
  } finally { await page.close() }
})

test('copying the first task supersedes a guest guide copy before a late approval', async () => {
  const page = await open('guest=1&existing=1&codexLaunchFailure=generic', true)
  try {
    await pendingGuestGuideCopy(page)
    const task = await page.getByTestId('guide-first-task-prompt').innerText()
    await page.getByTestId('guide-first-task-copy').click()
    await page.locator('.xm-toasts .xm-toast').filter({ hasText: '已复制，请粘贴到' }).waitFor()
    await page.evaluate(() => window.guideChecks[0](true))
    assert.equal(await page.evaluate(() => window.guideWrites.length), 1)
    assert.equal(await page.evaluate(() => window.guideWrites[0]), task)
    assert.equal(await page.getByTestId('guide-copy-support-status').count(), 0)
    assert.doesNotMatch(await page.locator('body').innerText(), /正在检查要复制|发送给客服/)
  } finally { await page.close() }
})

test('a guest guide copy omits the Codex sending advice while checking and after refusal', async () => {
  const page = await open('guest=1&existing=1&codexLaunchFailure=generic&theme=dark', true)
  try {
    await pendingGuestGuideCopy(page)
    const body = page.locator('body')
    const checking = await body.innerText()
    await page.evaluate(() => window.guideChecks[0](false))
    await page.getByTestId('guide-copy-support-status').filter({ hasText: '隐私检查' }).waitFor()
    assert.equal(await page.evaluate(() => window.guideWrites.length), 0)
    assert.equal(await page.getByTestId('guide-copy-support-text').count(), 0)
    assert.equal(await page.getByTestId('guide-copy-support').count(), 0)
    for (const text of [checking, await body.innerText()]) {
      assert.match(text, /Codex 打开失败/)
      assert.doesNotMatch(text, /发送给客服|供客服查看|原始信息如下|手动选中/)
    }
  } finally { await page.close() }
})

for (const action of ['retry', 'back', 'exit-support']) {
  test('a pending guide copy cannot write after ' + action, async () => {
    const page = await open('scenario=guide&auto=1&switchable=1&oddFail=1')
    try {
      await pendingGuideCopy(page)
      await page.getByTestId('guide-' + action).click()
      if (action === 'exit-support') assert.equal((await calls(page)).at(-1).method, 'exit')
      else await page.locator(action === 'retry' ? '[data-guide-step="connect"]' : '[data-guide-step="choose"]').waitFor()
      await page.evaluate(() => window.guideChecks[0](true))
      assert.deepEqual(await page.evaluate(() => window.guideWrites), [])
      assert.equal(await page.getByTestId('guide-copy-support-status').count(), 0)
    } finally { await page.close() }
  })
}

test('a pending guide copy supersedes earlier checks and clears the previous success', async () => {
  const page = await open('scenario=guide&auto=1&switchable=1&oddFail=1&theme=dark')
  try {
    await pendingGuideCopy(page)
    const copy = page.getByTestId('guide-copy-support')
    const status = page.getByTestId('guide-copy-support-status')
    await page.evaluate(() => window.guideChecks[0](true))
    await status.filter({ hasText: '已复制' }).waitFor()
    await copy.click()
    assert.doesNotMatch(await page.locator('body').innerText(), /已复制|发送给客服/)
    await copy.click()
    await page.evaluate(() => window.guideChecks[2](false))
    await status.filter({ hasText: '隐私检查' }).waitFor()
    await page.evaluate(() => window.guideChecks[1](true))
    assert.equal(await page.evaluate(() => window.guideWrites.length), 1)
    assert.match(await status.innerText(), /隐私检查/)
    assert.doesNotMatch(await page.locator('body').innerText(), /已复制|发送给客服/)
  } finally { await page.close() }
})

test('a support copy that cannot reach the clipboard lays the lines out to select', async () => {
  const page = await open('scenario=guide&auto=1&switchable=1&oddFail=1')
  try {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied') } } }))
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-install').click()
    await page.getByTestId('guide-copy-support').click()
    await page.getByTestId('guide-copy-support-status').filter({ hasText: '复制失败，请手动选中以下内容复制' }).waitFor()
    assert.match(await page.getByTestId('guide-copy-support-text').textContent() ?? '', /做什么：新手引导 · 安装 Claude Code/)
  } finally { await page.close() }
})

test('an official Codex that has not signed in cannot leave the connect step', async () => {
  const page = await open('scenario=guide&installed=1&official=1&runtime=1&officialLoginRequired=1')
  try {
    await page.getByTestId('guide-route-codex').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'connect')
    await page.getByTestId('guide-official-login').waitFor()
    assert.equal(await page.getByTestId('guide-next').isDisabled(), true)
    await page.getByTestId('guide-config').click()
    assert.equal(await page.getByTestId('guide-official-login').count(), 0)
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'ready')
  } finally { await page.close() }
})

test('canceling CLI workspace selection keeps the guide on its ready step', async () => {
  const page = await open('scenario=guide&installed=1&connected=1&runtime=1&launchCancel=1')
  try {
    await page.getByTestId('guide-route-codex').check()
    await page.getByTestId('guide-next').click()
    // 第十一批 3：Key 已经写好、连上了，「确认连接」这一步直接跳过。
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'ready')
    await page.getByTestId('guide-first-run').waitFor()
    await page.getByTestId('guide-open-tool').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('launch'))
    await page.getByTestId('guide-open-tool').waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'launch'])
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'ready')
  } finally { await page.close() }
})

// 要 Python 的只有已下线的 Gemini CLI：命令行工具这一步只有运行环境和工具本身两行。
test('command-line preparation unlocks Node then the CLI from confirmed snapshots, with no Python step', async () => {
  const page = await open('scenario=guide')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    assert.deepEqual(await page.locator('.auth-guide-check-row strong').allTextContents(), ['运行环境', 'Claude Code'])
    assert.equal(await page.getByTestId('guide-python-step').count(), 0)
    assert.equal(await page.getByTestId('guide-python').count(), 0)
    assert.equal(await page.getByTestId('guide-install').isDisabled(), true)
    assert.equal(await page.getByTestId('guide-next').isDisabled(), true)
    await page.getByTestId('guide-node').click()
    await page.waitForFunction(() => !document.querySelector('[data-testid="guide-install"]').disabled)
    await page.getByTestId('guide-install').click()
    await page.locator('[data-guide-step="connect"]').waitFor()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'runtime', 'install'])
  } finally { await page.close() }
})

// 第十一批 2：能代装运行环境的平台上，「准备工具」这一步只剩一颗「安装」，
// Node.js 那一行只报状态；失败时说清是哪一段没装上，并给一颗「重试」。
test('a command-line tool installs with one button when the runtime can be prepared automatically', async () => {
  const page = await open('scenario=guide&auto=1&installFail=1')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    assert.deepEqual(await page.locator('.auth-guide-check-row strong').allTextContents(), ['运行环境', 'Claude Code'])
    assert.equal(await page.getByTestId('guide-node').count(), 0)
    assert.equal(await page.getByTestId('guide-python').count(), 0)
    assert.equal(await page.getByTestId('guide-install').isEnabled(), true)
    await page.getByTestId('guide-install').click()
    await page.getByTestId('guide-error').filter({ hasText: '运行环境安装失败（下载超时），Claude Code 尚未开始安装' }).waitFor()
    await page.getByTestId('guide-retry').click()
    // 装好之后替用户点「下一步」；还没连上，所以停在「确认连接」。
    await page.locator('[data-guide-step="connect"]').waitFor()
    assert.equal(await page.getByTestId('guide-error').count(), 0)
    assert.equal(await page.getByTestId('guide-retry').count(), 0)
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'install', 'install'])
  } finally { await page.close() }
})

// 全面检测 Q8：「打开工具」失败时说主进程给的原因，不借登录那套「输入已保留」，
// 并且和「安装」一样给一颗「重试」。
test('a failed tool launch in the guide keeps the real reason and can be retried', async () => {
  const page = await open('scenario=guide&installed=1&connected=1&runtime=1&launchFail=1')
  try {
    await page.getByTestId('guide-route-codex').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-open-tool').click()
    await page.getByTestId('guide-error').filter({ hasText: '请先确认账号连接，再打开工具。' }).waitFor()
    assert.doesNotMatch(await page.getByTestId('guide-error').textContent(), /输入已保留|星芒服务器/)
    await page.getByTestId('guide-retry').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('complete'))
    assert.deepEqual((await calls(page)).map((item) => item.method), ['detect', 'launch', 'launch', 'complete'])
  } finally { await page.close() }
})

test('the setup result keeps installation, billing and first-task completion as separate facts', async () => {
  const page = await open('scenario=guide&installed=1&connected=1&launchFail=1')
  try {
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-result').waitFor()
    assert.match(await page.getByTestId('guide-result-install').innerText(), /已安装/)
    assert.match(await page.getByTestId('guide-result-connection').innerText(), /当前账号[\s\S]*已读取设置/)
    assert.match(await page.getByTestId('guide-result-billing').innerText(), /从当前账号余额扣除/)
    assert.match(await page.getByTestId('guide-result-next').innerText(), /打开后请在左侧栏顶部将模式切换为「Codex」，然后发送以下内容进行测试/)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { window.copiedFirstTask = value } } }))
    await page.getByTestId('guide-first-task-copy').click()
    // 复制成功只弹一句短提示，框里不再留一行字。
    await page.locator('.xm-toasts .xm-toast').filter({ hasText: '已复制，请粘贴到' }).waitFor()
    assert.equal(await page.getByTestId('guide-first-task-copy-status').count(), 0)
    assert.equal(await page.evaluate(() => window.copiedFirstTask), await page.getByTestId('guide-first-task-prompt').innerText())
    assert.equal((await calls(page)).some((entry) => entry.method === 'launch' || entry.method === 'complete'), false)
    await page.getByTestId('guide-open-tool').click()
    await page.getByTestId('guide-error').waitFor()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'ready')
    assert.match(await page.getByTestId('guide-result-next').innerText(), /打开后请在左侧栏顶部将模式切换为「Codex」，然后发送以下内容进行测试/)
    assert.equal((await calls(page)).some((entry) => entry.method === 'complete'), false)
    await page.getByTestId('guide-retry').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('complete'))
  } finally { await page.close() }
})

test('a real backup and a verified switch appear after account switching, and a fresh scan can revoke readiness', async () => {
  const page = await open('scenario=guide&installed=1&unknown=1&switchable=1')
  try {
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    assert.match(await page.getByTestId('guide-result-billing').innerText(), /可能不从当前账号扣费/)
    await page.getByTestId('guide-switch-account').click()
    await page.locator('[data-guide-step="ready"]').waitFor()
    assert.equal(await page.getByTestId('guide-switched-note').getAttribute('data-backup-id'), 'fixture-backup')
    assert.match(await page.getByTestId('guide-result-connection').innerText(), /当前账号 peaker[\s\S]*连接正常/)
    assert.match(await page.getByTestId('guide-switched-note').innerText(), /已改用 peaker。原设置已备份/)
    await page.getByTestId('guide-ready-rescan').click()
    await page.waitForFunction(() => JSON.parse(document.documentElement.dataset.calls || '[]').filter((entry) => entry.method === 'detect').length === 2)
    await page.evaluate(() => window.authHarness.setTool('codexDesktop', { installed: false }))
    await page.getByTestId('guide-result-install').filter({ hasText: '尚未安装' }).waitFor()
    assert.equal(await page.getByTestId('guide-open-tool').isDisabled(), true)
    assert.equal(await page.getByTestId('guide-home').isDisabled(), false)
    assert.equal((await calls(page)).some((entry) => entry.method === 'launch'), false)
  } finally { await page.close() }
})

// 主路卡点 F3：新账号余额 $0 走完引导，「前往充值」排在最底下，小屏上要往下翻才看得到。
test('an empty wallet puts top-up in view on the last step without scrolling', async () => {
  const page = await open('scenario=guide&installed=1&connected=1&runtime=1&switchable=1&walletEmpty=1')
  try {
    // 1366×768 的笔记本按八五折开窗，再缩放到 0.9，能看到的大约就这么高。
    await page.setViewportSize({ width: 1280, height: 620 })
    await page.getByTestId('guide-route-claude').check()
    while (await page.getByTestId('start-guide').getAttribute('data-guide-step') !== 'ready') await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('guide-wallet-empty').innerText(), '当前账号余额为 $0，充值后方可使用 AI 工具。充值即时生效，无需重新设置。')
    const body = page.locator('.xm-dialog-body')
    assert.equal(await body.evaluate((element) => element.scrollTop), 0)
    const box = await page.getByTestId('guide-recharge-button').boundingBox()
    const frame = await body.boundingBox()
    assert.ok(box && frame && box.y >= frame.y && box.y + box.height <= frame.y + frame.height, `top-up button ${JSON.stringify(box)} is outside the visible dialog ${JSON.stringify(frame)}`)
    assert.equal(await page.getByTestId('guide-recharge-button').count(), 1)
    assert.equal(await page.getByTestId('guide-open-tool').isEnabled(), true)
    await page.getByTestId('guide-recharge-button').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('exit'))
    assert.deepEqual((await calls(page)).slice(-2), [{ method: 'complete', input: 'claude' }, { method: 'exit', input: 'recharge' }])
  } finally { await page.close() }
})

// #622 接手时的回归：切换后没试通，原因（余额不足、网络不通）必须留在回执里。
test('an unverified switch still shows why it could not be confirmed', async () => {
  const page = await open('scenario=guide&installed=1&unknown=1&switchable=1&switchUnverified=1')
  try {
    await page.getByTestId('guide-route-codexDesktop').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-switch-account').click()
    await page.locator('[data-guide-step="ready"]').waitFor()
    assert.match(await page.locator('.auth-guide-lead').first().innerText(), /已改用当前账号，但未能确认连接可用/)
    assert.match(await page.getByTestId('guide-switched-note').innerText(), /当前账号余额不足，充值后就能用。原设置已备份/)
    assert.match(await page.getByTestId('guide-result-connection').innerText(), /连接测试未通过/)
  } finally { await page.close() }
})

test('official login remains pending and a denied first-task copy offers selectable text', async () => {
  const page = await open('scenario=guide&installed=1&official=1&runtime=1&officialLoginRequired=1')
  try {
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    assert.match(await page.getByTestId('guide-result-connection').innerText(), /ChatGPT 账号，未登录/)
    assert.match(await page.getByTestId('guide-result-billing').innerText(), /不扣除当前账号余额/)
    assert.equal(await page.getByTestId('guide-next').isDisabled(), true)
    await page.getByTestId('guide-config').click()
    await page.getByTestId('guide-next').click()
    await page.locator('[data-guide-step="ready"]').waitFor()
    assert.match(await page.getByTestId('guide-result-billing').innerText(), /从当前账号余额扣除/)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied') } } }))
    await page.getByTestId('guide-first-task-copy').click()
    await page.getByTestId('guide-first-task-copy-status').filter({ hasText: '手动选中' }).waitFor()
    assert.match(await page.getByTestId('guide-first-task-prompt').innerText(), /帮我看看这个文件夹里都有什么/)
  } finally { await page.close() }
})

// yoyo 2026-12-02 真机：点了「安装」以后徽标还是「未安装」、按钮只是变灰，客户看不出已经在装；
// 不带百分比的那句（弹授权窗口前那句）也要在引导里看得到。
test('an install in progress says so on the tool row and names the current stage', async () => {
  const notice = '接下来 Windows 将弹出授权窗口，显示「Windows PowerShell」，这是星芒在调用系统自带的安装工具，请点击「是」继续。'
  const page = await open(`scenario=guide&pending=install&jobLabel=${encodeURIComponent(notice)}`)
  try {
    await page.getByTestId('guide-route-codexDesktop').check()
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('guide-tool-status').textContent(), '未安装')
    assert.equal(await page.getByTestId('guide-progress-text').count(), 0)
    await page.getByTestId('guide-install').click()
    await page.getByTestId('guide-tool-status').filter({ hasText: '安装中' }).waitFor()
    assert.equal(await page.getByTestId('guide-install').textContent(), '安装中')
    assert.equal(await page.getByTestId('guide-install').getAttribute('aria-busy'), 'true')
    assert.equal(await page.getByTestId('guide-progress-text').textContent(), notice)
    await page.evaluate(() => window.authHarness.release('install'))
    await page.locator('[data-guide-step="connect"]').waitFor()
    assert.equal(await page.getByTestId('guide-progress-text').count(), 0)
  } finally { await page.close() }
})

test('an update in progress says so on the tool row', async () => {
  const page = await open('scenario=guide&installed=1&connected=1&runtime=1&outdated=1&pending=install')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-update').click()
    await page.getByTestId('guide-tool-status').filter({ hasText: '更新中' }).waitFor()
    assert.equal(await page.getByTestId('guide-update').textContent(), '更新中')
    assert.equal(await page.getByTestId('guide-update').getAttribute('aria-busy'), 'true')
    assert.match(await page.locator('.auth-guide-checklist').textContent(), /正在更新…/)
    await page.evaluate(() => window.authHarness.release('install'))
    await page.getByTestId('guide-tool-status').filter({ hasText: '已安装' }).waitFor()
  } finally { await page.close() }
})

// 全面检测 Q50：找到的版本比推荐的旧时不能只说「已经装好」。给一句建议和一颗
// 「更新」，但「下一步」照常能点；更完留在这一步，让人看到已经换成新版。
test('an old installed version is flagged with an update button that never blocks the next step', async () => {
  const page = await open('scenario=guide&installed=1&connected=1&runtime=1&outdated=1')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-update').waitFor()
    assert.match(await page.locator('.auth-guide-lead').textContent(), /已安装，但版本较旧，建议先点击「更新」/)
    assert.match(await page.locator('.auth-guide-checklist').textContent(), /已安装 v2\.1\.42，新版是 2\.1\.277/)
    assert.equal(await page.getByTestId('guide-tool-status').textContent(), '可更新')
    assert.equal(await page.getByTestId('guide-next').isEnabled(), true)
    await page.getByTestId('guide-update').click()
    await page.getByTestId('guide-tool-status').filter({ hasText: '已安装' }).waitFor()
    assert.equal(await page.getByTestId('guide-update').count(), 0)
    assert.match(await page.locator('.auth-guide-checklist').textContent(), /已安装 v2\.1\.277，可直接使用/)
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'prepare')
    assert.deepEqual(await calls(page), [{ method: 'detect' }, { method: 'install', input: { route: 'claude', version: '2.1.277' } }])
  } finally { await page.close() }
})

test('an old version installed some other way gets a hint instead of an update button', async () => {
  const page = await open('scenario=guide&installed=1&connected=1&runtime=1&outdated=1&outdatedManual=1')
  try {
    await page.getByTestId('guide-route-claude').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-update-manual').waitFor()
    assert.equal(await page.getByTestId('guide-update').count(), 0)
    assert.match(await page.locator('.auth-guide-lead').textContent(), /建议先用它原来的方式更新/)
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'ready')
  } finally { await page.close() }
})

test('guide pause resumes the chosen route and step without choosing for a fresh account', async () => {
  const page = await open('scenario=guide&resume=1&runtime=1&installed=1&strict=1')
  try {
    assert.equal(await page.evaluate(() => localStorage.getItem('xingmang-ui-v2:guide:site%3A7')), null)
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-route'), 'codexDesktop')
    await page.getByTestId('guide-route-grok').check()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-next').click()
    await page.getByTestId('guide-pause').click()
    assert.equal(await page.getByTestId('start-guide').count(), 0)
    await page.evaluate(() => window.authHarness.reopen())
    await page.getByTestId('start-guide').waitFor()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-route'), 'grok')
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'connect')
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'guide-heading')
    await page.evaluate(() => window.authHarness.switchScope('site:8'))
    await page.getByTestId('guide-route-chat').waitFor()
    // 新账号拿到的是推荐项，不是上一个账号停在半路的 Grok。
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-route'), 'codexDesktop')
    assert.equal(await page.evaluate(() => localStorage.getItem('xingmang-ui-v2:guide:site%3A8')), null)
    await page.getByTestId('guide-route-chat').check()
    await page.evaluate(() => window.authHarness.switchScope('site:7'))
    await page.getByTestId('guide-config').waitFor()
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-route'), 'grok')
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-step'), 'connect')
    assert.equal((await calls(page)).filter((item) => ['runtime', 'install', 'configure'].includes(item.method)).length, 0)
  } finally { await page.close() }
})

test('a failed detection from the previous account cannot lock or report an error in the new guide', async () => {
  const page = await open('scenario=guide&resume=1&pending=detect')
  try {
    await page.getByTestId('guide-route-grok').check()
    await page.getByTestId('guide-next').click()
    assert.equal(await page.getByTestId('start-guide').getAttribute('aria-busy'), 'true')
    await page.evaluate(() => window.authHarness.switchScope('site:8'))
    await page.getByTestId('guide-route-chat').waitFor()
    await page.evaluate(() => window.authHarness.reject('detect'))
    assert.equal(await page.getByTestId('start-guide').getAttribute('aria-busy'), 'false')
    assert.equal(await page.getByTestId('guide-error').count(), 0)
    assert.equal(await page.getByTestId('start-guide').getAttribute('data-guide-route'), 'codexDesktop')
  } finally { await page.close() }
})

test('each package logs in only its own account kind and never names or points to the other one', async () => {
  const page = await open()
  try {
    assert.equal(await page.getByTestId('auth-source').count(), 0)
    assert.equal(await page.getByTestId('auth-source-expand').count(), 0)
    assert.equal(await page.getByTestId('login-remember').isChecked(), false)
    assert.equal(await page.getByTestId('auth-agree').isChecked(), false)
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).find((item) => item.method === 'login').input, { username: 'fixture-member', password: 'fixture-password', siteId: 'solov' })
  } finally { await page.close() }
  const main = await open()
  try {
    assert.equal(await main.getByTestId('auth-other-download').count(), 0)
    assert.doesNotMatch(await main.getByTestId('login-dialog').innerText(), /历史|专用版/)
  } finally { await main.close() }
  const history = await open('packageSite=api')
  try {
    assert.equal(await history.getByRole('heading', { name: '登录历史账号' }).count(), 1)
    assert.equal(await history.getByTestId('auth-source').count(), 0)
    assert.equal(await history.getByTestId('auth-source-expand').count(), 0)
    assert.equal(await history.getByTestId('login-register').count(), 0)
    assert.equal(await history.getByTestId('auth-other-download').count(), 0)
    assert.doesNotMatch(await history.getByTestId('login-dialog').innerText(), /星芒账号|专用版/)
    await history.getByTestId('login-account').fill('same@example.test')
    await history.getByTestId('login-password').fill('fixture-password')
    await history.getByTestId('auth-agree').check()
    await history.getByTestId('login-submit').click()
    await history.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(history)).find((item) => item.method === 'login').input, { username: 'same@example.test', password: 'fixture-password', siteId: 'solov-api' })
  } finally { await history.close() }
  // The history package has no registration: a register entry lands on its login form.
  const registration = await open('packageSite=api&scenario=register')
  try {
    await registration.getByTestId('login-account').waitFor()
    assert.equal(await registration.getByTestId('register-email').count(), 0)
  } finally { await registration.close() }
})

test('registration fills the username from the email until the user edits it', async () => {
  const page = await open('scenario=register')
  try {
    await page.getByTestId('register-email').fill('12345678@qq.com')
    assert.equal(await page.getByTestId('register-user').inputValue(), '12345678')
    await page.getByTestId('register-email').fill('a.very.long.mailbox.name.here@example.test')
    assert.equal(await page.getByTestId('register-user').inputValue(), 'a.very.long.mailbox.')
    await page.getByTestId('register-user').fill('picked-name')
    await page.getByTestId('register-email').fill('other@example.test')
    assert.equal(await page.getByTestId('register-user').inputValue(), 'picked-name')
    await page.getByTestId('register-user').fill('')
    await page.getByTestId('register-email').fill('again@example.test')
    assert.equal(await page.getByTestId('register-user').inputValue(), 'again')
    assert.equal(await page.getByTestId('register-invite').count(), 0)
    await page.getByTestId('register-invite-toggle').click()
    await page.waitForFunction(() => document.activeElement?.id === 'register-invite')
    await page.getByTestId('register-invite').fill('6B4j')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).find((item) => item.method === 'register').input, { email: 'again@example.test', username: 'again', password: 'fixture-password', verificationCode: '123456', affCode: '6B4j' })
  } finally { await page.close() }
})

test('a mistyped mailbox is pointed out before the code is sent, and can still be sent on purpose', async () => {
  const page = await open('scenario=register')
  try {
    await page.getByTestId('register-email').fill('123456@qq.con')
    await page.getByTestId('register-send-code').click()
    await page.getByTestId('register-email-suggestion').filter({ hasText: '您是否要填写 123456@qq.com？' }).waitFor()
    assert.deepEqual((await calls(page)).filter((item) => item.method === 'verification'), [])
    await page.getByTestId('register-email-fix').click()
    assert.equal(await page.getByTestId('register-email').inputValue(), '123456@qq.com')
    assert.equal(await page.getByTestId('register-email-suggestion').count(), 0)
    await page.getByTestId('register-send-code').click()
    await page.getByTestId('register-code-sent').filter({ hasText: '验证码已发送至 123456@qq.com。如数分钟内未收到，请检查垃圾邮件。' }).waitFor()
    assert.deepEqual((await calls(page)).filter((item) => item.method === 'verification').map((item) => item.input), ['123456@qq.com'])
    // 「已发送」那句贴在验证码格子正下方、用户名框上面，不再是按钮上方那块带底色的提示。
    assert.equal(await page.getByTestId('auth-message').count(), 0)
    const code = await page.getByTestId('register-code-otp').boundingBox()
    const sent = await page.getByTestId('register-code-sent').boundingBox()
    const user = await page.getByTestId('register-user').boundingBox()
    assert.ok(sent.y >= code.y + code.height - 1 && sent.y + sent.height <= user.y, 'the sent note sits between the code boxes and the username field')
    // 换了邮箱，这句说的就是旧地址了，跟着收起来。
    await page.getByTestId('register-email').fill('654321@qq.com')
    assert.equal(await page.getByTestId('register-code-sent').count(), 0)
  } finally { await page.close() }
  const insisting = await open('scenario=register')
  try {
    await insisting.getByTestId('register-email').fill('someone@gmial.com')
    await insisting.getByTestId('register-send-code').click()
    await insisting.getByTestId('register-email-suggestion').filter({ hasText: '请再次点击「获取验证码」' }).waitFor()
    await insisting.getByTestId('register-send-code').click()
    await insisting.getByTestId('register-send-code').filter({ hasText: '秒后重发' }).waitFor()
    assert.deepEqual((await calls(insisting)).filter((item) => item.method === 'verification').map((item) => item.input), ['someone@gmial.com'])
    // 发出去以后「请再次点击」那半句不再挂着，不然客户以为没发成又去点；前半句和「使用此地址」照留。
    await insisting.getByTestId('register-code-sent').filter({ hasText: '验证码已发送至 someone@gmial.com' }).waitFor()
    await insisting.getByTestId('register-email-suggestion').filter({ hasText: '您是否要填写 someone@gmail.com？使用此地址' }).waitFor()
    assert.equal(await insisting.getByTestId('register-email-suggestion').filter({ hasText: '请再次点击' }).count(), 0)
  } finally { await insisting.close() }
})

test('leaving the email field points out a mistyped mailbox without sending anything', async () => {
  const page = await open('scenario=register')
  try {
    await page.getByTestId('register-email').fill('abc@163.co')
    assert.equal(await page.getByTestId('register-email-suggestion').count(), 0)
    await page.getByTestId('register-password').click()
    await page.getByTestId('register-email-suggestion').filter({ hasText: '您是否要填写 abc@163.com？' }).waitFor()
    assert.deepEqual(await calls(page), [])
  } finally { await page.close() }
})

test('a full-width at sign and full stop are corrected instead of rejected', async () => {
  const page = await open('scenario=register')
  try {
    await page.getByTestId('register-email').fill(' 123456＠qq。com ')
    assert.equal(await page.getByTestId('register-user').inputValue(), '123456')
    await page.getByTestId('register-send-code').click()
    await page.getByTestId('register-code-sent').filter({ hasText: '验证码已发送至 123456@qq.com' }).waitFor()
    assert.equal(await page.getByTestId('register-email').inputValue(), '123456@qq.com')
    assert.equal(await page.getByText('请填写正确的邮箱', { exact: true }).count(), 0)
  } finally { await page.close() }
})

test('registration keeps a pasted password longer than twenty characters whole and refuses it instead of cutting it short', async () => {
  const page = await open('scenario=register')
  try {
    await page.getByTestId('register-email').fill('long@example.test')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-password').fill(pastedLongPassword)
    assert.equal(await page.getByTestId('register-password').inputValue(), pastedLongPassword)
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.getByText('密码不能超过 20 位', { exact: true }).waitFor()
    assert.deepEqual((await calls(page)).filter((item) => item.method === 'register'), [])
    // Exactly twenty is still the server's own limit, so it goes through as typed.
    await page.getByTestId('register-password').fill('twenty-chars-exactly')
    await page.getByTestId('register-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.equal((await calls(page)).find((item) => item.method === 'register').input.password, 'twenty-chars-exactly')
  } finally { await page.close() }
})

test('a taken username points at the username field instead of a generic failure', async () => {
  const page = await open('scenario=register&usernameTaken=1')
  try {
    await page.getByTestId('register-email').fill('common@example.test')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.getByText('该用户名已被占用，请更换', { exact: true }).waitFor()
    await page.waitForFunction(() => document.activeElement?.id === 'register-user')
    assert.equal(await page.getByTestId('auth-error').count(), 0)
    assert.equal(await page.getByTestId('register-password').inputValue(), 'fixture-password')
    // The name the user now types is theirs; changing the email must not take it back.
    await page.getByTestId('register-user').fill('common2')
    await page.getByTestId('register-email').fill('common@example.org')
    assert.equal(await page.getByTestId('register-user').inputValue(), 'common2')
  } finally { await page.close() }
})

test('an invitation link opens the registration with the invitation field already shown', async () => {
  const page = await open('scenario=register&invite=6B4j')
  try {
    assert.equal(await page.getByTestId('register-invite').inputValue(), '6B4j')
    assert.equal(await page.getByTestId('register-invite-toggle').count(), 0)
  } finally { await page.close() }
})

// 第二十批 4：红字说清原因，下面给能点的出口。
test('a network failure on login names proxy software and offers retry and support', async () => {
  const page = await open('loginFail=timeout')
  try {
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.getByTestId('auth-error').filter({ hasText: '无法连接账号服务。如开启了加速器或代理软件，请先关闭；如仍无法连接，请切换网络（如手机热点）后重试。' }).waitFor()
    assert.equal(await page.getByTestId('auth-exit-forgot').count(), 0)
    await page.getByTestId('auth-exit-help').click()
    assert.equal((await calls(page)).filter((item) => item.method === 'help').length, 1)
    await page.getByTestId('auth-exit-retry').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).map((item) => item.method), ['login', 'help', 'login', 'remember', 'authenticated', 'notice'])
  } finally { await page.close() }
})

// Mac 钥匙串弹框被拒：红字教怎么点，给「重新打开星芒」；Windows 上同一个错照旧是原来那句、没有这颗按钮。
test('a refused Mac keychain explains the prompt and offers to reopen the app', async () => {
  const page = await open('keychainRefused=1&os=mac')
  try {
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.getByTestId('auth-error').filter({ hasText: 'Mac 钥匙串未授权，星芒无法读取本机登录信息，已保存的账号不受影响。请点击「重新打开星芒」，在钥匙串弹窗中输入本机开机密码并点击「始终允许」。如持续提示密码错误，请尝试以前使用的开机密码。' }).waitFor()
    assert.equal(await page.getByTestId('auth-exit-retry').count(), 0)
    await page.getByTestId('auth-exit-help').waitFor()
    await page.getByTestId('auth-exit-relaunch').filter({ hasText: '重新打开星芒' }).click()
    assert.deepEqual((await calls(page)).map((item) => item.method), ['login', 'relaunch'])
  } finally { await page.close() }
  const windows = await open('keychainRefused=1&os=win')
  try {
    await windows.getByTestId('login-account').fill('fixture-member')
    await windows.getByTestId('login-password').fill('fixture-password')
    await windows.getByTestId('auth-agree').check()
    await windows.getByTestId('login-submit').click()
    await windows.getByTestId('auth-error').filter({ hasText: '暂时无法读取本机登录信息，已保存的数据不受影响。请完全退出并重新打开星芒；如仍有问题，请点击「联系客服」。' }).waitFor()
    assert.equal(await windows.getByTestId('auth-exit-relaunch').count(), 0)
    await windows.getByTestId('auth-exit-help').waitFor()
  } finally { await windows.close() }
})

test('a login without network waits for the network and then says to try again', async () => {
  const page = await open('loginFail=offline')
  try {
    await page.getByTestId('login-account').fill('fixture-member')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.getByTestId('auth-error').filter({ hasText: '网络未连接，请联网后重试。' }).waitFor()
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await page.getByTestId('auth-message').filter({ hasText: '网络已恢复' }).waitFor()
    assert.equal(await page.getByTestId('auth-error').count(), 0)
    await page.getByTestId('auth-exit-retry').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
  } finally { await page.close() }
})

test('a wrong password offers password recovery in the red text and registration only once, at the bottom', async () => {
  const page = await open('fail=1')
  try {
    await page.getByTestId('login-account').fill('person@example.test')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.getByTestId('auth-error').filter({ hasText: '账号或密码不正确' }).waitFor()
    assert.equal(await page.getByTestId('auth-exit-retry').count(), 0)
    // 注册只在弹窗最底下那一行「没有账号？注册新账号」，红字下面不再另放一颗「没有账号？立即注册」；红字下面剩「联系客服」。
    await page.getByTestId('auth-exits').getByTestId('auth-exit-help').waitFor()
    assert.equal(await page.getByTestId('auth-exit-register').count(), 0)
    assert.equal(await page.getByTestId('login-register').count(), 1)
    // 「找回密码」跟在红字那一行里，不在下面那排出口里。
    assert.equal(await page.getByTestId('auth-error').getByTestId('auth-exit-forgot').count(), 1)
    assert.equal(await page.getByTestId('auth-exits').getByTestId('auth-exit-forgot').count(), 0)
    await page.getByTestId('auth-exit-forgot').click()
    await page.getByTestId('forgot-password-dialog').waitFor()
    assert.equal(await page.getByTestId('forgot-email').inputValue(), 'person@example.test')
    assert.equal(await page.getByTestId('auth-exits').count(), 0)
  } finally { await page.close() }
})

// F2：中文输入法下打出来的全角＠、全角句号，注册那边会替客户改掉，登录和找回以前不改：
// 历史账号报「请使用注册邮箱登录」，星芒账号报账号或密码不对，点去找回又报「请填写注册邮箱」。
test('a full-width at sign and full stop in a login email are corrected for both account sources (F2)', async () => {
  const page = await open()
  try {
    await page.getByTestId('login-account').fill(' 123456＠qq。com ')
    await page.getByTestId('login-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).find((item) => item.method === 'login').input, { username: '123456@qq.com', password: 'fixture-password', siteId: 'solov' })
    assert.equal(await page.getByTestId('login-account').inputValue(), '123456@qq.com')
  } finally { await page.close() }
  const history = await open('packageSite=api')
  try {
    await history.getByTestId('login-account').fill('abc﹫163．com')
    await history.getByTestId('login-password').fill('fixture-password')
    await history.getByTestId('auth-agree').check()
    await history.getByTestId('login-submit').click()
    await history.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.equal(await history.getByText('历史账号请使用注册邮箱登录').count(), 0)
    assert.deepEqual((await calls(history)).find((item) => item.method === 'login').input, { username: 'abc@163.com', password: 'fixture-password', siteId: 'solov-api' })
    assert.equal(await history.getByTestId('login-account').inputValue(), 'abc@163.com')
  } finally { await history.close() }
})

test('recovery corrects a full-width email, including one carried over from the login form (F2)', async () => {
  const page = await open()
  try {
    await page.getByTestId('login-account').fill('person＠example。test')
    await page.getByTestId('login-forgot').click()
    await page.getByTestId('forgot-password-dialog').waitFor()
    assert.equal(await page.getByTestId('forgot-email').inputValue(), 'person@example.test')
  } finally { await page.close() }
  const recovery = await open('scenario=recovery')
  try {
    await recovery.getByTestId('forgot-email').fill(' person＠example。test ')
    await recovery.getByTestId('forgot-send').click()
    await recovery.getByTestId('forgot-token').waitFor()
    assert.equal(await recovery.getByText('请填写注册邮箱', { exact: true }).count(), 0)
    assert.deepEqual((await calls(recovery)).at(-1), { method: 'send-reset', input: { email: 'person@example.test', siteId: 'solov' } })
    await recovery.getByTestId('forgot-token').fill('a-valid-reset-token')
    await recovery.getByTestId('forgot-reset').click()
    await recovery.waitForFunction(() => document.documentElement.dataset.calls?.includes('"reset"'))
    assert.deepEqual((await calls(recovery)).find((item) => item.method === 'reset').input, { email: 'person@example.test', token: 'a-valid-reset-token', siteId: 'solov' })
  } finally { await recovery.close() }
})

test('an email that is already registered offers to log in with it', async () => {
  const page = await open('scenario=register&emailTaken=1')
  try {
    await page.getByTestId('register-email').fill('fixture@example.test')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.getByTestId('auth-error').filter({ hasText: '该邮箱已被注册' }).waitFor()
    await page.getByTestId('auth-exit-login').click()
    await page.getByTestId('login-dialog').waitFor()
    assert.equal(await page.getByTestId('login-account').inputValue(), 'fixture@example.test')
  } finally { await page.close() }
})

test('pending registration blocks close and mode changes then focuses the password on return to login', async () => {
  const page = await open('scenario=register&pending=register&fail=1')
  try {
    await page.getByTestId('register-email').fill('fixture@example.test')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-user').fill('fixture-member')
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    assert.equal(await page.getByTestId('register-cancel').isDisabled(), true)
    assert.equal(await page.getByTestId('register-login').isDisabled(), true)
    assert.equal(await page.getByTestId('auth-terms').isDisabled(), true)
    assert.equal(await page.getByTestId('register-dialog').locator('[data-modal-close]').isDisabled(), true)
    await page.keyboard.press('Escape')
    assert.equal(await page.getByTestId('register-dialog').count(), 1)
    assert.equal((await calls(page)).filter((item) => item.method === 'close').length, 0)
    await page.evaluate(() => window.authHarness.release('register'))
    await page.getByTestId('login-dialog').waitFor()
    await page.waitForFunction(() => document.activeElement?.id === 'login-password')
    assert.equal(await page.getByTestId('login-submit').isEnabled(), true)
  } finally { await page.close() }
})

test('registration authenticates through a separate login request before reporting success', async () => {
  const page = await open('scenario=register')
  try {
    await page.getByTestId('register-email').fill('fixture@example.test')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-user').fill('fixture-member')
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).map((item) => item.method), ['register', 'login', 'authenticated', 'notice'])
    assert.deepEqual((await calls(page)).find((item) => item.method === 'login').input, { username: 'fixture-member', password: 'fixture-password', siteId: 'solov' })
    assert.equal((await calls(page)).find((item) => item.method === 'notice').input, '注册成功，已自动登录')
  } finally { await page.close() }
})

test('registration does not report success when the main process is not signed in after the automatic login', async () => {
  const page = await open('scenario=register&sessionLost=1')
  try {
    await page.getByTestId('register-email').fill('fixture@example.test')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-user').fill('fixture-member')
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('register-submit').click()
    await page.getByTestId('login-dialog').waitFor()
    await page.getByTestId('auth-message').filter({ hasText: '登录状态未能保持' }).waitFor()
    assert.equal(await page.getByTestId('login-account').inputValue(), 'fixture-member')
    assert.equal(await page.getByTestId('login-password').inputValue(), 'fixture-password')
    assert.deepEqual((await calls(page)).map((item) => item.method), ['register', 'login'])
  } finally { await page.close() }
})

test('registering without ticking the agreement asks once in a prompt and goes on from 同意并注册', async () => {
  const page = await open('scenario=register')
  try {
    assert.equal(await page.getByTestId('register-password-confirm').count(), 0)
    await page.getByTestId('register-email').fill('fixture@example.test')
    await page.getByTestId('register-code').fill('123456')
    await page.getByTestId('register-user').fill('fixture-member')
    // The fields come first: a missing password is pointed out without the prompt.
    await page.getByTestId('register-submit').click()
    await page.getByText('密码至少 8 位', { exact: true }).waitFor()
    assert.equal(await page.getByTestId('register-agree-prompt').count(), 0)
    await page.getByTestId('register-password').fill('fixture-password')
    await page.getByTestId('register-submit').click()
    const prompt = page.getByTestId('register-agree-prompt')
    await prompt.waitFor()
    assert.equal((await prompt.getByRole('heading').innerText()).trim(), '注册前请阅读并同意《用户协议》和《隐私政策》。')
    assert.equal(await page.getByText('请先同意用户协议和隐私政策').count(), 0)
    assert.deepEqual(await calls(page), [])
    // 取消 sends nothing and leaves the box unticked.
    await prompt.getByRole('button', { name: '取消' }).click()
    await page.waitForFunction(() => document.querySelector('[data-testid="register-agree-prompt"]') === null)
    assert.equal(await page.getByTestId('auth-agree').isChecked(), false)
    assert.deepEqual(await calls(page), [])
    // Reading an agreement from the prompt comes back to the prompt with the form intact.
    await page.getByTestId('register-submit').click()
    await prompt.waitFor()
    await page.getByTestId('register-agree-terms').click()
    await page.getByRole('heading', { name: 'Test Agreement' }).waitFor()
    await page.getByTestId('legal-document-close').click()
    await prompt.waitFor()
    assert.equal(await page.getByTestId('register-password').inputValue(), 'fixture-password')
    await prompt.getByRole('button', { name: '同意并注册' }).click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).map((item) => item.method), ['register', 'login', 'authenticated', 'notice'])
    assert.deepEqual((await calls(page)).find((item) => item.method === 'register').input, { email: 'fixture@example.test', username: 'fixture-member', password: 'fixture-password', verificationCode: '123456' })
  } finally { await page.close() }
  // 同意并注册 ticks the box for real: when the automatic login falls back to the login form, it is already agreed there.
  const fallback = await open('scenario=register&fail=1')
  try {
    await fallback.getByTestId('register-email').fill('fixture@example.test')
    await fallback.getByTestId('register-code').fill('123456')
    await fallback.getByTestId('register-user').fill('fixture-member')
    await fallback.getByTestId('register-password').fill('fixture-password')
    await fallback.getByTestId('register-submit').click()
    await fallback.getByTestId('register-agree-prompt').getByRole('button', { name: '同意并注册' }).click()
    await fallback.getByTestId('login-dialog').waitFor()
    assert.equal(await fallback.getByTestId('auth-agree').isChecked(), true)
    assert.deepEqual((await calls(fallback)).map((item) => item.method), ['register', 'login'])
  } finally { await fallback.close() }
})

test('recovery requests block closing and focus each next field only after completion', async () => {
  const page = await open('scenario=recovery&pending=send-reset&pending=reset&pending=copy')
  try {
    await page.getByTestId('forgot-email').fill('fixture@example.test')
    await page.getByTestId('forgot-send').click()
    assert.equal(await page.getByTestId('forgot-back-login').isDisabled(), true)
    assert.equal(await page.getByTestId('forgot-password-dialog').locator('[data-modal-close]').isDisabled(), true)
    await page.keyboard.press('Escape')
    assert.equal(await page.getByTestId('forgot-password-dialog').count(), 1)
    await page.evaluate(() => window.authHarness.release('send-reset'))
    await page.waitForFunction(() => document.activeElement?.id === 'forgot-token')
    await page.getByTestId('forgot-token').fill('a-valid-reset-token')
    await page.getByTestId('forgot-reset').click()
    assert.equal(await page.getByTestId('forgot-change-email').isDisabled(), true)
    assert.equal(await page.getByTestId('forgot-back-login').isDisabled(), true)
    await page.evaluate(() => window.authHarness.release('reset'))
    await page.waitForFunction(() => document.activeElement?.id === 'forgot-set-password')
    await page.getByTestId('forgot-use-temp').click()
    await page.waitForFunction(() => document.activeElement?.id === 'forgot-new-password')
    await page.getByTestId('forgot-copy-password').click()
    assert.equal(await page.getByTestId('forgot-finish').isDisabled(), true)
    await page.evaluate(() => window.authHarness.release('copy'))
    await page.getByTestId('forgot-finish').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).find((item) => item.method === 'login').input, { username: 'fixture@example.test', password: 'new-test-password', siteId: 'solov' })
    assert.equal((await calls(page)).filter((item) => item.method === 'close').length, 0)
  } finally { await page.close() }
})

test('welcome renders the final star orbit and real brand assets in the dark/light platform matrix', async () => {
  for (const theme of ['light', 'dark']) for (const os of ['win', 'mac']) {
    const page = await open(`scenario=welcome&theme=${theme}&os=${os}`)
    try {
      await page.getByTestId('welcome-orbit-scene').waitFor()
      // UI v4.0 has two palettes and no skins: the document follows data-theme alone.
      assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), undefined)
      assert.equal(await page.locator('.auth-orbit-satellite').count(), 4)
      assert.equal(await page.locator('.frame,.ptile,.welcome-preview-workbench').count(), 0)
      await page.waitForFunction(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0))
      // 星空照 0.2.18：170 颗星和连线是画一次的 SVG，整页没有一块逐帧重画的画布（批次性能要求 批03 第 2 条）。
      assert.equal(await page.locator('.auth-welcome canvas').count(), 0)
      assert.match(await page.getByTestId('welcome-starfield').evaluate((layer) => getComputedStyle(layer).backgroundImage), /radial-gradient/)
      assert.equal(await page.locator('.auth-stars-twinkle').count(), 5)
      assert.equal(await page.locator('.auth-stars-twinkle circle').count(), 170)
      assert.ok(await page.locator('.auth-star-links line').count() > 0)
      assert.equal(await page.locator('.auth-orbit-ellipses > i').count(), 3)
      assert.equal(await page.locator('.auth-orbit-hud').count(), 0)
      assert.equal(await page.getByTestId('welcome-page').getAttribute('data-motion-paused'), 'true')
      assert.ok(await page.locator('.auth-orbit-ring, .auth-orbit-planet, .auth-stars-twinkle, .auth-meteor, .auth-orbit-ellipses > *, .auth-orbit-beam').evaluateAll((items) => items.every((item) => getComputedStyle(item).animationName === 'none')))
      const geometry = await page.evaluate(() => ({ width: document.querySelector('.auth-welcome').getBoundingClientRect().width, logo: document.querySelector('.auth-welcome-brand img').getBoundingClientRect().height, footer: document.querySelector('.auth-welcome-foot').getBoundingClientRect().bottom, scene: document.querySelector('.auth-orbit-scene').getBoundingClientRect() }))
      assert.equal(geometry.width, 1280)
      assert.equal(geometry.logo, 64)
      assert.ok(geometry.footer <= 900, 'welcome feature strip remains visible')
      assert.ok(geometry.scene.right <= 1280 && geometry.scene.width > 300, 'the orbit stays inside the viewport at a readable size')
      const titlebar = await page.getByTestId('window-titlebar').evaluate((element) => ({ height: element.getBoundingClientRect().height, drag: getComputedStyle(element).getPropertyValue('-webkit-app-region') }))
      // v4 把系统按钮那条压到 44 高，登录前这一条要跟它一样高，右上角三个键才落在条里。
      assert.equal(titlebar.height, os === 'mac' ? 46 : 44)
      assert.equal(titlebar.drag, 'drag')
      await page.screenshot({ path: path.join(output, `welcome-${theme}-${os}.png`) })
    } finally { await page.close() }
  }
})

// 冲着做图、做视频来的客户在欢迎页上也看得到：第三张小卡片说的是画布和视频剪辑，不再是对账（Y3）。
test('welcome tells people it does more than code in the third card', async () => {
  const page = await open('scenario=welcome')
  try {
    const cards = page.locator('.auth-welcome-feature strong')
    assert.deepEqual(await cards.allInnerTexts(), ['无需输入命令', '一个账号就够', '不止写代码'])
    assert.equal(await page.locator('.auth-welcome-feature').nth(2).locator('p').innerText(), '聊天、出图、画布、视频剪辑，用的是同一个账号。')
    assert.equal(await page.getByText('用量随时能对账').count(), 0)
  } finally { await page.close() }
})

// 0.2.27 发版前复查 C4-39「历史欢迎去视频」（yoyo 12-14「这些都要放进0.2.27」）：历史站那套包的账号不能做视频，
// 第三张小卡片不提视频剪辑；星芒站那套照旧。
test('the history package welcome does not promise video editing in the third card', async () => {
  const page = await open('scenario=welcome&packageSite=api')
  try {
    assert.deepEqual(await page.locator('.auth-welcome-feature strong').allInnerTexts(), ['无需输入命令', '一个账号就够', '不止写代码'])
    assert.equal(await page.locator('.auth-welcome-feature').nth(2).locator('p').innerText(), '聊天、出图、画布，用的是同一个账号。')
  } finally { await page.close() }
})

// 品牌和侧栏同一套（标志加「星芒 AI」字样），标志下面不再有一排和星轨重复的工具。
test('welcome shows the sidebar brand without the row of tools under it', async () => {
  const page = await open('scenario=welcome')
  try {
    await page.getByTestId('welcome-orbit-scene').waitFor()
    const sources = await page.locator('.auth-welcome-brand img').evaluateAll((images) => images.map((image) => image.getAttribute('src')))
    assert.equal(sources.length, 2)
    assert.match(sources[0], /symbol/)
    assert.match(sources[1], /wordmark/)
    assert.equal(await page.locator('.auth-welcome img[src*="horizontal"]').count(), 0)
    assert.equal(await page.locator('.auth-welcome-brands').count(), 0)
    assert.equal(await page.locator('.auth-welcome-copy').getByText('Claude Code').count(), 0)
  } finally { await page.close() }
})

// 照 0.2.18 四颗（yoyo 2026-10-16：Gemini CLI 不装了，Gemini 模型还能用，星轨上留着它）在同一条轨道上
// 每隔 90° 一个、同向公转：转到哪个角度都不会叠在一起。
test('welcome keeps the four orbit labels evenly spaced on one orbit so they never overlap', async () => {
  const page = await open('scenario=welcome')
  try {
    await page.getByTestId('welcome-orbit-scene').waitFor()
    assert.equal(await page.locator('.auth-orbit-ring').count(), 1)
    assert.deepEqual(await page.locator('.auth-orbit-satellite').allInnerTexts(), ['Claude Code', 'Codex CLI', 'Gemini', 'Grok CLI'])
    for (let spin = 0; spin < 90; spin += 5) {
      const boxes = await page.evaluate((angle) => {
        // 动画默认停着（夹具默认减少动画），直接把轨道转到这个角度、工具反着转回来，和动画走到这一帧时一样。
        const ring = document.querySelector('.auth-orbit-ring')
        ring.style.transform = `rotate(${angle}deg)`
        for (const planet of ring.querySelectorAll('.auth-orbit-planet')) planet.style.transform = `rotate(${-angle}deg)`
        const center = ring.getBoundingClientRect()
        const cx = center.left + center.width / 2, cy = center.top + center.height / 2
        return [...ring.querySelectorAll('.auth-orbit-satellite')].map((item) => {
          const rect = item.getBoundingClientRect()
          const x = rect.left + rect.width / 2 - cx, y = rect.top + rect.height / 2 - cy
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, distance: Math.hypot(x, y), angle: Math.atan2(y, x) * 180 / Math.PI }
        })
      }, spin)
      assert.equal(boxes.length, 4)
      for (const box of boxes) assert.ok(Math.abs(box.distance - boxes[0].distance) < 1, `every tool is on the same orbit at ${spin}deg`)
      for (let index = 1; index < boxes.length; index++) {
        const gap = ((boxes[index].angle - boxes[index - 1].angle) % 360 + 360) % 360
        assert.ok(Math.abs(gap - 90) < 1, `tools ${index - 1} and ${index} sit 90deg apart at ${spin}deg (got ${gap})`)
      }
      for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
        const apart = boxes[a].right <= boxes[b].left || boxes[b].right <= boxes[a].left || boxes[a].bottom <= boxes[b].top || boxes[b].bottom <= boxes[a].top
        assert.ok(apart, `tools ${a} and ${b} do not overlap at ${spin}deg`)
      }
    }
  } finally { await page.close() }
})

// 满屏一层的透明度一变，整个窗口就要重新合成：慢慢变的几样都按 steps() 在同一个 0.2 秒的拍子上换档，
// 轨道每秒 30 档，只有流星（11 秒里划 1.4 秒）是平滑的。拍子一乱，软件绘制下显卡进程又会吃满一个核。
test('welcome steps its slow animations on one shared beat', async () => {
  const page = await open('scenario=welcome&motion')
  try {
    await page.getByTestId('welcome-orbit-scene').waitFor()
    const timings = await page.evaluate(() => document.getAnimations().filter((animation) => animation instanceof CSSAnimation).map((animation) => {
      // CSS 的 animation-timing-function 落在每个关键帧上，不在整段动画的 timing 上。
      const timing = animation.effect.getTiming(), keyframes = animation.effect.getKeyframes()
      return { name: animation.animationName, duration: timing.duration, delay: timing.delay, easing: keyframes[0].easing, keyframes: keyframes.length }
    }))
    assert.ok(timings.length >= 10, JSON.stringify(timings))
    for (const timing of timings) {
      if (timing.name.startsWith('auth-meteor')) continue
      const steps = /^steps\((\d+)/.exec(timing.easing)
      assert.ok(steps, `${timing.name} changes in steps: ${JSON.stringify(timing)}`)
      // steps() 作用在每两个关键帧之间；auth-core 和 auth-beam 是 0% / 50% / 100% 两段。
      const segments = Math.max(1, timing.keyframes - 1)
      const beat = timing.name === 'auth-spin' ? 1000 / 30 : 200
      const step = timing.duration / segments / Number(steps[1])
      assert.ok(Math.abs(step - beat) < .01, `${timing.name} steps every ${beat}ms: ${JSON.stringify(timing)}`)
      assert.ok(Math.abs(timing.delay / beat - Math.round(timing.delay / beat)) < .001, `${timing.name} starts on the beat: ${JSON.stringify(timing)}`)
    }
  } finally { await page.close() }
})

// 不再定死最少 700 高：1280×690 一屏放得下；更矮的窗口外面那层能滚到客服二维码。
test('welcome fits a 1280 by 690 window and scrolls to the support code in a 560 one', async () => {
  const page = await open('scenario=welcome')
  try {
    await page.getByTestId('welcome-orbit-scene').waitFor()
    await page.setViewportSize({ width: 1280, height: 690 })
    const fit = await page.evaluate(() => {
      const content = document.querySelector('.auth-window-content')
      return { scroll: content.scrollHeight - content.clientHeight, support: document.querySelector('[data-testid="welcome-support"]').getBoundingClientRect().bottom, labels: Math.max(...[...document.querySelectorAll('.auth-orbit-planet')].map((item) => item.getBoundingClientRect().bottom)), foot: document.querySelector('.auth-welcome-foot').getBoundingClientRect().top }
    })
    assert.ok(fit.scroll <= 0, `nothing to scroll at 690: ${JSON.stringify(fit)}`)
    assert.ok(fit.support <= 690, `the support card is on the first screen at 690: ${JSON.stringify(fit)}`)
    assert.ok(fit.labels <= fit.foot, `the tool names on the orbit stay above the cards: ${JSON.stringify(fit)}`)
    await page.setViewportSize({ width: 1280, height: 560 })
    const support = page.getByTestId('welcome-support')
    await support.scrollIntoViewIfNeeded()
    const box = await support.boundingBox()
    // 滚到底时卡片下沿可能落在半个像素上。
    assert.ok(box.y >= 0 && box.y + box.height <= 561, `the support card can be scrolled into view at 560: ${JSON.stringify(box)}`)
    const overlap = await page.evaluate(() => {
      const copy = document.querySelector('.auth-welcome-copy').getBoundingClientRect()
      const foot = document.querySelector('.auth-welcome-foot').getBoundingClientRect()
      return copy.bottom - foot.top
    })
    assert.ok(overlap <= 0, 'the hero never runs into the cards below it')
  } finally { await page.close() }
})

test('welcome stops every animation when motion is reduced, and on a low-end computer', async () => {
  function running(page) {
    // Only keyframe animations: the clicked button's hover transition is not what this is about.
    return page.evaluate(() => document.getAnimations().filter((animation) => animation instanceof CSSAnimation && animation.playState === 'running').length)
  }
  const page = await open('scenario=welcome&motion')
  try {
    await page.getByTestId('welcome-orbit-scene').waitFor()
    assert.equal(await page.getByTestId('welcome-page').getAttribute('data-motion-paused'), 'false')
    assert.ok(await running(page) > 0, 'the orbit animates when nothing asks it to stop')
    await page.getByTestId('welcome-motion').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="welcome-page"]')?.dataset.motionPaused === 'true')
    // A rule more specific than the pause rule used to keep one ellipse breathing.
    assert.equal(await running(page), 0)
  } finally { await page.close() }
  const lowEnd = await open('scenario=welcome&motion&lowEnd')
  try {
    await lowEnd.getByTestId('welcome-orbit-scene').waitFor()
    assert.equal(await lowEnd.getByTestId('welcome-page').getAttribute('data-motion-paused'), 'true')
    assert.equal(await running(lowEnd), 0)
    // Nothing to switch on or off there, so the switch is not offered.
    assert.equal(await lowEnd.getByTestId('welcome-motion').count(), 0)
  } finally { await lowEnd.close() }
})

// 批次性能要求 批03 第 3 条：窗口没焦点或看不见时星轨和闪烁停在原地，回来接着转。
test('welcome holds its animations in place while the window is in the background', async () => {
  function running(page) {
    return page.evaluate(() => document.getAnimations().filter((animation) => animation instanceof CSSAnimation && animation.playState === 'running').length)
  }
  const page = await open('scenario=welcome&motion')
  try {
    await page.getByTestId('welcome-orbit-scene').waitFor()
    assert.equal(await page.getByTestId('welcome-page').getAttribute('data-motion-idle'), 'false')
    assert.ok(await running(page) > 0)
    // 无头浏览器里窗口一直算有焦点：替它说一声「没焦点了」再发 blur。
    await page.evaluate(() => { document.hasFocus = () => false; window.dispatchEvent(new Event('blur')) })
    await page.waitForFunction(() => document.querySelector('[data-testid="welcome-page"]')?.dataset.motionIdle === 'true')
    assert.equal(await running(page), 0)
    assert.ok(await page.evaluate(() => document.getAnimations().filter((animation) => animation instanceof CSSAnimation).every((animation) => animation.playState === 'paused')), 'paused where they were instead of removed')
    await page.evaluate(() => { document.hasFocus = () => true; window.dispatchEvent(new Event('focus')) })
    await page.waitForFunction(() => document.querySelector('[data-testid="welcome-page"]')?.dataset.motionIdle === 'false')
    assert.ok(await running(page) > 0)
  } finally { await page.close() }
})

test('welcome offers the theme switch in its window bar and never names or points to the other package', async () => {
  const page = await open('scenario=welcome&theme=dark')
  try {
    await page.getByTestId('welcome-orbit-scene').waitFor()
    const theme = page.getByTestId('welcome-theme')
    assert.equal(await theme.getAttribute('aria-label'), '切换深浅色')
    assert.equal(await page.getByTestId('window-titlebar').getByTestId('welcome-theme').count(), 1)
    assert.equal(await theme.evaluate((element) => getComputedStyle(element.parentElement).getPropertyValue('-webkit-app-region')), 'no-drag')
    await theme.click()
    assert.equal(await page.getByTestId('welcome-history-login').count(), 0)
    assert.equal(await page.getByTestId('welcome-other-download').count(), 0)
    assert.doesNotMatch(await page.locator('.auth-welcome').innerText(), /历史|专用版/)
    assert.deepEqual(await calls(page), [{ method: 'theme' }])
    assert.equal(await page.locator('.auth-welcome h1').innerText(), '安装即用的\nAI 编程工具')
    await page.getByTestId('welcome-register').click()
    assert.equal((await calls(page)).at(-1).method, 'register-entry')
  } finally { await page.close() }
  const history = await open('scenario=welcome&packageSite=api')
  try {
    await history.getByTestId('welcome-orbit-scene').waitFor()
    assert.equal(await history.getByTestId('welcome-register').count(), 0)
    assert.equal(await history.getByTestId('welcome-other-download').count(), 0)
    assert.doesNotMatch(await history.locator('.auth-welcome').innerText(), /星芒账号|专用版/)
  } finally { await history.close() }
})

test('auth and guide default surfaces fit the fixed desktop frame in both themes', async () => {
  for (const theme of ['light', 'dark']) for (const scenario of ['login', 'register', 'recovery', 'guide', 'splash']) {
    const page = await open(`scenario=${scenario}&theme=${theme}`)
    try {
      await page.locator(scenario === 'guide' ? '[data-testid="start-guide"]' : scenario === 'splash' ? '.auth-splash' : '.auth-form').waitFor()
      const overflow = await page.evaluate(() => {
        const visible = [...document.querySelectorAll('button,input')].filter((item) => item.getBoundingClientRect().width > 0)
        return visible.filter((item) => { const rect = item.getBoundingClientRect(); return rect.left < 0 || rect.right > innerWidth || rect.top < 0 || rect.bottom > innerHeight }).map((item) => item.getAttribute('data-testid') || item.textContent)
      })
      assert.deepEqual(overflow, [], `${scenario}/${theme} controls stay reachable`)
      // v4 的引导是弹窗，不再自带一条窗口条；只有启动画面还铺满整窗。
      assert.equal(await page.getByTestId('window-titlebar').count(), scenario === 'splash' ? 1 : 0)
      await page.screenshot({ path: path.join(output, `${scenario}-${theme}.png`) })
    } finally { await page.close() }
  }
})


test('the history package restores only history credentials and makes login explicit', async () => {
  const page = await open('packageSite=api&remembered=1&turnstile=1')
  try {
    await page.waitForFunction(() => document.querySelector('[data-testid="login-password"]')?.value === 'solov-api-remembered-password')
    assert.doesNotMatch(await page.getByTestId('login-dialog').innerText(), /Sub2API|NewAPI|new-api|api\.solov|xm\.solov/i)
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    const login = (await calls(page)).find((entry) => entry.method === 'login').input
    assert.deepEqual(login, { username: 'same@example.test', password: 'solov-api-remembered-password', siteId: 'solov-api' })
    assert.equal(await page.evaluate(() => document.documentElement.dataset.savedSite), 'solov-api')
    await page.screenshot({ path: path.join(output, 'login-source-selected.png') })
  } finally { await page.close() }
})

test('late remembered credentials cannot overwrite a typed password', async () => {
  const page = await open('packageSite=api&remembered=1&pending=remembered-solov-api')
  try {
    await page.getByTestId('login-account').fill('typed@example.test')
    await page.getByTestId('login-password').fill('typed-password')
    await page.evaluate(() => { window.authHarness.release('remembered-solov-api') })
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).find((entry) => entry.method === 'login').input, { username: 'typed@example.test', password: 'typed-password', siteId: 'solov-api' })
  } finally { await page.close() }
})

test('a pending history login locks the form and 2FA keeps it on the history account without retrying elsewhere', async () => {
  const page = await open('packageSite=api&pending=login&twoFactor=1')
  try {
    await page.getByTestId('login-account').fill('same@example.test')
    await page.getByTestId('login-password').fill('test-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    assert.equal(await page.getByTestId('login-forgot').isDisabled(), true)
    assert.equal(await page.getByTestId('login-cancel').isDisabled(), true)
    await page.keyboard.press('Enter')
    await page.evaluate(() => window.authHarness.release('login'))
    await page.getByTestId('auth-error').filter({ hasText: '双重验证' }).waitFor()
    assert.equal(await page.getByTestId('login-password').inputValue(), 'test-password')
    assert.equal((await calls(page)).find((entry) => entry.method === 'login').input.siteId, 'solov-api')
    await page.getByTestId('auth-open-website').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('external'))
    assert.deepEqual((await calls(page)).map((entry) => entry.method), ['login', 'external'])
    assert.equal((await calls(page))[1].input, 'https://api.solov.cc')
  } finally { await page.close() }
})

test('a current account with two-step verification finishes login with the code from its authenticator', async () => {
  const page = await open('totp=1')
  try {
    await page.getByTestId('login-account').fill('totp@example.test')
    await page.getByTestId('login-password').fill('test-password')
    await page.getByTestId('login-remember').check()
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.getByTestId('login-2fa-hint').filter({ hasText: '6 位数字' }).waitFor()
    assert.equal(await page.getByTestId('auth-error').count(), 0)
    assert.equal(await page.getByTestId('auth-open-website').count(), 0)
    assert.equal(await page.getByTestId('login-password').count(), 0)
    await page.waitForFunction(() => document.activeElement?.id === 'login-2fa-code')
    await page.getByTestId('login-2fa-code').fill('12345')
    await page.getByTestId('login-2fa-submit').click()
    await page.getByTestId('auth-error').filter({ hasText: '6 位数字' }).waitFor()
    await page.getByTestId('login-2fa-code').fill('111111')
    await page.keyboard.press('Enter')
    await page.getByTestId('auth-error').filter({ hasText: '验证码错误或已过期' }).waitFor()
    assert.equal(await page.getByTestId('login-2fa-code').inputValue(), '')
    await page.getByTestId('login-2fa-code').fill('123 456')
    await page.getByTestId('login-2fa-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    const recorded = await calls(page)
    assert.deepEqual(recorded.filter((entry) => entry.method === 'two-factor').map((entry) => entry.input), ['111111', '123456'])
    assert.deepEqual(recorded.find((entry) => entry.method === 'remember').input, { identifier: 'totp@example.test', password: 'test-password' })
    assert.equal(recorded.filter((entry) => entry.method === 'login').length, 1)
  } finally { await page.close() }
})

test('two-step verification offers a backup code and sends the user back to the password once the wait is too long', async () => {
  const page = await open('totp=1&totpExpired=1')
  try {
    await page.getByTestId('login-account').fill('totp@example.test')
    await page.getByTestId('login-password').fill('test-password')
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.getByTestId('login-2fa-switch').click()
    await page.getByTestId('login-2fa-hint').filter({ hasText: '备用码' }).waitFor()
    assert.equal(await page.getByTestId('login-2fa-code').getAttribute('placeholder'), '备用码')
    await page.getByTestId('login-2fa-code').fill('abcd-efgh')
    await page.getByTestId('login-2fa-submit').click()
    await page.getByTestId('auth-error').filter({ hasText: '验证已超时，请重新输入密码登录' }).waitFor()
    await page.getByTestId('login-password').waitFor()
    assert.equal(await page.getByTestId('login-password').inputValue(), '')
    assert.equal(await page.getByTestId('login-account').inputValue(), 'totp@example.test')
    assert.equal((await calls(page)).find((entry) => entry.method === 'two-factor').input, 'abcd-efgh')
  } finally { await page.close() }
})

test('historical account recovery opens its official source and never sends a reset to the primary source', async () => {
  const page = await open('packageSite=api')
  try {
    await page.getByTestId('login-account').fill('same@example.test')
    await page.getByTestId('login-forgot').click()
    await page.getByTestId('forgot-official-help').waitFor()
    assert.equal((await page.getByTestId('forgot-official-help').innerText()).trim(), '历史账号需前往官网找回密码。如无法找回，请联系客服。')
    assert.equal(await page.getByTestId('forgot-send').count(), 0)
    assert.equal(await page.getByTestId('forgot-token').count(), 0)
    await page.getByTestId('forgot-open-website').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('external'))
    assert.deepEqual(await calls(page), [{ method: 'external', input: 'https://api.solov.cc' }])
    // 句末「联系客服」打开软件里的客服，跟登录失败时那颗一样。
    await page.getByTestId('forgot-official-help').getByTestId('forgot-help').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('help'))
    assert.deepEqual((await calls(page)).map((entry) => entry.method), ['external', 'help'])
    await page.getByTestId('forgot-back-login').click()
    assert.equal(await page.getByRole('heading', { name: '登录历史账号' }).count(), 1)
    assert.equal(await page.getByTestId('login-account').inputValue(), 'same@example.test')
    assert.deepEqual((await calls(page)).filter((entry) => entry.method === 'send-reset'), [])
  } finally { await page.close() }
  // The main package sends its reset to the main account only.
  const main = await open()
  try {
    await main.getByTestId('login-account').fill('same@example.test')
    await main.getByTestId('login-forgot').click()
    await main.getByTestId('forgot-send').click()
    await main.getByTestId('forgot-token').waitFor()
    assert.deepEqual((await calls(main)).at(-1), { method: 'send-reset', input: { email: 'same@example.test', siteId: 'solov' } })
  } finally { await main.close() }
})

test('the actual add-account flow preserves the current login on failure and adds the account kind of its package', async () => {
  for (const target of ['solov-api', 'solov']) {
    const page = await open(target === 'solov' ? '' : 'apiPackage=1&sub2api=1', true)
    try {
      await page.getByTestId('tool-row-codex').waitFor()
      const previous = await page.evaluate(() => window.xingmang.getAccountSession())
      // v4 侧栏账号卡上没有「切换账号」了，它在个人中心「账号概览」底下那条「当前登录」上。
      await page.getByTestId('sidebar-account-open').click()
      await page.getByTestId('account-switch').click()
      await page.getByRole('dialog', { name: '切换账号', exact: true }).getByTestId('account-add').click()
      assert.equal(await page.getByTestId('auth-source').count(), 0)
      await page.getByTestId('login-account').fill('same@example.test')
      await page.getByTestId('login-password').fill('same-test-password')
      await page.getByTestId('auth-agree').check()
      await page.evaluate(() => { window.v2Test.fail = 'loginAccount' })
      await page.getByTestId('login-submit').click()
      await page.getByTestId('auth-error').waitFor()
      assert.deepEqual(await page.evaluate(() => window.xingmang.getAccountSession()), previous)
      assert.equal(await page.getByTestId('login-account').inputValue(), 'same@example.test')
      await page.evaluate(() => { window.v2Test.fail = '' })
      await page.getByTestId('login-submit').click()
      await page.getByTestId('login-dialog').waitFor({ state: 'hidden' })
      const current = await page.evaluate(() => window.xingmang.getAccountSession())
      assert.equal(current.siteId, target)
      assert.equal(current.authenticated, true)
      assert.deepEqual(await page.evaluate(() => window.v2Test.unexpected), [])
    } finally { await page.close() }
  }
})

test('account settings follow the package account so the verification entry matches that site', async () => {
  const page = await open('turnstile=solov-api')
  try {
    await page.getByTestId('login-dialog').waitFor()
    await page.waitForFunction(() => document.documentElement.dataset.statusSites === 'solov')
    assert.equal(await page.getByTestId('auth-verification-help').count(), 0)
  } finally { await page.close() }
  const history = await open('packageSite=api&turnstile=solov-api')
  try {
    await history.getByTestId('auth-verification-help').waitFor()
    assert.equal(await history.evaluate(() => document.documentElement.dataset.statusSites), 'solov-api')
    assert.doesNotMatch(await history.getByTestId('login-dialog').innerText(), /Sub2API|NewAPI|new-api|api\.solov|xm\.solov|站点/i)
    await history.getByTestId('auth-verification-help').click()
    await history.waitForFunction(() => document.documentElement.dataset.calls?.includes('help'))
  } finally { await history.close() }
})

// Playwright's keyboard only tracks Shift/Control/Alt/Meta, so the lock has to be
// stated on the event itself. Chromium fills getModifierState from these flags,
// which is exactly what the field reads.
async function typeWithCapsLock(page, testId, on) {
  await page.getByTestId(testId).evaluate((node, locked) => {
    for (const type of ['keydown', 'keyup']) node.dispatchEvent(new KeyboardEvent(type, { key: 'a', bubbles: true, modifierCapsLock: locked }))
  }, on)
}

test('password fields warn while Caps Lock is on and stop warning once it is off or the field is left', async () => {
  const page = await open()
  try {
    await page.getByTestId('login-password').fill('fixture-password')
    assert.equal(await page.getByTestId('login-password-caps').count(), 0)
    await page.getByTestId('login-password').focus()
    await typeWithCapsLock(page, 'login-password', true)
    await page.getByTestId('login-password-caps').waitFor()
    assert.equal((await page.getByTestId('login-password-caps').textContent()).trim(), '大写锁定已开启')
    // The warning has to reach the field itself, or a screen reader user hears nothing.
    assert.match(String(await page.getByTestId('login-password').getAttribute('aria-describedby')), /-caps(\s|$)/)
    assert.doesNotMatch(await page.getByTestId('login-dialog').innerText(), /Sub2API|NewAPI|new-api|api\.solov|xm\.solov|站点/i)
    await typeWithCapsLock(page, 'login-password', false)
    await page.waitForFunction(() => document.querySelector('[data-testid="login-password-caps"]') === null)
    await typeWithCapsLock(page, 'login-password', true)
    await page.getByTestId('login-password-caps').waitFor()
    await page.getByTestId('login-account').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="login-password-caps"]') === null)
    // The account field is not a password field, so the lock stays its own business there.
    await typeWithCapsLock(page, 'login-account', true)
    assert.equal(await page.getByTestId('login-account-caps').count(), 0)
    // The login draft survives the warning appearing and disappearing.
    assert.equal(await page.getByTestId('login-password').inputValue(), 'fixture-password')
  } finally { await page.close() }
})

test('the history package login and the registration password carry the same Caps Lock warning', async () => {
  const page = await open('packageSite=api')
  try {
    // The form focuses the empty account field on the next frame;
    // focusing the password before that lands would lose the warning to the blur.
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'login-account')
    await page.getByTestId('login-password').focus()
    await typeWithCapsLock(page, 'login-password', true)
    await page.getByTestId('login-password-caps').waitFor()
  } finally { await page.close() }
  const registration = await open('scenario=register')
  try {
    await registration.getByTestId('register-password').focus()
    await typeWithCapsLock(registration, 'register-password', true)
    await registration.getByTestId('register-password-caps').waitFor()
    // Leaving the field stops the warning, and coming back warns again from its own first key.
    await registration.getByTestId('register-user').focus()
    await registration.waitForFunction(() => document.querySelector('[data-testid="register-password-caps"]') === null)
    await registration.getByTestId('register-password').focus()
    await typeWithCapsLock(registration, 'register-password', true)
    await registration.getByTestId('register-password-caps').waitFor()
  } finally { await registration.close() }
})

// 记住密码只带出账号和密码，「同意用户协议」不替客户预先勾上（yoyo 2026-12-11「协议不预勾」）；
// 没勾就点登录时弹框问一句（yoyo 2026-12-13「登录八处全改」里的「登录弹同意」）。
test('remembered credentials fill the login form but leave the agreement unticked and ask for it in the prompt', async () => {
  const page = await open('remembered=1')
  try {
    await page.waitForFunction(() => document.querySelector('[data-testid="login-password"]')?.value === 'solov-remembered-password')
    assert.equal(await page.getByTestId('auth-agree').isChecked(), false)
    await page.getByTestId('login-submit').click()
    const prompt = page.getByTestId('login-agree-prompt')
    await prompt.waitFor()
    assert.deepEqual(await calls(page), [])
    await prompt.getByRole('button', { name: '取消' }).click()
    await page.waitForFunction(() => document.querySelector('[data-testid="login-agree-prompt"]') === null)
    assert.equal(await page.getByTestId('auth-agree').isChecked(), false)
    await page.getByTestId('auth-agree').check()
    await page.getByTestId('login-submit').click()
    await page.waitForFunction(() => document.documentElement.dataset.calls?.includes('authenticated'))
    assert.deepEqual((await calls(page)).find((entry) => entry.method === 'login').input, {
      username: 'same@example.test',
      password: 'solov-remembered-password',
      siteId: 'solov',
    })
  } finally { await page.close() }
})

test('blank registration points out the unticked agreement inline alongside field errors without popping the confirm dialog', async () => {
  const page = await open('scenario=register')
  try {
    await page.getByTestId('register-submit').click()
    await page.getByText('请填写正确的邮箱', { exact: true }).waitFor()
    await page.getByTestId('register-agree-error').waitFor()
    assert.equal(await page.getByTestId('register-agree-error').innerText(), '请阅读并勾选同意《用户协议》和《隐私政策》')
    assert.equal(await page.getByTestId('register-agree-prompt').count(), 0)
    // C4-36：红字挂在勾选框上，读屏软件 Tab 回勾选框时连同红字一起念；勾上以后两样都撤掉。
    const agree = page.getByTestId('auth-agree')
    assert.equal(await agree.getAttribute('aria-invalid'), 'true')
    const describedBy = await agree.getAttribute('aria-describedby')
    assert.ok(describedBy)
    assert.equal(await page.locator(`[id="${describedBy}"]`).getAttribute('data-testid'), 'register-agree-error')
    await agree.check()
    assert.equal(await page.getByTestId('register-agree-error').count(), 0)
    assert.equal(await agree.getAttribute('aria-invalid'), null)
    assert.equal(await agree.getAttribute('aria-describedby'), null)
  } finally { await page.close() }
})

test('alphanumeric 6-slot OTP supports typing, backspace, arrow navigation, paste normalization and error state', async () => {
  const page = await open('scenario=register')
  try {
    const otp = page.getByTestId('register-code-otp')
    const input = page.getByTestId('register-code')
    await otp.waitFor()
    assert.equal(await otp.locator('.auth-otp-slot').count(), 6)

    // 报错三态红框：空提交后挂上 data-invalid="true"。
    await page.getByTestId('register-submit').click()
    assert.equal(await otp.getAttribute('data-invalid'), 'true')

    // 字母+数字混排逐字输入、自动前进跳格、Backspace 回跳与左右方向键移动。
    await input.click()
    await page.keyboard.type('3fA')
    assert.equal(await otp.getAttribute('data-invalid'), null)
    assert.deepEqual(
      await otp.locator('.auth-otp-slot').evaluateAll((nodes) => nodes.map((node) => node.textContent)),
      ['3', 'f', 'A', '', '', ''],
    )
    assert.equal(await otp.locator('.auth-otp-slot[data-active="true"]').getAttribute('data-slot-index'), '3')

    await page.keyboard.press('Backspace')
    assert.deepEqual(
      await otp.locator('.auth-otp-slot').evaluateAll((nodes) => nodes.map((node) => node.textContent)),
      ['3', 'f', '', '', '', ''],
    )
    assert.equal(await otp.locator('.auth-otp-slot[data-active="true"]').getAttribute('data-slot-index'), '2')

    await page.keyboard.press('ArrowLeft')
    assert.equal(await otp.locator('.auth-otp-slot[data-active="true"]').getAttribute('data-slot-index'), '1')
    await page.keyboard.press('ArrowRight')
    assert.equal(await otp.locator('.auth-otp-slot[data-active="true"]').getAttribute('data-slot-index'), '2')

    // 整段粘贴清洗全角、空格与十六进制大小写。
    await input.fill(' ３ＦＡ 9C1 ')
    assert.deepEqual(
      await otp.locator('.auth-otp-slot').evaluateAll((nodes) => nodes.map((node) => node.textContent)),
      ['3', 'f', 'a', '9', 'c', '1'],
    )
  } finally { await page.close() }
})

test('6-slot OTP overwrites the clicked slot when full and pulls the code out of a pasted sentence', async () => {
  const page = await open('scenario=register')
  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
    const otp = page.getByTestId('register-code-otp')
    const input = page.getByTestId('register-code')
    await otp.waitFor()
    const slots = () => otp.locator('.auth-otp-slot').evaluateAll((nodes) => nodes.map((node) => node.textContent))

    // 填满以后点第 2 格改字：换掉这一格，最后一位不能被挤掉，光标停到下一格。
    await input.click()
    await page.keyboard.type('3fa9c1')
    const second = await otp.locator('.auth-otp-slot[data-slot-index="1"]').boundingBox()
    await page.mouse.click(second.x + second.width / 2, second.y + second.height / 2)
    await page.keyboard.type('e')
    assert.deepEqual(await slots(), ['3', 'e', 'a', '9', 'c', '1'])
    assert.equal(await input.inputValue(), '3ea9c1')
    assert.equal(await otp.locator('.auth-otp-slot[data-active="true"]').getAttribute('data-slot-index'), '2')
    await page.keyboard.type('b')
    assert.equal(await input.inputValue(), '3eb9c1')

    // 从邮件里整句复制：只取出那 6 位，原来框里的字整个换掉。
    await page.evaluate((text) => navigator.clipboard.writeText(text), '验证码：7D2E4F，10 分钟内有效')
    await input.focus()
    await page.keyboard.press('ControlOrMeta+V')
    assert.equal(await input.inputValue(), '7d2e4f')
    assert.deepEqual(await slots(), ['7', 'd', '2', 'e', '4', 'f'])

    // 不像验证码的一小段照旧逐字放进去。
    await input.fill('')
    await page.evaluate((text) => navigator.clipboard.writeText(text), '3fa')
    await page.keyboard.press('ControlOrMeta+V')
    assert.equal(await input.inputValue(), '3fa')
  } finally { await page.close() }
})
