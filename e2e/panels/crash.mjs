import assert from 'node:assert/strict'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { createPageErrorCollector } from '../page-errors.mjs'

function focusIsInside(locator) {
  return locator.evaluate((element) => element.contains(document.activeElement))
}

// 预览和正式故障页使用不同的构建配置。只在内存里打包这一页，不能读到主界面或上一次构建的样式。
async function serveCrashBundle(page) {
  const { output } = await build({
    configFile: fileURLToPath(new URL('../../xingmang/panels/vite.crash.config.ts', import.meta.url)),
    build: { write: false },
    logLevel: 'error',
  })
  const files = new Map(output.map((file) => ['/' + file.fileName, file]))
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' }
  await page.route('**/*', (route) => {
    const file = files.get(new URL(route.request().url()).pathname)
    if (!file) return route.abort()
    const body = file.type === 'chunk' ? file.code : Buffer.from(file.source)
    return route.fulfill({ body, contentType: types[extname(file.fileName)] })
  })
  // 让“重新加载”一直停在转圈那一步，直接量真实按钮和图标的样式。
  await page.addInitScript(() => {
    const ok = async () => ({ ok: true, data: {} })
    window.xingmangUi = {
      window: { getState: ok, subscribe() {}, reportReady: ok },
      recovery: { getInfo: ok, reload: () => new Promise(() => {}) },
    }
  })
}

export default function register({ check, open, visit }) {
  check('the standalone crash bundle enlarges small text and respects both app and system motion settings', async (shared) => {
    const errors = createPageErrorCollector()
    const page = errors.watch(await shared.context().browser().newPage())
    try {
      await serveCrashBundle(page)
      async function read(query, reducedMotion) {
        await page.emulateMedia({ reducedMotion })
        await visit(page, '/crash.html?again=1&classic=1' + query, '.xm-crash p')
        await page.getByRole('button', { name: '重新加载' }).click()
        return page.locator('.xm-crash .turning').evaluate((spinner) => {
          const button = getComputedStyle(spinner.closest('button'))
          return {
            detail: getComputedStyle(document.querySelector('.xm-crash p')).fontSize,
            button: button.fontSize,
            heading: getComputedStyle(document.querySelector('.xm-crash h1')).fontSize,
            transition: button.transitionProperty,
            animation: getComputedStyle(spinner).animationName,
          }
        })
      }
      const normal = await read('', 'no-preference')
      assert.deepEqual(normal, { detail: '15px', button: '14px', heading: '24px', transition: 'background, color, box-shadow, transform, filter', animation: 'xm-spin' })
      const still = { ...normal, transition: 'none', animation: 'none' }
      assert.deepEqual(await read('', 'reduce'), still)
      assert.deepEqual(await read('&reducedMotion=1', 'no-preference'), still)
      assert.deepEqual(await read('&largeText=1', 'no-preference'), { ...normal, detail: '17px', button: '16px' })
      assert.deepEqual(await read('&largeText=1&reducedMotion=1', 'no-preference'), { ...still, detail: '17px', button: '16px' })
      errors.assertNone()
    } finally {
      await page.close()
    }
  })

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
