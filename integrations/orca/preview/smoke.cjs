// Only used by the local hidden Electron test. No app or tools are launched by the panel.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')

async function until(check, description) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await wait(70)
  }
  throw new Error(description)
}

module.exports = async function smoke(win, folder, nativeTheme, dispose) {
  assert.equal(win.isVisible(), false)
  await until(() => win.contentView.children.length === 1, '星芒原生面板未挂载')
  const view = win.contentView.children[0]
  const panel = view.webContents
  panel.setBackgroundThrottling(false)
  const js = (expression) => panel.executeJavaScript(expression)
  const present = (bounds) => win.webContents.executeJavaScript('window.xingmangShell.present(' + JSON.stringify(bounds) + ')')
  const visible = (selector) => js('Array.from(document.querySelectorAll(' + JSON.stringify(selector)
    + ')).some(el => !!el.getClientRects().length)')
  const body = () => js('document.body.innerText')
  async function click(name) {
    const finder = 'Array.from(document.querySelectorAll("button")).find(b => b.getClientRects().length && '
      + '!b.disabled && (b.innerText.trim() === ' + JSON.stringify(name)
      + ' || b.getAttribute("aria-label") === ' + JSON.stringify(name) + '))'
    await until(() => js('Boolean(' + finder + ')'), '未找到按钮 ' + name)
    await js(finder + '.click()')
  }
  async function capture(name) {
    await wait(225)
    const image = await panel.capturePage(undefined, { stayHidden: true, stayAwake: true })
    assert.ok(!image.isEmpty(), '未能截取 ' + name)
    const png = image.toPNG()
    assert.ok(png.length > 5000, '空白截屏 ' + name)
    await fs.writeFile(path.join(folder, name + '.png'), png)
    const layout = await js('({ width: innerWidth, height: innerHeight, content: document.documentElement.scrollWidth })')
    console.log(name, layout)
    assert.ok(layout.content <= layout.width + 1, '页面出现水平溢出 ' + name)
  }

  try {
    await until(() => panel.getURL().endsWith('index.html') && !panel.isLoading() && view.getVisible(), '面板未就绪')
    assert.equal(await js('[typeof process, typeof require, typeof window.api, typeof window.xmServices].every(t => t === "undefined")'), true)
    await until(async () => (await visible('[aria-label="连接状态"]')) && (await body()).includes('Codex'), '工具列表未加载')
    assert.match(await body(), /离线演示/)
    await click('重新检测')
    await click('更新')
    await click('暂不更新')
    await capture('desktop')
    await click('用量与充值')
    await until(() => visible('[aria-label="用量明细"]'), '没有显示用量记录')
    await capture('usage')
    await click('余额充值')
    await click('核对金额')
    await until(async () => (await body()).includes('确认下单'), '报价未复核')
    const value = await js('Array.from(document.querySelectorAll("button")).find(b=>b.innerText.startsWith("确认下单")).innerText')
    assert.match(value, /[0-9]/)
    await present(null)
    await until(() => !view.getVisible(), '切换工作区时面板未隐藏')
    await present({ x: 38, y: 36, width: 852, height: 696 })
    await until(() => view.getVisible() && view.getBounds().x === 38, '面板没有回到指定区域')
    assert.equal(view.webContents.id, panel.id)
    assert.ok((await body()).includes(value))
    nativeTheme.themeSource = 'dark'
    await until(() => js('matchMedia("(prefers-color-scheme: dark)").matches'), '面板没有收到深色主题')
    await capture('quote-dark')
    await click(value)
    await until(async () => (await body()).includes('离线演示无法下单，也不会扣款。'), '下单演示没有提示')
    await present({ x: 0, y: 0, width: 368, height: 690 })
    await until(() => js('innerWidth === 368'), '面板没有切成窄屏')
    await capture('wallet-narrow')
    await click('桌面应用')
    await capture('desktop-narrow')
    await click('退出登录')
    await until(() => visible('[data-testid="login-account"]'), '没有退出体验账号')
    assert.equal(await js('document.querySelector("[data-testid=login-account]").matches(":disabled")'), true)
    nativeTheme.themeSource = 'light'
    await present({ x: 0, y: 0, width: 940, height: 760 })
    await capture('login')
    await click('返回体验账号')
    await until(() => !panel.isLoading() && visible('[aria-label="连接状态"]').catch(() => false), '没有恢复体验账号')
    assert.equal(win.isVisible(), false)
  } catch (error) {
    if (!panel.isDestroyed()) console.error((await body().catch(() => '')).slice(0, 1050))
    throw error
  } finally {
    dispose()
  }
  assert.equal(win.contentView.children.length, 0)
}
