import assert from 'node:assert/strict'

// 正式入口配假主程序。只发更新通知，下载、安装与打开客服都记下参数就返回。
function installHost({ signedOut, initial, holdRead, bots, dark, settings, announcements, holdRenewal }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不支持', retryable: false } })
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? unsupported })
  const listeners = new Set()
  const accounts = new Set()
  const calls = window.updateCalls = []
  const session = async (revision) => (await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession({ userId: signedOut ? null : 7, revision })
  window.renewSession = async () => {
    const next = await session(2)
    for (const listener of accounts) listener({ type: 'session-changed', session: next })
  }
  let expired = false
  window.expireSession = () => {
    expired = true
    for (const listener of accounts) listener({ type: 'session-expired', sessionRevision: 2, notice: { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' } })
  }
  let snapshot = { currentVersion: '1.0.0', required: true, releases: [], needsSystemInstaller: false, installNote: null, state: initial }
  window.changeUpdate = (state, change) => {
    snapshot = { ...snapshot, ...change, state }
    for (const listener of listeners) listener({ type: 'update-changed', snapshot })
  }
  const updates = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    getState: async () => {
      const result = ok(snapshot)
      if (holdRead) await new Promise((resolve) => { (window.finishReads ??= []).push(resolve) })
      return result
    },
    download: async () => {
      calls.push('download')
      if (window.holdDownload) await new Promise((resolve) => { window.finishDownload = resolve })
      return window.downloadError ? { ok: false, error: { customerMessage: window.downloadError } } : ok({ started: true })
    },
    install: async ({ version }) => { calls.push(['install', version]); return ok({ started: true }) },
    openDownloadPage: async (...args) => {
      calls.push(['openDownloadPage', ...args])
      if (window.holdPage) await new Promise((resolve) => { window.finishPage = resolve })
      return window.pageError ? { ok: false, error: { customerMessage: window.pageError } } : ok({ opened: true })
    },
  }
  const domains = { updates }
  if (announcements) {
    const readers = new Set()
    const announcement = { id: 'sale', kind: 'recharge', title: '充值活动', preview: '', publishedAt: null, endsAt: null, unread: true, muted: false }
    let news = { loaded: true, items: [], unreadCount: 0, popupId: null }
    window.announce = () => {
      news = { loaded: true, items: [announcement], unreadCount: 1, popupId: 'sale' }
      for (const listener of readers) listener({ snapshot: news })
    }
    domains.payments = service({ subscribe: quiet })
    domains.announcements = service({
      subscribe(listener) { readers.add(listener); return () => readers.delete(listener) },
      getSnapshot: async () => ok(news),
      open: async () => {
        calls.push('open')
        if (window.holdNews) await new Promise((resolve) => { window.finishNews = resolve })
        return ok({ announcement, sections: [{ title: null, text: '活动进行中' }], image: null })
      },
    })
  }
  if (settings) {
    const local = { settings: { scale: '100', omitAiSignature: false, autoUpdateTools: false }, unavailable: [], pendingRestart: [], instructions: '原来的指令' }
    domains.settings = service({
      subscribe: quiet,
      getSettings: async () => ok(local),
      saveInstructions: async ({ text }) => {
        calls.push(['save', text])
        if (window.saveError) return { ok: false, error: { customerMessage: window.saveError } }
        local.instructions = text
        return ok(local)
      },
    })
  }
  if (bots) domains.bots = service({
    subscribe: quiet,
    getOverview: async () => ok((await import('/xingmang/panels/fixtures/bots.ts')).emptyOverview),
    getRequestDraft: async () => ok(null),
  })
  window.xingmangUi = {
    window: service({
      subscribe: quiet,
      getState: async () => ok({ platform: 'windows', maximized: false, theme: dark ? 'dark' : 'light', themeChoice: 'auto' }),
      openLink: async ({ target }) => { calls.push(target); return ok({ opened: true }) },
    }),
    account: service({
      subscribe(listener) { accounts.add(listener); return () => accounts.delete(listener) },
      getSession: async () => ok(await session(1)),
    }),
    chat: service({ subscribe: quiet }),
    billing: service({ subscribe: quiet }),
    recovery: service({}),
    domains: {
      list: async () => ok({ ready: Object.keys(domains), failed: [] }),
      forSession: (revision) => revision === 2 || (expired && revision === null) ? { updates: {
        ...updates,
        getState: holdRenewal ? () => new Promise((resolve) => { window.resumeRead = () => resolve(ok(snapshot)) }) : unsupported,
      } } : domains,
    },
  }
}

export default function register({ check, open, visit }) {
  function checkUpdate(name, setup, run) {
    check(name, async (shared) => {
      await open('首页')
      const origin = new URL(shared.url()).origin
      const page = await shared.context().browser().newPage()
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.addInitScript(installHost, setup)
        await visit(page, '/xingmang/panels/host/index.html', setup.signedOut ? '.login-form' : '.xm-sidebar')
        await run(page, page.getByRole('dialog', { name: '需要更新' }))
        assert.deepEqual(errors, [])
      } finally {
        await page.close()
      }
    })
  }

  const available = { status: 'available', version: '1.0.1' }
  const ready = { status: 'ready', version: '1.0.1' }
  const change = (page, state, extra) => page.evaluate(([next, options]) => window.changeUpdate(next, options), [state, extra])
  const waitForConfirmation = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 600)))))

  const withSettings = { initial: { status: 'current' }, settings: true }
  const painted = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

  for (const reading of [false, true]) {
    checkUpdate(`a required update defers a recharge announcement ${reading ? 'while its content is loading' : 'that arrives later'}`, {
      initial: { status: 'current' }, announcements: true,
    }, async (page, dialog) => {
      const news = page.getByRole('dialog', { name: '充值活动' })
      if (reading) {
        await page.evaluate(() => { window.holdNews = true; window.announce() })
        await page.waitForFunction(() => !!window.finishNews)
      }
      await change(page, ready)
      await dialog.waitFor()
      await page.evaluate((loading) => loading ? window.finishNews() : window.announce(), reading)
      await painted(page)
      assert.equal(await news.count(), 0)
      assert.equal(await page.locator('.xm-settings').count(), 0)
      assert.deepEqual(await page.evaluate(() => window.updateCalls), reading ? ['open'] : [])
      assert.equal(await dialog.evaluate((node) => node.contains(document.activeElement)), true)
      await change(page, { status: 'current' })
      await news.getByRole('button', { name: '去充值' }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.updateCalls), ['open'])
    })
  }

  checkUpdate('a required update remains above relogin across a delayed session refresh', { initial: ready, holdRenewal: true }, async (page, dialog) => {
    await dialog.waitFor()
    await page.evaluate(() => window.expireSession())
    await page.waitForFunction(() => !!window.resumeRead)
    const login = page.getByRole('dialog', { name: '重新登录' })
    assert.equal(await login.count(), 0)
    assert.equal(await dialog.isVisible(), true)
    assert.equal(await dialog.getByRole('button', { name: '重启更新' }).isDisabled(), true)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await page.evaluate(() => window.resumeRead())
    await painted(page)
    assert.equal(await login.count(), 0)
    assert.equal(await dialog.isVisible(), true)
    assert.equal(await dialog.getByRole('button', { name: '重启更新' }).isEnabled(), true)
    await change(page, { status: 'current' })
    await login.waitFor()
    assert.equal(await dialog.count(), 0)
  })

  const instructionText = '原稿'.repeat(1000)
  const unsaved = (page) => page.getByRole('dialog', { name: '有没保存的内容' })
  const instructions = (page) => page.getByRole('dialog', { name: '自定义指令' })
  async function writeInstructions(page) {
    await page.getByRole('button', { name: /客户甲/ }).first().click()
    await page.getByRole('menuitem', { name: '设置' }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('button', { name: '对话偏好', exact: true }).click()
    await settings.getByRole('button', { name: '编辑', exact: true }).click()
    await instructions(page).getByRole('textbox').fill(instructionText)
    return settings
  }

  checkUpdate('a required update lets only the unfinished instructions be edited and saved before restarting', withSettings, async (page, dialog) => {
    await writeInstructions(page)
    await change(page, ready)
    const restart = dialog.getByRole('button', { name: '重启更新' })
    await restart.click()
    await unsaved(page).getByRole('button', { name: '继续编辑' }).click()
    await unsaved(page).waitFor({ state: 'detached' })
    const editor = instructions(page)
    const text = editor.getByRole('textbox')
    assert.equal(await text.count(), 1)
    assert.equal(await text.inputValue(), instructionText)
    assert.equal(await text.evaluate((field) => field === document.activeElement), true)
    await page.keyboard.press('Control+k')
    assert.equal(await page.getByRole('dialog', { name: '搜索' }).count(), 0)
    assert.equal(await page.locator('.xm-sidebar').evaluate((item) => !!item.closest('[inert]')), true)
    assert.equal(await page.locator('.xm-settings').evaluate((item) => !!item.closest('[inert]')), true)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await text.fill('改过的原稿')
    await page.evaluate(() => { window.saveError = '暂时无法保存' })
    await editor.getByRole('button', { name: '保存' }).click()
    await editor.getByText('暂时无法保存').waitFor()
    assert.equal(await text.inputValue(), '改过的原稿')
    await page.evaluate(() => { window.saveError = null })
    await editor.getByRole('button', { name: '保存' }).click()
    await restart.waitFor()
    await restart.click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['save', '改过的原稿'], ['save', '改过的原稿'], ['install', '1.0.1']])
  })

  checkUpdate('a required update keeps an earlier leave question reachable and reopens a dismissed editor', withSettings, async (page, dialog) => {
    const settings = await writeInstructions(page)
    await page.keyboard.press('Escape')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    const question = unsaved(page)
    await question.waitFor()
    await change(page, available)
    await page.locator('.settings-required').waitFor()
    assert.equal(await question.evaluate((item) => item.contains(document.activeElement)), true)
    await question.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await instructions(page).getByRole('textbox').inputValue(), instructionText)
    await page.keyboard.press('Escape')
    await dialog.getByRole('button', { name: '立即更新' }).click()
    await change(page, ready)
    await dialog.getByRole('button', { name: '重启更新' }).click()
    await question.getByText(/自定义指令还没保存/).waitFor()
    await waitForConfirmation(page)
    await question.getByRole('button', { name: '不保存' }).dblclick()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), ['download', ['install', '1.0.1']])
  })

  checkUpdate('a required update still blocks the host when an earlier discard closes settings', withSettings, async (page, dialog) => {
    const settings = await writeInstructions(page)
    await page.keyboard.press('Escape')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await unsaved(page).waitFor()
    await change(page, ready)
    await page.locator('.settings-required').waitFor()
    await waitForConfirmation(page)
    await unsaved(page).getByRole('button', { name: '不保存' }).click()
    await settings.waitFor({ state: 'detached' })
    const blocked = () => page.locator('.xm-sidebar').evaluate((item) => !!item.closest('[inert]'))
    assert.equal(await blocked(), true)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await dialog.getByRole('button', { name: '重启更新' }).click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.1']])
    await change(page, { status: 'current' })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await blocked(), false)
  })

  checkUpdate('a required update recovers the instructions from another section without reopening a cancelled question', withSettings, async (page, dialog) => {
    const settings = await writeInstructions(page)
    await page.keyboard.press('Escape')
    await settings.getByRole('button', { name: '通用设置', exact: true }).click()
    await change(page, ready)
    await dialog.getByRole('button', { name: '重启更新' }).click()
    await unsaved(page).getByRole('button', { name: '继续编辑' }).click()
    const input = instructions(page).getByRole('textbox')
    assert.equal(await input.inputValue(), instructionText)
    await input.fill('原来的指令')
    await input.fill('换页后改的原稿')
    await change(page, { status: 'current' })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await unsaved(page).count(), 0)
    await settings.getByRole('button', { name: '编辑', exact: true }).click()
    assert.equal(await input.inputValue(), '换页后改的原稿')
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
  })

  checkUpdate('a required update never buries a restart question or reuses its answer after reconnecting', withSettings, async (page, dialog) => {
    await writeInstructions(page)
    await change(page, ready)
    const restart = dialog.getByRole('button', { name: '重启更新' })
    await restart.click()
    const question = unsaved(page)
    await question.waitFor()
    await page.context().setOffline(true)
    await page.locator('.settings-required').waitFor({ state: 'detached' })
    await page.context().setOffline(false)
    await page.locator('.settings-required').waitFor()
    assert.equal(await question.evaluate((item) => item.contains(document.activeElement)), true)
    await waitForConfirmation(page)
    await question.getByRole('button', { name: '不保存' }).click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await restart.click()
    await question.waitFor()
    await waitForConfirmation(page)
    await question.getByRole('button', { name: '不保存' }).click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.1']])
  })

  checkUpdate('a required update waits for both drafts and never approves a new package with the second answer', { ...withSettings, bots: true }, async (page, dialog) => {
    await page.getByRole('button', { name: /^Bot/ }).first().click()
    await page.getByRole('textbox', { name: '描述 Bot 的任务' }).fill('还没保存的任务')
    await page.getByText(/任务描述没有保存/).waitFor()
    await writeInstructions(page)
    await change(page, ready)
    const discard = async (label) => {
      const question = unsaved(page)
      await question.getByText(label).waitFor()
      await waitForConfirmation(page)
      await question.getByRole('button', { name: '不保存' }).click()
    }
    const restart = dialog.getByRole('button', { name: '重启更新' })
    await restart.click()
    await discard(/自定义指令还没保存/)
    await unsaved(page).getByText(/Bot 的描述还没保存/).waitFor()
    await change(page, { ...ready, version: '1.0.2' })
    await discard(/Bot 的描述还没保存/)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await restart.click()
    await discard(/自定义指令还没保存/)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await discard(/Bot 的描述还没保存/)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.2']])
  })

  checkUpdate('a required update covers the host and offers support, download and restart', { initial: available }, async (page, dialog) => {
    await page.getByText('版本 1.0.0', { exact: true }).waitFor({ timeout: 5000 })
    await dialog.waitFor({ timeout: 5000 })
    for (const key of ['Escape', 'Escape', 'Escape', 'Control+k']) await page.keyboard.press(key)
    await page.mouse.click(15, 80)
    assert.equal(await dialog.isVisible(), true)
    assert.equal(await page.getByRole('dialog').count(), 1)
    assert.equal(await page.locator('.xm-sidebar').evaluate((element) => !!element.closest('[inert]')), true)
    await dialog.getByRole('button', { name: '联系客服' }).click()
    await dialog.getByRole('button', { name: '立即更新' }).click()
    await change(page, { status: 'downloading', version: '1.0.1', percent: 37, transferredBytes: 37, totalBytes: 100, bytesPerSecond: null })
    await dialog.getByRole('progressbar', { name: '下载进度' }).waitFor()
    assert.equal(await dialog.getByRole('progressbar').getAttribute('aria-valuenow'), '37')
    assert.equal(await dialog.getByRole('button', { name: '立即更新' }).isDisabled(), true)
    await change(page, ready)
    const restart = dialog.getByRole('button', { name: '重启更新' })
    await restart.waitFor()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), ['support', 'download'])
    await restart.click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), ['support', 'download', ['install', '1.0.1']])
    // 系统询问里选暂缓时没有新通知，不能卡在「正在更新」。
    assert.equal(await restart.isEnabled(), true)
  })

  const manual = {
    status: 'failed', version: '1.0.1', failedStep: 'install', manualInstallOnly: true, canOpenDownloadPage: true,
    message: '新版本已下载，但本机的安全设置不允许自动安装。',
  }

  checkUpdate('a required update keeps Windows blocked with installer and support actions after a denied handoff', { initial: ready }, async (page, dialog) => {
    await dialog.getByRole('button', { name: '重启更新' }).click()
    await change(page, manual)
    await painted(page)
    assert.equal(await dialog.isVisible(), true)
    await dialog.getByText(manual.message, { exact: true }).waitFor()
    for (const key of ['Escape', 'Control+k']) await page.keyboard.press(key)
    assert.equal(await page.locator('.xm-sidebar').evaluate((node) => !!node.closest('[inert]')), true)
    assert.equal(await dialog.getByRole('button', { name: /重启更新|重新安装|重新下载/ }).count(), 0)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.1']])
    await dialog.getByRole('button', { name: '联系客服' }).click()
    const openPage = dialog.getByRole('button', { name: '打开下载页' })
    await page.evaluate(() => { window.holdPage = true; window.pageError = '下载页未能打开，请重试' })
    await openPage.dblclick()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.1'], 'support', ['openDownloadPage']])
    await page.evaluate(() => { window.holdPage = false; window.finishPage() })
    await dialog.getByText('下载页未能打开，请重试', { exact: true }).waitFor()
    await page.evaluate(() => { window.pageError = null })
    await openPage.click()
    await dialog.getByText(manual.message, { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '联系客服' }).isEnabled(), true)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.1'], 'support', ['openDownloadPage'], ['openDownloadPage']])
    await change(page, { status: 'current' })
    await dialog.waitFor({ state: 'detached' })
  })

  checkUpdate('a required update ignores a late installer page error before sign-in', { initial: manual, signedOut: true, dark: true }, async (page, dialog) => {
    const openPage = dialog.getByRole('button', { name: '打开下载页' })
    await openPage.waitFor()
    assert.equal(await page.locator('.login-form').evaluate((node) => !!node.closest('[inert]')), true)
    await page.evaluate(() => { window.holdPage = true; window.pageError = '旧版下载页未能打开' })
    await openPage.click()
    await page.waitForFunction(() => !!window.finishPage)
    await change(page, { ...available, version: '1.0.2' })
    const download = dialog.getByRole('button', { name: '立即更新' })
    await download.waitFor()
    await page.evaluate(() => window.finishPage())
    await painted(page)
    assert.equal(await download.isEnabled(), true)
    assert.equal(await dialog.getByText('旧版下载页未能打开').count(), 0)
    assert.equal(await openPage.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['openDownloadPage']])
  })

  checkUpdate('a manual Windows update offers both actions in settings without Mac instructions', withSettings, async (page, dialog) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await change(page, manual, { required: false })
    await page.getByRole('button', { name: '版本 1.0.0' }).click()
    const panel = page.getByRole('dialog', { name: '设置', exact: true })
    await panel.getByText(manual.message, { exact: true }).waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal(await panel.getByText(/钥匙串|Mac/).count(), 0)
    assert.equal(await panel.locator('.settings-update').evaluate((card) => card.scrollWidth <= card.clientWidth), true)
    assert.equal(await panel.getByRole('button', { name: /重启更新|重新安装|重新下载/ }).count(), 0)
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await panel.getByRole('button', { name: '打开下载页' }).click()
    await panel.getByRole('button', { name: '联系客服' }).click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['openDownloadPage'], 'support'])
  })

  checkUpdate('a required update works before login and ignores a stale startup read', { signedOut: true, initial: { status: 'current' }, holdRead: true, dark: true }, async (page, dialog) => {
    await page.waitForFunction(() => window.finishReads?.length)
    await change(page, ready, { installNote: '重启后可能弹出系统密码框' })
    await dialog.waitFor()
    await page.evaluate(() => window.finishReads.forEach((finish) => finish()))
    const restart = dialog.getByRole('button', { name: '重启更新' })
    await restart.click()
    const note = page.getByRole('dialog', { name: '重启更新' })
    await note.getByText('重启后可能弹出系统密码框').waitFor()
    await change(page, { ...ready, version: '1.0.2' })
    await note.waitFor({ state: 'detached' })
    await restart.click()
    await note.getByText('重启更新到 1.0.2？').waitFor()
    await waitForConfirmation(page)
    await note.getByRole('button', { name: '重启更新' }).click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.2']])
    await change(page, ready, { required: false })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.login-form').evaluate((element) => element.closest('[inert]') === null), true)
  })

  checkUpdate('a required update does not strand the host on a lost snapshot after sign-in renewal', { initial: ready }, async (page, dialog) => {
    await dialog.waitFor()
    await page.evaluate(() => window.renewSession())
    await dialog.waitFor({ state: 'detached' })
    await change(page, ready)
    await dialog.waitFor()
    await change(page, ready, { required: false })
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
  })

  checkUpdate('a required update keeps the keyboard out of an earlier dialog and restores it on withdrawal', { initial: { status: 'current' } }, async (page, dialog) => {
    await page.keyboard.press('Control+k')
    const search = page.getByRole('dialog', { name: '搜索' }).getByRole('combobox')
    await search.fill('保存之前的搜索')
    await change(page, available)
    await dialog.waitFor()
    for (const key of ['Shift+Tab', 'Tab', 'Escape']) {
      await page.keyboard.press(key)
      assert.equal(await page.locator('.xm-search').evaluate((element) => element.contains(document.activeElement)), false)
    }
    await change(page, { status: 'current' })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await search.inputValue(), '保存之前的搜索')
    assert.equal(await search.evaluate((element) => element === document.activeElement), true)
  })

  checkUpdate('a required update releases the host offline or without an installable version', { initial: available }, async (page, dialog) => {
    await dialog.waitFor()
    await page.context().setOffline(true)
    await dialog.waitFor({ state: 'detached' })
    await page.context().setOffline(false)
    await dialog.waitFor()
    for (const state of [
      { status: 'check-failed', message: '网络中断' },
      { status: 'outdated', version: '1.0.1' },
      { status: 'available', version: '0.2.28' },
      { status: 'failed', version: '1.0.1', message: '请手动安装', manualInstallOnly: true },
      { status: 'current' },
    ]) {
      await change(page, state)
      await dialog.waitFor({ state: 'detached' })
      await page.getByRole('button', { name: '版本 1.0.0' }).waitFor()
      await change(page, available)
      await dialog.waitFor()
    }
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
  })

  checkUpdate('a required update retries only the failed step and does not replay late replies', { initial: available }, async (page, dialog) => {
    await page.evaluate(() => { window.holdDownload = true; window.downloadError = '暂时不能下载' })
    const download = dialog.getByRole('button', { name: '立即更新' })
    await download.click()
    await page.waitForFunction(() => !!window.finishDownload)
    assert.equal(await download.isDisabled(), true)
    await page.evaluate(() => window.finishDownload())
    await dialog.getByText('暂时不能下载').waitFor()
    await dialog.getByRole('button', { name: '重新下载' }).click()
    await change(page, { status: 'failed', version: '1.0.1', failedStep: 'install', message: '安装未完成' })
    await page.evaluate(() => window.finishDownload())
    await dialog.getByText('安装未完成').waitFor()
    await dialog.getByRole('button', { name: '重新安装' }).click()
    await change(page, { ...ready, version: '1.0.2' }, { needsSystemInstaller: true })
    await dialog.getByRole('button', { name: '打开安装窗口' }).click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), ['download', 'download', ['install', '1.0.1'], ['install', '1.0.2']])
  })

  checkUpdate('a required update asks about unsaved text and never transfers consent to another version', { initial: { status: 'idle' }, bots: true }, async (page, dialog) => {
    await page.getByRole('button', { name: /^Bot/ }).first().click()
    const editor = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await editor.fill('还没保存的任务')
    await page.getByText(/任务描述没有保存/).waitFor()
    await change(page, ready)
    const restart = dialog.getByRole('button', { name: '重启更新' })
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    await restart.click()
    await question.getByRole('button', { name: '继续编辑' }).click()
    await question.waitFor({ state: 'detached' })
    const draft = page.getByRole('dialog', { name: 'Bot 的描述' })
    assert.equal(await draft.getByRole('textbox').inputValue(), '还没保存的任务')
    await draft.getByRole('button', { name: '返回更新' }).click()
    await restart.click()
    await question.getByText(/Bot 的描述还没保存/).waitFor()
    await change(page, { ...ready, version: '1.0.2' })
    await waitForConfirmation(page)
    await question.getByRole('button', { name: '不保存' }).click()
    await question.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [])
    await restart.click()
    await question.waitFor()
    await waitForConfirmation(page)
    await question.getByRole('button', { name: '不保存' }).click()
    assert.deepEqual(await page.evaluate(() => window.updateCalls), [['install', '1.0.2']])
    await change(page, { status: 'current' })
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await editor.inputValue(), '还没保存的任务')
  })
}
