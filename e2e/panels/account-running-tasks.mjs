import assert from 'node:assert/strict'

function installAccountFixture() {
  if (location.search !== '?account-running-tasks') return
  const fixture = import('/xingmang/panels/host/fake-bridge.ts')
  const ok = data => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '尚未接入', retryable: false } })
  const state = window.accountTasks = { changed: 0, work: [], unconfirmed: 0 }
  const change = async () => { state.changed++; return unsupported() }
  window.xingmangUi = {
    window: { subscribe: quiet, getState: async () => ok((await fixture).fakeWindowState), reportReady: async () => ok({ recorded: true }) },
    account: {
      subscribe: quiet, logout: change, switchSavedAccount: change,
      getProfile: async () => ok((await fixture).createFakeSession().account),
      getSession: async () => {
        const session = (await fixture).createFakeSession({ runningWork: state.work, unconfirmedMessageCount: state.unconfirmed })
        return ok({ ...session, capabilities: { ...session.capabilities, supportsSavedAccountSwitch: true } })
      },
      listSavedAccounts: async () => ok([{ savedAccountId: 'other', username: 'other', displayName: '客户乙', isCurrent: false, sessionExpired: false }]),
    },
    chat: {
      subscribe: quiet, listProviders: unsupported, getToolColumnPreferences: unsupported,
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 1000, drafts: [] }),
      listConversations: async () => ok({ items: [], nextCursor: null }),
      listProjects: async () => ok({ items: [], nextCursor: null, hasMore: false }),
      getConversationStatus: async () => ok({ items: [], tools: [] }),
    },
    billing: { subscribe: quiet, getBalance: unsupported, getCapabilities: unsupported },
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
  }
}

export default function register({ check, visit }) {
  check('leaving the account rechecks the first message after a home install and lets the user stay', async page => {
    await page.addInitScript(installAccountFixture)
    await visit(page, '/xingmang/panels/host/index.html?account-running-tasks', '.composer')
    const account = page.getByRole('button', { name: /客户甲/ }).first()
    await page.evaluate(() => { window.accountTasks.work = [{ label: '首页工具安装', count: 1, mayCost: false, mayStop: true }] })
    await account.click()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const signOut = page.getByRole('dialog', { name: '退出登录' })
    assert.match(await signOut.innerText(), /首页工具安装.*退出登录可能会中断安装/)
    await signOut.getByRole('button', { name: '取消' }).click()
    await page.evaluate(() => {
      window.accountTasks.work = []
      window.accountTasks.unconfirmed = 1
    })
    await account.click()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /客户乙/ }).click()
    const ask = page.getByRole('alertdialog', { name: '切换账号' })
    const text = await ask.innerText()
    assert.match(text, /消息可能已经发出.*查看对话/)
    assert.doesNotMatch(text, /安装|将停止/)
    await ask.getByRole('button', { name: '取消' }).click()
    assert.equal(await page.evaluate(() => window.accountTasks.changed), 0)
  })
}
