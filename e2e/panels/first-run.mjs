import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('the waiting message is edited from the keyboard and the focus comes back to the edit button', async (page) => {
    await open('第一次打开08_安装前已发送', '.first-run-message')
    const edit = page.getByRole('button', { name: '修改' })
    await edit.focus()
    await page.keyboard.press('Enter')
    const input = page.getByRole('textbox', { name: '修改内容' })
    assert.equal(await input.evaluate((element) => element === document.activeElement), true)
    await page.keyboard.type('，销售额按商品分类')
    await page.keyboard.press('Enter')
    await page.locator('.first-run-bubble', { hasText: '销售额按商品分类' }).waitFor()
    assert.equal(await edit.evaluate((element) => element === document.activeElement), true)
    await page.keyboard.press('Enter')
    await page.keyboard.type('不要这句')
    await page.keyboard.press('Escape')
    await edit.waitFor()
    assert.equal(await page.locator('.first-run-bubble', { hasText: '不要这句' }).count(), 0)
  })

  check('the upgrade notice points at its row in wide and narrow windows and blocks nothing', async (page) => {
    const notice = page.getByRole('region', { name: '安装配置已移至 AI 智能体' })
    for (const viewport of [{ width: 1440, height: 900 }, { width: 960, height: 560 }, { width: 853, height: 498 }]) {
      await page.setViewportSize(viewport)
      await open('旧版升级1_提示安装配置的新位置')
      await notice.waitFor()
      const box = await notice.boundingBox()
      const row = await page.locator('.xm-nav-item.minor').boundingBox()
      assert.ok(box.x >= row.x + row.width, 'the notice must not cover the row it points at')
      assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, 'the notice must stay inside the window')
      // 量画出来的箭头，不按提示的底边推算：矮窗口里箭头会自己往下跟。
      const arrow = await notice.evaluate((element) => {
        const style = getComputedStyle(element, '::before')
        return Number.parseFloat(style.bottom) + Number.parseFloat(style.height) / 2
      })
      assert.ok(Math.abs((box.y + box.height - arrow) - (row.y + row.height / 2)) <= 1.5, 'the arrow must point at the middle of the row')
      assert.ok(arrow - 7 >= 18, 'the arrow must stay on the straight part of the edge')
      assert.equal(await notice.evaluate((element) => element.contains(document.activeElement)), false)
    }
    await page.keyboard.press('Control+k')
    await page.getByRole('dialog').waitFor()
  })

  check('short windows keep the home composer and both upgrade actions reachable', async (page) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await open('旧版升级1_提示安装配置的新位置', '.upgrade-notice')
    const covered = []
    // 窗口 1600×560 在默认缩放、放大到 125% 后，分别只剩下这两种页面高度。
    for (const viewport of [{ width: 1280, height: 448 }, { width: 1024, height: 358 }]) {
      await page.setViewportSize(viewport)
      const blocked = await page.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const input = document.querySelector('.composer-input textarea')
        const buttons = document.querySelectorAll('.upgrade-notice-buttons button')
        const missed = []
        if (buttons.length !== 2) missed.push('missing upgrade actions')
        for (const element of [input, document.querySelector('.composer-add'), document.querySelector('.composer-permission'), ...buttons]) {
          const box = element.getBoundingClientRect()
          const x = box.left + (element === input ? 8 : box.width / 2)
          if (!element.contains(document.elementFromPoint(x, box.top + box.height / 2))) {
            missed.push(element.getAttribute('aria-label') || element.textContent || element.className)
          }
        }
        return missed
      })
      if (blocked.length) covered.push({ viewport, blocked })
    }
    assert.deepEqual(covered, [])
  })
}
