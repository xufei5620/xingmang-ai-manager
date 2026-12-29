import assert from 'node:assert/strict'

/**
 * 系统把页面里标了“能拖”“不能拖”的方块按先后叠起来，不看谁盖着谁；落在“能拖”里的点击，页面收不到。
 * 浏览器自己不会这样拦，所以这里照同样的办法算一遍：每个控件上取一排点，数有几个会变成拖窗口、
 * 有几个被弹窗顶上那排看不见的窗口按钮挡住。
 */
function measure() {
  const regions = [...document.querySelectorAll('*')].flatMap((element) => {
    const style = getComputedStyle(element)
    const mode = style.getPropertyValue('app-region')
    if ((mode !== 'drag' && mode !== 'no-drag') || style.visibility !== 'visible') return []
    return [{ drag: mode === 'drag', box: element.getBoundingClientRect() }]
  })
  const isDragged = (x, y) => regions.findLast(({ box }) => x >= box.left && x < box.right && y >= box.top && y < box.bottom)?.drag ?? false
  const lost = []
  for (const control of document.querySelectorAll('button, a, input, textarea, [tabindex="0"], .xm-popover-scrim')) {
    if (control.closest('[inert]')) continue
    const box = control.getBoundingClientRect()
    let bad = 0
    for (let step = 0; step < 49; step += 1) {
      const x = box.left + box.width * (step % 7 + .5) / 7
      const y = box.top + box.height * (Math.floor(step / 7) + .5) / 7
      const hit = document.elementFromPoint(x, y)
      const hidden = hit?.closest('.xm-dialog-window') && !control.closest('.xm-dialog-window')
      if (hidden || (hit && control.contains(hit) && isDragged(x, y))) bad += 1
    }
    if (bad) lost.push(`${(control.getAttribute('aria-label') ?? control.textContent ?? '').trim().slice(0, 20) || control.className}：49 个点里 ${bad} 个`)
  }
  return { lost, top: isDragged(innerWidth / 2, 12), sidebar: isDragged(20, innerHeight - 4) }
}

const overlays = [
  ['首页4_账号菜单', '.xm-popover'], ['首页5_消息', '.xm-popover'], ['菜单_模型', '.xm-popover'], ['账号5_切换账号', '.xm-popover'],
  ['提示条', '.xm-toast'], ['首页3_公告', '.xm-announcement'], ['设置_外观设置', '.xm-settings'], ['设置_数据隐私_用户协议', '.login-legal-dialog'],
  ['状况4_登录过期', '.xm-dialog'], ['灵感广场_详情', '.xm-dialog'], ['返回8_付款中关闭', '.xm-toast'],
  ['应用2_我的素材_查看大图', '.canvas-viewer'],
  ['工具对话01_Codex', '.tool-column'], ['工具对话04_切换工具', '.xm-popover'], ['工具对话06_侧栏收起', '.tool-expand'], ['工具对话12_对话菜单', '.xm-popover'], ['工具对话15_从列表移除', '.xm-dialog'],
]

export default function register({ check, open }) {
  check('small windows keep menus below the top bar and their last action reachable', async (page) => {
    const failures = []
    // 960×560 的窗口调到 125% 后，主进程实际缩放 1.125，页面约 853×498。
    for (const [width, height, scenario] of [
      [960, 560, '首页4_账号菜单'], [1280, 560, '首页4_账号菜单'],
      [960, 560, '首页2_选择厂商'], [853, 498, '菜单_添加内容'],
      [1440, 900, '首页4_账号菜单'],
    ]) {
      await page.setViewportSize({ width, height })
      await open(scenario, '.xm-popover')
      await page.waitForTimeout(250)
      const { top } = await page.evaluate(measure)
      const problems = await page.evaluate(() => {
        const menu = document.querySelector('.xm-popover')
        const box = menu.getBoundingClientRect()
        const strip = document.querySelector('.xm-topbar').getBoundingClientRect()
        const actions = [...menu.querySelectorAll('button')]
        function reachable(button) {
          const rect = button.getBoundingClientRect()
          return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
        }
        const issues = []
        if (box.top < strip.bottom || box.bottom > innerHeight) issues.push('outside menu area')
        if (![...document.querySelectorAll('.xm-window-controls button')].every(reachable)) issues.push('blocked window controls')
        if (!reachable(actions[0])) issues.push('first item hidden')
        menu.scrollTop = menu.scrollHeight
        if (!reachable(actions.at(-1))) issues.push('last item hidden')
        if (innerHeight === 900 && menu.scrollTop) issues.push('unnecessary scrolling')
        return issues
      })
      if (!top) problems.push('blocked top bar')
      if (problems.length) failures.push({ width, height, scenario, problems })
    }
    assert.deepEqual(failures, [])
  })

  for (const [width, height] of [[1440, 900], [1280, 800], [960, 560]]) {
    check(`every control in menus, dialogs and notices gets its clicks at ${width}x${height}`, async (page) => {
      await page.setViewportSize({ width, height })
      const lost = {}
      for (const [scenario, ready] of overlays) {
        await open(scenario, ready)
        // 菜单和弹窗出现时有一小段动画。
        await page.waitForTimeout(250)
        const measured = await page.evaluate(measure)
        if (measured.lost.length) lost[scenario] = measured.lost
      }
      assert.deepEqual(lost, {})
    })
  }

  check('the window can still be dragged by the sidebar, and by the top edge while a dialog is open', async (page) => {
    for (const scenario of ['首页', '顶部栏1_公告', '顶部栏2_公告和更新']) {
      await open(scenario)
      assert.deepEqual((await page.evaluate(measure)).lost, [], scenario)
    }
    // 公告两边空的地方照样拖得动，公告自己点得开。
    await open('首页')
    assert.deepEqual(await page.evaluate(measure), { lost: [], top: true, sidebar: true })
    await open('状况4_登录过期', '.xm-dialog')
    const { top, sidebar } = await page.evaluate(measure)
    assert.deepEqual({ top, sidebar }, { top: true, sidebar: false })
  })

  check('the window buttons still show up and work around a dialog on the sign-in screen', async (page) => {
    await open('登录2_注册_填写信息', '.login-submit')
    await page.getByRole('button', { name: '《用户协议》' }).click()
    const controls = page.locator('.xm-dialog-window .xm-window-controls')
    await controls.hover()
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.xm-dialog-window .xm-window-controls')).opacity === '1')
    // 只试点一下，确认上面没有别的东西挡着。
    await controls.getByRole('button', { name: '最小化' }).click({ trial: true })
  })
}
