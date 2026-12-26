import assert from 'node:assert/strict'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

export default function register({ check, open }) {
  // 整个界面打不开时换上的那一页，按钮点完就换成别的，用键盘的人不能丢了位置。
  check('the crash page keeps the keyboard where the customer is, through export, asking and going back', async (page) => {
    await open('界面出错4_试用包', '.xm-crash')
    const title = page.getByRole('heading', { level: 1 })
    const press = async (name) => {
      await page.getByRole('button', { name }).focus()
      await page.keyboard.press('Enter')
    }
    await press('联系客服')
    assert.equal(await page.getByRole('img', { name: '客服二维码' }).count(), 1)
    assert.equal(await focusIsInside(title), true)

    await press('导出诊断报告')
    await page.getByText('诊断报告已保存到“下载”文件夹，扫码后发送给客服').waitFor()
    assert.equal(await focusIsInside(title), true)

    await press('切回经典界面')
    await page.getByText('需要重新启动，2 个正在进行的任务将停止').waitFor()
    await press('取消')
    await page.getByText('诊断报告已保存到“下载”文件夹').waitFor()
    assert.equal(await title.textContent(), '界面加载失败')
    assert.equal(await focusIsInside(title), true)
  })

  check('the crash page takes one press only while it reloads', async (page) => {
    await open('界面出错1_加载失败', '.xm-crash')
    await page.getByRole('button', { name: '重新加载' }).click()
    await page.getByText('正在重新加载').waitFor()
    assert.equal(await page.locator('.xm-crash button:enabled').count(), 0)
    await page.getByRole('heading', { name: '界面仍无法加载' }).waitFor()
  })

  // 一页坏了不能连累整个窗口，也不能一直坏着：换一页、再回来、重新加载都要重新试。
  check('a page that fails leaves the sidebar working and gets a fresh start when the customer comes back', async (page) => {
    await open('状况5_页面加载失败', '.xm-page-error')
    const failure = page.getByRole('heading', { name: '页面加载失败' })
    assert.equal(await failure.count(), 1)
    await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
    assert.equal(await failure.count(), 0)
    assert.equal(await page.getByRole('heading', { name: '历史对话' }).count(), 1)
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.locator('.composer').first().waitFor()

    await open('状况5_页面加载失败', '.xm-page-error')
    await page.getByRole('button', { name: '重新加载' }).click()
    await page.locator('.composer').first().waitFor()
    assert.equal(await failure.count(), 0)
  })
}
