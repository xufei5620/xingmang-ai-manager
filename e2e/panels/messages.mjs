import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { preprocessCSS, resolveConfig } from 'vite'

// 在正式页面里打开消息，列表和公告正文只来自这里的假主程序。
function installMessageHost({ platform, remote, remotePaused }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (methods) => new Proxy({ subscribe: quiet, ...methods }, {
    get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '未接入', retryable: false } })),
  })
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 },
    account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' }, capabilities: { accountKind: 'xingmang' },
  }
  const common = { category: 'announcement', detail: '', at: new Date().toISOString(), unread: true }
  const items = [
    ...(remote ? [{ ...common, id: 'r', title: '手机遥控已打开', detail: '可以在右下角图标里关掉', source: 'settings', target: { kind: 'notice' } }] : []),
    ...(remotePaused ? [{ ...common, id: 'r', title: '手机遥控在这个版本暂时不可用', detail: '原来的绑定都还在', source: 'settings', target: { kind: 'notice' } }] : []),
    { ...common, id: 's', title: '隐私提醒', source: 'settings', target: { kind: 'settings', section: 'privacy' } },
    { ...common, id: 'a', title: '示例通知', source: 'announcements', target: { kind: 'announcement', announcementId: 'a' } },
  ]
  const snapshot = () => ({ categories: ['announcement', 'waiting'], items, unreadCount: items.filter((item) => item.unread).length })
  const listeners = new Set()
  const domains = {
    messages: service({
      getSnapshot: async () => ok(snapshot()),
      takeRequested: async () => ok({ target: null }),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async markRead({ id }) {
        const item = items.find((item) => item.id === id)
        // 真消息中心只收走「这个版本暂时不可用」那条，「手机遥控已打开」看过还留着。
        if (remotePaused && item.id === 'r') items.splice(items.indexOf(item), 1)
        else item.unread = false
        for (const listener of listeners) listener({ type: 'changed', sessionRevision: 1, snapshot: snapshot() })
        return ok(snapshot())
      },
    }),
    announcements: service({
      getSnapshot: async () => ok({ items: [], unreadCount: 0, popupId: null, loaded: true }),
      open: async ({ id }) => ok({
        announcement: { id, kind: 'announcement', title: '示例通知', publishedAt: null, preview: '', endsAt: null, unread: true, muted: false },
        sections: [{ title: '第一段', text: '这是模拟正文。'.repeat(160) }, { title: '第二段', text: 'x'.repeat(100) + '\n最后一行' }],
        image: null,
      }),
    }),
    settings: service({ getSettings: async () => ok({
      settings: { sendErrorReports: true, shareUsageStatistics: true, largeText: true, reduceMotion: true },
      pendingRestart: [], unavailable: [], instructions: '',
    }) }),
    deviceData: service({ getStorageUsage: async () => ok({ parts: [] }), listBackups: async () => ok({ backups: [], limit: 200 }) }),
    appCenter: service({ listApps: async () => ok([{ appId: 'mail', inMyApps: false, availability: { status: 'available' } }]) }),
    mail: service({}),
  }
  window.xingmangUi = {
    window: service({ getState: async () => ok({ platform, maximized: false, theme: 'light' }) }),
    account: service({ getSession: async () => ok(session) }),
    billing: service({}), recovery: service({}),
    chat: service({ listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
  }
}

export default function register({ check, open, visit }) {
  check('the bell leads to every message, one kind can be shown alone, and a message opens what it is about', async (page) => {
    await open('首页5_消息', '.xm-messages-all')
    await page.getByRole('button', { name: '查看全部消息' }).click()
    await page.locator('.message-center').waitFor()
    assert.equal(await page.locator('.message-center-row').count(), 10)
    assert.equal(await page.locator('.message-center-row').getByRole('img', { name: '未读' }).count(), 2)

    await page.getByRole('radio', { name: '账单' }).click()
    assert.deepEqual(await page.locator('.message-center-row b').allTextContents(), ['充值成功', '返利到账'])
    await page.getByRole('radio', { name: '待确认' }).click()
    await page.locator('.message-center-row').click()
    await page.locator('.conversation').waitFor()
  })

  check('marking everything read clears the dots and turns the button off', async (page) => {
    await open('首页_消息中心', '.message-center-row')
    const button = page.getByRole('button', { name: '全部标为已读' })
    await button.click()
    assert.equal(await page.getByRole('img', { name: '未读' }).count(), 0)
    assert.equal(await button.isDisabled(), true)
  })

  function checkHost(name, platform, run, { remote = false, remotePaused = false } = {}) {
    check(name, async (shared) => {
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      try {
        await page.route('**/*', (route) => {
          const url = new URL(route.request().url())
          const local = url.hostname === '127.0.0.1' && (route.request().isNavigationRequest() || url.origin === new URL(page.url()).origin)
          return local ? route.continue() : route.abort()
        })
        await page.addInitScript(installMessageHost, { platform, remote, remotePaused })
        await visit(page, '/xingmang/panels/host/index.html', 'button[aria-label^="消息，"]')
        await run(page)
        assert.deepEqual(errors, [])
      } finally {
        await page.close()
      }
    })
  }

  checkHost('reading the remote pause notice stays in the message center', 'windows', async (page) => {
    await page.getByRole('button', { name: '消息，3 条未读' }).click()
    const bell = page.locator('.host-messages')
    const title = '手机遥控在这个版本暂时不可用'
    const detail = '原来的绑定都还在'
    for (const text of [title, detail]) {
      const line = bell.getByText(text, { exact: true })
      await line.waitFor()
      assert.equal(await line.evaluate((node) => node.scrollWidth <= node.clientWidth), true, text)
    }
    await page.getByRole('button', { name: '查看全部消息' }).click()
    const center = page.locator('.message-center')
    await center.getByText(detail, { exact: true }).waitFor()
    await center.getByText(title, { exact: true }).click()
    await page.getByRole('button', { name: '消息，2 条未读' }).waitFor()
    assert.equal(await center.isVisible(), true)
    assert.equal(await center.getByText(title, { exact: true }).count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 0)
  }, { remotePaused: true })

  checkHost('Tab reaches the account and Enter lands on an actionable item in the menu', 'macos', async (page) => {
    const account = page.locator('.xm-sidebar .account')
    await page.locator('.xm-brand').focus()
    const stops = await page.locator('.xm-sidebar button').count()
    for (let i = 0; i < stops; i++) {
      await page.keyboard.press('Tab')
      if (await account.evaluate((button) => document.activeElement === button)) break
    }
    assert.equal(await account.evaluate((button) => button.matches(':focus-visible')), true)
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu', { name: '账号' })
    await menu.waitFor()
    assert.equal(await menu.locator('button:focus-visible').count(), 1)
    await page.keyboard.press('Shift+Tab')
    assert.equal(await menu.getByRole('menuitem', { name: '退出登录' }).evaluate((item) => item === document.activeElement), true)
    await page.keyboard.press('Escape')
    assert.equal(await account.evaluate((button) => document.activeElement === button), true)
  })

  checkHost('Command+K opens settings and cancelling a search restores the original focus', 'macos', async (page) => {
    const apps = page.getByRole('button', { name: '应用中心' })
    await apps.focus()
    await page.keyboard.press('Meta+k')
    const search = page.getByRole('combobox')
    await search.fill('设置')
    // 设置里的每一项也搜得到，「设置」本身只有一条，而且排第一。
    const found = await page.getByRole('option').allTextContents()
    assert.equal(found[0], '设置')
    assert.equal(found.filter((label) => label === '设置').length, 1)
    await search.press('Escape')
    assert.equal(await apps.evaluate((entry) => entry === document.activeElement), true)
    await page.keyboard.press('Meta+k')
    await search.fill('设置')
    await search.press('Enter')
    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.waitFor()
    assert.equal(await dialog.evaluate((element) => element.contains(document.activeElement)), true)
  })

  checkHost('choosing a page by keyboard moves focus off the old sidebar entry and into the destination', 'macos', async (page) => {
    await page.locator('.xm-sidebar [aria-current]').focus()
    await page.keyboard.press('Meta+k')
    const search = page.getByRole('combobox')
    await search.fill('应用中心')
    await search.press('Enter')
    await page.locator('.app-center-body').waitFor()
    assert.equal(await page.locator('.xm-main').evaluate((main) => main.contains(document.activeElement)), true)
    await page.keyboard.press('Tab')
    assert.equal(await page.locator('.xm-main').evaluate((main) => main.contains(document.activeElement)), true)
  })

  checkHost('Escape closes the inner dialog first and then goes back from the message center', 'macos', async (page) => {
    await page.getByRole('button', { name: '应用中心' }).click()
    await page.locator('.app-center-body').waitFor()
    await page.getByRole('button', { name: /^消息/ }).click()
    await page.getByRole('button', { name: '查看全部消息' }).click()
    const center = page.locator('.message-center')
    await center.getByText('隐私提醒', { exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.waitFor()
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'detached' })
    await page.keyboard.press('Shift+Escape')
    await page.evaluate(() => {
      for (const init of [{ isComposing: true }, { repeat: true }, { defaultPrevented: true }]) {
        const event = new KeyboardEvent('keydown', { key: 'Escape', ...init, bubbles: true, cancelable: true })
        if (init.defaultPrevented) event.preventDefault()
        document.activeElement.dispatchEvent(event)
      }
    })
    assert.equal(await center.count(), 1)
    await page.keyboard.press('Escape')
    await page.locator('.app-center-body').waitFor({ timeout: 3000 })
    assert.equal(await center.count(), 0)
  })

  checkHost('a remote notice tells where to turn it off and marks read without leaving messages', 'windows', async (page) => {
    await page.getByRole('button', { name: '消息，3 条未读' }).click()
    await page.getByText('可以在右下角图标里关掉', { exact: true }).waitFor()
    await page.getByRole('button', { name: '查看全部消息' }).click()
    const row = page.locator('.message-center-row').filter({ hasText: '手机遥控已打开' })
    await row.getByText('可以在右下角图标里关掉', { exact: true }).waitFor()
    await row.click()
    await page.getByRole('button', { name: '消息，2 条未读' }).waitFor()
    assert.equal(await row.isVisible(), true)
    assert.equal(await row.getByRole('img', { name: '未读' }).count(), 0)
    await page.getByRole('radio', { name: '公告' }).click()
    assert.deepEqual(await page.locator('.message-center-row b').allTextContents(), ['示例通知'])
  }, { remote: true })

  checkHost('closing privacy settings returns to the page behind the bell or the message center', 'macos', async (page) => {
    await page.getByRole('button', { name: '应用中心' }).click()
    await page.locator('.app-center-body').waitFor()
    for (const origin of ['.app-center-body', '.message-center']) {
      await page.getByRole('button', { name: /^消息/ }).click()
      if (origin === '.message-center') await page.getByRole('button', { name: '查看全部消息' }).click()
      await page.getByText('隐私提醒', { exact: true }).click()
      const settings = page.getByRole('dialog', { name: '设置' })
      await settings.getByRole('heading', { name: '数据隐私' }).waitFor()
      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      await settings.waitFor({ state: 'detached' })
      await page.locator(origin).waitFor()
      await page.getByRole('button', { name: '消息，1 条未读' }).waitFor()
      assert.equal(await page.locator('.host-messages').count(), 0)
    }
    await page.getByRole('radio', { name: '公告' }).click()
    assert.deepEqual(await page.locator('.message-center-row b').allTextContents(), ['示例通知'])
    await page.getByRole('radio', { name: '全部', exact: true }).click()
    assert.deepEqual(await page.locator('.message-center-row b').allTextContents(), ['隐私提醒', '示例通知'])
  })

  checkHost('a long announcement scrolls above its action even with large text in a small window', 'windows', async (page) => {
    // 共用的测试服务器不编译大字样式。用正式配置处理这一份，确认量到的是放大后的字。
    const panels = resolve(import.meta.dirname, '../../xingmang/panels')
    const file = resolve(panels, 'styles/dialog.css')
    const config = await resolveConfig({ configFile: resolve(panels, 'vite.config.ts'), logLevel: 'silent' }, 'build')
    const { code } = await preprocessCSS(await readFile(file, 'utf8'), file, config)
    await page.addStyleTag({ content: code })
    await page.getByRole('button', { name: /^消息/ }).click()
    await page.getByText('示例通知', { exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '示例通知' })
    await dialog.getByText('最后一行', { exact: false }).waitFor()
    assert.equal(await dialog.locator('section p').first().evaluate((p) => getComputedStyle(p).fontSize), '16px')
    const layout = await dialog.evaluate((root) => {
      const last = root.querySelector('section:last-of-type p')
      const button = root.querySelector('.xm-button')
      let scroll = last.parentElement
      while (scroll !== root && getComputedStyle(scroll).overflowY !== 'auto') scroll = scroll.parentElement
      const action = button.getBoundingClientRect()
      const bounds = scroll.getBoundingClientRect()
      scroll.scrollTop = scroll.scrollHeight
      return {
        scrolled: scroll.scrollTop > 0,
        separate: bounds.bottom <= action.top + 1,
        wrapped: scroll.scrollWidth <= scroll.clientWidth + 1,
        readable: last.getBoundingClientRect().bottom <= bounds.bottom + 1 && last.getBoundingClientRect().bottom > bounds.top,
        reachable: action.bottom <= innerHeight && action.top === button.getBoundingClientRect().top,
      }
    })
    assert.deepEqual(layout, { scrolled: true, separate: true, wrapped: true, readable: true, reachable: true })
    const body = dialog.getByRole('region', { name: '公告正文' })
    await body.press('Home')
    await page.waitForFunction(() => document.querySelector('.xm-announcement-body')?.scrollTop === 0)
    await dialog.getByRole('button', { name: '知道了' }).click()
    await dialog.waitFor({ state: 'detached' })
  })
}
