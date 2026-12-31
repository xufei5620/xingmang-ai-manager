import assert from 'node:assert/strict'

function installAccountFixture() {
  const params = new URLSearchParams(location.search)
  if (!params.has('account-running-tasks') || window.accountTasks) return
  const siteId = params.get('site') ?? 'xm'
  const fixture = import('/xingmang/panels/host/fake-bridge.ts')
  const ok = data => ({ ok: true, data })
  const quiet = () => () => undefined
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '尚未接入', retryable: false } })
  const state = window.accountTasks = { changed: 0, work: [], unconfirmed: 0, changes: [] }
  const domains = {}
  if (params.has('queued')) {
    const pendingSend = {
      pendingSendId: 'first', phase: 'queued-for-install', savedForReturn: true,
      draft: { providerId: 'codex', text: '安装好再发', attachmentIds: [], skillIds: [], folderId: null },
    }
    const listeners = new Set()
    domains.firstRun = {
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      getState: async () => ok({
        sessionRevision: 1, homeInputReady: true, pendingSend,
        defaultTool: { effectiveProviderId: 'codex', showInstallAction: true, notice: null },
        installState: { providerId: 'codex', phase: 'installing-runtime', step: 'runtime' },
        upgradeNotice: { visible: false },
      }),
    }
    state.setPhase = phase => {
      for (const listener of listeners) listener({ type: 'pending-send-changed', sessionRevision: 1, pendingSend: { ...pendingSend, phase } })
    }
  }
  const change = async target => {
    state.changed++
    state.changes.push(target?.savedAccountId ?? 'logout')
    return unsupported()
  }
  window.xingmangUi = {
    window: { subscribe: quiet, getState: async () => ok((await fixture).fakeWindowState), reportReady: async () => ok({ recorded: true }) },
    account: {
      subscribe: quiet, logout: change, switchSavedAccount: change,
      getProfile: async () => ok((await fixture).createFakeSession().account),
      getSession: async () => {
        const session = (await fixture).createFakeSession({ runningWork: state.work, unconfirmedMessageCount: state.unconfirmed })
        const accountKind = siteId === 'xm' ? 'xingmang' : 'legacy'
        return ok({ ...session, lease: { ...session.lease, siteId }, capabilities: { ...session.capabilities, accountKind, supportsSavedAccountSwitch: true } })
      },
      listSavedAccounts: async () => ok([{ savedAccountId: 'other', username: 'other', displayName: '客户乙', isCurrent: false, sessionExpired: false }]),
    },
    chat: {
      subscribe: quiet, listProviders: unsupported, getToolColumnPreferences: unsupported,
      listDrafts: async () => ok({ owner: { siteId, userId: 7 }, maxTextLength: 1000, drafts: [] }),
      listConversations: async () => ok({ items: [], nextCursor: null }),
      listProjects: async () => ok({ items: [], nextCursor: null, hasMore: false }),
      getConversationStatus: async () => ok({ items: [], tools: [] }),
    },
    billing: { subscribe: quiet, getBalance: unsupported, getCapabilities: unsupported },
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
  }
}

async function openInstallWarning(page, visit, site, switching, queued = false) {
  await page.addInitScript(installAccountFixture)
  await visit(page, `/xingmang/panels/host/index.html?account-running-tasks&site=${site}${queued ? '&queued' : ''}`, '.composer')
  await page.evaluate(() => { window.accountTasks.work = [{ label: '首页工具安装', count: 1, mayCost: false, mayStop: true }] })
  await page.getByRole('button', { name: /客户甲/ }).first().click()
  if (switching) {
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /客户乙/ }).click()
  } else {
    await page.getByRole('menuitem', { name: '退出登录' }).click()
  }
  const ask = switching ? page.getByRole('alertdialog', { name: '切换账号' }) : page.getByRole('dialog', { name: '退出登录' })
  assert.match(await ask.innerText(), /首页工具安装.*可能会中断安装/)
  if (queued) assert.match(await ask.innerText(), /待发送消息未发出.*需要自己点发送/)
  const confirm = async () => {
    // 就地换出的确认按钮要留够半秒读提示，和其他账号菜单用例一致。
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600)))))
    await ask.getByRole('button', { name: switching ? '继续切换' : '退出登录' }).click()
  }
  return { ask, confirm }
}

export default function register({ check, visit }) {
  for (const switching of [false, true]) {
    const action = switching ? 'switch' : 'logout'
    for (const site of ['xm', 'api']) {
      check(`${site} ${action} asks again in the open dialog when the first message starts a paid chat`, async page => {
        const { ask, confirm } = await openInstallWarning(page, visit, site, switching, true)
        await page.evaluate(() => {
          window.accountTasks.setPhase('dispatched')
          window.accountTasks.work = [{ label: '对话', count: 1, mayCost: true }]
        })
        await confirm()
        await page.waitForFunction(() => window.accountTasks.changed || document.body.innerText.includes('可能已扣费'))
        assert.deepEqual(await page.evaluate(() => window.accountTasks.changes), [])
        assert.match(await ask.innerText(), /对话 1 项.*将停止.*可能已扣费/)
        assert.doesNotMatch(await ask.innerText(), /中断安装/)
        assert.doesNotMatch(await ask.innerText(), /待发送消息未发出|需要自己点发送/)
        await ask.getByRole('button', { name: '取消' }).click()
        await ask.waitFor({ state: 'detached' })
        assert.equal(await page.evaluate(() => window.accountTasks.changed), 0)
      })
    }

    check(`${action} rechecks the queued draft even when the task list has not changed`, async page => {
      const { ask, confirm } = await openInstallWarning(page, visit, 'xm', switching, true)
      await page.evaluate(() => window.accountTasks.setPhase('auto-dispatching'))
      await confirm()
      await page.waitForFunction(() => window.accountTasks.changed || document.body.innerText.includes('还没确认送达'))
      assert.deepEqual(await page.evaluate(() => window.accountTasks.changes), [])
      assert.match(await ask.innerText(), /还没确认送达.*请先核对发送结果/)
      assert.doesNotMatch(await ask.innerText(), /待发送消息未发出/)
      await confirm()
      await page.waitForFunction(() => window.accountTasks.changed === 1)
      assert.deepEqual(await page.evaluate(() => window.accountTasks.changes), [switching ? 'other' : 'logout'])
    })

    check(`${action} stays put on a failed recheck and ignores a reply after cancellation`, async page => {
      const { ask, confirm } = await openInstallWarning(page, visit, 'api', switching)
      await page.evaluate(() => {
        const account = window.xingmangUi.account
        const read = account.getSession
        let failed = false
        account.getSession = async () => {
          if (!failed) {
            failed = true
            throw new Error('disconnected')
          }
          await new Promise(resolve => { window.resumeTaskRead = resolve })
          return read()
        }
      })
      await confirm()
      await page.waitForFunction(() => window.accountTasks.changed || document.body.innerText.includes('暂时无法确认哪些任务'))
      assert.equal(await page.evaluate(() => window.accountTasks.changed), 0)
      assert.match(await ask.innerText(), /暂时无法确认哪些任务/)
      await confirm()
      await page.waitForFunction(() => Boolean(window.resumeTaskRead))
      await ask.getByRole('button', { name: '取消' }).click()
      await ask.waitFor({ state: 'detached' })
      await page.evaluate(() => { window.resumeTaskRead() })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
      assert.deepEqual(await page.evaluate(() => window.accountTasks.changes), [])
    })

    check(`${action} checks each new warning and proceeds once only after the user accepts the current one`, async page => {
      const { ask, confirm } = await openInstallWarning(page, visit, 'xm', switching)
      await page.evaluate(() => {
        window.accountTasks.work = []
        window.accountTasks.unconfirmed = 1
      })
      await confirm()
      await page.waitForFunction(() => window.accountTasks.changed || document.body.innerText.includes('请先查看对话'))
      assert.equal(await page.evaluate(() => window.accountTasks.changed), 0)
      assert.match(await ask.innerText(), /消息可能已经发出.*查看对话/)
      await page.evaluate(() => {
        window.accountTasks.work = [{ label: '对话', count: 1, mayCost: true }]
        window.accountTasks.unconfirmed = 0
      })
      await confirm()
      await ask.getByText(/对话 1 项.*将停止.*可能已扣费/).waitFor()
      assert.doesNotMatch(await ask.innerText(), /请先查看对话/)
      assert.equal(await page.evaluate(() => window.accountTasks.changed), 0)
      await confirm()
      await page.waitForFunction(() => window.accountTasks.changed === 1)
      assert.deepEqual(await page.evaluate(() => window.accountTasks.changes), [switching ? 'other' : 'logout'])
    })
  }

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
