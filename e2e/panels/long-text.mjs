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

  for (const [width, height] of windows) {
    // 窗口窄的时候左侧栏自己收起来，没有“展开”那一种。
    const besideSidebar = [['beside the open sidebar', undefined, 228], ['beside the collapsed sidebar', 'data-collapsed', 60]].slice(width < 1000 ? 1 : 0)
    for (const [place, attribute, contentLeft] of [...besideSidebar, ['on the sign-in screen', 'data-signed-out', 0]]) {
      check(`a notice with a long file name stays at the bottom of the window and off the version number ${place} at ${width}x${height}`, async (page) => {
        await page.setViewportSize({ width, height })
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await open('提示条', '.xm-toast')
        await page.evaluate(([name, text]) => {
          if (name) document.querySelector('.xm-overlay-root').setAttribute(name, 'true')
          document.querySelector('.xm-toast > span').textContent = text
          // 名字中间没有空格，断不了行的时候最容易伸出去。
        }, [attribute, `已导出 1,204 条，文件名 ${'quarterly-sales-report_'.repeat(9)}.csv`])
        const [toast, action, version] = [await boxOf(page.locator('.xm-toast')), await boxOf(page.locator('.xm-toast > button')), await boxOf(page.locator('.xm-versionbar > button'))]
        const measured = JSON.stringify({ toast, action, version })
        // 提示在最底下，登录页没有版本号，别处让在版本号左边。
        assert.ok(toast.left >= contentLeft && toast.right <= (attribute === 'data-signed-out' ? width : version.left) && toast.bottom <= height, measured)
        // 最多三行，从底下往上长，不会长到页面中间去。
        assert.ok(action.right <= toast.right && action.bottom <= toast.bottom && toast.bottom - toast.top <= 66, measured)
      })
    }
  }
}
