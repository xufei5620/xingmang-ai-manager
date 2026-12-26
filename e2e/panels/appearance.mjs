import assert from 'node:assert/strict'

// “大字模式”靠打包时改写字号，这里跑的是没打包的页面，看不到；它的用例在 xingmang/panels/scripts/large-text.test.ts。
export default function register({ check, open }) {
  check('more contrast darkens secondary text and outlines the switches', async (page) => {
    await open('设置_外观设置', '.settings-themes')
    const read = () => page.locator('.xm-app').evaluate((element) => getComputedStyle(element).getPropertyValue('--ink-3').trim())
    const before = await read()
    await page.getByRole('switch', { name: '增强对比度' }).click()
    assert.notEqual(await read(), before)
    const other = await page.getByRole('switch', { name: '大字模式' }).elementHandle()
    // 开关变颜色有一小段动画。
    await page.waitForFunction((element) => getComputedStyle(element).backgroundColor === 'rgb(108, 122, 145)', other)
  })
}
