import assert from 'node:assert/strict'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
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
