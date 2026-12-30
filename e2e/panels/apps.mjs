import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

export default function register({ check, open, visit }) {
  const openPage = (scenario) => open(scenario, '.page-surface')

  check('pinning an app and adding a work by keyboard change the sidebar and the page, and can be undone', async (page) => {
    await openPage('应用中心')
    const sidebar = page.locator('.xm-sidebar')
    const pin = page.getByRole('button', { name: '添加到侧边栏：手机遥控' })
    await pin.focus()
    await page.keyboard.press('Enter')
    await sidebar.getByText('手机遥控').waitFor()
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await sidebar.getByText('手机遥控').waitFor({ state: 'detached' })

    const add = page.getByRole('button', { name: '添加作品' })
    await add.focus()
    await page.keyboard.press('Enter')
    assert.equal(await focusIsInside(page.getByRole('menu', { name: '最近作品' })), true)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: '打开活动报名表' }).waitFor()
    await page.getByRole('button', { name: '从应用中心移除 活动报名表' }).focus()
    await page.keyboard.press('Enter')
    // 移除会连里面填的内容一起删，先问，停在“取消”上。
    const asking = page.getByRole('dialog', { name: '从应用中心移除' })
    await asking.getByText('在其中填写的内容将一起删除，无法恢复。', { exact: false }).waitFor()
    await page.keyboard.press('Enter')
    await asking.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '打开活动报名表' }).waitFor()
    await page.getByRole('button', { name: '从应用中心移除 活动报名表' }).click()
    await asking.getByRole('button', { name: '移除', exact: true }).click()
    await page.getByRole('button', { name: '打开活动报名表' }).waitFor({ state: 'detached' })
  })

  async function openHost(page) {
    await openFixturePage(page, new URL('/xingmang/panels/preview/apps-host.html', page.url()).href,
      (timeout) => page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).waitFor({ timeout }), { label: 'app center host' })
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).waitFor()
  }

  const calls = (page) => page.evaluate(() => window.appsHost.calls)

  function recoveryControls(page) {
    const notice = page.getByRole('region', { name: '我的作品' }).getByRole('alert')
    const dialog = page.getByRole('dialog', { name: '照样显示这些作品' })
    return {
      notice, dialog,
      reload: notice.getByRole('button', { name: '重新读取' }),
      offer: notice.getByRole('button', { name: '照样显示' }),
      confirm: dialog.getByRole('button', { name: '照样显示' }),
    }
  }

  check('works: only damage offers recovery, and cancel, a fresh read or switching accounts discards consent', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openPage('应用中心')
    await openHost(page)
    const { notice, reload, offer, dialog, confirm } = recoveryControls(page)
    await page.evaluate(() => window.appsHost.showMetadataIssue())
    await reload.waitFor()
    assert.equal(await offer.count(), 0)
    const damaged = () => page.evaluate(() => window.appsHost.showMetadataIssue('a'.repeat(32)))
    await damaged()
    await notice.getByText(/删掉过的可能会重新出现/).waitFor()
    await offer.click()
    await dialog.getByText(/原样保留.*删掉过的可能会重新出现/).waitFor()
    assert.equal(await focusIsInside(dialog.getByRole('button', { name: '取消' })), true)
    await page.keyboard.press('Enter')
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await focusIsInside(offer), true)
    await offer.click()
    // 双击打开时的第二下恰好落在确认上。
    await confirm.dispatchEvent('click', { detail: 2 })
    await dialog.waitFor()
    // 同一份记录重读以后也要重新问。整次读取失败不能沿用上次的判断。
    await damaged()
    await dialog.waitFor({ state: 'detached' })
    await offer.click()
    await page.evaluate(() => window.appsHost.showMetadataIssue(null))
    await dialog.waitFor({ state: 'detached' })
    await reload.waitFor()
    assert.equal(await offer.count(), 0)
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()
    await damaged()
    await offer.click()
    await dialog.waitFor()
    await page.evaluate(() => window.appsHost.switchAccount())
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.composer textarea').waitFor()
    assert.deepEqual(await calls(page), [])
  })

  check('works: recovery runs once per confirmation, reports failure and refreshes without losing history', async (page) => {
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.composer textarea')
    const id = 'b'.repeat(32)
    await page.evaluate((id) => {
      window.appsHost.history = true
      window.appsHost.showMetadataIssue(id)
    }, id)
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    const history = page.getByRole('region', { name: '以前的内容' })
    await history.getByRole('searchbox').fill('计划31')
    await history.getByRole('button', { name: '查看旅行计划31' }).waitFor()
    const { offer, reload, notice, confirm } = recoveryControls(page)
    const request = ['recoverMetadata', { recoveryId: id }]
    await page.evaluate(() => window.appsHost.holdMetadataRecovery())
    await offer.click()
    await confirm.evaluate((button) => { button.click(); button.click() })
    await notice.getByText('正在处理').waitFor()
    assert.equal(await reload.isDisabled(), true)
    assert.deepEqual(await calls(page), [request])
    await page.evaluate(() => window.appsHost.finishMetadataRecovery('failed'))
    await notice.getByText('没能保留原来的记录，请重新读取后再试').waitFor()
    assert.equal(await offer.count(), 0)
    await reload.click()
    await notice.getByText('没能保留原来的记录，请重新读取后再试').waitFor({ state: 'detached' })
    await page.evaluate(() => window.appsHost.holdMetadataRecovery())
    await offer.click()
    await confirm.click()
    await page.evaluate(() => window.appsHost.finishMetadataRecovery('silent'))
    await notice.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '山间日出' }).waitFor()
    await page.keyboard.press('Escape')
    assert.deepEqual(await calls(page), [request, request])
    assert.equal(await history.getByRole('searchbox').inputValue(), '计划31')
    assert.equal(await page.evaluate(() => window.appsHost.historyScans), 1)
  })

  check('works: a late recovery failure never appears in a different account', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const { offer, confirm, notice } = recoveryControls(page)
    await page.evaluate(() => {
      window.appsHost.showMetadataIssue('c'.repeat(32))
      window.appsHost.holdMetadataRecovery()
    })
    await offer.click()
    await confirm.click()
    await notice.getByText('正在处理').waitFor()
    await page.evaluate(() => window.appsHost.switchAccount())
    await page.locator('.composer textarea').waitFor()
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).waitFor()
    await page.evaluate(() => window.appsHost.finishMetadataRecovery('failed'))
    await page.evaluate(() => window.appsHost.showMetadataIssue('d'.repeat(32)))
    await offer.waitFor()
    assert.equal(await page.getByText(/没能保留原来的记录/).count(), 0)
    await offer.click()
    await confirm.click()
    await notice.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '山间日出' }).waitFor()
    assert.deepEqual(await calls(page), ['c', 'd'].map((id) => ['recoverMetadata', { recoveryId: id.repeat(32) }]))
  })

  check('works: import a page, open it, keep it in the sidebar, and let menus cover it', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).waitFor()
    // 客户在系统窗口里点了取消：什么都不说。
    await page.evaluate(() => { window.appsHost.chosen = null })
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件夹' }).click()
    await page.waitForFunction(() => window.appsHost.calls.length === 2)
    assert.deepEqual(await calls(page), [['import', 'file'], ['import', 'folder']])
    assert.equal(await page.locator('.app-work').count(), 2)

    await page.getByRole('button', { name: '添加到侧边栏：记账小工具' }).click()
    const pinned = page.locator('.xm-sidebar').getByRole('button', { name: '记账小工具' })
    await pinned.click()
    await page.locator('.works-slot').waitFor()
    await page.waitForFunction(() => !document.querySelector('.works-message'))
    // 打开作品时左侧栏慢慢收窄，中间那块跟着变宽，每变一点就重新摆一次，所以打开后面可以跟着几次“摆好”。
    const opening = await calls(page)
    const openedAt = opening.findLastIndex(([kind]) => kind === 'open')
    assert.deepEqual(opening[openedAt], ['open', { workId: 'page-1', visible: true }])
    for (const later of opening.slice(openedAt + 1)) assert.deepEqual(later, ['place', true])
    // 作品那一层永远在网页上面：账号菜单打开时让开，关上再回来。
    await page.locator('.xm-sidebar').getByRole('button', { name: /客户甲/ }).click()
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[1] === false)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[0] === 'place' && window.appsHost.calls.at(-1)[1] === true)

    await page.evaluate(() => window.appsHost.failView('这个作品的文件找不到了'))
    await page.getByRole('button', { name: '重新打开' }).click()
    await page.locator('.works-slot').waitFor()
    await page.getByRole('button', { name: /^返回/ }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).waitFor()
    assert.deepEqual((await calls(page)).at(-1), ['close', 'page-1'])

    await page.getByRole('button', { name: '从应用中心移除 记账小工具' }).click()
    await page.getByRole('dialog', { name: '从应用中心移除' }).getByRole('button', { name: '移除', exact: true }).click()
    await pinned.waitFor({ state: 'detached' })
  })

  check('works: a file that is not a page says so at once and leaves no card behind', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const cards = await page.locator('.app-work').count()
    for (const reason of ['这个文件是空的，打不开', '这个文件不是网页，打不开']) {
      await page.evaluate((text) => { window.appsHost.refused = text }, reason)
      await page.getByRole('button', { name: '添加作品' }).click()
      await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
      await page.getByText(reason).waitFor()
    }
    assert.equal(await page.locator('.app-work').count(), cards)
    assert.equal(await page.getByText('网页已添加到应用中心').count(), 0)
  })

  check('works: an open one comes back when switching to another account did not work', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    await page.locator('.xm-sidebar').getByRole('button', { name: /客户甲/ }).click()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /客户乙/ }).click()
    await page.getByRole('alert').getByText('网络连接失败，请检查网络').waitFor()
    await page.keyboard.press('Escape')
    // 收掉的那一个重新打开了，菜单关上以后露出来，中间不留一整块白。
    await page.waitForFunction(() => window.appsHost.calls.filter(([name]) => name === 'open').length === 2, undefined, { timeout: 5_000 })
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[1] === true || window.appsHost.calls.at(-1)[1]?.visible === true)
    await page.waitForFunction(() => !document.querySelector('.works-message'))
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'open').map(([, { workId }]) => workId), ['image-1', 'image-1'])
  })

  check('works: the shortcuts of the app still work while the cursor is inside an open one', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    const press = (shortcut) => page.evaluate((name) => window.appsHost.pressInWork(name), shortcut)
    const lastPlace = (visible) => page.waitForFunction((shown) => window.appsHost.calls.at(-1)[0] === 'place' && window.appsHost.calls.at(-1)[1] === shown, visible)

    await press('settings')
    await page.getByRole('dialog', { name: '设置' }).waitFor()
    await lastPlace(false)
    await page.keyboard.press('Escape')
    await lastPlace(true)
    await press('search')
    await page.getByRole('combobox').waitFor()
    // 打的字是给搜索框的。
    await page.keyboard.type('记账')
    assert.equal(await page.getByRole('combobox').inputValue(), '记账')
    // 让开之前先等画面垫好。没等到让开就关掉搜索框的话，作品一直没动过，后面也就没有“回来”这一下。
    await lastPlace(false)
    await page.keyboard.press('Escape')
    await lastPlace(true)
    await press('back')
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()
    assert.deepEqual((await calls(page)).at(-1), ['close', 'image-1'])

    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    await press('help')
    await page.locator('.works-slot').waitFor({ state: 'detached' })
    await page.locator('.xm-main').getByText('帮助与客服').first().waitFor()
  })

  check('works: a picture still goes back by the key that its button names', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    assert.equal(await page.getByRole('button', { name: '返回应用中心' }).getAttribute('title'), '返回应用中心  Alt ←')
    await page.keyboard.press('Alt+ArrowLeft')
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()
  })

  // 填了一半的字在网页那一层里，那一层不关、不重开，字就在。真的 Electron 里字还在不在另外核对。
  check('works: no shortcut closes a web work that may be half filled in', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    const lastPlace = (visible) => page.waitForFunction((shown) => window.appsHost.calls.at(-1)[0] === 'place' && window.appsHost.calls.at(-1)[1] === shown, visible)
    const stillOpen = async () => {
      assert.equal(await page.locator('.works-slot').count(), 1)
      const names = (await calls(page)).map(([name]) => name)
      assert.deepEqual([names.filter((name) => name === 'open').length, names.filter((name) => name === 'close').length], [1, 0])
    }

    // 关掉账号菜单以后，光标在作品外面，按键到的是主界面。
    await page.locator('.xm-sidebar').getByRole('button', { name: /客户甲/ }).click()
    await lastPlace(false)
    await page.keyboard.press('Escape')
    await lastPlace(true)
    for (const key of ['F1', 'Alt+ArrowLeft']) {
      await page.keyboard.press(key)
      await page.waitForTimeout(300)
      await stillOpen()
    }
    // 按了不返回，按钮上就不写这个键。
    assert.equal(await page.getByRole('button', { name: '返回应用中心' }).getAttribute('title'), '返回应用中心')
    for (const [shortcut, opened] of [['settings', page.getByRole('dialog', { name: '设置' })], ['search', page.getByRole('combobox')]]) {
      await page.evaluate((name) => window.appsHost.pressInWork(name), shortcut)
      await opened.waitFor()
      await lastPlace(false)
      await page.keyboard.press('Escape')
      await lastPlace(true)
      await stillOpen()
    }
  })

  async function openPoster(page) {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    // 左侧栏收窄的那一下过去了再开菜单。
    await page.waitForTimeout(500)
  }
  const picture = (page) => page.locator('.works-picture')
  const openAccountMenu = (page) => page.locator('.xm-sidebar').getByRole('button', { name: /客户甲/ }).click()
  const told = (page, visible) => page.waitForFunction((shown) => window.appsHost.calls.at(-1)[0] === 'place' && window.appsHost.calls.at(-1)[1] === shown, visible)

  check('works: a menu over an open one leaves a picture of it in place, never stretched', async (page) => {
    await openPoster(page)
    const slotOf = () => page.locator('.works-slot').evaluate((element) => { const { width, height } = element.getBoundingClientRect(); return { width, height } })
    const sizeOf = () => picture(page).evaluate((element) => { const { width, height } = element.getBoundingClientRect(); return { width, height } })
    const before = await slotOf()
    await openAccountMenu(page)
    await told(page, false)
    // 先垫上，再让开。
    assert.deepEqual((await calls(page)).slice(-2).map(([name]) => name), ['capture', 'place'])
    assert.deepEqual(await sizeOf(), before)
    await page.setViewportSize({ width: 1100, height: 700 })
    await page.waitForFunction((width) => document.querySelector('.works-slot').getBoundingClientRect().width < width - 100, before.width)
    assert.deepEqual(await sizeOf(), before)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false)
    await page.emulateMedia({ colorScheme: 'dark' })
    assert.deepEqual(await sizeOf(), before)
    await page.emulateMedia({ colorScheme: null })
    // 切换账号的菜单还没点，画面留着；关上菜单，作品回来，画面收掉。
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /客户乙/ }).waitFor()
    assert.equal(await picture(page).count(), 1)
    await page.keyboard.press('Escape')
    await told(page, true)
    await picture(page).waitFor({ state: 'detached' })
    assert.equal((await calls(page)).filter(([name]) => name === 'capture').length, 1)

    // 截不到就跟以前一样直接让开。
    await page.evaluate(() => { window.appsHost.captureHangs = true })
    await openAccountMenu(page)
    await told(page, false)
    assert.equal(await picture(page).count(), 0)
  })

  check('works: the picture is gone the moment the account is being changed, signed out or expired', async (page) => {
    await openPoster(page)
    await page.evaluate(() => { window.appsHost.switchHangs = true })
    await openAccountMenu(page)
    await picture(page).waitFor()
    await page.getByTitle('切换账号').click()
    // 切换还没有结果，画面已经没了。
    await page.getByRole('menuitemradio', { name: /客户乙/ }).click()
    await picture(page).waitFor({ state: 'detached', timeout: 1_000 })
    assert.equal(await page.locator('.works-page').count(), 1)

    for (const leave of ['switchAccount', 'signOut', 'expire']) {
      await openPoster(page)
      await openAccountMenu(page)
      await picture(page).waitFor()
      // 同一个动作里就看：这一下以后画面上不能再有它。
      await page.evaluate((name) => window.appsHost[name](), leave)
      await picture(page).waitFor({ state: 'detached', timeout: 1_000 })
      await page.waitForTimeout(300)
      assert.equal(await picture(page).count(), 0, leave)
    }
  })

  check('works: names of the sidebar icons stay out from under an open one', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const tip = page.locator('.xm-tooltip')
    const tipPlace = () => tip.evaluate((element) => { const { left, right, top, bottom } = element.getBoundingClientRect(); return { left, right, top, bottom, cut: element.scrollHeight > element.clientHeight + 1 } })
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.waitForFunction(() => document.querySelector('.works-slot') && !document.querySelector('.works-message'))
    for (const size of [{ width: 1440, height: 900 }, { width: 1000, height: 640 }]) {
      await page.setViewportSize(size)
      const icons = page.locator('.xm-sidebar [data-tip]')
      assert.ok(await icons.count() >= 4)
      for (const icon of await icons.all()) {
        await icon.hover()
        // 上一个图标的名字可能还挂着，等到这一个的才量。
        await tip.filter({ hasText: await icon.getAttribute('data-tip') }).waitFor()
        const { left, right, top, bottom, cut } = await tipPlace()
        const slotLeft = await page.locator('.works-slot').evaluate((element) => element.getBoundingClientRect().left)
        const name = `${await icon.getAttribute('data-tip')} at ${size.width}`
        assert.ok(left >= 0 && top >= 0 && bottom <= size.height, `${name} is inside the window, not at ${JSON.stringify({ left, top, bottom })}`)
        assert.ok(right <= slotLeft, `${name} ends at ${right}, the work starts at ${slotLeft}`)
        assert.equal(cut, false, `${name} is shown whole`)
      }
    }
    // 别的页面照旧写在图标右边。
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: /^返回/ }).click()
    await page.getByRole('button', { name: '打开新品海报' }).waitFor()
  })

  check('works: a page that wants the internet says why part of it is missing', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.evaluate(() => { window.appsHost.wantsInternet = true })
    await page.getByRole('button', { name: '添加作品' }).click()
    await page.getByRole('menuitem', { name: '导入网页文件', exact: true }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).click()
    await page.locator('.xm-toast').getByText('网页里引用了网上的内容，在这里不会显示').waitFor()
    await page.getByRole('button', { name: /^返回/ }).click()
    await page.getByRole('button', { name: '打开记账小工具' }).click()
    await page.locator('.xm-toast').getByText('填写的内容只保存在这台电脑上，移除作品时一起删除').waitFor()
  })

  check('works: another account sees none of them, even with one still open', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.getByRole('button', { name: '打开新品海报' }).click()
    await page.locator('.works-slot').waitFor()
    await page.evaluate(() => window.appsHost.switchAccount())
    await page.locator('.works-page').waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.appsHost.calls.at(-1)[0] === 'close')
    assert.equal(await page.locator('.xm-sidebar').getByText('新品海报').count(), 0)
    await page.locator('.xm-sidebar').getByRole('button', { name: '应用中心' }).click()
    await page.getByRole('button', { name: '添加作品' }).waitFor()
    assert.equal(await page.locator('.app-work').count(), 0)
  })

  check('the teamwork card opens a page where a task can be written and started, not the last one opened', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const card = page.getByRole('button', { name: '打开多 AI 分工' })
    await card.click()
    const task = page.getByRole('textbox', { name: '向 Codex 描述你的任务' })
    await task.waitFor()
    const sidebar = page.locator('.xm-sidebar')
    assert.equal(await sidebar.getByText('多 AI 分工').count(), 0)
    await page.getByRole('button', { name: /整理旅行照片/ }).click()
    await task.waitFor({ state: 'detached' })
    await page.locator('.teamwork').waitFor()
    await page.getByRole('button', { name: /^返回/ }).click()
    await card.click()
    await task.fill('制作陶艺课预约网页')
    await page.getByRole('button', { name: '开始', exact: true }).click()
    await task.waitFor({ state: 'detached' })
    assert.deepEqual(await calls(page), [['teamwork', '制作陶艺课预约网页']])
    await page.getByRole('button', { name: /^返回/ }).click()
    await card.click()
    assert.equal(await task.inputValue(), '')
  })

  check('the sidebar counts what waits for the customer and clears when it is done', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    const bots = page.locator('.xm-sidebar').getByRole('button', { name: /Bot/ })
    await page.evaluate(() => window.appsHost.setWaiting(2))
    await bots.getByText('2').first().waitFor()
    await page.evaluate(() => window.appsHost.setWaiting(0))
    await bots.getByText('2').first().waitFor({ state: 'detached' })
  })

  check('a clicked notice closes the settings and opens what it is about', async (page) => {
    await openPage('应用中心')
    await openHost(page)
    await page.evaluate(() => window.appsHost.clickNotice({ kind: 'teamwork', conversationId: 'old' }))
    await page.locator('.teamwork').waitFor()
    await page.keyboard.press('Control+,')
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.waitFor()
    await page.evaluate(() => window.appsHost.clickNotice({ kind: 'page', page: 'bots' }))
    await settings.waitFor({ state: 'detached' })
    await page.locator('.teamwork').waitFor({ state: 'detached' })
    // 帮助那一页先打开着，再点一次也换到检测结果。
    for (let time = 0; time < 2; time++) {
      await page.evaluate(() => window.appsHost.clickNotice({ kind: 'diagnosis' }))
      await page.getByRole('heading', { name: '检测修复', level: 1 }).waitFor()
      await page.getByRole('button', { name: '返回帮助与客服' }).click()
      await page.getByRole('heading', { name: '帮助与客服', level: 1 }).waitFor()
    }
    // 到设置里要看的那一页；下次自己打开还是第一页。
    await page.evaluate(() => window.appsHost.clickNotice({ kind: 'settings', section: 'network' }))
    await settings.getByRole('heading', { name: '网络设置' }).waitFor()
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'detached' })
    await page.keyboard.press('Control+,')
    await settings.getByRole('heading', { name: '网络设置' }).waitFor({ state: 'detached' })
  })
}
