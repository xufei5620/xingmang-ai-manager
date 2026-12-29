import assert from 'node:assert/strict'
import { actionTimeoutMs } from '../harness.mjs'

/** 正式登录入口只接假服务。切换线路只记下改了哪一项，不碰本机的设置。 */
function installLoginNetworkBridge({ expired, diagnosis, withToast, twoFactor, delaySave, delayRelogin, addAccount }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不可用', retryable: false } })
  const accountListeners = new Set()
  const state = window.loginNetwork = {
    attempts: 0,
    cancellations: 0,
    updates: [],
    verifications: [],
    restore: (session) => {
      for (const notify of accountListeners) notify({ type: 'session-changed', sessionRevision: session.sessionRevision, session })
    },
    expire: () => {
      for (const notify of accountListeners) notify({ type: 'session-expired', sessionRevision: 2, notice: { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' } })
    },
  }
  const failAfterNetworkError = async (code, customerMessage) => {
    state.attempts += 1
    if (state.attempts > 1) return { ok: false, error: { code, customerMessage, retryable: false } }
    return { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: diagnosis, retryable: true, problemCode: expired ? 'P05-app-proxy' : 'P05-app-net' } }
  }
  const login = () => failAfterNetworkError('INVALID_CREDENTIALS', '密码错误')
  let snapshot = { settings: { route: 'route-1' }, pendingRestart: [], unavailable: [], instructions: '不该出现在登录页的内容' }
  const settings = {
    getSettings: async () => ok(snapshot),
    updateSettings: async (input) => {
      state.updates.push(input)
      if (delaySave && input.route === 'route-2') await new Promise((resolve) => { state.finishSave = resolve })
      if (input.route === 'route-2') return { ok: false, error: { code: 'SAVE_FAILED', customerMessage: '线路未能保存，请稍后重试。', retryable: false } }
      snapshot = { ...snapshot, settings: { ...snapshot.settings, ...input }, pendingRestart: ['route'] }
      return ok(snapshot)
    },
    subscribe: quiet,
  }
  window.xingmangUi = {
    account: {
      getSession: async () => ok({
        authenticated: Boolean(expired || addAccount),
        sessionRevision: 1,
        account: expired || addAccount ? { userId: 7, username: 'demo' } : null,
        capabilities: { accountKind: 'xingmang', supportsPasswordLogin: true, supportsPasswordReset: true, supportsSavedAccountSwitch: addAccount },
        pendingTwoFactor: twoFactor ? { identifierHint: 'demo' } : null,
      }),
      getRememberedLogin: async () => ok({ identifier: null, hasStoredCredential: false }),
      getProfile: unsupported,
      listSavedAccounts: async () => ok([]),
      login: addAccount ? async () => ok({ status: 'two-factor-required' }) : login,
      reauthenticate: delayRelogin ? async () => {
        state.attempts += 1
        return new Promise((resolve) => { state.finishRelogin = resolve })
      } : login,
      cancelTwoFactorLogin: async () => {
        state.cancellations += 1
        return ok({})
      },
      submitTwoFactorCode: async ({ twoFactorCode }) => {
        state.verifications.push(twoFactorCode)
        if (addAccount && state.verifications.length === 1) {
          await new Promise((resolve) => { state.finishVerification = resolve })
          return { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '服务暂时无法响应', retryable: true } }
        }
        return twoFactorCode === '123456'
          ? { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: diagnosis, retryable: true } }
          : { ok: false, error: { code: 'TWO_FACTOR_INVALID_CODE', customerMessage: '验证码不正确', retryable: false } }
      },
      sendPasswordResetCode: async () => ok({ sent: true, cooldownSeconds: 60, customerMessage: '' }),
      resetPassword: () => failAfterNetworkError('EMAIL_CODE_INVALID', '重置链接已过期'),
      subscribe: (listener) => { accountListeners.add(listener); return () => accountListeners.delete(listener) },
    },
    window: { getState: async () => ok({ platform: 'windows', theme: 'light' }), reportReady: async () => ok({ recorded: true }), subscribe: quiet },
    chat: { listProviders: unsupported, getToolColumnPreferences: unsupported, listConversations: unsupported, listDrafts: unsupported, getConversationStatus: unsupported, subscribe: quiet },
    billing: { getBalance: unsupported, subscribe: quiet },
    // 外壳在读取功能列表失败时显示提示条，重登时它还在。
    domains: { list: withToast ? unsupported : async () => ok({ ready: ['settings'], failed: [] }), forSession: () => ({ settings }) },
  }
}

export default function register({ check, open, visit }) {
  function checkLogin(name, setup, run) {
    check(name, async (shared) => {
      await open('首页')
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      page.setDefaultTimeout(actionTimeoutMs)
      const origin = new URL(shared.url()).origin
      const diagnosis = setup.expired ? '系统中设置的代理无法连接，请检查代理或加速设置后重试。' : '当前网络无法解析账号服务的地址，常见于校园网、公司网。更换网络（例如手机热点）通常即可解决。'
      const errors = []
      page.on('pageerror', (error) => errors.push(error))
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.addInitScript(installLoginNetworkBridge, { ...setup, diagnosis })
        await visit(page, '/xingmang/panels/host/index.html', setup.expired || setup.addAccount ? '.composer' : '.login-form')
        if (setup.withToast) await page.locator('.xm-toast').waitFor()
        if (setup.expired) await page.evaluate(() => window.loginNetwork.expire())
        await run(page, diagnosis)
        assert.deepEqual(errors, [])
      } finally {
        await page.close()
      }
    })
  }

  checkLogin('slow relogin locks the password and all exits until the reply', { expired: true, delayRelogin: true }, async (page) => {
    const dialog = page.getByRole('dialog', { name: '重新登录' })
    const password = dialog.locator('input[type="password"]')
    const submit = dialog.locator('button[type="submit"]')
    const change = dialog.getByRole('button', { name: '切换账号' })
    const forgot = dialog.getByRole('button', { name: '忘记密码？' })
    await password.fill('fixture-password')
    await password.press('Enter')
    await page.waitForFunction(() => Boolean(window.loginNetwork.finishRelogin))
    for (const control of [password, submit, change, forgot]) assert.equal(await control.isDisabled(), true)
    assert.equal(await submit.innerText(), '正在登录')
    await dialog.locator('form').evaluate((form) => form.requestSubmit())
    assert.equal(await page.evaluate(() => window.loginNetwork.attempts), 1)
    await page.evaluate(() => window.loginNetwork.finishRelogin({ ok: false, error: { code: 'BUSY', customerMessage: '请稍后再试', retryable: true } }))
    await dialog.getByText('请稍后再试').waitFor()
    for (const control of [password, submit, change, forgot]) assert.equal(await control.isEnabled(), true)
    assert.equal(await password.inputValue(), 'fixture-password')
    assert.equal(await submit.innerText(), '登录')
  })

  checkLogin('a late relogin result cannot replace a newer session after the prompt closes', { expired: true, delayRelogin: true }, async (page) => {
    const dialog = page.getByRole('dialog', { name: '重新登录' })
    await dialog.locator('input[type="password"]').fill('fixture-password')
    await dialog.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForFunction(() => Boolean(window.loginNetwork.finishRelogin))
    await page.evaluate(async () => {
      const { data } = await window.xingmangUi.account.getSession()
      window.loginNetwork.restore({ ...data, sessionRevision: 4, account: { userId: 8, username: 'newer' } })
    })
    await dialog.waitFor({ state: 'detached' })
    const current = page.getByRole('button', { name: /newer/ }).first()
    await current.waitFor()
    await page.evaluate(async () => {
      const { data } = await window.xingmangUi.account.getSession()
      window.loginNetwork.finishRelogin({ ok: true, data: { status: 'authenticated', session: { ...data, sessionRevision: 3 } } })
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    assert.equal(await current.isVisible(), true)
  })

  checkLogin('adding an account waits for two-factor verification and keeps the code on server errors', { addAccount: true }, async (page) => {
    await page.getByRole('button', { name: /demo/ }).first().click()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitem', { name: '添加账号' }).click()
    await page.locator('[data-login-field="u"]').fill('member@example.test')
    await page.locator('[data-login-field="pwd"]').fill('fixture-password')
    await page.locator('.login-submit').click()
    const input = page.getByRole('textbox', { name: '6 位验证码' })
    const previous = page.getByRole('button', { name: '返回', exact: true })
    const original = page.getByRole('button', { name: '返回 demo' })
    await input.fill('654321')
    await page.getByText('正在验证').waitFor()
    for (const button of [original, previous]) {
      assert.equal(await button.isDisabled(), true)
      await button.evaluate((element) => element.click())
    }
    assert.equal(await page.evaluate(() => window.loginNetwork.cancellations), 0)
    await page.evaluate(() => window.loginNetwork.finishVerification())
    await page.getByText('服务暂时无法响应').waitFor()
    assert.equal(await input.inputValue(), '654321')
    assert.equal(await previous.isEnabled(), true)
    assert.equal(await original.isEnabled(), true)
    await page.getByRole('button', { name: '重试验证' }).click()
    await page.getByText('验证码不正确').waitFor()
    assert.equal(await input.inputValue(), '')
    assert.deepEqual(await page.evaluate(() => window.loginNetwork.verifications), ['654321', '654321'])
    await original.click()
    await page.locator('.composer').waitFor()
    assert.equal(await page.evaluate(() => window.loginNetwork.cancellations), 1)
  })

  checkLogin('one held Enter or double click retries two-factor verification only once after a fast network failure', { twoFactor: true }, async (page, diagnosis) => {
    const input = page.getByRole('textbox', { name: '6 位验证码' })
    const retry = page.getByRole('button', { name: '重试验证' })
    const attempts = () => page.evaluate(() => window.loginNetwork.verifications)
    await input.fill('123456')
    await page.getByRole('alert').filter({ hasText: diagnosis }).waitFor()
    await input.focus()
    await page.keyboard.down('Enter')
    await retry.waitFor()
    await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    assert.deepEqual(await attempts(), ['123456', '123456'])
    await retry.dblclick()
    await retry.waitFor()
    assert.deepEqual(await attempts(), ['123456', '123456', '123456'])
    await input.fill('654321')
    await page.getByRole('alert').filter({ hasText: '验证码不正确' }).waitFor()
    assert.deepEqual(await attempts(), ['123456', '123456', '123456', '654321'])
    assert.equal(await input.inputValue(), '')
    assert.equal(await retry.count(), 0)
  })

  for (const expired of [false, true]) {
    checkLogin(`a late route failure stays visible after closing network settings during ${expired ? 'reauthentication' : 'sign-in'}`, { expired, delaySave: true }, async (page, diagnosis) => {
      const form = expired ? page.getByRole('dialog', { name: '重新登录' }) : page.locator('.login-form')
      if (!expired) await form.locator('[data-login-field="u"]').fill('member@example.com')
      const password = form.locator('input[type="password"]')
      await password.fill('example-password')
      await password.press('Enter')
      const settings = form.getByRole('button', { name: '网络设置' })
      await settings.click()
      const network = page.getByRole('dialog', { name: '网络设置' })
      await network.getByRole('radio', { name: '线路 2' }).click()
      if (expired) await network.getByRole('button', { name: '返回登录' }).click()
      else await page.keyboard.press('Escape')
      await network.waitFor({ state: 'detached' })
      await page.evaluate(() => window.loginNetwork.finishSave())
      const failure = form.getByRole('alert').filter({ hasText: '线路未能保存，请稍后重试。' })
      await failure.waitFor()
      assert.equal(await form.getByRole('alert').filter({ hasText: diagnosis }).isVisible(), true)
      assert.equal(await password.inputValue(), 'example-password')
      await failure.getByRole('button', { name: '重选线路' }).click()
      assert.equal(await network.getByRole('radio', { name: '线路 1' }).isChecked(), true)
      await network.getByRole('radio', { name: '自动' }).click()
      await network.getByText('重启星芒后生效').waitFor()
      await network.getByRole('button', { name: '返回登录' }).click()
      await network.waitFor({ state: 'detached' })
      assert.equal(await failure.count(), 0)
      assert.deepEqual(await page.evaluate(() => window.loginNetwork.updates), [{ route: 'route-2' }, { route: 'auto' }])
      assert.equal(await page.evaluate(() => window.loginNetwork.attempts), 1)
    })

    checkLogin(`login network settings keep the diagnosis and typed password during ${expired ? 'reauthentication' : 'sign-in'}`, { expired }, async (page, diagnosis) => {
      const form = expired ? page.getByRole('dialog', { name: '重新登录' }) : page.locator('.login-form')
      if (!expired) await form.locator('[data-login-field="u"]').fill('member@example.com')
      const password = form.locator('input[type="password"]')
      await password.fill('example-password')
      await password.press('Enter')
      await form.getByRole('alert').filter({ hasText: diagnosis }).waitFor()
      assert.equal(await password.getAttribute('aria-invalid'), 'false')
      assert.equal(await form.getByRole('button', { name: '复制问题编号' }).innerText(), expired ? 'P05-app-proxy' : 'P05-app-net')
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
      assert.equal(await password.getAttribute('aria-invalid'), 'false')
      if (expired) {
        await password.press('Enter')
        await form.getByRole('alert').filter({ hasText: '密码错误' }).waitFor()
        assert.equal(await password.getAttribute('aria-invalid'), 'true')
      }
    })
  }

  checkLogin('network settings stay above reauthentication when a toast is present', { expired: true, withToast: true }, async (page) => {
    const form = page.getByRole('dialog', { name: '重新登录' })
    const password = form.locator('input[type="password"]')
    await password.fill('example-password')
    await password.press('Enter')
    await form.getByRole('button', { name: '网络设置' }).click()
    const network = page.getByRole('dialog', { name: '网络设置' })
    const back = network.getByRole('button', { name: '返回登录' })
    await back.waitFor()
    assert.equal(await page.locator('.xm-toast').count(), 1)
    // inert 会让鼠标穿过挡在上面的遮罩。只在读取层叠顺序时恢复命中，点击仍在原来的状态下做。
    assert.equal(await back.evaluate((button) => {
      const box = button.getBoundingClientRect()
      const background = document.querySelector('.xm-relogin').closest('[inert]')
      background.inert = false
      try {
        return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      } finally {
        background.inert = true
      }
    }), true)
    await network.getByRole('radio', { name: '自动' }).click()
    await network.getByText('重启星芒后生效').waitFor()
    await back.click()
    await network.waitFor({ state: 'detached' })
    assert.equal(await password.inputValue(), 'example-password')
    await password.fill('another-password')
    assert.equal(await page.evaluate(() => window.loginNetwork.attempts), 1)
  })

  checkLogin('a recognized reset link keeps network errors and settings next to the new password', { expired: false }, async (page, diagnosis) => {
    await page.getByRole('button', { name: '忘记密码？' }).click()
    await page.getByRole('heading', { name: '找回密码' }).waitFor()
    await page.locator('[data-login-field="u"]').fill('member@example.com')
    await page.getByRole('button', { name: '发送邮件' }).click()
    await page.locator('[data-login-field="lnk"]').fill('https://example.com/user/reset?token=example-reset')
    const password = page.locator('[data-login-field="npw"]')
    await password.fill('example-password')
    await page.getByRole('button', { name: '保存并登录' }).click()
    await page.getByRole('alert').filter({ hasText: diagnosis }).waitFor()
    assert.equal(await password.getAttribute('aria-invalid'), 'false')
    await page.getByRole('button', { name: '网络设置' }).click()
    await page.getByRole('button', { name: '返回登录' }).click()
    assert.equal(await password.inputValue(), 'example-password')
    assert.equal(await page.evaluate(() => window.loginNetwork.attempts), 1)
    await page.getByRole('button', { name: '保存并登录' }).click()
    await page.getByRole('alert').filter({ hasText: '重置链接已过期' }).waitFor()
    assert.equal(await password.getAttribute('aria-invalid'), 'false')
    await page.getByRole('button', { name: '重新获取' }).click()
    await page.getByRole('heading', { name: '找回密码' }).waitFor()
    assert.equal(await page.locator('[data-login-field="u"]').inputValue(), 'member@example.com')
    assert.equal(await page.evaluate(() => window.loginNetwork.attempts), 2)
  })
}
