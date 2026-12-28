import assert from 'node:assert/strict'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

function installHelpHost(accountKind) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const unavailable = async () => ({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '暂不可用', retryable: false } })
  const service = (known) => new Proxy(known, { get: (target, key) => target[key] ?? unavailable })
  const owner = { siteId: accountKind === 'legacy' ? 'api' : 'xm', userId: 7 }
  const session = {
    authenticated: true, sessionRevision: 1, lease: { ...owner, sessionRevision: 1 },
    account: { userId: 7, username: 'demo', displayName: '示例', group: null },
    capabilities: { accountKind }, pendingTwoFactor: null, expiredNotice: null, restoring: null,
  }
  const domains = {
    diagnostics: service({
      subscribe: quiet,
      getCheckState: async () => ok({ revision: 1, run: { status: 'done', total: 1, finishedAt: new Date().toISOString() }, issues: [], fixed: [{ id: 'node', label: '已安装', undoable: false }], optional: [], healthy: [] }),
      startCheck: async () => ok({}),
      createSupportReport: async () => ok({ reportId: 'local', report: '模拟报告' }),
      captureWindow: async () => ok({ screenshotId: 'shot', dataUrl: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E' }),
      copySupportMessage: async (message) => {
        window.copiedSupport = message
        return ok({ screenshotIncluded: message.screenshotId !== null })
      },
    }),
    settings: service({ subscribe: quiet }),
    updates: service({ subscribe: quiet }),
  }
  window.xingmangUi = {
    window: service({ getState: async () => ok({ platform: 'windows', theme: 'light', maximized: false }), subscribe: quiet }),
    account: service({ getSession: async () => ok(session), subscribe: quiet }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
  }
}

export default function register({ check, open, visit }) {
  const openPage = (scenario) => open(scenario, '.page-surface')
  const checkHelp = (name, run, kind = 'xingmang') => check('help host: ' + name, async (shared) => {
    const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
    try {
      await page.route('**/*', (route) => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
      await page.addInitScript(installHelpHost, kind)
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.keyboard.press('F1')
      await page.locator('.help-page').waitFor()
      await run(page)
    } finally {
      await page.close()
    }
  })

  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const description = (page) => page.getByRole('textbox', { name: '问题描述' })
  const screenshot = (page) => page.getByRole('img', { name: '已附上的截图' })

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

  checkHelp('keeps edits across article, search and diagnosis suggestions until copied', async (page) => {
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
    assert.deepEqual(await page.evaluate(() => window.copiedSupport), { text: '我的草稿', topic: 'problem', reportId: null, screenshotId: 'shot' })
    await page.keyboard.press('Escape')
    await button(page, '联系客服').click()
    assert.equal(await description(page).inputValue(), '检测修复后仍有问题')
    assert.equal(await screenshot(page).count(), 0)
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
