import assert from 'node:assert/strict'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

// 正式入口配本地假主程序。只把文字交给页面外的临时存档，重开时没有原来的截图。
function installSupportHost() {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED' } })) })
  let session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 },
    account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  }
  const listeners = new Set()
  window.switchSupportAccount = (userId) => {
    const sessionRevision = session.sessionRevision + 1
    session = { ...session, sessionRevision, lease: { siteId: 'xm', userId, sessionRevision }, account: { ...session.account, userId, displayName: '示例' + userId } }
    for (const listener of listeners) listener({ type: 'session-changed', sessionRevision, session })
  }
  window.outgoing = []
  const diagnostics = service({
    subscribe: quiet,
    getSupportContact: async () => ok({ accountLines: [] }),
    getServiceStatus: async () => ok({ maintenance: false }),
    createSupportReport: async () => ok({ reportId: 'current', report: '本次诊断' }),
    captureWindow: async () => {
      if (window.slowCapture) await new Promise((resolve) => { window.finishCapture = resolve })
      return ok({ screenshotId: 'shot', dataUrl: document.createElement('canvas').toDataURL() })
    },
    getSupportDraft: async () => ok(await window.readDraft(session.lease.userId)),
    saveSupportDraft: async (draft) => {
      if (window.failSave) return { ok: false, error: { code: 'WRITE_FAILED' } }
      await window.writeDraft(session.lease.userId, draft)
      return ok({ saved: true })
    },
    copySupportMessage: async (message) => {
      window.outgoing.push(message)
      return window.copyFails ? { ok: false, error: { customerMessage: '复制失败' } } : ok({ screenshotIncluded: !!message.screenshotId })
    },
    openLink: async (link) => { window.outgoing.push(link); return ok({ opened: true }) },
  })
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(session), subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: session.lease.userId }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: { list: async () => ok({ ready: ['diagnostics'], failed: [] }), forSession: () => ({ diagnostics }) },
  }
}

export default function register({ check, open, visit }) {
  const openPage = (scenario) => open(scenario, '.page-surface')

  function checkDraft(name, run) {
    check(name, async (shared) => {
      await openPage('帮助与客服1_首页')
      const origin = new URL(shared.url()).origin
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      const writes = []
      const byAccount = new Map()
      try {
        await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await page.exposeFunction('readDraft', (owner) => byAccount.get(owner) ?? null)
        await page.exposeFunction('writeDraft', (owner, value) => {
          byAccount.set(owner, value.text ? value : null)
          writes.push(value)
        })
        await page.addInitScript(installSupportHost)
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
        await reopen()
        await run({ page, dialog, text, shot, reopen, start, writes })
      } finally {
        await page.close()
      }
    })
  }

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

  checkDraft('support keeps even a screenshot alone when leaving help and returning', async ({ page, dialog, shot, reopen }) => {
    await dialog.getByText('截取当前页面').click()
    await shot.waitFor()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+n')
    await page.locator('.composer').waitFor()
    await page.keyboard.press('F1')
    await reopen()
    assert.equal(await shot.count(), 1)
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
    await page.keyboard.press('Control+n')
    await page.locator('.composer').waitFor()
    await page.keyboard.press('F1')
    await reopen()
    assert.equal(await text.inputValue(), '留在内存')
    await page.evaluate(() => { window.failSave = false })
    await page.keyboard.press('Escape')
    await page.getByText('内容已保留', { exact: true }).waitFor({ timeout: 3000 })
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
    await page.getByRole('status').filter({ hasText: '已清除失效的代理设置' }).waitFor()
    await page.getByRole('button', { name: '清空' }).click()
    assert.equal(await search.evaluate((element) => element === document.activeElement && element.value === ''), true)
  })
}
