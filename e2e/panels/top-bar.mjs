import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'
import { actionTimeoutMs } from '../harness.mjs'

const windows = [[1440, 900], [1280, 800], [960, 560]]

function boxOf(locator) {
  return locator.evaluate((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect()
    return { left, right, top, bottom }
  })
}

export default function register({ check, open, visit }) {
  for (const [width, height] of windows) {
    check(`the announcement, the bell and the window buttons share the top bar without touching at ${width}x${height}`, async (page) => {
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await open('顶部栏1_公告')
      const news = page.locator('.xm-topbar-news')
      const main = await boxOf(page.locator('main.xm-main'))
      const short = await boxOf(news)
      // 短的那种居中，对着主面板的中间。
      if (width > 1000) assert.ok(Math.abs((short.left + short.right) / 2 - (main.left + main.right + 8) / 2) < 6, JSON.stringify({ short, main }))
      await news.locator('.text > span').evaluate((element) => { element.textContent = '系统维护期间部分功能暂停使用，恢复以后不用重新登录，'.repeat(6) })
      const [bar, long, bell, controls] = await Promise.all(['.xm-topbar', '.xm-topbar-news', '.xm-topbar-bell', '.xm-topbar .xm-window-controls'].map((selector) => boxOf(page.locator(selector))))
      const measured = JSON.stringify({ bar, long, bell, controls, main })
      assert.ok(long.left >= bar.left && long.right <= bell.left && bell.right <= controls.left && controls.right <= width, measured)
      assert.ok([long, bell, controls].every(({ top, bottom }) => top >= 0 && bottom <= bar.bottom) && bar.bottom <= main.top, measured)
      await news.getByRole('button', { name: '关闭这条公告' }).click()
      assert.equal(await news.count(), 0)
      await page.getByRole('button', { name: /^消息/ }).click()
      const panel = await boxOf(page.getByRole('menu', { name: '消息' }))
      assert.ok(panel.top >= bar.bottom && panel.right <= width && panel.bottom <= height, JSON.stringify({ panel, bar }))
    })
  }

  for (const [width, height] of windows) {
    for (const platform of ['windows', 'macos']) {
      check(`the version stays in the bottom right corner and the restart stays in reach at ${width}x${height} on ${platform}`, async (page) => {
        await page.setViewportSize({ width, height })
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await visit(page, `/xingmang/panels/preview/index.html?platform=${platform}&scenario=${encodeURIComponent('顶部栏2_公告和更新')}`, '.xm-versionbar button')
        const version = page.getByRole('button', { name: '版本 1.0.0' })
        const [corner, main, sidebar] = await Promise.all([version, page.locator('main.xm-main'), page.locator('.xm-sidebar')].map(boxOf))
        assert.ok(corner.top >= main.bottom && corner.bottom <= height && corner.right <= width && corner.right > width - 24, JSON.stringify({ corner, main }))
        const restart = page.getByRole('button', { name: '重启更新到 1.0.1' })
        const row = await boxOf(restart)
        assert.ok(row.left >= sidebar.left && row.right <= sidebar.right && row.bottom <= height, JSON.stringify({ row, sidebar }))
        await restart.click({ trial: true })
        // 收成图标以后字没有了，停上去要说清是哪一版。
        if (width < 1180) {
          await restart.hover()
          await page.locator('.xm-tooltip').getByText('重启更新到 1.0.1').waitFor()
        }
        await version.click()
        await page.getByRole('dialog', { name: '设置' }).getByRole('heading', { name: '版本更新' }).waitFor()
      })
    }
  }

  // 系统按固定的屏幕像素把三个按钮画在左上角：从 (16, 14) 起，三个 14 像素的圆，隔 6 像素。窗口放大时页面会跟着变大，不放大时最挤。
  check('nothing on the page sits under the three window buttons macOS draws', async (page) => {
    for (const [width, height] of windows) {
      await page.setViewportSize({ width, height })
      for (const scenario of ['首页1_首页', '应用2_无限画布', 'AI智能体']) {
        await visit(page, `/xingmang/panels/preview/index.html?platform=macos&scenario=${encodeURIComponent(scenario)}`, '.xm-topbar')
        await page.waitForTimeout(350)
        const covered = await page.evaluate(() => {
          const lights = { left: 12, top: 10, right: 74, bottom: 32 }
          return [...document.querySelectorAll('main, button, img, input')].flatMap((element) => {
            const box = element.getBoundingClientRect()
            const apart = box.width === 0 || box.left >= lights.right || box.right <= lights.left || box.top >= lights.bottom || box.bottom <= lights.top
            return apart ? [] : [element.getAttribute('aria-label') ?? element.className ?? element.tagName]
          })
        })
        assert.deepEqual(covered, [], `${scenario} ${width}x${height}`)
      }
    }
  })

  check('in full screen on a Mac the brand moves up to the top, where the window buttons used to be', async (page) => {
    await open('首页1_首页')
    await openFixturePage(page, new URL('/xingmang/panels/preview/home-host.html', page.url()).href,
      (timeout) => page.locator('.xm-topbar').waitFor({ timeout }), { label: 'full screen host' })
    for (const [width, height] of [[1440, 900], [960, 560]]) {
      await page.setViewportSize({ width, height })
      const tops = []
      for (const fullScreen of [false, true, false]) {
        await page.evaluate((value) => window.homeHost.setFullScreen(value), fullScreen)
        await page.waitForFunction((value) => document.querySelector('.xm-app[data-platform="macos"]')?.hasAttribute('data-full-screen') === value, fullScreen)
        tops.push((await boxOf(page.locator('.xm-brand-row'))).top)
      }
      const bar = await boxOf(page.locator('.xm-topbar'))
      assert.deepEqual(tops, [bar.bottom, 0, bar.bottom], `${width}x${height}`)
    }
  })

  async function openHost(page) {
    await open('首页1_首页')
    await openFixturePage(page, new URL('/xingmang/panels/preview/apps-host.html', page.url()).href,
      (timeout) => page.locator('.xm-topbar').waitFor({ timeout }), { label: 'top bar host' })
  }
  const announce = (page, title, popup) => page.evaluate(([name, pops]) => window.appsHost.announce(name, pops), [title, popup])
  const opened = (page) => page.evaluate(() => window.appsHost.calls.filter(([name]) => name === 'announcement').map(([, id]) => id))
  const news = (page) => page.locator('.xm-topbar-news')

  async function withPromo(shared, run) {
    // 模拟时间只属于这一个窗口。主程序不再推列表，跟断网时一样。
    const page = await shared.context().browser().newPage()
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      page.setDefaultTimeout(actionTimeoutMs)
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url())
        const local = url.hostname === '127.0.0.1' && (route.request().isNavigationRequest() || url.origin === new URL(page.url()).origin)
        return local ? route.continue() : route.abort()
      })
      await page.clock.install({ time: new Date('2026-12-29T00:00:00Z') })
      await visit(page, '/xingmang/panels/preview/apps-host.html?promo', '.xm-topbar')
      await page.clock.pauseAt(new Date('2026-12-29T01:00:00Z'))
      const sale = { id: 'one', kind: 'recharge', endsAt: '2026-12-29T01:01:00Z', preview: '活动仍在进行' }
      const publish = (popup, change = {}) => page.evaluate(([pops, item]) => {
        window.appsHost.announce('充值活动', pops, item)
      }, [popup, { ...sale, ...change }])
      await run(page, publish)
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  }

  check('the top bar expires a promo offline without dropping an ordinary announcement', (shared) => withPromo(shared, async (page, publish) => {
    await announce(page, '普通公告')
    await publish(false)
    await news(page).getByText('充值活动').waitFor()
    await page.clock.fastForward(59_999)
    assert.equal(await news(page).count(), 1)
    await page.clock.fastForward(1)
    await news(page).waitFor({ state: 'detached' })
    assert.deepEqual(await opened(page), [])
    await announce(page, '维护说明')
    await page.clock.fastForward(120_000)
    await news(page).getByText('维护说明').waitFor()
  }))

  check('an earlier deadline replaces an open promo even when its title and preview stay the same', (shared) => withPromo(shared, async (page, publish) => {
    await publish(false)
    await news(page).getByText('充值活动').click()
    await page.getByRole('dialog').getByRole('button', { name: '去充值' }).waitFor()
    await publish(false, { endsAt: '2026-12-29T01:00:10Z', unread: false })
    await page.getByText('这条公告已更新，请重新打开').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.deepEqual(await opened(page), ['one'])
  }))

  check('a click on wake checks the deadline before the timer has fired', (shared) => withPromo(shared, async (page, publish) => {
    await publish(false)
    await news(page).getByText('充值活动').click()
    const recharge = page.getByRole('dialog').getByRole('button', { name: '去充值' })
    await recharge.evaluate((button) => {
      const now = Date.now
      try {
        Date.now = () => now() + 60_000
        button.click()
      } finally {
        Date.now = now
      }
    })
    await page.locator('.xm-announcement').waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('dialog', { name: '设置' }).count(), 0)
    // 对照：同一个窗口内，尚未截止的活动能打开充值设置。
    await publish(false, { id: 'next' })
    await news(page).getByText('充值活动').click()
    await recharge.click()
    await page.getByRole('dialog', { name: '设置' }).waitFor()
  }))

  check('a same-id cancellation beats a click before the old button leaves the screen', (shared) => withPromo(shared, async (page, publish) => {
    await publish(false)
    await news(page).getByText('充值活动').click()
    await page.getByRole('dialog').getByRole('button', { name: '去充值' }).evaluate((button) => {
      window.appsHost.announce('充值活动已取消', false, { id: 'one', unread: false })
      button.click()
    })
    await page.getByText('这条公告已更新，请重新打开').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
  }))

  for (const popup of [false, true]) {
    const source = popup ? 'automatic' : 'top bar'
    check(`an open ${source} announcement loses its recharge action at the deadline offline`, (shared) => withPromo(shared, async (page, publish) => {
      await publish(popup)
      if (!popup) await news(page).getByText('充值活动').click()
      const dialog = page.getByRole('dialog')
      const recharge = dialog.getByRole('button', { name: '去充值' })
      await recharge.waitFor()
      await page.clock.fastForward(59_999)
      assert.equal(await recharge.count(), 1)
      await page.clock.fastForward(1)
      await dialog.getByRole('button', { name: '知道了' }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.deepEqual(await opened(page), ['one'])
    }))

    check(`an edited ${source} promo cannot show the old text or recharge action after a late picture`, (shared) => withPromo(shared, async (page, publish) => {
      await page.evaluate(() => window.appsHost.pictureHangs(true))
      await publish(popup)
      if (!popup) await news(page).getByText('充值活动').click()
      await page.waitForFunction(() => window.appsHost.calls.some(([name]) => name === 'announcement'))
      await publish(false, { title: '充值活动已取消', kind: 'announcement', preview: '请留意后续通知', endsAt: null, unread: false })
      await page.evaluate(() => window.appsHost.pictureHangs(false))
      await page.getByText('这条公告已更新，请重新打开').waitFor()
      assert.equal(await page.getByRole('dialog').count(), 0)
      assert.deepEqual(await opened(page), ['one'])
    }))
  }

  check('an announcement can be read from the top bar, and is gone from it afterwards', async (page) => {
    await openHost(page)
    await announce(page, '系统维护通知')
    await news(page).getByRole('button', { name: '系统维护通知' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('活动到 1 月 3 日截止。').waitFor()
    assert.deepEqual(await opened(page), ['系统维护通知'])
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await news(page).count(), 0)
    // 那一行没了，键盘接着从旁边的铃铛走，不从窗口左上角重新开始。
    assert.equal(await page.locator('.xm-topbar-bell').evaluate((bell) => bell === document.activeElement), true)
  })

  check('closing an announcement counts as read and does not open it or bring up an older one', async (page) => {
    await openHost(page)
    await announce(page, '早一点的公告')
    await announce(page, '新的公告')
    await news(page).getByRole('button', { name: '新的公告' }).waitFor()
    await news(page).getByRole('button', { name: '关闭这条公告' }).click()
    await news(page).waitFor({ state: 'detached' })
    assert.deepEqual(await opened(page), ['新的公告'])
    assert.equal(await page.getByRole('dialog').count(), 0)
    // 又来一条新的，照样摆出来。
    await announce(page, '更新的公告')
    await news(page).getByRole('button', { name: '更新的公告' }).waitFor()
  })

  const withdraw = (page) => page.evaluate(() => window.appsHost.withdraw())
  const hangPicture = (page, hangs) => page.evaluate(async (value) => {
    window.appsHost.pictureHangs(value)
    await new Promise((resolve) => { setTimeout(resolve, 50) })
  }, hangs)

  check('an announcement that was taken down closes itself, and a late picture does not bring it back', async (page) => {
    await openHost(page)
    await announce(page, '充值活动')
    await hangPicture(page, true)
    await news(page).getByRole('button', { name: '充值活动' }).click()
    await withdraw(page)
    await page.getByText('这条公告已经撤下').waitFor()
    await hangPicture(page, false)
    assert.equal(await page.getByRole('dialog').count(), 0)
    // 正在看的时候撤下也一样。
    for (const popup of [false, true]) {
      await announce(page, '充值活动', popup)
      if (!popup) await news(page).getByRole('button', { name: '充值活动' }).click()
      await page.getByRole('dialog').getByText('活动到 1 月 3 日截止。').waitFor()
      await withdraw(page)
      await page.getByRole('dialog').waitFor({ state: 'detached' })
    }
    // 撤下以后又发的新公告照样看得到。
    await announce(page, '新的活动')
    await news(page).getByRole('button', { name: '新的活动' }).click()
    await page.getByRole('dialog').getByText('活动到 1 月 3 日截止。').waitFor()
  })

  check('an announcement closed while it is still loading does not open later', async (page) => {
    await openHost(page)
    await announce(page, '充值活动')
    await page.evaluate(() => { window.appsHost.readMarkHangs = true })
    await hangPicture(page, true)
    await news(page).getByRole('button', { name: '充值活动' }).click()
    await news(page).getByRole('button', { name: '关闭这条公告' }).click()
    await news(page).waitFor({ state: 'detached' })
    await hangPicture(page, false)
    assert.equal(await page.getByRole('dialog').count(), 0)
  })

  check('an announcement that opens by itself is not repeated on the top bar', async (page) => {
    await openHost(page)
    await announce(page, '1.0 发布', true)
    await page.getByRole('dialog').waitFor()
    assert.equal(await news(page).count(), 0)
    await page.getByRole('dialog').getByRole('button', { name: '知道了' }).click()
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    assert.equal(await news(page).count(), 0)
  })
}
