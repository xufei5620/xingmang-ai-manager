import assert from 'node:assert/strict'

// 在预览外壳里挂正式画布。模拟离页和续登时替换接口，旧账号和新账号故意用相同的图片编号。
async function mountCanvas(client) {
  const { default: ReactDom } = await import(client)
  const { canvasPage } = await import('/xingmang/panels/host/pages/CanvasPage.tsx')
  const ok = (data) => ({ ok: true, data })
  const subscribe = () => () => undefined
  const picture = { assetId: 'cup', title: '咖啡', kind: 'image', width: 800, height: 400 }
  const canvas = {
    subscribe,
    getOverview: async () => ok({ folderReady: true, maximumNodes: 500, features: { image: true } }),
    listProjects: async () => ok([]),
    listTurns: async () => ok([]),
    getGenerationOptions: async () => ok({ image: [], video: [] }),
    importPictures: async () => ok({ assets: [picture], skipped: 0 }),
    getAssetImage: async () => ok({ ...picture, dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=' }),
  }
  const place = document.createElement('div')
  place.style.display = 'contents'
  document.querySelector('.xm-app-layout').replaceWith(place)
  const root = ReactDom.createRoot(place)
  const scope = {}
  window.leaveCanvas = () => root.render(null)
  window.openCanvas = (sameAccount = true) => root.render(canvasPage.render({
    domains: { canvas: { ...canvas }, storage: { subscribe } },
    accountScope: sameAccount ? scope : {}, signedIn: true, platform: 'windows', openFeatures: new Set(), showToast() {},
  }))
  window.openCanvas()
}

export default function register({ check, open }) {
  check('canvas keeps an unsubmitted crop and edit prompt through a remount only for the same account', async (page) => {
    const [client] = await Promise.all([page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/), open('应用2_全部画布', '.xm-app-layout')])
    await page.evaluate(mountCanvas, client.url())
    const choose = async () => {
      await page.getByRole('button', { name: '修改图片', exact: true }).click()
      await page.getByRole('button', { name: '选择图片' }).click()
    }
    const reopen = async (same) => {
      await page.evaluate(() => window.leaveCanvas())
      await page.locator('.xm-app-layout').waitFor({ state: 'detached' })
      await page.evaluate((same) => window.openCanvas(same), same)
    }
    await choose()
    const prompt = page.locator('.canvas-edit textarea')
    await prompt.fill('保留杯柄的花纹')
    await page.getByRole('tab', { name: '裁剪' }).click()
    const ratio = page.getByRole('radio', { name: /^3:4/ })
    await ratio.click()
    const frame = page.locator('.canvas-crop')
    await frame.press('ArrowLeft')
    const box = await frame.getAttribute('style')
    await reopen(true)
    await page.locator('.canvas-edit').waitFor()
    assert.equal(await page.getByRole('tab', { name: '裁剪' }).getAttribute('aria-selected'), 'true')
    assert.equal(await ratio.getAttribute('aria-checked'), 'true')
    assert.equal(await frame.getAttribute('style'), box)
    await page.getByRole('tab', { name: '局部修改' }).click()
    assert.equal(await prompt.inputValue(), '保留杯柄的花纹')
    await reopen(false)
    await choose()
    assert.equal(await prompt.inputValue(), '')
    await page.getByRole('tab', { name: '裁剪' }).click()
    assert.equal(await ratio.getAttribute('aria-checked'), 'false')
  })
}
