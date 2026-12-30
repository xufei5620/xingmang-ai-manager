import assert from 'node:assert/strict'

// 字写得多的几处，写了一半离开要先问一句。用正式入口配假主程序，不联网。自定义指令那一处在 host-settings.mjs。

function installFakeHost(testSettings) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const calls = []
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })) })
  const userId = Number(new URLSearchParams(location.search).get('user')) || 7
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId, sessionRevision: 1 }, account: { userId, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang', supportsSavedAccountSwitch: true },
  }
  const bots = () => import('/xingmang/panels/fixtures/bots.ts')
  const botRequest = `test-bot-request-${userId}`
  let notifyBot = () => undefined
  const accountListeners = new Set()
  const expiredNotice = { expiredUserId: userId, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' }
  window.expire = () => {
    for (const notify of accountListeners) notify({ type: 'session-expired', sessionRevision: 2, notice: expiredNotice })
  }
  window.renew = () => {
    const renewed = { ...session, sessionRevision: 3, lease: { ...session.lease, sessionRevision: 3 } }
    for (const notify of accountListeners) notify({ type: 'session-changed', session: renewed })
  }
  window.botWrites = []
  const domains = {
    automations: service({ subscribe: quiet, getOverview: async () => ok((await import('/xingmang/panels/fixtures/automations.ts')).sampleOverview) }),
    bots: service({
      subscribe: (listener) => {
        notifyBot = listener
        return () => { notifyBot = () => undefined }
      },
      getOverview: async () => {
        const sample = await bots()
        if (window.botPhase) return ok({
          ...sample.emptyOverview,
          draft: { ...sample.salesDraft, phase: window.botPhase, request: '每周五合并报表' },
        })
        if (window.failedRequest) return ok({
          ...sample.emptyOverview,
          draft: { ...sample.salesDraft, phase: 'failed', failedAt: 'writing', request: window.failedRequest },
        })
        return ok(window.noBots ? sample.emptyOverview : sample.overview)
      },
      getRequestDraft: async () => {
        if (window.rejectRead) throw new Error('private read exception')
        if (window.readError) return { ok: false, error: window.readError }
        return ok(sessionStorage.getItem(botRequest))
      },
      saveRequestDraft: async ({ text }) => {
        window.botWrites.push(text)
        const failure = window.saveError
        if (window.delaySave) await new Promise((resolve) => { window.finishSave = resolve })
        if (failure) return { ok: false, error: failure }
        if (!window.canKeepRequest) return { ok: false, error: { code: 'OPERATION_FAILED', customerMessage: '没有存好' } }
        if (text) sessionStorage.setItem(botRequest, text)
        else sessionStorage.removeItem(botRequest)
        return ok(null)
      },
      describeDraft: async ({ request }) => {
        window.submissions = [...(window.submissions ?? []), { request, stored: sessionStorage.getItem(botRequest) }]
        sessionStorage.setItem('test-bot-submitted', 'yes')
        if (window.delayDraft) await new Promise((resolve) => { window.finishDescribe = resolve })
        const draft = { ...(await bots()).salesDraft, request }
        if (!window.writeLater) return ok(draft)
        window.failWriting = (failureMessage = null) => {
          window.failedRequest = request
          notifyBot({ type: 'draft-changed', sessionRevision: 1, draft: { ...draft, revision: 2, phase: 'failed', failedAt: 'writing', failureMessage } })
        }
        window.finishWriting = () => notifyBot({ type: 'draft-changed', sessionRevision: 1, draft: { ...draft, revision: 2 } })
        return ok({ ...draft, phase: 'writing' })
      },
      // 模拟停下来的那一步成功了，但主程序没能把原话写回。
      discardDraft: async () => { window.botPhase = null; return ok(window.newerRequest ? { useSavedRequest: true } : null) },
      updateDraft: async ({ description }) => { calls.push(['updateDraft', description]); return ok({ ...(await bots()).salesDraft, description }) },
      getCompanion: async ({ companionId }) => {
        const { newsBot, salesDoneBot } = await bots()
        return ok(companionId === 'news' ? newsBot : { ...salesDoneBot, memories: [{ memoryId: 'one', text: '标题保持简短' }, { memoryId: 'two', text: '金额保留两位小数' }] })
      },
    }),
    settings: service({ subscribe: quiet }),
    avatars: service({ subscribe: quiet }),
    diagnostics: service({
      subscribe: quiet,
      getSupportContact: async () => ok({ accountLines: [] }),
      getServiceStatus: async () => ok({ maintenance: false }),
      getSupportDraft: async () => ok(null),
      saveSupportDraft: async () => ({ ok: false, error: { code: 'WRITE_FAILED' } }),
      createSupportReport: async () => ok({ reportId: 'current', report: '本次诊断', screenshotAvailable: !!window.shotAvailable }),
      captureWindow: async () => {
        window.shotAvailable = true
        return ok({ screenshotId: 'shot', dataUrl: document.createElement('canvas').toDataURL() })
      },
    }),
  }
  if (testSettings) {
    session.capabilities.supportsDisplayNameUpdate = true
    window.profileReads = 0
    const local = { settings: { scale: '100' }, unavailable: [], pendingRestart: [], instructions: '' }
    domains.settings.getSettings = async () => ok(local)
    domains.settings.saveInstructions = async ({ text }) => {
      calls.push(['instructions', text])
      local.instructions = text
      return ok(local)
    }
    const updates = new Set()
    let snapshot = { currentVersion: '1.0.0', required: true, releases: [], needsSystemInstaller: false, installNote: null, state: { status: 'current' } }
    window.changeUpdate = (state, change) => {
      snapshot = { ...snapshot, ...change, state }
      for (const listener of updates) listener({ type: 'update-changed', snapshot })
    }
    domains.updates = {
      subscribe(listener) { updates.add(listener); return () => updates.delete(listener) },
      getState: async () => ok(snapshot),
      install: async ({ version }) => { calls.push(['install', version]); return ok({ started: true }) },
    }
    const listeners = new Set()
    window.emitClose = (event) => { for (const listener of listeners) listener(event) }
    window.reports = []
    domains.closeWindow = {
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      reportUnsaved(report) {
        if (window.rejectDraftReport) throw new Error('close service not ready')
        window.reports.push(report)
        return Promise.resolve(ok({ noted: true }))
      },
      confirmShown: async () => ok({ shown: true }),
      answer: async ({ choice }) => {
        calls.push(choice)
        if (choice === 'cancel' && !window.deferResume) window.emitClose({ type: 'resume-settings-draft' })
        return ok({ accepted: true })
      },
    }
  }
  window.calls = calls
  window.pageActivity = []
  window.xingmangUi = {
    window: service({
      subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }),
      reportReady: async (activity) => { window.pageActivity.push(activity); return ok({ recorded: true }) },
    }),
    account: service({
      getSession: async () => ok(window.restoringLogin ? {
        ...session, authenticated: false, account: null, lease: null,
        restoring: { userId, retrying: true, customerMessage: '暂时连不上账号服务' },
      } : { ...session, runningWork: window.runningWork }),
      getProfile: async () => {
        if (testSettings) window.profileReads++
        if (window.profileError) return { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: window.profileError, retryable: true } }
        return ok(session.account)
      },
      updateDisplayName: async ({ displayName }) => {
        calls.push(['rename', displayName])
        if (window.renameError) return { ok: false, error: { customerMessage: window.renameError } }
        session.account.displayName = displayName
        return ok(null)
      },
      subscribe: (listener) => { accountListeners.add(listener); return () => accountListeners.delete(listener) },
      reauthenticate: async () => {
        // 和账号模块一样，在答复以前先通知外壳还有两步验证。
        const pending = { required: true, identifierHint: 'demo', expiresAt: new Date(Date.now() + 300000).toISOString(), customerMessage: '请输入验证码' }
        const expired = { ...session, sessionRevision: 2, account: null, lease: null, authenticated: false, expiredNotice, pendingTwoFactor: pending }
        for (const notify of accountListeners) notify({ type: 'two-factor-required', sessionRevision: 2, pending })
        for (const notify of accountListeners) notify({ type: 'session-changed', sessionRevision: 2, session: expired })
        return ok({ status: 'two-factor-required', pending })
      },
      cancelTwoFactorLogin: async () => { window.cancelledCode = true; return ok({ cancelled: true }) },
      logout: async () => { calls.push('logout'); return ok(session) },
      listSavedAccounts: async () => ok([
        { savedAccountId: 'other', username: '另一位', isCurrent: false, sessionExpired: false },
        { savedAccountId: 'third', username: '第三位', isCurrent: false, sessionExpired: false },
      ]),
      switchSavedAccount: async ({ savedAccountId }) => { window.switchedTo = savedAccountId; calls.push('switch'); return ok(session) },
    }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: {
      list: async () => ok({ ready: Object.keys(domains).concat(window.closeService ? ['closeWindow'] : []), failed: [] }),
      forSession: () => window.closeService ? { ...domains, closeWindow: window.closeService } : domains,
    },
  }
}

export default function register({ check, open, visit }) {
  /** 用正式入口另开一页，用完关掉。 */
  const checkHost = (name, run, prepare = () => undefined, testSettings = false) => check(name, async (shared) => {
    await open('自动任务', '.automations-card')
    const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
    try {
      const errors = []
      if (testSettings) {
        const origin = new URL(shared.url()).origin
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        page.on('pageerror', (error) => errors.push(error.message))
      }
      await page.addInitScript(installFakeHost, testSettings)
      await page.addInitScript(prepare)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await run(page)
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })
  const question = (page) => page.getByRole('dialog', { name: '有没保存的内容' })
  const keep = async (page) => {
    await question(page).getByRole('button', { name: '继续编辑' }).click()
    await question(page).waitFor({ state: 'detached' })
  }
  /** 就地换出来的确认按钮画出来半秒以后才收。 */
  const confirmAfterPaint = async (page, button) => {
    await button.waitFor()
    await page.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600))) }))
    await button.click()
  }
  const drop = async (page) => {
    await confirmAfterPaint(page, question(page).getByRole('button', { name: '不保存' }))
    await question(page).waitFor({ state: 'detached' })
  }
  const goTo = (page, name) => page.getByRole('button', { name }).first().click()

  async function writeNickname(page) {
    await goTo(page, '示例')
    await page.getByRole('menuitem', { name: '设置' }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('button', { name: '修改昵称' }).click()
    await settings.getByRole('textbox', { name: '昵称' }).fill('昵称草稿')
    return settings
  }

  checkHost('a required update keeps the nickname editable through dismissal and a failed save', async (page) => {
    await writeNickname(page)
    const reads = await page.evaluate(() => window.profileReads)
    await page.evaluate(() => window.changeUpdate({ status: 'ready', version: '1.0.1' }))
    const restart = page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' })
    await restart.click()
    await keep(page)
    const editor = page.getByRole('dialog', { name: '修改昵称' })
    const input = editor.getByRole('textbox', { name: '昵称' })
    assert.equal(await input.count(), 1)
    assert.equal(await input.inputValue(), '昵称草稿')
    assert.equal(await input.evaluate((node) => node === document.activeElement), true)
    assert.equal(await page.locator('.xm-settings').evaluate((node) => !!node.closest('[inert]')), true)
    assert.equal(await page.evaluate(() => window.profileReads), reads)
    await input.fill('示例')
    await input.fill('改过的昵称')
    await page.keyboard.press('Escape')
    await restart.click()
    await question(page).getByText(/昵称还没保存/).waitFor()
    await keep(page)
    assert.equal(await input.inputValue(), '改过的昵称')
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await page.evaluate(() => { window.renameError = '暂时无法修改' })
    await editor.getByRole('button', { name: '保存' }).click()
    await editor.getByText('暂时无法修改').waitFor()
    assert.equal(await input.inputValue(), '改过的昵称')
    await page.evaluate(() => { window.renameError = null })
    await input.press('Enter')
    await restart.click()
    assert.deepEqual(await page.evaluate(() => window.calls), [['rename', '改过的昵称'], ['rename', '改过的昵称'], ['install', '1.0.1']])
  }, undefined, true)

  checkHost('a required update keeps the nickname selectable if the profile cannot be reloaded', async (page) => {
    const settings = await writeNickname(page)
    await settings.getByRole('button', { name: '对话偏好', exact: true }).click()
    await page.evaluate(() => {
      window.profileError = '暂时读不到账号资料'
      window.changeUpdate({ status: 'ready', version: '1.0.1' })
    })
    await page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' }).click()
    await keep(page)
    const editor = page.getByRole('dialog', { name: '修改昵称' })
    await editor.getByText('暂时读不到账号资料').waitFor()
    const input = editor.getByRole('textbox', { name: '昵称' })
    await input.press('ControlOrMeta+a')
    assert.equal(await input.evaluate((node) => node.value.slice(node.selectionStart, node.selectionEnd)), '昵称草稿')
    await page.evaluate(() => { window.profileError = null })
    await editor.getByRole('button', { name: '重试' }).click()
    await input.fill('重新读取后修改')
    await page.evaluate(() => window.changeUpdate({ status: 'current' }))
    await editor.waitFor({ state: 'detached' })
    assert.equal(await settings.getByRole('textbox', { name: '昵称' }).inputValue(), '重新读取后修改')
    assert.deepEqual(await page.evaluate(() => window.calls), [])
  }, undefined, true)

  checkHost('a required update offers both settings drafts and saving one keeps the other accessible', async (page) => {
    const settings = await writeNickname(page)
    await settings.getByRole('button', { name: '对话偏好', exact: true }).click()
    await settings.getByRole('button', { name: '编辑' }).click()
    const instructions = page.getByRole('dialog', { name: '自定义指令' })
    await instructions.getByRole('textbox').fill('自定义指令草稿')
    await page.keyboard.press('Escape')
    await page.evaluate(() => window.changeUpdate({ status: 'ready', version: '1.0.1' }))
    const restart = page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' })
    await restart.click()
    await keep(page)
    const choice = page.getByRole('dialog', { name: '选择要编辑的内容' })
    assert.equal(await choice.count(), 1)
    await choice.getByRole('button', { name: '自定义指令' }).click()
    assert.equal(await instructions.getByRole('textbox').inputValue(), '自定义指令草稿')
    await instructions.getByRole('textbox').fill('换页后保留的指令')
    await page.keyboard.press('Escape')
    await restart.click()
    await keep(page)
    await choice.getByRole('button', { name: '昵称' }).click()
    const editor = page.getByRole('dialog', { name: '修改昵称' })
    assert.equal(await editor.getByRole('textbox').inputValue(), '昵称草稿')
    await editor.getByRole('button', { name: '保存' }).click()
    await restart.click()
    assert.deepEqual(await page.evaluate(() => window.reports.at(-1)), { boardCount: 0, settingsDraft: 'instructions' })
    assert.deepEqual(await page.evaluate(() => window.calls), [['rename', '昵称草稿']])
    await keep(page)
    assert.equal(await instructions.getByRole('textbox').inputValue(), '换页后保留的指令')
    await instructions.getByRole('button', { name: '保存' }).click()
    await restart.click()
    assert.deepEqual(await page.evaluate(() => window.calls), [['rename', '昵称草稿'], ['instructions', '换页后保留的指令'], ['install', '1.0.1']])
  }, undefined, true)

  checkHost('settings drafts survive window close and resume in their editor after cancelled quit', async (page) => {
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    const report = () => page.evaluate(() => window.reports.at(-1))
    const name = settings.getByRole('textbox', { name: '昵称' })
    const editor = page.getByRole('textbox', { name: '自定义指令' })
    await goTo(page, '示例')
    await page.getByRole('menuitem', { name: '设置' }).click()
    await settings.getByRole('button', { name: '修改昵称' }).click()
    await name.fill('昵称草稿')
    assert.deepEqual(await report(), { boardCount: 0, settingsDraft: 'nickname' })
    const reads = await page.evaluate(() => window.profileReads)
    await settings.getByPlaceholder('搜索设置').focus()
    await page.evaluate(() => window.emitClose({ type: 'resume-settings-draft' }))
    await name.waitFor()
    assert.equal(await name.evaluate((node) => node === document.activeElement), true)
    assert.equal(await page.evaluate(() => window.profileReads), reads)
    await settings.getByRole('button', { name: '对话偏好', exact: true }).click()
    await settings.getByRole('button', { name: '编辑' }).click()
    await editor.fill('自定义指令草稿')
    await page.keyboard.press('Escape')
    await settings.getByText('有未保存的修改').waitFor()
    assert.deepEqual(await report(), { boardCount: 0, settingsDraft: 'both' })
    // 第二项开始编辑时，不能先把第一项报成已保存。
    assert.deepEqual(await page.evaluate(() => window.reports.map(({ settingsDraft }) => settingsDraft)), ['nickname', 'both'])
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await keep(page)
    await page.evaluate(() => window.emitClose({
      type: 'close-asked', requestId: 'settings', runningTaskCount: 0, unsavedBoardCount: 0,
      settingsDraftWarning: '昵称和自定义指令还没保存，退出后会丢失。',
    }))
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    await close.getByText(/昵称和自定义指令还没保存/).waitFor()
    await close.getByRole('button', { name: '继续编辑' }).click()
    await editor.waitFor()
    assert.equal(await editor.inputValue(), '自定义指令草稿')
    assert.equal(await editor.evaluate((node) => node === document.activeElement), true)
    await editor.fill('')
    await page.keyboard.press('Escape')
    assert.deepEqual(await report(), { boardCount: 0, settingsDraft: 'nickname' })
    await page.evaluate(() => window.emitClose({ type: 'resume-settings-draft' }))
    await name.waitFor()
    assert.equal(await name.inputValue(), '昵称草稿')
    assert.equal(await name.evaluate((node) => node === document.activeElement), true)
    await name.fill('示例')
    assert.deepEqual(await report(), { boardCount: 0 })
    assert.deepEqual(await page.evaluate(() => window.calls), ['cancel'])
  }, undefined, true)

  checkHost('cancelling window close keeps Enter and Backspace off the nickname behind a pending question', async (page) => {
    await goTo(page, '示例')
    await page.getByRole('menuitem', { name: '设置' }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('button', { name: '修改昵称' }).click()
    const name = settings.getByRole('textbox', { name: '昵称' })
    await name.fill('原来的昵称')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await question(page).waitFor()
    await page.evaluate(() => window.emitClose({
      type: 'close-asked', requestId: 'nested', runningTaskCount: 0, unsavedBoardCount: 0,
      settingsDraftWarning: '昵称还没保存，退出后会丢失。',
    }))
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    await close.getByRole('button', { name: '继续编辑' }).click()
    await close.waitFor({ state: 'detached' })
    // 主进程的回复可以在关窗框卸载以后才到。
    await page.evaluate(() => window.emitClose({ type: 'resume-settings-draft' }))
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.calls), ['cancel'])
    assert.equal(await question(page).evaluate((dialog) => dialog.contains(document.activeElement)), true)
    // 反向走过框里的按钮也不能落到设置页。Windows 这一层还多了窗口按钮。
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press('Shift+Tab')
      assert.notEqual(await page.evaluate(() => document.activeElement.closest('[role="dialog"]')?.getAttribute('aria-label')), '设置')
    }
    await keep(page)
    assert.equal(await name.inputValue(), '原来的昵称')
    await settings.getByRole('button', { name: '保存', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.calls), ['cancel', ['rename', '原来的昵称']])
  }, () => { window.deferResume = true }, true)

  checkHost('cancelling a native quit cannot reopen instructions behind the unsaved settings question', async (page) => {
    await goTo(page, '示例')
    await page.getByRole('menuitem', { name: '设置' }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('button', { name: '对话偏好', exact: true }).click()
    const edit = settings.getByRole('button', { name: '编辑' })
    await edit.click()
    const editor = page.getByRole('textbox', { name: '自定义指令' })
    await editor.fill('保留原稿')
    await page.keyboard.press('Escape')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await question(page).waitFor()
    await page.evaluate(() => window.emitClose({ type: 'resume-settings-draft' }))
    await page.keyboard.type('x')
    assert.equal(await editor.count(), 0)
    assert.equal(await question(page).evaluate((dialog) => dialog.contains(document.activeElement)), true)
    await keep(page)
    await edit.click()
    assert.equal(await editor.inputValue(), '保留原稿')
  }, undefined, true)

  checkHost('the unsaved canvas hint names the actual close button with and without a settings draft', async (page) => {
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    for (const [warning, label] of [[undefined, '取消'], ['昵称还没保存，退出后会丢失。', '继续编辑']]) {
      await page.evaluate((settingsDraftWarning) => window.emitClose({
        type: 'close-asked', requestId: settingsDraftWarning ? 'both' : 'canvas', runningTaskCount: 0,
        unsavedBoardCount: 1, settingsDraftWarning,
      }), warning)
      const button = close.getByRole('button', { name: label, exact: true })
      await button.waitFor()
      assert.ok((await close.getByText(/有 1 个画布还没存上/).innerText()).includes(`点“${label}”`))
      await button.click()
      await close.waitFor({ state: 'detached' })
    }
  }, undefined, true)

  checkHost('an unavailable close service cannot unmount settings and a later focus retries the draft report', async (page) => {
    await goTo(page, '示例')
    await page.getByRole('menuitem', { name: '设置' }).click()
    await page.getByRole('button', { name: '修改昵称' }).click()
    const name = page.getByRole('textbox', { name: '昵称' })
    await page.evaluate(() => { window.rejectDraftReport = true })
    await name.fill('稍后继续')
    await page.evaluate(() => {
      window.rejectDraftReport = false
      window.dispatchEvent(new Event('focus'))
    })
    assert.deepEqual(await page.evaluate(() => window.reports.at(-1)), { boardCount: 0, settingsDraft: 'nickname' })
    assert.equal(await name.inputValue(), '稍后继续')
    await name.fill('示例')
    assert.deepEqual(await page.evaluate(() => window.reports.at(-1)), { boardCount: 0 })
  }, undefined, true)

  checkHost('closing a changed task asks first, and a double click on the cross does not throw it away', async (page) => {
    await goTo(page, /^自动任务/)
    const card = page.getByRole('button', { name: /^编辑 昨日订单检查/ })
    const editor = page.getByRole('dialog', { name: '编辑任务' })
    const content = editor.getByRole('textbox', { name: '任务内容' })
    const close = editor.getByRole('button', { name: '关闭' })
    await card.click({ position: { x: 20, y: 120 } })
    const before = await content.inputValue()
    await close.click()
    assert.equal(await editor.count(), 0)

    await card.click({ position: { x: 20, y: 120 } })
    await content.fill('改过的内容')
    await close.dblclick()
    await question(page).getByText('自动任务还没保存').waitFor()
    await keep(page)
    assert.equal(await content.inputValue(), '改过的内容')
    assert.deepEqual(await page.evaluate(() => window.pageActivity), [{ busy: false, work: [] }, { busy: true, work: [] }])
    await close.click()
    await drop(page)
    assert.equal(await editor.count(), 0)
    await page.waitForFunction(() => window.pageActivity.at(-1)?.busy === false)
    assert.deepEqual(await page.evaluate(() => window.pageActivity), [{ busy: false, work: [] }, { busy: true, work: [] }, { busy: false, work: [] }])
    await card.click({ position: { x: 20, y: 120 } })
    assert.equal(await content.inputValue(), before)
  })

  checkHost('a half-written bot memory is asked about before another page, bot, memory or account', async (page) => {
    await goTo(page, /^Bot/)
    const column = page.locator('.bots-page')
    await column.getByRole('button', { name: /对账/ }).first().click()
    await page.getByRole('button', { name: '添加记忆' }).click()
    const input = page.getByRole('textbox', { name: '添加记忆' })
    // 还没写字的，直接走。
    await page.getByRole('button', { name: '编辑', exact: true }).first().click()
    await page.getByRole('textbox', { name: '编辑记忆' }).waitFor()
    await page.getByRole('button', { name: '添加记忆' }).click()
    await input.fill('月底多写一份汇总')
    const leaving = [
      () => page.keyboard.press('Control+n'),
      () => goTo(page, '首页'),
      () => column.getByRole('button', { name: /资讯/ }).first().click(),
      () => page.getByRole('button', { name: '编辑', exact: true }).first().click(),
      async () => {
        await page.getByRole('button', { name: '示例', exact: false }).first().click()
        await page.getByRole('menuitem', { name: '退出登录' }).click()
      },
    ]
    for (const leave of leaving) {
      await leave()
      await question(page).getByText('Bot 的记忆还没保存').waitFor()
      await keep(page)
      assert.equal(await input.inputValue(), '月底多写一份汇总')
    }
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await column.getByRole('button', { name: /资讯/ }).first().click()
    await drop(page)
    await input.waitFor({ state: 'detached' })
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    assert.equal(await question(page).count(), 0)
  })

  checkHost('an unsent bot request survives reopening without generating anything and stays cleared after erasing it', async (page) => {
    const request = '每周五  合并销售表 📊'
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    const reopen = async () => {
      await visit(page, page.url(), '.xm-sidebar')
      await goTo(page, /^Bot/)
      await input.waitFor()
      await page.waitForFunction(() => document.querySelector('.bots-describe input:enabled:not([readonly])'))
      assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
    }
    await goTo(page, /^Bot/)
    await input.fill(request)
    await reopen()
    assert.equal(await input.inputValue(), request)
    await input.fill('')
    await reopen()
    assert.equal(await input.inputValue(), '')
  }, () => { window.noBots = true; window.canKeepRequest = true })

  checkHost('the new bot form restores only the current account and never submits on return', async (page) => {
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    const openNew = async (user) => {
      await visit(page, `/xingmang/panels/host/index.html?user=${user}`, '.xm-sidebar')
      await goTo(page, /^Bot/)
      await goTo(page, '新建 Bot')
      await page.locator('.bots-describe input:enabled:not([readonly])').waitFor()
    }
    await openNew(7)
    await input.fill('这一份留给甲')
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    await openNew(8)
    assert.equal(await input.inputValue(), '')
    await input.fill('这一份留给乙')
    await openNew(7)
    assert.equal(await input.inputValue(), '这一份留给甲')
    assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
  }, () => { window.canKeepRequest = true })

  checkHost('clearing a failed bot request prevents its earlier text from returning on the next visit', async (page) => {
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', window.failedRequest))
    await goTo(page, /^Bot/)
    await page.locator('.bots-describe input:enabled:not([readonly])').waitFor()
    assert.equal(await input.inputValue(), '上次生成失败')
    await input.fill('')
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    await goTo(page, /^Bot/)
    await page.locator('.bots-describe input:enabled:not([readonly])').waitFor()
    assert.equal(await input.inputValue(), '')
  }, () => { window.canKeepRequest = true; window.failedRequest = '上次生成失败' })

  const editableRequest = (page) => page.locator('.bots-describe input:enabled:not([readonly])')
  const storedRequest = (page) => page.evaluate(() => sessionStorage.getItem('test-bot-request-7'))
  const requestStatus = (page) => page.locator('.bots-own [role="status"]')
  const leaveBots = async (page) => {
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
  }

  const leaveAccount = async (page, action) => {
    await goTo(page, '示例')
    if (action === 'logout') return page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /另一位/ }).click()
  }
  function offlineHome() {
    window.restoringLogin = true
    window.reports = []
    window.closeService = {
      subscribe: (listener) => { window.askClose = listener; return () => { window.askClose = null } },
      reportUnsaved: async (report) => {
        window.reports.push(report)
        if (window.deferFailure) {
          window.deferFailure = false
          await new Promise(resolve => { window.failReport = resolve })
          throw new Error('report failed')
        }
        if (window.refuseNextReport || window.refuseReports) {
          window.refuseNextReport = false
          return { ok: false, error: { code: 'EXPIRED' } }
        }
        window.lastReport = report
        return { ok: true, data: { noted: true } }
      },
      confirmShown: async () => ({ ok: true, data: { shown: true } }),
      answer: async ({ choice }) => { window.calls.push(choice); return { ok: true, data: { accepted: true } } },
    }
  }

  checkHost('offline home protects the draft on close and logout until the same account saves it', async (page) => {
    const input = page.locator('.composer textarea').first()
    const text = '这段文字还没有存到本机'
    await input.fill(text)
    assert.deepEqual(await page.evaluate(() => window.lastReport), { boardCount: 0, chatDraft: 'text' })
    await page.evaluate(() => window.askClose({
      type: 'close-asked', requestId: 'offline', runningTaskCount: 0, unsavedBoardCount: 0,
      quitWarning: '对话草稿中未保存的文字在退出后不会保留。请取消退出，先复制原文。',
    }))
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    await close.getByRole('radio', { name: /退出星芒/ }).click()
    assert.match(await close.innerText(), /对话草稿.*退出后不会保留.*复制/)
    await close.getByRole('button', { name: '取消' }).click()
    await page.getByRole('button', { name: '正在登录 的账号' }).click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const ask = page.getByRole('dialog', { name: '退出登录' })
    assert.match(await ask.innerText(), /正在恢复登录.*重新输入密码.*对话草稿.*退出登录.*不会保留.*复制/)
    assert.doesNotMatch(await ask.innerText(), /这段文字/)
    await ask.getByRole('button', { name: '取消' }).click()
    assert.equal(await input.inputValue(), text)
    assert.deepEqual(await page.evaluate(() => window.calls), ['cancel'])
    await page.evaluate(() => { window.restoringLogin = false; window.renew() })
    await page.waitForFunction(() => window.lastReport.chatDraft === undefined)
    assert.equal(await input.inputValue(), text)
    assert.deepEqual(await page.evaluate(() => window.lastReport), { boardCount: 0 })
  }, offlineHome)

  checkHost('offline home retries a rejected draft report without waiting for a focus change', async (page) => {
    const input = page.locator('.composer textarea').first()
    await page.evaluate(() => { window.refuseNextReport = true })
    await input.fill('开机后先写下这句话')
    const report = { boardCount: 0, chatDraft: 'text' }
    assert.deepEqual(await page.evaluate(() => window.reports), [report, report])
    assert.deepEqual(await page.evaluate(() => window.lastReport), report)
    await page.evaluate(() => { window.refuseNextReport = true })
    await input.fill('')
    assert.deepEqual(await page.evaluate(() => window.lastReport), { boardCount: 0 })
    await page.evaluate(() => { window.refuseReports = true })
    await input.fill('持续失败也只重试一次')
    assert.deepEqual(await page.evaluate(() => window.reports.slice(4)), [report, report])
  }, offlineHome)

  checkHost('offline home ignores a late report failure after the customer clears the input', async (page) => {
    const input = page.locator('.composer textarea').first()
    await page.evaluate(() => { window.deferFailure = true })
    await input.fill('后来删掉的字')
    await input.fill('')
    await page.evaluate(() => window.failReport())
    assert.deepEqual(await page.evaluate(() => window.reports), [{ boardCount: 0, chatDraft: 'text' }, { boardCount: 0 }])
    await page.getByRole('button', { name: '正在登录 的账号' }).click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const ask = page.getByRole('dialog', { name: '退出登录' })
    assert.doesNotMatch(await ask.innerText(), /草稿|复制/)
    await ask.getByRole('button', { name: '退出登录' }).click()
    await page.waitForFunction(() => window.calls.length > 0)
    assert.deepEqual(await page.evaluate(() => window.calls), ['logout'])
  }, offlineHome)

  checkHost('offline home still warns when sign-in finishes before the first report and the draft does not fit', async (page) => {
    const input = page.locator('.composer textarea').first()
    await page.evaluate(() => { window.deferFailure = true })
    await input.fill('恢复登录时一直没存进去的草稿')
    await page.evaluate(() => {
      window.xingmangUi.chat.saveDraft = async () => ({ ok: true, data: { kept: false, problem: 'no-room' } })
      window.restoringLogin = false
      window.renew()
    })
    await page.getByText(/没发出去的文字太多/).waitFor()
    await page.evaluate(() => window.failReport())
    assert.deepEqual(await page.evaluate(() => window.lastReport), { boardCount: 0, chatDraft: 'text' })
    await leaveAccount(page, 'logout')
    const ask = page.getByRole('dialog', { name: '退出登录' })
    assert.match(await ask.innerText(), /对话草稿.*退出登录.*不会保留.*复制/)
    await ask.getByRole('button', { name: '取消' }).click()
    assert.equal(await input.inputValue(), '恢复登录时一直没存进去的草稿')
    assert.deepEqual(await page.evaluate(() => window.calls), [])
  }, offlineHome)

  checkHost('a draft that is still being written to disk is not called lost, one that could not be written is', async (page) => {
    const input = page.locator('.composer textarea').first()
    await page.evaluate(() => {
      window.xingmangUi.chat.saveDraft = () => new Promise((resolve) => { window.finishSave = resolve })
    })
    await input.fill('刚打完就关窗口')
    await page.waitForFunction(() => window.finishSave)
    assert.equal(await page.evaluate(() => window.lastReport?.chatDraft), undefined)
    await page.evaluate(() => window.finishSave({ ok: true, data: { kept: false, problem: 'no-room' } }))
    await page.waitForFunction(() => window.lastReport?.chatDraft === 'text')
    await leaveAccount(page, 'logout')
    const ask = page.getByRole('dialog', { name: '退出登录' })
    assert.match(await ask.innerText(), /对话草稿.*退出登录.*不会保留.*复制/)
    await ask.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await page.evaluate(() => window.calls), [])
  }, () => {
    window.closeService = {
      subscribe: () => () => undefined,
      reportUnsaved: async (report) => { window.lastReport = report; return { ok: true, data: { noted: true } } },
      confirmShown: async () => ({ ok: true, data: { shown: true } }),
      answer: async () => ({ ok: true, data: { accepted: true } }),
    }
  })

  const draftText = '现在每周五汇总'
  checkHost('one sign-out question covers the unsaved support draft and a running Bot', async (page) => {
    await page.keyboard.press('F1')
    await goTo(page, '提交问题')
    const support = page.getByRole('dialog', { name: '联系客服' })
    const input = support.getByRole('textbox', { name: '问题描述' })
    await input.fill('这里还没写完')
    await page.keyboard.press('Escape')
    await support.waitFor({ state: 'detached' })
    for (const choice of ['取消', '退出登录']) {
      await leaveAccount(page, 'logout')
      const warning = page.getByRole('alertdialog', { name: '退出登录' }).or(page.getByRole('dialog', { name: '退出登录' }))
      await warning.getByText(/客服草稿里未保存的文字/).waitFor()
      assert.match(await warning.innerText(), /Bot/)
      assert.deepEqual(await page.evaluate(() => window.calls), [])
      await confirmAfterPaint(page, warning.getByRole('button', { name: choice }))
      if (choice === '取消') {
        await page.keyboard.press('Escape')
        await page.keyboard.press('F1')
        await goTo(page, '提交问题')
        assert.equal(await input.inputValue(), '这里还没写完')
        await page.keyboard.press('Escape')
        await support.waitFor({ state: 'detached' })
      }
    }
    await page.waitForFunction(() => window.calls.length > 0)
    assert.deepEqual(await page.evaluate(() => window.calls), ['logout'])
  }, () => { window.runningWork = [{ label: 'Bot', count: 1, mayCost: true }] })

  const editBothDrafts = async (page, withScreenshot = false) => {
    await page.keyboard.press('F1')
    await goTo(page, '提交问题')
    const support = page.getByRole('dialog', { name: '联系客服' })
    await support.getByRole('textbox', { name: '问题描述' }).fill('这句还没复制')
    if (withScreenshot) {
      await support.getByText('截取当前页面').click()
      await support.getByRole('img', { name: '已附上的截图' }).waitFor()
    }
    await page.keyboard.press('Escape')
    await support.waitFor({ state: 'detached' })
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    assert.deepEqual(await page.evaluate(() => window.botWrites), [draftText])
  }

  for (const saved of [true, false]) {
    checkHost(`cancelling sign-out while saving keeps both drafts after a late ${saved ? 'success' : 'failure'}`, async (page) => {
      await editBothDrafts(page, true)
      await leaveAccount(page, 'logout')
      const warning = page.getByRole('alertdialog', { name: '退出登录' })
      await warning.getByText(/客服截图和未保存的文字/).waitFor()
      await confirmAfterPaint(page, warning.getByRole('button', { name: '退出登录' }))

      const menu = page.getByRole('menu', { name: '账号' })
      const signOut = menu.getByRole('menuitem', { name: '退出登录' })
      // 如果菜单又露出入口，照客户的走法再点一次，验证取消后第一笔也不会退出。
      const offeredAgain = await signOut.isVisible()
      if (offeredAgain) await signOut.click()
      await menu.getByRole('button', { name: /^取消/ }).click()
      assert.deepEqual(await page.evaluate(() => window.calls), [])
      await page.evaluate((ok) => { window.canKeepRequest = ok; window.finishSave() }, saved)
      if (saved) await page.waitForFunction(() => sessionStorage.hasOwnProperty('test-bot-request-7'))
      else await requestStatus(page).filter({ hasText: '没有保存' }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.calls), [])
      assert.equal(await question(page).count(), 0)
      assert.equal(offeredAgain, false)
      assert.equal(await menu.count(), 0)
      assert.equal(await editableRequest(page).inputValue(), draftText)

      if (!saved) {
        await page.evaluate(() => { window.delaySave = false; window.canKeepRequest = true })
        await goTo(page, '重试保存')
        await requestStatus(page).waitFor({ state: 'detached' })
      }
      assert.equal(await storedRequest(page), draftText)
      await page.keyboard.press('F1')
      await goTo(page, '提交问题')
      const support = page.getByRole('dialog', { name: '联系客服' })
      assert.equal(await support.getByRole('textbox', { name: '问题描述' }).inputValue(), '这句还没复制')
      await support.getByRole('img', { name: '已附上的截图' }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.calls), [])
    }, () => { window.noBots = true; window.delaySave = true })
  }

  for (const action of ['logout', 'switch']) {
    for (const away of [false, true]) {
      checkHost(`bot and support drafts each ask once on ${action} from ${away ? 'home' : 'the editor'}`, async (page) => {
        await editBothDrafts(page)
        if (away) await leaveBots(page)
        await leaveAccount(page, action)
        const warning = page.getByRole('alertdialog', { name: action === 'logout' ? '退出登录' : '切换账号' })
        const acceptSupport = async () => {
          await warning.getByText(/客服草稿里未保存的文字/).waitFor()
          assert.deepEqual(await page.evaluate(() => window.calls), [])
          await confirmAfterPaint(page, warning.getByRole('button', { name: action === 'logout' ? '退出登录' : '继续切换' }))
        }
        // 退出是在账号菜单里先确认客服；换人是在选中账号、等 Bot 存完后再确认客服。
        if (action === 'logout') await acceptSupport()
        assert.deepEqual(await page.evaluate(() => window.calls), [])
        await page.evaluate(() => window.finishSave())
        await question(page).getByText(/Bot 的描述还没保存/).waitFor()
        assert.deepEqual(await page.evaluate(() => window.calls), [])
        await drop(page)
        if (action === 'switch') await acceptSupport()
        await page.waitForFunction(() => window.calls.length || document.querySelector('[aria-label="有没保存的内容"]'))
        assert.deepEqual(await page.evaluate(() => window.calls), [action])
      }, () => { window.noBots = true; window.delaySave = true })

      checkHost(`bot draft protects a late failure on ${action} from ${away ? 'home' : 'the editor'}`, async (page) => {
        await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', '原来每月汇总'))
        await goTo(page, /^Bot/)
        await editableRequest(page).fill(draftText)
        if (away) await leaveBots(page)
        await leaveAccount(page, action)
        assert.deepEqual(await page.evaluate(() => window.calls), [])
        await page.evaluate(() => { window.delaySave = false; window.finishSave() })
        await question(page).getByText(/Bot 的描述还没保存/).waitFor()
        assert.deepEqual(await page.evaluate(() => window.calls), [])
        await keep(page)
        if (away) await goTo(page, /^Bot/)
        assert.equal(await editableRequest(page).inputValue(), draftText)
        await page.evaluate(() => { window.canKeepRequest = true })
        await goTo(page, '重试保存')
        await requestStatus(page).waitFor({ state: 'detached' })
        assert.equal(await storedRequest(page), draftText)
        await leaveAccount(page, action)
        await page.waitForFunction(() => window.calls.length > 0)
        assert.deepEqual(await page.evaluate(() => window.calls), [action])
      }, () => { window.noBots = true; window.delaySave = true })
    }
  }

  checkHost('bot and support drafts protect sign-out from settings after leaving both pages', async (page) => {
    await editBothDrafts(page)
    await leaveBots(page)
    await goTo(page, '示例')
    await page.getByRole('menuitem', { name: '设置' }).click()
    await goTo(page, '退出登录')
    const confirm = page.getByRole('dialog', { name: '退出登录' })
    await confirm.getByText(/客服草稿里未保存的文字/).waitFor()
    await confirm.getByRole('button', { name: '退出登录' }).click()
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await page.evaluate(() => window.finishSave())
    await question(page).getByText(/Bot 的描述还没保存/).waitFor()
    await drop(page)
    await page.waitForFunction(() => window.calls.length > 0)
    assert.deepEqual(await page.evaluate(() => window.calls), ['logout'])
  }, () => { window.noBots = true; window.delaySave = true })

  checkHost('bot and support drafts let the customer cancel and retry switching after expiry', async (page) => {
    await editBothDrafts(page)
    await requestStatus(page).waitFor()
    await page.evaluate(() => window.expire())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    const leave = page.getByRole('dialog', { name: '切换账号' })
    for (const choice of ['取消', '仍然切换']) {
      await relogin.getByRole('button', { name: '切换账号' }).click()
      await question(page).getByText(/Bot 的描述还没保存/).waitFor()
      await drop(page)
      await leave.getByText(/客服草稿里未保存的文字/).waitFor()
      await leave.getByRole('button', { name: choice }).click()
      await leave.waitFor({ state: 'detached' })
    }
    await page.getByRole('heading', { name: '登录星芒 AI' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.calls), [])
  }, () => { window.noBots = true })

  checkHost('bot draft waits for a successful write off the page before signing out once', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await leaveBots(page)
    await leaveAccount(page, 'logout')
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await page.evaluate(() => { window.canKeepRequest = true; window.finishSave() })
    await page.waitForFunction(() => window.calls.includes('logout'))
    assert.deepEqual(await page.evaluate(() => window.calls), ['logout'])
    assert.equal(await storedRequest(page), draftText)
    assert.equal(await question(page).count(), 0)
  }, () => { window.noBots = true; window.delaySave = true })

  checkHost('bot draft allows an explicit discard after a failed clear while away', async (page) => {
    await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', '旧稿'))
    await goTo(page, /^Bot/)
    await editableRequest(page).fill('')
    await leaveBots(page)
    await page.evaluate(() => window.finishSave())
    await leaveAccount(page, 'logout')
    await question(page).getByText(/清空 Bot 描述的操作还没保存/).waitFor()
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await drop(page)
    assert.deepEqual(await page.evaluate(() => window.calls), ['logout'])
    assert.equal(await storedRequest(page), '旧稿')
  }, () => { window.noBots = true; window.delaySave = true })

  checkHost('bot draft does not sign out from a dismissed menu when the save returns', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await leaveAccount(page, 'logout')
    await page.keyboard.press('Escape')
    await page.getByRole('menu', { name: '账号' }).waitFor({ state: 'detached' })
    await page.evaluate(() => { window.canKeepRequest = true; window.finishSave() })
    await page.waitForFunction(() => sessionStorage.hasOwnProperty('test-bot-request-7'))
    await leaveBots(page)
    assert.deepEqual(await page.evaluate(() => window.calls), [])
  }, () => { window.noBots = true; window.delaySave = true })

  checkHost('bot draft remains guarded if the write fails while choosing a saved account', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await goTo(page, '示例')
    await page.getByTitle('切换账号').click()
    const other = page.getByRole('menuitemradio', { name: /另一位/ })
    await other.waitFor()
    await page.evaluate(() => window.finishSave())
    await requestStatus(page).waitFor()
    await other.click()
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await keep(page)
    assert.equal(await editableRequest(page).inputValue(), draftText)
  }, () => { window.noBots = true; window.delaySave = true })

  checkHost('expired login combines settings and bot memory drafts before each way out', async (page) => {
    await goTo(page, /^Bot/)
    await page.locator('.bots-page').getByRole('button', { name: /对账/ }).first().click()
    await page.getByRole('button', { name: '添加记忆' }).click()
    const memory = page.getByRole('textbox', { name: '添加记忆' })
    await memory.fill('记忆里的原文')
    const settings = await writeNickname(page)
    const nickname = settings.getByRole('textbox', { name: '昵称' })
    await page.evaluate(() => window.expire())
    const login = page.getByRole('dialog', { name: '重新登录' })
    await login.waitFor()
    assert.equal(await settings.isVisible(), false)
    for (const target of ['切换账号', '登录', '忘记密码']) {
      if (target === '登录') await login.getByRole('textbox', { name: '密码' }).fill('fixture')
      await login.getByRole('button', { name: target, exact: target === '登录' }).click()
      const confirm = page.getByRole('dialog', { name: target === '切换账号' ? '切换账号' : '继续登录' })
      await confirm.or(page.locator('.login-form')).waitFor()
      assert.equal(await page.locator('.login-form').count(), 0)
      const warning = await confirm.innerText()
      assert.match(warning, /昵称/)
      assert.match(warning, /Bot 的记忆/)
      assert.doesNotMatch(warning, /记忆里的原文|昵称草稿/)
      assert.equal(await question(page).count(), 0)
      if (target === '忘记密码') {
        await confirm.getByRole('button', { name: '继续' }).click()
        await page.getByRole('heading', { name: '找回密码' }).waitFor()
        assert.equal(await page.evaluate(() => window.cancelledCode), true)
        assert.equal(await memory.isVisible(), false)
      } else {
        await confirm.getByRole('button', { name: '取消' }).click()
        await login.waitFor()
      }
    }
    await page.evaluate(() => window.renew())
    assert.equal(await nickname.inputValue(), '昵称草稿')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await drop(page)
    assert.equal(await memory.inputValue(), '记忆里的原文')
    assert.deepEqual(await page.evaluate(() => window.calls), [])
  }, undefined, true)

  checkHost('an expired login opens account selection after cancelling a pending code even before the next session event', async (page) => {
    await writeNickname(page)
    await page.evaluate(() => window.expire())
    const login = page.getByRole('dialog', { name: '重新登录' })
    await login.getByRole('textbox', { name: '密码' }).fill('fixture')
    await login.getByRole('button', { name: '登录', exact: true }).click()
    await page.getByRole('dialog', { name: '继续登录' }).getByRole('button', { name: '取消' }).click()
    await login.getByRole('button', { name: '切换账号' }).click()
    await page.getByRole('button', { name: '仍然切换' }).click()
    await page.getByRole('heading', { name: /登录星芒 AI|两步验证/ }).waitFor()
    assert.equal(await page.getByRole('heading', { name: '登录星芒 AI' }).isVisible(), true)
    assert.equal(await page.evaluate(() => window.cancelledCode), true)
    await page.evaluate(() => window.renew())
    assert.equal(await page.getByRole('textbox', { name: '昵称' }).inputValue(), '昵称草稿')
  }, undefined, true)

  for (const target of ['switch', 'reset', 'code']) {
    checkHost(`a required update keeps the bot draft reachable on the expired login screen for ${target}`, async (page) => {
      await goTo(page, /^Bot/)
      await page.locator('.bots-page').getByRole('button', { name: /对账/ }).first().click()
      await page.getByRole('button', { name: '添加记忆' }).click()
      await page.getByRole('textbox', { name: '添加记忆' }).fill('月底汇总')
      await page.evaluate(() => window.expire())
      const login = page.getByRole('dialog', { name: '重新登录' })
      if (target === 'code') await login.getByRole('textbox', { name: '密码' }).fill('fixture')
      await login.getByRole('button', { name: target === 'code' ? '登录' : target === 'reset' ? '忘记密码' : '切换账号', exact: target === 'code' }).click()
      const confirm = page.getByRole('dialog', { name: target === 'switch' ? '切换账号' : '继续登录' })
      await confirm.getByRole('button', { name: target === 'switch' ? '仍然切换' : '继续' }).click()
      await page.getByRole('heading', { name: target === 'code' ? '两步验证' : target === 'reset' ? '找回密码' : '登录星芒 AI' }).waitFor()
      assert.equal(await page.evaluate(() => !!window.cancelledCode), false)
      await page.evaluate(() => window.changeUpdate({ status: 'ready', version: '1.0.1' }))
      const restart = page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' })
      await restart.click()
      assert.equal(await question(page).isVisible(), true)
      await keep(page)
      const editor = page.getByRole('dialog', { name: 'Bot 的记忆' })
      assert.equal(await editor.getByRole('textbox').inputValue(), '月底汇总')
      assert.equal(await editor.evaluate((node) => !!node.closest('.xm-dialog-nested') && node.contains(document.activeElement)), true)
      await editor.getByRole('textbox').fill('每周汇总')
      await editor.getByRole('button', { name: '返回更新' }).click()
      assert.deepEqual(await page.evaluate(() => window.calls), [])
      await restart.click()
      await drop(page)
      assert.deepEqual(await page.evaluate(() => window.calls), [['install', '1.0.1']])
    }, undefined, true)
  }

  checkHost('bot draft is checked when changing accounts from the expired sign-in prompt', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await requestStatus(page).waitFor()
    await page.evaluate(() => window.expire())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.getByRole('button', { name: '切换账号' }).click()
    assert.equal(await relogin.count(), 1)
    await keep(page)
    await page.evaluate(() => window.renew())
    await relogin.waitFor({ state: 'detached' })
    assert.equal(await editableRequest(page).inputValue(), draftText)
  }, () => { window.noBots = true })

  checkHost('bot draft is checked on sign-out from settings after leaving the bot page', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await leaveBots(page)
    await goTo(page, '示例')
    await page.getByRole('menuitem', { name: '设置' }).click()
    await goTo(page, '退出登录')
    const confirm = page.getByRole('dialog', { name: '退出登录' })
    await confirm.getByRole('button', { name: '退出登录' }).click()
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await page.evaluate(() => window.finishSave())
    await keep(page)
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await confirm.getByRole('button', { name: '取消' }).click()
  }, () => { window.noBots = true; window.delaySave = true })

  const slowGeneration = () => { window.delayDraft = true; window.writeLater = true; window.canKeepRequest = true }
  async function reopenDescription(page, empty = false) {
    if (empty) await page.evaluate(() => { window.noBots = true })
    await goTo(page, /^Bot/)
    if (!empty) await goTo(page, '新建 Bot')
    await editableRequest(page).fill(draftText)
    await goTo(page, '生成配置')
    await page.waitForFunction(() => Boolean(window.finishDescribe))
    await goTo(page, '全部 Bot')
    if (!empty) await goTo(page, '新建 Bot')
    await page.getByText('正在生成配置，请稍候。').waitFor()
    assert.equal(await page.getByRole('button', { name: '生成配置', exact: true }).isDisabled(), true)
  }

  for (const empty of [false, true]) {
    checkHost(`bot generation resumes after visiting the ${empty ? 'empty' : 'populated'} overview without edits`, async (page) => {
      await reopenDescription(page, empty)
      await page.evaluate(() => window.finishDescribe())
      await page.getByRole('button', { name: '停止', exact: true }).waitFor()
      if (empty) {
        await page.evaluate(() => window.failWriting('没有收到 AI 的回复，本次可能已经扣费'))
        await page.getByText('没有生成配置').waitFor()
        await page.getByText(/本次可能已经扣费/).waitFor()
        assert.equal(await editableRequest(page).inputValue(), draftText)
      } else {
        await page.evaluate(() => window.finishWriting())
        await page.getByRole('heading', { name: '确认配置' }).waitFor()
        assert.equal(await page.getByRole('button', { name: '生成配置' }).count(), 0)
      }
      assert.deepEqual(await page.evaluate(() => window.submissions), [{ request: draftText, stored: draftText }])
    }, slowGeneration)
  }

  for (const [edit, reason, notice] of [
    ['周五记账', '没有收到 AI 的回复，本次可能已经扣费', /本次可能已经扣费/],
    ['', '任务描述已更改，已取消生成配置，未发送请求。请确认后再生成。', /已取消生成配置.*未发送请求/],
    [draftText, '没有收到 AI 的回复，本次可能已经扣费', /本次可能已经扣费/],
  ]) {
    checkHost(`bot generation reports the earlier outcome after ${edit === draftText ? 'retyping' : edit ? 'editing' : 'clearing'} the request`, async (page) => {
      await reopenDescription(page)
      if (edit === draftText) await editableRequest(page).fill('')
      await editableRequest(page).fill(edit)
      await page.evaluate(() => window.finishDescribe())
      await page.waitForFunction(() => Boolean(window.failWriting))
      await page.evaluate((message) => window.failWriting(message), reason)
      await page.getByText(notice).waitFor()
      assert.equal(await editableRequest(page).inputValue(), edit)
      assert.equal(await storedRequest(page), edit || null)
      assert.equal(await page.evaluate(() => window.submissions.length), 1)
    }, slowGeneration)
  }

  for (const route of ['overview', 'home']) {
    for (const edit of ['周五记账', '']) {
      checkHost(`bot draft keeps a later ${edit ? 'edit' : 'clear'} through ${route} when the first generation replies late`, async (page) => {
        await goTo(page, /^Bot/)
        await goTo(page, '新建 Bot')
        await editableRequest(page).fill(draftText)
        await goTo(page, '生成配置')
        await page.waitForFunction(() => Boolean(window.finishDescribe))
        if (route === 'home') {
          await leaveBots(page)
          await goTo(page, /^Bot/)
        } else {
          await goTo(page, '全部 Bot')
        }
        await goTo(page, '新建 Bot')
        assert.equal(await editableRequest(page).inputValue(), draftText)
        await editableRequest(page).fill(edit)
        assert.equal(await storedRequest(page), edit || null)
        await page.evaluate(() => window.finishDescribe())
        await page.waitForFunction(() => Boolean(window.failWriting))
        await page.evaluate(() => window.failWriting())
        await editableRequest(page).waitFor()
        assert.equal(await editableRequest(page).inputValue(), edit)
        assert.equal(await storedRequest(page), edit || null)
        await leaveBots(page)
        await goTo(page, /^Bot/)
        assert.equal(await editableRequest(page).inputValue(), edit)
        assert.deepEqual(await page.evaluate(() => window.botWrites), [draftText, edit])
      }, () => { window.delayDraft = true; window.writeLater = true; window.canKeepRequest = true })
    }
  }

  checkHost('bot draft identifies the chosen account and blocks another choice during a slow save', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await leaveAccount(page, 'switch')
    const chosen = page.getByRole('menuitemradio', { name: /另一位/ })
    const third = page.getByRole('menuitemradio', { name: /第三位/ })
    assert.match(await chosen.innerText(), /正在保存/)
    assert.equal(await chosen.getAttribute('aria-busy'), 'true')
    assert.equal(await third.isDisabled(), true)
    await third.evaluate((button) => button.click())
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await page.evaluate(() => window.finishSave())
    await page.waitForFunction(() => window.calls.includes('switch'))
    assert.equal(await page.evaluate(() => window.switchedTo), 'other')
    assert.deepEqual(await page.evaluate(() => window.calls), ['switch'])
  }, () => { window.noBots = true; window.delaySave = true; window.canKeepRequest = true })

  checkHost('bot draft explains a canceled generation when leaving during the save', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await goTo(page, '生成配置')
    await leaveBots(page)
    await page.evaluate(() => window.finishSave())
    await page.waitForFunction(() => sessionStorage.hasOwnProperty('test-bot-request-7'))
    assert.equal(await page.evaluate(() => window.submissions), undefined)
    assert.match(await page.locator('body').innerText(), /已取消生成配置/)
    await goTo(page, /^Bot/)
    assert.equal(await editableRequest(page).inputValue(), draftText)
  }, () => { window.noBots = true; window.delaySave = true; window.canKeepRequest = true })

  checkHost('bot draft saves the actual input after a session renewal before generating once', async (page) => {
    const original = '  现在  每周五汇总  '
    await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', '原来每月汇总'))
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(original)
    await requestStatus(page).filter({ hasText: '没有保存' }).waitFor()
    await page.evaluate(() => { window.renew(); window.saveError = null; window.canKeepRequest = true })
    await goTo(page, '生成配置')
    await page.getByRole('button', { name: '停止' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.submissions), [{ request: original.trim(), stored: original }])
    await leaveBots(page)
    await page.evaluate(() => window.failWriting())
    await goTo(page, /^Bot/)
    assert.equal(await editableRequest(page).inputValue(), original)
    assert.equal(await storedRequest(page), original)
  }, () => {
    window.noBots = true
    window.writeLater = true
    window.saveError = { code: 'ACCOUNT_SWITCHED', customerMessage: '账号刚刚切换' }
  })

  checkHost('bot draft never submits while saving still fails', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await requestStatus(page).filter({ hasText: '没有保存' }).waitFor()
    await goTo(page, '生成配置')
    assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
    assert.equal(await editableRequest(page).inputValue(), draftText)
    await page.getByRole('button', { name: '重试保存' }).waitFor()
  }, () => { window.noBots = true })

  checkHost('bot draft waits for the only outstanding save before a double submit', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill(draftText)
    await page.getByRole('button', { name: '生成配置' }).dblclick()
    assert.deepEqual(await page.evaluate(() => window.botWrites), [draftText])
    assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
    await page.evaluate(() => { window.canKeepRequest = true; window.finishSave() })
    await page.getByRole('button', { name: '停止' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.submissions), [{ request: draftText, stored: draftText }])
  }, () => { window.noBots = true; window.writeLater = true; window.delaySave = true })

  checkHost('bot request recovery saves the returned words after leaving writing', async (page) => {
    await page.evaluate(() => {
      window.botPhase = 'writing'
      sessionStorage.setItem('test-bot-request-7', '更早的描述')
    })
    await goTo(page, /^Bot/)
    await goTo(page, '停止')
    await editableRequest(page).waitFor()
    assert.equal(await editableRequest(page).inputValue(), '每周五合并报表')
    assert.equal(await storedRequest(page), '每周五合并报表')
    await leaveBots(page)
    await goTo(page, /^Bot/)
    assert.equal(await editableRequest(page).inputValue(), '每周五合并报表')
    assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
  }, () => { window.noBots = true; window.canKeepRequest = true })

  checkHost('bot request recovery keeps the configured Bot and the words changed while describing it again', async (page) => {
    await page.evaluate(() => { window.botPhase = 'configuring' })
    await goTo(page, /^Bot/)
    await goTo(page, '重新描述')
    // 原话还在工牌上，没改过就不用另存。
    assert.equal(await editableRequest(page).inputValue(), '每周五合并报表')
    assert.equal(await storedRequest(page), null)
    await editableRequest(page).fill(draftText)
    await goTo(page, '返回原配置')
    assert.equal(await storedRequest(page), draftText)
    await leaveBots(page)
    await goTo(page, /^Bot/)
    await goTo(page, '重新描述')
    assert.equal(await editableRequest(page).inputValue(), draftText)
    assert.equal(await page.evaluate(() => sessionStorage.getItem('test-bot-submitted')), null)
  }, () => { window.noBots = true; window.canKeepRequest = true })

  checkHost('bot request recovery keeps the original spacing and invisible marks of the same saved line', async (page) => {
    const original = '\u200b每周五合并报表\u200f  '
    await page.evaluate((text) => sessionStorage.setItem('test-bot-request-7', text), original)
    await goTo(page, /^Bot/)
    await goTo(page, '重新描述')
    assert.equal(await editableRequest(page).inputValue(), original)
    assert.deepEqual(await page.evaluate(() => window.botWrites), [])
  }, () => { window.botPhase = 'configuring'; window.canKeepRequest = true })

  checkHost('bot request recovery accepts a newer edit from the host without writing over it', async (page) => {
    await goTo(page, /^Bot/)
    await page.getByRole('button', { name: '重新描述' }).waitFor()
    await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', '改为汇总下周的订单'))
    await goTo(page, '重新描述')
    assert.equal(await editableRequest(page).inputValue(), '改为汇总下周的订单')
    assert.deepEqual(await page.evaluate(() => window.botWrites), [])
  }, () => { window.botPhase = 'configuring'; window.newerRequest = true })

  checkHost('bot request recovery guards the changed words if saving them fails and lets the customer retry', async (page) => {
    await goTo(page, /^Bot/)
    await goTo(page, '重新描述')
    const dialog = page.getByRole('dialog', { name: '重新描述' })
    await editableRequest(page).fill(draftText)
    await dialog.getByRole('status').filter({ hasText: '没有保存' }).waitFor()
    await goTo(page, '返回原配置')
    await question(page).getByText('Bot 的描述还没保存').waitFor()
    await keep(page)
    assert.equal(await editableRequest(page).inputValue(), draftText)
    await page.evaluate(() => { window.canKeepRequest = true })
    await goTo(page, '重试保存')
    await dialog.getByRole('status').waitFor({ state: 'detached' })
    assert.equal(await storedRequest(page), draftText)
    await goTo(page, '返回原配置')
    await leaveBots(page)
  }, () => { window.botPhase = 'configuring' })

  checkHost('bot request recovery after a writing failure keeps the new submission once and respects later edits', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill('每天  统计出货量')
    await goTo(page, '生成配置')
    await page.getByRole('button', { name: '停止' }).waitFor()
    await page.evaluate(() => {
      sessionStorage.setItem('test-bot-request-7', '以前的草稿')
      window.failWriting()
    })
    await page.getByText('没有生成配置').waitFor()
    assert.equal(await editableRequest(page).inputValue(), '每天  统计出货量')
    assert.equal(await storedRequest(page), '每天  统计出货量')
    await editableRequest(page).fill('改成每周统计')
    await leaveBots(page)
    await goTo(page, /^Bot/)
    assert.equal(await editableRequest(page).inputValue(), '改成每周统计')
    await editableRequest(page).fill('')
    await leaveBots(page)
    await goTo(page, /^Bot/)
    assert.equal(await editableRequest(page).inputValue(), '')
  }, () => { window.noBots = true; window.writeLater = true; window.canKeepRequest = true })

  checkHost('bot request recovery guards a fresh failed submission when the saved line is missing and the repair fails', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill('周末提醒我核对账单')
    await goTo(page, '生成配置')
    await page.getByRole('button', { name: '停止' }).waitFor()
    await page.evaluate(() => {
      sessionStorage.removeItem('test-bot-request-7')
      window.canKeepRequest = false
      window.failWriting()
    })
    await requestStatus(page).filter({ hasText: '没有保存' }).waitFor()
    assert.equal(await editableRequest(page).inputValue(), '周末提醒我核对账单')
    assert.equal(await storedRequest(page), null)
    await goTo(page, '首页')
    await keep(page)
    assert.equal(await editableRequest(page).inputValue(), '周末提醒我核对账单')
  }, () => { window.noBots = true; window.writeLater = true; window.canKeepRequest = true })

  checkHost('bot request recovery explains read failures, hides exceptions and retries reading without writing', async (page) => {
    await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', '保留的草稿'))
    await goTo(page, /^Bot/)
    await editableRequest(page).waitFor()
    assert.match(await requestStatus(page).innerText(), /登录/)
    for (const [code, customerMessage, expected] of [
      ['ACCOUNT_SWITCHED', '账号刚刚切换，请重试', /账号.*切换|切换.*账号/],
      ['SECURE_STORAGE_UNAVAILABLE', '系统安全存储不可用', /安全存储/],
      ['OPERATION_FAILED', '原来的任务描述已损坏', /损坏/],
    ]) {
      await page.evaluate((error) => { window.readError = error }, { code, customerMessage })
      await goTo(page, '重新读取')
      await requestStatus(page).filter({ hasText: expected }).waitFor()
    }
    await page.evaluate(() => { window.readError = null; window.rejectRead = true })
    await goTo(page, '重新读取')
    await editableRequest(page).waitFor()
    assert.doesNotMatch(await requestStatus(page).innerText(), /private read exception|损坏/)
    await page.evaluate(() => { window.rejectRead = false })
    await goTo(page, '重新读取')
    assert.equal(await editableRequest(page).inputValue(), '保留的草稿')
    assert.deepEqual(await page.evaluate(() => window.botWrites), [])
  }, () => { window.noBots = true; window.readError = { code: 'UNAUTHENTICATED', customerMessage: '请先登录' } })

  checkHost('bot request recovery still saves new words after reading failed', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill('改用这句话')
    assert.equal(await storedRequest(page), '改用这句话')
    await page.evaluate(() => { window.rejectRead = false })
    await leaveBots(page)
    await goTo(page, /^Bot/)
    assert.equal(await editableRequest(page).inputValue(), '改用这句话')
  }, () => { window.noBots = true; window.canKeepRequest = true; window.rejectRead = true })

  checkHost('bot request recovery ignores an older failed write after a newer edit succeeded', async (page) => {
    await goTo(page, /^Bot/)
    await editableRequest(page).fill('没写完')
    await page.evaluate(() => { window.delaySave = false; window.saveError = null })
    await editableRequest(page).fill('最后的描述')
    await page.evaluate(() => window.finishSave())
    await leaveBots(page)
    await goTo(page, /^Bot/)
    assert.equal(await editableRequest(page).inputValue(), '最后的描述')
    assert.equal(await requestStatus(page).count(), 0)
  }, () => {
    window.noBots = true
    window.canKeepRequest = true
    window.delaySave = true
    window.saveError = { code: 'OPERATION_FAILED', customerMessage: '刚才的描述没存好' }
  })

  checkHost('bot request recovery guards a failed clear and can retry the deletion without retyping', async (page) => {
    await page.evaluate(() => sessionStorage.setItem('test-bot-request-7', '要清除的旧稿'))
    await goTo(page, /^Bot/)
    await editableRequest(page).fill('')
    assert.match(await requestStatus(page).innerText(), /旧.*没有清除|旧.*未清除/)
    assert.match(await requestStatus(page).innerText(), /安全存储/)
    assert.equal(await storedRequest(page), '要清除的旧稿')
    await goTo(page, '首页')
    await keep(page)
    assert.equal(await editableRequest(page).inputValue(), '')
    await page.evaluate(() => { window.saveError = null })
    await goTo(page, '重试清除')
    await requestStatus(page).waitFor({ state: 'detached' })
    assert.equal(await storedRequest(page), null)
    await leaveBots(page)
  }, () => {
    window.noBots = true
    window.canKeepRequest = true
    window.saveError = { code: 'SECURE_STORAGE_UNAVAILABLE', customerMessage: '系统安全存储不可用' }
  })

  for (const kept of [true, false]) {
    checkHost(`bot request recovery leaves once while saving and handles a late ${kept ? 'success' : 'failure'}`, async (page) => {
      await goTo(page, /^Bot/)
      await editableRequest(page).fill('还在保存的请求')
      await goTo(page, '首页')
      await page.locator('.bots-page').waitFor({ state: 'detached', timeout: 3000 })
      assert.equal(await question(page).count(), 0)
      await goTo(page, /^Bot/)
      await page.locator('.bots-describe input').waitFor()
      await page.evaluate((canKeep) => { window.canKeepRequest = canKeep; window.finishSave() }, kept)
      assert.equal(await editableRequest(page).inputValue(), '还在保存的请求')
      if (kept) {
        assert.equal(await storedRequest(page), '还在保存的请求')
        await leaveBots(page)
      } else {
        assert.match(await requestStatus(page).innerText(), /没有保存/)
        await goTo(page, '首页')
        await drop(page)
        await page.locator('.bots-page').waitFor({ state: 'detached' })
        await goTo(page, /^Bot/)
        assert.equal(await editableRequest(page).inputValue(), '')
      }
    }, () => { window.noBots = true; window.delaySave = true })
  }

  checkHost('a half-written bot description is asked about, an example is not', async (page) => {
    await goTo(page, /^Bot/)
    const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await page.getByRole('button', { name: '每天生成 10 道口算题' }).click()
    await goTo(page, '首页')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    await goTo(page, /^Bot/)
    await input.fill('每周五把三张销售表合成一份')
    await goTo(page, '首页')
    await question(page).getByText('Bot 的描述还没保存').waitFor()
    await keep(page)
    assert.equal(await input.inputValue(), '每周五把三张销售表合成一份')
    await goTo(page, '首页')
    await drop(page)
    await page.locator('.bots-page').waitFor({ state: 'detached' })
  }, () => { window.noBots = true })

  checkHost('a description changed on the badge is saved when a shortcut leaves the page', async (page) => {
    await goTo(page, /^Bot/)
    await page.getByRole('textbox', { name: '描述 Bot 的任务' }).fill('每周五把三张销售表合成一份')
    await page.getByRole('button', { name: '生成配置' }).click()
    await page.getByRole('textbox', { name: '任务描述' }).fill('每周五合并三张销售表，标出重复的')
    await page.keyboard.press('Control+n')
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.calls), [['updateDraft', '每周五合并三张销售表，标出重复的']])
  }, () => { window.noBots = true; window.canKeepRequest = true })

  async function editBotBeforeUpdate(page, label) {
    await page.evaluate(() => window.changeUpdate({ status: 'ready', version: '1.0.1' }))
    await page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' }).click()
    await keep(page)
    const dialog = page.getByRole('dialog', { name: label })
    assert.equal(await dialog.count(), 1)
    assert.equal(await page.locator('.xm-sidebar').evaluate((item) => !!item.closest('[inert]')), true)
    return dialog
  }

  checkHost('a required update lets a bot memory be edited without opening the rest of the page', async (page) => {
    await goTo(page, /^Bot/)
    await page.locator('.bots-page').getByRole('button', { name: /对账/ }).first().click()
    await page.getByRole('button', { name: '添加记忆' }).click()
    const field = page.getByRole('textbox', { name: '添加记忆' })
    await field.fill('月底汇总')
    const dialog = await editBotBeforeUpdate(page, 'Bot 的记忆')
    assert.equal(await dialog.getByRole('textbox').inputValue(), '月底汇总')
    await dialog.getByRole('textbox').fill('每周汇总')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.changeUpdate({ status: 'current' }))
    assert.equal(await field.inputValue(), '每周汇总')
    assert.deepEqual(await page.evaluate(() => window.calls), [])
  }, undefined, true)

  checkHost('a required update lets a failed bot description be corrected and saved without generating', async (page) => {
    await goTo(page, /^Bot/)
    await page.getByRole('textbox', { name: '描述 Bot 的任务' }).fill('每周汇总')
    await page.getByText(/任务描述没有保存/).waitFor()
    const dialog = await editBotBeforeUpdate(page, 'Bot 的描述')
    const field = dialog.getByRole('textbox')
    assert.equal(await field.inputValue(), '每周汇总')
    await field.fill('周五汇总')
    await dialog.getByText(/任务描述没有保存/).waitFor()
    await page.evaluate(() => { window.canKeepRequest = true })
    await dialog.getByRole('button', { name: '重试保存' }).click()
    await page.waitForFunction(() => sessionStorage.getItem('test-bot-request-7') === '周五汇总')
    await dialog.getByRole('button', { name: '返回更新' }).click()
    assert.equal(await page.evaluate(() => window.submissions), undefined)
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await page.getByRole('button', { name: '重启更新', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.calls), [['install', '1.0.1']])
  }, () => { window.noBots = true }, true)
}
