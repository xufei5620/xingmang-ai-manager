import assert from 'node:assert/strict'
import path from 'node:path'
import { before, after, test } from 'node:test'
import react from '@vitejs/plugin-react'
import { chromium } from '@playwright/test'
import { createFixtureServer } from '../../../../e2e/harness.mjs'
import { openFixturePage, waitForFixtureMount } from '../../../../e2e/fixture-readiness.mjs'

let server, browser, origin
before(async () => {
  ;({ server, origin } = await createFixtureServer({ root: path.resolve('.'), configFile: false, plugins: [react()], logLevel: 'error' }))
  browser = await chromium.launch({ executablePath: process.env.XINGMANG_E2E_CHROMIUM || undefined })
})
after(async () => { await browser?.close(); await server?.close() })

async function open(query = '', beforeNavigation) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
  await page.route('**/*', (route) => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  await beforeNavigation?.(page)
  await openFixturePage(page, `${origin}/src/renderer-v2/testing/app.html${query ? `?${query}` : ''}`,
    (timeout) => waitForFixtureMount(page, { timeout, what: 'the keyboard fixture', ready: () => Boolean(window.v2Test) && Boolean(document.querySelector('.v2-nav-item')) }),
    { label: 'keyboard fixture' })
  return page
}
async function clean(page) {
  assert.deepEqual(await page.evaluate(() => window.v2Test.errors), [])
  assert.deepEqual(await page.evaluate(() => window.v2Test.unexpected), [])
}
function focused(page) {
  return page.evaluate(() => {
    const element = document.activeElement
    return { id: element?.id ?? '', testId: element?.getAttribute('data-testid') ?? '', insideMain: Boolean(element?.closest('main')) }
  })
}
async function focusLandsInMain(page) {
  await page.waitForFunction(() => document.activeElement?.id === 'v2-main')
}

test('the skip link is the first stop, only shows while focused, and moves focus into the page', async () => {
  const page = await open()
  try {
    const skip = page.getByTestId('shell-skip-to-content')
    const hidden = await skip.boundingBox()
    assert.ok(hidden && hidden.width <= 1 && hidden.height <= 1, 'the link takes no visible space until it is focused')
    await page.keyboard.press('Tab')
    assert.equal((await focused(page)).testId, 'shell-skip-to-content')
    const shown = await skip.boundingBox()
    assert.ok(shown && shown.width > 100 && shown.height > 20, 'a focused skip link is visible')
    await page.keyboard.press('Enter')
    await focusLandsInMain(page)
    assert.equal(new URL(page.url()).hash, '', 'skipping does not rewrite the address')
    await page.keyboard.press('Tab')
    assert.equal((await focused(page)).insideMain, true, 'the next Tab continues inside the page, not the sidebar')
    await clean(page)
  } finally { await page.close() }
})

test('switching pages from the sidebar with the keyboard moves focus to the new page and announces it', async () => {
  const page = await open()
  try {
    await page.getByTestId('nav-settings').focus()
    await page.keyboard.press('Enter')
    await page.getByTestId('page-settings').waitFor()
    await focusLandsInMain(page)
    assert.equal(await page.getByTestId('shell-page-announcement').textContent(), '已切换到设置')
    await page.keyboard.press('Tab')
    assert.equal((await focused(page)).insideMain, true)

    await page.getByTestId('nav-home').focus()
    await page.keyboard.press('Enter')
    await focusLandsInMain(page)
    assert.equal(await page.getByTestId('shell-page-announcement').textContent(), '已切换到首页')
    await clean(page)
  } finally { await page.close() }
})

test('a page chosen from the command palette also receives focus once the palette closes', async () => {
  const page = await open()
  try {
    await page.keyboard.press('Control+k')
    const search = page.getByRole('searchbox', { name: '搜索或跳转' })
    await search.waitFor()
    await search.fill('设置')
    await page.keyboard.press('Enter')
    await page.getByTestId('page-settings').waitFor()
    await focusLandsInMain(page)
    assert.equal(await page.getByTestId('shell-page-announcement').textContent(), '已切换到设置')
    await clean(page)
  } finally { await page.close() }
})

test('the first full-text query loads tutorials on demand and accepts Enter while the text is arriving', async () => {
  let release, delay = false, requests = 0
  const blocked = new Promise((resolve) => { release = resolve })
  const page = await open('', (fixture) => fixture.route(origin + '/src/renderer-v2/registry/tutorials.ts*', async (route) => {
    requests++
    if (delay) await blocked
    await route.continue()
  }))
  try {
    await page.keyboard.press('Control+k')
    const search = page.getByRole('searchbox', { name: '搜索或跳转' })
    await search.fill('/ 设置')
    await page.getByTestId('command-result-page:settings').waitFor()
    await search.fill('> 检查')
    await page.getByTestId('command-result-action:check').waitFor()
    assert.equal(requests, 0, 'the home page, empty palette and filtered commands do not need tutorial bodies')
    delay = true
    await search.fill('请勿合盖')
    await page.locator('[role=listbox][aria-busy=true]').waitFor({ state: 'attached' })
    await page.keyboard.press('Enter')
    assert.equal(await page.getByTestId('command-search-tutorial').count(), 0, 'do not report no matches before checking the text')
    release()
    await page.getByTestId('tutorial-article').waitFor()
    assert.equal(requests, 1)
    assert.equal(await page.getByTestId('command-palette').count(), 0)
    await clean(page)
  } finally { release(); await page.close() }
})

test('a pending tutorial Enter cannot navigate after the query changes or the palette closes', async () => {
  const page = await open()
  let release
  const blocked = new Promise((resolve) => { release = resolve })
  try {
    await page.route(origin + '/src/renderer-v2/registry/tutorials.ts*', async (route) => { await blocked; await route.continue() })
    const search = page.getByRole('searchbox', { name: '搜索或跳转' })
    for (const close of [true, false]) {
      await page.keyboard.press('Control+k')
      await search.fill('请勿合盖')
      await page.locator('[role=listbox][aria-busy=true]').waitFor({ state: 'attached' })
      await page.keyboard.press('Enter')
      if (close) {
        await page.keyboard.press('Escape')
        await page.getByTestId('command-palette').waitFor({ state: 'detached' })
      }
    }
    await search.fill('设置')
    release()
    await page.getByTestId('command-group-tutorial').waitFor()
    assert.equal(await page.getByTestId('command-result-page:settings').isVisible(), true)
    assert.equal(await page.getByTestId('page-home').isVisible(), true)
    await page.keyboard.press('Escape')
    await clean(page)
  } finally { release(); await page.close() }
})

test('the command palette finds tutorials by the problem and hands unmatched text to the tutorial search', async () => {
  const page = await open()
  try {
    await page.keyboard.press('Control+k')
    const search = page.getByRole('searchbox', { name: '搜索或跳转' })
    await search.waitFor()
    await search.fill('打不开')
    const first = page.getByTestId('command-palette').getByRole('option').first()
    assert.match(await first.getAttribute('aria-label'), /^教程 · /)
    await page.getByTestId('command-group-tutorial').waitFor()
    await page.keyboard.press('Enter')
    await page.getByTestId('page-tutorial').waitFor()
    assert.equal(await page.getByTestId('command-palette').count(), 0)

    await page.keyboard.press('Control+k')
    await search.fill('qqqq')
    assert.equal(await page.getByTestId('command-palette').getByRole('option').count(), 0)
    await page.getByText('未找到与「qqqq」相关的内容').waitFor()
    await page.getByTestId('command-search-tutorial').click()
    await page.getByTestId('page-tutorial').waitFor()
    // 教程页上一步已经开着，页面出现时新的搜索词可能还没落进输入框，要等它落进去。
    await page.waitForFunction(() => document.querySelector('[data-testid="tutorial-search"]')?.value === 'qqqq')
    await clean(page)
  } finally { await page.close() }
})

function visibleInSidebar(page, testId) {
  return page.evaluate((id) => {
    const element = document.querySelector(`[data-testid="${id}"]`)
    const nav = document.querySelector('.v2-sidebar-nav')
    const scroll = document.querySelector('.v2-sidebar-scroll')
    if (!element || !nav || !scroll) return false
    const box = element.getBoundingClientRect()
    const clip = element.closest('.v2-sidebar-scroll') ? scroll.getBoundingClientRect() : nav.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return box.top >= clip.top - 1 && box.bottom <= clip.bottom + 1 && Boolean(hit && element.contains(hit))
  }, testId)
}

// 「更多」里的几页在 v4 各有了去处（游戏加速、备份、更新并进设置，安装卸载拆到首页和检查页），
// 「更多」跟着去掉了（第 10 批）。加了画布、视频剪辑以后，「充值」也钉在下面、「设置」上面（「充值改」）。
test('on a short screen 充值 and Settings stay pinned in view and the list above them scrolls', async () => {
  const page = await open()
  try {
    // 1280×720 屏幕、1920×1080 开 150% 缩放时，窗口里能给侧栏的高度大约就这么多。
    await page.setViewportSize({ width: 1280, height: 672 })
    assert.equal(await visibleInSidebar(page, 'nav-settings'), true, 'nav-settings is not cut off below the fold')
    assert.equal(await visibleInSidebar(page, 'nav-recharge'), true, 'nav-recharge is not cut off below the fold')
    assert.deepEqual(await page.getByTestId('sidebar-pinned').locator('[data-testid^="nav-"]').evaluateAll((items) => items.map((item) => item.dataset.testid)),
      ['nav-recharge', 'nav-settings'], '充值 and 设置 sit in the pinned part, nothing else does')
    for (const id of ['nav-more', 'nav-maintenance', 'nav-acceleration', 'nav-backups', 'nav-updates'])
      assert.equal(await page.getByTestId(id).count(), 0, `${id} is gone from the sidebar`)
    // 上面那段放不下了自己滚，下沿渐隐，看得出还有。0.2.25 精选、外接工具、技能、插件合成一行「插件」以后，
    // 这一列在 672 高里整列放得下、不用滚。同一版里「聊天」「画布」「视频剪辑」又并成一行「创作」，再少两行：
    // 量过是 500 以下才滚（Mac 顶上让三个点，520 就滚），滚动这一半在 440 高里核。
    await page.setViewportSize({ width: 1280, height: 440 })
    await page.waitForFunction(() => document.querySelector('.v2-sidebar-scroll')?.getAttribute('data-fade') === 'bottom')
    await page.getByTestId('sidebar-scroll').evaluate((element) => { element.scrollTop = element.scrollHeight })
    await page.waitForFunction(() => document.querySelector('.v2-sidebar-scroll')?.getAttribute('data-fade') === 'top')
    assert.equal(await visibleInSidebar(page, 'nav-feedback'), true, 'the last page in the list scrolls into view')
    assert.equal(await visibleInSidebar(page, 'nav-settings'), true, 'nav-settings stays in view after scrolling')
    assert.equal(await visibleInSidebar(page, 'nav-recharge'), true, 'nav-recharge stays in view after scrolling')
    await clean(page)
  } finally { await page.close() }
})

// yoyo 2026-11-06 报：加了画布和视频剪辑以后侧栏「充值」容易看不见。原来它排在最下面那组第一个，
// 窗口逻辑高 586 时 Windows 上半截压在渐隐下，Mac 顶上还要让红黄绿三个点，整个滚了出去。
test('the 充值 entry stays in view on a short window on both systems', async () => {
  for (const os of ['windows', 'mac']) {
    const page = await open(os === 'mac' ? 'os=mac' : '')
    try {
      await page.setViewportSize({ width: 1280, height: 586 })
      // 0.2.25 侧栏少了四行以后，586 高里 Windows 那边整列放得下、不再渐隐，只等钉住的那段落到窗口里。
      await page.waitForFunction((height) => window.innerHeight === height
        && (document.querySelector('[data-testid="sidebar-pinned"]')?.getBoundingClientRect().bottom ?? Infinity) <= height, 586)
      assert.equal(await visibleInSidebar(page, 'nav-recharge'), true, `${os}: nav-recharge is in view and not covered`)
      assert.equal(await visibleInSidebar(page, 'nav-settings'), true, `${os}: nav-settings is in view and not covered`)
      await clean(page)
    } finally { await page.close() }
  }
})

test('the command palette has no title bar, stays put while the results change and shows the keys to use', async () => {
  const page = await open()
  try {
    await page.keyboard.press('Control+k')
    const palette = page.getByRole('dialog', { name: '搜索或跳转', exact: true })
    await palette.waitFor()
    assert.equal(await palette.locator('[data-modal-close]').count(), 0, 'Esc and clicking outside close it; no close button')
    // v4：底下一行是三个键帽，输入框右边还有一个 Esc 键帽。
    assert.deepEqual(await palette.getByTestId('command-hint').locator('kbd').allTextContents(), ['↑↓', 'Enter', 'Esc'])
    assert.equal(await palette.getByTestId('command-hint').textContent(), '↑↓选择Enter打开Esc关闭')
    assert.equal(await palette.locator('.v2-command-esc').textContent(), 'Esc')
    assert.equal(Math.round((await palette.boundingBox()).width), 560)
    const search = palette.getByRole('searchbox', { name: '搜索或跳转' })
    assert.equal(await search.getAttribute('placeholder'), '输入页面、工具或操作，比如「充值」')
    // 什么都没输时先列常用操作，再列各页。
    assert.deepEqual(await palette.locator('.v2-command-group').allTextContents(), ['操作', '页面'])
    const top = (await palette.boundingBox()).y
    await search.fill('通知')
    await palette.getByRole('option').first().waitFor()
    assert.equal((await palette.boundingBox()).y, top, 'more results grow the box downwards only')
    await search.fill('qqqq')
    await page.getByText('未找到与「qqqq」相关的内容').waitFor()
    assert.equal((await palette.boundingBox()).y, top, 'fewer results do not move the box either')
    // 输入搜索词后按 1 次 Esc 直接关闭命令面板（与底部「Esc 关闭」提示一致），不再被原生 search 清空吞掉第一下。
    await page.keyboard.press('Escape')
    await page.getByTestId('command-palette').waitFor({ state: 'detached' })
    await clean(page)
  } finally { await page.close() }
})

test('a single setting found from the command palette opens its group and points at that row', async () => {
  const page = await open()
  try {
    await page.keyboard.press('Control+k')
    const search = page.getByRole('searchbox', { name: '搜索或跳转' })
    await search.fill('收不到通知')
    const first = page.getByTestId('command-palette').getByRole('option').first()
    assert.equal(await first.getAttribute('aria-label'), '设置 · 消息通知 › 桌面通知')
    await page.keyboard.press('Enter')
    await page.getByTestId('page-settings').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-anchor="desktop-notifications"]')?.getAttribute('data-anchor-focus') === 'true')
    assert.equal(await page.getByTestId('page-settings').getByRole('tab', { name: '消息通知', exact: true }).getAttribute('aria-selected'), 'true')
    const row = await page.locator('[data-anchor="desktop-notifications"]').boundingBox()
    const viewport = page.viewportSize()
    assert.ok(row && row.y >= 0 && row.y + row.height <= viewport.height, 'the row is scrolled into view')
    // 亮一下就收，不一直挂着。
    await page.waitForFunction(() => !document.querySelector('[data-anchor="desktop-notifications"]')?.hasAttribute('data-anchor-focus'), null, { timeout: 5000 })

    // 再搜一次别组的一行：设置页已经开着，也要翻过去。
    await page.keyboard.press('Control+k')
    await search.fill('开机')
    const launch = page.getByTestId('command-palette').getByRole('option', { name: '设置 · 启动关闭 › 开机自动启动', exact: true })
    await launch.click()
    await page.waitForFunction(() => document.querySelector('[data-anchor="launch-at-login"]')?.getAttribute('data-anchor-focus') === 'true')
    assert.equal(await page.getByTestId('page-settings').getByRole('tab', { name: '启动关闭', exact: true }).getAttribute('aria-selected'), 'true')
    await clean(page)
  } finally { await page.close() }
})

test('a setting found from the command palette stays in view when settings was left scrolled down', async () => {
  const page = await open()
  try {
    await page.setViewportSize({ width: 1280, height: 600 })
    await page.getByTestId('nav-settings').click()
    await page.locator('[data-anchor="theme"]').waitFor()
    const main = page.getByTestId('page-viewport')
    await main.evaluate((element) => { element.scrollTop = element.scrollHeight })
    assert.ok(await main.evaluate((element) => element.scrollTop) > 100, 'the settings page is taller than the window')
    await page.getByTestId('nav-home').click()
    await page.getByTestId('page-home').waitFor()
    // 设置页重新打开时还在读设置、高度不够，外壳会等它长高再滚回上次的位置；翻到那一行之后不能再被拽回去。
    await page.keyboard.press('Control+k')
    await page.getByRole('searchbox', { name: '搜索或跳转' }).fill('主题')
    await page.getByTestId('command-palette').getByRole('option', { name: '设置 · 外观显示 › 主题', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('[data-anchor="theme"]')?.getAttribute('data-anchor-focus') === 'true')
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 200)))))
    const row = await page.locator('[data-anchor="theme"]').boundingBox()
    assert.ok(row && row.y >= 0 && row.y + row.height <= 600, `the row stays in view (y=${row?.y})`)
    await clean(page)
  } finally { await page.close() }
})

test('switch account found from the command palette lands on the current-login bar of the overview, also from another tab', async () => {
  const page = await open()
  try {
    await page.keyboard.press('Control+k')
    await page.getByRole('searchbox', { name: '搜索或跳转' }).fill('切换账号')
    await page.getByTestId('command-palette').getByRole('option', { name: '个人中心 · 切换账号', exact: true }).click()
    await page.getByTestId('page-account').waitFor()
    await page.waitForFunction(() => document.querySelector('[data-testid="page-account"] [data-anchor="switch-account"]')?.getAttribute('data-anchor-focus') === 'true')
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'account-switch')
    assert.equal(await page.getByTestId('account-tabs').getByRole('tab', { name: '账号概览', exact: true }).getAttribute('aria-selected'), 'true')

    // 停在别的页签时再搜一次：「切换账号」在账号概览底下那条「当前登录」上，切回概览再翻到它。
    await page.getByTestId('account-tabs').getByRole('tab', { name: '账号安全', exact: true }).click()
    await page.waitForFunction(() => !document.querySelector('[data-anchor="switch-account"]')?.hasAttribute('data-anchor-focus'), null, { timeout: 5000 })
    await page.keyboard.press('Control+k')
    await page.getByRole('searchbox', { name: '搜索或跳转' }).fill('换账号')
    await page.getByTestId('command-palette').getByRole('option', { name: '个人中心 · 切换账号', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('[data-anchor="switch-account"]')?.getAttribute('data-anchor-focus') === 'true')
    assert.equal(await page.getByTestId('account-tabs').getByRole('tab', { name: '账号概览', exact: true }).getAttribute('aria-selected'), 'true')
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'account-switch')
    assert.deepEqual(await page.evaluate(() => window.v2Test.errors), [])
  } finally { await page.close() }
})

// KB-5：「创作」页去过一次就藏着挂在正文最前面，它的「搜索做过的东西」永远排第一；原来按「/」取的是它，
// 聚焦不上又把「/」吞了，别的页按「/」都没反应。
async function pressSlashFromPage(page) {
  await page.getByTestId('page-viewport').focus()
  await page.evaluate(() => {
    window.slashPrevented = null
    window.addEventListener('keydown', (event) => { if (event.key === '/') window.slashPrevented = event.defaultPrevented }, { once: true })
  })
  await page.keyboard.press('/')
  return page.evaluate(() => ({
    testId: document.activeElement?.getAttribute('data-testid') ?? '',
    label: document.activeElement?.getAttribute('aria-label') ?? '',
    id: document.activeElement?.id ?? '',
    value: document.activeElement instanceof HTMLInputElement ? document.activeElement.value : null,
    prevented: window.slashPrevented,
  }))
}

test('pressing / focuses the search box of the page in front, also after the chat page was opened once', async () => {
  const page = await open()
  try {
    await page.getByTestId('nav-chat').click()
    await page.getByTestId('chat-conversation-search').waitFor()
    assert.deepEqual(await pressSlashFromPage(page), { testId: 'chat-conversation-search', label: '搜索做过的东西', id: '', value: '', prevented: true })

    await page.getByTestId('nav-tutorial').click()
    await page.getByTestId('page-tutorial').waitFor()
    await page.getByTestId('page-chat').waitFor({ state: 'hidden' })
    assert.deepEqual(await pressSlashFromPage(page), { testId: 'tutorial-search', label: '搜索教程', id: '', value: '', prevented: true })

    await page.getByTestId('nav-settings').click()
    await page.getByTestId('page-settings').waitFor()
    const settings = await pressSlashFromPage(page)
    assert.equal(settings.label, '搜索设置')
    assert.equal(settings.value, '', 'the / is not typed into the box')

    // 首页没有搜索框：焦点不动，「/」也不吞。
    await page.getByTestId('nav-home').click()
    await page.getByTestId('page-home').waitFor()
    assert.deepEqual(await pressSlashFromPage(page), { testId: 'page-viewport', label: '', id: 'v2-main', value: null, prevented: false })
    await clean(page)
  } finally { await page.close() }
})

test('a / typed while a menu is open stays with the menu', async () => {
  const page = await open()
  try {
    await page.getByTestId('nav-chat').click()
    await page.getByTestId('chat-conversation-search').waitFor()
    await page.getByTestId('chat-model').click()
    const menu = page.getByRole('menu', { name: '模型', exact: true })
    await menu.waitFor()
    await page.waitForFunction(() => Boolean(document.activeElement?.closest('[role="menu"]')))
    await page.keyboard.press('/')
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="menu"]'))), true, 'focus is still inside the menu')
    assert.equal(await menu.isVisible(), true)
    assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'chat-conversation-search')
    await clean(page)
  } finally { await page.close() }
})

test('collapsing and expanding the sidebar from the keyboard keeps focus on the toggle', async () => {
  const page = await open()
  try {
    await page.getByTestId('sidebar-collapse').focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('.v2-shell')?.classList.contains('sidebar-collapsed'))
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '展开侧栏')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => !document.querySelector('.v2-shell')?.classList.contains('sidebar-collapsed'))
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '收起侧栏')
    await clean(page)
  } finally { await page.close() }
})
