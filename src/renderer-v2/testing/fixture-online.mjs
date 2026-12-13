// 只有回环网卡的隔离容器里，Playwright 恢复请求后 navigator.onLine 仍是 false。
// 只模拟这些 Chromium 夹具的在线信号，保留本地路由限制和 setOffline(true) 的原生断网行为。
const sessions = new WeakMap()

export async function mockOnlineIfRequested(page) {
  if (process.env.XINGMANG_E2E_MOCK_ONLINE !== '1') return
  let session = sessions.get(page)
  if (!session) {
    session = await page.context().newCDPSession(page)
    sessions.set(page, session)
  }
  await session.send('Network.overrideNetworkState', {
    offline: false, latency: 0, downloadThroughput: 1_000_000, uploadThroughput: 1_000_000, connectionType: 'wifi',
  })
}
