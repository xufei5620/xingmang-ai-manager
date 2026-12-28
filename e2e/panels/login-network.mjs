import assert from 'node:assert/strict'
import { actionTimeoutMs } from '../harness.mjs'

/** 正式登录入口只接假服务。切换线路只记下改了哪一项，不碰本机的设置。 */
function installLoginNetworkBridge({ expired, diagnosis }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不可用', retryable: false } })
  const accountListeners = new Set()
  const state = window.loginNetwork = {
    attempts: 0,
    updates: [],
    expire: () => {
      for (const notify of accountListeners) notify({ type: 'session-expired', notice: { identifierHint: 'demo' } })
    },
  }
  const login = async () => {
    state.attempts += 1
    return { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: diagnosis, retryable: true } }
  }
  let snapshot = { settings: { route: 'route-1' }, pendingRestart: [], unavailable: [], instructions: '不该出现在登录页的内容' }
  const settings = {
    getSettings: async () => ok(snapshot),
    updateSettings: async (input) => {
      state.updates.push(input)
      if (input.route === 'route-2') return { ok: false, error: { code: 'SAVE_FAILED', customerMessage: '线路未能保存，请稍后重试。', retryable: false } }
      snapshot = { ...snapshot, settings: { ...snapshot.settings, ...input }, pendingRestart: ['route'] }
      return ok(snapshot)
    },
    subscribe: quiet,
  }
  window.xingmangUi = {
    account: {
      getSession: async () => ok({
        authenticated: expired,
        sessionRevision: 1,
        account: expired ? { userId: 7, username: 'demo' } : null,
        capabilities: { accountKind: 'xingmang', supportsPasswordLogin: true },
        pendingTwoFactor: null,
      }),
      getRememberedLogin: async () => ok({ identifier: null, hasStoredCredential: false }),
      getProfile: unsupported,
      login,
      reauthenticate: login,
      subscribe: (listener) => { accountListeners.add(listener); return () => accountListeners.delete(listener) },
    },
    window: { getState: async () => ok({ platform: 'windows', theme: 'light' }), reportReady: async () => ok({ recorded: true }), subscribe: quiet },
    chat: { listProviders: unsupported, listConversations: unsupported, listDrafts: unsupported, subscribe: quiet },
    billing: { getBalance: unsupported, subscribe: quiet },
    domains: { list: async () => ok({ ready: ['settings'], failed: [] }), forSession: () => ({ settings }) },
  }
}

export default function register({ check, open, visit }) {
  for (const expired of [false, true]) {
    check(`login network settings keep the diagnosis and typed password during ${expired ? 'reauthentication' : 'sign-in'}`, async (shared) => {
      await open('首页')
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      page.setDefaultTimeout(actionTimeoutMs)
      const origin = new URL(shared.url()).origin
      const diagnosis = expired ? '系统中设置的代理无法连接，请检查代理或加速设置后重试。' : '当前网络无法解析账号服务的地址，常见于校园网、公司网。更换网络（例如手机热点）通常即可解决。'
      const errors = []
      page.on('pageerror', (error) => errors.push(error))
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.addInitScript(installLoginNetworkBridge, { expired, diagnosis })
        await visit(page, '/xingmang/panels/host/index.html', expired ? '.composer' : '.login-form')
        if (expired) await page.evaluate(() => window.loginNetwork.expire())
        const form = expired ? page.getByRole('dialog', { name: '重新登录' }) : page.locator('.login-form')
        if (!expired) await form.locator('[data-login-field="u"]').fill('member@example.com')
        const password = form.locator('input[type="password"]')
        await password.fill('example-password')
        await password.press('Enter')
        await form.getByRole('alert').filter({ hasText: diagnosis }).waitFor()
        await form.getByRole('button', { name: '网络设置' }).click()
        const network = page.getByRole('dialog', { name: '网络设置' })
        assert.equal(await network.getByRole('radio', { name: '线路 1' }).isChecked(), true)
        assert.equal(await page.locator(expired ? '.xm-relogin' : '.login-form').evaluate((element) => Boolean(element.closest('[inert]'))), true)
        assert.equal(await page.getByRole('dialog', { name: '设置', exact: true }).count(), 0)
        assert.equal(await page.getByText('不该出现在登录页的内容').count(), 0)
        await network.getByRole('radio', { name: '线路 2' }).click()
        await network.getByRole('alert').filter({ hasText: '线路未能保存' }).waitFor()
        assert.equal(await network.getByRole('radio', { name: '线路 1' }).isChecked(), true)
        await network.getByRole('radio', { name: '自动' }).click()
        await network.getByText('重启星芒后生效').waitFor()
        assert.equal(await network.getByRole('alert').count(), 0)
        if (expired) await network.getByRole('button', { name: '返回登录' }).click()
        else await page.keyboard.press('Escape')
        await network.waitFor({ state: 'detached' })
        assert.equal(await password.inputValue(), 'example-password')
        if (expired) assert.equal(await page.locator('main.xm-main').evaluate((main) => main.inert), true)
        else assert.equal(await form.locator('[data-login-field="u"]').inputValue(), 'member@example.com')
        assert.deepEqual(await page.evaluate(() => window.loginNetwork.updates), [{ route: 'route-2' }, { route: 'auto' }])
        assert.equal(await page.evaluate(() => window.loginNetwork.attempts), 1)
        assert.deepEqual(errors, [])
      } finally {
        await page.close()
      }
    })
  }
}
