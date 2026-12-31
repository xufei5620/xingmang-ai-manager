import assert from 'node:assert/strict'

/** 正式窗口接假主程序，保留窗口对双击的统一处理。 */
function installTidyHost({ keepRunning, fixture = 'tidyListingBot' }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入' } })) })
  const sample = () => import('/xingmang/panels/fixtures/bots.ts')
  window.tidyActions = []
  let running = true
  let schedulePaused = false
  const change = async (action) => {
    window.tidyActions.push(action)
    if (action === 'stop' || !keepRunning) running = false
    if (action === 'run') running = true
    if (action === 'pause' || action === 'resume') schedulePaused = action === 'pause'
    const bot = (await sample())[fixture]
    const state = running ? 'running' : schedulePaused ? 'paused' : 'idle'
    const statusLabel = running ? bot.statusLabel : schedulePaused ? '已暂停' : '已停止'
    return ok({ ...bot, state, statusLabel, schedulePaused, nextRunAt: schedulePaused ? null : bot.nextRunAt })
  }
  const bots = service({
    subscribe: quiet,
    getOverview: async () => ok((await sample()).overview),
    getCompanion: async () => ok((await sample())[fixture]),
    pause: () => change('pause'),
    resume: () => change('resume'),
    stopRun: () => change('stop'),
    runNow: () => change('run'),
  })
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ subscribe: quiet, getSession: async () => ok((await import('/xingmang/panels/host/fake-bridge.ts')).createFakeSession()) }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: ['bots'], failed: [] }), forSession: () => ({ bots }) },
  }
}

/** 正式入口配假主程序。预设还没设置好时不在列表里，选择文件夹只回数量。 */
function installSetupHost() {
  if (location.pathname !== '/xingmang/panels/host/index.html' || !location.search.startsWith('?bots-host=')) return
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })) })
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 }, account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  }
  window.botCalls = []
  const listeners = new Set()
  let bot = null
  let recovered = []
  let removed = null
  const review = location.search === '?bots-host=review' || location.search === '?bots-host=review-with-bot'
  let discarded = false
  let request = null
  const overview = () => ({
    sessionRevision: 1, companions: bot && (bot.kind === 'custom' || bot.state !== 'setup-required') ? [...recovered, bot] : recovered,
    ...(['?bots-host=archives', '?bots-host=asking-archives'].includes(location.search) && { unreadable: 2, newerVersion: 1 }),
    needsCustomerCount: 0, recentRuns: [], suggestedKinds: ['news', 'tidy'].filter((kind) => kind !== bot?.kind), runsWithoutOpening: false,
  })
  function save(change) {
    bot = { ...bot, ...change }
    for (const listener of listeners) listener({ type: 'overview-changed', sessionRevision: 1, overview: overview() })
    return ok(bot)
  }
  const record = (name, act) => async (input) => {
    window.botCalls.push([name, input])
    return act(input)
  }
  const bots = service({
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    getOverview: async () => {
      if (review && !discarded) {
        const { reviewDraft, newsBot } = await import('/xingmang/panels/fixtures/bots.ts')
        if (location.search === '?bots-host=review-with-bot') bot = newsBot
        return ok({ ...overview(), draft: { ...reviewDraft, failedAt: 'trying', stopReason: 'insufficient-balance', failureMessage: '余额不足' } })
      }
      if (['?bots-host=unsaved', '?bots-host=both'].includes(location.search) && !bot) {
        const { salesDoneBot: sales, salesNewFilesBot } = await import('/xingmang/panels/fixtures/bots.ts')
        bot = {
          ...sales, nextRunAt: null, stopDetail: '文件未保存：磁盘空间不足',
          ...(location.search === '?bots-host=both' && {
            statusLabel: '文件待保存', attentionText: '表格尚未保存，请选择保存位置', attentionKind: 'save-output',
            needsCustomer: true, newFiles: salesNewFilesBot.newFiles,
          }),
          result: { ...sales.result, outputFiles: [{ ...sales.result.outputFiles[0], unsaved: true }] },
        }
      }
      if (location.search === '?bots-host=restored' && !bot) {
        bot = (await import('/xingmang/panels/fixtures/bots.ts')).tidyRestoredBot
      }
      if (location.search === '?bots-host=tidy-pending' && !bot) {
        const { tidyBot, tidyPlan } = await import('/xingmang/panels/fixtures/bots.ts')
        bot = {
          ...tidyBot, statusLabel: '整理记录待保存', attentionText: '请检查磁盘空间后重新保存。',
          result: { ...tidyPlan, phase: 'save-pending', revision: 7 },
        }
      }
      if (location.search === '?bots-host=saved' && !bot && !removed) bot = (await import('/xingmang/panels/fixtures/bots.ts')).newsBot
      if (location.search === '?bots-host=save-answer' && !bot) {
        const { newsBot } = await import('/xingmang/panels/fixtures/bots.ts')
        bot = {
          ...newsBot, state: 'save-pending', statusLabel: '回答待保存', result: null, currentRun: null, nextRunAt: null,
          needsCustomer: true, waiting: { id: 'save-1', since: null }, attentionText: '空间不够，回答还没存下，清出空间后点「重新保存」',
        }
      }
      if (['?bots-host=asking', '?bots-host=asking-archives'].includes(location.search) && !bot && !removed) {
        const { salesAskingBot } = await import('/xingmang/panels/fixtures/bots.ts')
        bot = salesAskingBot
        window.reopenBots = async () => {
          // 退出中止后，先恢复的 Bot 会在下一份存档读出前发出总览。主动查询会等全部读完。
          const { newsBot } = await import('/xingmang/panels/fixtures/bots.ts')
          recovered = [newsBot]
          for (const listener of listeners) listener({ type: 'overview-changed', sessionRevision: 1, overview: { ...overview(), companions: recovered } })
        }
        window.repeatBotQuestion = () => {
          bot = structuredClone(salesAskingBot)
          for (const listener of listeners) listener({ type: 'companion-changed', sessionRevision: 1, detail: bot })
        }
      }
      if (location.search === '?bots-host=unconfirmed' && !bot && !removed) {
        const { newsBot } = await import('/xingmang/panels/fixtures/bots.ts')
        bot = { ...newsBot, scheduleEnabled: false, scheduleNeedsConfirmation: true, nextRunAt: null }
      }
      return ok(overview())
    },
    getCompanion: async () => ok(bot),
    continueTidyPlan: record('continueTidyPlan', async () => save((await import('/xingmang/panels/fixtures/bots.ts')).tidyPartlyMovedBot)),
    getRequestDraft: async () => ok(request),
    saveRequestDraft: async ({ text }) => { request = text; return ok(null) },
    discardDraft: record('discardDraft', () => { discarded = true; return ok(null) }),
    tryDraft: record('tryDraft', () => ok(null)),
    enableDraft: record('enableDraft', () => ok(null)),
    answerQuestion: record('answerQuestion', async () => {
      if (window.rejectBotAnswer) {
        window.rejectBotAnswer = false
        return { ok: false, error: { code: 'OPERATION_FAILED', customerMessage: '回答没有送达', retryable: true } }
      }
      return save((await import('/xingmang/panels/fixtures/bots.ts')).salesDoneBot)
    }),
    stopRun: record('stopRun', async () => save((await import('/xingmang/panels/fixtures/bots.ts')).salesStoppedBot)),
    addPreset: record('addPreset', async ({ kind }) => {
      const { newsSetupBot, tidySetupBot } = await import('/xingmang/panels/fixtures/bots.ts')
      const news = { topics: [], sites: [], recommendedSources: { available: false, enabled: false } }
      return save({ ...(kind === 'news' ? { ...newsSetupBot, news } : tidySetupBot), memories: [], scheduleEnabled: false, nextRunAt: null })
    }),
    chooseTidyFolder: record('chooseTidyFolder', ({ place }) => save({
      state: 'idle', result: null, folder: { folderId: place, displayName: place === 'other' ? '旧照片' : '下载', allowed: true }, tidyFileCount: place === 'other' ? 17 : 42,
    })),
    updateNewsSettings: record('updateNewsSettings', ({ topics, addSite }) => {
      const sites = addSite ? [{ siteId: 'source', name: '陶艺周报', address: addSite }] : bot.news.sites
      const news = { ...bot.news, topics: topics ?? bot.news.topics, sites }
      return save({ news, state: news.topics.length && sites.length ? 'idle' : 'setup-required' })
    }),
    openOutput: record('openOutput', async () => {
      const { salesDoneBot, salesNewFilesBot } = await import('/xingmang/panels/fixtures/bots.ts')
      bot = location.search === '?bots-host=both' ? { ...salesNewFilesBot, attentionKind: 'new-files' } : salesDoneBot
      for (const listener of listeners) listener({ type: 'companion-changed', sessionRevision: 1, detail: bot })
      for (const listener of listeners) listener({ type: 'overview-changed', sessionRevision: 1, overview: overview() })
      return ok(null)
    }),
    decideNewFiles: record('decideNewFiles', () => save({ needsCustomer: false, newFiles: [], attentionText: null })),
    updateSettings: record('updateSettings', ({ chooseFolder, selectedFileIds, scheduleEnabled }) => {
      if (chooseFolder) return save({
        state: 'setup-required', folder: { folderId: 'fresh', displayName: '新店', allowed: true },
        files: [{ ...bot.files[0], fileId: 'first', selected: false }], nextRunAt: null,
      })
      if (selectedFileIds) return save({ state: 'idle', files: bot.files.map((file) => ({ ...file, selected: selectedFileIds.includes(file.fileId) })) })
      return save({ scheduleEnabled, scheduleNeedsConfirmation: false, nextRunAt: scheduleEnabled ? '2027-02-28T08:00:00' : null })
    }),
    runNow: record('runNow', () => save({ state: 'running' })),
    continueRun: record('continueRun', async () => {
      if (window.botCalls.length === 1) return { ok: false, error: { code: 'OPERATION_FAILED', customerMessage: '空间仍然不够', retryable: true } }
      return save({ ...(await import('/xingmang/panels/fixtures/bots.ts')).newsBot, waiting: null })
    }),
    remove: record('remove', () => {
      removed = bot
      bot = null
      for (const listener of listeners) listener({ type: 'overview-changed', sessionRevision: 1, overview: overview() })
      return ok({ undoToken: 'undo' })
    }),
    undoRemove: record('undoRemove', () => save(removed)),
  })
  window.botActivity = []
  window.xingmangUi = {
    window: service({
      subscribe: quiet,
      getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }),
      reportReady: async activity => { window.botActivity.push(activity); return ok({ recorded: true }) },
    }),
    account: service({ getSession: async () => ok(session), subscribe: quiet }),
    billing: service({ subscribe: quiet, topup: service({}) }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: {
      list: async () => ok({ ready: review ? ['bots', 'payments'] : ['bots'], failed: [] }),
      forSession: () => ({ bots, payments: service({ subscribe: quiet, getCurrent: async () => ok(null) }) }),
    },
  }
}

// 预览页的 Bot 不会变化。这里用正式入口，记录真正发到主程序的操作。
function installBotsHost() {
  const ok = (data) => ({ ok: true, data })
  const service = (methods) => new Proxy({ subscribe: () => () => undefined, ...methods }, {
    get: (target, key) => target[key] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不可用', retryable: false } })),
  })
  const owner = { siteId: 'xm', userId: 7 }
  const session = {
    authenticated: true, sessionRevision: 1, lease: { ...owner, sessionRevision: 1 }, account: { userId: 7, username: 'demo', displayName: '示例', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  }
  const sample = () => import('/xingmang/panels/fixtures/bots.ts')
  const stored = new Map()
  let current = session
  const listeners = new Set()
  window.expireBotLogin = () => {
    const notice = { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' }
    for (const listener of listeners) listener({ type: 'session-expired', sessionRevision: 2, notice })
  }
  window.changeBotSession = (userId, sessionRevision) => {
    const next = { ...session, sessionRevision, account: { ...session.account, userId }, lease: { ...owner, userId, sessionRevision } }
    current = next
    for (const listener of listeners) listener({ type: 'session-changed', sessionRevision, session: next })
  }
  const switched = { ok: false, error: { code: 'ACCOUNT_SWITCHED', customerMessage: '请在原账号中核对操作结果', retryable: false } }
  // 主程序会在写之前和交回结果时分别核对登录。存好以后换了登录，界面拿不到这一次的结果。
  async function written(revision, result) {
    stored.set(result.companionId, result)
    if (window.loseMemoryReply) {
      window.loseMemoryReply = false
      window.cannotCheckMemory = true
      throw new Error('reply lost after saving')
    }
    if (window.delayBotReply) {
      window.delayBotReply = false
      await new Promise((resolve) => { window.finishBotWrite = resolve })
    }
    return !window.switchingBotLogin && revision === current.sessionRevision ? ok(result) : switched
  }
  window.botCalls = []
  const bots = (revision) => service({
    getOverview: async () => ok({ ...(await sample()).overview, sessionRevision: revision }),
    getCompanion: async ({ companionId }) => {
      if (window.cannotCheckMemory) throw new Error('read unavailable')
      if (window.switchingBotLogin) {
        window.readWhileSwitching = true
        return switched
      }
      if (revision !== current.sessionRevision) return switched
      if (!stored.has(companionId)) {
        const { newsBot, salesDoneBot } = await sample()
        stored.set(companionId, companionId === 'news' ? newsBot : salesDoneBot)
      }
      window.botRevision = revision
      return ok(stored.get(companionId))
    },
    removeMemory: async ({ companionId, memoryId }) => {
      if (revision !== current.sessionRevision) return switched
      const bot = stored.get(companionId)
      return written(revision, { ...bot, memories: bot.memories.filter((entry) => entry.memoryId !== memoryId) })
    },
    saveMemory: async ({ companionId, text, restoreId, memoryId }) => {
      if (revision !== current.sessionRevision) return switched
      window.botCalls.push(['save', companionId, text])
      window.savedAtRevision = revision
      if (window.failOnce === text) {
        window.failOnce = null
        return { ok: false, error: { code: 'UNAVAILABLE', customerMessage: '保存失败', retryable: true } }
      }
      const bot = stored.get(companionId)
      let { memories } = bot
      if (memoryId) memories = memories.map((entry) => entry.memoryId === memoryId ? { ...entry, text } : entry)
      else if (!memories.some((entry) => entry.memoryId === restoreId)) {
        memories = [...memories, { memoryId: restoreId ?? crypto.randomUUID(), text }]
      }
      return written(revision, { ...bot, memories })
    },
    remove: async ({ companionId }) => {
      window.botCalls.push(['remove', companionId])
      return ok({ undoToken: 'restore-sales' })
    },
    undoRemove: async ({ undoToken }) => {
      window.botCalls.push(['undo', undoToken])
      return ok((await sample()).salesDoneBot)
    },
  })
  window.xingmangUi = {
    window: service({ getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(current), subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } }),
    billing: service({}), recovery: service({}),
    chat: service({ listDrafts: async () => ok({ owner, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: { list: async () => ok({ ready: ['bots', 'settings'], failed: [] }), forSession: (revision) => ({ bots: bots(revision), settings: service({}) }) },
  }
}

export default function register({ check, open, visit }) {
  const openBots = (scenario) => open(scenario, '.bots-page')
  let installed = false
  async function enter(page, start = 'empty') {
    if (!installed) {
      await page.addInitScript(installSetupHost)
      installed = true
    }
    await page.setViewportSize({ width: 960, height: 560 })
    await visit(page, `/xingmang/panels/host/index.html?bots-host=${start}`, '.xm-sidebar')
    await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).click()
    await page.locator('.bots-body').waitFor()
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const automatic = (page) => page.getByRole('switch', { name: '自动运行', exact: true })
  const calls = (page) => page.evaluate(() => window.botCalls)

  async function clickInSmallWindow(control) {
    await control.scrollIntoViewIfNeeded()
    const box = await control.boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 960 && box.y >= 0 && box.y + box.height <= 560, `${control} 在小窗口里显示不全`)
    await control.click()
  }

  async function runOnce(page, companionId, control, working) {
    await clickInSmallWindow(control)
    await working.waitFor()
    const runs = (await calls(page)).filter(([name]) => name === 'runNow')
    assert.equal(runs.length, 1)
    assert.equal(runs[0][1].companionId, companionId)
    assert.ok(runs[0][1].clientRequestId)
  }

  check('bot draft recharge opens billing and leaves the previous result for manual confirmation', async (page) => {
    await enter(page, 'review')
    const notice = page.locator('.bots-notice').filter({ hasText: '余额不足' })
    await clickInSmallWindow(notice.getByRole('button', { name: '充值' }))
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.getByRole('heading', { name: '余额充值' }).waitFor()
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await button(page, '确认并启用').waitFor()
    assert.match(await notice.innerText(), /上一次的结果/)
    assert.deepEqual(await calls(page), [])
  })

  for (const scenario of ['review', 'review-with-bot']) {
    check(`bot draft asks before starting over and never enables the trial (${scenario})`, async (page) => {
      await enter(page, scenario)
      if (scenario === 'review-with-bot') await button(page, '新建 Bot').click()
      await button(page, '确认并启用').waitFor()
      const restart = button(page, '放弃并新建')
      assert.equal(await restart.count(), 1)
      const feedback = page.getByRole('textbox', { name: '修改意见' })
      await feedback.fill('原来的意见')
      await clickInSmallWindow(restart)
      const dialog = page.getByRole('dialog', { name: '放弃草稿' })
      await dialog.waitFor()
      assert.equal(await button(dialog, '取消').evaluate((element) => document.activeElement === element), true)
      await button(dialog, '取消').click()
      assert.equal(await feedback.inputValue(), '原来的意见')
      assert.equal(await button(page, '确认并启用').isVisible(), true)
      assert.deepEqual(await calls(page), [])
      await restart.click()
      await clickInSmallWindow(button(dialog, '确认放弃'))
      const input = page.getByRole('textbox', { name: '描述 Bot 的任务' })
      await input.fill('每周五整理一次会议纪要')
      assert.equal(await input.inputValue(), '每周五整理一次会议纪要')
      assert.deepEqual(await calls(page), [['discardDraft', { draftId: 'draft-1' }]])
      assert.equal(await button(page, '确认并启用').count(), 0)
    })
  }

  check('bot host picks and changes a folder without starting a run until asked', async (page) => {
    await enter(page)
    await button(page, '选择文件夹').click()
    const other = button(page, '选择其他文件夹')
    await other.waitFor()
    assert.equal(await automatic(page).count(), 1)
    assert.equal(await automatic(page).isDisabled(), true)
    assert.equal(await page.locator('.bots-entry').count(), 0)
    await page.getByRole('button', { name: /^桌面/ }).waitFor()
    await page.getByRole('button', { name: /^下载/ }).click()
    await page.getByText('可整理 42 个文件').waitFor()
    await clickInSmallWindow(other)
    await page.getByText('可整理 17 个文件').waitFor()
    await page.getByRole('heading', { name: /旧照片/ }).waitFor()
    assert.deepEqual((await calls(page)).map(([name, { clientRequestId, ...input }]) => [name, input]), [
      ['addPreset', { kind: 'tidy' }],
      ['chooseTidyFolder', { companionId: 'tidy', place: 'downloads' }],
      ['chooseTidyFolder', { companionId: 'tidy', place: 'other' }],
    ])
    assert.equal(await automatic(page).isEnabled(), true)
    assert.equal(await automatic(page).getAttribute('aria-checked'), 'false')
    await runOnce(page, 'tidy', button(page, '立即运行'), page.getByRole('heading', { name: '分析文件中' }))
  })

  check('bot host shows recovery advice for unreadable archives instead of onboarding', async (page) => {
    await enter(page, 'archives')
    const warning = page.locator('.bots-archive-warning')
    await warning.waitFor()
    assert.match(await warning.innerText(), /2 份 Bot 存档无法读取.*1 份 Bot 存档来自更高版本/)
    assert.equal(await page.locator('.bots-welcome').count(), 0)
    assert.deepEqual(await calls(page), [])
  })

  check('bot host separates saving the pending sheet from permission to read new files', async (page) => {
    await enter(page, 'both')
    const waiting = page.locator('.bots-attention')
    await waiting.getByText(/表格尚未保存/).waitFor()
    assert.deepEqual(await waiting.getByRole('button').allTextContents(), ['查看表格'])
    assert.equal(await waiting.locator('span[title]').count(), 0)
    await clickInSmallWindow(button(waiting, '查看表格'))
    await button(page, '保存并打开表格').waitFor()
    assert.equal(await button(page, '允许').count(), 0)
    assert.deepEqual(await calls(page), [])
    await clickInSmallWindow(button(page, '保存并打开表格'))
    await button(page, '打开表格').waitFor()
    await page.getByText('全部 Bot', { exact: true }).click()
    await waiting.getByText(/是否允许读取/).waitFor()
    assert.deepEqual(await calls(page), [['openOutput', { companionId: 'sales', fileId: 'sales-23' }]])
    await clickInSmallWindow(button(waiting, '允许'))
    await waiting.waitFor({ state: 'hidden' })
    assert.deepEqual(await calls(page), [
      ['openOutput', { companionId: 'sales', fileId: 'sales-23' }],
      ['decideNewFiles', { companionId: 'sales', fileIds: ['批发_12月.xlsx', '退货登记.xlsx'], decision: 'allow' }],
    ])
  })

  check('bot host saves the paid sheet and changes the source without sending another request', async (page) => {
    await enter(page, 'unsaved')
    await page.locator('.bots-entry').getByText('销售对账').click()
    await page.getByText(/磁盘空间不足/).waitFor()
    assert.equal(await button(page, '立即运行').count(), 0)
    await clickInSmallWindow(button(page, '保存并打开表格'))
    await button(page, '打开表格').waitFor()
    await clickInSmallWindow(button(page, '更换文件夹'))
    const file = page.locator('.bots-folder-files [role="checkbox"]')
    await file.waitFor()
    assert.equal(await file.getAttribute('aria-checked'), 'false')
    assert.equal(await button(page, '保存选择').isDisabled(), true)
    assert.equal(await button(page, '立即运行').count(), 0)
    await clickInSmallWindow(file)
    await clickInSmallWindow(button(page, '保存选择'))
    await button(page, '立即运行').waitFor()
    assert.deepEqual(await calls(page), [
      ['openOutput', { companionId: 'sales', fileId: 'sales-23' }],
      ['updateSettings', { companionId: 'sales', chooseFolder: true }],
      ['updateSettings', { companionId: 'sales', folderId: 'fresh', selectedFileIds: ['first'] }],
    ])
  })

  check('bot host retries only the pending tidy record in a small window', async (page) => {
    await enter(page, 'tidy-pending')
    await page.locator('.bots-entry').getByText('文件整理').click()
    await button(page, '更换文件夹').waitFor()
    assert.equal(await button(page, '更换文件夹').isDisabled(), true)
    assert.equal(await button(page, '立即运行').count(), 0)
    assert.equal(await button(page, '重新保存').count(), 1)
    await clickInSmallWindow(button(page, '重新保存'))
    await button(page, '继续整理').waitFor()
    assert.deepEqual(await calls(page), [['continueTidyPlan', { companionId: 'tidy', planId: 'plan-1', saveRevision: 7 }]])
  })

  check('bot host allows another directory after restoring a tidy plan', async (page) => {
    await enter(page, 'restored')
    await page.locator('.bots-entry').getByText('文件整理').click()
    await clickInSmallWindow(button(page, '更换文件夹'))
    await page.getByText('可整理 17 个文件').waitFor()
    const requests = await calls(page)
    assert.deepEqual(requests.map(([name, { companionId, place }]) => [name, companionId, place]), [['chooseTidyFolder', 'tidy', 'other']])
  })

  check('bot host saves topics and sources before allowing a first edition or an independent schedule', async (page) => {
    await enter(page)
    await button(page, '设置关注主题').click()
    const generate = button(page, '生成首份资讯')
    const schedule = automatic(page)
    await generate.waitFor()
    assert.equal(await generate.isDisabled(), true)
    const topic = page.getByRole('textbox', { name: '添加主题' })
    await topic.fill('陶艺')
    await topic.press('Enter')
    await button(page, '移除 陶艺').waitFor()
    assert.equal(await generate.isDisabled(), true)
    assert.equal(await schedule.count(), 1)
    assert.equal(await schedule.isDisabled(), true)
    await page.getByRole('textbox', { name: '添加网站' }).fill('https://example.com/clay')
    await button(page, '添加').click()
    await button(page, '移除 陶艺周报').waitFor()
    await page.locator('.bots-entry').getByText('每日资讯').waitFor()
    assert.equal(await generate.isEnabled(), true)
    assert.equal(await schedule.getAttribute('aria-checked'), 'false')
    await clickInSmallWindow(schedule)
    const next = page.getByText(/下次运行.*2 月 28 日 8:00/)
    await next.waitFor()
    assert.equal(await schedule.getAttribute('aria-checked'), 'true')
    assert.equal(await page.getByRole('switch', { name: '开机自动启动' }).getAttribute('aria-checked'), 'false')
    await schedule.click()
    await next.waitFor({ state: 'detached' })
    assert.equal(await schedule.getAttribute('aria-checked'), 'false')
    assert.deepEqual(await calls(page), [
      ['addPreset', { kind: 'news' }],
      ['updateNewsSettings', { companionId: 'news', topics: ['陶艺'] }],
      ['updateNewsSettings', { companionId: 'news', addSite: 'example.com/clay' }],
      ['updateSettings', { companionId: 'news', scheduleEnabled: true }],
      ['updateSettings', { companionId: 'news', scheduleEnabled: false }],
    ])
    await runOnce(page, 'news', generate, page.locator('.bots-working'))
  })

  check('bot host lets the customer keep an ambiguous old schedule off without enabling it first', async (page) => {
    await enter(page, 'unconfirmed')
    await page.locator('.bots-entry').getByText('每日资讯').click()
    const hint = page.getByText(/无法确认旧版的自动运行设置/)
    await hint.waitFor()
    assert.equal(await automatic(page).getAttribute('aria-checked'), 'false')
    assert.deepEqual(await calls(page), [])
    await clickInSmallWindow(button(page, '保持关闭'))
    await hint.waitFor({ state: 'detached' })
    assert.equal(await automatic(page).getAttribute('aria-checked'), 'false')
    assert.deepEqual(await calls(page), [['updateSettings', { companionId: 'news', scheduleEnabled: false }]])
  })

  check('bot host keeps a failed answer save visible and retries only the local write', async (page) => {
    await enter(page, 'save-answer')
    await page.locator('.bots-entry').getByText('每日资讯').click()
    await page.locator('.bots-header').waitFor()
    const retry = button(page, '重新保存')
    assert.equal(await button(page, '立即运行').count(), 0)
    assert.equal(await retry.count(), 1)
    await clickInSmallWindow(retry)
    await page.getByText('空间仍然不够').waitFor()
    assert.equal(await button(page, '立即运行').count(), 0)
    await clickInSmallWindow(retry)
    await button(page, '立即运行').waitFor()
    assert.equal(await retry.count(), 0)
    assert.deepEqual(await calls(page), Array(2).fill(['continueRun', { companionId: 'news', saveAnswerId: 'save-1' }]))
  })

  check('bot host cancels removal without a request, then confirms and undoes it', async (page) => {
    await enter(page, 'saved')
    await page.locator('.bots-entry').getByText('每日资讯').click()
    const remove = button(page, '删除 Bot')
    const dialog = page.getByRole('dialog', { name: '删除 Bot' })
    await clickInSmallWindow(remove)
    assert.deepEqual(await calls(page), [])
    await dialog.getByText(/每日资讯.*停止运行/).waitFor()
    await button(dialog, '取消').click()
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await calls(page), [])
    await remove.click()
    await clickInSmallWindow(button(dialog, '删除'))
    await button(page, '撤销').click()
    await remove.waitFor()
    assert.deepEqual(await calls(page), [['remove', { companionId: 'news' }], ['undoRemove', { undoToken: 'undo' }]])
  })

  async function withTidyHost(shared, keepRunning, test, fixture = 'tidyListingBot') {
    await openBots('应用7_Bot_全部Bot')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage()
    try {
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installTidyHost, { keepRunning, fixture })
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).first().click()
      await page.locator('.bots-entry').filter({ hasText: fixture === 'tidyListingBot' ? '文件整理' : '销售对账' }).first().click()
      await page.getByRole('button', { name: '停止', exact: true }).waitFor()
      await test(page)
    } finally {
      await page.close()
    }
  }

  check('pausing a bot keeps the current analysis and its separate stop button', async (shared) => {
    await withTidyHost(shared, true, async (page) => {
      const working = page.getByRole('heading', { name: '分析文件中' })
      const stop = page.getByRole('button', { name: '停止', exact: true })
      const pause = page.getByRole('button', { name: '暂停计划' })
      const resume = page.getByRole('button', { name: '恢复运行' })
      await stop.waitFor()
      await pause.click()
      await resume.waitFor()
      assert.equal(await working.isVisible(), true)
      assert.equal(await stop.isVisible(), true)
      assert.equal(await page.getByText('自动运行已暂停', { exact: true }).isVisible(), true)
      await resume.press('Enter')
      await pause.waitFor()
      assert.equal(await working.isVisible(), true)
      const box = await stop.boundingBox()
      const point = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(...point)
      await page.getByRole('button', { name: '立即运行' }).waitFor()
      await page.mouse.click(...point)
      assert.equal(await working.isVisible(), false)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume', 'stop'])
    })
  })

  check('a second click near the left edge of pause cannot stop an active bot', async (shared) => {
    await withTidyHost(shared, true, async (page) => {
      const box = await page.getByTitle('暂停 Bot').boundingBox()
      const point = [box.x + 6, box.y + box.height / 2]
      await page.mouse.click(...point)
      await page.getByRole('button', { name: '恢复运行' }).waitFor()
      await page.mouse.click(...point)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause'])
      assert.equal(await page.getByRole('heading', { name: '分析文件中' }).isVisible(), true)
    })
  })

  check('a second click on run cannot stop the bot just started', async (shared) => {
    // 现成的 Bot 把「立即运行」放在右边那一栏，只有自己建的会跟「停止」顶替同一个位置。
    await withTidyHost(shared, true, async (page) => {
      const stop = page.getByRole('button', { name: '停止', exact: true })
      await stop.click()
      const run = page.getByRole('button', { name: '立即运行' })
      await page.waitForFunction(() => document.querySelector('.bots-header .xm-button:not(.settling)')?.textContent.includes('立即运行'))
      const box = await run.boundingBox()
      const point = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(...point)
      await stop.waitFor()
      await page.mouse.click(...point)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['stop', 'run'])
      assert.equal(await stop.isVisible(), true)
    }, 'salesRunningBot')
  })

  check('a second click on pause cannot resume a bot that was analysing files', async (shared) => {
    // 分析恰好在暂停时完成，恢复按钮仍然要挡住双击。
    await withTidyHost(shared, false, async (page) => {
      const pause = page.getByTitle('暂停 Bot')
      const resume = page.getByRole('button', { name: '恢复运行' })
      const waitingForMouse = () => resume.evaluate((button) => getComputedStyle(button).cursor === 'default' && button.classList.contains('settling'))
      const box = await pause.boundingBox()
      const point = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.click(...point)
      await resume.waitFor()
      assert.equal(await waitingForMouse(), true)
      // 两次都被系统当成单击时，窗口按双击次数做的保护管不到。
      await page.mouse.click(...point)
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause'])
      assert.equal(await page.getByText('已暂停', { exact: true }).isVisible(), true)
      // 在灰色按钮另一侧按住，等亮起再松开。click 到达时已经过了保护期。
      const target = await resume.boundingBox()
      await page.mouse.move(target.x + 12, target.y + target.height / 2)
      await page.mouse.down()
      assert.equal(await waitingForMouse(), true)
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600)))))
      assert.equal(await waitingForMouse(), false)
      await page.mouse.up()
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause'])
      await resume.click()
      await pause.waitFor()
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume'])
      // 这次系统认出了双击。键盘随后明确要求恢复，照常响应。
      await page.mouse.click(...point)
      await resume.waitFor()
      await page.mouse.down({ clickCount: 2 })
      await page.mouse.up({ clickCount: 2 })
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume', 'pause'])
      assert.equal(await waitingForMouse(), true)
      await resume.press('Enter')
      await pause.waitFor()
      assert.deepEqual(await page.evaluate(() => window.tidyActions), ['pause', 'resume', 'pause', 'resume'])
    })
  })

  async function openSales(page) {
    await page.getByRole('button', { name: /^Bot/ }).first().click()
    await page.locator('.bots-page').getByRole('button', { name: /对账/ }).first().click()
    await page.getByRole('button', { name: '删除 Bot' }).waitFor()
  }

  async function withSalesBot(shared, run) {
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.addInitScript(installBotsHost)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await openSales(page)
      await run(page)
    } finally {
      await page.close()
    }
  }

  check('deleting a bot asks first, defaults to cancel and still offers undo', (shared) => withSalesBot(shared, async (page) => {
    const remove = page.getByRole('button', { name: '删除 Bot', exact: true })
    const question = page.getByRole('dialog', { name: '删除 Bot' })
    await remove.click()
    assert.deepEqual(await page.evaluate(() => window.botCalls), [])
    assert.match(await question.innerText(), /销售对账.*记忆.*运行记录/)
    assert.equal(await question.getByRole('button', { name: '取消' }).evaluate((button) => button === document.activeElement), true)
    await page.keyboard.press('Enter')
    assert.equal(await question.count(), 0)
    await remove.click()
    await page.keyboard.press('Escape')
    assert.deepEqual(await page.evaluate(() => window.botCalls), [])
    await remove.click()
    await question.getByRole('button', { name: '删除', exact: true }).click()
    await page.getByRole('button', { name: '撤销' }).click()
    await remove.waitFor()
    assert.deepEqual(await page.evaluate(() => window.botCalls), [['remove', 'sales'], ['undo', 'restore-sales']])
  }))

  check('an unconfirmed Bot memory stays visible and rechecking it never saves twice', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const text = '每周五核对退款'
    await page.getByRole('button', { name: '添加记忆', exact: true }).click()
    const input = list.getByRole('textbox', { name: '添加记忆' })
    await input.fill(text)
    await page.evaluate(() => { window.loseMemoryReply = true })
    await input.press('Enter')
    await page.waitForFunction(() => window.cannotCheckMemory)
    await list.locator('form button:enabled').waitFor()
    assert.equal(await input.inputValue(), text)
    assert.equal(await list.getByRole('button', { name: '重新核对' }).count(), 1)
    await input.press('Escape')
    const question = page.getByRole('dialog')
    assert.match(await question.innerText(), /还不能确认是否已保存/)
    assert.doesNotMatch(await question.innerText(), /不保存|离开就没了/)
    await question.getByRole('button', { name: '留在这里' }).click()
    await page.evaluate(() => { window.cannotCheckMemory = false })
    await list.getByRole('button', { name: '重新核对' }).click()
    await input.waitFor({ state: 'detached' })
    assert.equal(await list.getByText(text, { exact: true }).count(), 1)
    assert.deepEqual(await page.evaluate(() => window.botCalls), [['save', 'sales', text]])
  }))

  check('deleting two bot memories leaves both recoverable from the visible undo button', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const original = await list.locator('div > span').allTextContents()
    assert.equal(original.length, 2)
    await remove.click()
    await page.getByText('已删除记忆', { exact: true }).waitFor()
    // 两次各自独立的点击，第二次不会被当作双击。
    await page.waitForTimeout(550)
    await remove.click()
    await list.getByText('暂无记忆').waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.getByRole('button', { name: '撤销' }).click()
    await list.locator('div > span').nth(1).waitFor()
    assert.deepEqual(await page.evaluate(() => window.botCalls), original.map((text) => ['save', 'sales', text]))
    assert.deepEqual(await list.locator('div > span').allTextContents(), original)
  }))

  check('bot memory undo follows the current login for the same owner and vanishes on a switch', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const undo = page.getByRole('button', { name: '撤销' })
    const original = await list.locator('div > span').allTextContents()
    await remove.click()
    await undo.waitFor()
    await page.evaluate(() => window.changeBotSession(7, 2))
    await page.waitForFunction(() => window.botRevision === 2)
    await undo.click()
    assert.equal(await page.evaluate(() => window.savedAtRevision), 2)
    assert.deepEqual(await list.locator('div > span').allTextContents(), [original[1], original[0]])
    await remove.click()
    await undo.waitFor()
    await undo.focus()
    await page.evaluate(() => window.changeBotSession(8, 3))
    await page.locator('.bots-page').waitFor({ state: 'detached' })
    assert.equal(await undo.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.botCalls), [['save', 'sales', original[0]]])
  }))

  check('bot memory undo survives leaving for home but not changing owners there', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const home = page.getByRole('button', { name: '返回首页', exact: true })
    const undo = page.getByRole('button', { name: '撤销' })
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    await remove.click()
    await undo.waitFor()
    await home.click()
    await list.waitFor({ state: 'detached' })
    assert.equal(await undo.count(), 1)
    await undo.click()
    await openSales(page)
    assert.equal(await list.locator('div > span').count(), 2)
    await remove.click()
    await undo.waitFor()
    await home.click()
    await list.waitFor({ state: 'detached' })
    assert.equal(await undo.count(), 1)
    await undo.focus()
    await page.evaluate(() => window.changeBotSession(8, 2))
    await page.waitForFunction(() => !document.querySelector('.xm-toast button'))
    assert.equal(await page.evaluate(() => window.botCalls.length), 1)
  }))

  check('bot memory undo never rolls back a saved edit on a reopened page', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const first = await list.locator('div > span').first().innerText()
    const undo = page.getByRole('button', { name: '撤销' })
    const home = page.getByRole('button', { name: '返回首页', exact: true })
    const edited = '只保留本月电脑销售额'
    await list.getByRole('button', { name: '删除', exact: true }).first().click()
    await undo.waitFor()
    await page.evaluate(() => { window.delayBotReply = true })
    await undo.click()
    await page.waitForFunction(() => !!window.finishBotWrite)
    await home.click()
    await list.waitFor({ state: 'detached' })
    await openSales(page)
    await list.locator('div').filter({ hasText: first }).getByRole('button', { name: '编辑', exact: true }).click()
    await list.getByLabel('编辑记忆').fill(edited)
    await list.getByRole('button', { name: '保存', exact: true }).click()
    await list.getByText(edited, { exact: true }).waitFor()
    await page.evaluate(() => {
      window.finishBotWrite()
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    assert.equal(await list.getByText(edited, { exact: true }).count(), 1)
    await list.locator('div').filter({ hasText: edited }).getByRole('button', { name: '删除', exact: true }).click()
    await undo.click()
    await list.getByText(edited, { exact: true }).waitFor()
    await home.click()
    await list.waitFor({ state: 'detached' })
    await openSales(page)
    assert.equal(await list.getByText(edited, { exact: true }).count(), 1)
    assert.deepEqual(await page.evaluate(() => window.botCalls.map((call) => call[2])), [first, edited, edited])
  }))

  check('bot memory undo finishes the batch away from the page and keeps only the failed retry', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const original = await list.locator('div > span').allTextContents()
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    await remove.click()
    await page.getByText('已删除记忆', { exact: true }).waitFor()
    await page.waitForTimeout(550)
    await remove.click()
    await list.getByText('暂无记忆').waitFor()
    await page.evaluate((text) => { window.delayBotReply = true; window.failOnce = text }, original[1])
    await page.getByRole('button', { name: '撤销' }).click()
    await page.waitForFunction(() => !!window.finishBotWrite)
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await list.waitFor({ state: 'detached' })
    await page.evaluate(() => window.finishBotWrite())
    await openSales(page)
    assert.deepEqual(await page.evaluate(() => window.botCalls), original.map((text) => ['save', 'sales', text]))
    assert.ok((await list.getByRole('status').innerText()).includes(original[1]))
    await list.getByRole('button', { name: '重试' }).click()
    await list.getByRole('status').waitFor({ state: 'detached' })
    assert.deepEqual(await list.locator('div > span').allTextContents(), original)
    assert.equal(await page.evaluate(() => window.botCalls.length), 3)
  }))

  check('bot memory deletion is undoable after a failed login switch masks a successful write', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const undo = page.getByRole('button', { name: '撤销' })
    await page.evaluate(() => { window.delayBotReply = true })
    await list.getByRole('button', { name: '删除', exact: true }).first().click()
    await page.waitForFunction(() => !!window.finishBotWrite)
    await page.evaluate(() => window.changeBotSession(7, 3))
    await page.waitForFunction(() => window.botRevision === 3)
    await page.evaluate(() => window.finishBotWrite())
    await undo.click()
    await list.locator('div > span').nth(1).waitFor()
    assert.equal(await page.evaluate(() => window.savedAtRevision), 3)
  }))

  check('bot memory undo uses the renewed login after a blocked read away from the page', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    await page.evaluate(() => { window.delayBotReply = true })
    await list.getByRole('button', { name: '删除', exact: true }).first().click()
    await page.waitForFunction(() => !!window.finishBotWrite)
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await list.waitFor({ state: 'detached' })
    await page.evaluate(() => {
      window.switchingBotLogin = true
      window.finishBotWrite()
    })
    await page.waitForFunction(() => window.readWhileSwitching)
    await page.evaluate(() => {
      window.switchingBotLogin = false
      window.changeBotSession(7, 3)
    })
    await page.getByRole('button', { name: '撤销' }).click()
    await openSales(page)
    assert.equal(await list.locator('div > span').count(), 2)
    assert.equal(await page.evaluate(() => window.savedAtRevision), 3)
    assert.equal(await page.evaluate(() => window.botCalls.length), 1)
  }))

  check('bot memory undo checks the stored id when a login change masks the reply', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const undo = page.getByRole('button', { name: '撤销' })
    await remove.click()
    await undo.waitFor()
    await page.evaluate(() => { window.delayBotReply = true })
    await undo.click()
    await page.waitForFunction(() => !!window.finishBotWrite)
    await page.evaluate(() => window.changeBotSession(7, 3))
    await page.waitForFunction(() => window.botRevision === 3)
    await page.evaluate(() => window.finishBotWrite())
    await list.getByRole('button', { name: '编辑', exact: true }).last().click()
    await list.getByRole('textbox', { name: '编辑记忆' }).fill('这次编辑的新文字')
    await list.getByRole('button', { name: '保存', exact: true }).click()
    await list.getByText('这次编辑的新文字', { exact: true }).waitFor()
    await list.getByRole('button', { name: '删除', exact: true }).last().click()
    await undo.waitFor()
    assert.equal(await list.getByRole('button', { name: '重试' }).count(), 0)
    await undo.click()
    await list.getByText('这次编辑的新文字', { exact: true }).waitFor()
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await openSales(page)
    assert.equal(await list.getByText('这次编辑的新文字', { exact: true }).count(), 1)
  }))

  check('a cross-bot memory failure names and marks only the affected bot until the retry succeeds', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const bot = (name) => page.locator('.xm-column .bots-entry').filter({ hasText: name })
    const sales = bot('销售对账')
    const news = bot('每日资讯')
    const first = await list.locator('div > span').first().innerText()
    await page.evaluate((text) => { window.failOnce = text }, first)
    await remove.click()
    await page.getByText('已删除记忆', { exact: true }).waitFor()
    await news.click()
    await list.getByText('标题保持简短').waitFor()
    await remove.click()
    await page.getByText('已从 2 个 Bot 删除 2 条记忆').waitFor()
    await page.getByRole('button', { name: '撤销' }).click()
    await list.locator('div > span').nth(1).waitFor()
    await page.locator('.xm-toast').waitFor()
    assert.match(await page.locator('.xm-toast').innerText(), /销售对账.*记忆未恢复/)
    assert.equal(await list.getByRole('button', { name: '重试' }).count(), 0)
    assert.match(await sales.innerText(), /待回答/)
    assert.match(await sales.innerText(), /记忆未恢复/)
    assert.doesNotMatch(await news.innerText(), /记忆未恢复/)
    assert.ok(await sales.locator('.xm-column-label').evaluate((label) => label.scrollWidth <= label.clientWidth))
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await list.waitFor({ state: 'detached' })
    await page.evaluate(() => window.changeBotSession(7, 2))
    await page.getByRole('button', { name: /^Bot/ }).first().click()
    await sales.getByText('记忆未恢复').waitFor()
    await sales.click()
    await list.getByRole('button', { name: '重试' }).click()
    await list.getByText(first, { exact: true }).waitFor()
    assert.doesNotMatch(await sales.innerText(), /记忆未恢复/)
    assert.match(await sales.innerText(), /待回答/)
    assert.equal(await page.evaluate(() => window.savedAtRevision), 2)
    assert.equal(await page.evaluate(() => window.botCalls.length), 3)
  }))

  check('a failed bot memory remains retryable after leaving the expired session dialog and returning as the same owner', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const first = await list.locator('div > span').first().innerText()
    await page.evaluate((text) => { window.failOnce = text }, first)
    await list.getByRole('button', { name: '删除', exact: true }).first().click()
    await page.getByRole('button', { name: '撤销' }).click()
    const retry = list.getByRole('button', { name: '重试' })
    await retry.waitFor()
    await page.evaluate(() => window.expireBotLogin())
    await page.getByRole('dialog', { name: '重新登录' }).getByRole('button', { name: '切换账号' }).click()
    await list.waitFor({ state: 'detached' })
    await page.evaluate(() => window.changeBotSession(7, 3))
    await page.locator('.xm-column .bots-entry').filter({ hasText: '销售对账' }).click()
    await retry.click()
    await list.getByText(first, { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.savedAtRevision), 3)
    assert.equal(await page.evaluate(() => window.botCalls.length), 2)
  }))

  check('a failed bot memory stays beside its own retry button until saved', (shared) => withSalesBot(shared, async (page) => {
    const list = page.locator('.bots-memories')
    const remove = list.getByRole('button', { name: '删除', exact: true }).first()
    const original = await list.locator('div > span').allTextContents()
    await page.evaluate((text) => { window.failOnce = text }, original[1])
    await remove.click()
    await page.getByText('已删除记忆', { exact: true }).waitFor()
    await page.waitForTimeout(550)
    await remove.click()
    await list.getByText('暂无记忆').waitFor()
    await page.getByRole('button', { name: '撤销' }).click()
    const retry = list.getByRole('button', { name: '重试' })
    await page.getByText('保存失败', { exact: true }).waitFor()
    assert.equal(await retry.count(), 1)
    assert.ok((await list.getByRole('status').innerText()).includes(original[1]))
    await page.locator('.xm-toast').waitFor({ state: 'hidden' })
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    assert.deepEqual(await list.locator('div > span').allTextContents(), original)
    assert.deepEqual(await page.evaluate(() => window.botCalls), [...original, original[1]].map((text) => ['save', 'sales', text]))
  }))

  // 一种窗口一条，分得开，不挤在同一份里。
  for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
    check(`bot pages fit ${viewport.width}x${viewport.height} without anything sticking out`, async (page) => {
      const names = ['全部Bot', '首次打开', '对账1已完成', '对账2待回答', '资讯2今日资讯', '整理2确认清单', '新建2授权文件', '新建3试运行']
      // 工牌掉下来的那一下会晃出去，等它停稳才算。
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.setViewportSize(viewport)
      for (const name of names) {
        await openBots(`应用7_Bot_${name}`)
        const sticking = await page.evaluate(() => [...document.querySelectorAll('.bots-body *')]
          // 画里的树枝和小鸟本来就伸到边上；选中的角标故意压着按钮的角。
          .filter((element) => !element.closest('.bots-scene, .bots-portrait') && !element.matches('[role="radio"], [role="radio"] *'))
          .filter((element) => {
            const { overflowX, display } = getComputedStyle(element)
            return element.clientWidth > 0 && display !== 'inline' && overflowX === 'visible' && element.scrollWidth > element.clientWidth + 1
          })
          .map((element) => `${element.tagName}.${element.className} ${element.scrollWidth}>${element.clientWidth}`))
        assert.deepEqual(sticking, [], `${name} ${viewport.width}x${viewport.height}`)
      }
    })
  }

  async function removeBotWithQuestion(page, scenario) {
    await enter(page, scenario)
    await page.locator('.bots-entry').getByText('销售对账').click()
    await page.locator('.bots-question input').fill('月底核对')
    await clickInSmallWindow(button(page, '删除 Bot'))
    const dialog = page.getByRole('dialog', { name: '删除 Bot' })
    await dialog.waitFor()
    assert.deepEqual(await page.evaluate(() => window.botActivity.map(({ busy }) => busy)), [false, true])
    await clickInSmallWindow(button(dialog, '删除'))
    await button(page, '撤销').waitFor()
    assert.deepEqual(await page.evaluate(() => window.botActivity.map(({ busy }) => busy)), [false, true, false])
  }

  check('removing a bot retires its unfinished question and lets the window idle', page => removeBotWithQuestion(page, 'asking'))
  check('removing a bot with a question still works alongside other unreadable archives', page => removeBotWithQuestion(page, 'asking-archives'))

  check('a partial bot list after an aborted quit keeps the next answer busy until the bot is deleted', async (page) => {
    await enter(page, 'asking')
    const sales = page.locator('.bots-entry').getByText('销售对账')
    const answer = page.locator('.bots-question input')
    await sales.click()
    await answer.fill('月底核对')
    await button(page, '返回首页').click()
    await answer.waitFor({ state: 'detached' })
    await page.evaluate(() => window.reopenBots())
    await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).click()
    await sales.click()
    assert.equal(await answer.inputValue(), '月底核对')
    assert.deepEqual(await page.evaluate(() => window.botActivity.map(({ busy }) => busy)), [false, true])
    await clickInSmallWindow(button(page, '删除 Bot'))
    await clickInSmallWindow(button(page.getByRole('dialog', { name: '删除 Bot' }), '删除'))
    await button(page, '撤销').waitFor()
    assert.deepEqual(await page.evaluate(() => window.botActivity.map(({ busy }) => busy)), [false, true, false])
  })

  check('bot question drafts keep the answer, remember switch and edited note across page visits', async (page) => {
    await enter(page, 'asking')
    const activity = () => page.evaluate(() => window.botActivity)
    const idle = { busy: false, work: [] }
    const busy = { busy: true, work: [] }
    const openSalesQuestion = () => page.locator('.bots-entry').getByText('销售对账').click()
    await openSalesQuestion()
    const answer = page.locator('.bots-question input')
    const remember = page.getByRole('switch', { name: '以后按此处理' })
    const note = page.locator('.bots-question-note textarea')
    await answer.fill('月底核对后再计入')
    await remember.click()
    await note.fill('按月末清单核对')
    await button(page, '返回首页').click()
    await answer.waitFor({ state: 'detached' })
    assert.deepEqual(await activity(), [idle, busy])
    await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).click()
    await openSalesQuestion()
    assert.equal(await answer.inputValue(), '月底核对后再计入')
    assert.equal(await remember.getAttribute('aria-checked'), 'true')
    assert.equal(await note.inputValue(), '按月末清单核对')
    assert.deepEqual(await calls(page), [])
    await button(page, '提交').click()
    await answer.waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.botActivity.at(-1)?.busy === false)
    assert.deepEqual(await activity(), [idle, busy, idle])
    assert.deepEqual((await calls(page)).map(([method, { freeTextAnswers, remember }]) => [method, freeTextAnswers, remember]), [
      ['answerQuestion', { transfer: '月底核对后再计入' }, '按月末清单核对'],
    ])
    await page.evaluate(() => window.repeatBotQuestion())
    assert.equal(await answer.inputValue(), '')
    assert.equal(await remember.getAttribute('aria-checked'), 'false')
    assert.equal(await note.count(), 0)
  })

  check('answering from the overview also clears the half-finished answer left on the card, but only once it got through', async (page) => {
    await enter(page, 'asking')
    const busy = () => page.evaluate(() => window.botActivity.at(-1)?.busy)
    const card = page.locator('.bots-question')
    await page.locator('.bots-entry').getByText('销售对账').click()
    await card.getByRole('radio', { name: /不计入/ }).click()
    await page.getByText('全部 Bot', { exact: true }).click()
    await card.waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.botActivity.at(-1)?.busy === true)
    const quick = page.locator('.bots-overview').getByRole('button', { name: '不计入', exact: true })
    await page.evaluate(() => { window.rejectBotAnswer = true })
    await quick.click()
    await page.getByText('回答没有送达').waitFor()
    assert.equal(await busy(), true)
    await quick.click()
    await quick.waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.botActivity.at(-1)?.busy === false)
    assert.equal((await calls(page)).filter(([method]) => method === 'answerQuestion').length, 2)
  })

  check('bot question drafts survive a failed answer and can be edited before retry or discarded by stopping', async (page) => {
    await enter(page, 'asking')
    const sales = page.locator('.bots-entry').getByText('销售对账')
    const card = page.locator('.bots-question')
    const option = card.getByRole('radio', { name: /不计入/ })
    const answer = card.locator('input')
    await sales.click()
    await option.click()
    await page.evaluate(() => { window.rejectBotAnswer = true })
    await button(page, '提交').click()
    await page.getByText('回答没有送达').waitFor()
    await button(page, '返回首页').click()
    await card.waitFor({ state: 'detached' })
    await page.locator('.xm-sidebar').getByRole('button', { name: /^Bot/ }).click()
    await sales.click()
    assert.equal(await option.getAttribute('aria-checked'), 'true')
    await answer.fill('改为月底核对')
    await button(page, '提交').click()
    await card.waitFor({ state: 'detached' })
    assert.deepEqual((await calls(page)).map(([, { answers, freeTextAnswers }]) => [answers, freeTextAnswers]), [
      [{ transfer: ['不计入'] }, undefined], [{}, { transfer: '改为月底核对' }],
    ])
    await page.evaluate(() => window.repeatBotQuestion())
    await answer.fill('这次放弃')
    await card.getByRole('button', { name: '停止' }).click()
    await card.waitFor({ state: 'detached' })
    await page.evaluate(() => window.repeatBotQuestion())
    assert.equal(await answer.inputValue(), '')
    assert.deepEqual((await calls(page)).map(([method]) => method), ['answerQuestion', 'answerQuestion', 'stopRun'])
    assert.deepEqual(await page.evaluate(() => window.botActivity.map(({ busy }) => busy)), [false, true, false, true, false])
  })

  check('the bot host receives the selected answer for the right question exactly once', async (page) => {
    await enter(page, 'asking')
    await page.locator('.bots-entry').getByText('销售对账').click()
    await page.locator('.bots-body').getByRole('radio', { name: /不计入/ }).press('Space')
    await button(page, '提交').press('Enter')
    await page.locator('.bots-body').getByRole('radio', { name: /不计入/ }).waitFor({ state: 'detached' })
    const replies = (await calls(page)).filter(([name]) => name === 'answerQuestion')
    assert.deepEqual(replies.map(([, { companionId, requestId, answers }]) => ({ companionId, requestId, answers })), [
      { companionId: 'sales', requestId: 'question-1', answers: { transfer: ['不计入'] } },
    ])
  })

  check('a bot question can be answered with the keyboard, and nothing is chosen in advance', async (page) => {
    await openBots('应用7_Bot_对账2待回答')
    const submit = page.getByRole('button', { name: '提交' })
    assert.equal(await submit.isDisabled(), true)
    const option = page.locator('.bots-body').getByRole('radio', { name: /不计入/ })
    assert.equal(await option.getAttribute('aria-checked'), 'false')
    await option.focus()
    await page.keyboard.press('Space')
    assert.equal(await option.getAttribute('aria-checked'), 'true')
    assert.equal(await submit.isEnabled(), true)
    await submit.focus()
    await page.keyboard.press('Enter')
    await page.locator('.xm-toast').waitFor()
  })

  check('the frequency menu opens and closes with the keyboard and gives focus back', async (page) => {
    await openBots('应用7_Bot_对账1已完成')
    const trigger = page.locator('.bots-schedule [aria-haspopup]').first()
    await trigger.focus()
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu')
    await menu.waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await menu.count(), 0)
    assert.equal(await trigger.evaluate((button) => button === document.activeElement), true)
  })

  check('Enter does not describe an empty bot', async (page) => {
    await openBots('应用7_Bot_新建1描述需求')
    const box = page.getByRole('textbox', { name: '描述 Bot 的任务' })
    await box.focus()
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('.xm-toast').count(), 0)
    // 示例只填进输入框，客户自己点了才发。
    await page.getByRole('button', { name: '每天生成 10 道口算题' }).click()
    assert.equal(await box.inputValue(), '每天生成 10 道口算题')
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await box.fill('每天 21:30 汇总销售表')
    await page.keyboard.press('Enter')
    await page.locator('.xm-toast').waitFor()
  })
}
