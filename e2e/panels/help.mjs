import assert from 'node:assert/strict'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

// 正式入口配本地假主程序。只把文字交给页面外的临时存档，重开时没有原来的截图。
function installSupportHost({ restoring, accountKind, guides, statusRead }) {
  const siteId = accountKind === 'legacy' ? 'api' : 'xm'
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '未接入' } })) })
  let session = {
    authenticated: true, sessionRevision: 1, lease: { siteId, userId: 7, sessionRevision: 1 },
    account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind, supportsSavedAccountSwitch: accountKind === 'xingmang' },
  }
  const listeners = new Set()
  const windowListeners = new Set()
  window.requestPage = (page) => {
    for (const listener of windowListeners) listener({ type: 'page-requested', page, source: 'notification' })
  }
  window.switchSupportAccount = (userId) => {
    const sessionRevision = session.sessionRevision + 1
    session = { ...session, sessionRevision, lease: { siteId, userId, sessionRevision }, account: { ...session.account, userId, displayName: '示例' + userId } }
    for (const listener of listeners) listener({ type: 'session-changed', sessionRevision, session })
  }
  window.outgoing = []
  window.unsaved = { boardCount: 0 }
  window.accountCalls = []
  window.expireSupport = () => {
    for (const listener of listeners) listener({ type: 'session-expired', notice: null })
  }
  const closeListeners = new Set()
  const closeWindow = {
    subscribe: (listener) => { closeListeners.add(listener); return () => closeListeners.delete(listener) },
    reportUnsaved: async (state) => {
      if (window.refuseReport) return { ok: false, error: { code: 'EXPIRED' } }
      window.unsaved = state
      return ok({ noted: true })
    },
    confirmShown: async () => ok({ shown: true }),
    answer: async () => ok({ accepted: true }),
  }
  window.askClose = () => {
    for (const listener of closeListeners) listener({ type: 'close-asked', requestId: 'ask', runningTaskCount: 0, unsavedBoardCount: window.unsaved.boardCount, supportDraft: window.unsaved.supportDraft })
  }
  const pendingStatus = new Promise((resolve) => { window.failStatus = resolve })
  window.statusReads = 0
  const diagnostics = service({
    subscribe: quiet,
    getSupportContact: async () => ok({ accountLines: [] }),
    getServiceStatus: async () => {
      if (!statusRead) return ok({ maintenance: false })
      window.statusReads += 1
      if (!window.recovered && statusRead !== 'ready') {
        if (statusRead === 'held') await pendingStatus
        return { ok: false, error: { code: 'READ_FAILED', customerMessage: '服务状态读取失败', retryable: true } }
      }
      return ok({ maintenance: !!window.recovered, checkedAt: new Date().toISOString() })
    },
    createSupportReport: async () => {
      window.supportReports = (window.supportReports ?? 0) + 1
      const screenshotAvailable = !!window.shotAvailable
      if (window.slowReport) await new Promise((resolve) => { window.finishReport = resolve })
      if (window.failSupportReport) return { ok: false, error: { code: 'READ_FAILED', customerMessage: '报告暂时不可用' } }
      return ok({ reportId: 'current', report: '本次诊断', screenshotAvailable })
    },
    captureWindow: async () => {
      if (window.slowCapture) await new Promise((resolve) => { window.finishCapture = resolve })
      window.shotAvailable = true
      return ok({ screenshotId: 'shot', dataUrl: document.createElement('canvas').toDataURL() })
    },
    attachSupportScreenshot: async ({ bytes }) => {
      window.pasted ??= []
      window.pasted.push([...bytes.slice(0, 8)])
      if (window.slowPaste) await new Promise((resolve) => { window.finishPaste = resolve })
      if (window.refusePaste) return { ok: false, error: { customerMessage: '图片打不开，请重新截图' } }
      window.shotAvailable = true
      return ok({ screenshotId: 'pasted', dataUrl: document.createElement('canvas').toDataURL() })
    },
    getSupportDraft: async () => ok(await window.readDraft(session.lease.userId)),
    saveSupportDraft: async (draft) => {
      if (window.failSave) return { ok: false, error: { code: 'WRITE_FAILED' } }
      await window.writeDraft(session.lease.userId, draft)
      return ok({ saved: true })
    },
    copySupportMessage: async (message) => {
      window.outgoing.push(message)
      if (window.rejectDescription) return { ok: false, error: { code: 'WRITE_FAILED', customerMessage: '请去掉敏感信息后重新描述' } }
      if (message.screenshotId && !window.shotAvailable) return ok({ screenshotIncluded: false, screenshotMissing: true })
      return window.copyFails ? { ok: false, error: { customerMessage: '复制失败' } } : ok({ screenshotIncluded: !!message.screenshotId })
    },
    openLink: async (link) => {
      window.outgoing.push(link)
      if (window.linkFailure === 'rejected') throw new Error('browser unavailable')
      if (window.linkFailure) return { ok: false, error: { code: 'OPEN_FAILED', customerMessage: window.linkFailure } }
      return ok({ opened: true })
    },
  })
  const extra = guides ? { settings: service({ subscribe: quiet }), updates: service({ subscribe: quiet }) } : {}
  if (guides) {
    diagnostics.getCheckState = async () => ok({ revision: 1, run: { status: 'done', total: 1, finishedAt: new Date().toISOString() }, issues: [], fixed: [{ id: 'node', label: '已安装', undoable: false }], optional: [], healthy: [] })
    diagnostics.startCheck = async () => ok({})
    const checks = new Set()
    diagnostics.subscribe = (listener) => { checks.add(listener); return () => checks.delete(listener) }
    window.showProxyIssue = () => {
      const issues = ['proxy', 'node'].map((id) => ({
        id, title: id === 'proxy' ? '另行设置的本机代理无法连接' : '未安装 Node.js', remedy: '需要确认', fixable: true, fixedLabel: '处理完成', keywords: [],
      }))
      const state = { revision: 2, run: { status: 'done', total: 2, finishedAt: new Date().toISOString() }, issues, fixed: [], optional: [], healthy: [] }
      for (const listener of checks) listener({ type: 'check-changed', state })
    }
    window.repairs = []
    diagnostics.fixIssue = async ({ issueId }) => {
      const actionId = String(window.repairs.push(issueId))
      window.cancelRepair = () => {
        for (const listener of checks) listener({ type: 'action-settled', actionId, ok: false, canceled: true })
      }
      window.interruptRepair = () => {
        const state = { revision: 3, run: { status: 'idle' }, issues: [], fixed: [], optional: [], healthy: [] }
        for (const listener of checks) listener({ type: 'check-changed', state })
        for (const listener of checks) listener({ type: 'action-settled', actionId, ok: false, customerMessage: '登录状态已变化，请重新检测确认' })
      }
      return ok({ actionId })
    }
  }
  window.xingmangUi = {
    window: service({ subscribe: (listener) => { windowListeners.add(listener); return () => windowListeners.delete(listener) }, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({
      getSession: async () => ok(restoring ? {
        ...session, authenticated: false, account: null, lease: null,
        restoring: { userId: 7, retrying: true, customerMessage: '暂时连不上账号服务' },
      } : session),
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      listSavedAccounts: async () => ok([{ savedAccountId: 's8', username: 'other', displayName: '另一位', isCurrent: false, sessionExpired: false }]),
      switchSavedAccount: async () => { window.accountCalls.push('switch'); return ok({ switched: true }) },
      logout: async () => { window.accountCalls.push('logout'); return ok({ loggedOut: true }) },
    }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId, userId: session.lease.userId }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: { list: async () => ok({ ready: ['diagnostics', 'closeWindow', ...Object.keys(extra)], failed: [] }), forSession: () => ({ diagnostics: service({ ...diagnostics }), closeWindow, ...extra }) },
  }
}

// 正式入口配本地假服务。模拟展开长列表时另有安装正在进行，不碰真实日志和下载目录。
function installDiagnosisHost() {
  const ok = (data) => ({ ok: true, data })
  const service = (methods) => new Proxy({ subscribe: () => () => undefined, ...methods }, {
    get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '未接入' } })),
  })
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 },
    account: { userId: 7, username: 'demo', displayName: '示例', group: null }, capabilities: { accountKind: 'xingmang' },
  }
  const state = {
    revision: 1, run: { status: 'done', total: 29, finishedAt: new Date().toISOString() },
    issues: [{ id: 'network', title: '网络连接', remedy: '请检查网络', fixable: false, keywords: [] }], fixed: [],
    optional: [{ id: 'codex-desktop', name: 'Codex 桌面端', status: { kind: 'installing', percent: 10 } }],
    healthy: Array.from({ length: 20 }, (_, i) => ({ id: String(i), name: '检查项' + i, detail: '正常' })),
  }
  const calls = window.diagnosisCalls = []
  const diagnostics = service({
    getCheckState: async () => ok(state),
    listLogs: async () => { calls.push('logs'); return ok([]) },
    exportBundle: async () => {
      calls.push('export')
      return new Promise((resolve) => { window.finishExport = resolve })
    },
    revealExport: async ({ exportId }) => {
      calls.push(exportId)
      if (exportId === 'moved') return { ok: false, error: { code: 'OPEN_FAILED', customerMessage: '导出的文件已不在原位置' } }
      return ok({ opened: true })
    },
  })
  window.xingmangUi = {
    window: service({ getState: async () => ok({ platform: 'macos', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(session) }), billing: service({}), recovery: service({}),
    chat: service({ listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: ['diagnostics'], failed: [] }), forSession: () => ({ diagnostics }) },
  }
}

export default function register({ check, open, visit }) {
  const openPage = (scenario) => open(scenario, '.page-surface')

  function checkHost(name, run, { restoring = false, accountKind = 'xingmang', guides = false, statusRead } = {}) {
    check(name, async (shared) => {
      await openPage('帮助与客服1_首页')
      const origin = new URL(shared.url()).origin
      const viewport = guides ? { width: 1200, height: 760 } : { width: 960, height: 560 }
      const page = await shared.context().browser().newPage({ viewport })
      const pageErrors = []
      page.on('pageerror', (error) => pageErrors.push(error.message))
      const writes = []
      const byAccount = new Map()
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.exposeFunction('readDraft', (owner) => byAccount.get(owner) ?? null)
        await page.exposeFunction('writeDraft', (owner, value) => {
          byAccount.set(owner, value.text ? value : null)
          writes.push(value)
        })
        await page.addInitScript(installSupportHost, { restoring, accountKind, guides, statusRead })
        const start = async () => {
          await visit(page, '/xingmang/panels/host/index.html', '.composer')
          await page.keyboard.press('F1')
        }
        const dialog = page.getByRole('dialog', { name: '联系客服' })
        const text = dialog.getByRole('textbox', { name: '问题描述' })
        const shot = dialog.getByRole('img', { name: '已附上的截图' })
        const reopen = async () => {
          await page.getByRole('button', { name: '提交问题' }).click()
          await text.waitFor()
        }
        await start()
        await run({ page, dialog, text, shot, reopen, start, writes })
        assert.deepEqual(pageErrors, [])
      } finally {
        await page.close()
      }
    })
  }

  function checkDraft(name, run, options) {
    checkHost(name, async (host) => {
      await host.reopen()
      await run(host)
    }, options)
  }

  function checkHelp(name, run, accountKind = 'xingmang') {
    checkHost('help host: ' + name, async ({ page }) => {
      await page.locator('.help-page').waitFor()
      await run(page)
    }, { accountKind, guides: true })
  }

  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const description = (page) => page.getByRole('textbox', { name: '问题描述' })
  const screenshot = (page) => page.getByRole('img', { name: '已附上的截图' })

  for (const statusRead of ['failed', 'held', 'ready']) {
    checkHost('help reconnect refreshes the service card once after a ' + statusRead + ' read', async ({ page }) => {
      const card = page.locator('.help-card').filter({ hasText: '服务状态' })
      const status = (text) => card.getByText(text)
      if (statusRead === 'held') await page.waitForFunction(() => window.statusReads > 0)
      else await status(statusRead === 'ready' ? '当前没有维护' : '服务状态读取失败').waitFor()
      // 开发模式会重挂一次。只统计断网以后新增的查询。
      const before = await page.evaluate(() => {
        const count = window.statusReads
        window.recovered = true
        window.dispatchEvent(new Event('offline'))
        window.dispatchEvent(new Event('online'))
        window.dispatchEvent(new Event('online'))
        return count
      })
      if (statusRead === 'held') {
        assert.equal(await page.evaluate(() => window.statusReads), before)
        await page.evaluate(() => window.failStatus())
      }
      await status('正在维护').waitFor({ timeout: 3000 })
      assert.equal(await page.evaluate(() => window.statusReads), before + 1)
      await page.evaluate(() => { window.recovered = false })
      await card.getByRole('button', { name: '重新读取' }).click()
      await status(statusRead === 'ready' ? '当前没有维护' : '服务状态读取失败').waitFor()
      assert.equal(await page.evaluate(() => window.statusReads), before + 2)
      assert.deepEqual(await page.evaluate(() => window.outgoing), [])
    }, { statusRead })
  }

  checkHelp('canceling proxy cleanup keeps the issue in help and stops fix all before the next repair', async (page) => {
    await page.evaluate(() => window.showProxyIssue())
    await button(page, '查看并修复').waitFor()
    await button(page, '无法连接网络').click()
    const repair = button(page, '立即修复')
    await repair.click()
    await page.getByText('正在修复').waitFor()
    await page.evaluate(() => window.cancelRepair())
    await repair.waitFor()
    await button(page, '返回帮助与客服').click()
    await button(page, '查看并修复').click()
    const single = button(page, '修复：另行设置的本机代理无法连接')
    for (const action of [single, button(page, '全部修复')]) {
      await action.click()
      await page.getByText('正在修复').waitFor()
      await page.evaluate(() => window.cancelRepair())
      await single.waitFor()
      assert.equal(await button(page, '全部修复').isEnabled(), true)
      assert.equal(await page.getByRole('alert').count(), 0)
      assert.equal(await page.getByText(/已全部修复|处理完成/).count(), 0)
    }
    assert.deepEqual(await page.evaluate(() => window.repairs), ['proxy', 'proxy', 'proxy'])
  })

  for (const [mode, label] of [['single', '修复：另行设置的本机代理无法连接'], ['all', '全部修复']]) {
    checkHelp(`a login change interrupts ${mode} repair even when the issue row disappears`, async (page) => {
      await page.evaluate(() => window.showProxyIssue())
      await button(page, '查看并修复').click()
      await button(page, label).click()
      await page.getByText('正在修复').waitFor()
      await page.evaluate(() => window.interruptRepair())
      await button(page, '开始检测').waitFor()
      assert.deepEqual(await page.evaluate(() => window.repairs), ['proxy'])
      await page.getByRole('status').filter({ hasText: '登录状态已变化，请重新检测确认' }).waitFor()
      assert.equal(await page.getByText(/已全部修复|处理完成/).count(), 0)
    })
  }

  checkHelp('reports browser failures for both legal links in the footer', async (page) => {
    await page.evaluate(() => { window.linkFailure = '请先设置默认浏览器' })
    await button(page, '用户协议').click()
    await page.getByRole('status').filter({ hasText: '请先设置默认浏览器' }).waitFor()
    await page.evaluate(() => { window.linkFailure = 'rejected' })
    await button(page, '隐私政策').click()
    await page.getByRole('status').filter({ hasText: '网页未能打开，请重试' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.outgoing), [{ link: 'terms' }, { link: 'privacy' }])
  })

  checkHelp('opens network and update settings at their own sections', async (page) => {
    for (const [title, target] of [
      ['AI 工具安装失败', '网络设置'], ['AI 响应慢或长时间无响应', '网络设置'],
      ['无法连接网络', '网络设置'], ['更新失败或无法重启更新', '版本更新'],
    ]) {
      await button(page, title).click()
      await button(page.locator('article'), target).click()
      const settings = page.getByRole('dialog', { name: '设置' })
      await settings.waitFor()
      assert.equal(await settings.locator('nav [aria-current=page]').innerText(), target)
      await page.keyboard.press('Escape')
      await settings.waitFor({ state: 'detached' })
      await button(page, '返回帮助与客服').click()
    }
  })

  for (const kind of ['xingmang', 'legacy']) {
    checkHelp('finds and opens the short guides for ' + kind, async (page) => {
      const search = page.getByRole('textbox', { name: '搜索问题' })
      const guides = [
        ['添加内容', '怎么发送图片和文件，怎么选工作文件夹？', '输入文字'],
        ['查看命令', 'AI 询问是否允许操作，该怎么选？', '已展开'],
        ['回答失败', '回答失败或中途断了怎么办？', '重新添加附件'],
        ['移除', '怎么给对话改名、导出或移除？', '提问记录'],
        ['继续支付', '怎么充值？付款没完成怎么办？', '不要重复付款'],
        ['开票', '怎么开发票？', '修改并重新提交'],
        ['登录已过期', '登录已过期或需要重新登录', '重新选择'],
        ['官方账号', 'AI 工具用的是哪个账号？怎么更换？', '首页对话仍从当前登录账号的余额或订阅额度中扣费'],
        ['命令行工具始终安装最新版本', '怎么更新或卸载 AI 工具？', '安装或更新'],
        ['卸载星芒', '怎么卸载星芒？作品和对话还在吗？', '密钥'],
        ['导出画布', '怎么修改、放大和导出图片？', '取消选择'],
        ['移动硬盘', '画布没存上，或素材文件夹找不到', '重新检查'],
        ['诊断包', '怎么把日志和诊断报告发给客服？', '打开客服对话'],
      ]
      for (const [query, title, advice] of guides) {
        await search.fill(query)
        await button(page, title).click()
        const article = page.locator('article')
        assert.equal(await article.locator('h1').innerText(), title)
        const body = await article.innerText()
        assert.ok(body.includes(advice), title)
        if (query === '登录已过期') assert.equal(body.includes('使用备用码'), kind === 'xingmang')
        await button(page, '返回帮助与客服').click()
        assert.equal(await search.inputValue(), query)
      }
    }, kind)

    checkHelp('shows only the current password recovery route for ' + kind, async (page) => {
      await button(page, '忘记密码或无法登录').click()
      const text = await page.locator('article').innerText()
      if (kind === 'legacy') {
        assert.match(text, /在官网重置密码/)
        assert.doesNotMatch(text, /忘记密码？|粘贴|发送邮件/)
      } else {
        assert.match(text, /忘记密码？.*发送邮件/s)
        assert.match(text, /不要直接打开.*粘贴.*保存并登录/s)
        assert.doesNotMatch(text, /在官网重置密码|历史账号/)
      }
    }, kind)
  }

  checkHelp('keeps edits across article, search and diagnosis suggestions until explicitly cleared', async (page) => {
    await button(page, '提交问题').click()
    await description(page).fill('我的草稿')
    await page.getByRole('switch', { name: '附带诊断报告' }).click()
    await button(page, '截取当前页面').click()
    await screenshot(page).waitFor()
    await page.keyboard.press('Escape')
    await button(page, '已付款但余额未到账').click()
    await button(page, '未解决，联系客服').click()
    assert.equal(await description(page).inputValue(), '我的草稿')
    assert.equal(await screenshot(page).count(), 1)
    await page.keyboard.press('Escape')
    await button(page, '返回帮助与客服').click()
    await page.getByRole('textbox', { name: '搜索问题' }).fill('zzzzzz')
    await button(page, '联系客服').click()
    assert.equal(await description(page).inputValue(), '我的草稿')
    await page.keyboard.press('Escape')
    await button(page, '清空').click()
    await button(page, '重新检测').click()
    await button(page, '联系客服').click()
    assert.equal(await description(page).inputValue(), '我的草稿')
    await button(page, '复制并联系客服').click()
    await page.getByText('问题描述已复制').waitFor()
    assert.deepEqual(await page.evaluate(() => window.outgoing.at(-1)), { text: '我的草稿', topic: 'problem', reportId: null, screenshotId: 'shot' })
    await button(page, '已发送，清空草稿').click()
    await button(page, '联系客服').click()
    assert.equal(await description(page).inputValue(), '检测修复后仍有问题')
    assert.equal(await screenshot(page).count(), 0)
  })

  function pasteInto(text, kind = 'picture') {
    return text.evaluate(async (box, kind) => {
      const data = new DataTransfer()
      if (kind === 'text' || kind === 'mixed') data.setData('text/plain', '文字')
      if (kind === 'file') data.items.add(new File(['sample'], 'note.txt', { type: 'text/plain' }))
      if (kind === 'large') data.items.add(new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' }))
      if (['mixed', 'picture', 'two'].includes(kind)) {
        const png = await new Promise((resolve) => document.createElement('canvas').toBlob(resolve))
        data.items.add(new File([png], 'shot.png', { type: 'image/png' }))
        if (kind === 'two') data.items.add(new File([png], 'second.png', { type: 'image/png' }))
      }
      return !box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, kind)
  }

  checkDraft('support paste previews only one picture and never saves it with the text', async ({ page, dialog, text, shot, writes, reopen }) => {
    await text.fill('原来的文字')
    assert.equal(await pasteInto(text), true)
    await shot.waitFor()
    assert.equal(await text.inputValue(), '原来的文字')
    assert.deepEqual(await page.evaluate(() => window.outgoing), [])
    assert.equal(await pasteInto(text), true)
    assert.match(await dialog.innerText(), /已有一张|已附上.*截图/)
    assert.deepEqual(await page.evaluate(() => window.pasted), [[137, 80, 78, 71, 13, 10, 26, 10]])
    await button(dialog, '移除截图').click()
    assert.equal(await shot.count(), 0)
    await pasteInto(text)
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await reopen()
    assert.equal(await shot.count(), 1)
    assert.deepEqual(writes, [{ topic: 'problem', text: '原来的文字', includeReport: true }])
    await button(dialog, '复制并联系客服').click()
    await page.getByText('问题描述已复制').waitFor()
    assert.deepEqual(await page.evaluate(() => window.outgoing), [{ topic: 'problem', text: '原来的文字', reportId: 'current', screenshotId: 'pasted' }])
  })

  checkDraft('support paste keeps native text paste and explains rejected attachments', async ({ page, dialog, text, shot }) => {
    await text.fill('保留')
    for (const kind of ['text', 'mixed']) assert.equal(await pasteInto(text, kind), false)
    for (const [kind, reason] of [['file', /图片/], ['two', /一张/], ['large', /20 MB/]]) {
      assert.equal(await pasteInto(text, kind), true)
      assert.match(await dialog.innerText(), reason)
    }
    assert.equal(await page.evaluate(() => window.pasted?.length ?? 0), 0)
    await page.evaluate(() => { window.refusePaste = true })
    await pasteInto(text)
    await dialog.getByText('图片打不开，请重新截图').waitFor()
    assert.equal(await text.inputValue(), '保留')
    assert.equal(await shot.count(), 0)
    await button(dialog, '截取当前页面').click()
    await shot.waitFor()
    await pasteInto(text)
    assert.equal(await page.evaluate(() => window.pasted.length), 1)
    assert.equal(await shot.count(), 1)
  })

  checkDraft('support paste preserves newer edits and shares the capture lock', async ({ page, dialog, text, shot }) => {
    await page.evaluate(() => { window.slowPaste = true })
    assert.equal(await pasteInto(text), true)
    await page.waitForFunction(() => !!window.finishPaste)
    assert.equal(await button(dialog, '复制并联系客服').isDisabled(), true)
    assert.equal(await dialog.locator('.support-box button').isDisabled(), true)
    await pasteInto(text)
    await text.fill('刚刚补充的文字')
    await page.evaluate(() => window.finishPaste())
    await shot.waitFor()
    assert.equal(await page.evaluate(() => window.pasted.length), 1)
    assert.equal(await text.inputValue(), '刚刚补充的文字')
  })

  checkDraft('support paste drops a pending file read when the dialog closes', async ({ page, dialog, text, shot, reopen }) => {
    await text.fill('关窗前的文字')
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer
      File.prototype.arrayBuffer = function () {
        return new Promise((resolve) => { window.releasePicture = async () => resolve(await read.call(this)) })
      }
    })
    assert.equal(await pasteInto(text), true)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await reopen()
    await button(dialog, '截取当前页面').click()
    await shot.waitFor()
    await page.evaluate(() => window.releasePicture())
    await button(dialog, '复制并联系客服').click()
    await page.getByText('问题描述已复制').waitFor()
    assert.deepEqual(await page.evaluate(() => window.pasted ?? []), [])
    assert.equal(await page.evaluate(() => window.outgoing[0].screenshotId), 'shot')
  })

  checkHelp('retains a screenshot alone until explicitly removed', async (page) => {
    await button(page, '提交问题').click()
    await button(page, '截取当前页面').click()
    await screenshot(page).waitFor()
    await page.keyboard.press('Escape')
    await button(page, '提交问题').click()
    assert.equal(await screenshot(page).count(), 1)
    await button(page, '移除截图').click()
    await page.keyboard.press('Escape')
    await button(page, '已付款但余额未到账').click()
    await button(page, '未解决，联系客服').click()
    assert.equal(await description(page).inputValue(), '已付款但余额未到账')
    assert.equal(await screenshot(page).count(), 0)
  })

  checkDraft('signing out during recovery warns about the password and drops the question once signed in', async ({ page, dialog }) => {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '正在登录 的账号' }).click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const ask = page.getByRole('dialog', { name: '退出登录' })
    await ask.waitFor({ timeout: 5000 })
    assert.match(await ask.innerText(), /正在恢复登录.*重新输入密码/)
    assert.doesNotMatch(await ask.innerText(), /截图/)
    assert.deepEqual(await page.evaluate(() => window.accountCalls), [])
    await page.evaluate(() => window.switchSupportAccount(7))
    await page.getByRole('button', { name: '示例7 的账号' }).waitFor()
    assert.equal(await ask.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.accountCalls), [])
  }, { restoring: true })

  checkDraft('signing out during recovery asks once about the password and the support screenshot and keeps it on cancel', async ({ page, dialog, shot, reopen }) => {
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    const ask = page.getByRole('dialog', { name: '退出登录' })
    async function signOut() {
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
      await page.getByRole('button', { name: '正在登录 的账号' }).click()
      await page.getByRole('menuitem', { name: '退出登录' }).click()
      await ask.waitFor({ timeout: 5000 })
      assert.match(await ask.innerText(), /正在恢复登录.*重新输入密码/)
      assert.match(await ask.innerText(), /客服截图.*退出登录后不会保留/)
      assert.deepEqual(await page.evaluate(() => window.accountCalls), [])
    }
    await signOut()
    await ask.getByRole('button', { name: '取消' }).click()
    await reopen()
    await shot.waitFor()
    await signOut()
    await ask.getByRole('button', { name: '退出登录' }).click()
    await page.waitForFunction(() => window.accountCalls.length > 0)
    assert.deepEqual(await page.evaluate(() => window.accountCalls), ['logout'])
  }, { restoring: true })

  checkDraft('a system notification only opens diagnosis after leaving and keeps the support draft', async ({ page, dialog, text, shot, reopen }) => {
    await text.fill('保留这次说明')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.evaluate(() => window.requestPage('home'))
    await page.locator('.composer').waitFor()
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.waitFor()
    await page.evaluate(() => window.requestPage('help'))
    assert.equal(await page.locator('.composer').count(), 1)
    await page.evaluate(() => window.switchSupportAccount(7))
    await relogin.waitFor({ state: 'detached' })
    await page.keyboard.press('F1')
    await reopen()
    assert.equal(await text.inputValue(), '保留这次说明')
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.requestPage('help'))
    await page.getByRole('button', { name: '返回帮助与客服' }).waitFor()
    await page.evaluate(() => window.requestPage('home'))
    await page.locator('.composer').waitFor()
    await page.keyboard.press('F1')
    await page.getByRole('button', { name: '提交问题' }).waitFor()
  })

  checkDraft('a diagnosis notification closes support without discarding the unfinished report', async ({ page, dialog, text, reopen }) => {
    await text.fill('还要补一步')
    await page.evaluate(() => window.requestPage('help'))
    await page.getByRole('button', { name: '返回帮助与客服' }).waitFor()
    await page.locator('.xm-main').getByText('检测修复', { exact: true }).first().waitFor()
    assert.equal(await dialog.count(), 0)
    await page.getByRole('button', { name: '返回帮助与客服' }).click()
    await reopen()
    assert.equal(await text.inputValue(), '还要补一步')
  })

  checkDraft('a superseded notification cannot turn a later help visit into diagnosis', async ({ page, dialog }) => {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.requestPage('home'))
    await page.locator('.composer').waitFor()
    await page.evaluate(() => { window.requestPage('help'); window.requestPage('home') })
    await page.keyboard.press('F1')
    const home = page.getByRole('button', { name: '提交问题' })
    await home.or(page.getByRole('button', { name: '返回帮助与客服' })).first().waitFor()
    assert.equal(await home.count(), 1)
  })

  checkDraft('support guards a screenshot across pages and stops asking after removal', async ({ page, dialog, text, shot, reopen }) => {
    await text.fill('保存好的文字')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+n')
    await page.locator('.composer').waitFor()
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0, supportDraft: 'screenshot' })
    await page.evaluate(() => window.askClose())
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    await close.getByText(/客服截图/).waitFor()
    assert.doesNotMatch(await close.innerText(), /画布|个任务将停止/)
    await close.getByRole('button', { name: '取消' }).click()
    const menu = page.locator('.xm-sidebar button[aria-label="示例 的账号"]')
    await menu.click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.getByText(/客服截图.*退出登录/).waitFor()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.accountCalls), [])
    await page.keyboard.press('Escape')
    await menu.click()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /另一位/ }).click()
    const ask = page.getByRole('alertdialog', { name: '切换账号' })
    await ask.getByText(/客服截图/).waitFor()
    await ask.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await page.evaluate(() => window.accountCalls), [])
    await page.keyboard.press('Escape')
    await page.keyboard.press('F1')
    await reopen()
    await dialog.getByRole('button', { name: '移除截图' }).click()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0 })
    await menu.click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.waitForFunction(() => window.accountCalls.includes('logout'))
  })

  checkDraft('support explains which edit survives on all three expired sign-in prompts', async ({ page, dialog, text }) => {
    await text.fill('已经保存的原文')
    await page.waitForFunction(async () => (await window.readDraft(7))?.text === '已经保存的原文')
    await page.evaluate(() => { window.failSave = true })
    await text.fill('还没存上的改写')
    await page.waitForFunction(() => window.unsaved.supportDraft === 'text')
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    function checkWords(message) {
      assert.match(message, /直接重新登录原账号.*保留正在编辑的文字/)
      assert.match(message, /切换账号.*未保存的文字.*不会保留/)
      assert.doesNotMatch(message, /找回已保存的文字|复制|截图/)
    }
    checkWords(await relogin.innerText())
    for (const [button, title] of [['切换账号', '切换账号'], ['忘记密码？', '继续登录']]) {
      await relogin.getByRole('button', { name: button }).click()
      const leave = page.getByRole('dialog', { name: title })
      checkWords(await leave.innerText())
      await leave.getByRole('button', { name: '取消' }).click()
      await relogin.waitFor()
    }
    await page.evaluate(() => { window.failSave = false; window.switchSupportAccount(7) })
    await relogin.waitFor({ state: 'detached' })
    assert.equal(await text.inputValue(), '还没存上的改写')
    assert.equal(await page.evaluate(async () => (await window.readDraft(7)).text), '已经保存的原文')
    await dialog.getByRole('button', { name: '关闭' }).click()
    await page.waitForFunction(async () => (await window.readDraft(7))?.text === '还没存上的改写')
  })

  checkDraft('support tells a locked customer to sign back in before closing', async ({ page, dialog, shot }) => {
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.waitForFunction(() => window.unsaved.supportDraft === 'screenshot')
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.waitFor()
    await page.evaluate(() => window.askClose())
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    const message = await close.innerText()
    assert.match(message, /重新登录原账号/)
    assert.doesNotMatch(message, /复制/)
    assert.match(message, /客服截图.*退出星芒 AI 后不会保留/)
    await close.getByRole('button', { name: '取消' }).click()
    await relogin.waitFor()
    assert.equal(await page.evaluate(() => window.unsaved.supportDraft), 'screenshot')
  })

  for (const unsaved of [false, true]) {
    checkDraft('support removes a missing screenshot after renewal away from help with ' + (unsaved ? 'unsaved' : 'saved') + ' words', async ({ page, dialog, text, shot, reopen }) => {
      await page.evaluate((fail) => { window.failSave = fail }, unsaved)
      await text.fill('这句留着')
      await dialog.getByText('截取当前页面').click()
      await shot.waitFor()
      await page.waitForFunction((expected) => window.unsaved.supportDraft === expected, unsaved ? 'both' : 'screenshot')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
      await page.keyboard.press('Control+n')
      await page.locator('.composer').waitFor()
      await page.evaluate(() => window.expireSupport())
      const relogin = page.getByRole('dialog', { name: '重新登录' })
      await relogin.waitFor()
      await page.evaluate(() => { window.shotAvailable = false; window.switchSupportAccount(7) })
      await relogin.waitFor({ state: 'detached' })
      await page.waitForFunction((dirty) => window.unsaved.supportDraft === (dirty ? 'text' : undefined), unsaved)
      await page.evaluate(() => window.askClose())
      const close = page.getByRole('dialog', { name: '关闭窗口' })
      const message = await close.innerText()
      assert.doesNotMatch(message, /客服截图/)
      assert.equal(message.includes('未保存的文字'), unsaved)
      assert.equal(await page.evaluate(() => window.unsaved.supportDraft), unsaved ? 'text' : undefined)
      await close.getByRole('button', { name: '取消' }).click()
      await page.keyboard.press('F1')
      await reopen()
      assert.equal(await text.inputValue(), '这句留着')
      assert.equal(await shot.count(), 0)
    })
  }

  checkDraft('support updates an open close prompt when the missing image check finishes late', async ({ page, dialog, text, shot }) => {
    await page.evaluate(() => { window.failSave = true })
    await text.fill('还没保存的内容')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.expireSupport())
    await page.getByRole('dialog', { name: '重新登录' }).waitFor()
    await page.evaluate(() => { window.shotAvailable = false; window.slowReport = true; window.switchSupportAccount(7) })
    await page.waitForFunction(() => window.finishReport !== undefined)
    await page.evaluate(() => window.askClose())
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    await close.getByText(/客服截图和未保存的文字/).waitFor()
    await page.evaluate(() => window.finishReport())
    await page.waitForFunction(() => window.unsaved.supportDraft === 'text')
    await close.getByText(/客服草稿里未保存的文字/).waitFor()
    const message = await close.innerText()
    assert.doesNotMatch(message, /客服截图/)
    assert.match(message, /未保存的文字/)
  })

  checkDraft('support keeps the screenshot when renewal cannot verify it and shares the visible report', async ({ page, dialog, shot }) => {
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.waitFor()
    await page.evaluate(() => {
      window.supportReports = 0
      window.failSupportReport = true
      window.switchSupportAccount(7)
    })
    await relogin.waitFor({ state: 'detached' })
    await dialog.getByText(/报告暂时不可用/).waitFor()
    assert.equal(await page.evaluate(() => window.supportReports), 1)
    assert.equal(await page.evaluate(() => window.unsaved.supportDraft), 'screenshot')
    assert.equal(await shot.count(), 1)
  })

  checkDraft('support drops a missing screenshot on re-login without losing the edited text', async ({ page, dialog, text, shot }) => {
    await text.fill('还要复制这句')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.getByRole('button', { name: '切换账号' }).click()
    const leave = page.getByRole('dialog', { name: '切换账号' })
    await leave.getByText(/客服截图/).waitFor({ timeout: 5000 })
    await leave.getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => { window.shotAvailable = false; window.switchSupportAccount(7) })
    await relogin.waitFor({ state: 'detached' })
    await page.getByText('截图没有保留，请重新截取', { exact: true }).waitFor()
    assert.equal(await shot.count(), 0)
    assert.equal(await text.inputValue(), '还要复制这句')
    await dialog.getByText('复制并联系客服').click()
    await dialog.getByText('问题描述已复制').waitFor()
    assert.deepEqual(await page.evaluate(() => window.outgoing.map(({ text, screenshotId }) => [text, screenshotId])), [['还要复制这句', null]])
  })

  checkDraft('support explains what survives an expired login before switching accounts or resetting a password', async ({ page, dialog, text, shot }) => {
    await text.fill('存好的问题描述')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.waitForFunction(() => window.unsaved.supportDraft === 'screenshot')
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    for (const [button, title] of [['切换账号', '切换账号'], ['忘记密码？', '继续登录']]) {
      await relogin.getByRole('button', { name: button }).click()
      const leave = page.getByRole('dialog', { name: title })
      const message = await leave.innerText()
      assert.match(message, /重新登录原账号.*已保存的文字/)
      assert.match(message, /切换账号.*客服截图.*不会保留/)
      assert.match(message, /客服截图.*重新截取/)
      assert.doesNotMatch(message, /回到帮助|复制|未保存的文字/)
      await leave.getByRole('button', { name: '取消' }).click()
      await page.keyboard.press('Escape')
      await relogin.waitFor()
    }
    assert.deepEqual(await page.evaluate(() => window.accountCalls), [])
  })

  checkDraft('support distinguishes unsaved words from a missing image on the locked sign-in screen', async ({ page, dialog, text }) => {
    await page.evaluate(() => { window.failSave = true })
    await text.fill('没存下来的新编辑')
    await page.waitForFunction(() => window.unsaved.supportDraft === 'text')
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    const message = await relogin.innerText()
    assert.match(message, /重新登录原账号/)
    assert.match(message, /未保存的文字/)
    assert.doesNotMatch(message, /截图|复制|未发送的内容会保留/)
    await relogin.getByRole('button', { name: '切换账号' }).click()
    const leave = page.getByRole('dialog', { name: '切换账号' })
    assert.match(await leave.innerText(), /未保存的文字/)
    await leave.getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => window.switchSupportAccount(7))
    await relogin.waitFor({ state: 'detached' })
    await dialog.waitFor()
    assert.equal(await text.inputValue(), '没存下来的新编辑')
  })

  checkDraft('support warns about both unsaved words and the screenshot on the initial expired login dialog', async ({ page, dialog, text, shot }) => {
    await page.evaluate(() => { window.failSave = true })
    await text.fill('没存好的说明')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.waitForFunction(() => window.unsaved.supportDraft === 'both')
    await page.evaluate(() => window.expireSupport())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    const message = await relogin.innerText()
    assert.match(message, /重新登录原账号/)
    assert.match(message, /未保存的文字/)
    assert.match(message, /客服截图.*重新截取/)
    assert.doesNotMatch(message, /复制|未发送的内容会保留/)
  })

  checkDraft('support keeps a new shot when an older report arrives and clears it only if missing at copy', async ({ page, dialog, text, shot, reopen }) => {
    await page.keyboard.press('Escape')
    await page.evaluate(() => { window.slowReport = true })
    await reopen()
    await page.waitForFunction(() => window.finishReport !== undefined)
    await text.fill('新一句')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.evaluate(() => window.finishReport())
    await dialog.getByText('复制并联系客服').waitFor()
    assert.equal(await shot.count(), 1)
    await page.evaluate(() => { window.shotAvailable = false })
    await dialog.getByText('复制并联系客服').click()
    await dialog.getByText('问题描述已复制').waitFor()
    assert.match(await dialog.innerText(), /截图没有保留，请重新截取/)
    assert.equal(await page.evaluate(() => window.outgoing.length), 1)
    await dialog.getByText('返回修改').click()
    assert.equal(await shot.count(), 0)
    assert.equal(await text.inputValue(), '新一句')
  })

  checkDraft('support retries a failed tray report on focus without editing the draft again', async ({ page, dialog, shot }) => {
    await page.evaluate(() => { window.refuseReport = true })
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0 })
    await page.evaluate(() => { window.refuseReport = false; window.dispatchEvent(new Event('focus')) })
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0, supportDraft: 'screenshot' })
  })

  checkDraft('support keeps words and a screenshot after closing twice without new edits', async ({ page, dialog, text, shot, reopen }) => {
    await text.fill('写到一半')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '继续编辑' }).click()
    await dialog.getByRole('button', { name: '关闭' }).click()
    await reopen()
    assert.equal(await text.inputValue(), '写到一半')
    assert.equal(await shot.count(), 1)
    assert.deepEqual(await page.evaluate(() => window.outgoing), [])
  })

  checkDraft('support releases the tray only after the customer confirms sending the screenshot', async ({ page, dialog, text, shot, writes }) => {
    await text.fill('保留到发送')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.evaluate(() => window.switchSupportAccount(7))
    await page.locator('.xm-sidebar button[aria-label="示例7 的账号"]').waitFor()
    await dialog.getByText('复制并联系客服').click()
    await dialog.getByText('问题描述已复制').waitFor()
    assert.equal(await page.evaluate(() => window.outgoing[0].screenshotId), 'shot')
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0, supportDraft: 'screenshot' })
    await dialog.getByText('已发送，清空草稿').click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0 })
    assert.doesNotMatch(JSON.stringify(writes), /shot|data:image|本次诊断/)
  })

  checkDraft('support keeps even a screenshot alone when leaving help and returning', async ({ page, dialog, shot, reopen }) => {
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+n')
    await page.locator('.composer').waitFor()
    await page.keyboard.press('F1')
    await reopen()
    assert.equal(await shot.count(), 1)
    await page.evaluate(() => window.askClose())
    const close = page.getByRole('dialog', { name: '关闭窗口' })
    assert.match(await close.innerText(), /客服截图.*问题描述.*复制/)
    await close.getByRole('button', { name: '取消' }).click()
    await shot.waitFor()
  })

  checkDraft('support restores only the words and choices after restart and honors clearing', async ({ page, dialog, text, shot, reopen, start, writes }) => {
    await text.fill('报价\n还没写完 ')
    await dialog.getByRole('switch', { name: '附带诊断报告' }).click()
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await start()
    await reopen()
    assert.equal(await text.inputValue(), '报价\n还没写完 ')
    assert.equal(await shot.count(), 0)
    assert.equal(await dialog.getByRole('switch', { name: '附带诊断报告' }).getAttribute('aria-checked'), 'false')
    assert.deepEqual(writes.at(-1), { topic: 'problem', text: '报价\n还没写完 ', includeReport: false })
    assert.doesNotMatch(JSON.stringify(writes), /shot|data:image|本次诊断/)
    await text.fill('')
    await page.keyboard.press('Escape')
    await start()
    await reopen()
    assert.equal(await text.inputValue(), '')
    assert.deepEqual(await page.evaluate(() => window.outgoing), [])
  })

  checkDraft('support separates drafts on account changes while keeping the same login through renewal', async ({ page, text, dialog, shot, reopen }) => {
    await text.fill('第一位客户')
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.evaluate(() => window.switchSupportAccount(7))
    await page.locator('.xm-sidebar button[aria-label="示例7 的账号"]').waitFor()
    assert.equal(await text.inputValue(), '第一位客户')
    assert.equal(await shot.count(), 1)
    async function changeAccount(userId) {
      await page.evaluate((id) => window.switchSupportAccount(id), userId)
      await page.locator('.composer').waitFor()
      await page.keyboard.press('F1')
      await reopen()
    }
    await changeAccount(8)
    assert.equal(await text.inputValue(), '')
    assert.equal(await shot.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0 })
    await text.fill('第二位客户')
    await changeAccount(7)
    assert.equal(await text.inputValue(), '第一位客户')
    assert.equal(await shot.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.outgoing), [])
  })

  checkDraft('support adds a slow screenshot to the latest text even if typing continued during capture', async ({ page, text, dialog, shot, reopen }) => {
    await page.evaluate(() => { window.slowCapture = true })
    await text.fill('开头')
    await dialog.getByText('截取当前页面').click()
    await dialog.getByText('正在截取').waitFor()
    await text.fill('开头和后半句')
    await page.evaluate(() => window.finishCapture())
    await shot.waitFor()
    assert.equal(await text.inputValue(), '开头和后半句')
    await page.keyboard.press('Escape')
    await reopen()
    assert.equal(await text.inputValue(), '开头和后半句')
    assert.equal(await shot.count(), 1)
  })

  checkDraft('support reports a failed save and keeps the local edit across pages', async ({ page, text, reopen, start }) => {
    await page.evaluate(() => { window.failSave = true })
    await text.fill('留在内存')
    await page.keyboard.press('Escape')
    await page.getByText(/草稿未能保存到本机/).waitFor()
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0, supportDraft: 'text' })
    await page.keyboard.press('Control+n')
    await page.locator('.composer').waitFor()
    await page.keyboard.press('F1')
    await reopen()
    assert.equal(await text.inputValue(), '留在内存')
    await page.evaluate(() => { window.failSave = false })
    await page.keyboard.press('Escape')
    await page.getByText('内容已保留', { exact: true }).waitFor({ timeout: 3000 })
    assert.deepEqual(await page.evaluate(() => window.unsaved), { boardCount: 0 })
    await start()
    await reopen()
    assert.equal(await text.inputValue(), '留在内存')
  })

  checkDraft('support keeps an unconfirmed copy until the customer says it was sent', async ({ page, text, dialog, reopen, start }) => {
    await text.fill('尚未发送')
    await page.evaluate(() => { window.copyFails = true })
    await dialog.getByText('复制并联系客服').click()
    await dialog.getByRole('alert').waitFor()
    await page.keyboard.press('Escape')
    await reopen()
    assert.equal(await text.inputValue(), '尚未发送')
    await page.evaluate(() => { window.copyFails = false })
    await dialog.getByText('复制并联系客服').click()
    await dialog.getByText('问题描述已复制').waitFor()
    await page.keyboard.press('Escape')
    await reopen()
    assert.equal(await text.inputValue(), '尚未发送')
    await dialog.getByText('复制并联系客服').click()
    await dialog.getByRole('button', { name: '已发送，清空草稿' }).click()
    await dialog.waitFor({ state: 'detached' })
    await start()
    await reopen()
    assert.equal(await text.inputValue(), '')
  })

  async function withDiagnosis(shared, run) {
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.addInitScript(installDiagnosisHost)
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.keyboard.press('F1')
      const button = (name) => page.getByRole('button', { name, exact: true })
      await button('查看并修复').click()
      await button('20 项正常').click()
      const position = await button('导出诊断包').boundingBox()
      await page.locator('.diagnosis-body .xm-scroll-view').evaluate((view) => { view.scrollTop = view.scrollHeight })
      assert.deepEqual(await button('导出诊断包').boundingBox(), position)
      await run(page, button)
    } finally {
      await page.close()
    }
  }

  check('diagnosis opens logs and reveals the exact exported bundle after the result list scrolls', (shared) => withDiagnosis(shared, async (page, button) => {
    await button('运行日志').click()
    await page.locator('.logs-page').waitFor()
    await button('返回检测修复').click()
    await button('20 项正常').click()
    await button('导出诊断包').click()
    assert.equal(await button('正在导出').isDisabled(), true)
    await page.evaluate(() => window.finishExport({ ok: true, data: { exportId: 'bundle-1', folderLabel: '下载', count: 1 } }))
    await button('导出诊断包').waitFor()
    assert.match(await page.locator('.diagnosis-page').innerText(), /已保存到.*下载/)
    await button('打开文件夹').click()
    assert.deepEqual(await page.evaluate(() => window.diagnosisCalls), ['logs', 'export', 'bundle-1'])
    await button('导出诊断包').click()
    await page.evaluate(() => window.finishExport({ ok: true, data: { exportId: 'moved', folderLabel: '下载', count: 1 } }))
    await button('打开文件夹').click()
    await page.getByRole('alert').filter({ hasText: '导出的文件已不在原位置' }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.diagnosisCalls), ['logs', 'export', 'bundle-1', 'export', 'moved'])
  }))

  check('diagnosis keeps the export error next to the action and allows one retry', (shared) => withDiagnosis(shared, async (page, button) => {
    await button('导出诊断包').evaluate((target) => { target.click(); target.click() })
    await page.evaluate(() => window.finishExport({ ok: false, error: { code: 'WRITE_FAILED', customerMessage: '下载文件夹无法写入' } }))
    await button('导出诊断包').waitFor()
    assert.deepEqual(await page.locator('.diagnosis-page [role="alert"]').allTextContents(), ['下载文件夹无法写入'])
    assert.equal(await button('打开文件夹').count(), 0)
    await button('导出诊断包').click()
    await page.evaluate(() => window.finishExport({ ok: true, data: { exportId: 'bundle-2', folderLabel: '下载', count: 1 } }))
    await button('打开文件夹').click()
    assert.equal(await page.locator('.diagnosis-page [role="alert"]').count(), 0)
    assert.deepEqual(await page.evaluate(() => window.diagnosisCalls), ['export', 'export', 'bundle-2'])
  }))

  check('app center, help, diagnosis and logs fit 960x560, 1100x700 and 1920x1080 without sideways scrolling', async (page) => {
    const scenarios = ['应用中心', '帮助与客服1_首页', '帮助与客服2_搜索问题', '帮助与客服3_解决步骤', '检测修复1_检测中', '检测修复2_需要处理', '运行日志', '帮助与客服_深色']
    try {
      for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
        await page.setViewportSize(viewport)
        for (const scenario of scenarios) {
          await openPage(scenario)
          const problems = await page.evaluate(() => {
            const surface = document.querySelector('.page-surface')
            const { left, right } = surface.getBoundingClientRect()
            const wide = [...surface.querySelectorAll('.xm-scroll-view')].filter((view) => view.scrollWidth > view.clientWidth).length
            // 画在图里的飞鹤和缩小的作品预览本来就伸到外面。
            const outside = [...surface.querySelectorAll('button, input, h1, h2, b, p')]
              .filter((element) => !element.closest('.app-work-preview'))
              .filter((element) => { const box = element.getBoundingClientRect(); return box.width > 0 && (box.left < left - 1 || box.right > right + 1) })
              .map((element) => element.textContent || element.getAttribute('aria-label'))
            return { wide, outside, page: document.documentElement.scrollWidth > window.innerWidth }
          })
          assert.deepEqual(problems, { wide: 0, outside: [], page: false }, `${scenario} @ ${viewport.width}x${viewport.height}`)
        }
        // 客服弹窗展开报告以后最长，提交按钮仍要整个看得见。
        await openPage('帮助与客服5_联系客服_诊断报告')
        const submit = await page.getByRole('button', { name: '复制并联系客服' }).boundingBox()
        const dialog = await page.getByRole('dialog', { name: '联系客服' }).boundingBox()
        assert.equal(submit.y + submit.height <= dialog.y + dialog.height && dialog.y >= 0 && dialog.y + dialog.height <= viewport.height, true, `support dialog @ ${viewport.width}x${viewport.height}`)
      }
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 })
    }
  })

  check('the support dialog asks for a description, reports what was copied and keeps unsent text after closing', async (page) => {
    await openPage('帮助与客服1_首页')
    await page.getByRole('button', { name: '提交问题' }).click()
    const dialog = page.getByRole('dialog', { name: '联系客服' })
    const text = dialog.getByRole('textbox', { name: '问题描述' })
    assert.equal(await text.evaluate((element) => element === document.activeElement), true)

    await dialog.getByRole('button', { name: '复制并联系客服' }).click()
    assert.equal(await dialog.getByRole('alert').textContent(), '请输入问题描述')
    await text.fill('打开 Codex 没有反应')
    assert.equal(await dialog.getByRole('alert').count(), 0)

    await page.keyboard.press('Escape')
    assert.equal(await dialog.count(), 0)
    await page.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await text.inputValue(), '打开 Codex 没有反应')

    await dialog.getByRole('switch', { name: '附带诊断报告' }).click()
    await dialog.getByRole('button', { name: '复制并联系客服' }).click()
    await dialog.getByText('问题描述已复制').waitFor()
    assert.equal(await dialog.getByText('诊断报告已包含在内').count(), 0)
    assert.equal(await focusIsInside(dialog), true)
    await dialog.getByRole('button', { name: '返回修改' }).click()
    assert.equal(await text.evaluate((element) => element === document.activeElement && element.selectionStart === element.value.length), true)
    await page.keyboard.press('Escape')
  })

  checkDraft('a restored support draft survives a rejected copy without being edited again', async ({ page, dialog, text, reopen }) => {
    await page.evaluate(() => { window.rejectDescription = true })
    await text.fill('登录验证码：示例内容')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '继续编辑' }).click()
    await dialog.getByRole('button', { name: '复制并联系客服' }).click()
    await dialog.getByRole('alert').waitFor()
    assert.equal(await dialog.getByRole('alert').textContent(), '请去掉敏感信息后重新描述')
    assert.equal(await dialog.locator('.support-copied').count(), 0)
    await page.keyboard.press('Escape')
    await reopen()
    assert.equal(await text.inputValue(), '登录验证码：示例内容')
  })

  check('leaving the diagnosis page stops the remaining repairs, and a repaired item can be undone', async (page) => {
    await openPage('检测修复2_需要处理')
    await page.getByRole('button', { name: '全部修复' }).click()
    await page.getByText('正在修复').waitFor()
    assert.equal(await page.getByRole('button', { name: '重新检测' }).isDisabled(), true)
    await page.getByRole('button', { name: '返回帮助与客服' }).click()
    await page.getByText('1 项需要处理').waitFor()
    await page.waitForTimeout(1200)
    assert.equal(await page.getByText('1 项需要处理').count(), 1)

    await page.getByRole('button', { name: '查看并修复' }).click()
    await page.getByRole('button', { name: '修复：Codex 的 API Key 已失效' }).click()
    await page.getByRole('heading', { name: '未发现问题' }).waitFor()
    await page.getByRole('status').filter({ hasText: '已全部修复' }).waitFor()
    await page.getByRole('button', { name: '撤销：Codex 已重新配置' }).click()
    await page.getByRole('heading', { name: '1 项需要处理' }).waitFor()
  })

  check('help search survives opening an article and coming back, and clearing it returns the cursor', async (page) => {
    await openPage('帮助与客服1_首页')
    const search = page.getByRole('textbox', { name: '搜索问题' })
    await search.fill('连不上网')
    await page.getByRole('button', { name: '立即修复' }).waitFor()
    await page.getByRole('button', { name: '无法连接网络' }).click()
    await page.getByRole('heading', { name: '无法连接网络' }).waitFor()
    await page.getByRole('button', { name: '返回帮助与客服' }).click()
    assert.equal(await search.inputValue(), '连不上网')
    await page.getByRole('button', { name: '立即修复' }).click()
    await page.getByRole('status').filter({ hasText: '已清除当前用户失效的代理设置' }).waitFor()
    await page.getByRole('button', { name: '清空' }).click()
    assert.equal(await search.evaluate((element) => element === document.activeElement && element.value === ''), true)
  })
}
