import assert from 'node:assert/strict'

// 正式入口里的三条登录路径共用这份假账号服务。剪贴板只收集页面主动复制的编号。
function installLoginBridge({ accountKind, signedOut }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不支持', retryable: false } })
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? unsupported })
  const listeners = new Set()
  const identifier = 'member@example.test'
  const account = { userId: 7, username: identifier, displayName: '示例', group: null }
  const capabilities = { accountKind, supportsPasswordLogin: true, supportsRememberLogin: true, supportsSavedAccountSwitch: true }
  const fail = async () => ({ ok: false, error: window.loginError })
  window.copied = []
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value) => { window.copied.push(value) } } })
  window.expireLogin = () => {
    for (const listener of listeners) listener({ type: 'session-expired', sessionRevision: 2, notice: { expiredUserId: 7, identifierHint: identifier, reason: 'sessionExpired', customerMessage: '登录已过期' } })
  }
  window.xingmangUi = {
    account: service({
      getSession: async () => ok({ authenticated: !signedOut, sessionRevision: 1, account: signedOut ? null : account, capabilities, pendingTwoFactor: null }),
      getRememberedLogin: async () => ok({ identifier, hasStoredCredential: true }),
      listSavedAccounts: async () => ok([{ savedAccountId: 's8', username: 'other', displayName: '小林', isCurrent: false, sessionExpired: false }]),
      login: fail, switchSavedAccount: fail, reauthenticate: fail,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    }),
    window: service({ getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light' }), subscribe: quiet }),
    chat: service({ subscribe: quiet }), billing: service({ subscribe: quiet }), recovery: service({}),
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
  }
}

export default function register({ check, open, visit }) {
  const openLogin = (scenario) => open(scenario, '.login-form')

  async function withLoginHost(shared, setup, run) {
    await openLogin('登录1_登录')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage()
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installLoginBridge, setup)
      await visit(page, '/xingmang/panels/host/index.html', setup.signedOut ? '.login-form' : '.xm-sidebar')
      await run(page)
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  }

  const failWith = (page, error) => page.evaluate((value) => { window.loginError = value }, error)
  const copyCode = async (page, code) => {
    const copy = page.getByRole('button', { name: '复制问题编号' })
    assert.equal(await copy.innerText(), code)
    await copy.click()
    assert.equal(await page.evaluate(() => window.copied.at(-1)), code)
  }

  for (const accountKind of ['xingmang', 'legacy']) {
    check(`${accountKind} host distinguishes missing saved credentials, rejected passwords and network errors`, (shared) => withLoginHost(shared, { accountKind, signedOut: true }, async (page) => {
      const submit = page.locator('.login-submit')
      const password = page.locator('[data-login-field="pwd"]')
      const missing = { code: 'INVALID_CREDENTIALS', retryable: false, storedCredentialUnavailable: true, customerMessage: '未能读取本机保存的登录信息，请重新输入密码。' }
      const rejected = { code: 'INVALID_CREDENTIALS', retryable: false, problemCode: 'P05-app-auth', customerMessage: '账号或密码不正确，请核对后重试。' }
      await failWith(page, { code: 'NETWORK_ERROR', retryable: true, problemCode: 'P05-app-time', customerMessage: '连接账号服务超时，请检查网络后重试。' })
      await submit.click()
      await copyCode(page, 'P05-app-time')
      assert.match(await page.locator('.login-form').innerText(), /连接账号服务超时/)
      assert.equal(await password.getAttribute('aria-label'), '密码，已保存')
      await failWith(page, missing)
      await submit.click()
      await page.getByLabel('密码', { exact: true }).waitFor()
      assert.match(await page.locator('.login-form').innerText(), /未能读取本机保存的登录信息/)
      assert.equal(await page.getByRole('button', { name: '复制问题编号' }).count(), 0)
      await failWith(page, rejected)
      await password.fill('fixture-password')
      await submit.click()
      await copyCode(page, 'P05-app-auth')
      await visit(page, '/xingmang/panels/host/index.html', '.login-form')
      await failWith(page, rejected)
      await submit.click()
      await copyCode(page, 'P05-app-auth')
      assert.equal(await password.getAttribute('aria-label'), '密码')
    }))

    check(`${accountKind} host preserves guidance and copyable codes on account switches and relogin`, (shared) => withLoginHost(shared, { accountKind, signedOut: false }, async (page) => {
      await page.getByRole('button', { name: /示例/ }).first().click()
      await page.getByTitle('切换账号').click()
      await failWith(page, { code: 'NETWORK_ERROR', retryable: true, problemCode: 'P05-app-proxy', customerMessage: '系统中设置的代理无法连接，请检查代理或加速设置后重试。' })
      await page.getByRole('menuitemradio', { name: /小林/ }).click()
      await copyCode(page, 'P05-app-proxy')
      assert.match(await page.locator('.account-switcher-failure').innerText(), /代理无法连接/)
      await page.keyboard.press('Escape')
      await page.evaluate(() => window.expireLogin())
      const dialog = page.getByRole('dialog', { name: '重新登录' })
      await dialog.locator('input').fill('fixture-password')
      await failWith(page, { code: 'NETWORK_ERROR', retryable: true, problemCode: 'P05-app-cert', customerMessage: '本次连接的安全证书日期不符，请检查系统时间。' })
      await dialog.getByRole('button', { name: '登录', exact: true }).click()
      await copyCode(page, 'P05-app-cert')
      assert.match(await dialog.innerText(), /安全证书日期不符/)
    }))
  }

  for (const method of ['password', 'two-factor code', 'backup code']) {
    check(`adding an account blocks both return paths during a pending ${method} login and restores them after failure`, (shared) => withLoginHost(shared, { accountKind: 'xingmang', signedOut: false }, async (page) => {
      await page.evaluate((method) => {
        const account = window.xingmangUi.account
        window.cancelCount = 0
        account.cancelTwoFactorLogin = async () => {
          window.cancelCount++
          return { ok: true, data: {} }
        }
        const pending = () => new Promise((resolve) => {
          window.failLogin = () => resolve({ ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '模拟登录超时', retryable: true } })
        })
        account.login = method === 'password' ? pending : async () => ({ ok: true, data: { status: 'two-factor-required' } })
        account.submitTwoFactorCode = pending
      }, method)
      await page.getByRole('button', { name: /示例/ }).first().click()
      await page.getByTitle('切换账号').click()
      await page.getByRole('menuitem', { name: '添加账号' }).click()
      const original = page.locator('.login-return')
      const back = page.locator('.login-back')
      assert.equal(await original.isEnabled(), true)
      await page.locator('[data-login-field="u"]').fill('second@example.test')
      await page.locator('[data-login-field="pwd"]').fill('fixture-password')
      await page.locator('.login-submit').click()
      if (method === 'two-factor code') await page.getByLabel('6 位验证码').fill('123456')
      if (method === 'backup code') {
        await page.getByRole('button', { name: '使用备用码' }).click()
        await page.locator('[data-login-field="bk"]').fill('fixture-code')
        await page.locator('.login-submit').click()
      }
      await page.waitForFunction(() => !!window.failLogin)
      const returns = method === 'password' ? [original] : [back, original]
      for (const button of returns) {
        assert.equal(await button.isDisabled(), true)
        await button.evaluate((element) => element.click())
      }
      assert.equal(await page.evaluate(() => window.cancelCount), 0)
      await page.evaluate(() => window.failLogin())
      await page.getByText('模拟登录超时', { exact: false }).first().waitFor()
      for (const button of returns) assert.equal(await button.isEnabled(), true)
      if (method === 'backup code') {
        await back.click()
        await page.getByLabel('6 位验证码').waitFor()
      }
      if (method !== 'password') {
        await back.click()
        await page.locator('[data-login-field="pwd"]').waitFor()
        assert.equal(await page.evaluate(() => window.cancelCount), 1)
      }
      await original.click()
      await page.locator('.xm-sidebar').waitFor()
    }))
  }

  check('login screens adapt cleanly across 960x560, 1100x700, 1920x1080 and dark theme without overflow or overlap', async (page) => {
    const viewports = [
      { width: 960, height: 560 },
      { width: 1100, height: 700 },
      { width: 1920, height: 1080 },
    ]
    const scenariosToCheck = ['登录1_登录', '登录2_注册_填写信息', '登录6_退出后', '登录_深色', '登录2_深色']
    for (const viewport of viewports) {
      await page.setViewportSize(viewport)
      for (const scenario of scenariosToCheck) {
        await openLogin(scenario)
        const metrics = await page.evaluate(() => {
          const panel = document.querySelector('.login-panel')
          const body = document.querySelector('.login-panel-body')
          const scrollView = document.querySelector('.login-panel-body .xm-scroll-view') ?? body
          const scrollThumb = document.querySelector('.login-panel-body .xm-scroll-thumb')
          const slogan = document.querySelector('.login-slogan')
          const brand = document.querySelector('.login-brand')
          const pals = document.querySelector('.login-pals')
          const footerBtn = document.querySelector('.login-footer button')
          const submitBtn = document.querySelector('.login-submit')
          submitBtn?.scrollIntoView({ block: 'nearest' })
          const panelRect = panel.getBoundingClientRect()
          const sloganRect = slogan.getBoundingClientRect()
          const brandRect = brand.getBoundingClientRect()
          const palsRect = pals.getBoundingClientRect()
          const footerRect = footerBtn.getBoundingClientRect()
          const submitRect = submitBtn.getBoundingClientRect()
          return {
            docScrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            bodyScrollWidth: scrollView.scrollWidth,
            bodyClientWidth: scrollView.clientWidth,
            bodyOverflowY: getComputedStyle(body).overflowY,
            scrollHeight: scrollView.scrollHeight,
            clientHeight: scrollView.clientHeight,
            hasThumb: Boolean(scrollThumb),
            thumbVisible: Boolean(scrollThumb?.classList.contains('visible')),
            panelLeft: panelRect.left,
            panelRight: panelRect.right,
            panelBottom: panelRect.bottom,
            brandBottom: brandRect.bottom,
            sloganTop: sloganRect.top,
            sloganRight: sloganRect.right,
            palsTop: palsRect.top,
            palsRight: palsRect.right,
            palsBottom: palsRect.bottom,
            footerTop: footerRect.top,
            footerBottom: footerRect.bottom,
            footerRight: footerRect.right,
            submitLeft: submitRect.left,
            submitRight: submitRect.right,
            submitBottom: submitRect.bottom,
          }
        })
        assert.equal(metrics.docScrollWidth <= metrics.innerWidth, true, `${scenario} @ ${viewport.width}x${viewport.height} horizontal scroll`)
        assert.equal(metrics.bodyScrollWidth <= metrics.bodyClientWidth, true, `${scenario} panel body horizontal scroll`)
        assert.equal(metrics.bodyOverflowY, 'hidden', `${scenario} should use ScrollArea instead of native body scrollbar`)
        if (viewport.width === 960 && viewport.height === 560 && (scenario === '登录2_注册_填写信息' || scenario === '登录6_退出后')) {
          assert.equal(metrics.scrollHeight > metrics.clientHeight, true, `${scenario} should overflow vertically at 960x560`)
          assert.equal(metrics.hasThumb && metrics.thumbVisible, true, `${scenario} should flash custom scrollbar thumb on overflow`)
        }
        assert.equal(metrics.brandBottom <= metrics.sloganTop, true, `${scenario} brand overlaps slogan`)
        assert.equal(metrics.sloganRight <= metrics.panelLeft, true, `${scenario} slogan overlaps panel`)
        assert.equal(metrics.palsRight <= metrics.panelLeft + 1, true, `${scenario} pals overlap panel`)
        assert.equal(metrics.palsBottom <= metrics.innerHeight + 1, true, `${scenario} pals clip bottom`)
        assert.equal(metrics.submitRight <= metrics.panelRight, true, `${scenario} submit clips panel right`)
        assert.equal(metrics.submitBottom <= metrics.footerTop, true, `${scenario} submit overlaps footer`)
        assert.equal(metrics.footerBottom <= metrics.innerHeight, true, `${scenario} footer clips bottom`)
      }
    }
  })

  check('keyboard completes login, registration, and password reset flows while blocking IME Enter', async (page) => {
    // Switching forms focuses the email field one frame later and moves the caret to
    // its end. Filling before that would append to the old address instead of replacing it.
    const emailFocused = () => page.locator('[data-login-field="u"]:focus').waitFor()

    // 1. IME Enter (keyCode 229) must never submit.
    await openLogin('登录1_登录')
    const idInput = page.locator('[data-login-field="u"]')
    await idInput.focus()
    await page.evaluate(() => {
      const input = document.querySelector('[data-login-field="u"]')
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }))
    })
    assert.equal(await page.locator('.xm-toast').count(), 0)

    // 2. Keyboard login flow (Tab through fields + Enter).
    const pwdInput = page.locator('[data-login-field="pwd"]')
    await pwdInput.fill('pass12345')
    await pwdInput.press('Enter')
    // 进到首页就是登录成了，不再弹一句问候。
    await page.locator('.home-composer').waitFor()
    assert.equal(await page.locator('.xm-toast').count(), 0)

    // 3. Keyboard registration flow (including legal modal open & Esc close).
    await openLogin('登录1_登录')
    await page.getByRole('button', { name: '注册' }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('heading', { name: '创建账号' }).waitFor()
    await emailFocused()
    await page.locator('[data-login-field="u"]').fill('newbie@example.com')
    await page.keyboard.press('Enter')
    await page.locator('[data-login-field="c6"]').waitFor()
    await page.locator('[data-login-field="c6"]').fill('3fa92c')
    // A complete code moves the focus to the name one frame later. Going on before that
    // lets it take the focus back from the agreement link, and Enter then opens nothing.
    await page.locator('[data-login-field="nm"]:focus').waitFor()
    await page.locator('[data-login-field="nm"]').fill('新芽')
    await page.locator('[data-login-field="npw"]').fill('pass12345')
    await page.getByRole('button', { name: '《用户协议》' }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('dialog', { name: '用户协议' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.locator('.login-submit').focus()
    await page.keyboard.press('Enter')
    await page.locator('.xm-toast', { hasText: '注册成功' }).waitFor()

    // 4. Keyboard forgot-password flow.
    await openLogin('登录1_登录')
    await page.getByRole('button', { name: '忘记密码？' }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('heading', { name: '找回密码' }).waitFor()
    await emailFocused()
    await page.locator('[data-login-field="u"]').fill('alex@example.com')
    await page.keyboard.press('Enter')
    await page.locator('[data-login-field="lnk"]').waitFor()
    await page.locator('.login-code-actions .muted', { hasText: /^(?:5[5-9]|60) 秒后可重新发送$/ }).waitFor()
    await page.locator('[data-login-field="lnk"]').fill('https://example.com/user/reset?token=9f2c4be1a07d4c8e')
    await page.locator('[data-login-field="npw"]').waitFor()
    await page.locator('[data-login-field="npw"]').fill('newpass123')
    await page.keyboard.press('Enter')
    await page.locator('.xm-toast', { hasText: '密码已重置' }).waitFor()

    // 5. Resend double-click idempotency (single toast + immediate 60s cooldown).
    await openLogin('登录3_重新发送')
    await page.getByRole('button', { name: '重新发送' }).dblclick()
    await page.locator('.login-code-actions .muted', { hasText: /^(?:5[5-9]|60) 秒后可重新发送$/ }).waitFor()
    assert.equal(await page.locator('.xm-toast').count(), 1)
    await page.locator('.xm-toast', { hasText: '已重新发送，请使用最新邮件' }).waitFor()
  })

  check('password reveal keeps input focused, moves pals left even under reduced motion, and back returns cleanly from verification', async (page) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openLogin('登录1_登录')
    const pwdInput = page.locator('[data-login-field="pwd"]')
    await pwdInput.fill('secret12')
    await pwdInput.focus()

    await page.getByRole('button', { name: '显示密码' }).click()
    assert.equal(await pwdInput.getAttribute('type'), 'text')
    const focusAfterMouseClick = await page.evaluate(() => document.activeElement?.getAttribute('data-login-field'))
    assert.equal(focusAfterMouseClick, 'pwd')

    await page.waitForFunction(() => {
      const pupil = document.querySelector('svg.login-pals > g:nth-child(1) [data-pal-pupil]')
      const goldClosed = document.querySelector('svg.login-pals > g:nth-child(2) [data-pal-closed]')
      const navyClosed = document.querySelector('svg.login-pals > g:nth-child(3) [data-pal-closed]')
      const match = pupil?.getAttribute('transform')?.match(/translate\(([-\d.]+)\s+/)
      const x = match ? Number(match[1]) : 0
      return x < -1 && goldClosed?.getAttribute('opacity') === '1' && navyClosed?.getAttribute('opacity') === '1'
    })

    const hideBtn = page.getByRole('button', { name: '隐藏密码' })
    await hideBtn.focus()
    await page.keyboard.press('Enter')
    assert.equal(await pwdInput.getAttribute('type'), 'password')
    const focusAfterKeyboardToggle = await page.evaluate(() => document.activeElement?.getAttribute('data-login-field'))
    assert.equal(focusAfterKeyboardToggle, 'pwd')

    await openLogin('登录_验证码方式2_输入验证码')
    const backBtn = page.locator('.login-back')
    assert.equal(await backBtn.isDisabled(), false)
    await backBtn.click()
    await page.locator('h1', { hasText: '登录星芒 AI' }).waitFor()
  })

  check('text selected before the automatic focus arrives stays selected', async (page) => {
    await openLogin('登录1_登录')
    await page.locator('[data-login-field="u"]').fill('old@example.com')
    await page.locator('[data-login-field="u"]').blur()
    // Everything happens before the frame in which the page moves the focus by itself.
    await page.evaluate(() => new Promise((resolve) => {
      const register = [...document.querySelectorAll('button')].find((button) => button.textContent === '注册')
      register.click()
      queueMicrotask(() => {
        const input = document.querySelector('[data-login-field="u"]')
        input.focus()
        input.select()
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      })
    }))
    await page.keyboard.type('newbie@example.com')
    assert.equal(await page.locator('[data-login-field="u"]').inputValue(), 'newbie@example.com')
    await page.keyboard.press('Enter')
    await page.locator('[data-login-field="c6"]').waitFor()
  })
}
