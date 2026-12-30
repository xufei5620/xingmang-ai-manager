import assert from 'node:assert/strict'

export default function register({ check, open }) {
  check('storage cleanup refreshes after an empty result and retries even a small remaining copy', async (page) => {
    const [react, client] = await Promise.all([
      page.waitForRequest(/\/deps\/react\.js(?:\?|$)/), page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/), open('首页'),
    ])
    await page.evaluate(async ({ react, client }) => {
      const { default: React } = await import(react)
      const { default: ReactDom } = await import(client)
      const { OverlayRootContext } = await import('/xingmang/panels/ui/Popover.tsx')
      const { dataSettings } = await import('/xingmang/panels/host/settings/local/DataSettings.tsx')
      const ok = (data) => ({ ok: true, data })
      const subscribe = () => () => {}
      const mb = 1024 ** 2
      const messages = window.cleanupMessages = []
      let space = 7
      let removed = 0
      const domains = {
        settings: { subscribe, getSettings: async () => ok({ settings: { sendErrorReports: false, shareUsageStatistics: false }, unavailable: [] }) },
        deviceData: {
          subscribe,
          listBackups: async () => ok({ backups: [], limit: 10 }),
          getStorageUsage: async () => ok({ parts: [{ part: 'reclaimable', bytes: space * mb }] }),
          cleanUp: async () => {
            space = space === 7 ? 2 : 0
            return ok(space ? { freedBytes: 5 * mb, kept: 3 } : { freedBytes: 0 })
          },
        },
        storage: {
          subscribe,
          getState: async () => ok({ state: 'ready', sessionRevision: 1, displayLocation: '素材', lastMove: null, needsReviewWorks: 0 }),
          measureOlderCopies: async () => ok({ bytes: 97 * mb }),
          removeOlderCopies: async () => ok(++removed === 1 ? { freedBytes: 96 * mb, remaining: { bytes: mb, count: 1 } } : { freedBytes: mb }),
        },
      }
      const place = document.body.appendChild(document.createElement('div'))
      place.style.cssText = 'position:fixed;inset:0;overflow:auto;background:white'
      const content = place.appendChild(document.createElement('div'))
      const overlay = place.appendChild(document.createElement('div'))
      const settings = dataSettings.render({
        domains, readyDomains: Object.keys(domains), openFeatures: new Set(), platform: 'windows', showToast: ({ text }) => messages.push(text),
      })
      ReactDom.createRoot(content).render(React.createElement(OverlayRootContext.Provider, { value: overlay }, settings))
    }, { react: react.url(), client: client.url() })

    const button = (name) => page.getByRole('button', { name, exact: true })
    await button('清理 7 MB').click()
    await button('清理 2 MB').click()
    await page.locator('.settings-storage-legend').getByText('0 MB').waitFor()
    assert.deepEqual(await page.evaluate(() => window.cleanupMessages), ['已清理 5 MB，另有 3 项未能清理，请稍后重试', '暂无可清理文件'])

    const clean = button('清理重复的旧副本')
    const dialog = page.getByRole('dialog', { name: '清理重复的旧副本' })
    for (const amount of [97, 1]) {
      await clean.click()
      assert.match(await dialog.innerText(), new RegExp(`约 ${amount} MB`))
      await dialog.getByRole('button', { name: '清理', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      if (amount === 97) await page.getByText('已释放 96 MB，剩余 1 个文件未能清理，请稍后重试').waitFor()
    }
    await page.getByText('已清理，释放 1 MB').waitFor()
    assert.equal(await clean.count(), 0)
  })
}
