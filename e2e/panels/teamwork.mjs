import assert from 'node:assert/strict'

/** 给真分工页一份待处理的记录。所有发送都只记在本页。 */
function installTeamworkHost({ refuseFirst = false, pendingNote = false, withApps = false }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入' } })) })
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const failed = {
    teamworkId: 'team', conversationId: 'old', revision: 7, status: 'plan-failed', title: '整理旅行照片', request: '把照片按日期分类', folderName: '照片',
    coordinatorProviderId: 'codex', coordinatorRejected: true, startBlockedReason: '这个模型暂时用不了，换一个模型试试', planMayHaveCharged: true, updatedAt: '2026-12-28T00:00:00.000Z',
    providers: [
      { providerId: 'codex', displayName: 'Codex', available: true, unavailableLabel: null },
      { providerId: 'grok', displayName: 'Grok', available: true, unavailableLabel: '仅限主 AI' },
      { providerId: 'claude', displayName: 'Claude Code', available: false, unavailableLabel: '未安装' },
    ],
    tasks: [], approvals: [], questions: [], entries: [], summary: [],
  }
  window.planCalls = []
  window.readsAfterRefusal = 0
  if (pendingNote) {
    failed.status = 'awaiting-customer'
    failed.tasks = [{
      taskId: 'draft', title: '起草说明', stage: 1, providerId: 'codex', reviewerProviderId: 'grok',
      phase: 'review', status: 'needs-decision', steps: [], customerNote: '补上日期', hasPendingNote: true,
      reviews: [{ reviewId: 'check', reviewerProviderId: 'grok', verdict: 'failed', summary: '未能完整检查。' }],
      decision: { kind: 'review-denied', customerMessage: '未能完整检查。' },
    }]
  }
  const drafts = new Map()
  const accountListeners = new Set()
  let customer = 7
  window.changeTeamworkLogin = async (userId, revision) => {
    // 真程序按账号分开存。换成另一个人，就读不到上一个人没发的那句。
    if (userId !== null && userId !== customer) drafts.clear()
    if (userId !== null) customer = userId
    const { createFakeSession } = await setup
    const event = userId === null
      ? { type: 'session-expired', sessionRevision: revision, notice: { expiredUserId: 7, identifierHint: 'member-7', reason: 'sessionExpired', customerMessage: '登录已过期' } }
      : { type: 'session-changed', sessionRevision: revision, session: createFakeSession({ userId, revision }) }
    for (const listen of accountListeners) listen(event)
  }
  window.teamworkReads = []
  const teamwork = {
    // 放在页面外面，重开页面就像重开星芒。
    readStartDraft: async () => ok(JSON.parse(sessionStorage.getItem('teamwork-start-draft') ?? 'null')),
    async saveStartDraft({ folderId, ...words }) {
      if (words.text) sessionStorage.setItem('teamwork-start-draft', JSON.stringify({ ...words, folder: folderId && { folderId, name: '销售数据' } }))
      else sessionStorage.removeItem('teamwork-start-draft')
      return ok(null)
    },
    listFollowUpDrafts: async () => ok(structuredClone([...drafts.values()])),
    async saveFollowUpDraft(input) {
      if (input.text) drafts.set(input.conversationId, structuredClone(input))
      else drafts.delete(input.conversationId)
      return ok(null)
    },
    subscribe(listener) {
      window.addTeamworkNote = () => {
        failed.revision++
        failed.tasks[0].customerNote = '补上地点'
        listener({ type: 'teamwork-updated', snapshot: structuredClone(failed) })
      }
      return () => undefined
    },
    async actOnTask(input) {
      window.planCalls.push(input)
      return ok(structuredClone(failed))
    },
    // 真桥返回的是副本。不能让服务端改名单时，页面没重读也能看见新选项。
    list: async () => ok([structuredClone(failed)]),
    getByConversation: async () => {
      if (refuseFirst && window.planCalls.length === 1) window.readsAfterRefusal++
      return ok(structuredClone(failed))
    },
    async sendMessage(input) {
      window.planCalls.push(input)
      await new Promise((resolve) => { window.finishMessage = resolve })
      if (drafts.get(failed.conversationId)?.clientRequestId === input.clientRequestId) drafts.delete(failed.conversationId)
      return ok(structuredClone(failed))
    },
    async regeneratePlan(input) {
      window.planCalls.push(input)
      if (refuseFirst && window.planCalls.length === 1) {
        failed.providers = [{ providerId: 'claude', displayName: 'Claude Code', available: true, unavailableLabel: null }]
        return { ok: false, error: { code: 'PROVIDER_UNAVAILABLE', customerMessage: '所选 AI 暂不可用，请更换。' } }
      }
      await new Promise((resolve) => { window.finishPlan = resolve })
      return ok({ ...structuredClone(failed), revision: 8, status: 'planning', coordinatorProviderId: input.coordinatorProviderId })
    },
  }
  // 每次登录拿到的是新包的一层；用例要改返回的内容，改这一份。
  window.teamworkService = teamwork
  const taskRollback = service({ subscribe: quiet })
  window.xingmangUi = {
    account: service({
      getSession: async () => ok((await setup).createFakeSession()),
      subscribe(listen) { accountListeners.add(listen); return () => accountListeners.delete(listen) },
    }),
    window: service({ getState: async () => ok((await setup).fakeWindowState), subscribe: quiet }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({
      subscribe: quiet,
      async listProviders() {
        const { createFakeProvider, createFakeCatalog } = await setup
        return ok(createFakeCatalog([createFakeProvider('codex'), createFakeProvider('claude')]))
      },
      listConversations: async () => ok({ items: [], nextCursor: null }),
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [] }),
    }),
    domains: {
      list: async () => ok({ ready: ['teamwork', 'taskRollback', ...withApps ? ['appCenter'] : []], failed: [] }),
      forSession: (revision) => ({
        // 用例会在页面打开以后换掉 teamworkService 的某一个方法，抄一份就换不到了。
        teamwork: Object.assign(Object.create(teamwork), {
          async getByConversation(input) {
            window.teamworkReads.push([revision, input.conversationId])
            if (revision === null) return { ok: false, error: { code: 'LOGIN_REQUIRED', customerMessage: '登录过期，无法读取分工' } }
            return teamwork.getByConversation(input)
          },
        }),
        taskRollback,
        appCenter: service({ subscribe: quiet, listApps: async () => ok([]) }),
      }),
    },
  }
}

export default function register({ check, open, visit }) {
  const openTeamwork = (scenario) => open(scenario, '.teamwork')

  async function startSlowTeamwork(page, fromHome = false) {
    await page.setViewportSize({ width: 960, height: 560 })
    const sidebar = page.locator('.xm-sidebar')
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.xm-sidebar')
    await page.evaluate(() => {
      window.appsHost.waitForTeamwork = (id) => new Promise((resolve) => {
        window.pendingTeamwork = { id, resolve }
      })
    })
    const card = page.getByRole('button', { name: '打开多 AI 分工' })
    const apps = sidebar.getByRole('button', { name: '应用中心' })
    if (fromHome) {
      await page.getByRole('button', { name: '切换 AI，当前：Codex' }).click()
      await page.getByRole('switch', { name: '多 AI 分工' }).click()
      await page.keyboard.press('Escape')
    } else {
      await apps.click()
      await card.click()
    }
    const field = page.getByRole('textbox', { name: '向 Codex 描述你的任务' })
    const send = page.locator('.composer-send')
    await field.fill('制作陶艺课预约网页')
    await send.click()
    await page.waitForFunction(() => Boolean(window.pendingTeamwork))
    if (fromHome) await apps.click()
    else await page.getByRole('button', { name: /^返回/ }).click()
    await card.waitFor()
    return { field, send, card, sidebar }
  }

  check('teamwork creation from home stays blocked there until accepted, while its own page can be written', async (page) => {
    const { field, send, card, sidebar } = await startSlowTeamwork(page, true)
    await card.click()
    assert.equal(await field.inputValue(), '')
    await field.fill('整理上周的销售数据')
    assert.equal(await send.isEnabled(), true)
    await page.getByRole('button', { name: /^返回/ }).click()
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    await page.getByText('正在创建分工', { exact: true }).waitFor()
    assert.equal(await send.isDisabled(), true)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls), [['teamwork', '制作陶艺课预约网页']])
  })

  check('a half-written teamwork and its model survive reopening without touching the home page', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitTeamwork(page, shared, { withApps: true })
      const sidebar = page.locator('.xm-sidebar')
      page.setDefaultTimeout(8_000)
      const field = page.locator('.composer textarea')
      const model = page.locator('.composer-model-bar .model')
      const enter = async () => {
        await sidebar.getByRole('button', { name: '应用中心' }).click()
        await page.getByRole('button', { name: '打开多 AI 分工' }).click()
        await page.locator('.teamwork-start').waitFor()
      }
      const goHome = async () => {
        await sidebar.getByRole('button', { name: '首页', exact: true }).click()
        await page.locator('.home-page').waitFor()
      }
      await field.fill('给我讲个笑话')
      const usual = await model.innerText()
      await enter()
      assert.equal(await field.inputValue(), '')
      await field.fill('整理上周的销售数据')
      await model.click()
      const others = page.locator('[role="menuitemradio"][aria-checked="false"]')
      await others.first().click()
      await others.waitFor({ state: 'detached' })
      assert.notEqual(await model.innerText(), usual)
      await goHome()
      assert.equal(await field.inputValue(), '给我讲个笑话')
      assert.equal(await model.innerText(), usual)
      await page.reload()
      await model.waitFor()
      await enter()
      assert.equal(await field.inputValue(), '整理上周的销售数据')
      await field.evaluate((node) => {
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File(['x'], '截图.png', { type: 'image/png' }))
        node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
      })
      await page.getByText('多 AI 分工暂不支持图片和文件，请把文件放进工作文件夹').waitFor()
      // 文件夹没了：说清是哪一个，点过才能开始。
      await page.evaluate(() => sessionStorage.setItem('teamwork-start-draft', JSON.stringify({ clientRequestId: 'old', text: '整理上周的销售数据', folder: null, missingFolder: '销售数据' })))
      await page.reload()
      await model.waitFor()
      await enter()
      const send = page.locator('.composer-send')
      await page.locator('.composer').getByText(/销售数据”没有保留/).waitFor()
      await page.locator('.teamwork-start').evaluate((node) => {
        const dataTransfer = new DataTransfer()
        dataTransfer.items.add(new File(['x'], '截图.png', { type: 'image/png' }))
        node.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
      })
      await page.getByText('多 AI 分工暂不支持图片和文件，请把文件放进工作文件夹').waitFor()
      assert.equal(await send.isDisabled(), true)
      await page.getByRole('button', { name: '知道了' }).click()
      assert.equal(await send.isEnabled(), true)
    } finally {
      await page.close()
    }
  })

  check('teamwork creation keeps the rejected words as well as edits made while waiting', async (page) => {
    const { field, send, card } = await startSlowTeamwork(page)
    await card.click()
    await field.fill('新的需求')
    assert.equal(await send.isDisabled(), true)
    await page.evaluate(() => window.pendingTeamwork.resolve(false))
    await page.getByText('未能创建分工，请重试').waitFor()
    assert.equal(await field.inputValue(), '新的需求')
    await page.getByRole('button', { name: '恢复原文' }).click()
    assert.equal(await field.inputValue(), '制作陶艺课预约网页')
    await page.getByRole('button', { name: '撤销恢复' }).click()
    assert.equal(await field.inputValue(), '新的需求')
    assert.equal(await page.evaluate(() => window.appsHost.calls.length), 1)
  })

  check('a refused teamwork from home does not turn an unrelated new message into a teamwork', async (page) => {
    const { field, sidebar } = await startSlowTeamwork(page, true)
    await page.evaluate(() => window.pendingTeamwork.resolve(false))
    await page.getByText('未能创建分工，请重试').waitFor()
    const home = sidebar.getByRole('button', { name: '首页', exact: true })
    const menu = page.getByRole('button', { name: '切换 AI，当前：Codex' })
    const toggle = page.getByRole('switch', { name: '多 AI 分工' })
    await home.click()
    await menu.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'true')
    await page.keyboard.press('Escape')
    await field.fill('给我讲个笑话')
    await sidebar.getByRole('button', { name: '应用中心' }).click()
    await home.click()
    await menu.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.equal(await page.evaluate(() => window.appsHost.calls.length), 1)
  })

  check('turning teamwork off after a refused home draft survives a page change and a shorter question', async (page) => {
    await visit(page, '/xingmang/panels/preview/apps-host.html', '.xm-sidebar')
    await page.evaluate(() => { window.appsHost.waitForTeamwork = async () => false })
    const menu = page.getByRole('button', { name: '切换 AI，当前：Codex' })
    const toggle = page.getByRole('switch', { name: '多 AI 分工' })
    const field = page.getByRole('textbox', { name: '向 Codex 描述你的任务' })
    const sidebar = page.locator('.xm-sidebar')
    const original = '字'.repeat(20_001)
    await menu.click()
    await toggle.click()
    await page.keyboard.press('Escape')
    await field.fill(original)
    await field.press('Enter')
    await page.getByText('未能创建分工，请重试').waitFor()
    await menu.click()
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    await page.keyboard.press('Escape')
    await sidebar.getByRole('button', { name: '应用中心' }).click()
    await field.waitFor({ state: 'detached' })
    await sidebar.getByRole('button', { name: '首页', exact: true }).click()
    assert.equal(await field.inputValue(), original)
    await menu.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    await page.keyboard.press('Escape')
    await field.fill('这句话怎么改？')
    await field.press('Enter')
    // 夹具里新建普通对话一律回「不能发送」：走到这一步，说明没有再当成分工交出去。
    await page.getByText('预览不能发送', { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls), [['teamwork', original], ['createConversation']])
  })

  check('teamwork creation survives leaving the page and opens the submitted task only once', async (page) => {
    const { field, send, card } = await startSlowTeamwork(page)
    await card.click()
    await field.fill('制作陶艺课预约网页！')
    assert.equal(await send.isDisabled(), true)
    assert.match(await page.locator('.composer [role="status"]').innerText(), /正在创建/)
    await field.press('Enter')
    assert.deepEqual(await page.evaluate(() => window.appsHost.calls), [['teamwork', '制作陶艺课预约网页']])
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
    await page.getByRole('button', { name: /^返回/ }).click()
    await card.click()
    assert.equal((await field.inputValue()).trim(), '制作陶艺课预约网页！')
    assert.equal(await send.isEnabled(), true)
  })

  check('teamwork creation refused while away leaves the draft for a manual retry', async (page) => {
    const { field, send, card } = await startSlowTeamwork(page)
    await page.evaluate(() => window.pendingTeamwork.resolve(false))
    await page.getByText('未能创建分工，请重试').waitFor()
    await card.click()
    assert.equal(await field.inputValue(), '制作陶艺课预约网页')
    assert.equal(await send.isEnabled(), true)
    await send.click()
    await page.waitForFunction(() => window.appsHost.calls.length === 2)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
  })

  check('a teamwork created in the background opens on return without taking over another page', async (page) => {
    const { card } = await startSlowTeamwork(page)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await card.click()
    await page.waitForFunction(() => window.appsHost.openedTeamwork === window.pendingTeamwork.id)
    assert.equal(await page.evaluate(() => window.appsHost.calls.length), 1)
  })

  check('a late teamwork receipt cannot erase another account’s identical draft', async (page) => {
    const { field, send, card, sidebar } = await startSlowTeamwork(page)
    await page.evaluate(() => window.appsHost.switchAccount())
    await field.waitFor()
    await sidebar.getByRole('button', { name: '应用中心' }).click()
    await card.click()
    await field.fill('制作陶艺课预约网页')
    assert.equal(await send.isEnabled(), true)
    await page.evaluate(() => window.pendingTeamwork.resolve(true))
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await field.inputValue(), '制作陶艺课预约网页')
    assert.equal(await page.evaluate(() => window.appsHost.openedTeamwork), undefined)
  })

  async function visitTeamwork(page, shared, options = {}) {
    const origin = new URL(shared.url()).origin
    await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    await page.addInitScript(installTeamworkHost, options)
    await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
  }

  check('teamwork question drafts survive a page change but not an account change', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await visitTeamwork(page, shared)
      await page.evaluate(async () => {
        const teamwork = window.teamworkService
        const team = {
          ...(await teamwork.getByConversation()).data, status: 'awaiting-customer',
          tasks: [{ taskId: 'ask', title: '选图', providerId: 'codex', status: 'awaiting-answer', stage: 1, phase: 'work', steps: [], reviews: [] }],
          questions: [{ questionId: 'q', taskId: 'ask', providerId: 'codex', questions: [{ id: 'cover', question: '哪张做封面？', options: [] }] }],
        }
        teamwork.getByConversation = async () => ({ ok: true, data: structuredClone(team) })
      })
      const sidebar = page.locator('.xm-sidebar')
      const answer = page.getByRole('textbox', { name: '哪张做封面？' })
      async function enter() {
        await sidebar.getByRole('button', { name: '历史对话' }).click()
        await page.locator('li.history-row').getByText('整理旅行照片').click()
        await answer.waitFor()
      }
      await enter()
      await answer.fill('选第二张')
      await sidebar.getByRole('button', { name: '首页', exact: true }).click()
      await answer.waitFor({ state: 'detached' })
      await enter()
      assert.equal(await answer.inputValue(), '选第二张')
      await page.evaluate(() => window.changeTeamworkLogin(8, 2))
      await answer.waitFor({ state: 'detached' })
      await enter()
      assert.equal(await answer.inputValue(), '')
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('the teamwork header refreshes a stale stop without resuming until the customer sees the charge warning and clicks again', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      await visitTeamwork(page, shared)
      await page.evaluate(async () => {
        const teamwork = window.teamworkService
        const team = {
          ...(await teamwork.getByConversation()).data, status: 'stopped',
          tasks: [{ taskId: 'edit', title: '整理', status: 'stopped', providerId: 'codex', stage: 1, phase: 'work', steps: [], reviews: [] }],
        }
        teamwork.getByConversation = async () => ({ ok: true, data: structuredClone(team) })
        teamwork.resume = async (input) => {
          window.planCalls.push(input)
          if (input.revision === 7) {
            team.revision = 8
            team.tasks[0].interruption = { kind: 'unknown-error', mayHaveCharged: true, customerMessage: '未能确认上一次的结果', switchChoices: [] }
            return { ok: false, error: { code: 'STALE_REVISION', customerMessage: '任务清单已更新，请查看后重试。' } }
          }
          return { ok: true, data: { ...team, status: 'running', revision: 9 } }
        }
      })
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('li.history-row').getByText('整理旅行照片').click()
      const header = page.locator('.teamwork .xm-page-header')
      const resume = header.getByRole('button', { name: '继续', exact: true })
      const warning = header.getByText('重试可能再次扣费')
      await resume.waitFor()
      assert.equal(await warning.count(), 0)
      await resume.click()
      await page.getByText('任务清单已更新，请查看后重试。').waitFor()
      await warning.waitFor()
      assert.deepEqual(await page.evaluate(() => window.planCalls), [{ teamworkId: 'team', revision: 7 }])
      assert.equal(await header.evaluate((element) => element.scrollWidth <= element.clientWidth), true)
      await resume.click()
      await resume.waitFor({ state: 'detached' })
      assert.equal(await warning.count(), 0)
      assert.deepEqual(await page.evaluate(() => window.planCalls), [{ teamworkId: 'team', revision: 7 }, { teamworkId: 'team', revision: 8 }])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('the teamwork header asks before repeating a paid review and discards an outdated confirmation', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      await visitTeamwork(page, shared)
      await page.evaluate(async () => {
        const teamwork = window.teamworkService
        const team = {
          ...(await teamwork.getByConversation()).data, status: 'stopped',
          tasks: [{
            taskId: 'edit', title: '整理', status: 'stopped', providerId: 'codex', stage: 1, phase: 'review', steps: [],
            reviewerProviderId: 'grok', reviews: [{ reviewId: 'check', reviewerProviderId: 'grok', verdict: 'failed', summary: null }],
            interruption: { kind: 'unknown-error', hasProgress: true, mayHaveCharged: true, customerMessage: '任务中断', switchChoices: [] },
          }],
        }
        teamwork.getByConversation = async () => ({ ok: true, data: structuredClone(team) })
        teamwork.subscribe = (listener) => {
          window.updateStoppedReview = () => {
            team.revision++
            listener({ type: 'teamwork-updated', snapshot: structuredClone(team) })
          }
          return () => undefined
        }
        teamwork.resume = async (input) => {
          window.planCalls.push(input)
          return { ok: true, data: { ...team, status: 'running', revision: team.revision + 1 } }
        }
      })
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('li.history-row').getByText('整理旅行照片').click()
      const header = page.locator('.teamwork .xm-page-header')
      const resume = header.getByRole('button', { name: '继续', exact: true })
      const dialog = page.getByRole('dialog', { name: '确认重新检查' })
      await header.getByText('重试可能再次扣费').waitFor()
      await resume.click()
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
      await dialog.getByText(/重新检查.*可能再次扣费/).waitFor()
      await dialog.getByRole('button', { name: '取消' }).click()
      await resume.click()
      await dialog.waitFor()
      await page.evaluate(() => window.updateStoppedReview())
      await dialog.waitFor({ state: 'detached' })
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
      await resume.click()
      await dialog.getByRole('button', { name: '继续并重新检查' }).click()
      await resume.waitFor({ state: 'detached' })
      assert.deepEqual(await page.evaluate(() => window.planCalls), [{ teamworkId: 'team', revision: 8 }])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('an unsaved teamwork keeps results, questions, approvals and stop usable and retries saving separately from resuming', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      // visitTeamwork 会先在这个新页面上拦截非同源请求，再打开正式界面。
      await visitTeamwork(page, shared)
      await page.evaluate(async () => {
        const teamwork = window.teamworkService
        const task = { providerId: 'codex', stage: 1, phase: 'work', steps: [], reviews: [] }
        const team = {
          ...(await teamwork.getByConversation()).data, status: 'awaiting-customer', savePending: true,
          tasks: [
            { ...task, taskId: 'draft', title: '起草', status: 'completed', resultText: '已收到的照片说明' },
            { ...task, taskId: 'ask', title: '选图', status: 'awaiting-answer' },
            { ...task, taskId: 'edit', title: '整理', status: 'awaiting-approval' },
          ],
          entries: [{ entryId: 'done', kind: 'task-completed', taskId: 'draft' }],
          questions: [{ questionId: 'q', taskId: 'ask', providerId: 'codex', questions: [{ id: 'cover', question: '哪张做封面？', options: [] }] }],
          approvals: [{ approvalId: 'a', taskId: 'edit', providerId: 'codex', kind: 'write', title: '写入文件', fileNames: ['照片说明.txt'], canUndo: true, choices: ['allow-once', 'deny'] }],
        }
        const read = () => ({ ok: true, data: structuredClone(team) })
        const change = (input, fields) => {
          window.planCalls.push(input)
          Object.assign(team, fields)
          team.revision++
          return read()
        }
        teamwork.getByConversation = async () => read()
        teamwork.respondApproval = async (input) => change(input, { approvals: [] })
        teamwork.respondQuestion = async (input) => change(input, { questions: [], status: 'running' })
        teamwork.stop = async (input) => change(input, { status: 'stopped' })
        teamwork.resume = async (input) => {
          if (input.retrySave && team.status !== 'stopped') {
            window.planCalls.push(input)
            await new Promise((resolve) => { window.finishSave = resolve })
            return { ok: false, error: { code: 'STORAGE_FAILED', customerMessage: '仍然无法保存' } }
          }
          return change(input, input.retrySave ? { savePending: false } : { status: 'running' })
        }
      })
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('li.history-row').getByText('整理旅行照片').click()
      const warning = page.getByRole('region', { name: '分工进度未保存' })
      const save = warning.getByRole('button', { name: '重新保存' })
      await page.locator('.teamwork-delivery').click()
      await page.locator('.teamwork-detail').getByText('已收到的照片说明').waitFor()
      const panel = await page.locator('.teamwork-panel-body').boundingBox()
      const notice = await warning.boundingBox()
      assert.ok(panel.height > 0 && panel.y + panel.height <= notice.y && notice.y + notice.height <= 560)
      await save.dblclick()
      await warning.getByRole('button', { name: '正在保存' }).waitFor()
      await page.evaluate(() => window.finishSave())
      await save.waitFor()
      await page.getByRole('button', { name: '允许一次' }).click()
      await page.getByRole('textbox', { name: '哪张做封面？' }).fill('合影')
      await page.getByRole('button', { name: '提交', exact: true }).click()
      const draft = page.locator('.teamwork textarea')
      await draft.fill('还有一个要求')
      await draft.press('Enter')
      await page.getByRole('button', { name: '停止', exact: true }).click()
      await page.locator('.teamwork-stopped').waitFor()
      const resume = page.getByRole('button', { name: '继续', exact: true })
      assert.equal(await resume.count(), 0)
      await save.click()
      await warning.waitFor({ state: 'detached' })
      assert.equal(await draft.inputValue(), '还有一个要求')
      await resume.click()
      await resume.waitFor({ state: 'detached' })
      assert.deepEqual(await page.evaluate(() => window.planCalls), [
        { teamworkId: 'team', revision: 7, retrySave: true },
        { teamworkId: 'team', approvalId: 'a', choice: 'allow-once' },
        { teamworkId: 'team', questionId: 'q', answers: {}, freeTextAnswers: { cover: '合影' } },
        { teamworkId: 'team' },
        { teamworkId: 'team', revision: 10, retrySave: true },
        { teamworkId: 'team', revision: 11 },
      ])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('a teamwork follow-up accepted while away stays cleared on return', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitTeamwork(page, shared)
      const sidebar = page.locator('.xm-sidebar')
      const draft = page.locator('.teamwork textarea')
      const reopen = async () => {
        await sidebar.getByRole('button', { name: '历史对话' }).click()
        await page.locator('li.history-row').getByText('整理旅行照片').click()
        await draft.waitFor()
      }
      await reopen()
      await draft.fill('先把合影挑出来')
      await draft.press('Enter')
      await page.waitForFunction(() => typeof window.finishMessage === 'function')
      await sidebar.getByRole('button', { name: '首页', exact: true }).click()
      await draft.waitFor({ state: 'detached' })
      await page.evaluate(() => window.finishMessage())
      await reopen()
      assert.equal(await draft.inputValue(), '')
      await draft.fill('再把风景照单独归档')
      assert.equal(await page.locator('.teamwork .composer-send').isEnabled(), true)
      assert.deepEqual(await page.evaluate(() => window.planCalls.map(({ text }) => text)), ['先把合影挑出来'])
    } finally {
      await page.close()
    }
  })

  check('teamwork requires fresh confirmation before ignoring pending notes', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitTeamwork(page, shared, { pendingNote: true })
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('li.history-row').getByText('整理旅行照片').click()
      const accept = page.getByRole('button', { name: '直接采用', exact: true })
      const dialog = page.getByRole('dialog', { name: '确认直接采用' })
      await accept.click()
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
      await dialog.getByText(/补充要求/).waitFor()
      await dialog.getByRole('button', { name: '取消' }).click()
      await accept.click()
      await dialog.waitFor()
      await page.evaluate(() => window.addTeamworkNote())
      await dialog.waitFor({ state: 'detached' })
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
      await accept.click()
      await dialog.getByRole('button', { name: '忽略补充并采用' }).dblclick()
      await page.waitForFunction(() => window.planCalls.length > 0)
      assert.deepEqual(await page.evaluate(() => window.planCalls), [
        { teamworkId: 'team', revision: 8, taskId: 'draft', action: { kind: 'accept-without-note' } },
      ])
    } finally { await page.close() }
  })

  check('teamwork keeps the open task and its unsent follow-up across expiry only for the same account', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitTeamwork(page, shared)
      const openTask = async () => {
        await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
        await page.locator('li.history-row').getByText('整理旅行照片').click()
        await page.locator('.teamwork textarea').waitFor()
      }
      await openTask()
      const draft = page.locator('.teamwork textarea')
      await draft.fill('  图片保留原日期  ')
      const before = await page.evaluate(() => window.teamworkReads)
      await page.evaluate(() => window.changeTeamworkLogin(null, 2))
      await page.getByRole('dialog', { name: '重新登录' }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.teamworkReads), before)
      assert.doesNotMatch(await page.locator('.teamwork').innerText(), /无法读取分工|未能读取此任务|没有找到此任务/)
      assert.equal(await draft.inputValue(), '  图片保留原日期  ')
      await page.evaluate(() => window.changeTeamworkLogin(7, 3))
      await page.waitForFunction(() => window.teamworkReads.some(([revision]) => revision === 3))
      await page.getByRole('region', { name: '任务清单生成失败' }).waitFor()
      assert.equal(await draft.inputValue(), '  图片保留原日期  ')
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
      await page.evaluate(() => window.changeTeamworkLogin(8, 4))
      await page.locator('.teamwork').waitFor({ state: 'detached' })
      await openTask()
      assert.equal(await draft.inputValue(), '')
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
    } finally {
      await page.close()
    }
  })

  check('changing a failed plan coordinator sends nothing until an explicit retry and keeps the draft', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitTeamwork(page, shared)
      const home = page.getByRole('button', { name: '切换 AI，当前：Codex' })
      await home.click()
      const mode = page.getByRole('switch', { name: '多 AI 分工' })
      await mode.click()
      await page.getByRole('button', { name: '切换 AI，当前：Claude Code' }).waitFor()
      await mode.click()
      await home.waitFor()
      await page.keyboard.press('Escape')
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('li.history-row').getByText('整理旅行照片').click()
      const card = page.getByRole('region', { name: '任务清单生成失败' })
      await card.getByText('Codex 未能生成任务清单').waitFor()
      await card.getByText('这个模型暂时用不了，换一个模型试试').waitFor()
      await card.getByText(/可能已扣费/).waitFor()
      const draft = page.locator('.teamwork textarea')
      await draft.fill('这句还没发')
      assert.equal(await card.getByRole('button', { name: '重新生成', exact: true }).isDisabled(), true)
      await card.getByRole('button', { name: '选择 AI' }).click()
      assert.equal(await page.getByRole('menuitemradio', { name: /Claude Code/ }).isDisabled(), true)
      await page.getByRole('menuitemradio', { name: 'Grok' }).click()
      const retry = card.getByRole('button', { name: '用 Grok 重新生成' })
      await retry.waitFor()
      assert.deepEqual(await page.evaluate(() => window.planCalls), [])
      assert.equal(await draft.inputValue(), '这句还没发')
      await retry.dblclick()
      await card.getByRole('button', { name: '正在重新生成' }).waitFor()
      assert.equal(await card.getByRole('button', { name: '更换 AI，当前：Grok' }).isDisabled(), true)
      await page.evaluate(() => window.finishPlan())
      await page.getByText('正在拆分任务').waitFor()
      assert.deepEqual(await page.evaluate(() => window.planCalls), [{ teamworkId: 'team', revision: 7, coordinatorProviderId: 'grok' }])
      assert.equal(await draft.inputValue(), '这句还没发')
      assert.equal(await draft.getAttribute('placeholder'), '向 Grok 发送消息')
      assert.equal(await page.getByText(/可能已扣费/).count(), 0)
    } finally {
      await page.close()
    }
  })

  check('a refused plan retry offers the newly available AI and waits for another click', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitTeamwork(page, shared, { refuseFirst: true })
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('li.history-row').getByText('整理旅行照片').click()
      const card = page.getByRole('region', { name: '任务清单生成失败' })
      const draft = page.locator('.teamwork textarea')
      await draft.fill('再加一列')
      await card.getByRole('button', { name: '选择 AI' }).click()
      await page.getByRole('menuitemradio', { name: 'Grok' }).click()
      await card.getByRole('button', { name: '用 Grok 重新生成' }).click()
      await card.getByRole('button', { name: '选择 AI' }).click()
      await page.getByRole('menuitemradio', { name: 'Claude Code' }).click()
      assert.equal(await page.evaluate(() => window.readsAfterRefusal), 1)
      const first = { teamworkId: 'team', revision: 7, coordinatorProviderId: 'grok' }
      assert.deepEqual(await page.evaluate(() => window.planCalls), [first])
      assert.equal(await draft.inputValue(), '再加一列')
      await card.getByRole('button', { name: '用 Claude Code 重新生成' }).click()
      await card.getByRole('button', { name: '正在重新生成' }).waitFor()
      await page.evaluate(() => window.finishPlan())
      await page.getByText('正在拆分任务').waitFor()
      assert.deepEqual(await page.evaluate(() => window.planCalls), [first, { ...first, coordinatorProviderId: 'claude' }])
      assert.equal(await draft.inputValue(), '再加一列')
    } finally {
      await page.close()
    }
  })

  check('teamwork warns about both edits and never offers another batch after a failed undo', async (shared) => {
    await openTeamwork('多AI分工01_拆分任务')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await visitTeamwork(page, shared)
      await page.evaluate(async () => {
        const { taskRollback } = window.xingmangUi.domains.forSession()
        const teamwork = window.teamworkService
        const team = (await teamwork.getByConversation()).data
        teamwork.getByConversation = async () => ({ ok: true, data: { ...team, status: 'completed', startBlockedReason: null } })
        const file = {
          fileChangeId: 'b', displayName: '表格.csv', relativeLocation: '导出/表格.csv', executedByProviderId: 'codex',
          operation: 'modified', canRollback: true, rollbackStatus: 'active', modifiedByCustomerAfterTask: true, subsequentAiEdits: [{ laterTaskId: 'later' }],
        }
        const previous = { ...file, fileChangeId: 'a', relativeLocation: '旧表.csv', rollbackStatus: 'rolled-back', canRollback: false }
        const first = { rollbackRecordId: 'first', canUndoRollback: true, undone: false, affectedFileChangeIds: ['a'], failedFiles: [], undoFailedFiles: [] }
        const snapshot = { taskId: 'team', taskStatus: 'completed', files: [previous, file], rollbackHistory: [first] }
        const failedFiles = [{ fileChangeId: 'b', relativeLocation: file.relativeLocation, reasonMessage: '文件正在使用中' }]
        const record = { rollbackRecordId: 'second', canUndoRollback: false, undone: false, outcome: 'all-failed', affectedFileChangeIds: [], failedFiles }
        const retried = { ...first, rollbackRecordId: 'third', affectedFileChangeIds: ['b'], outcome: 'all-succeeded' }
        const undone = { ...file, rollbackStatus: 'rolled-back', canRollback: false }
        taskRollback.subscribe = (receive) => {
          window.rewriteFile = () => receive({ type: 'task-updated', sessionRevision: 1, snapshot: {
            ...snapshot, files: [previous, undone, { ...file, fileChangeId: 'rewritten' }],
            rollbackHistory: [first, record, { ...retried, canUndoRollback: false }],
          } })
          return () => { delete window.rewriteFile }
        }
        taskRollback.getTaskSnapshot = async () => ({ ok: true, data: snapshot })
        taskRollback.previewRollback = async () => ({ ok: true, data: {
          taskId: 'team', previewId: 'preview', rollbackableFiles: [file], nonRollbackableFiles: [previous],
        } })
        taskRollback.executeRollback = async (input) => {
          if (window.undoChoice) return { ok: true, data: {
            record: retried, outcome: retried.outcome, failedFiles: [], customerNotice: '已撤销 1 项修改',
            snapshot: { ...snapshot, files: [previous, undone], rollbackHistory: [first, record, retried] },
          } }
          window.undoChoice = input
          return { ok: true, data: { record, outcome: record.outcome, failedFiles, snapshot: { ...snapshot, rollbackHistory: [first, record] }, customerNotice: '1 个文件未能撤销' } }
        }
      })
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('li.history-row').getByText('整理旅行照片').click()
      await page.locator('.teamwork-undone').getByRole('button', { name: '恢复' }).waitFor()
      await page.getByRole('button', { name: '撤销本次修改', exact: true }).click()
      const item = page.getByRole('checkbox', { name: /表格.csv/ })
      await item.waitFor()
      assert.equal(await item.getAttribute('aria-checked'), 'false')
      assert.match(await item.innerText(), /完成后您修改过此文件/)
      assert.match(await item.innerText(), /此后的任务也修改过此文件，会一并撤销/)
      await item.click()
      await page.getByRole('button', { name: '撤销', exact: true }).click()
      await page.locator('.xm-toast').getByText('1 个文件未能撤销').waitFor()
      assert.equal(await page.getByRole('button', { name: '恢复', exact: true }).count(), 0)
      assert.equal(await page.evaluate(() => window.undoChoice.confirmCascadeLaterAiEdits), true)
      assert.deepEqual(await page.evaluate(() => window.undoChoice.customerFileChoices), [{ fileChangeId: 'b', decision: 'overwrite' }])
      const details = page.locator('.teamwork').getByRole('status').filter({ hasText: '导出/表格.csv' })
      assert.match(await details.innerText(), /文件正在使用中/)
      await page.getByRole('button', { name: '撤销本次修改', exact: true }).click()
      await item.click()
      await page.getByRole('button', { name: '撤销', exact: true }).click()
      const toastRestore = page.locator('.xm-toast').getByRole('button', { name: '恢复' })
      await toastRestore.waitFor()
      await page.locator('.teamwork-undone').getByText('已撤销 1 项修改').waitFor()
      assert.equal(await details.count(), 0)
      await page.evaluate(() => window.rewriteFile())
      await toastRestore.waitFor({ state: 'detached' })
      assert.equal(await page.getByRole('button', { name: '恢复', exact: true }).count(), 0)
      assert.equal(await page.getByRole('button', { name: '撤销本次修改', exact: true }).count(), 1)
    } finally {
      await page.close()
    }
  })

  check('teamwork fits the smallest window without scrolling sideways or covering its buttons', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['多AI分工02_任务清单', '多AI分工06_进行中', '多AI分工11_完成', '多AI分工12_任务详情', '多AI分工15_撤销本次修改', '多AI分工17_设为Bot']) {
      await openTeamwork(scenario)
      const overflow = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth - window.innerWidth,
        dialogBottom: document.querySelector('[role="dialog"]')?.getBoundingClientRect().bottom ?? 0,
        composerBottom: document.querySelector('.conversation-composer').getBoundingClientRect().bottom,
        height: window.innerHeight,
      }))
      assert.ok(overflow.page <= 0, scenario)
      assert.ok(overflow.dialogBottom <= overflow.height && overflow.composerBottom <= overflow.height, scenario)
    }
  })

  check('another AI can be chosen for one task before starting, and a task can be left out', async (page) => {
    await openTeamwork('多AI分工02_任务清单')
    await page.getByRole('button', { name: '更换 AI，当前：Grok' }).click()
    await page.getByRole('menuitemradio', { name: 'DeepSeek' }).click()
    assert.equal(await page.getByRole('menu').count(), 0)
    assert.equal(await page.getByRole('button', { name: '更换 AI，当前：DeepSeek' }).count(), 2)
    await page.getByRole('button', { name: '移除 核对同行价格' }).click()
    assert.equal(await page.getByText('核对同行价格').count(), 0)
  })

  check('a double click on the cross leaves out one task, not the next one that moved up', async (page) => {
    await openTeamwork('多AI分工02_任务清单')
    const tasks = page.locator('.teamwork-plan-task')
    const before = await tasks.count()
    await tasks.first().getByRole('button', { name: /^移除/ }).dblclick()
    await page.waitForFunction((count) => document.querySelectorAll('.teamwork-plan-task').length < count, before)
    assert.equal(await tasks.count(), before - 1)
    // 停一下再点，照样移得掉。
    await tasks.first().getByRole('button', { name: /^移除/ }).click({ delay: 20 })
    assert.equal(await tasks.count(), before - 2)
  })

  check('starting hands the work out once, and stopping offers to continue', async (page) => {
    await openTeamwork('多AI分工02_任务清单')
    await page.getByRole('button', { name: '开始', exact: true }).click()
    await page.locator('.teamwork-flight').first().waitFor()
    await page.locator('.teamwork-flight').first().waitFor({ state: 'detached' })
    await page.locator('.teamwork-node').first().click()
    await page.getByRole('heading', { name: '汇总订单和退款' }).waitFor()
    await page.getByRole('button', { name: '分工', exact: true }).click()
    await page.getByRole('button', { name: '停止', exact: true }).click()
    await page.getByRole('button', { name: '继续', exact: true }).waitFor()
    assert.equal(await page.locator('.teamwork-flight').count(), 0)
  })

  check('two AIs asking at once are answered one after the other, and the composer comes back', async (page) => {
    await openTeamwork('AI提问17_多个AI同时提问')
    const owner = page.locator('.conversation-prompt-owner')
    await owner.getByText('1 / 2').waitFor()
    await page.waitForTimeout(550)
    await page.getByRole('radio', { name: /物流问题/ }).click()
    await page.getByRole('button', { name: '提交' }).click()
    await owner.getByText('汇总订单和退款').waitFor()
    assert.equal(await page.locator('.question').getByRole('radio', { checked: true }).count(), 0)
    await page.waitForTimeout(550)
    await page.getByRole('radio', { name: /^\d?\s*不计入/ }).click()
    await page.getByRole('button', { name: '提交' }).click()
    await page.locator('.conversation-composer').waitFor()
    assert.equal(await page.locator('.question-record').count(), 2)
  })

  check('a small window keeps the model name readable, and menus stay inside the page', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openTeamwork('多AI分工06_进行中')
    assert.ok(await page.locator('.composer-model-bar .model span').evaluate((name) => name.getBoundingClientRect().width) >= 40)
    await openTeamwork('多AI分工13_由其他AI检查')
    const [menu, trigger] = await Promise.all([page.getByRole('menu').boundingBox(), page.getByRole('button', { name: '由其他 AI 检查' }).boundingBox()])
    assert.ok(menu.x + menu.width <= trigger.x + trigger.width + 1)
  })

  check('a result without a picture offers the folder inside the result tab', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openTeamwork('多AI分工21_照片整理完成')
    const result = page.locator('.teamwork-panel-body.result')
    await result.getByText('请在文件夹中打开', { exact: true }).waitFor()
    await result.getByRole('button', { name: '打开文件夹' }).click()
    // 画面夹具的打开回调只发提示，不在测试机上打开系统文件夹。
    await page.getByText('这一步还没做', { exact: true }).waitFor()
  })

  const original = '陶艺课开放预约。\n\n  第二段保留缩进。'
  const draft = '仅供参考的初稿'
  async function openSavedTeamwork(page, missing = false, file = null) {
    // 借预览页的外壳和同一份 React，正式页面从假宿主重新读取记录。复制只写进这一页的内存。
    const [client, react] = await Promise.all([
      page.waitForRequest(/\/deps\/react-dom_client\.js(?:\?|$)/),
      page.waitForRequest(/\/deps\/react\.js(?:\?|$)/),
      openTeamwork('多AI分工11_完成'),
    ])
    await page.evaluate(async ({ client, react, original, draft, missing, file }) => {
      const { default: React } = await import(react)
      const { default: ReactDom } = await import(client)
      const { teamworkPage } = await import('/xingmang/panels/host/pages/TeamworkPage.ts')
      const { OverlayRootContext } = await import('/xingmang/panels/ui/Popover.tsx')
      const review = { reviewId: 'check-draft', reviewerProviderId: 'claude', verdict: 'passed' }
      const first = { taskId: 'draft', title: '起草', stage: 1, providerId: 'codex', status: 'completed', steps: [], reviews: [review], resultText: draft }
      const final = {
        ...first, taskId: 'final', title: '定稿', stage: 2, resultSummary: '已写好文案', resultText: missing ? undefined : original,
        executionNotice: missing ? undefined : '您未同意运行命令，已跳过这一步。',
        reviews: missing ? [] : [{ ...review, reviewId: 'check-final', verdict: 'failed', summary: '未能完整检查。' }],
      }
      if (file) {
        final.artifact = { displayName: file.name, location: file.name, kind: 'document', exists: true }
        final.executionNotice = undefined
        final.resultText = undefined
        final.reviews = []
      }
      const data = {
        teamworkId: 'team', conversationId: 'saved', revision: 1, title: '陶艺课预约', request: '写文案', status: 'completed',
        coordinatorProviderId: 'codex', providers: [{ providerId: 'codex', displayName: 'Codex' }, { providerId: 'claude', displayName: 'Claude' }], reviewEnabled: true,
        tasks: [first, final], primaryTaskId: 'final', questions: [], summary: [],
        entries: [first, final].map(({ taskId }) => ({ entryId: taskId, kind: 'task-completed', taskId })),
      }
      const subscribe = () => () => undefined
      window.teamworkFileCalls = []
      const domains = {
        teamwork: {
          subscribe, getByConversation: async () => ({ ok: true, data }),
          listFollowUpDrafts: async () => ({ ok: true, data: [] }), saveFollowUpDraft: async () => ({ ok: true, data: null }),
          getResultPicture: async (input) => { window.teamworkFileCalls.push(['preview', input]); return { ok: true, data: file } },
          showInFolder: async (input) => { window.teamworkFileCalls.push(['folder', input]); return { ok: true, data: null } },
        },
        taskRollback: { subscribe, getTaskSnapshot: async () => ({ ok: false }) },
      }
      window.teamworkCopies = []
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => window.teamworkCopies.push(text) } })
      const place = document.createElement('div')
      document.querySelector('.teamwork').replaceWith(place)
      ReactDom.createRoot(place).render(React.createElement(OverlayRootContext.Provider, { value: document.querySelector('.xm-overlay-root') },
        teamworkPage.render({ domains, accountScope: {}, signedIn: true, openedId: data.conversationId, back: { label: '历史对话' }, showToast() {} })))
    }, { client: client.url(), react: react.url(), original, draft, missing, file })
    if (file) {
      const tab = page.getByRole('radio', { name: '结果', exact: true })
      await tab.waitFor()
      assert.deepEqual(await page.evaluate(() => window.teamworkFileCalls), [])
      await tab.click()
    }
    await page.locator('.teamwork-panel-body.result').waitFor()
  }

  check('teamwork reads the primary Markdown on demand, asks before copying links and keeps the folder action', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    const url = 'https://example.invalid/course'
    const text = '# 陶艺课\n\n[课程介绍](https://example.invalid/course)\n\n![封面](https://example.invalid/cover.png)\n\n- [x] 核对'
    await openSavedTeamwork(page, false, { name: '课程.md', format: 'markdown', text })
    const result = page.locator('.teamwork-panel-body.result')
    await result.getByRole('heading', { name: '陶艺课' }).waitFor()
    assert.equal(await result.getByRole('checkbox').isDisabled(), true)
    assert.equal(await result.locator('img, textarea, [contenteditable=true]').count(), 0)
    assert.equal(await result.getByText('请在文件夹中打开').count(), 0)
    const link = result.getByRole('link', { name: '课程介绍' })
    const dialog = page.getByRole('dialog', { name: '复制链接' })
    await link.click()
    await dialog.getByText(url, { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '取消' }).click()
    await result.getByRole('button', { name: '查看', exact: true }).click()
    await dialog.getByText('https://example.invalid/cover.png', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    assert.deepEqual(await page.evaluate(() => window.teamworkCopies), [])
    await link.click()
    await dialog.getByRole('button', { name: '复制链接' }).click()
    await result.getByRole('button', { name: '复制原文' }).click()
    assert.deepEqual(await page.evaluate(() => window.teamworkCopies), [url, text])
    await page.locator('.teamwork-panel').getByRole('button', { name: '打开文件夹' }).click()
    assert.deepEqual(await page.evaluate(() => window.teamworkFileCalls), [
      ['preview', { teamworkId: 'team', revision: 1 }],
      ['folder', { teamworkId: 'team', location: null }],
    ])
  })

  check('teamwork shows literal text with whitespace intact and copies the whole file', async (page) => {
    const text = '  **原样保留**\n\n\t第二段\n'
    await openSavedTeamwork(page, false, { name: '说明.txt', format: 'text', text })
    const result = page.locator('.teamwork-panel-body.result')
    assert.equal(await result.locator('.teamwork-text').textContent(), text)
    await result.getByRole('button', { name: '复制原文' }).click()
    assert.deepEqual(await page.evaluate(() => window.teamworkCopies), [text])
  })

  check('a denied check keeps the writer’s exact text available in results, task details and reopened history', async (page) => {
    const copy = page.getByRole('button', { name: '复制原文' })
    async function checkOriginal() {
      const panel = page.locator('.teamwork-panel-body')
      const notice = /未同意运行命令[\s\S]*未能完整检查/
      assert.match(await panel.innerText(), notice)
      assert.doesNotMatch(await page.locator('.teamwork').innerText(), /全部通过/)
      const body = panel.getByText(original, { exact: true })
      assert.equal(await body.isVisible(), false)
      assert.equal(await copy.count(), 0)
      await panel.getByRole('button', { name: '查看写手原稿' }).click()
      await body.waitFor()
      assert.equal(await body.textContent(), original)
      assert.match(await panel.innerText(), notice)
      await copy.click()
      assert.deepEqual(await page.evaluate(() => window.teamworkCopies.splice(0)), [original])
      await panel.getByRole('button', { name: '收起写手原稿' }).click()
      assert.equal(await body.isVisible(), false)
      assert.equal(await copy.count(), 0)
    }
    await openSavedTeamwork(page)
    await checkOriginal()
    await page.getByRole('button', { name: /定稿/ }).click()
    await page.getByRole('heading', { name: '定稿' }).waitFor()
    await checkOriginal()
    await openSavedTeamwork(page)
    await checkOriginal()
  })

  check('a missing final text leaves the draft accessible only from its own step', async (page) => {
    await openSavedTeamwork(page, true)
    await page.locator('.teamwork-panel-body').getByText(/未收到定稿正文/).waitFor()
    assert.equal(await page.getByText(draft).count(), 0)
    const copy = page.getByRole('button', { name: '复制原文' })
    assert.equal(await copy.count(), 0)
    await page.getByRole('radio', { name: '分工' }).click()
    await page.locator('.teamwork-node').getByText('起草').click()
    await page.locator('.teamwork-detail').getByText(draft).waitFor()
    await copy.click()
    assert.deepEqual(await page.evaluate(() => window.teamworkCopies), [draft])
  })

  check('undo asks which files, counts them, and can be brought back', async (page) => {
    await openTeamwork('多AI分工11_完成')
    await page.getByRole('button', { name: '撤销本次修改' }).click()
    const boxes = page.getByRole('checkbox')
    assert.equal(await boxes.count(), 8)
    await boxes.first().press('Space')
    await page.getByText('已选 7 项').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.getByRole('button', { name: '撤销本次修改' }).click()
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await page.locator('.teamwork-undone').getByRole('button', { name: '恢复' }).click()
    await page.getByRole('button', { name: '撤销本次修改' }).waitFor()
  })

  check('a completed teamwork can undo the remaining file without first restoring the others', async (page) => {
    await openTeamwork('多AI分工11_完成')
    const openUndo = page.getByRole('button', { name: '撤销本次修改', exact: true })
    const confirm = page.getByRole('button', { name: '撤销', exact: true })
    await openUndo.click()
    const report = page.getByRole('checkbox', { name: /经营周报\.docx/ })
    await report.click()
    await confirm.click()
    const summary = page.locator('.teamwork-undone')
    await summary.getByText('已撤销 7 项修改').waitFor()
    assert.equal(await openUndo.count(), 1)
    await openUndo.click()
    assert.equal(await page.getByRole('checkbox').count(), 1)
    assert.equal(await report.isChecked(), true)
    await confirm.click()
    await summary.getByText('已撤销本次修改').waitFor()
    assert.equal(await openUndo.count(), 0)
  })

  check('a Bot needs a name, and its menus open above the dialog', async (page) => {
    await openTeamwork('多AI分工17_设为Bot')
    await page.getByLabel('Bot 名称').fill('  ')
    assert.equal(await page.getByRole('button', { name: '启用' }).isDisabled(), true)
    await page.locator('.teamwork-bot .teamwork-chip').click()
    await page.getByRole('menuitemradio', { name: '每天' }).click()
    assert.equal(await page.getByRole('dialog').count(), 1)
  })
}
