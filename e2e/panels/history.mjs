import assert from 'node:assert/strict'
import { actionTimeoutMs } from '../harness.mjs'

function installPagedHistory(scenario) {
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const ok = data => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '尚未接入' } })
  const partial = known => new Proxy(known, { get: (target, name) => target[name] ?? unsupported })
  window.pagesRead = []
  window.xingmangUi = {
    account: partial({ getSession: async () => ok((await setup).createFakeSession()), subscribe: quiet }),
    window: partial({ getState: async () => ok((await setup).fakeWindowState), subscribe: quiet }),
    billing: partial({ subscribe: quiet }), recovery: partial({}),
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
    chat: partial({
      subscribe: quiet,
      async listProviders() {
        const { createFakeCatalog, createFakeProvider } = await setup
        return ok(createFakeCatalog([createFakeProvider('codex')]))
      },
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [] }),
      async listConversations({ cursor, providerId }) {
        // 工具一栏也读各家的列表，只有历史对话在读全部。
        if (providerId) return ok({ items: [], nextCursor: null, hasMore: false })
        const { createFakeConversation } = await setup
        const page = (id, title, nextCursor) => ok({ items: [createFakeConversation(id, { title })], nextCursor, hasMore: nextCursor !== null })
        if (!cursor) return page('one', '本月订单', 'one')
        const attempt = window.pagesRead.push(cursor)
        if (attempt === 2) await new Promise(resolve => { window.finishRetry = resolve })
        if (attempt <= 2) return { ok: false, error: { code: 'NO_ANSWER', customerMessage: '暂时无法读取' } }
        return cursor === 'one' ? page('two', '上月订单', 'two') : page('three', '更早的订单', null)
      },
    }),
  }
  if (scenario !== 'search') return

  const chat = window.xingmangUi.chat
  const listeners = new Set()
  chat.subscribe = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  window.refreshHistory = () => {
    const lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    for (const listener of listeners) listener({ type: 'account-scope-reset', sessionRevision: 2, lease })
  }
  const records = setup.then(({ createFakeConversation }) => Array.from({ length: 78 }, (_, i) =>
    createFakeConversation(`talk-${i + 1}`, {
      title: `订单记录 ${i + 1}`, pinned: i < 49 || i === 77,
      updatedAt: new Date(Date.UTC(2026, 0, 1) - i * 60_000).toISOString(),
    })))
  chat.updateConversation = async ({ conversationId, pinned }) => {
    const item = (await records).find(row => row.conversationId === conversationId)
    item.pinned = pinned
    return ok({ ...item })
  }
  chat.listConversations = async ({ cursor, providerId, limit }) => {
    if (providerId) return ok({ items: [], nextCursor: null, hasMore: false })
    const failure = { ok: false, error: { code: 'NO_ANSWER', customerMessage: '暂时无法读取' } }
    if (cursor) {
      const attempt = window.pagesRead.push(cursor)
      if (attempt === 2) await new Promise(resolve => { window.finishRetry = resolve })
      if (attempt <= 2) return failure
    } else if (window.pagesRead.length) {
      window.refreshFailed = true
      return failure
    }
    const sorted = [...await records].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
    const start = cursor ? sorted.findIndex(item => item.conversationId === cursor) + 1 : 0
    const items = sorted.slice(start, start + limit).map(item => ({ ...item }))
    const hasMore = start + items.length < sorted.length
    return ok({ items, hasMore, nextCursor: hasMore ? items.at(-1).conversationId : null })
  }
}

export default function register({ check, open, visit }) {
  const openHistory = (scenario = '历史对话') => open(scenario, '.history-card')
  const row = (page, title) => page.locator('li.history-row', { hasText: title })

  async function withPagedHistory(shared, scenario, run) {
    await openHistory()
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      page.setDefaultTimeout(actionTimeoutMs)
      const origin = new URL(shared.url()).origin
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installPagedHistory, scenario)
      await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
      const pages = page.getByRole('navigation', { name: '页面' })
      const history = pages.getByRole('button', { name: '历史对话' })
      await history.click()
      const retry = page.locator('.history').getByRole('button', { name: '重试', exact: true })
      const calls = () => page.evaluate(() => window.pagesRead)
      await run({ page, pages, history, retry, calls })
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  }

  check('a visible history footer waits for a manual retry after a page fails and resumes paging after success', async (shared) => {
    await withPagedHistory(shared, 'regular', async ({ page, pages, history, retry, calls }) => {
      await page.waitForFunction(() => window.pagesRead.length > 1 || document.querySelector('.history')?.innerText.includes('读取失败'))
      assert.deepEqual(await calls(), ['one'])
      await row(page, '本月订单').waitFor()
      await pages.getByRole('button', { name: '首页', exact: true }).click()
      await page.locator('.history').waitFor({ state: 'detached' })
      await history.click()
      await retry.waitFor()
      await page.getByLabel('搜索对话').fill('更早')
      await retry.waitFor()
      assert.equal(await page.getByText('未找到相关对话').count(), 0)
      await retry.click()
      await page.getByText('正在读取更早的对话').waitFor()
      assert.equal(await retry.count(), 0)
      await page.evaluate(() => window.finishRetry())
      await retry.waitFor()
      await page.getByLabel('搜索对话').fill('')
      assert.deepEqual(await calls(), ['one', 'one'])
      await retry.click()
      await row(page, '更早的订单').waitFor()
      assert.deepEqual(await calls(), ['one', 'one', 'one', 'two'])
      assert.equal(await page.locator('li.history-row').count(), 3)
      assert.equal(await retry.count(), 0)
    })
  })

  check('history search keeps retry after a failed refresh and finds rows passed by an unpinned cursor', async (shared) => {
    await withPagedHistory(shared, 'search', async ({ page, retry, calls }) => {
      const search = page.getByLabel('搜索对话')
      await search.fill('订单记录 78')
      await retry.waitFor()
      await row(page, '订单记录 78').hover()
      await page.getByRole('button', { name: '订单记录 78，更多' }).click()
      await page.getByRole('menuitem', { name: '取消置顶' }).click()
      await search.fill('订单记录 64')
      assert.deepEqual(await calls(), ['talk-78'])
      await retry.click()
      await page.waitForFunction(() => Boolean(window.finishRetry))
      await page.evaluate(() => window.refreshHistory())
      await page.waitForFunction(() => window.refreshFailed)
      await page.evaluate(() => window.finishRetry())
      await page.waitForFunction(() => window.pagesRead.length > 2 || document.querySelector('.history')?.innerText.includes('读取失败'))
      assert.deepEqual(await calls(), ['talk-78', 'talk-49'])
      await retry.click()
      await row(page, '订单记录 64').waitFor()
      assert.equal(await page.getByText('未找到相关对话').count(), 0)
      await search.fill('')
      await row(page, '订单记录 78').waitFor()
      assert.equal(await page.locator('li.history-row').count(), 78)
      assert.deepEqual(await calls(), ['talk-78', 'talk-49', 'talk-49'])
    })
  })

  check('history rows open from the whole row and from the keyboard, while the menu does not open the conversation', async (page) => {
    await openHistory()
    await row(page, '每日销售报表').hover()
    await page.getByRole('button', { name: '每日销售报表，更多' }).click()
    assert.equal(await page.locator('.conversation').count(), 0)
    await page.keyboard.press('Escape')
    await row(page, '小店官网').locator('.history-open').focus()
    await page.keyboard.press('Enter')
    await page.locator('.conversation').waitFor()

    await openHistory()
    const box = await row(page, '订单表格').boundingBox()
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 6)
    await page.locator('.conversation').waitFor()
  })

  check('opening a conversation puts the cursor in the input unless the keyboard is already somewhere else', async (page) => {
    await openHistory()
    await row(page, '订单表格').locator('.history-open').click()
    await page.locator('.conversation textarea').waitFor()
    await page.keyboard.type('abc')
    assert.equal(await page.locator('.conversation textarea').inputValue(), 'abc')

    await openHistory()
    // 点开的同时焦点已经在左侧栏上，不能被抢走。
    await page.locator('.xm-nav-item').first().focus()
    await row(page, '订单表格').locator('.history-open').evaluate((element) => element.click())
    await page.locator('.conversation textarea').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('xm-nav-item')), true)
  })

  check('renaming saves on Enter, ignores Enter while composing, and gives up on Escape', async (page) => {
    await openHistory()
    async function rename(title) {
      await row(page, title).hover()
      await page.getByRole('button', { name: `${title}，更多` }).click()
      await page.getByRole('menuitem', { name: '重命名' }).click()
      return page.getByLabel('对话名称')
    }
    let input = await rename('订单表格')
    await input.fill('十二月订单')
    await input.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })))
    assert.equal(await input.count(), 1)
    await input.press('Enter')
    await row(page, '十二月订单').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '十二月订单')

    input = await rename('十二月订单')
    await input.fill('不要的名字')
    await input.press('Escape')
    await row(page, '十二月订单').waitFor()
    assert.equal(await row(page, '不要的名字').count(), 0)
  })

  check('removing asks first and is not offered while the conversation is running, and filters, search and AI narrow the list together', async (page) => {
    await openHistory()
    const count = () => page.locator('li.history-row').count()
    await row(page, '照片整理').hover()
    await page.getByRole('button', { name: '照片整理，更多' }).click()
    await page.getByRole('menuitem', { name: '从列表移除' }).click()
    // 光标先落在“取消”上，按得太快也不会移走。
    await page.getByRole('dialog', { name: '从列表移除' }).getByText('不会删除 Claude Code 中的记录').waitFor()
    await page.keyboard.press('Enter')
    assert.equal(await count(), 9)
    for (const unfinished of ['每日销售报表', '陶艺课预约']) {
      await page.getByRole('button', { name: `${unfinished}，更多` }).focus()
      await page.keyboard.press('Enter')
      assert.equal(await page.getByRole('menuitem', { name: '从列表移除' }).getAttribute('aria-disabled'), 'true', unfinished)
      await page.keyboard.press('Escape')
    }

    await page.getByRole('radio', { name: '进行中' }).click()
    assert.equal(await count(), 2)
    await page.getByRole('radio', { name: '全部' }).click()
    await page.getByLabel('搜索对话').fill('订单')
    assert.equal(await count(), 2)
    await page.getByRole('button', { name: '全部 AI' }).click()
    await page.getByRole('menuitemradio', { name: 'Claude Code' }).click()
    await page.getByText('未找到相关对话').waitFor()
  })

  check('removing the last conversation of the chosen AI goes back to all AIs', async (page) => {
    await openHistory()
    async function remove(title) {
      await row(page, title).hover()
      await page.getByRole('button', { name: `${title}，更多` }).click()
      await page.getByRole('menuitem', { name: '从列表移除' }).click()
      await page.getByRole('button', { name: '移除', exact: true }).click()
    }
    await page.getByRole('button', { name: '全部 AI' }).click()
    await page.getByRole('menuitemradio', { name: 'DeepSeek' }).click()
    assert.equal(await page.locator('li.history-row').count(), 2)
    await remove('订单表格')
    await remove('录入订单')
    assert.equal(await page.locator('li.history-row').count(), 7)
    await page.getByRole('button', { name: '全部 AI' }).waitFor()
  })

  check('history fits a 960x560 window and every row can be reached', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openHistory()
    await row(page, '录入订单').locator('.history-open').focus()
    const result = await page.evaluate(() => {
      const last = document.querySelector('li.history-row:last-child').getBoundingClientRect()
      return { sideways: document.documentElement.scrollWidth > innerWidth, bottom: last.bottom <= innerHeight + 1, outside: [...document.querySelectorAll('.history button, .history input')].filter((element) => element.getBoundingClientRect().right > innerWidth).length }
    })
    assert.deepEqual(result, { sideways: false, bottom: true, outside: 0 })
  })
}
