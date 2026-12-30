import assert from 'node:assert/strict'

// 用正式页面接住还没完成的请求。让几下点击落在同一个调用栈里，不能只靠下一帧的灰色按钮。
async function mount(page, open, kind) {
  // 冷启动时资源记录可能塞满浏览器的计时缓冲，直接记下这一页实际用的两份模块地址。
  const urls = {}
  function remember(request) {
    const url = request.url()
    if (/\/deps\/react\.js\?/.test(url)) urls.react = url
    if (/\/deps\/react-dom_client\.js\?/.test(url)) urls.dom = url
  }
  page.on('request', remember)
  try {
    await open('首页')
  } finally {
    page.off('request', remember)
  }
  await page.evaluate(async ({ kind, urls }) => {
    const { default: React } = await import(urls.react)
    const { default: ReactDom } = await import(urls.dom)
    const { OverlayRootContext } = await import('/xingmang/panels/ui/Popover.tsx')
    const ok = data => ({ ok: true, data })
    const work = window.repeatWork = { calls: [], notices: [] }
    const showToast = ({ text }) => work.notices.push(text)
    const hold = (input) => {
      work.calls.push(input)
      return new Promise(resolve => { work.finish = resolve })
    }
    const place = document.createElement('div')
    place.id = 'repeat'
    place.className = 'xm-app'
    place.style.cssText = 'position:fixed;inset:0;z-index:9999;background:white;display:flex;flex-direction:column'
    const overlay = document.createElement('div')
    overlay.className = 'xm-overlay-root'
    document.body.append(place)
    const root = ReactDom.createRoot(place)
    let content
    if (kind === 'usage') {
      const { usageSettings } = await import('/xingmang/panels/host/settings/billing/UsageSettings.tsx')
      const { buildUsageOverview, queryUsage, billingToday } = await import('/xingmang/panels/fixtures/billing.ts')
      const { defaultUsageFilter } = await import('/xingmang/panels/pages/settings/usage/usage-view.ts')
      const span = { from: '2026-12-17', to: billingToday }
      const usage = {
        getOverview: async () => ok(buildUsageOverview(span, false)),
        listRequests: async () => ok(queryUsage({ ...defaultUsageFilter, view: 'requests' }, span, false)),
        exportRecords: hold,
      }
      content = usageSettings.render({ showToast, domains: { usage } })
    } else if (kind === 'history') {
      const { HostHistory } = await import('/xingmang/panels/host/chat/HostHistory.tsx')
      const items = ['海报', '短片'].map(title => ({
        providerId: 'codex', title, conversationId: title, updatedAt: new Date().toISOString(), runState: 'idle',
      }))
      const state = { providers: [], conversations: {}, list: { status: 'ready', items, nextCursor: null } }
      content = React.createElement(HostHistory, { state, others: [], chat: { exportConversation: hold } })
    } else {
      const { skillsPage } = await import('/xingmang/panels/host/pages/SkillsPage.tsx')
      const overview = { ready: true, hasTools: true, problems: [], items: [] }
      const skills = {
        getOverview: async () => ok(overview),
        subscribe(listener) { work.changed = importing => listener({ type: 'changed', overview: { ...overview, importing } }); return () => {} },
        importSkill: hold,
      }
      content = skillsPage.render({ domains: { skills }, openFeatures: new Set(), showToast })
    }
    // 弹出菜单跟正式外壳一样，挂在页面内容之外。
    const shell = document.createElement('div')
    shell.className = 'xm-app'
    shell.style.cssText = 'position:fixed;inset:0;z-index:10000;pointer-events:none'
    shell.append(overlay)
    document.body.append(shell)
    root.render(React.createElement(OverlayRootContext.Provider, { value: overlay }, content))
  }, { kind, urls })
  return page.locator('#repeat')
}

async function repeatClick(button) {
  await button.evaluate(element => {
    for (let i = 0; i < 5; i++) element.click()
  })
}

export default function register({ check, open }) {
  check('rapid clicks on usage export send one request until the dialog is dismissed', async (page) => {
    const view = await mount(page, open, 'usage')
    await view.getByRole('radio', { name: '使用记录' }).click()
    const button = view.locator('.rec-export')
    await view.locator('.rec-export:enabled').waitFor()
    await repeatClick(button)
    assert.equal(await page.evaluate(() => window.repeatWork.calls.length), 1)
    assert.equal(await button.isDisabled(), true)
    await view.getByText('正在导出', { exact: true }).waitFor()
    await view.getByRole('radio', { name: '概览' }).click()
    await view.getByRole('radio', { name: '使用记录' }).click()
    await view.getByText('正在导出', { exact: true }).waitFor()
    await page.evaluate(() => window.repeatWork.finish({ ok: true, data: { saved: false, reason: 'canceled' } }))
    await button.click()
    assert.equal(await page.evaluate(() => window.repeatWork.calls.length), 2)
    await page.evaluate(() => window.repeatWork.finish({ ok: true, data: { saved: true, fileName: '用量.csv', rowCount: 2 } }))
    await page.waitForFunction(() => window.repeatWork.notices.length > 0)
    assert.deepEqual(await page.evaluate(() => window.repeatWork.notices), ['已导出 2 条，文件名 用量.csv'])
  })

  check('rapid clicks on history export only lock the selected conversation, even after filtering', async (page) => {
    const view = await mount(page, open, 'history')
    const more = name => view.getByRole('button', { name: name + '，更多' })
    const action = page.getByRole('menuitem', { name: '导出对话' })
    await more('海报').click()
    await repeatClick(action)
    assert.deepEqual(await page.evaluate(() => window.repeatWork.calls), ['海报'])
    const filter = view.getByRole('searchbox')
    await filter.fill('短片')
    await more('短片').click()
    assert.equal(await action.isEnabled(), true)
    await page.keyboard.press('Escape')
    await filter.clear()
    await view.locator('.history-row', { hasText: '海报' }).getByText('正在导出').waitFor()
    await more('海报').click()
    assert.equal(await page.getByRole('menuitem', { name: '正在导出' }).isDisabled(), true)
    await page.evaluate(() => window.repeatWork.finish())
    await action.click()
    assert.deepEqual(await page.evaluate(() => window.repeatWork.calls), ['海报', '海报'])
    await page.evaluate(() => window.repeatWork.finish())
  })

  check('rapid clicks on skill import cannot queue another file picker or installation', async (page) => {
    const view = await mount(page, open, 'skills')
    const customize = view.getByRole('button', { name: '自定义' })
    await customize.click()
    await repeatClick(page.getByRole('menuitem', { name: '从文件夹导入' }))
    assert.deepEqual(await page.evaluate(() => window.repeatWork.calls), [{ from: 'folder' }])
    await page.evaluate(() => {
      window.repeatWork.changed(true)
      window.repeatWork.finish({ ok: true, data: { started: true } })
    })
    await view.getByRole('button', { name: '正在导入' }).click()
    const zip = page.getByRole('menuitem', { name: '从压缩包导入' })
    assert.equal(await zip.isDisabled(), true)
    assert.equal(await page.getByRole('menuitem', { name: '连接外部服务（MCP）' }).isEnabled(), true)
    await page.evaluate(() => window.repeatWork.changed(false))
    await zip.click()
    assert.deepEqual(await page.evaluate(() => window.repeatWork.calls), [{ from: 'folder' }, { from: 'archive' }])
    await page.evaluate(() => window.repeatWork.finish({ ok: true, data: { started: false } }))
    await customize.waitFor()
  })
}
