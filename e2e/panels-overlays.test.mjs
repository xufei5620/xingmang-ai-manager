import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { openFixturePage } from './fixture-readiness.mjs'
import { createBrowserFixture } from './harness.mjs'

// 1.0 新界面的弹出层要等 AppShell 把盖板挂上才画得出来。“重新登录”“必须更新”这类弹窗
// 软件一打开就要在，没有人点，也没有别的东西会让它再画一次。
const fixture = createBrowserFixture({ viewport: { width: 1440, height: 900 }, sameOriginOnly: true })
let page

before(async () => {
  await fixture.start()
  page = await fixture.newPage()
})
after(async () => { await fixture.stop(); fixture.assertNoPageErrors() })

async function open(scenario) {
  await openFixturePage(page, `${fixture.baseUrl}/xingmang/panels/preview/index.html?scenario=${encodeURIComponent(scenario)}`,
    (timeout) => page.locator('.composer').first().waitFor({ timeout }), { label: 'panels preview' })
}

async function openLogin(scenario) {
  await openFixturePage(page, `${fixture.baseUrl}/xingmang/panels/preview/index.html?scenario=${encodeURIComponent(scenario)}`,
    (timeout) => page.locator('.login-form').first().waitFor({ timeout }), { label: 'panels login preview' })
}

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

test('a dialog that is there from the first render is drawn, focused and blocks the page behind it', async () => {
  await open('状况4_登录过期')
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.count(), 1)
  assert.equal(await focusIsInside(dialog), true)
  assert.equal(await page.locator('main.xm-main').evaluate((main) => main.hasAttribute('inert')), true)
})

test('a panel that is there from the first render is drawn, focused, and closes with Escape', async () => {
  await open('首页5_消息')
  const panel = page.getByRole('menu', { name: '消息' })
  assert.equal(await panel.count(), 1)
  assert.equal(await focusIsInside(panel), true)
  await page.keyboard.press('Escape')
  assert.equal(await panel.count(), 0)
})

test('login screens adapt cleanly across 960x560, 1100x700, 1920x1080 and dark theme without overflow or overlap', async () => {
  const viewports = [
    { width: 960, height: 560 },
    { width: 1100, height: 700 },
    { width: 1920, height: 1080 },
  ]
  const scenariosToCheck = ['登录1_登录', '登录2_注册_填写信息', '登录6_退出后', '登录_深色', '登录2_深色']
  try {
    for (const viewport of viewports) {
      await page.setViewportSize(viewport)
      for (const scenario of scenariosToCheck) {
        await openLogin(scenario)
        const metrics = await page.evaluate(() => {
          const panel = document.querySelector('.login-panel')
          const body = document.querySelector('.login-panel-body')
          const scrollView = document.querySelector('.login-panel-body .xm-scroll-view') ?? body
          const scrollThumb = document.querySelector('.login-panel-body .xm-scroll-thumb')
          const slogan = document.querySelector('.login-slogan')
          const brand = document.querySelector('.login-brand')
          const pals = document.querySelector('.login-pals')
          const footerBtn = document.querySelector('.login-footer button')
          const submitBtn = document.querySelector('.login-submit')
          submitBtn?.scrollIntoView({ block: 'nearest' })
          const panelRect = panel.getBoundingClientRect()
          const sloganRect = slogan.getBoundingClientRect()
          const brandRect = brand.getBoundingClientRect()
          const palsRect = pals.getBoundingClientRect()
          const footerRect = footerBtn.getBoundingClientRect()
          const submitRect = submitBtn.getBoundingClientRect()
          return {
            docScrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            bodyScrollWidth: scrollView.scrollWidth,
            bodyClientWidth: scrollView.clientWidth,
            bodyOverflowY: getComputedStyle(body).overflowY,
            scrollHeight: scrollView.scrollHeight,
            clientHeight: scrollView.clientHeight,
            hasThumb: Boolean(scrollThumb),
            thumbVisible: Boolean(scrollThumb?.classList.contains('visible')),
            panelLeft: panelRect.left,
            panelRight: panelRect.right,
            panelBottom: panelRect.bottom,
            brandBottom: brandRect.bottom,
            sloganTop: sloganRect.top,
            sloganRight: sloganRect.right,
            palsTop: palsRect.top,
            palsRight: palsRect.right,
            palsBottom: palsRect.bottom,
            footerTop: footerRect.top,
            footerBottom: footerRect.bottom,
            footerRight: footerRect.right,
            submitLeft: submitRect.left,
            submitRight: submitRect.right,
            submitBottom: submitRect.bottom,
          }
        })
        assert.equal(metrics.docScrollWidth <= metrics.innerWidth, true, `${scenario} @ ${viewport.width}x${viewport.height} horizontal scroll`)
        assert.equal(metrics.bodyScrollWidth <= metrics.bodyClientWidth, true, `${scenario} panel body horizontal scroll`)
        assert.equal(metrics.bodyOverflowY, 'hidden', `${scenario} should use ScrollArea instead of native body scrollbar`)
        if (viewport.width === 960 && viewport.height === 560 && (scenario === '登录2_注册_填写信息' || scenario === '登录6_退出后')) {
          assert.equal(metrics.scrollHeight > metrics.clientHeight, true, `${scenario} should overflow vertically at 960x560`)
          assert.equal(metrics.hasThumb && metrics.thumbVisible, true, `${scenario} should flash custom scrollbar thumb on overflow`)
        }
        assert.equal(metrics.brandBottom <= metrics.sloganTop, true, `${scenario} brand overlaps slogan`)
        assert.equal(metrics.sloganRight <= metrics.panelLeft, true, `${scenario} slogan overlaps panel`)
        assert.equal(metrics.palsRight <= metrics.panelLeft + 1, true, `${scenario} pals overlap panel`)
        assert.equal(metrics.palsBottom <= metrics.innerHeight + 1, true, `${scenario} pals clip bottom`)
        assert.equal(metrics.submitRight <= metrics.panelRight, true, `${scenario} submit clips panel right`)
        assert.equal(metrics.submitBottom <= metrics.footerTop, true, `${scenario} submit overlaps footer`)
        assert.equal(metrics.footerBottom <= metrics.innerHeight, true, `${scenario} footer clips bottom`)
      }
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 })
  }
})

test('keyboard completes login, registration, and password reset flows while blocking IME Enter', async () => {
  // 1. IME Enter (keyCode 229) must never submit.
  await openLogin('登录1_登录')
  const idInput = page.locator('[data-login-field="u"]')
  await idInput.focus()
  await page.evaluate(() => {
    const input = document.querySelector('[data-login-field="u"]')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }))
  })
  assert.equal(await page.locator('.xm-toast').count(), 0)

  // 2. Keyboard login flow (Tab through fields + Enter).
  const pwdInput = page.locator('[data-login-field="pwd"]')
  await pwdInput.fill('pass12345')
  await pwdInput.press('Enter')
  await page.locator('.xm-toast', { hasText: '欢迎回来' }).waitFor()

  // 3. Keyboard registration flow (including legal modal open & Esc close).
  await openLogin('登录1_登录')
  await page.getByRole('button', { name: '注册' }).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('heading', { name: '创建账号' }).waitFor()
  await page.locator('[data-login-field="u"]').fill('newbie@example.com')
  await page.keyboard.press('Enter')
  await page.locator('[data-login-field="c6"]').waitFor()
  await page.locator('[data-login-field="c6"]').fill('3fa92c')
  await page.locator('[data-login-field="nm"]').fill('新芽')
  await page.locator('[data-login-field="npw"]').fill('pass12345')
  await page.getByRole('button', { name: '《用户协议》' }).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('dialog', { name: '用户协议' }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await page.locator('.login-submit').focus()
  await page.keyboard.press('Enter')
  await page.locator('.xm-toast', { hasText: '注册成功' }).waitFor()

  // 4. Keyboard forgot-password flow.
  await openLogin('登录1_登录')
  await page.getByRole('button', { name: '忘记密码？' }).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('heading', { name: '找回密码' }).waitFor()
  await page.locator('[data-login-field="u"]').fill('alex@example.com')
  await page.keyboard.press('Enter')
  await page.locator('[data-login-field="lnk"]').waitFor()
  await page.locator('.login-code-actions .muted', { hasText: /^(?:5[5-9]|60) 秒后可重新发送$/ }).waitFor()
  await page.locator('[data-login-field="lnk"]').fill('https://example.com/user/reset?token=9f2c4be1a07d4c8e')
  await page.locator('[data-login-field="npw"]').waitFor()
  await page.locator('[data-login-field="npw"]').fill('newpass123')
  await page.keyboard.press('Enter')
  await page.locator('.xm-toast', { hasText: '密码已重置' }).waitFor()

  // 5. Resend double-click idempotency (single toast + immediate 60s cooldown).
  await openLogin('登录3_重新发送')
  await page.getByRole('button', { name: '重新发送' }).dblclick()
  await page.locator('.login-code-actions .muted', { hasText: /^(?:5[5-9]|60) 秒后可重新发送$/ }).waitFor()
  assert.equal(await page.locator('.xm-toast').count(), 1)
  await page.locator('.xm-toast', { hasText: '已重新发送，请使用最新邮件' }).waitFor()
})

test('password reveal keeps input focused, moves pals left even under reduced motion, and back returns cleanly from verification', async () => {
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openLogin('登录1_登录')
    const pwdInput = page.locator('[data-login-field="pwd"]')
    await pwdInput.fill('secret12')
    await pwdInput.focus()

    await page.getByRole('button', { name: '显示密码' }).click()
    assert.equal(await pwdInput.getAttribute('type'), 'text')
    const focusAfterMouseClick = await page.evaluate(() => document.activeElement?.getAttribute('data-login-field'))
    assert.equal(focusAfterMouseClick, 'pwd')

    await page.waitForFunction(() => {
      const pupil = document.querySelector('svg.login-pals > g:nth-child(1) [data-pal-pupil]')
      const goldClosed = document.querySelector('svg.login-pals > g:nth-child(2) [data-pal-closed]')
      const navyClosed = document.querySelector('svg.login-pals > g:nth-child(3) [data-pal-closed]')
      const match = pupil?.getAttribute('transform')?.match(/translate\(([-\d.]+)\s+/)
      const x = match ? Number(match[1]) : 0
      return x < -1 && goldClosed?.getAttribute('opacity') === '1' && navyClosed?.getAttribute('opacity') === '1'
    })

    const hideBtn = page.getByRole('button', { name: '隐藏密码' })
    await hideBtn.focus()
    await page.keyboard.press('Enter')
    assert.equal(await pwdInput.getAttribute('type'), 'password')
    const focusAfterKeyboardToggle = await page.evaluate(() => document.activeElement?.getAttribute('data-login-field'))
    assert.equal(focusAfterKeyboardToggle, 'pwd')

    await openLogin('登录_验证码方式2_输入验证码')
    const backBtn = page.locator('.login-back')
    assert.equal(await backBtn.isDisabled(), false)
    await backBtn.click()
    await page.locator('h1', { hasText: '登录星芒 AI' }).waitFor()
  } finally {
    await page.emulateMedia({ reducedMotion: null })
  }
})

// 字体晚一步读完，或者旁边的模型名变长，都会把按钮挤到别处去，按钮自己的大小却没有变。
test('an open menu stays with its button when something beside the button changes width', async () => {
  await open('菜单_模型')
  const menu = page.getByRole('menu')
  await menu.waitFor()
  const left = async () => (await menu.boundingBox()).x
  const before = await left()
  await page.locator('.composer [aria-expanded="true"]').evaluate((button) => {
    const spacer = document.createElement('span')
    spacer.style.cssText = 'flex: none; width: 30px'
    button.after(spacer)
  })
  await page.waitForFunction((previous) => {
    const box = document.querySelector('[role="menu"]')?.getBoundingClientRect()
    return box !== undefined && Math.abs(previous - box.left - 30) < 0.5
  }, before, { timeout: 2000 })
})
