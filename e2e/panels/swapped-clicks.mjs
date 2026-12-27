import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

export default function register({ check, open }) {
  async function enter(page) {
    await open('首页1_首页')
    await openFixturePage(page, new URL('/xingmang/panels/preview/home-host.html', page.url()).href,
      (timeout) => page.locator('.composer-model-bar .model').waitFor({ timeout }), { label: 'home page host' })
  }

  /** 在真界面的窗口里放几样最简单的东西，点了会怎么变由这里定，点中了什么都记下来。 */
  async function place(page) {
    await page.evaluate(() => {
      const box = document.createElement('div')
      box.id = 'swapped'
      box.style.cssText = 'position:fixed;left:40px;top:80px;z-index:9999;background:#fff;-webkit-app-region:no-drag'
      box.innerHTML = `
        <button data-kind="swap" style="display:block;width:200px;height:40px">发送</button>
        <button data-kind="next" style="display:block;width:200px;height:40px">下一个</button>
        <label style="display:block;width:200px;height:40px"><input type="checkbox" data-kind="box"><span>记住我</span></label>
        <ul style="margin:0;padding:0;list-style:none">${['甲', '乙', '丙'].map((name) => `<li><button data-kind="row" data-row="${name}" aria-label="移除" style="display:block;width:200px;height:40px">${name}</button></li>`).join('')}</ul>
        <p data-kind="text" style="margin:0;width:200px;height:40px">文字</p>`
      document.body.append(box)
      window.swappedHits = []
      const hit = (name) => window.swappedHits.push(name)
      box.addEventListener('click', ({ target }) => {
        const { kind, row } = target.dataset
        if (kind === 'swap') {
          hit(target.textContent)
          target.textContent = target.textContent === '发送' ? '停止' : '发送'
        } else if (kind === 'row') {
          hit(`移除${row}`)
          target.closest('li').remove()
        } else if (kind) {
          hit(kind)
        }
      })
      box.addEventListener('dblclick', ({ target }) => hit(`双击${target.dataset.kind}`))
    })
  }

  /** 真的鼠标点两下，中间隔多久由 gap 定。`counted` 是系统把第二下算成双击。 */
  async function clickTwice(page, locator, gap, counted = true) {
    const box = await locator.boundingBox()
    const point = [box.x + 60, box.y + box.height / 2]
    await page.mouse.move(...point)
    await page.mouse.down()
    await page.mouse.up()
    await page.waitForTimeout(gap)
    await page.mouse.down({ clickCount: counted ? 2 : 1 })
    await page.mouse.up({ clickCount: counted ? 2 : 1 })
  }

  const takeHits = (page) => page.evaluate(() => window.swappedHits.splice(0))
  const part = (page, name) => page.locator(`#swapped ${name}`)

  check('a double click never lands on whatever replaced the button that was clicked', async (page) => {
    await enter(page)
    await place(page)
    const swap = part(page, '[data-kind=swap]')
    for (const gap of [120, 250, 400]) {
      await clickTwice(page, swap, gap)
      assert.deepEqual(await takeHits(page), ['发送'], `${gap} ms`)
      // 停一下再点，换上来的这一个照样能用。
      await page.waitForTimeout(550)
      await swap.click()
      assert.deepEqual(await takeHits(page), ['停止'], `${gap} ms`)
      await page.waitForTimeout(550)
    }
    // 系统没当成双击，可是手没挪、马上又点了一下。
    await clickTwice(page, swap, 250, false)
    assert.deepEqual(await takeHits(page), ['发送'])
    await page.waitForTimeout(550)
    // 下一行补上来，按钮的名字一样，也不是刚才那个。
    await clickTwice(page, part(page, '[data-row=甲]'), 120)
    assert.deepEqual(await takeHits(page), ['移除甲'])
    assert.equal(await part(page, '[data-kind=row]').count(), 2)
  })

  check('clicking the same thing again and again still counts every time', async (page) => {
    await enter(page)
    await place(page)
    await clickTwice(page, part(page, '[data-kind=next]'), 120)
    assert.deepEqual(await takeHits(page), ['next', 'next', '双击next'])
    await clickTwice(page, part(page, '[data-kind=text]'), 120)
    assert.deepEqual(await takeHits(page), ['text', 'text', '双击text'])
    // 点文字等于点勾选框，连点两下回到原样。
    const box = part(page, '[data-kind=box]')
    await clickTwice(page, part(page, 'label span'), 120)
    assert.equal(await box.isChecked(), false)
    await part(page, 'label span').click()
    assert.equal(await box.isChecked(), true)
    // 挪到别处马上点，不是连点。
    await takeHits(page)
    await part(page, '[data-kind=next]').click()
    await part(page, '[data-kind=swap]').click()
    assert.deepEqual(await takeHits(page), ['next', '发送'])
    // 用键盘按的不管多快都算。
    const swap = part(page, '[data-kind=swap]')
    await swap.focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    assert.deepEqual(await takeHits(page), ['停止', '发送'])
  })
}
