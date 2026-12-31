import assert from 'node:assert/strict'

/** 正式入口用的假主程序：连着一个邮箱，登录着谁由用例换。不联网。`refusal` 是还没连邮箱，一连就这样回，`code` 是哪一类。 */
function installFakeHost({ agreed = true, refusal = null, code = 'CREDENTIAL_REJECTED', holdConnection = false, updateReady = false, holdMailCard = false, dueMail = false } = {}) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const fixtures = () => import('/xingmang/panels/fixtures/mail.ts')
  const accountListeners = new Set()
  /** 没写的方法一律回“不支持”。 */
  const service = (known) => new Proxy(known, {
    get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })),
  })
  const sessionOf = (userId, sessionRevision) => ({
    authenticated: true, sessionRevision, lease: { siteId: 'xm', userId, sessionRevision }, account: { userId, username: `member-${userId}`, displayName: `客户 ${userId}`, group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang', supportsSavedAccountSwitch: true },
  })
  const mailCalls = []
  window.mailCalls = mailCalls
  window.mailSessions = []
  window.mailViews = []
  const reminders = dueMail ? [{ reminderId: 'old-mail', dueDate: '2027-01-02', summary: '续费确认', mail: null }] : []
  const messageDomains = {}
  if (dueMail === 'messages') {
    reminders.push({ reminderId: 'other-mail', dueDate: '2027-01-03', summary: '确认参会', mail: null })
    const items = reminders.map(({ reminderId, dueDate }) => ({
      id: `mail:reminder:${reminderId}:${dueDate}`, source: 'mail', category: 'waiting', title: '邮件提醒',
      detail: `有一封邮件的截止日期是 1 月 ${Number(dueDate.slice(-2))} 日`, at: new Date().toISOString(),
      unread: true, target: { kind: 'page', page: 'mail', reminderId },
    }))
    const snapshot = () => ({ categories: ['waiting'], items, unreadCount: items.filter((item) => item.unread).length })
    messageDomains.messages = service({
      subscribe: quiet, getSnapshot: async () => ok(snapshot()), takeRequested: async () => ok({ target: null }),
      markRead: async ({ id }) => {
        items.find((item) => item.id === id).unread = false
        return ok(snapshot())
      },
    })
    messageDomains.announcements = service({
      subscribe: quiet, getSnapshot: async () => ok({ items: [], unreadCount: 0, popupId: null, loaded: true }),
    })
  }
  /** 交给主程序去连的，不记授权码。 */
  const mailConnections = []
  window.mailConnections = mailConnections
  window.mailPages = []
  let connected
  let loseNextState = false
  window.loseNextMailRead = () => { loseNextState = true }
  const mail = service({
    subscribe: quiet,
    getState: async (input) => {
      if (input && dueMail) {
        window.mailViews.push(input)
        if (input.seenReminderId && input.seenReminderId === reminders[0]?.reminderId) reminders.shift()
      }
      if (loseNextState) {
        loseNextState = false
        throw new Error('Lost state reply')
      }
      const { mailState } = await fixtures()
      if (dueMail) return ok({ ...mailState, reminders: [...reminders] })
      if (connected) return ok({ ...mailState, enabled: false, mailboxes: [connected], reports: [], reminders: [], nextRunAt: null, settingsLost: Boolean(window.mailSettingsLost) })
      return ok(agreed && refusal === null ? mailState : { ...mailState, enabled: false, reports: [], reminders: [], nextRunAt: null, ...(refusal === null ? {} : { mailboxes: [], aiOptions: [] }) })
    },
    openWebmail: async (input) => {
      window.mailPages.push(input)
      return ok(null)
    },
    connectMailbox: async ({ providerId, address, credential }) => {
      window.mailCodeNormalized = credential === 'abcdefghijklmnop'
      mailConnections.push(`${providerId} ${address}`)
      const outcome = holdConnection && await new Promise((resolve) => { window.finishConnection = resolve })
      if (outcome === true || outcome === 'lost-connected') {
        connected = (await fixtures()).mailState.mailboxes.find((mailbox) => mailbox.providerId === providerId)
      }
      if (outcome === 'lost-connected' || outcome === 'lost-disconnected') {
        loseNextState = true
        throw new Error('Lost connection reply')
      }
      if (outcome === true) return ok(connected)
      return { ok: false, error: { code, customerMessage: refusal, retryable: false } }
    },
    disconnectMailbox: async ({ mailboxId }) => {
      if (!connected || connected.mailboxId !== mailboxId || window.failDisconnect) return { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '未能断开，请重试' } }
      connected = undefined
      return ok({ ...(await fixtures()).mailState, enabled: false, mailboxes: [], reports: [], reminders: [], nextRunAt: null })
    },
    updateSettings: async ({ blockedKeywords }) => {
      if (window.failKeywordSave) return { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '暂时无法保存关键词' } }
      const saved = new Map()
      for (const word of blockedKeywords ?? []) {
        const text = word.trim().replace(/\s+/g, ' ')
        const key = text.replace(/\s+/g, '').toLowerCase()
        if (!saved.has(key)) saved.set(key, text)
      }
      return ok({ ...(await fixtures()).mailState.settings, blockedKeywords: [...saved.values()] })
    },
    getReport: async () => ok((await fixtures()).todayReport),
    readMail: async ({ mailId }) => {
      const { mailBodies, sampleDraft } = await fixtures()
      const replyDrafts = window.savedReplies?.[mailId]?.map((source) => sampleDraft(mailId, source))
      return ok({ ...mailBodies[mailId], replyDrafts })
    },
    draftReply: async ({ mailId, source }) => {
      const done = await new Promise((resolve) => { window.finishDraft = resolve })
      if (done === 'lost') throw new Error('Lost draft reply')
      return done ? ok((await fixtures()).sampleDraft(mailId, source)) : { ok: false, error: { code: 'SERVER_ERROR', customerMessage: '草稿未生成' } }
    },
    translateMail: async () => {
      const error = await new Promise((resolve) => { window.finishTranslation = resolve })
      if (error) throw new Error('Lost translation reply')
      return ok((await fixtures()).miaTranslation)
    },
  })
  const mailForSession = (revision) => new Proxy(mail, {
    get: (target, name) => (...values) => {
      mailCalls.push(name)
      window.mailSessions.push({ name, revision })
      return target[name](...values)
    },
  })
  /** 应用中心：客户没改过左侧栏。 */
  let myAppIds = ['workbench', 'canvas', 'companion', 'compare', 'mail']
  const appListeners = new Set()
  const listApps = async () => {
    const { APP_CENTER_APP_IDS, APP_CENTER_DISPLAY_NAMES } = await import('/xingmang/core/app-center-contract.ts')
    return ok(APP_CENTER_APP_IDS.map((appId) => ({ appId, displayName: APP_CENTER_DISPLAY_NAMES[appId], availability: { status: 'available', reason: null }, inMyApps: myAppIds.includes(appId) })))
  }
  const appCenter = service({
    subscribe: (listener) => { appListeners.add(listener); return () => appListeners.delete(listener) },
    listApps,
    async getAppResumeSnapshot({ appId }) {
      const snapshot = { appId, recentAlerts: [], pendingApprovals: [] }
      if (appId !== 'mail' || !holdMailCard) return ok(snapshot)
      return new Promise((resolve) => {
        window.releaseMailCard = () => resolve(ok({ ...snapshot, mailPendingReplyCount: 3 }))
        window.updateMailCard = (summary, mailPendingReplyCount) => {
          const pendingApprovals = summary ? [{ appId, summary }] : []
          for (const listener of appListeners) listener({ type: 'app-resume-updated', sessionRevision: 1, snapshot: { ...snapshot, pendingApprovals, mailPendingReplyCount } })
        }
      })
    },
    setMyApps: async ({ appIds }) => {
      myAppIds = appIds
      const saved = await listApps()
      for (const listener of [...appListeners]) listener({ type: 'my-apps-changed', sessionRevision: 1, apps: saved.data })
      return saved
    },
  })
  window.signInAs = (userId, sessionRevision) => {
    for (const listener of [...accountListeners]) listener({ type: 'session-changed', session: sessionOf(userId, sessionRevision) })
  }
  const updateListeners = new Set()
  const snapshot = { currentVersion: '1.0.0', state: { status: 'ready', version: '1.0.1' }, installNote: null }
  window.mailDraftAtInstall = []
  window.requireMailUpdate = (required) => {
    for (const listener of updateListeners) listener({ type: 'update-changed', snapshot: { ...snapshot, required } })
  }
  const updates = service({
    subscribe: (listener) => { updateListeners.add(listener); return () => updateListeners.delete(listener) },
    getState: async () => ok(snapshot),
    install: async () => {
      window.mailDraftAtInstall.push(Boolean(window.mailDraftReports.at(-1)?.mailDraft))
      window.updateInstalled = true
      return ok(null)
    },
  })
  window.mailDraftReports = []
  const closeWindow = service({
    subscribe: quiet,
    reportUnsaved: async (input) => { window.mailDraftReports.push(input); return ok({ noted: true }) },
  })
  window.expireLogin = () => {
    for (const listener of [...accountListeners]) listener({ type: 'session-expired', sessionRevision: 2, notice: null })
  }
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(sessionOf(7, 1)), subscribe: (listener) => { accountListeners.add(listener); return () => accountListeners.delete(listener) } }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    // 续上登录会换成新的一份，跟真的一样。
    domains: { list: async () => ok({ ready: ['mail', 'closeWindow', ...Object.keys(messageDomains), ...(refusal === null && !holdMailCard ? [] : ['appCenter']), ...(updateReady ? ['updates'] : [])], failed: [] }), forSession: (revision) => ({ mail: mailForSession(revision), appCenter, updates, closeWindow, ...messageDomains }) },
  }
}

export default function register({ check, open, visit }) {
  const openMail = (scenario) => open(scenario, '.mail-steps, .mail-report, .mail-settings')

  check('mail screens fit 960x560, 1100x700 and 1920x1080 without sideways scrolling', async (page) => {
    const scenarios = ['应用4_邮件汇报_1未连接', '应用4_邮件汇报_2获取授权码', '应用4_邮件汇报_3隐私过滤', '应用4_邮件汇报_5查看原文与回复', '应用4_邮件汇报_7连接失败', '应用4_邮件汇报_设置_深色']
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      for (const scenario of scenarios) {
        await openMail(scenario)
        const outside = await page.evaluate(() => {
          const main = document.querySelector('main.xm-main').getBoundingClientRect()
          return [...document.querySelectorAll('.xm-app-content button, .xm-app-content input')]
            .filter((element) => { const box = element.getBoundingClientRect(); return box.width > 0 && (box.left < main.left || box.right > main.right + 0.5) })
            .map((element) => element.textContent || element.getAttribute('aria-label') || element.tagName)
        })
        assert.deepEqual(outside, [], `${scenario} @ ${viewport.width}x${viewport.height}`)
        const sideways = await page.evaluate(() => [...document.querySelectorAll('.xm-app-content .xm-scroll-view')].some((view) => view.scrollWidth > view.clientWidth + 1))
        assert.equal(sideways, false, `${scenario} @ ${viewport.width}x${viewport.height} scrolls sideways`)
      }
    }
  })

  check('the daily report scrolls right down to the edge of the window and leaves the blank below the last mail', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1440, height: 600 }]) {
      await page.setViewportSize(viewport)
      await openMail('应用4_邮件汇报_4今日汇报')
      const gaps = await page.evaluate(() => {
        const main = document.querySelector('main.xm-main').getBoundingClientRect()
        const report = document.querySelector('.mail-report')
        const view = getComputedStyle(report).overflowY === 'auto' ? report : report.querySelector('.mail-main .xm-scroll-view')
        const scrolls = view.scrollHeight > view.clientHeight + 1
        view.scrollTop = view.scrollHeight
        const last = [...view.querySelectorAll('.mail-entry, .mail-side')].map((element) => element.getBoundingClientRect().bottom)
        return { scrolls, belowView: main.bottom - view.getBoundingClientRect().bottom, belowLast: main.bottom - Math.max(...last) }
      })
      const label = `${viewport.width}x${viewport.height} ${JSON.stringify(gaps)}`
      assert.equal(gaps.scrolls, true, label)
      assert.ok(gaps.belowView <= 1, label)
      assert.ok(gaps.belowLast >= 16, label)
    }
  })

  check('the whole explanation can be read before agreeing, even in the smallest window', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }]) {
      await page.setViewportSize(viewport)
      await openMail('应用4_邮件汇报_3隐私过滤')
      const text = page.locator('.mail-start p').first()
      assert.match(await text.textContent(), /发件人和收件时间不会发送。.*可以随时关闭并删除本机的汇报。$/)
      assert.equal(await text.evaluate((element) => element.scrollHeight <= element.clientHeight + 1 && element.scrollWidth <= element.clientWidth + 1), true)
      const agree = page.getByRole('button', { name: '同意并开始' })
      await agree.scrollIntoViewIfNeeded()
      const box = await agree.boundingBox()
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, JSON.stringify(box))
    }
  })

  check('what connecting a mailbox costs can be read together with the button, even in the smallest window', async (page) => {
    const readBoth = async (text) => {
      const charge = page.getByText(text)
      const connect = page.getByRole('button', { name: '连接', exact: true })
      await connect.scrollIntoViewIfNeeded()
      assert.equal(await charge.evaluate((element) => element.scrollHeight <= element.clientHeight + 1 && element.scrollWidth <= element.clientWidth + 1), true)
      const { height } = page.viewportSize()
      const [above, below] = [await charge.boundingBox(), await connect.boundingBox()]
      assert.ok(above.y >= 0 && above.y + above.height <= below.y && below.y + below.height <= height, JSON.stringify({ above, below, height }))
    }
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }]) {
      await page.setViewportSize(viewport)
      await openMail('应用4_邮件汇报_2获取授权码')
      await readBoth('连接后将整理最近 24 小时的邮件，按实际用量扣费。断开后重新连接，会重新整理并再次扣费。')
      // 填错了、报着错，这句也还在。
      await page.getByRole('button', { name: '连接', exact: true }).click()
      await page.getByRole('alert').first().waitFor()
      await readBoth('连接后将整理最近 24 小时的邮件，按实际用量扣费。断开后重新连接，会重新整理并再次扣费。')
    }
    // 断开以后从设置里连回来，看到的是同一句。
    await openMail('应用4_邮件汇报_8设置')
    await page.getByRole('button', { name: '断开', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: '断开', exact: true }).click()
    await page.getByText('已断开 QQ 邮箱，授权码和本地邮件已删除').waitFor()
    await page.locator('.mail-add').getByRole('button', { name: 'QQ 邮箱' }).click()
    await readBoth('断开后重新连接，会重新整理并再次扣费。')
    await openMail('应用4_邮件汇报_7连接失败')
    await page.getByRole('button', { name: '重新连接' }).click()
    await readBoth('重新连接后，只整理尚未整理的邮件，按实际用量扣费。')
  })

  check('the customer connects a mailbox, agrees and gets the first report', async (page) => {
    await openMail('应用4_邮件汇报_1未连接')
    await page.getByRole('button', { name: 'QQ 邮箱' }).click()
    const code = page.getByPlaceholder('16 位授权码')
    await page.getByLabel('邮箱地址').fill('12345@qq.com')
    await code.fill('Passw0rd!')
    await code.press('Enter')
    assert.match(await page.getByRole('alert').textContent(), /这可能是登录密码/)
    assert.equal(await code.getAttribute('type'), 'password')
    await code.fill('abcdefghijklmnop')
    await code.press('Enter')
    await page.getByRole('button', { name: '同意并开始' }).click()
    await page.getByRole('heading', { name: '23 封新邮件，3 封待回复' }).waitFor()
  })

  check('releasing a private kind of mail is asked first, and Escape keeps it filtered', async (page) => {
    await openMail('应用4_邮件汇报_8设置')
    const bank = page.getByRole('switch', { name: '过滤银行与支付' })
    await bank.click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await bank.getAttribute('aria-checked'), 'true')
    await bank.click()
    await dialog.getByRole('button', { name: '停止过滤' }).click()
    assert.equal(await bank.getAttribute('aria-checked'), 'false')
  })

  check('a draft with an open blank is not copied until the customer fills it', async (page) => {
    await openMail('应用4_邮件汇报_5查看原文与回复')
    await page.getByRole('button', { name: '接受并报价' }).click()
    const price = page.getByLabel('填写价格')
    await price.waitFor()
    await page.getByRole('button', { name: '复制并打开邮箱' }).click()
    assert.equal(await price.evaluate((element) => element === document.activeElement), true)
    await price.fill('58')
    await page.getByLabel('填写日期').fill('1 月 20 日')
    await page.getByRole('button', { name: '复制并打开邮箱' }).click()
    await page.getByText('已复制，并打开 QQ 邮箱').waitFor()
  })

  check('Escape closes the opened mail, and a finished mail can be taken back', async (page) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    const entry = page.getByRole('button', { name: /申请将周六课程改到下午/ })
    await entry.click()
    await page.getByRole('region', { name: '周六亲子课时间调整' }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('region', { name: '其他邮件' }).waitFor()
    await page.getByRole('button', { name: /下季度房租/ }).click()
    await page.getByRole('button', { name: '标为已处理' }).click()
    await page.getByRole('button', { name: /下季度房租.*已处理/ }).waitFor()
    await page.getByRole('button', { name: '撤销' }).click()
    await page.getByRole('button', { name: /下季度房租.*还有 7 天/ }).waitFor()
  })

  check('a foreign mail is translated on request only', async (page) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    await page.getByRole('button', { name: /杂志申请刊登茶碗照片/ }).click()
    await page.getByRole('button', { name: '翻译为中文' }).click()
    await page.getByText('由 AI 翻译，请以原文为准').waitFor()
    await page.getByRole('radio', { name: '原文' }).click()
    await page.getByText('two pages, with your name').waitFor()
  })

  check('Escape closes a mail opened from the others, and keeps what was typed for it', async (page) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    await page.getByRole('button', { name: /器材市集/ }).click()
    await page.getByRole('region', { name: '拉坯机年末最后三天' }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('region', { name: '其他邮件' }).waitFor()

    const entry = page.getByRole('button', { name: /订购 40 只茶杯/ })
    await entry.click()
    await page.getByRole('button', { name: '接受并报价' }).click()
    await page.getByLabel('填写价格').fill('58')
    await page.getByRole('textbox', { name: '回复草稿，可编辑' }).locator('span').last().click()
    await page.keyboard.press('End')
    await page.keyboard.type('谢谢')
    await page.getByLabel('自定义回复要求').fill('再客气一点')
    await page.getByRole('button', { name: /申请将周六课程改到下午/ }).click()
    await page.getByRole('region', { name: '周六亲子课时间调整' }).waitFor()
    await entry.click()
    assert.equal(await page.getByLabel('填写价格').inputValue(), '58')
    assert.match(await page.getByRole('textbox', { name: '回复草稿，可编辑' }).textContent(), /谢谢/)
    assert.equal(await page.getByLabel('自定义回复要求').inputValue(), '再客气一点')
  })

  function checkReader(name, run, options = {}) {
    check(name, async (shared) => {
      await openMail('应用4_邮件汇报_4今日汇报')
      const page = await shared.context().browser().newPage({ viewport: { width: 1440, height: 900 } })
      try {
        await page.addInitScript(installFakeHost, options)
        await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
        const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' })
        const entry = button(options.dueMail === 'messages' ? /^邮件汇报/ : '邮件汇报')
        const calls = (method) => page.evaluate((key) => window.mailCalls.filter((name) => name === key).length, method)
        await entry.click()
        await run(page, button, calls)
      } finally {
        await page.close()
      }
    })
  }

  async function answerUnsaved(page, label, discard = false) {
    const question = page.getByRole('dialog', { name: '有没保存的内容' })
    await question.getByText(label + '还没保存').waitFor()
    // 防连点的确认按钮画出来半秒后才接受点击。
    if (discard) await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600)))))
    await question.getByRole('button', { name: discard ? '不保存' : '继续编辑' }).click()
    await question.waitFor({ state: 'detached' })
  }

  async function expectMailDraftFlag(page, dirty) {
    const reports = await page.evaluate(() => window.mailDraftReports)
    // 关窗通道只能看到有没有改动，看不到回复、填空、关键词或邮箱。
    for (const report of reports) assert.deepEqual(report, { boardCount: 0, ...('mailDraft' in report ? { mailDraft: Boolean(report.mailDraft) } : {}) })
    assert.equal(reports.at(-1)?.mailDraft ?? false, dirty)
  }

  checkReader('mail keeps an unopened reminder after leaving and accepts a receipt without the original report', async (page, button) => {
    await page.setViewportSize({ width: 960, height: 560 })
    const toast = page.locator('.xm-toast').filter({ hasText: '续费确认' })
    // StrictMode 会重挂页面，核对每次导航之后的实际状态和全部回执。
    async function expectView(viewingMail, receipts) {
      const calls = await page.evaluate(() => window.mailViews)
      assert.deepEqual(calls.filter((input) => 'viewingMail' in input).at(-1), { viewingMail })
      assert.deepEqual(calls.filter((input) => !('viewingMail' in input)), receipts)
    }
    const seen = [{ seenReminderId: 'old-mail' }]
    await toast.getByText(/原汇报已清理/).waitFor()
    await expectView(true, [])
    await button('首页').first().click()
    await toast.waitFor({ state: 'detached' })
    await expectView(false, [])
    await button('邮件汇报').click()
    await toast.waitFor()
    await expectView(true, [])
    await toast.getByRole('button', { name: '知道了' }).click()
    await toast.waitFor({ state: 'detached' })
    await expectView(true, seen)
    await button('首页').first().click()
    await expectView(false, seen)
    await button('邮件汇报').click()
    await page.locator('.mail-report').waitFor()
    assert.equal(await toast.count(), 0)
    await expectView(true, seen)
  }, { dueMail: true })

  checkReader('mail reopens the selected reminder from messages after its toast expires and only confirms that one', async (page, button) => {
    const toast = page.locator('.xm-toast')
    await toast.getByText(/续费确认/).waitFor()
    await toast.getByText(/确认参会/).waitFor()
    await button('首页').first().click()
    await button('消息，2 条未读').click()
    await button('查看全部消息').click()
    const center = page.locator('.message-center')
    assert.equal(await center.getByText(/续费确认|确认参会/).count(), 0)
    await center.getByText('有一封邮件的截止日期是 1 月 2 日').click()
    await page.locator('.mail-report').waitFor()
    await toast.waitFor()
    assert.match(await toast.textContent(), /续费确认.*原汇报已清理/)
    await toast.getByRole('button', { name: '知道了' }).click()
    await toast.getByText(/确认参会/).waitFor()
    await button('首页').first().click()
    await button(/^邮件汇报/).click()
    await toast.getByText(/确认参会/).waitFor()
    assert.deepEqual(await page.evaluate(() => window.mailViews.filter((input) => input.seenReminderId)), [{ seenReminderId: 'old-mail' }])
  }, { dueMail: 'messages' })

  checkReader('mail protects edited replies and filled blanks before leaving, but not untouched or restored drafts', async (page, button, calls) => {
    await button(/订购 40 只茶杯/).click()
    await button('接受并报价').click()
    await page.evaluate(() => window.finishDraft(true))
    const price = page.getByLabel('填写价格')
    await price.waitFor()
    await expectMailDraftFlag(page, false)
    await price.fill('58')
    await expectMailDraftFlag(page, true)
    for (const leave of [
      () => button(/申请将周六课程改到下午/).click(),
      () => button('汇报设置').click(),
      () => button('立即更新').click(),
      () => button('标为已回复').click(),
      () => page.locator('.mail-panel').getByRole('button', { name: '关闭' }).click(),
      () => button('首页').first().click(),
      async () => {
        await button(/的账号$/).click()
        await page.getByRole('menuitem', { name: '退出登录' }).click()
      },
      async () => {
        await button(/的账号$/).click()
        await page.getByTitle('切换账号').click()
      },
      () => button('重启更新到 1.0.1').click(),
    ]) {
      await leave()
      await answerUnsaved(page, '邮件回复草稿')
      assert.equal(await price.inputValue(), '58')
    }
    assert.equal(await calls('changeMail'), 0)
    assert.equal(await calls('runNow'), 0)
    assert.equal(await page.evaluate(() => Boolean(window.updateInstalled)), false)
    await price.fill('')
    await expectMailDraftFlag(page, false)
    await button('汇报设置').click()
    await page.getByLabel('添加关键词').waitFor()
    await page.locator('.xm-column').getByRole('button', { name: /24/ }).first().click()
    await button(/订购 40 只茶杯/).click()
    await button('婉拒').click()
    await page.evaluate(() => window.finishDraft(true))
    const editor = page.getByRole('textbox', { name: '回复草稿，可编辑' })
    const original = await editor.textContent()
    await editor.fill('手改后的回复')
    await expectMailDraftFlag(page, true)
    await editor.press('Escape')
    await answerUnsaved(page, '邮件回复草稿')
    assert.equal(await editor.textContent(), '手改后的回复')
    await editor.fill(original)
    await expectMailDraftFlag(page, false)
    await editor.press('Escape')
    await editor.waitFor({ state: 'detached' })
    assert.equal(await calls('draftReply'), 2)
  }, { updateReady: true })

  async function editBeforeMailUpdate(page, label) {
    await page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' }).click()
    await answerUnsaved(page, label)
    const editor = page.getByRole('dialog', { name: label })
    assert.equal(await editor.count(), 1)
    assert.equal(await editor.evaluate((node) => !!node.closest('.xm-dialog-nested') && node.contains(document.activeElement)), true)
    assert.equal(await page.locator('main.xm-main').evaluate((main) => main.inert), true)
    return editor
  }

  checkReader('a required update lets mail replies keep separate edits and copy filled blanks without opening webmail', async (page, button, calls) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(() => {
      window.savedReplies = { chen: [{ optionId: 'accept' }, { instruction: '周四联系' }, { optionId: 'decline' }] }
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copiedReply = text } } })
    })
    await button(/订购 40 只茶杯/).click()
    await button(/周四联系/).click()
    const text = page.getByRole('textbox', { name: '回复草稿，可编辑' })
    await text.fill('周四给您回复')
    await button('接受并报价').click()
    await page.getByLabel('填写价格').fill('58')
    // 正在读的这一稿没有改过，更新层仍要找得到前两份。
    await button('婉拒').click()
    await page.evaluate(() => window.requireMailUpdate(true))
    const editor = await editBeforeMailUpdate(page, '邮件回复草稿')
    assert.equal(await editor.getByRole('button', { name: /生成|打开邮箱|标为|发送|婉拒/ }).count(), 0)
    await editor.getByRole('button', { name: '接受并报价' }).click()
    const price = editor.getByLabel('填写价格')
    assert.equal(await price.inputValue(), '58')
    await price.fill('68')
    await editor.getByLabel('填写日期').fill('周六')
    await editor.getByRole('button', { name: '复制草稿' }).click()
    assert.match(await page.evaluate(() => window.copiedReply), /单价 68 元，预计 周六 前送达/)
    await editor.getByRole('button', { name: /周四联系/ }).click()
    const draft = editor.getByRole('textbox', { name: '回复草稿，可编辑' })
    assert.equal(await draft.textContent(), '周四给您回复')
    await draft.fill('周五给您回复')
    await draft.press('Escape')
    await editor.waitFor({ state: 'detached' })
    await editBeforeMailUpdate(page, '邮件回复草稿')
    await editor.getByRole('button', { name: /周四联系/ }).click()
    assert.equal(await draft.textContent(), '周五给您回复')
    await editor.getByRole('button', { name: '返回更新' }).click()
    await page.evaluate(() => window.requireMailUpdate(false))
    await button('接受并报价').click()
    assert.equal(await page.getByLabel('填写价格').inputValue(), '68')
    assert.equal(await page.getByLabel('填写日期').inputValue(), '周六')
    await button(/周四联系/).click()
    assert.equal(await text.textContent(), '周五给您回复')
    await expectMailDraftFlag(page, true)
    assert.equal(await calls('draftReply'), 0)
    assert.equal(await calls('openWebmail'), 0)
    assert.equal(await page.evaluate(() => Boolean(window.updateInstalled)), false)
  }, { updateReady: true })

  for (const duplicate of [false, true]) {
    checkReader(`a required update accepts a ${duplicate ? 'duplicate' : 'space-normalized'} mail keyword only once`, async (page, button) => {
      await button('汇报设置').click()
      const keyword = page.getByLabel('添加关键词')
      if (duplicate) {
        await keyword.fill('Project A')
        await keyword.press('Enter')
        await button('移除“Project A”').waitFor()
      }
      await keyword.fill(duplicate ? 'project a' : 'Project   A')
      await page.evaluate(() => window.requireMailUpdate(true))
      const editor = await editBeforeMailUpdate(page, '邮件过滤关键词')
      await editor.getByRole('button', { name: '添加' }).click()
      await page.waitForFunction(() => !document.querySelector('[role="dialog"][aria-label="邮件过滤关键词"]')
        || !!document.querySelector('[aria-label="邮件过滤关键词"] [role="alert"]'))
      assert.equal(await editor.count(), 0)
      await expectMailDraftFlag(page, false)
      await page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' }).click()
      await page.waitForFunction(() => window.updateInstalled)
      await page.evaluate(() => window.requireMailUpdate(false))
      await button('移除“Project A”').waitFor()
      assert.equal(await page.locator('.mail-keyword').count(), 1)
      assert.equal(await keyword.inputValue(), '')
    }, { updateReady: true })
  }

  checkReader('a required update keeps an unsaved mail keyword editable after a failed save', async (page, button, calls) => {
    await button('汇报设置').click()
    await page.getByLabel('添加关键词').fill('合同')
    await page.evaluate(() => { window.failKeywordSave = true; window.requireMailUpdate(true) })
    const editor = await editBeforeMailUpdate(page, '邮件过滤关键词')
    const keyword = editor.getByLabel('添加关键词')
    assert.equal(await keyword.inputValue(), '合同')
    assert.equal(await editor.getByRole('switch').count(), 0)
    await keyword.fill('')
    await expectMailDraftFlag(page, false)
    await keyword.fill('合同续签')
    await keyword.press('Enter')
    await editor.getByRole('alert').waitFor()
    assert.equal(await keyword.inputValue(), '合同续签')
    await expectMailDraftFlag(page, true)
    await editor.getByRole('button', { name: '返回更新' }).click()
    await editBeforeMailUpdate(page, '邮件过滤关键词')
    assert.equal(await keyword.inputValue(), '合同续签')
    await page.evaluate(() => { window.failKeywordSave = false })
    await editor.getByRole('button', { name: '添加' }).click()
    await editor.waitFor({ state: 'detached' })
    await expectMailDraftFlag(page, false)
    await page.evaluate(() => window.requireMailUpdate(false))
    await button('移除“合同续签”').waitFor()
    assert.equal(await page.getByLabel('添加关键词').inputValue(), '')
    assert.equal(await calls('updateSettings'), 2)
    assert.equal(await page.evaluate(() => Boolean(window.updateInstalled)), false)
  }, { updateReady: true })

  checkReader('mail asks before losing an unadded keyword on internal and host navigation', async (page, button, calls) => {
    await button('汇报设置').click()
    const keyword = page.getByLabel('添加关键词')
    await keyword.fill('合同')
    await expectMailDraftFlag(page, true)
    await button('汇报设置').click()
    assert.equal(await page.getByRole('dialog').count(), 0)
    for (const leave of [
      () => page.locator('.mail-add').getByRole('button', { name: 'iCloud' }).click(),
      () => page.locator('.xm-column').getByRole('button', { name: /24/ }).first().click(),
      () => button('首页').first().click(),
    ]) {
      await leave()
      await answerUnsaved(page, '邮件过滤关键词')
      assert.equal(await keyword.inputValue(), '合同')
    }
    assert.equal(await calls('updateSettings'), 0)
    await keyword.press('Enter')
    await button('移除“合同”').waitFor()
    await expectMailDraftFlag(page, false)
    await button('首页').first().click()
    await keyword.waitFor({ state: 'detached' })
    assert.equal(await calls('updateSettings'), 1)
    await button('邮件汇报').click()
    await keyword.fill('不添加')
    await page.locator('.mail-add').getByRole('button', { name: 'iCloud' }).click()
    await answerUnsaved(page, '邮件过滤关键词', true)
    await page.getByLabel('邮箱地址').waitFor()
    await expectMailDraftFlag(page, false)
    assert.equal(await calls('updateSettings'), 1)
  })

  checkReader('an expired login keeps an unadded mail keyword through a failed refresh only for its owner', async (page, button, calls) => {
    await button('汇报设置').click()
    const keyword = page.getByLabel('添加关键词')
    const word = '  还没添加的词  '
    await keyword.fill(word)
    await page.evaluate(() => window.expireLogin())
    const login = page.getByRole('dialog', { name: '重新登录' })
    await login.waitFor()
    await expectMailDraftFlag(page, true)
    assert.equal(await keyword.isVisible(), false)
    await login.getByRole('button', { name: '切换账号' }).click()
    const confirm = page.getByRole('dialog', { name: '切换账号' })
    assert.match(await confirm.innerText(), /邮件过滤关键词/)
    assert.doesNotMatch(await confirm.innerText(), /还没添加的词/)
    await confirm.getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => { window.loseNextMailRead(); window.signInAs(7, 3) })
    await button('重新读取').waitFor()
    await expectMailDraftFlag(page, true)
    await button('重新读取').click()
    assert.equal(await keyword.inputValue(), word)
    await page.evaluate(() => window.signInAs(8, 4))
    await keyword.waitFor({ state: 'detached' })
    await expectMailDraftFlag(page, false)
    await button('邮件汇报').click()
    await button('汇报设置').click()
    assert.equal(await keyword.inputValue(), '')
    assert.equal(await calls('updateSettings'), 0)
  })

  for (const reset of [false, true]) {
    checkReader(`a required update can edit an expired mail keyword ${reset ? 'during password recovery' : 'before leaving relogin'}`, async (page, button, calls) => {
      await button('汇报设置').click()
      await page.getByLabel('添加关键词').fill('  合同  ')
      await page.evaluate(() => window.expireLogin())
      const relogin = page.getByRole('dialog', { name: '重新登录' })
      await relogin.waitFor()
      if (reset) {
        await relogin.getByRole('button', { name: '忘记密码' }).click()
        await page.getByRole('dialog', { name: '继续登录' }).getByRole('button', { name: '继续' }).click()
        await page.getByRole('heading', { name: '找回密码' }).waitFor()
      }
      await page.evaluate(() => window.requireMailUpdate(true))
      const restart = page.getByRole('dialog', { name: '需要更新' }).getByRole('button', { name: '重启更新' })
      for (const expected of ['  合同  ', '续签']) {
        await restart.click()
        assert.equal(await page.getByRole('dialog', { name: '有没保存的内容' }).isVisible(), true)
        await answerUnsaved(page, '邮件过滤关键词')
        const editor = page.getByRole('dialog', { name: '邮件过滤关键词' })
        assert.equal(await editor.isVisible(), true)
        const input = editor.getByLabel('添加关键词')
        assert.equal(await input.inputValue(), expected)
        assert.equal(await input.evaluate((node) => !!node.closest('.xm-dialog-nested') && node === document.activeElement), true)
        await input.fill('')
        await input.fill('续签')
        await input.press('Enter')
        await editor.getByRole('button', { name: '返回更新' }).click()
        await expectMailDraftFlag(page, true)
      }
      await page.evaluate(() => window.requireMailUpdate(false))
      await page.evaluate(() => window.signInAs(7, 3))
      assert.equal(await page.getByLabel('添加关键词').inputValue(), '续签')
      assert.equal(await calls('updateSettings'), 0)
      assert.equal(await page.evaluate(() => Boolean(window.updateInstalled)), false)
    }, { updateReady: true })
  }

  checkReader('a required update drops the expired mail keyword editor when the account changes', async (page, button, calls) => {
    await button('汇报设置').click()
    const input = page.getByLabel('添加关键词')
    await input.fill('原账号未添加的词')
    await page.evaluate(() => window.expireLogin())
    await page.getByRole('dialog', { name: '重新登录' }).waitFor()
    await page.evaluate(() => window.requireMailUpdate(true))
    const editor = await editBeforeMailUpdate(page, '邮件过滤关键词')
    await input.fill('原账号改过的词')
    await page.evaluate(() => window.signInAs(8, 3))
    await editor.waitFor({ state: 'detached' })
    await expectMailDraftFlag(page, false)
    await page.evaluate(() => window.requireMailUpdate(false))
    await button('邮件汇报').click()
    await button('汇报设置').click()
    assert.equal(await input.inputValue(), '')
    assert.equal(await calls('updateSettings'), 0)
    assert.equal(await page.evaluate(() => Boolean(window.updateInstalled)), false)
  }, { updateReady: true })

  checkReader('an expired login asks once about an edited mail reply before two-factor verification', async (page, button, calls) => {
    await button(/订购 40 只茶杯/).click()
    await button('接受并报价').click()
    await page.evaluate(() => window.finishDraft(true))
    const price = page.getByLabel('填写价格')
    await price.fill('5827')
    await page.evaluate(() => {
      window.xingmangUi.account.reauthenticate = async () => ({ ok: true, data: { status: 'two-factor-required' } })
      window.expireLogin()
    })
    const login = page.getByRole('dialog', { name: '重新登录' })
    await login.getByRole('textbox', { name: '密码' }).fill('fixture')
    await login.getByRole('button', { name: '登录', exact: true }).click()
    const confirm = page.getByRole('dialog', { name: '继续登录' })
    const code = page.getByRole('heading', { name: '两步验证' })
    await confirm.or(code).waitFor()
    assert.equal(await code.isVisible(), false)
    assert.match(await confirm.innerText(), /邮件汇报|邮件回复草稿/)
    assert.doesNotMatch(await confirm.innerText(), /5827/)
    await confirm.getByRole('button', { name: '继续' }).click()
    await code.waitFor()
    await page.evaluate(() => window.signInAs(7, 3))
    assert.equal(await price.inputValue(), '5827')
    assert.equal(await calls('draftReply'), 1)
  })

  checkReader('mail allows reading a finished draft but blocks a second request until success or failure', async (page, button, calls) => {
    await button(/订购 40 只茶杯/).click()
    const ready = button('接受并报价')
    const later = button('接受，延后交付')
    const instruction = page.getByLabel('自定义回复要求')
    const generate = button('生成草稿')
    await ready.click()
    await page.evaluate(() => window.finishDraft(true))
    await page.getByLabel('填写价格').fill('58')
    await instruction.fill('语气客气一点')
    await later.click()
    await page.getByText('生成中', { exact: true }).waitFor()
    // 同时拦住直接提交表单和选另一种写法。已经写好的仍能打开和编辑。
    await page.locator('.mail-instruction').evaluate((form) => form.requestSubmit())
    await button('婉拒').evaluate((chip) => chip.click())
    assert.equal(await calls('draftReply'), 2)
    assert.equal(await button('婉拒').isDisabled(), true)
    assert.equal(await instruction.isDisabled(), true)
    assert.equal(await generate.isDisabled(), true)
    await ready.click()
    assert.equal(await page.getByLabel('填写价格').inputValue(), '58')
    assert.equal(await generate.isDisabled(), true)
    await page.evaluate(() => window.finishDraft(true))
    await page.locator('.mail-instruction input:enabled').waitFor()
    assert.equal(await page.getByLabel('填写价格').inputValue(), '58')
    await later.click()
    await page.getByText(/您好，来信收到/).waitFor()
    assert.equal(await calls('draftReply'), 2)
    await generate.click()
    await page.evaluate(() => window.finishDraft(false))
    await page.getByText('草稿未生成').waitFor()
    assert.equal(await instruction.inputValue(), '语气客气一点')
    assert.equal(await generate.isEnabled(), true)
    assert.equal(await button('婉拒').isEnabled(), true)
    assert.equal(await calls('draftReply'), 3)
  })

  checkReader('mail keeps a custom draft readable and reports the failure of another draft after leaving', async (page, button, calls) => {
    await button(/订购 40 只茶杯/).click()
    await page.getByLabel('自定义回复要求').fill('谢谢来信')
    await button('生成草稿').click()
    await page.evaluate(() => window.finishDraft(true))
    await page.getByText(/您好，来信收到/).waitFor()
    await button('婉拒').click()
    await button('查看草稿').click()
    await button('首页').first().click()
    await page.locator('.mail-panel').waitFor({ state: 'detached' })
    await button('邮件汇报').click()
    await page.getByText(/您好，来信收到/).waitFor()
    assert.equal(await button('接受并报价').isDisabled(), true)
    await page.evaluate(() => window.finishDraft(false))
    await page.locator('.mail-instruction input:enabled').waitFor()
    assert.equal(await page.getByText('草稿未生成').isVisible(), true)
    assert.equal(await page.getByText(/您好，来信收到/).isVisible(), true)
    assert.equal(await calls('draftReply'), 2)
  })

  checkReader('mail discards edits to a custom draft while a different instruction is pending across pages', async (page, button, calls) => {
    await button(/订购 40 只茶杯/).click()
    const instruction = page.getByLabel('自定义回复要求')
    const editor = page.getByRole('textbox', { name: '回复草稿，可编辑' })
    await instruction.fill('周四联系')
    await button('生成草稿').click()
    await page.evaluate(() => window.finishDraft(true))
    const original = await editor.textContent()
    assert.match(original, /您好，来信收到/)
    await editor.fill('这是我改过的第一稿。')
    assert.equal(await editor.textContent(), '这是我改过的第一稿。')
    await instruction.fill('周五联系')
    await button('生成草稿').click()
    await page.getByText('生成中', { exact: true }).waitFor()
    await button('首页').first().click()
    await answerUnsaved(page, '邮件回复草稿', true)
    await page.locator('.mail-panel').waitFor({ state: 'detached' })
    await button('邮件汇报').click()
    await page.locator('.mail-instruction input:disabled').waitFor()
    const first = button(/周四联系/)
    assert.equal(await first.count(), 1)
    await first.click()
    assert.equal(await editor.textContent(), original)
    await expectMailDraftFlag(page, false)
    assert.equal(await instruction.inputValue(), '周五联系')
    assert.equal(await button('生成草稿').isDisabled(), true)
    await page.locator('.mail-instruction').evaluate((form) => form.requestSubmit())
    await page.evaluate(() => window.finishDraft(true))
    await page.locator('.mail-instruction input:enabled').waitFor()
    assert.equal(await editor.textContent(), original)
    await button('查看草稿').click()
    assert.match(await editor.textContent(), /来信收到/)
    await first.click()
    assert.equal(await editor.textContent(), original)
    assert.equal(await calls('draftReply'), 2)
  })

  checkReader('mail reopens saved replies in a fresh reader and ties a lost result to its own option', async (page, button, calls) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(() => { window.savedReplies = { chen: [{ optionId: 'accept' }, { instruction: '周四联系' }, { instruction: '长'.repeat(200) }] } })
    await button(/订购 40 只茶杯/).click()
    await page.getByText(/计划为 12 间客房/).waitFor()
    await button('婉拒').click()
    await page.getByText('生成中', { exact: true }).waitFor()
    assert.equal(await button('接受并报价').isEnabled(), true)
    assert.equal(await button('接受，延后交付').isDisabled(), true)
    await button('接受并报价').click()
    await page.getByLabel('填写价格').fill('58')
    assert.equal(await page.getByLabel('填写价格').inputValue(), '58')
    await button(/周四联系/).click()
    await page.getByText(/您好，来信收到/).waitFor()
    await page.evaluate(() => window.finishDraft('lost'))
    await page.locator('.mail-reader-foot [role="alert"]').waitFor()
    await button('首页').first().click()
    await answerUnsaved(page, '邮件回复草稿', true)
    await page.locator('.mail-panel').waitFor({ state: 'detached' })
    await button('邮件汇报').click()
    await page.getByText(/计划为 12 间客房/).waitFor()
    assert.equal(await page.locator('.mail-reader-foot').evaluate(async (foot) => {
      const warning = foot.querySelector('[role="alert"]')
      await Promise.all(warning.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
      return foot.scrollWidth <= foot.clientWidth && warning.getBoundingClientRect().bottom <= foot.getBoundingClientRect().bottom
    }), true)
    await button('接受并报价').click()
    assert.equal(await page.getByLabel('填写价格').inputValue(), '')
    await expectMailDraftFlag(page, false)
    const warning = await page.locator('.mail-reader-foot [role="alert"]').textContent()
    assert.match(warning, /婉拒.*可能已扣费/)
    assert.doesNotMatch(warning, /再次点击/)
    assert.equal(await calls('draftReply'), 1)
  })

  checkReader('mail clears discarded edits before restart and restores the still visible draft', async (page, button) => {
    await button(/订购 40 只茶杯/).click()
    await button('接受并报价').click()
    await page.evaluate(() => window.finishDraft(true))
    const editor = page.getByRole('textbox', { name: '回复草稿，可编辑' })
    const original = await editor.textContent()
    const price = page.getByLabel('填写价格')
    await price.fill('58')
    await editor.locator('span').last().click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('谢谢')
    assert.match(await editor.textContent(), /谢谢$/)
    assert.equal(await price.inputValue(), '58')
    await expectMailDraftFlag(page, true)
    await button('重启更新到 1.0.1').click()
    await answerUnsaved(page, '邮件回复草稿', true)
    await page.waitForFunction(() => window.updateInstalled)
    assert.deepEqual(await page.evaluate(() => window.mailDraftAtInstall), [false])
    assert.equal(await page.getByRole('dialog', { name: '有没保存的内容' }).count(), 0)
    await expectMailDraftFlag(page, false)
    assert.equal(await editor.textContent(), original)
    assert.equal(await price.inputValue(), '')
    await button(/申请将周六课程改到下午/).click()
    await page.getByRole('region', { name: '周六亲子课时间调整' }).waitFor()
  }, { updateReady: true })

  checkReader('mail clears a discarded keyword before restarting without adding it', async (page, button, calls) => {
    await button('汇报设置').click()
    const keyword = page.getByLabel('添加关键词')
    await keyword.fill('未添加的词')
    await expectMailDraftFlag(page, true)
    await button('重启更新到 1.0.1').click()
    await answerUnsaved(page, '邮件过滤关键词', true)
    await page.waitForFunction(() => window.updateInstalled)
    assert.deepEqual(await page.evaluate(() => window.mailDraftAtInstall), [false])
    assert.equal(await keyword.inputValue(), '')
    assert.equal(await calls('updateSettings'), 0)
  }, { updateReady: true })

  checkReader('mail keeps edits after failed or late clipboard writes', async (page, button, calls) => {
    await page.evaluate(() => {
      window.savedReplies = { chen: [{ optionId: 'accept' }] }
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: () => new Promise((resolve, reject) => { window.finishCopy = ok => ok ? resolve() : reject(new Error('busy')) }),
      } })
    })
    await button(/订购 40 只茶杯/).click()
    await button('接受并报价').click()
    const price = page.getByLabel('填写价格')
    await price.fill('58')
    await page.getByLabel('填写日期').fill('周六')
    await button('复制并打开邮箱').click()
    await page.evaluate(() => window.finishCopy(false))
    await page.getByText('复制失败，请手动选择文字复制').waitFor()
    await expectMailDraftFlag(page, true)
    assert.equal(await calls('openWebmail'), 0)
    await button('复制并打开邮箱').click()
    await price.fill('68')
    await page.evaluate(() => window.finishCopy(true))
    await page.getByText('已复制，并打开 QQ 邮箱').waitFor()
    await expectMailDraftFlag(page, true)
    await button('首页').first().click()
    await answerUnsaved(page, '邮件回复草稿')
    assert.equal(await price.inputValue(), '68')
  })

  async function copyMailQuote(page, button) {
    await page.evaluate(() => {
      window.savedReplies = { chen: [{ optionId: 'accept' }] }
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copiedReply = text } } })
    })
    await button(/订购 40 只茶杯/).click()
    await button('接受并报价').click()
    await page.getByLabel('填写价格').fill('58')
    await page.getByLabel('填写日期').fill('周六')
    const editor = page.getByRole('textbox', { name: '回复草稿，可编辑' })
    await editor.locator('span').last().click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('谢谢')
    await expectMailDraftFlag(page, true)
    await button('复制并打开邮箱').click()
    await page.getByText('已复制，并打开 QQ 邮箱').waitFor()
    assert.match(await page.evaluate(() => window.copiedReply), /单价 58 元，预计 周六 前送达.*谢谢$/)
    assert.deepEqual(await page.evaluate(() => window.mailPages), [{ providerId: 'qq', page: 'inbox' }])
    return editor
  }

  checkReader('mail treats a copied reply with filled blanks as saved when marking it replied', async (page, button, calls) => {
    await copyMailQuote(page, button)
    await button('标为已回复').click()
    assert.equal(await page.getByRole('dialog', { name: '有没保存的内容' }).count(), 0)
    assert.equal(await calls('changeMail'), 1)
    await expectMailDraftFlag(page, false)
  })

  checkReader('mail restores a copied reply when discarding later edits to its text and blanks', async (page, button, calls) => {
    const editor = await copyMailQuote(page, button)
    const copiedText = await editor.textContent()
    await page.getByLabel('填写价格').fill('68')
    await page.getByLabel('填写日期').fill('周日')
    await editor.locator('span').last().click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('再联系')
    assert.match(await editor.textContent(), /再联系$/)
    await expectMailDraftFlag(page, true)
    await button(/申请将周六课程改到下午/).click()
    await answerUnsaved(page, '邮件回复草稿', true)
    await page.getByRole('region', { name: '周六亲子课时间调整' }).waitFor()
    await button(/订购 40 只茶杯/).click()
    assert.equal(await editor.textContent(), copiedText)
    assert.equal(await page.getByLabel('填写价格').inputValue(), '58')
    assert.equal(await page.getByLabel('填写日期').inputValue(), '周六')
    await expectMailDraftFlag(page, false)
    assert.equal(await calls('draftReply'), 0)
    assert.equal(await calls('openWebmail'), 1)
  })

  checkReader('mail shows a pending translation across pages and switches to the result without a second request', async (page, button, calls) => {
    await button(/杂志申请刊登茶碗照片/).click()
    await button('翻译为中文').click()
    await button('翻译中').waitFor()
    await button('首页').first().click()
    await page.locator('.mail-panel').waitFor({ state: 'detached' })
    await button('邮件汇报').click()
    await page.locator('.mail-translate').waitFor()
    assert.equal(await button('翻译中').isVisible(), true)
    assert.equal(await button('翻译中').isDisabled(), true)
    await page.evaluate(() => window.finishTranslation())
    await page.getByText('希望在三月刊刊登您的茶碗作品').waitFor()
    await page.getByRole('radio', { name: '原文' }).click()
    await page.getByText('two pages, with your name').waitFor()
    assert.equal(await calls('translateMail'), 1)
  })

  checkReader('mail unlocks translation after a lost reply and isolates late results across accounts', async (page, button, calls) => {
    const open = () => button(/杂志申请刊登茶碗照片/).click()
    await open()
    await button('翻译为中文').click()
    await page.evaluate(() => window.finishTranslation('lost'))
    await page.getByText(/未收到结果，可能已扣费/).waitFor()
    assert.equal(await calls('translateMail'), 1)
    await button('翻译为中文').click()
    await button('翻译中').waitFor()
    await page.evaluate(() => window.signInAs(8, 2))
    await page.locator('.mail-panel').waitFor({ state: 'detached' })
    await button('邮件汇报').click()
    await open()
    await button('翻译为中文').waitFor()
    await page.evaluate(() => window.finishTranslation())
    await page.getByText('two pages, with your name').waitFor()
    assert.equal(await button('翻译为中文').isEnabled(), true)
    assert.equal(await calls('translateMail'), 2)
  })

  check('a half-written reply survives a renewed sign-in on another page, but not another customer', async (shared) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    const page = await shared.context().browser().newPage({ viewport: { width: 1440, height: 900 } })
    try {
      await page.addInitScript(installFakeHost)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      const entry = page.getByRole('button', { name: '邮件汇报' })
      const instruction = page.getByLabel('自定义回复要求')
      const openReply = async () => {
        await entry.click()
        const mail = page.getByRole('button', { name: /订购 40 只茶杯/ })
        await mail.waitFor()
        // 上次停在这封信上的，回来还开着。
        if (await instruction.count() === 0) await mail.click()
        await instruction.waitFor()
      }
      const leave = async () => {
        await page.getByRole('button', { name: '首页' }).first().click()
        await instruction.waitFor({ state: 'detached' })
      }
      await openReply()
      await instruction.fill('再客气一点')
      await leave()
      await page.evaluate(() => { window.signInAs(7, 2) })
      await openReply()
      assert.equal(await instruction.inputValue(), '再客气一点')

      await leave()
      await page.evaluate(() => { window.signInAs(8, 3) })
      await openReply()
      assert.equal(await instruction.inputValue(), '')
      await leave()
      await page.evaluate(() => { window.signInAs(7, 4) })
      await openReply()
      assert.equal(await instruction.inputValue(), '')
    } finally {
      await page.close()
    }
  })

  check('mail card keeps a new warning over a late reply count and clears it on recovery', async (shared) => {
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.addInitScript(installFakeHost, { holdMailCard: true })
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
      await page.waitForFunction(() => !!window.updateMailCard)
      const card = page.getByRole('button', { name: /^打开邮件汇报/ })
      const warning = '邮件记录读取失败，自动整理已暂停，请检查本机存储后重试'
      await page.evaluate((text) => window.updateMailCard(text, 3), warning)
      const notice = card.locator('.app-card-notice.error')
      await notice.waitFor()
      assert.equal(await notice.evaluate((element) => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1), true)
      await page.evaluate(() => {
        window.releaseMailCard()
        return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })
      assert.equal(await card.getAttribute('aria-label'), `打开邮件汇报，${warning}`)
      await page.evaluate(() => window.updateMailCard(null, 2))
      await page.getByRole('button', { name: '打开邮件汇报，2 封待回复', exact: true }).waitFor()
      await page.evaluate(() => window.updateMailCard(null, 0))
      await page.getByRole('button', { name: '打开邮件汇报', exact: true }).waitFor()
    } finally {
      await page.close()
    }
  })

  check('mail waits in the sidebar and in the app center: a look asks for nothing, a refused mailbox says what to do, and it can be taken out', async (shared) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    const refusal = '授权码不正确，或邮箱未开启 IMAP/SMTP 服务。请按页面步骤开启服务，再粘贴新的授权码。'
    for (const viewport of [{ width: 960, height: 560 }, { width: 1440, height: 900 }]) {
      const page = await shared.context().browser().newPage({ viewport })
      try {
        await page.addInitScript(installFakeHost, { refusal })
        await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
        const inSidebar = (name) => page.locator('.xm-sidebar').getByRole('button', { name })
        // 从没连过邮箱的客户，点进左侧栏那一项看一眼就走：只问一次现状，别的都不做。
        const calls = async () => [...new Set(await page.evaluate(() => window.mailCalls))].sort()
        const intro = page.getByRole('heading', { name: '每天一份邮件汇报' })
        await inSidebar('邮件汇报').click()
        await intro.waitFor()
        await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
        await intro.waitFor({ state: 'detached' })
        assert.deepEqual(await calls(), ['getState', 'subscribe'])

        await inSidebar('应用中心').click()
        await page.getByRole('button', { name: '打开邮件汇报' }).click()
        await intro.waitFor()
        await page.getByRole('button', { name: 'QQ 邮箱' }).click()
        await page.getByLabel('邮箱地址').fill('12345@qq.com')
        await page.getByPlaceholder('16 位授权码').fill('abcdefghijklmnop')
        await page.getByRole('button', { name: '连接', exact: true }).click()
        const alert = page.getByRole('alert')
        await alert.waitFor()
        assert.equal(await alert.textContent(), refusal)
        await alert.scrollIntoViewIfNeeded()
        assert.equal(await alert.evaluate((element) => element.scrollHeight <= element.clientHeight + 1 && element.scrollWidth <= element.clientWidth + 1), true)

        await page.getByRole('button', { name: '返回应用中心' }).click()
        await page.getByRole('button', { name: '从侧边栏移除：邮件汇报' }).click()
        await inSidebar('邮件汇报').waitFor({ state: 'detached' })
        await page.getByRole('button', { name: '添加到侧边栏：邮件汇报' }).click()
        // 去找授权码再回来，还停在这一步；没连上的授权码不留着。
        await inSidebar('邮件汇报').click()
        const credential = page.getByPlaceholder('16 位授权码')
        await credential.waitFor()
        assert.equal(await credential.inputValue(), '')
        assert.deepEqual(await calls(), ['connectMailbox', 'getState', 'subscribe'])
      } finally {
        await page.close()
      }
    }
  })

  check('an address of another provider is stopped before anything is sent, and goes along to the right one without the code', async (shared) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    for (const viewport of [{ width: 1067, height: 622 }, { width: 1440, height: 900 }]) {
      const page = await shared.context().browser().newPage({ viewport })
      try {
        await page.addInitScript(installFakeHost, { refusal: '授权码不正确' })
        await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
        await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
        await page.locator('.mail-providers').getByRole('button', { name: 'Gmail' }).click()
        const inColumn = (name) => page.locator('.xm-column').getByRole('button', { name })
        const address = page.getByLabel('邮箱地址')
        const credential = page.locator('.mail-connect input[type=password]')
        const connect = page.getByRole('button', { name: '连接', exact: true })
        const alert = page.getByRole('alert')
        const connections = () => page.evaluate(() => window.mailConnections)

        for (const [typed, message] of [['abc@163.com', '这是 163 邮箱的地址，请在左侧选择 163 邮箱'], ['abc@126.com', '这是 126 邮箱的地址，请在左侧选择 163 邮箱'], ['abc@outlook.com', '暂不支持 Outlook 邮箱'], ['abc@sina.com', '暂不支持新浪邮箱'], ['abc@hotmail.co.uk', '暂不支持 Outlook 邮箱'], ['abc@163.com', '这是 163 邮箱的地址，请在左侧选择 163 邮箱']]) {
          await address.fill(typed)
          await credential.fill('abcdefghijklmnop')
          await connect.click()
          await alert.getByText(message, { exact: true }).waitFor()
          assert.deepEqual(await connections(), [])
        }

        // 换到对的那一家：地址不用重打，授权码清掉，光标直接在授权码格里。
        await inColumn('163 邮箱').click()
        await page.getByRole('heading', { name: '获取 163 邮箱授权码' }).waitFor()
        assert.equal(await address.inputValue(), 'abc@163.com')
        assert.equal(await credential.inputValue(), '')
        assert.equal(await credential.evaluate((element) => element === document.activeElement), true)
        assert.equal(await alert.count(), 0)
        // 不是它家的，不带过去。
        await inColumn('iCloud').click()
        await page.getByRole('heading', { name: '获取 iCloud App 专用密码' }).waitFor()
        assert.equal(await address.inputValue(), '')
        await inColumn('163 邮箱').click()
        await credential.fill('abcdefghijklmnop')
        await connect.click()
        await alert.getByText('授权码不正确', { exact: true }).waitFor()
        assert.deepEqual(await connections(), ['netease abc@163.com'])

        // 自己域名的谷歌邮箱确认后照样能连。
        await inColumn('Gmail').click()
        await address.fill('lin@company.example')
        await page.getByRole('button', { name: '是，由 Google 提供' }).click()
        await credential.fill('abcdefghijklmnop')
        await connect.click()
        await alert.waitFor()
        assert.deepEqual(await connections(), ['netease abc@163.com', 'gmail lin@company.example'])
      } finally {
        await page.close()
      }
    }
  })

  function checkGmail(name, run) {
    check(name, async (shared) => {
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await page.addInitScript(installFakeHost, { refusal: '授权码不正确', holdConnection: true })
        await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
        await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
        await page.locator('.mail-providers').getByRole('button', { name: 'Gmail' }).click()
        await run(page, page.getByLabel('邮箱地址'), page.getByPlaceholder('16 位应用专用密码'))
      } finally {
        await page.close()
      }
    })
  }

  checkGmail('mail setup flags Outlook on blur, clears the warning on edit and submits only the compact code', async (page, address, credential) => {
    for (const suffix of ['OUTLOOK.COM', 'hotmail.co.uk', 'live.com', 'msn.com']) {
      await address.fill(`lin@${suffix}`)
      await address.press('Tab')
      assert.equal(await address.getAttribute('aria-invalid'), 'true')
      assert.equal(await page.locator('#mail-address-note').textContent(), '暂不支持 Outlook 邮箱')
      assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
      await address.fill('lin@gmail.com')
      assert.equal(await address.getAttribute('aria-invalid'), 'false')
    }
    await credential.fill('abcd-efgh ijkl-\u3000mnop')
    await credential.press('Enter')
    await page.waitForFunction(() => typeof window.finishConnection === 'function')
    assert.equal(await page.evaluate(() => window.mailCodeNormalized), true)
    await page.evaluate(() => window.finishConnection(false))
  })

  checkGmail('mail guides switch fixed links by suffix and never forward an address to the browser', async (page, address) => {
    const links = page.locator('.mail-credential ol button')
    assert.equal(await links.count(), 2)
    await links.nth(0).click()
    await links.nth(1).click()
    await page.locator('.xm-column').getByRole('button', { name: '163 邮箱' }).click()
    assert.equal(await links.count(), 3)
    for (const suffix of ['126.com', 'YEAH.NET', '163.com']) {
      await address.fill(`lin@${suffix}`)
      assert.equal(await links.count(), 1)
      assert.equal(await links.first().textContent(), `前往 mail.${suffix.toLowerCase()}`)
      await links.first().click()
    }
    assert.deepEqual(await page.evaluate(() => window.mailPages), [
      { providerId: 'gmail', page: 'two-step' }, { providerId: 'gmail', page: 'credential' },
      { providerId: 'netease', page: 'credential-126' }, { providerId: 'netease', page: 'credential-yeah' },
      { providerId: 'netease', page: 'credential' },
    ])
  })

  checkGmail('mail setup handles invisible address characters and a long formatted paste without reading the clipboard', async (page, address, credential) => {
    await address.fill('lin\u200b@gmail.co\u200dm')
    await address.press('Tab')
    assert.equal(await address.inputValue(), 'lin@gmail.com')
    await credential.fill(`abcd${' '.repeat(140)}efgh-ijkl mnop`)
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.waitForFunction(() => typeof window.finishConnection === 'function')
    assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
    assert.equal(await page.evaluate(() => window.mailCodeNormalized), true)
    await page.evaluate(() => window.finishConnection(false))
  })

  async function beginConnection(page, address, credential) {
    await address.fill('lin@gmail.com')
    await credential.fill('abcdefghijklmnop')
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.waitForFunction(() => typeof window.finishConnection === 'function')
  }

  async function expectPrivacy(page, connections = ['gmail lin@gmail.com']) {
    await page.getByRole('heading', { name: '隐私过滤' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '同意并开始' }).isVisible(), true)
    assert.deepEqual(await page.evaluate(() => window.mailConnections), connections)
    assert.deepEqual(await page.evaluate(() => [...new Set(window.mailCalls)].sort()), ['connectMailbox', 'getState', 'subscribe'])
  }

  checkGmail('first mailbox setup can disconnect and choose another provider without consent or analysis', async (page, address, credential) => {
    await beginConnection(page, address, credential)
    await page.evaluate(() => window.finishConnection(true))
    await expectPrivacy(page)
    const replace = page.getByRole('button', { name: '断开并更换邮箱' })
    const dialog = page.getByRole('dialog', { name: '断开 Gmail' })
    await replace.click()
    assert.match(await dialog.textContent(), /a\*\*\*x@gmail\.com/)
    await page.keyboard.press('Enter')
    await dialog.waitFor({ state: 'detached' })
    await expectPrivacy(page)
    await page.evaluate(() => { window.failDisconnect = true })
    await replace.click()
    await dialog.getByRole('button', { name: '断开' }).click()
    await page.getByText('未能断开，请重试').waitFor()
    await page.evaluate(() => { window.failDisconnect = false })
    await replace.click()
    await dialog.getByRole('button', { name: '断开' }).click()
    await page.locator('.mail-providers').waitFor()
    assert.equal(await page.locator('.mail-steps [aria-current]').textContent(), '1选择邮箱')
    await page.locator('.mail-providers').getByRole('button', { name: 'QQ 邮箱' }).click()
    assert.equal(await address.inputValue(), '')
    assert.equal(await page.getByPlaceholder('16 位授权码').inputValue(), '')
    const calls = await page.evaluate(() => window.mailCalls)
    assert.equal(calls.filter((call) => call === 'disconnectMailbox').length, 2)
    assert.deepEqual([...new Set(calls)].sort(), ['connectMailbox', 'disconnectMailbox', 'getState', 'subscribe'])
  })

  checkGmail('a replacement keyword during setup is protected before consent, disconnect and leaving', async (page, address, credential) => {
    await beginConnection(page, address, credential)
    await page.locator('.mail-column-setup').getByRole('button', { name: 'QQ 邮箱' }).click()
    await page.evaluate(() => { window.mailSettingsLost = true; window.finishConnection(true) })
    await expectPrivacy(page)
    const keyword = page.getByLabel('添加关键词')
    await keyword.fill('报价')
    for (const name of ['同意并开始', '断开并更换邮箱', '暂不使用']) {
      await page.getByRole('button', { name }).click()
      await answerUnsaved(page, '邮件过滤关键词')
      assert.equal(await keyword.inputValue(), '报价')
    }
    await expectPrivacy(page)
    await page.getByRole('button', { name: '断开并更换邮箱' }).click()
    await answerUnsaved(page, '邮件过滤关键词', true)
    await page.getByRole('dialog', { name: '断开 Gmail' }).getByRole('button', { name: '断开' }).click()
    await page.locator('.mail-providers').waitFor()
    await expectMailDraftFlag(page, false)
    assert.deepEqual(await page.evaluate(() => [...new Set(window.mailCalls)].sort()), ['connectMailbox', 'disconnectMailbox', 'getState', 'subscribe'])
  })

  checkGmail('returning to the same unfinished mailbox keeps the address alone, including while connecting', async (page, address, credential) => {
    const sidebar = page.locator('.xm-sidebar')
    async function roundTrip() {
      await sidebar.getByRole('button', { name: '首页', exact: true }).click()
      await address.waitFor({ state: 'detached' })
      await sidebar.getByRole('button', { name: '邮件汇报' }).click()
      await credential.waitFor()
      assert.equal(await credential.inputValue(), '')
    }
    await address.fill('draft@gmail.com')
    await credential.fill('abcdefghijklmnop')
    await roundTrip()
    assert.equal(await address.inputValue(), 'draft@gmail.com')
    assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
    await beginConnection(page, address, credential)
    await roundTrip()
    assert.equal(await address.inputValue(), 'lin@gmail.com')
    await page.evaluate(() => window.finishConnection(false))
    await page.getByText(/上次连接未成功/).waitFor()
    await address.clear()
    await roundTrip()
    assert.equal(await address.inputValue(), '')
    assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
  })

  checkGmail('first mailbox setup resumes at privacy when the connection finished on the home page', async (page, address, credential) => {
    await beginConnection(page, address, credential)
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await address.waitFor({ state: 'detached' })
    await page.evaluate(() => window.finishConnection(true))
    await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
    await page.locator('.mail-steps').waitFor()
    assert.equal(await page.locator('.mail-steps [aria-current]').textContent(), '3隐私过滤')
    await expectPrivacy(page)
  })

  checkGmail('first mailbox setup follows the connection after going back to the provider list', async (page, address, credential) => {
    await beginConnection(page, address, credential)
    await page.locator('.mail-setup-back').getByRole('button', { name: '返回' }).click()
    await page.locator('.mail-providers').waitFor()
    assert.equal(await page.getByText('正在连接 Gmail', { exact: true }).isVisible(), true)
    await page.evaluate(() => window.finishConnection(true))
    await expectPrivacy(page)
  })

  checkGmail('first mailbox setup never shows another customer a pending connection or its late failure', async (page, address, credential) => {
    await beginConnection(page, address, credential)
    const sidebar = page.locator('.xm-sidebar')
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    await address.waitFor({ state: 'detached' })
    await page.evaluate(() => window.signInAs(8, 2))
    await sidebar.getByRole('button', { name: '邮件汇报' }).click()
    await page.locator('.mail-providers').getByRole('button', { name: 'Gmail' }).click()
    assert.equal(await credential.inputValue(), '')
    assert.equal(await address.inputValue(), '')
    await address.fill('mei@gmail.com')
    await page.evaluate(() => window.finishConnection(false))
    await credential.fill('ponmlkjihgfedcba')
    assert.equal(await address.inputValue(), 'mei@gmail.com')
    assert.equal(await page.getByRole('button', { name: '连接', exact: true }).isEnabled(), true)
    assert.equal(await page.getByText('授权码不正确').count(), 0)
    assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
  })

  checkGmail('first mailbox setup keeps both unsent fields through renewal and connects only on request with the latest session', async (page, address, credential) => {
    await address.fill('lin@gmail.com')
    await credential.fill('abcdefghijklmnop')
    for (const revision of [2, 3]) {
      await page.evaluate((next) => window.signInAs(7, next), revision)
      await page.waitForFunction((next) => window.mailSessions.some((call) => call.name === 'getState' && call.revision === next), revision)
      await credential.waitFor()
      assert.equal(await address.inputValue(), 'lin@gmail.com')
      assert.equal(await credential.inputValue(), 'abcdefghijklmnop')
      assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
    }
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.waitForFunction(() => typeof window.finishConnection === 'function')
    assert.deepEqual(await page.evaluate(() => window.mailSessions.filter(({ name }) => name === 'connectMailbox')), [{ name: 'connectMailbox', revision: 3 }])
    await page.evaluate(() => window.finishConnection(true))
    await expectPrivacy(page)
  })

  checkGmail('first mailbox setup hides unsent input until the same customer signs back in', async (page, address, credential) => {
    await address.fill('lin@gmail.com')
    await credential.fill('abcdef')
    await page.evaluate(() => window.expireLogin())
    await page.getByRole('dialog', { name: '重新登录' }).waitFor()
    assert.equal(await page.locator('.mail-connect').count(), 0)
    await page.evaluate(() => window.signInAs(7, 3))
    assert.equal(await address.inputValue(), 'lin@gmail.com')
    assert.equal(await credential.inputValue(), 'abcdef')
    assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
  })

  checkGmail('first mailbox setup restores unsent input after a failed renewal read, keeps only the address on leave and nothing on account change', async (page, address, credential) => {
    await address.fill('lin@gmail.com')
    await credential.fill('abcdef')
    await page.evaluate(() => {
      window.loseNextMailRead()
      window.signInAs(7, 2)
    })
    const retry = page.getByRole('button', { name: '重新读取', exact: true })
    await retry.waitFor()
    assert.equal(await page.locator('.mail-connect').count(), 0)
    await retry.click()
    assert.equal(await address.inputValue(), 'lin@gmail.com')
    assert.equal(await credential.inputValue(), 'abcdef')
    const sidebar = page.locator('.xm-sidebar')
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    await address.waitFor({ state: 'detached' })
    await sidebar.getByRole('button', { name: '邮件汇报' }).click()
    assert.equal(await address.inputValue(), 'lin@gmail.com')
    assert.equal(await credential.inputValue(), '')
    await address.fill('lin@gmail.com')
    await credential.fill('abcdef')
    await page.evaluate(() => window.signInAs(8, 3))
    await address.waitFor({ state: 'detached' })
    await sidebar.getByRole('button', { name: '邮件汇报' }).click()
    await page.locator('.mail-providers').getByRole('button', { name: 'Gmail' }).click()
    assert.equal(await address.inputValue(), '')
    assert.equal(await credential.inputValue(), '')
    assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
  })

  for (const path of ['switching providers twice', 'renewing the session', 'returning from home']) {
    checkGmail(`first mailbox setup cannot submit again after ${path}`, async (page, address, credential) => {
      await beginConnection(page, address, credential)
      if (path === 'switching providers twice') {
        const column = page.locator('.xm-column')
        await column.getByRole('button', { name: 'QQ 邮箱' }).click()
        await page.getByPlaceholder('16 位授权码').waitFor()
        await column.getByRole('button', { name: 'Gmail' }).click()
      } else if (path === 'renewing the session') {
        const reads = await page.evaluate(() => window.mailCalls.filter((call) => call === 'getState').length)
        await page.evaluate(() => window.signInAs(7, 2))
        await page.waitForFunction((before) => window.mailCalls.filter((call) => call === 'getState').length > before, reads)
      } else {
        await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
        await address.waitFor({ state: 'detached' })
        await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
      }
      await credential.waitFor()
      assert.equal(await credential.inputValue(), '')
      const submit = page.locator('.mail-connect button[type=submit]')
      assert.equal(await submit.isDisabled(), true)
      assert.match(await submit.textContent(), /正在连接 Gmail/)
      await address.fill('mei@gmail.com')
      await credential.fill('ponmlkjihgfedcba')
      await page.locator('.mail-connect').evaluate((form) => form.requestSubmit())
      assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
      await page.evaluate(() => window.finishConnection(true))
      await expectPrivacy(page)
    })
  }

  checkGmail('first mailbox setup keeps later input and allows a retry after a detached form fails', async (page, address, credential) => {
    await beginConnection(page, address, credential)
    await page.locator('.xm-column').getByRole('button', { name: 'QQ 邮箱' }).click()
    const code = page.getByPlaceholder('16 位授权码')
    await address.fill('12345@qq.com')
    await code.fill('ponmlkjihgfedcba')
    assert.equal(await page.locator('.mail-connect button[type=submit]').isDisabled(), true)
    await page.evaluate(() => window.finishConnection(false))
    const retry = page.getByRole('button', { name: '连接', exact: true })
    await retry.waitFor()
    assert.equal(await address.inputValue(), '12345@qq.com')
    assert.equal(await code.inputValue(), 'ponmlkjihgfedcba')
    assert.equal(await page.locator('.mail-connect [role=alert]').count(), 0)
    await retry.click()
    assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com', 'qq 12345@qq.com'])
    await page.evaluate(() => window.finishConnection(true))
    await page.getByRole('heading', { name: '隐私过滤' }).waitFor()
  })

  async function switchToQQWhileConnecting(page, address, credential) {
    await beginConnection(page, address, credential)
    await page.locator('.mail-setup-back').getByRole('button', { name: '返回' }).click()
    await page.locator('.mail-providers').getByRole('button', { name: 'QQ 邮箱' }).click()
    const code = page.getByPlaceholder('16 位授权码')
    await address.fill('12345@qq.com')
    await code.fill('ponmlkjihgfedcba')
    assert.equal(await page.locator('.mail-connect button[type=submit]').isDisabled(), true)
    return code
  }

  for (const outcome of ['lost-disconnected', 'lost-connected']) {
    checkGmail(`first mailbox setup protects the new form until a manual reread resolves ${outcome}`, async (page, address, credential) => {
      const code = await switchToQQWhileConnecting(page, address, credential)
      await page.evaluate((result) => window.finishConnection(result), outcome)
      const reload = page.getByRole('button', { name: '重新读取', exact: true })
      await reload.waitFor()
      const submit = page.locator('.mail-connect button[type=submit]:enabled')
      assert.equal(await submit.count(), 0)
      await page.evaluate(() => document.querySelector('.mail-connect')?.requestSubmit())
      assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
      await reload.click()
      if (outcome === 'lost-connected') {
        await expectPrivacy(page)
        return
      }
      await submit.waitFor()
      assert.equal(await address.inputValue(), '12345@qq.com')
      assert.equal(await code.inputValue(), 'ponmlkjihgfedcba')
      assert.equal(await address.isEditable(), true)
      assert.equal(await code.isEditable(), true)
      await submit.click()
      await page.evaluate(() => window.finishConnection(true))
      await expectPrivacy(page, ['gmail lin@gmail.com', 'qq 12345@qq.com'])
    })
  }

  checkGmail('retrying after going back clears the previous refusal everywhere during and after connection', async (page, address, credential) => {
    await switchToQQWhileConnecting(page, address, credential)
    await page.evaluate(() => window.finishConnection(false))
    const oldError = page.getByText('授权码不正确')
    await oldError.waitFor()
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.waitForFunction(() => window.mailConnections.length === 2)
    assert.equal(await oldError.count(), 0)
    await page.evaluate(() => window.finishConnection(true))
    await expectPrivacy(page, ['gmail lin@gmail.com', 'qq 12345@qq.com'])
    assert.equal(await oldError.count(), 0)
  })

  checkGmail('a new submission to the same provider replaces the last refusal even when stopped locally', async (page, address, credential) => {
    await beginConnection(page, address, credential)
    await page.locator('.mail-setup-back').getByRole('button', { name: '返回' }).click()
    await page.locator('.mail-providers').getByRole('button', { name: 'Gmail' }).click()
    await address.fill('mei@gmail.com')
    await credential.fill('abc')
    await page.evaluate(() => window.finishConnection(false))
    const oldError = page.getByText('授权码不正确')
    await oldError.waitFor()
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.getByText('当前 3 位').waitFor()
    assert.equal(await oldError.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
    await credential.fill('ponmlkjihgfedcba')
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.waitForFunction(() => window.mailConnections.length === 2)
    await page.evaluate(() => window.finishConnection(true))
    await expectPrivacy(page, ['gmail lin@gmail.com', 'gmail mei@gmail.com'])
    assert.equal(await oldError.count(), 0)
  })

  checkGmail('leaving an unconfirmed setup discards both fields before reopening or changing customer', async (page, address, credential) => {
    const code = await switchToQQWhileConnecting(page, address, credential)
    await page.evaluate(() => window.finishConnection('lost-disconnected'))
    await page.getByRole('button', { name: '重新读取', exact: true }).waitFor()
    const sidebar = page.locator('.xm-sidebar')
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    await sidebar.getByRole('button', { name: '邮件汇报' }).click()
    await code.waitFor()
    assert.equal(await address.inputValue(), '')
    assert.equal(await code.inputValue(), '')
    await address.fill('12345@qq.com')
    await code.fill('ponmlkjihgfedcba')
    await page.evaluate(() => window.signInAs(8, 2))
    await code.waitFor({ state: 'detached' })
    await sidebar.getByRole('button', { name: '邮件汇报' }).click()
    await page.locator('.mail-providers').getByRole('button', { name: 'QQ 邮箱' }).click()
    assert.equal(await address.inputValue(), '')
    assert.equal(await code.inputValue(), '')
    assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
  })

  checkGmail('finishing a short code by hand clears the stale length error on Tab', async (page, address, credential) => {
    await address.fill('lin@gmail.com')
    await credential.fill('abc')
    await page.getByRole('button', { name: '连接', exact: true }).click()
    const short = page.getByText('当前 3 位')
    await short.waitFor()
    await credential.press('End')
    await credential.pressSequentially('defghijklmnop')
    await credential.press('Tab')
    assert.equal(await credential.inputValue(), 'abcdefghijklmnop')
    assert.equal(await short.count(), 0)
    assert.equal(await credential.getAttribute('aria-invalid'), 'false')
    assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
  })

  for (const method of ['key by key', 'in one go']) {
    checkGmail(`Gmail keeps a code entered before the first address ${method} and clears it for another mailbox`, async (page, address, credential) => {
      await credential.fill('abcdefghijklmnop')
      if (method === 'key by key') {
        await address.pressSequentially('lin@Gmail.co')
        assert.equal(await page.locator('.mail-google-check').count(), 0)
        await address.press('m')
      } else await address.fill('lin@Gmail.com')
      await address.press('Tab')
      assert.equal(await credential.inputValue(), 'abcdefghijklmnop')
      await address.fill('mei@Gmail.com')
      assert.equal(await credential.inputValue(), '')
      assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
    })
  }

  checkGmail('Gmail drops the previous code even when the first address belonged to another provider', async (page, address, credential) => {
    for (const previous of ['lin@qq.com', 'lin@outlook.com']) {
      await address.fill(previous)
      await credential.fill('abcdefghijklmnop')
      await address.fill('mei@gmail.com')
      assert.equal(await credential.inputValue(), '')
    }
    assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
  })

  checkGmail('Gmail checks a partial suffix on blur and on Enter before sending anything', async (page, address, credential) => {
    for (const key of ['Tab', 'Enter']) {
      await address.fill('')
      await credential.fill('abcdefghijklmnop')
      await address.fill('lin@gmail.co')
      await address.press(key)
      await page.locator('.mail-connect').evaluate((form) => form.requestSubmit())
      assert.deepEqual(await page.evaluate(() => window.mailConnections), [])
      assert.equal(await credential.count(), 0)
      await page.getByRole('button', { name: '是，由 Google 提供' }).click()
      assert.equal(await credential.inputValue(), '')
    }
  })

  for (const succeeds of [true, false]) {
    checkGmail(`Gmail locks the submitted fields until a delayed ${succeeds ? 'success' : 'failure'}`, async (page, address, credential) => {
      const hint = page.getByText('按 Ctrl+V（⌘V）粘贴', { exact: true })
      await address.fill('lin@gmail.com')
      await page.evaluate(() => {
        window.mailClipboardReads = 0
        Object.defineProperty(navigator, 'clipboard', { value: {
          readText: async () => { window.mailClipboardReads++; throw new Error('denied') },
        } })
      })
      await hint.click()
      assert.equal(await credential.evaluate((input) => input === document.activeElement), true)
      await page.keyboard.insertText('abcdefghijklmnop')
      assert.equal(await page.locator('.mail-connect').getByRole('button', { name: '粘贴' }).count(), 0)
      const connect = page.getByRole('button', { name: '连接', exact: true })
      if (succeeds) await connect.click()
      else await connect.evaluate((button) => {
        button.click()
        button.click()
      })
      await page.waitForFunction(() => typeof window.finishConnection === 'function')
      assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
      assert.equal(await address.isEditable(), false)
      assert.equal(await credential.isEditable(), false)
      assert.equal(await hint.isVisible(), true)
      await page.locator('.mail-connect').evaluate((form) => form.requestSubmit())
      await credential.focus()
      await page.keyboard.insertText('ponmlkjihgfedcba')
      assert.equal(await page.evaluate(() => window.mailClipboardReads), 0)
      assert.equal(await address.inputValue(), 'lin@gmail.com')
      assert.equal(await credential.inputValue(), 'abcdefghijklmnop')
      await page.evaluate((success) => window.finishConnection(success), succeeds)
      if (succeeds) {
        await page.getByRole('heading', { name: '隐私过滤' }).waitFor()
      } else {
        await page.getByRole('alert').getByText('授权码不正确', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => window.mailClipboardReads), 0)
        assert.equal(await page.getByRole('alert').textContent(), '授权码不正确')
        assert.equal(await address.inputValue(), 'lin@gmail.com')
        assert.equal(await credential.inputValue(), 'abcdefghijklmnop')
        assert.equal(await credential.isEditable(), true)
        assert.equal(await credential.evaluate((input) => input === document.activeElement), true)
        await credential.fill('ponmlkjihgfedcba')
        await address.fill('mei@gmail.com')
        assert.equal(await page.getByRole('alert').count(), 0)
      }
      assert.deepEqual(await page.evaluate(() => window.mailConnections), ['gmail lin@gmail.com'])
    })
  }

  check('Gmail waits for confirmation of each unknown address before taking a code or contacting the host', async (shared) => {
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.addInitScript(installFakeHost, { refusal: '授权码不正确' })
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
      await page.locator('.mail-providers').getByRole('button', { name: 'Gmail' }).click()
      const address = page.getByLabel('邮箱地址')
      const credential = page.getByPlaceholder('16 位应用专用密码')
      const hint = page.getByText('按 Ctrl+V（⌘V）粘贴', { exact: true })
      const connect = page.getByRole('button', { name: '连接', exact: true })
      const question = page.getByText('这个邮箱由 Google 提供吗？', { exact: true })
      const confirm = page.getByRole('button', { name: '是，由 Google 提供' })
      const connections = () => page.evaluate(() => window.mailConnections)

      // 认得的后缀不用问。先填过密码再改成公司地址，也不能直接连。
      await address.fill('lin@GoogleMail.com')
      await credential.fill('abcdefghijklmnop')
      await address.fill('lin@company.example')
      await address.press('Enter')
      await page.locator('.mail-connect').evaluate((form) => form.requestSubmit())
      assert.deepEqual(await connections(), [])
      assert.equal(await question.isVisible(), true)
      assert.equal(await credential.count(), 0)
      assert.equal(await hint.count(), 0)
      assert.equal(await page.locator('.mail-connect').getByRole('button', { name: '粘贴' }).count(), 0)
      assert.equal(await connect.isDisabled(), true)
      await page.getByRole('button', { name: '修改地址' }).click()
      assert.equal(await address.evaluate((element) => element === document.activeElement), true)
      await confirm.click()
      assert.equal(await credential.inputValue(), '')
      assert.equal(await credential.evaluate((element) => element === document.activeElement), true)

      // 只改 @ 前面的字再改回来，也要重问，不从剪贴板取回旧密码。
      await page.evaluate(() => {
        window.mailClipboardReads = 0
        Object.defineProperty(navigator, 'clipboard', { value: {
          readText: async () => { window.mailClipboardReads++; return 'abcdefghijklmnop' },
        } })
      })
      await hint.click()
      await page.keyboard.insertText('abcdefghijklmnop')
      assert.equal(await credential.inputValue(), 'abcdefghijklmnop')
      await address.fill('mei@company.example')
      assert.equal(await question.isVisible(), true)
      await address.fill('lin@company.example')
      assert.equal(await question.isVisible(), true)
      await confirm.press('Enter')
      assert.equal(await page.evaluate(() => window.mailClipboardReads), 0)
      assert.equal(await credential.inputValue(), '')
      assert.deepEqual(await connections(), [])
      await credential.fill('abcdefghijklmnop')
      await connect.click()
      await page.getByRole('alert').waitFor()
      assert.deepEqual(await connections(), ['gmail lin@company.example'])
    } finally {
      await page.close()
    }
  })

  check('adding a mailbox from the settings sends an address of another provider back there, and it is filled in', async (page) => {
    await openMail('应用4_邮件汇报_8设置')
    const add = (name) => page.locator('.mail-add').getByRole('button', { name }).click()
    const address = page.getByLabel('邮箱地址')
    await add('iCloud')
    for (const [typed, message] of [['abc@163.com', '这是 163 邮箱的地址，请返回后选择 163 邮箱'], ['abc@qq.com', '这是 QQ 邮箱的地址，请输入 iCloud 的地址'], ['abc@163.com', '这是 163 邮箱的地址，请返回后选择 163 邮箱']]) {
      await address.fill(typed)
      await page.locator('.mail-connect input[type=password]').fill('abcdefghijklmnop')
      await page.getByRole('button', { name: '连接', exact: true }).click()
      await page.getByRole('alert').getByText(message, { exact: true }).waitFor()
    }
    await page.locator('.mail-setup-back').getByRole('button', { name: '返回' }).click()
    await add('163 邮箱')
    await page.getByRole('heading', { name: '获取 163 邮箱授权码' }).waitFor()
    assert.equal(await address.inputValue(), 'abc@163.com')
    assert.equal(await page.locator('.mail-connect input[type=password]').inputValue(), '')
  })

  check('the box that is wrong is the one marked, with the words under it and the cursor in it', async (shared) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    const code = 'abcdefghijklmnop'
    const refusal = '授权码不正确，或邮箱未开启 IMAP/SMTP 服务。请按页面步骤开启服务，再粘贴新的授权码。'
    const offline = '暂时无法连接邮箱，请检查网络后重试'
    const cases = [
      { typed: ['', ''], address: '请输入完整的邮箱地址', credential: '请输入授权码', focus: 'address' },
      { typed: ['notanemail', code], address: '请输入完整的邮箱地址', credential: null, focus: 'address' },
      { typed: ['abc@163.com', code], address: '这是 163 邮箱的地址，请在左侧选择 163 邮箱', credential: null, focus: 'address' },
      { typed: ['abc@qq.com', ''], address: null, credential: '请输入授权码', focus: 'credential' },
      { typed: ['abc@qq.com', 'abc'], address: null, credential: '授权码应为 16 位，当前 3 位', focus: 'credential' },
      { typed: ['abc@qq.com', code], address: null, credential: refusal, focus: 'credential' },
      { answer: { refusal: offline, code: 'MAILBOX_UNREACHABLE' }, typed: ['abc@qq.com', code], address: null, credential: null, failure: offline, focus: null },
      { answer: { refusal: '请使用原来的地址 l***n@qq.com', code: 'INVALID_INPUT' }, typed: ['abc@qq.com', code], address: '请使用原来的地址 l***n@qq.com', credential: null, focus: 'address' },
    ]
    for (const { typed, answer = { refusal }, address, credential, failure = null, focus } of cases) {
      const page = await shared.context().browser().newPage({ viewport: { width: 1067, height: 622 } })
      try {
        await page.addInitScript(installFakeHost, answer)
        await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
        await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
        await page.locator('.mail-providers').getByRole('button', { name: 'QQ 邮箱' }).click()
        await page.getByLabel('邮箱地址').fill(typed[0])
        await page.locator('.mail-connect input[type=password]').fill(typed[1])
        await page.getByRole('button', { name: '连接', exact: true }).click()
        await page.getByRole('alert').first().waitFor()
        await page.getByRole('button', { name: '连接', exact: true }).waitFor()
        const seen = await page.evaluate(() => {
          const [email, secret] = document.querySelectorAll('.mail-connect input')
          const boxOf = { address: email, credential: secret.closest('span') }
          const read = (name, input) => {
            const isRed = getComputedStyle(boxOf[name]).boxShadow.includes('rgb(207, 90, 78)')
            const isMarked = input.getAttribute('aria-invalid') === 'true'
            if (isRed !== isMarked) return `red ${isRed}, marked ${isMarked}`
            if (!isMarked) return null
            const words = document.getElementById(input.getAttribute('aria-describedby') ?? '')
            const gap = words === null ? NaN : words.getBoundingClientRect().top - boxOf[name].getBoundingClientRect().bottom
            // 字紧挨在这一格下面，中间没有别的格子。
            return gap >= 0 && gap <= 16 && words.getAttribute('role') === 'alert' ? words.textContent : `words ${gap} below the box`
          }
          return {
            address: read('address', email), credential: read('credential', secret), alerts: [...document.querySelectorAll('.mail-connect [role=alert]')].map((element) => element.textContent),
            focus: document.activeElement === email ? 'address' : document.activeElement === secret ? 'credential' : null,
          }
        })
        assert.deepEqual(seen, { address, credential, alerts: [address, credential, failure].filter((words) => words !== null), focus }, JSON.stringify(typed))
      } finally {
        await page.close()
      }
    }
  })

  check('the boxes and the connect button are there without scrolling in every common window', async (shared) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    // 真窗口会按大小自动缩放：1024×768、1366×768 和最小的 960×560，页面里看到的是这么大。
    for (const viewport of [{ width: 1138, height: 809 }, { width: 1280, height: 682 }, { width: 1067, height: 622 }]) {
      for (const name of ['QQ 邮箱', '163 邮箱', 'iCloud', 'Gmail']) {
        const page = await shared.context().browser().newPage({ viewport })
        try {
          await page.addInitScript(installFakeHost, { refusal: '授权码不正确' })
          await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
          await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
          await page.locator('.mail-providers').getByRole('button', { name }).click()
          await page.getByRole('heading', { name: `获取 ${name === '163 邮箱' ? '网易邮箱' : name}` }).waitFor()
          const hidden = await page.evaluate(() => {
            // 从最上面看起，不替客户滚动。
            const view = document.querySelector('.xm-app-content .xm-scroll-view')
            view.scrollTop = 0
            const { bottom } = view.getBoundingClientRect()
            return [...document.querySelectorAll('.mail-credential h1, .mail-connect input, .mail-connect-charge, .mail-connect .xm-button.primary')].filter((element) => {
              const box = element.getBoundingClientRect()
              const top = document.elementFromPoint(box.left + box.width / 2, box.bottom - 3)
              return box.bottom > bottom || top === null || !element.contains(top)
            }).map((element) => element.textContent || element.placeholder)
          })
          assert.deepEqual(hidden, [], `${name} ${viewport.width}x${viewport.height}`)
        } finally {
          await page.close()
        }
      }
    }
  })

  check('the connect button stays whole under the longest refusal in the smallest window at 125%', async (shared) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    const page = await shared.context().browser().newPage({ viewport: { width: 853, height: 498 } })
    try {
      await page.addInitScript(installFakeHost, { refusal: '授权码不正确，或邮箱未开启 IMAP/SMTP 服务。请按页面步骤开启服务，再粘贴新的授权码。' })
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.locator('.xm-sidebar').getByRole('button', { name: '邮件汇报' }).click()
      await page.locator('.mail-providers').getByRole('button', { name: 'QQ 邮箱' }).click()
      await page.getByLabel('邮箱地址').fill('abc@qq.com')
      await page.locator('.mail-connect input[type=password]').fill('abcdefghijklmnop')
      const connect = page.getByRole('button', { name: '连接', exact: true })
      await connect.click()
      await page.getByRole('alert').waitFor()
      const room = await connect.evaluate((element) => {
        const view = element.closest('.xm-scroll-view')
        view.scrollTop = 0
        return view.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom
      })
      assert.ok(room >= 4, `${room}px below the button`)
    } finally {
      await page.close()
    }
  })

  check('leaving the mail setup without agreeing starts nothing, and it still waits there', async (shared) => {
    await openMail('应用4_邮件汇报_4今日汇报')
    const page = await shared.context().browser().newPage({ viewport: { width: 1440, height: 900 } })
    try {
      await page.addInitScript(installFakeHost, { agreed: false })
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      const entry = page.getByRole('button', { name: '邮件汇报' })
      const agree = page.getByRole('button', { name: '同意并开始' })
      await entry.click()
      await agree.waitFor()
      await page.getByRole('button', { name: '暂不使用' }).click()
      await agree.waitFor({ state: 'detached' })
      await entry.click()
      await agree.waitFor()
      const calls = await page.evaluate(() => window.mailCalls)
      assert.deepEqual([...new Set(calls)].sort(), ['getState', 'subscribe'])
    } finally {
      await page.close()
    }
  })

  check('two quick keywords and three quick time steps all count', async (page) => {
    await openMail('应用4_邮件汇报_8设置')
    const input = page.getByLabel('添加关键词')
    await input.fill('合同')
    await input.press('Enter')
    await input.fill('面试')
    await input.press('Enter')
    await page.getByRole('button', { name: '移除“合同”' }).waitFor()
    await page.getByRole('button', { name: '移除“面试”' }).waitFor()
    await page.getByRole('button', { name: '推后 30 分钟' }).click({ clickCount: 3 })
    await page.getByText('9:30', { exact: true }).waitFor()
  })

  check('disconnecting a mailbox is asked first and stops on cancel', async (page) => {
    await openMail('应用4_邮件汇报_8设置')
    const disconnect = page.getByRole('button', { name: '断开' }).first()
    await disconnect.click()
    const dialog = page.getByRole('dialog', { name: '断开 QQ 邮箱' })
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('button', { name: '取消' }).evaluate((element) => element === document.activeElement), true)
    await page.keyboard.press('Enter')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('button', { name: '断开' }).count(), 2)
    await disconnect.click()
    await dialog.getByRole('button', { name: '断开' }).click()
    await page.getByText('已断开 QQ 邮箱，授权码和本地邮件已删除').waitFor()
  })
}
