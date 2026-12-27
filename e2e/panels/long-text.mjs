import assert from 'node:assert/strict'

const windows = [[1440, 900], [960, 560]]

function boxOf(locator) {
  return locator.evaluate((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect()
    return { left, right, top, bottom }
  })
}

export default function register({ check, open }) {
  for (const [width, height] of windows) {
    check(`5,000 pasted characters do not stretch the search box at ${width}x${height}`, async (page) => {
      await page.setViewportSize({ width, height })
      // 弹窗出现时有一小段动画，会让两次量的位置差一点。
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await open('首页6_搜索', '.xm-search')
      const box = page.locator('.xm-search-input input')
      await box.fill('没有的词')
      const short = await boxOf(page.locator('.xm-search'))
      await box.fill('没有的词'.repeat(1250))
      assert.deepEqual(await boxOf(page.locator('.xm-search')), short)
      const message = page.locator('.xm-search-empty b')
      assert.match(await message.innerText(), /相关的结果$/)
      // 后半句也要看得见，只把搜的那一段收短。
      const [results, text] = [await boxOf(page.locator('.xm-search-results')), await boxOf(message)]
      assert.ok(text.left >= results.left && text.right <= results.right && text.bottom <= results.bottom, JSON.stringify({ results, text }))
      assert.equal(await page.locator('.xm-search-results').evaluate((element) => element.scrollHeight <= element.clientHeight && element.scrollWidth <= element.clientWidth), true)
    })
  }
}
