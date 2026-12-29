import assert from 'node:assert/strict'

// 正式设置窗口，主程序只提供本机夹具。测试自己决定保存回话和通知的先后。
function installRenameHost() {
  if (location.search !== '?a7-rename') return
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '尚未接入', retryable: false } })
  const fixture = import('/xingmang/panels/host/fake-bridge.ts')
  const state = window.renameTest = { writes: [], opened: [], taken: 0 }
  const listeners = { account: new Set(), window: new Set(), messages: new Set() }
  const subscribe = (name) => (fn) => { listeners[name].add(fn); return () => listeners[name].delete(fn) }
  const emit = (name, event) => { for (const fn of listeners[name]) fn(event) }
  let userId = 7
  let saved
  const session = async () => (await fixture).createFakeSession({ userId, revision: userId === 7 ? 1 : 2, ...(saved && { account: saved }) })
  let target = null
  state.notify = () => {
    target = { kind: 'conversation', conversationId: 'finished' }
    emit('messages', { type: 'open-requested', sessionRevision: 1 })
  }
  state.updates = () => emit('window', { type: 'page-requested', page: 'updates' })
  state.switchAccount = async () => {
    userId = 8
    emit('account', { type: 'session-changed', sessionRevision: 2, session: await session() })
  }
  const domains = {
    avatars: { subscribe: quiet, getAvatar: async () => ok({ kind: 'initial' }) },
    settings: { subscribe: quiet, getSettings: async () => ok({
      settings: { scale: '100', theme: 'system', closeBehavior: 'ask' },
      unavailable: [], pendingRestart: [], problemReportingNoticeShown: true, instructions: '',
    }) },
    updates: { subscribe: quiet, getState: async () => ok({ state: { status: 'current' }, currentVersion: '1.0', releases: [] }) },
    messages: {
      subscribe: subscribe('messages'),
      getSnapshot: async () => ok({ categories: [], items: [], unreadCount: 0 }),
      takeRequested: async () => {
        const result = ok({ target })
        if (target) state.taken++
        target = null
        return result
      },
    },
  }
  window.xingmangUi = {
    window: { subscribe: subscribe('window'), getState: async () => ok((await fixture).fakeWindowState), reportReady: async () => ok({ recorded: true }) },
    account: {
      subscribe: subscribe('account'),
      getSession: async () => ok(await session()),
      getProfile: async () => ok((await session()).account),
      getRememberedLogin: async () => ok({ hasStoredCredential: false }),
      listLoginDevices: async () => ok([]),
      updateDisplayName: async ({ displayName }) => {
        state.writes.push(displayName)
        const profile = { ...(await session()).account, displayName }
        const success = await new Promise(resolve => { state.finish = resolve })
        if (!success) return { ok: false, error: { code: 'NETWORK_ERROR', customerMessage: '未能保存', retryable: true } }
        if (userId === profile.userId) {
          saved = profile
          emit('account', { type: 'profile-changed', sessionRevision: 1, profile })
        }
        return ok(profile)
      },
    },
    chat: {
      subscribe: quiet, listProviders: unsupported, getToolColumnPreferences: unsupported,
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId }, maxTextLength: 1000, drafts: [] }),
      saveDraft: async () => ok({ kept: true }),
      listConversations: async () => ok({ items: [], nextCursor: null }),
      listProjects: async () => ok({ items: [], nextCursor: null, hasMore: false }),
      getConversationStatus: async () => ok({ items: [], tools: [] }),
      getConversation: async ({ conversationId }) => {
        state.opened.push(conversationId)
        const { createFakeConversation, createFakeMessage } = await fixture
        return ok(createFakeConversation(conversationId, { messages: [createFakeMessage('a', 't', 'assistant', '通知里的回复')] }))
      },
    },
    billing: { subscribe: quiet, getBalance: unsupported, getCapabilities: unsupported },
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
  }
}

export default function register({ check, visit }) {
  let installed = false
  const paint = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const settings = page => page.getByRole('dialog', { name: '设置' })
  const button = (page, name) => settings(page).getByRole('button', { name })
  const editor = page => settings(page).getByRole('textbox', { name: '昵称' })

  async function saveAndLeave(page) {
    if (!installed) {
      await page.addInitScript(installRenameHost)
      installed = true
    }
    await visit(page, '/xingmang/panels/host/index.html?a7-rename', '.composer')
    await page.getByRole('button', { name: /客户甲/ }).first().click()
    await page.getByRole('menuitem', { name: '设置' }).click()
    await button(page, '修改昵称').click()
    await editor(page).fill('新昵称')
    await button(page, '保存').click()
    await page.waitForFunction(() => Boolean(window.renameTest.finish))
    await button(page, '通用设置').click()
    await settings(page).getByRole('heading', { name: '通用设置' }).waitFor()
    assert.equal(await editor(page).count(), 0)
  }

  async function notify(page) {
    await page.evaluate(() => window.renameTest.notify())
    await paint(page)
    assert.equal(await page.evaluate(() => window.renameTest.taken), 1)
  }

  async function expectReply(page) {
    await page.getByText('通知里的回复', { exact: true }).waitFor({ timeout: 5000 })
    await paint(page)
    assert.deepEqual(await page.evaluate(() => window.renameTest.opened), ['finished'])
    assert.deepEqual(await page.evaluate(() => window.renameTest.writes), ['新昵称'])
  }

  check('A-7 a successful rename after leaving the profile releases the tray and the next notice', async page => {
    await saveAndLeave(page)
    const original = await settings(page).elementHandle()
    await page.evaluate(() => window.renameTest.finish(true))
    await page.getByText('昵称已修改').waitFor()
    await paint(page)
    await page.evaluate(() => window.renameTest.updates())
    await button(page, '检查更新').waitFor({ timeout: 5000 })
    assert.equal(await original.evaluate(node => node.isConnected), true)
    await notify(page)
    await expectReply(page)
  })

  check('A-7 a notice already taken opens exactly once when a rename finishes on another page', async page => {
    await saveAndLeave(page)
    await notify(page)
    assert.deepEqual(await page.evaluate(() => window.renameTest.opened), [])
    await page.evaluate(() => window.renameTest.finish(true))
    await expectReply(page)
  })

  for (const mode of ['failed save', 'later edit', 'new draft with the same text']) {
    check(`A-7 keeps the nickname and the notice waiting after a ${mode}`, async page => {
      await saveAndLeave(page)
      if (mode !== 'failed save') {
        await button(page, /账号资料/).click()
        if (mode === 'new draft with the same text') {
          await button(page, '取消').click()
          await button(page, '修改昵称').click()
        }
        await editor(page).fill(mode === 'later edit' ? '再改一次' : '新昵称')
      }
      await notify(page)
      await page.evaluate(success => window.renameTest.finish(success), mode !== 'failed save')
      if (mode === 'failed save') await button(page, /账号资料/).click()
      else await page.getByText('昵称已修改').waitFor()
      await paint(page)
      assert.deepEqual(await page.evaluate(() => window.renameTest.opened), [])
      assert.equal(await editor(page).inputValue(), mode === 'later edit' ? '再改一次' : '新昵称')
      await button(page, '取消').click()
      await expectReply(page)
    })
  }

  check('A-7 finishing a rename still waits for a separate instructions draft', async page => {
    await saveAndLeave(page)
    await button(page, '对话偏好').click()
    await button(page, '编辑').click()
    const dialog = page.getByRole('dialog', { name: '自定义指令' })
    const text = dialog.getByRole('textbox', { name: '自定义指令' })
    await text.fill('指令还没写完')
    await page.keyboard.press('Escape')
    await settings(page).getByText('有未保存的修改').waitFor()
    await notify(page)
    await page.evaluate(() => window.renameTest.finish(true))
    await page.getByText('昵称已修改').waitFor()
    await paint(page)
    assert.deepEqual(await page.evaluate(() => window.renameTest.opened), [])
    await button(page, '编辑').click()
    assert.equal(await text.inputValue(), '指令还没写完')
    // Cancel keeps the draft (X-261). Putting the text back is what leaves nothing unsaved.
    await text.fill('')
    await dialog.getByRole('button', { name: '取消' }).click()
    await expectReply(page)
  })

  check('A-7 a late rename cannot open the first account’s notice for a different person', async page => {
    await saveAndLeave(page)
    await notify(page)
    await page.evaluate(() => window.renameTest.switchAccount())
    await page.getByRole('button', { name: /客户乙/ }).first().waitFor()
    await page.evaluate(() => window.renameTest.finish(true))
    await paint(page)
    assert.deepEqual(await page.evaluate(() => window.renameTest.opened), [])
  })
}
