import assert from 'node:assert/strict'

/** 正式入口用的假主程序：首页和「AI 智能体」两页问的是同一台电脑。装没装、装到哪由用例说了算。不联网。 */
async function installFakeHost({ platform, payments, diagnostics }) {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  /** 没写的方法一律回“不支持”。 */
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })) })
  function channel() {
    const listeners = new Set()
    return { size: () => listeners.size, emit: (event) => { for (const listener of [...listeners]) listener(event) }, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } }
  }
  const chatEvents = channel()
  const firstRunEvents = channel()
  const agentEvents = channel()
  const accountEvents = channel()
  const billingEvents = channel()
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 },
    account: { userId: 7, username: 'member-7', displayName: '客户 7', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  }
  const names = { dsh: 'DeepSeek', codex: 'Codex', claude: 'Claude Code' }
  const installed = { dsh: true, codex: false, claude: false }
  const world = window.world = { calls: [], activity: [], catalogReads: 0 }
  world.balance = (quota, sessionRevision = 1, siteId = 'xm') => billingEvents.emit({
    type: 'balance-changed', sessionRevision, balance: { quota, quotaPerUnit: 100, displayAmount: quota / 100, siteId },
  })
  const defaultTool = { customerKind: 'new', effectiveProviderId: 'dsh', billingSourceKind: 'xingmang-account', resolutionTier: 'new-builtin-dsh', autoInstallAllowed: false, showInstallAction: false, notice: null }
  const pendingSend = { pendingSendId: null, phase: 'none', draft: null, dispatchedConversationId: null, dispatchedTurnId: null, canEdit: false, canWithdraw: false, canRetryInstall: false, canRetryDispatch: false, failureCode: null, failureMessage: null, actionHint: 'none', restoreToComposer: false, customerMessage: '' }
  const upgradeNotice = { visible: false, previousVersion: null, upgradedForMajor: '1.0', seen: true, seenAt: null, relocationLinks: [], rollbackWindowDays: 7, rollbackTargetVersion: null, customerMessage: '' }
  const installState = (providerId, phase, extra = {}) => ({ providerId, phase, failureKind: null, requiresElevationConfirmation: phase === 'waiting-elevation', elevationPrompt: null, restartRequired: false, retryable: phase === 'waiting-elevation', actionHint: 'none', customerMessage: '', progressPercent: null, updatedAt: '', ...extra })
  let firstRun = { sessionRevision: 1, homeInputReady: true, defaultTool, installState: installState('dsh', 'ready'), pendingSend, upgradeNotice, artifacts: [] }
  const agentIds = { dsh: 'deepseek', codex: 'codex', claude: 'claude' }
  const agentStatus = {}
  const ownKeySources = new Set()
  /** 桌面应用那一排，要用时才放一个。 */
  const desktopTools = []
  const agentsSnapshot = () => ({
    accountLabel: '星芒账号',
    tools: [...Object.entries(agentIds), ...desktopTools].map(([provider, id]) => ({
      id, status: agentStatus[id] ?? (installed[provider] ? { kind: 'installed', version: '1.0.0', updateVersion: null } : { kind: 'not-installed' }),
      sources: id === 'deepseek-desktop' ? [] : id === 'codex' || id === 'codex-desktop' ? ['account', 'official', 'customer-own-credential'] : ['account'],
      source: id === 'deepseek-desktop' ? null : ownKeySources.has(id) ? 'customer-own-credential' : 'account',
      ...(id === 'deepseek-desktop' && world.desktopUnsupported ? { desktopUnsupported: true } : {}),
      ...(world.otherAccounts?.has(id) ? { source: null, usesAnotherAccount: true } : {}),
      needsRestart: false, modelId: id === 'codex' ? world.codexModel ?? null : null, locationLabel: null, canOpenLocation: false, canReinstall: false,
      canUninstall: id === 'codex' || id === 'deepseek-desktop' && agentStatus[id]?.kind === 'installed' && world.canUninstallDesktop === true,
      ...(id === 'codex' && { uninstallTargetId: 'b'.repeat(64), locationLabel: '用户文件夹\\npm' }),
      ...(id === 'claude' && world.updateTarget),
    })),
  })
  let reachable = true
  // 一页只加载一次夹具。断网恢复时要连续重建两次名单，不能每次在 evaluate 里重新发起异步导入。
  let catalogModule
  async function catalog() {
    catalogModule ??= import('/xingmang/panels/host/fake-bridge.ts')
    const { createFakeCatalog, createFakeProvider } = await catalogModule
    return createFakeCatalog(Object.entries(names).map(([id, displayName]) => createFakeProvider(id, {
      displayName, ...(installed[id] && reachable ? {} : { availability: reachable ? 'not-installed' : 'unavailable', models: [], permissionSupport: { supported: false } }),
      ...(!reachable && { unavailableReason: '设备当前未连接网络，请先连接网络后重试。' }),
    })), 'dsh')
  }
  function record(name, run = async () => ok({})) {
    return async (input) => { world.calls.push([name, input]); return run(input) }
  }
  /**
   * 换一轮任务再回话。发完事件，界面在同一轮里还排着一堆要画的；这时候回话，碰上一次垃圾回收，
   * 浏览器就把回话丢了（`Resulting promise was garbage collected`，见 docs/TEST-BASELINE.md）。
   */
  const inOwnTask = () => new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => { port1.close(); resolve() }
    port2.postMessage(null)
  })
  /** 首页那一条现在该是什么样。 */
  world.showInstall = (providerId, phase, extra, notice = null) => {
    firstRun = { ...firstRun, defaultTool: { ...defaultTool, effectiveProviderId: providerId, showInstallAction: extra?.interrupted === true, notice }, installState: installState(providerId, phase, extra) }
    firstRunEvents.emit({ type: 'default-tool-changed', sessionRevision: 1, defaultTool: firstRun.defaultTool })
    firstRunEvents.emit({ type: 'install-state-changed', sessionRevision: 1, installState: firstRun.installState })
    return inOwnTask()
  }
  /** 默认那一家以外的。 */
  world.showOther = (providerId, phase, extra) => {
    firstRun = { ...firstRun, otherInstalls: [installState(providerId, phase, extra)] }
    // 叫首页整份重读，像刚打开软件时那样。
    firstRunEvents.emit({ type: 'account-scope-reset' })
    return inOwnTask()
  }
  world.addDesktop = (id = 'codex-desktop') => { desktopTools.push([id, id]) }
  world.replaceKey = () => { ownKeySources.add('codex-desktop') }
  world.agentListeners = agentEvents.size
  world.accountListeners = accountEvents.size
  world.launchSucceeded = (toolId, message, warning) => agentEvents.emit({ type: 'notice', action: 'launch', sessionRevision: 1, toolId, tone: 'success', message, warning })
  world.launchFailed = (toolId, message) => agentEvents.emit({ type: 'notice', action: 'launch', sessionRevision: 1, toolId, tone: 'problem', message })
  world.cancelOpen = (toolId) => agentEvents.emit({ type: 'launch-cancelled', sessionRevision: 1, toolId })
  world.cancelChange = (toolId) => agentEvents.emit({ type: 'change-cancelled', sessionRevision: 1, toolId })
  world.sourceChanged = (toolId, message = '账号已切换', extra = {}) => agentEvents.emit({ type: 'notice', action: 'change', sessionRevision: 1, toolId, tone: 'success', message, ...extra })
  world.deferAgentTask = () => {
    world.task = () => new Promise((resolve, reject) => {
      world.refuseTask = () => resolve({ ok: false, error: { code: 'TOOL_BUSY', customerMessage: '工具正在忙，请稍后再试。', retryable: true } })
      world.sessionMissing = () => resolve({ ok: false, error: { code: 'UNAUTHENTICATED', customerMessage: '请先登录。', retryable: false } })
      world.rejectTask = () => reject(new Error('unavailable'))
    })
  }
  world.signOut = () => accountEvents.emit({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
  world.expire = () => accountEvents.emit({ type: 'session-expired', sessionRevision: 2, notice: { expiredUserId: 7, identifierHint: 'member-7', reason: 'sessionExpired', customerMessage: '登录已过期' } })
  world.switchAccount = (userId = 8, sessionRevision = 2) => {
    const lease = { siteId: 'xm', userId, sessionRevision }
    const account = { userId, username: `member-${userId}`, displayName: `客户 ${userId}`, group: 'default' }
    accountEvents.emit({ type: 'account-scope-reset', sessionRevision, lease })
    accountEvents.emit({ type: 'session-changed', sessionRevision, session: { ...session, sessionRevision, lease, account } })
  }
  world.grokUpdateFailed = () => {
    agentIds.grok = 'grok'
    world.showAgent('grok', { kind: 'failed', task: 'update', installed: true, shortLabel: '更新失败', title: '未能更新', detail: '稍后再试' })
  }
  world.showAgent = (id, status) => {
    agentStatus[id] = status
    agentEvents.emit({ type: 'snapshot-changed', sessionRevision: 1, snapshot: agentsSnapshot() })
    return inOwnTask()
  }
  world.finish = async (providerId, notice) => {
    installed[providerId] = true
    delete agentStatus[agentIds[providerId]]
    agentEvents.emit({ type: 'snapshot-changed', sessionRevision: 1, snapshot: agentsSnapshot() })
    if (notice) agentEvents.emit({ type: 'notice', sessionRevision: 1, toolId: agentIds[providerId], tone: 'success', message: notice })
    chatEvents.emit({ type: 'providers-changed', sessionRevision: 1, snapshot: await catalog() })
    await world.showInstall(firstRun.defaultTool.effectiveProviderId, installed[firstRun.defaultTool.effectiveProviderId] ? 'ready' : 'idle')
  }
  /** 主程序重读了一遍名单：断着网时三家都读不到。 */
  world.readListAgain = async (online) => {
    reachable = online
    chatEvents.emit({ type: 'providers-changed', sessionRevision: 1, snapshot: await catalog() })
    await inOwnTask()
  }
  world.missing = (providerId) => { installed[providerId] = false }
  world.showFirstMessage = (phase) => {
    const draft = { providerId: 'dsh', text: '等我装好再发', attachmentIds: [], skillIds: [], folderId: null }
    firstRun = { ...firstRun, pendingSend: { ...pendingSend, phase, pendingSendId: 'p1', canWithdraw: true, canEdit: true, draft } }
    firstRunEvents.emit({ type: 'pending-send-changed', sessionRevision: 1, pendingSend: firstRun.pendingSend })
  }
  world.reconnect = () => { reachable = true }
  const existing = async () => {
    const { createFakeConversation } = await import('/xingmang/panels/host/fake-bridge.ts')
    return createFakeConversation('existing', { providerId: 'dsh', modelId: 'dsh-large' })
  }
  const task = (name) => record(`agents.${name}`, () => world.task?.() ?? ok({ accepted: true }))
  const domains = {
    firstRun: service({
      subscribe: firstRunEvents.subscribe,
      getState: async () => ok(firstRun),
      enqueuePendingSend: record('enqueue'),
      retryDefaultToolInstall: record('install', async (input) => {
        world.showInstall(input?.providerId ?? firstRun.defaultTool.effectiveProviderId, 'installing-runtime', { step: 'runtime' })
        return ok(firstRun.installState)
      }),
    }),
    agents: service({
      subscribe: agentEvents.subscribe, getSnapshot: async () => ok(agentsSnapshot()),
      install: task('install'), update: task('update'), uninstall: task('uninstall'), recheck: task('recheck'),
      listModels: record('listModels', async () => ok(['model-a', 'model-b'])),
      setModel: record('setModel', async () => ok({ accepted: true })),
      launch: (input) => {
        if (world.cannotLaunch) throw new Error('unavailable')
        return record('launch')(input)
      },
      setSource: (input) => {
        world.calls.push(['setSource', input])
        return world.changeSource?.() ?? Promise.resolve(ok({ accepted: true }))
      },
      saveOwnKey: ({ toolId }) => new Promise((resolve) => {
        world.notSaved = (customerMessage = '未能保存，请重新填写。') => resolve({ ok: false, error: { code: 'CREDENTIAL_NOT_SAVED', customerMessage, retryable: true } })
        world.busySaving = () => resolve({ ok: false, error: { code: 'ACCOUNT_SWITCHED', customerMessage: '账号已更换。', retryable: true } })
        world.saved = (restartHint) => {
          ownKeySources.add(toolId)
          agentEvents.emit({ type: 'snapshot-changed', sessionRevision: 1, snapshot: agentsSnapshot() })
          resolve(ok({ accepted: true, restartHint }))
        }
      }),
      cancelInstall: record('agents.cancelInstall', async ({ toolId }) => {
        await world.showAgent(toolId, { kind: 'not-installed' })
        return ok({ accepted: true })
      }),
    }),
    settings: service({ subscribe: quiet }), updates: service({ subscribe: quiet }),
  }
  if (payments) domains.payments = service({ subscribe: quiet, getCurrent: async () => ok(null) })
  if (diagnostics) domains.diagnostics = service({
    subscribe: quiet,
    getSupportContact: async () => ok({ accountLines: [] }),
    getServiceStatus: async () => ok({ maintenance: false }),
    getCheckState: async () => ok({ revision: 1, run: { status: 'idle' }, issues: [], fixed: [], optional: [], healthy: [] }),
  })
  window.xingmangUi = {
    window: service({
      subscribe: quiet, openLink: record('openLink'), getState: async () => ok({ platform, maximized: false, theme: 'light', themeChoice: 'auto' }),
      reportReady: async (activity) => { world.activity.push(activity); return ok({ recorded: true }) },
    }),
    account: service({ getSession: async () => ok(session), subscribe: accountEvents.subscribe }),
    billing: service({
      subscribe: billingEvents.subscribe,
      ...(payments && {
        getCapabilities: async () => ok({ siteId: 'xm', supportsTopup: true }),
        getBalance: async () => ok({ displayAmount: 0, quota: 0, quotaPerUnit: 100, siteId: 'xm' }),
        topup: {
          getTopupInfo: async () => ok({ onlineTopupEnabled: true, paymentMethods: [{ type: 'alipay', displayName: '支付宝', provider: 'epay', minTopup: 1 }], minTopup: 1, amountOptions: [10], discounts: {} }),
          quoteTopupAmount: async ({ amount }) => ok({ amount, payableAmount: amount }),
          listTopupOrders: async () => ok({ orders: [], total: 0 }),
        },
      }),
    }), recovery: service({}),
    chat: service({ subscribe: chatEvents.subscribe, listProviders: async () => { world.catalogReads += 1; return ok(await catalog()) }, setDefaultProvider: record('setDefaultProvider'),
      // 跟主程序一样：从没选过型号时给空的，页面自己定下在售的默认那一款。
      getDefaults: async ({ providerId }) => ok({ providerId, modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null, missingNotices: [], attachmentWarnings: [], updatedAt: '' }),
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }),
      listConversations: async () => ok({ items: [await existing()], nextCursor: null, hasMore: false }), getConversation: async () => ok(await existing()),
      createConversation: record('create'), sendMessage: record('send'),
      listProjects: async () => ok({ items: [], nextCursor: null, hasMore: false }) }),
    domains: {
      list: async () => ok({ ready: Object.keys(domains), failed: [] }),
      // 和正式的 preload 一样，每次登录只把自己这轮的结果交给页面。
      forSession: (revision) => ({
        ...domains,
        agents: service({ ...domains.agents, subscribe: (listener) => agentEvents.subscribe((event) => {
          if (event.sessionRevision === revision) listener(event)
        }) }),
      }),
    },
  }
}

export default function register({ check, open, visit }) {
  /** 用正式入口另开一页，用完关掉。设了 XINGMANG_SHOT_DIR 时顺手截一张，给人看改前改后。 */
  async function withHost(shared, run, platform = 'windows', payments = false, diagnostics = false) {
    await open('首页')
    const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
    try {
      const origin = new URL(shared.url()).origin
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installFakeHost, { platform, payments, diagnostics })
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
      await run(page)
    } finally {
      await page.close()
    }
  }

  async function shoot(page, name) {
    if (!process.env.XINGMANG_SHOT_DIR) return
    // 弹窗和侧栏有动画，等它停下来再截。
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${process.env.XINGMANG_SHOT_DIR}/${name}.png` })
  }

  const calls = (page) => page.evaluate(() => window.world.calls)
  const nextPaint = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

  async function goHome(page) {
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
  }

  async function endLogin(page, change) {
    await page.evaluate((fn) => window.world[fn](), change)
    if (change === 'switchAccount') await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
    else await page.getByText('登录已过期', { exact: true }).first().waitFor({ timeout: 3000 })
  }

  async function startTask(page, task) {
    await page.evaluate((task) => {
      window.world.deferAgentTask()
      if (task === 'recheck') return window.world.showAgent('codex', { kind: 'unknown' })
      if (task !== 'install') return window.world.showAgent('codex', { kind: 'installed', version: '1.0', updateVersion: '2.0' })
    }, task)
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'Codex', exact: true })
    if (task === 'uninstall') {
      await card.getByRole('button', { name: '管理 Codex' }).click()
      const details = page.getByRole('dialog', { name: 'Codex', exact: true })
      await details.getByRole('button', { name: '卸载', exact: true }).click()
      await details.getByRole('group', { name: '卸载 Codex' }).getByRole('button', { name: '只卸载这一份', exact: true }).click()
      await page.keyboard.press('Escape')
    } else {
      const labels = { install: '安装', update: '更新', recheck: '重新检测' }
      await card.getByRole('button', { name: labels[task], exact: true }).click()
    }
    assert.equal((await calls(page)).at(-1)[0], `agents.${task}`)
  }

  for (const [task, change, late] of [
    ['install', 'switchAccount', 'refuseTask'], ['update', 'expire', 'rejectTask'],
    ['uninstall', 'switchAccount', 'rejectTask'], ['recheck', 'expire', 'refuseTask'],
  ]) {
    check(`a late ${task} failure stays with the original login upon ${change}`, (shared) => withHost(shared, async (page) => {
      const before = await page.evaluate(() => window.world.accountListeners())
      await startTask(page, task)
      await goHome(page)
      await endLogin(page, change)
      assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
      await page.evaluate((finish) => window.world[finish](), late)
      await nextPaint(page)
      assert.equal(await page.locator('.xm-toast').count(), 0)
    }))
  }

  check('a missing login reply does not flash a stale agent error before the reset event', (shared) => withHost(shared, async (page) => {
    await startTask(page, 'recheck')
    await page.evaluate(() => window.world.sessionMissing())
    await nextPaint(page)
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await endLogin(page, 'expire')
  }))

  check('an install refusal follows the customer home and expires with the login', (shared) => withHost(shared, async (page) => {
    await startTask(page, 'install')
    await goHome(page)
    await page.evaluate(() => window.world.refuseTask())
    await page.getByText('工具正在忙，请稍后再试。', { exact: true }).waitFor({ timeout: 3000 })
    await endLogin(page, 'expire')
    assert.equal(await page.locator('.xm-toast').count(), 0)
  }))

  /** 到了这个工具自己的一栏，正在新建对话。 */
  async function startsWith(page, provider) {
    await page.locator('.xm-page-header h1', { hasText: '新建对话' }).waitFor({ timeout: 3000 })
    assert.equal(await page.locator('.tool-switcher').textContent(), provider)
  }

  /** 侧栏收放有动画，等它停下来再量。 */
  async function resize(page, size) {
    await page.setViewportSize(size)
    await page.waitForTimeout(400)
  }

  /** 字被切掉、伸出卡片的都算没放下。 */
  const findCut = (locator) => locator.evaluate((box) => {
    const edge = box.getBoundingClientRect()
    return [...box.querySelectorAll('*')].filter((node) => {
      const { left, right, width } = node.getBoundingClientRect()
      return width > 0 && (left < edge.left - 1 || right > edge.right + 1 || (node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX === 'hidden'))
    }).map((node) => node.outerHTML.slice(0, 90))
  })

  check('WorkBuddy setup can be cancelled or rechecked without a failed installation or retry', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => window.world.addDesktop('workbuddy'))
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'WorkBuddy', exact: true })
    const install = card.getByRole('button', { name: '安装', exact: true })
    const dialog = page.getByRole('dialog', { name: 'WorkBuddy', exact: true })
    await install.click()
    await dialog.getByText('请自行安装 WorkBuddy').waitFor({ timeout: 3000 })
    assert.deepEqual(await findCut(dialog.locator('.agents-dialog-foot')), [])
    await shoot(page, 'workbuddy-manual-install')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await install.click()
    await dialog.getByRole('button', { name: '重新检测' }).click()
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await install.waitFor()
    assert.doesNotMatch(await card.innerText(), /安装未完成|重试/)
    await page.getByRole('button', { name: '全部安装', exact: true }).click()
    const sent = (await calls(page)).filter(([name]) => name.startsWith('agents.'))
    assert.deepEqual(sent.map(([name]) => name), ['agents.recheck', 'agents.install'])
    assert.deepEqual(sent[1][1].toolIds, ['codex', 'claude'])
    await page.evaluate(() => window.world.showAgent('workbuddy', { kind: 'installed', version: '1.0.0', updateVersion: null }))
    await card.getByRole('button', { name: '打开', exact: true }).click()
    assert.deepEqual((await calls(page)).slice(-1), [['launch', { toolId: 'workbuddy' }]])
  }))

  check('desktop names fit the installed cards and agent searches distinguish the two editions', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => {
      const names = ['codex-desktop', 'claude-desktop', 'antigravity-desktop', 'workbuddy']
      for (const name of names) window.world.addDesktop(name)
      return Promise.all(names.map((id) => window.world.showAgent(id, { kind: 'installed', version: '1.0.0', updateVersion: null })))
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const grid = page.locator('.agents-grid.desktop')
    await grid.getByRole('article', { name: 'Claude 桌面端' }).waitFor()
    for (const width of [1440, 1200, 960]) {
      await resize(page, { width, height: 760 })
      assert.equal(await grid.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true, `${width} 宽时桌面应用超出边界`)
      assert.deepEqual(await findCut(grid), [])
    }
    for (const [query, id] of [['Codex CLI', 'codex'], ['Claude 桌面端', 'claude-desktop'], ['Claude Desktop', 'claude-desktop']]) {
      await page.getByRole('textbox', { name: '搜索 AI 工具' }).fill(query)
      assert.deepEqual(await page.locator('article[data-tool]').evaluateAll((cards) => cards.map((card) => card.dataset.tool)), [id])
    }
  }))

  check('desktop and Antigravity cards cancel downloads but not the system installer', (shared) => withHost(shared, async (page) => {
    const sizes = [{ width: 1440, height: 900 }, { width: 1200, height: 760 }, { width: 960, height: 560 }]
    const ids = ['codex-desktop', 'claude-desktop', 'antigravity-desktop', 'antigravity']
    await page.evaluate((tools) => {
      for (const id of tools) window.world.addDesktop(id)
      return Promise.all(tools.map((id) => window.world.showAgent(id, {
        kind: 'running', task: 'install', step: id === 'claude-desktop' ? 'official-download' : 'download', percent: 25, cancellable: true,
      })))
    }, ids)
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    // 最宽的窗口会排成四列，单张卡反而最窄。下载和交给系统后的两种文案都要放得下。
    async function checkCards(installing) {
      for (const size of sizes) {
        await resize(page, size)
        for (const id of ids) {
          const card = page.locator(`article[data-tool="${id}"]`)
          const download = id === 'claude-desktop' ? '正在从官网下载 25%' : '正在下载 25%'
          await card.getByText(installing ? '正在安装，请稍等' : download, { exact: true }).waitFor()
          assert.deepEqual(await findCut(card), [], `${size.width} 宽时 ${id} 放不下`)
        }
      }
    }
    await checkCards(false)
    for (const id of ids) {
      const card = page.locator(`article[data-tool="${id}"]`)
      const cancel = card.getByRole('button', { name: /^取消安装 / })
      await cancel.click()
      await card.getByRole('button', { name: '安装', exact: true }).waitFor()
      assert.doesNotMatch(await card.innerText(), /安装未完成|重试/)
      await page.evaluate((tool) => window.world.showAgent(tool, { kind: 'running', task: 'install', step: 'install', percent: null, cancellable: false }), id)
      await card.getByText('正在安装，请稍等').waitFor({ timeout: 3000 })
      assert.equal(await cancel.count(), 0)
    }
    await checkCards(true)
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'agents.cancelInstall').map(([, args]) => args.toolId), ids)
    await shoot(page, 'desktop-install-handoff')
    await page.evaluate(() => window.world.showAgent('antigravity', { kind: 'not-installed' }))
    await page.getByRole('button', { name: '管理 Antigravity', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Antigravity', exact: true })
    await page.evaluate(() => window.world.showAgent('antigravity', { kind: 'running', task: 'install', step: 'install', percent: null, cancellable: false }))
    await dialog.locator('.agents-installing-title').getByText('正在安装，请稍等').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '取消安装' }).count(), 0)
  }))

  check('picking a tool that is not installed says so and offers to install it right there', (shared) => withHost(shared, async (page) => {
    await page.getByRole('textbox').first().fill('帮我整理订单')
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).click()
    const row = page.getByRole('menuitemradio', { name: /Codex/ })
    await row.waitFor()
    await shoot(page, '1-点未安装的Codex-菜单')
    await row.click({ force: true })
    await shoot(page, '1-点未安装的Codex-点完')
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor({ timeout: 3000 })
    await page.getByText('本机尚未安装 Codex').waitFor()
    await shoot(page, '3-只剩一句')
    assert.equal(await page.getByText('Codex 未安装', { exact: true }).count(), 0)
    assert.equal(await page.getByRole('textbox').first().inputValue(), '帮我整理订单')
    // 只是看了一眼，没点安装：不记成默认，下次打开也就不会自己去装。
    assert.deepEqual(await calls(page), [])
    await page.getByRole('button', { name: '安装', exact: true }).click()
    await page.getByText('正在安装 Codex').waitFor()
    assert.deepEqual(await calls(page), [['install', { providerId: 'codex' }]])
  }))

  check('sending works again on the home page once the list lost in an outage has been read again', (shared) => withHost(shared, async (page) => {
    const box = page.getByRole('textbox').first()
    const send = page.getByRole('button', { name: '开始', exact: true })
    await box.fill('帮我整理订单')
    await page.evaluate(() => window.world.readListAgain(false))
    const failure = page.getByText(/DeepSeek 模型读取失败.*未连接网络/)
    await failure.waitFor()
    assert.equal(await page.getByText('DeepSeek 暂无可用模型').count(), 0)
    assert.equal(await send.isDisabled(), true)
    await shoot(page, '5-断网时名单没读到')
    await page.evaluate(() => window.world.readListAgain(true))
    await failure.waitFor({ state: 'detached' })
    assert.equal(await send.isEnabled(), true)
    assert.equal(await box.inputValue(), '帮我整理订单')
    await shoot(page, '5-恢复以后')
  }))

  for (const [id, name] of Object.entries({ dsh: 'DeepSeek', codex: 'Codex', claude: 'Claude Code' })) {
    check(`re-reading models clears only the old connection notice for ${name}`, shared => withHost(shared, async page => {
      const notice = `${name} 暂时无法连接，请稍后重试。`
      await page.evaluate(async ({ id, notice }) => {
        await window.world.finish(id)
        await window.world.readListAgain(false)
        await window.world.showInstall(id, 'idle', { retryable: true, actionHint: 'retry', customerMessage: notice }, notice)
      }, { id, notice })
      await page.getByRole('button', { name: `切换 AI，当前：${name}` }).waitFor()
      const box = page.getByRole('textbox').first()
      await box.fill('保留这句话')
      const reload = page.locator('.composer').getByRole('button', { name: '重新读取', exact: true })
      await reload.waitFor()
      await page.evaluate(() => window.world.reconnect())
      await reload.click()
      await reload.waitFor({ state: 'detached' })
      assert.equal(await page.getByRole('button', { name: '开始', exact: true }).isEnabled(), true)
      assert.equal(await page.getByText(notice, { exact: true }).count(), 0)
      // 同一工具的其他提醒仍然要看得到，不能因为读到了型号就一律过滤。
      const fallback = `所选工具暂时无法使用，已改用 ${name}。`
      await page.evaluate(({ id, fallback }) => window.world.showInstall(id, 'ready', {}, fallback), { id, fallback })
      await page.getByText(fallback, { exact: true }).waitFor()
      assert.equal(await box.inputValue(), '保留这句话')
      assert.deepEqual(await calls(page), [])
    }))
  }

  check('an unreachable default tool only re-reads models and never queues the draft', (shared) => withHost(shared, async (page) => {
    const box = page.getByRole('textbox').first()
    const send = page.getByRole('button', { name: '开始', exact: true })
    await box.fill('保留这句话')
    await page.evaluate(() => window.world.showInstall('dsh', 'idle', { retryable: true }))
    await page.evaluate(() => window.world.readListAgain(false))
    await page.getByText(/DeepSeek 模型读取失败.*未连接网络/).waitFor()
    assert.equal(await send.isDisabled(), true)
    await box.press('Enter')
    const reload = page.locator('.composer').getByRole('button', { name: '重新读取', exact: true })
    await reload.click()
    await reload.waitFor()
    assert.equal(await send.isDisabled(), true)
    assert.equal(await page.getByText(/DeepSeek 模型读取失败.*未连接网络/).count(), 1)
    const reads = await page.evaluate(() => { window.world.reconnect(); return window.world.catalogReads })
    await reload.click()
    await reload.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.world.catalogReads), reads + 1)
    // 首页不能发送时，回车照常换行。重读不能删掉客户刚输入的换行。
    assert.equal(await box.inputValue(), '保留这句话\n')
    assert.equal(await send.isEnabled(), true)
    assert.equal(await page.getByText('DeepSeek 暂时无法连接').count(), 0)
    assert.deepEqual(await calls(page), [])
  }))

  check('an open conversation can re-read its models without sending the next message', (shared) => withHost(shared, async (page) => {
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
    await page.getByRole('button', { name: '整理订单', exact: true }).click()
    const composer = page.locator('.conversation-composer')
    const box = composer.locator('textarea')
    const send = composer.getByRole('button', { name: '发送', exact: true })
    await box.fill('下一句')
    await page.evaluate(() => window.world.readListAgain(false))
    await composer.getByText(/DeepSeek 模型读取失败.*未连接网络/).waitFor()
    assert.equal(await send.isDisabled(), true)
    await box.press('Enter')
    const reads = await page.evaluate(() => { window.world.reconnect(); return window.world.catalogReads })
    const reload = composer.getByRole('button', { name: '重新读取', exact: true })
    await reload.click()
    await reload.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.world.catalogReads), reads + 1)
    assert.equal(await box.inputValue(), '下一句')
    assert.equal(await send.isEnabled(), true)
    assert.deepEqual(await calls(page), [])
  }))

  check('the permission notice says why it is needed and what happens otherwise, and fits every window size', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => { window.world.missing('dsh'); return window.world.showInstall('dsh', 'waiting-elevation') })
    const bar = page.locator('.first-run-bar')
    for (const size of [{ width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await resize(page, size)
      await bar.waitFor()
      await shoot(page, `2-授权那一条-${size.width}`)
      const text = await bar.innerText()
      assert.match(text, /安装 DeepSeek 需要 Windows 授权/)
      assert.match(text, /至少 1 GB 可用空间/)
      assert.match(text, /先装好运行环境/)
      assert.match(text, /不安装时，仍可使用其他已安装的 AI/)
      const cut = await bar.evaluate((element) => [element, ...element.querySelectorAll('*')].filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflow === 'hidden').length)
      assert.equal(cut, 0, `${size.width} 宽时字被截断`)
    }
    // 「AI 智能体」那张卡说的是同一件事，也从那里接着装。
    await page.evaluate(() => {
      window.world.addDesktop()
      return Promise.all(['deepseek', 'codex-desktop'].map((id) => window.world.showAgent(id, { kind: 'not-installed', needsAuthorization: true })))
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    // 收起侧栏按钮的悬停提示，窄窗截图才能看全第一张卡。
    await page.mouse.move(4, 4)
    for (const size of [{ width: 1440, height: 900 }, { width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await resize(page, size)
      for (const name of ['DeepSeek', 'Codex 桌面端']) {
        const card = page.getByRole('article', { name, exact: true })
        await card.getByText('需要 Windows 授权').waitFor({ timeout: 3000 })
        await card.getByRole('button', { name: '继续安装' }).waitFor()
        assert.equal((await card.innerText()).includes('至少 1 GB 可用空间'), name === 'DeepSeek')
        assert.deepEqual(await findCut(card), [], `${size.width} 宽时 ${name} 放不下`)
      }
      await shoot(page, `2-等授权-智能体-${size.width}`)
    }
    const deepSeek = page.getByRole('article', { name: 'DeepSeek', exact: true })
    await deepSeek.getByRole('button', { name: '需要 Windows 授权' }).click()
    const dialog = page.getByRole('dialog', { name: 'DeepSeek' })
    await dialog.getByRole('button', { name: '继续安装' }).waitFor()
    assert.match(await dialog.innerText(), /至少 1 GB 可用空间/)
    assert.deepEqual(await findCut(dialog.locator('.agents-dialog-body')), [])
    await shoot(page, '2-等待授权-管理-960')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.evaluate(() => window.world.showAgent('deepseek', { kind: 'checking' }))
    await page.getByRole('article', { name: 'DeepSeek', exact: true }).getByText('正在检测').waitFor()
    await page.getByRole('button', { name: '首页' }).first().click()
    // 在「AI 智能体」装好以后，这一条跟着收掉。
    await page.evaluate(() => window.world.finish('dsh'))
    await page.getByText('需要 Windows 授权').waitFor({ state: 'detached' })
  }))

  check('an installed tool says what to do next, and starting DeepSeek opens a new conversation with it', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => { window.world.missing('dsh') })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'DeepSeek', exact: true })
    await card.getByRole('button', { name: '安装', exact: true }).waitFor()
    assert.match(await card.innerText(), /至少 1 GB 可用空间/)
    await page.evaluate(() => window.world.showAgent('deepseek', { kind: 'running', task: 'install', step: 'install', percent: null, cancellable: true }))
    await card.getByRole('progressbar').waitFor()
    await page.evaluate(() => window.world.finish('dsh', 'DeepSeek 已装好，可以开始对话'))
    await page.getByText('DeepSeek 已装好，可以在星芒里用，也可以打开原版', { exact: true }).waitFor({ timeout: 3000 })
    await shoot(page, '6-装好以后')
    await card.getByRole('button', { name: '管理 DeepSeek' }).click()
    const dialog = page.getByRole('dialog', { name: 'DeepSeek' })
    await dialog.getByText(/优先打开桌面端.*终端.*原版使用自己的账号设置/).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /1 GB/)
    assert.equal(await dialog.getByRole('button', { name: '打开原版', exact: true }).count(), 1)
    assert.equal(await dialog.getByRole('button', { name: '在终端中打开', exact: true }).count(), 0)
    await page.keyboard.press('Escape')
    await card.getByRole('button', { name: '在星芒里用' }).click({ timeout: 3000 })
    await startsWith(page, 'DeepSeek')
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'launch'), [])
  }))

  check('DeepSeek uses the terminal with an older snapshot and prefers the desktop app once detected', (shared) => withHost(shared, async (page) => {
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const cli = page.getByRole('article', { name: 'DeepSeek', exact: true })
    const desktop = page.getByRole('article', { name: 'DeepSeek 桌面端', exact: true })
    const original = cli.getByRole('button', { name: '打开原版', exact: true })
    await cli.getByText('版本 1.0.0', { exact: true }).waitFor()
    assert.equal(await desktop.count(), 0)
    assert.match(await original.getAttribute('title'), /原版使用自己的账号设置/)
    await original.click()
    assert.deepEqual(await calls(page), [['launch', { toolId: 'deepseek' }]])
    await page.evaluate(() => {
      window.world.cancelOpen('deepseek')
      window.world.addDesktop('deepseek-desktop')
      return window.world.showAgent('deepseek-desktop', { kind: 'installed', version: '2.7.1', updateVersion: null })
    })
    await desktop.getByText('版本 2.7.1', { exact: true }).waitFor()
    await original.click()
    assert.deepEqual((await calls(page)).slice(1), [['launch', { toolId: 'deepseek-desktop' }]])
    await page.evaluate(() => window.world.cancelOpen('deepseek-desktop'))
    await cli.getByRole('button', { name: '在星芒里用' }).click()
    await startsWith(page, 'DeepSeek')
    assert.equal((await calls(page)).filter(([name]) => name === 'launch').length, 2)
  }))

  check('DeepSeek desktop installs only on request, cancels and retries without configuring an account', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => {
      window.world.missing('dsh')
      window.world.addDesktop('deepseek-desktop')
      return window.world.showAgent('deepseek-desktop', { kind: 'unknown' })
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'DeepSeek 桌面端', exact: true })
    const dialog = page.getByRole('dialog', { name: 'DeepSeek 桌面端', exact: true })
    const install = card.getByRole('button', { name: '安装', exact: true })
    const individual = ['agents.install', { toolIds: ['deepseek-desktop'] }]
    await card.getByRole('button', { name: '重新检测', exact: true }).click()
    assert.equal(await install.count(), 0)
    await page.evaluate(() => window.world.showAgent('deepseek-desktop', { kind: 'not-installed' }))
    await card.getByText('DeepSeek 目前提供的是候选版', { exact: true }).waitFor()
    assert.equal(await card.getByRole('link').count(), 0)
    assert.deepEqual(await findCut(card), [])
    await page.getByRole('button', { name: '全部安装', exact: true }).click()
    const sent = await calls(page)
    assert.deepEqual(sent.map(([name]) => name), ['agents.recheck', 'agents.install'])
    assert.deepEqual(sent[1][1].toolIds, ['deepseek', 'codex', 'claude'])
    await install.click()
    assert.deepEqual((await calls(page)).slice(2), [individual])
    await page.evaluate(() => window.world.showAgent('deepseek-desktop', { kind: 'running', task: 'install', step: 'download', percent: 37, cancellable: true }))
    await card.getByText('正在下载 37%', { exact: true }).waitFor()
    assert.equal(await card.getByRole('progressbar').getAttribute('aria-valuenow'), '37')
    await card.getByRole('button', { name: '取消安装 DeepSeek 桌面端', exact: true }).click()
    await install.click()
    await page.evaluate(() => window.world.showAgent('deepseek-desktop', { kind: 'failed', task: 'install', reason: 'network', shortLabel: '安装未完成', title: '安装未完成', detail: '' }))
    await card.getByRole('button', { name: '重试', exact: true }).waitFor()
    await card.getByRole('button', { name: '网络连接中断', exact: true }).click()
    await dialog.getByText('DeepSeek 目前提供的是候选版', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('link').count(), 0)
    await dialog.getByRole('button', { name: '重试', exact: true }).click()
    assert.deepEqual((await calls(page)).slice(2), [individual, ['agents.cancelInstall', { toolId: 'deepseek-desktop' }], individual, individual])
    await page.evaluate(() => window.world.showAgent('deepseek-desktop', { kind: 'running', task: 'install', step: 'install', percent: null, cancellable: false }))
    await dialog.getByRole('progressbar').waitFor()
    assert.doesNotMatch(await dialog.innerText(), /取消安装|API Key|账号来源/)
    await page.evaluate(() => window.world.showAgent('deepseek-desktop', { kind: 'installed', version: '2.7.1', updateVersion: null }))
    await dialog.getByText('版本 2.7.1', { exact: true }).waitFor()
    // 老快照可打开，但没有声明允许卸载。
    assert.doesNotMatch(await dialog.innerText(), /API Key|账号来源|重新安装|更新|卸载|在星芒里用/)
    await page.keyboard.press('Escape')
    await card.getByText('版本 2.7.1', { exact: true }).waitFor()
    assert.doesNotMatch(await card.innerText(), /候选版/)
  }))

  check('DeepSeek desktop opens the original app and asks before uninstalling only the program', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => {
      window.world.addDesktop('deepseek-desktop')
      window.world.canUninstallDesktop = true
      return window.world.showAgent('deepseek-desktop', { kind: 'installed', version: '2.7.1', updateVersion: null })
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'DeepSeek 桌面端', exact: true })
    const dialog = page.getByRole('dialog', { name: 'DeepSeek 桌面端', exact: true })
    const launch = ['launch', { toolId: 'deepseek-desktop' }]
    await card.getByRole('button', { name: '打开原版', exact: true }).click()
    assert.deepEqual(await calls(page), [launch])
    await page.evaluate(() => window.world.cancelOpen('deepseek-desktop'))
    await card.getByRole('button', { name: '管理 DeepSeek 桌面端', exact: true }).click()
    await dialog.getByText(/原版使用自己的账号设置.*不会代填/).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /API Key|账号来源|重新安装|更新|在星芒里用/)
    const uninstall = dialog.getByRole('button', { name: '卸载', exact: true })
    const confirm = dialog.getByRole('group', { name: '卸载 DeepSeek 桌面端' })
    await uninstall.click()
    await confirm.getByText('只卸载程序，保留设置和历史对话。', { exact: true }).waitFor()
    await confirm.getByRole('button', { name: '取消' }).click()
    await confirm.waitFor({ state: 'detached' })
    assert.deepEqual(await calls(page), [launch])
    await uninstall.click()
    await confirm.getByRole('button', { name: '卸载', exact: true }).click()
    assert.deepEqual(await calls(page), [launch, ['agents.uninstall', { toolId: 'deepseek-desktop' }]])
    const spoken = dialog.getByRole('status')
    for (const [kind, words] of [['waiting', '等待卸载'], ['running', '正在卸载']]) {
      await page.evaluate((next) => window.world.showAgent('deepseek-desktop', { kind: next, task: 'uninstall', step: 'install', percent: null, cancellable: false }), kind)
      await dialog.locator('.agents-installing-title').getByText(words, { exact: true }).waitFor()
      await dialog.locator('.agents-dialog-head').getByText(words, { exact: true }).waitFor()
      assert.equal(await spoken.innerText(), words)
      assert.equal(await card.locator('.agents-percent').innerText(), words)
    }
    await page.evaluate(() => window.world.showAgent('deepseek-desktop', { kind: 'not-installed' }))
    await dialog.getByText('DeepSeek 目前提供的是候选版', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '安装', exact: true }).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /API Key|账号来源|安装位置|重新安装|更新|卸载/)
  }))

  check('unsupported DeepSeek desktop points to the CLI even when search hides its card', (shared) => withHost(shared, async (page) => {
    await resize(page, { width: 960, height: 560 })
    await page.evaluate(() => {
      window.world.missing('dsh')
      window.world.addDesktop('deepseek-desktop')
      window.world.desktopUnsupported = true
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByLabel('搜索 AI 工具').fill('桌面端')
    const card = page.getByRole('article', { name: 'DeepSeek 桌面端', exact: true })
    await card.getByText('DeepSeek 还没有这种电脑的桌面端', { exact: true }).waitFor()
    assert.deepEqual(await findCut(card), [])
    await card.getByRole('button', { name: '查看命令行版', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'DeepSeek', exact: true })
    await dialog.getByRole('button', { name: '安装', exact: true }).click()
    assert.deepEqual(await calls(page), [['agents.install', { toolIds: ['deepseek'] }]])
  }))

  check('starting DeepSeek from the tools page talks to DeepSeek and leaves the home page on what the customer had chosen', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => window.world.finish('codex'))
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).click()
    await page.getByRole('menuitemradio', { name: /Codex/ }).click()
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor()
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('article', { name: 'DeepSeek', exact: true }).getByRole('button', { name: '在星芒里用' }).click()
    await startsWith(page, 'DeepSeek')
    await page.getByRole('button', { name: '返回 AI 智能体' }).waitFor()
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor({ timeout: 3000 })
  }))

  check('an install the customer asked for and quit during is called unfinished on both pages, and only goes on when asked', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => {
      window.world.addDesktop()
      window.world.showOther('codex', 'idle', { interrupted: true })
      return Promise.all(['codex', 'codex-desktop'].map((id) => window.world.showAgent(id, { kind: 'not-installed', interrupted: true })))
    })
    const bar = page.locator('.first-run-bar')
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).click()
    await page.getByRole('menuitemradio', { name: /Codex/ }).click()
    await bar.waitFor()
    await shoot(page, '4-上次没装完-首页')
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('article', { name: 'Codex', exact: true }).waitFor()
    await shoot(page, '4-上次没装完-智能体-1200')
    await page.getByRole('button', { name: '首页' }).first().click()

    await bar.getByText('Codex 上次没装完').waitFor({ timeout: 3000 })
    await bar.getByRole('button', { name: '继续安装' }).waitFor()
    assert.deepEqual(await calls(page), [])
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    for (const size of [{ width: 1440, height: 900 }, { width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await resize(page, size)
      for (const name of ['Codex', 'Codex 桌面端']) {
        const card = page.getByRole('article', { name, exact: true })
        await card.getByText('上次没装完').waitFor({ timeout: 3000 })
        await card.getByRole('button', { name: '继续安装' }).waitFor()
        assert.deepEqual(await findCut(card), [], `${size.width} 宽时 ${name} 放不下`)
      }
      await shoot(page, `4-上次没装完-智能体-${size.width}`)
    }
    assert.deepEqual(await calls(page), [])
    await page.getByRole('article', { name: 'Codex', exact: true }).getByRole('button', { name: '继续安装' }).click()
    assert.deepEqual(await calls(page), [['agents.install', { toolIds: ['codex'] }]])
  }))

  check('an unsent addition during installation keeps the window busy across pages until cleared', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => {
      window.world.missing('dsh')
      window.world.showFirstMessage('queued-for-install')
      return window.world.showInstall('dsh', 'installing-runtime', { step: 'runtime' })
    })
    const view = page.locator('.composer-notice').getByRole('button', { name: '查看' })
    const input = page.getByPlaceholder('补充要求')
    const activity = () => page.evaluate(() => window.world.activity)
    const idle = { busy: false, work: [] }
    const busy = { busy: true, work: [] }
    await view.click()
    await input.waitFor()
    await page.waitForFunction(() => window.world.activity.length > 0)
    assert.deepEqual(await activity(), [idle])
    await input.fill('加上日期，保留格式')
    await nextPaint(page)
    assert.deepEqual(await activity(), [idle, busy])
    await goHome(page)
    await input.waitFor({ state: 'detached' })
    assert.deepEqual(await activity(), [idle, busy])
    await view.click()
    assert.equal(await input.inputValue(), '加上日期，保留格式')
    assert.deepEqual(await activity(), [idle, busy])
    await input.fill('')
    await nextPaint(page)
    assert.deepEqual(await activity(), [idle, busy, idle])
    assert.deepEqual(await calls(page), [])
  }))

  check('a pending first message stays in place across the in-app top-up and a single install retry', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => {
      window.world.missing('dsh')
      window.world.showFirstMessage('paused-on-install-failed')
      return window.world.showInstall('dsh', 'failed', { actionHint: 'topup', failureKind: 'unknown', customerMessage: '当前账号余额为 $0，充值后即可安装。' })
    })
    await page.locator('.composer-notice').getByRole('button', { name: '查看' }).click({ timeout: 3000 })
    await page.getByText('等我装好再发', { exact: true }).first().waitFor({ timeout: 3000 })
    await page.getByRole('button', { name: '去充值', exact: true }).click({ timeout: 3000 })
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.waitFor({ timeout: 3000 })
    await settings.locator('.recharge-amounts > button').first().waitFor({ timeout: 3000 })
    assert.deepEqual(await calls(page), [])
    await page.evaluate(() => window.world.balance(100))
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'detached', timeout: 3000 })
    await page.getByText('等我装好再发', { exact: true }).first().waitFor({ timeout: 3000 })
    assert.deepEqual(await calls(page), [['install', { providerId: 'dsh' }]])
  }, 'windows', true))

  check('a credit cannot silently remove an installation and retrying after credit still requires consent', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => {
      window.world.updateTarget = { updateRequiresUninstall: true, uninstallExternal: true, uninstallTargetId: 'c'.repeat(64), locationLabel: '用户文件夹\\npm' }
      return window.world.showAgent('claude', { kind: 'failed', task: 'update', installed: true, actionHint: 'topup', title: '', shortLabel: '', detail: '请先充值。' })
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'Claude Code', exact: true })
    const topup = ['openLink', { target: 'account-website' }]
    await card.getByRole('button', { name: '去充值' }).click({ timeout: 3000 })
    await page.evaluate(() => window.world.balance(100))
    const retry = card.getByRole('button', { name: '重试' })
    await retry.waitFor({ timeout: 3000 })
    assert.deepEqual(await calls(page), [topup])
    await page.getByText(/AI 智能体.*确认.*卸载/).first().waitFor({ timeout: 3000 })
    await retry.click()
    const dialog = page.getByRole('dialog', { name: '更新 Claude Code' })
    await dialog.getByRole('button', { name: '取消' }).click()
    await retry.click()
    assert.deepEqual(await calls(page), [topup])
    await dialog.getByRole('checkbox').check()
    await dialog.getByRole('button', { name: '卸载并更新' }).click()
    assert.deepEqual(await calls(page), [topup, ['agents.update', { toolId: 'claude', targetId: 'c'.repeat(64) }]])
    await card.getByRole('button', { name: '去充值' }).waitFor({ timeout: 3000 })
  }))

  check('a credit cannot transfer a blocked replacement to a different installation', (shared) => withHost(shared, async (page) => {
    const failure = { kind: 'failed', task: 'update', installed: true, actionHint: 'topup', title: '', shortLabel: '', detail: '请先充值。' }
    await page.evaluate((status) => {
      window.world.updateTarget = { updateRequiresUninstall: true, uninstallExternal: true, uninstallTargetId: 'a'.repeat(64), locationLabel: '用户文件夹\\npm' }
      return window.world.showAgent('claude', status)
    }, failure)
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'Claude Code', exact: true })
    await card.getByRole('button', { name: '去充值' }).click({ timeout: 3000 })
    await page.evaluate(async (status) => {
      window.world.updateTarget = undefined
      await window.world.showAgent('claude', status)
      window.world.balance(100)
    }, failure)
    const retry = card.getByRole('button', { name: '重试' })
    await retry.waitFor({ timeout: 3000 })
    const topup = ['openLink', { target: 'account-website' }]
    assert.deepEqual(await calls(page), [topup])
    await retry.click()
    await page.waitForFunction(() => window.world.calls.length >= 2, null, { timeout: 3000 })
    assert.deepEqual(await calls(page), [topup, ['agents.update', { toolId: 'claude' }]])
  }))

  for (const pageName of ['home', 'agents']) {
    async function blocked(page, actionHint) {
      if (pageName === 'agents') {
        await page.evaluate((hint) => window.world.showAgent('codex', {
          kind: 'failed', task: 'install', actionHint: hint, title: '', shortLabel: '', detail: '请先处理账号。',
        }), actionHint)
        await page.getByRole('button', { name: 'AI 智能体' }).first().click()
        return page.getByRole('article', { name: 'Codex', exact: true })
      }
      await page.evaluate((hint) => {
        window.world.missing('dsh')
        return window.world.showInstall('dsh', 'failed', { failureKind: 'unknown', actionHint: hint, customerMessage: '请先处理账号。' })
      }, actionHint)
      return page.locator('.first-run-bar')
    }

    check(`an account block on ${pageName} opens login without retrying or dropping the home draft`, (shared) => withHost(shared, async (page) => {
      const draft = page.getByRole('textbox').first()
      await draft.fill('还没写完')
      const card = await blocked(page, 'sign-in')
      await card.getByText('请先登录', { exact: true }).first().waitFor({ timeout: 3000 })
      await card.getByRole('button', { name: '去登录' }).click({ timeout: 3000 })
      await page.getByRole('button', { name: '返回 客户 7' }).click({ timeout: 3000 })
      assert.deepEqual(await calls(page), [])
      if (pageName === 'home') assert.equal(await draft.inputValue(), '还没写完')
    }))

    check(`a top-up on ${pageName} resumes only that install once on a matching credit`, (shared) => withHost(shared, async (page) => {
      const draft = page.getByRole('textbox').first()
      await draft.fill('留着的草稿')
      const card = await blocked(page, 'topup')
      await card.getByText('余额不足', { exact: true }).first().waitFor({ timeout: 3000 })
      assert.equal(await card.getByRole('button', { name: '重试' }).count(), 0)
      await card.getByRole('button', { name: '去充值' }).click({ timeout: 3000 })
      // 没开通软件内充值时，宿主的备用入口也只能打开假官网。
      await page.evaluate(() => {
        window.world.balance(0)
        window.world.balance(1, 2)
        window.world.balance(1, 1, 'api')
      })
      const topup = ['openLink', { target: 'account-website' }]
      assert.deepEqual(await calls(page), [topup])
      await page.evaluate(() => { window.world.balance(100); window.world.balance(200) })
      await page.waitForFunction(() => window.world.calls.length >= 2, null, { timeout: 3000 })
      const retry = pageName === 'home' ? ['install', { providerId: 'dsh' }] : ['agents.install', { toolIds: ['codex'] }]
      assert.deepEqual(await calls(page), [topup, retry])
      if (pageName === 'home') assert.equal(await draft.inputValue(), '留着的草稿')
    }))

    check(`a credit from elsewhere lets the ${pageName} card retry in place and offers a top-up again only if refused`, (shared) => withHost(shared, async (page) => {
      const draft = page.getByRole('textbox').first()
      await draft.fill('留着的草稿')
      const card = await blocked(page, 'topup')
      await card.getByText('余额不足', { exact: true }).first().waitFor({ timeout: 3000 })
      // 从左下角或别处充的：没点过这张卡片，不替客户开装，只把旧说法换掉。
      await page.evaluate(() => window.world.balance(100))
      await card.getByText('余额已更新', { exact: true }).first().waitFor({ timeout: 3000 })
      assert.equal(await card.getByText('余额不足', { exact: true }).count(), 0)
      assert.deepEqual(await calls(page), [])
      await card.getByRole('button', { name: '重试' }).click({ timeout: 3000 })
      await page.waitForFunction(() => window.world.calls.length >= 1, null, { timeout: 3000 })
      const retry = pageName === 'home' ? ['install', { providerId: 'dsh' }] : ['agents.install', { toolIds: ['codex'] }]
      assert.deepEqual(await calls(page), [retry])
      // 还是被余额拦下：不能一直说余额已更新，得能再去充值。
      await blocked(page, 'topup')
      await card.getByText('余额不足', { exact: true }).first().waitFor({ timeout: 3000 })
      await card.getByRole('button', { name: '去充值' }).waitFor({ timeout: 3000 })
      assert.deepEqual(await calls(page), [retry])
      await page.evaluate(() => window.world.balance(300))
      await card.getByText('余额已更新', { exact: true }).first().waitFor({ timeout: 3000 })
      if (pageName === 'home') assert.equal(await draft.inputValue(), '留着的草稿')
    }))

    check(`a top-up on ${pageName} cannot revive a cancelled install or follow a changed login`, (shared) => withHost(shared, async (page) => {
      const card = await blocked(page, 'topup')
      await card.getByRole('button', { name: '去充值' }).click({ timeout: 3000 })
      await page.evaluate(async (name) => {
        if (name === 'home') await window.world.showInstall('dsh', 'idle')
        else await window.world.showAgent('codex', { kind: 'not-installed' })
        window.world.balance(100)
        // 又花完了，再点安装还是被余额拦下。
        window.world.balance(0)
      }, pageName)
      const again = pageName === 'home' ? await blocked(page, 'topup') : card
      if (pageName === 'agents') await page.evaluate(() => window.world.showAgent('codex', {
        kind: 'failed', task: 'install', actionHint: 'topup', title: '', shortLabel: '', detail: '请充值。',
      }))
      await again.getByRole('button', { name: '去充值' }).click({ timeout: 3000 })
      await page.evaluate(() => window.world.switchAccount())
      await page.getByText('客户 8', { exact: true }).first().waitFor({ timeout: 3000 })
      await page.evaluate(() => { window.world.balance(100, 1); window.world.balance(100, 2) })
      assert.deepEqual(await calls(page), Array(2).fill(['openLink', { target: 'account-website' }]))
    }))
  }

  check('a timeout from home still offers a direct retry when the customer goes back to Codex', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => window.world.showOther('codex', 'failed', { failureKind: 'network', networkTimeout: true, retryable: true }))
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).click()
    await page.getByRole('menuitemradio', { name: /Codex/ }).click()
    const bar = page.locator('.first-run-bar')
    await bar.getByText('网络连接超时', { exact: true }).waitFor({ timeout: 3000 })
    await bar.getByRole('button', { name: '重试', exact: true }).click()
    assert.deepEqual(await calls(page), [['install', { providerId: 'codex' }]])
  }))

  for (const failureKind of ['unknown', 'integrity-or-trust']) {
    check(`home retries the selected tool once without losing the draft after a shared ${failureKind} failure`, (shared) => withHost(shared, async (page) => {
      const box = page.getByRole('textbox').first()
      await box.fill('帮我整理订单')
      await page.evaluate((kind) => window.world.showOther('codex', 'failed', { failureKind: kind, retryable: true, retryPage: 'agents' }), failureKind)
      await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).click()
      await page.getByRole('menuitemradio', { name: /Codex/ }).click()
      const bar = page.locator('.first-run-bar')
      await bar.getByText(failureKind === 'unknown' ? '安装未完成' : '安装文件不完整').waitFor({ timeout: 3000 })
      assert.deepEqual(await calls(page), [])
      assert.equal(await bar.getByRole('button', { name: '去安装' }).count(), 0)
      await bar.getByRole('button', { name: '重试', exact: true }).click()
      await bar.getByText('正在安装 Codex').waitFor({ timeout: 3000 })
      assert.deepEqual(await calls(page), [['install', { providerId: 'codex' }]])
      assert.equal(await box.inputValue(), '帮我整理订单')
    }))
  }

  for (const from of ['home', 'agents']) {
    check(`download help on ${from} opens diagnosis without restarting installation`, (shared) => withHost(shared, async (page) => {
      await page.setViewportSize({ width: 960, height: 560 })
      const home = from === 'home'
      if (!home) await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      const help = home ? page.locator('.first-run-bar') : page.getByRole('dialog', { name: 'DeepSeek' })
      for (const [issue, reason, title] of [
        ['proxy-auth', 'network', '代理需要认证'],
        ['network-login', 'network', '可能需要上网认证'],
        ['content-mismatch', 'integrity-or-trust', '下载内容不符'],
      ]) {
        await page.evaluate(({ home, issue, reason }) => {
          if (home) {
            window.world.missing('dsh')
            window.world.showInstall('dsh', 'failed', { failureKind: reason, retryable: true, downloadIssue: issue })
          } else {
            return window.world.showAgent('deepseek', { kind: 'failed', task: 'install', reason, downloadIssue: issue, shortLabel: '', title: '', detail: '' })
          }
        }, { home, issue, reason })
        if (!home) await page.getByRole('article', { name: 'DeepSeek', exact: true }).getByText(title).click()
        await help.getByText(title, { exact: true }).waitFor()
        await help.getByRole('button', { name: '查看步骤' }).click()
        assert.equal(await help.locator('.install-download-steps [role="listitem"]').count(), 3)
        assert.equal(await help.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
        if (issue !== 'content-mismatch') {
          await help.getByRole('button', { name: '收起步骤' }).click()
          if (!home) await page.keyboard.press('Escape')
        }
      }
      await help.getByRole('button', { name: '检测网络' }).click()
      await page.locator('.diagnosis-page').waitFor()
      assert.deepEqual(await calls(page), [])
    }, 'windows', false, true))
  }

  check('an install that broke off with the network is unfinished on the home page as well, which leads to its card', (shared) => withHost(shared, async (page) => {
    const bar = page.locator('.first-run-bar')
    await page.evaluate(async () => {
      await window.world.readListAgain(false)
      window.world.showOther('codex', 'failed', { failureKind: 'network', retryable: true, retryPage: 'agents' })
      await window.world.showAgent('codex', { kind: 'failed', task: 'install', reason: 'network', shortLabel: '安装未完成', title: '安装未完成', detail: '' })
    })
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).click()
    const row = page.getByRole('menuitemradio', { name: /Codex/ })
    await row.getByText('安装未完成').waitFor({ timeout: 3000 })
    await row.click()
    await bar.getByText('网络连接中断').waitFor({ timeout: 3000 })
    await shoot(page, '10-装到一半断网-首页')
    assert.equal(await page.getByText('Codex 暂无可用模型').count(), 0)
    // 只是看了一眼，不记成默认。
    assert.deepEqual(await calls(page), [])
    await resize(page, { width: 960, height: 560 })
    await bar.getByRole('button', { name: '去安装' }).click()
    const card = page.getByRole('article', { name: 'Codex', exact: true })
    await card.getByText('网络连接中断').waitFor({ timeout: 3000 })
    const retry = card.getByRole('button', { name: '重试' })
    await page.waitForFunction(() => document.activeElement?.textContent === '重试', null, { timeout: 3000 })
    assert.equal(await retry.evaluate((button) => {
      const { top, bottom } = button.getBoundingClientRect()
      return top >= 0 && bottom <= window.innerHeight
    }), true)
    await shoot(page, '10-装到一半断网-智能体')
    await retry.click()
    assert.deepEqual(await calls(page), [['agents.install', { toolIds: ['codex'] }]])
    // 装好以后首页自己恢复，不用重开。
    await page.evaluate(async () => {
      await window.world.readListAgain(true)
      window.world.showOther('codex', 'ready')
      await window.world.finish('codex')
    })
    await page.getByRole('button', { name: '首页' }).first().click()
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor({ timeout: 3000 })
    await bar.waitFor({ state: 'detached' })
    assert.equal(await page.getByText('安装未完成').count(), 0)
  }))

  check('an installation problem keeps the short code separate from retry and discards old copy results', (shared) => withHost(shared, async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: (code) => new Promise((resolve) => {
        window.copiedCode = code
        window.finishCopy = resolve
      }) } })
      window.world.missing('dsh')
      window.world.showInstall('dsh', 'failed', { failureKind: 'network', retryable: true, problemCode: 'P01-ds-dl-cut' })
    })
    const bar = page.locator('.first-run-bar')
    const copy = bar.getByRole('button', { name: '复制问题编号' })
    await copy.click()
    assert.equal(await page.evaluate(() => window.copiedCode), 'P01-ds-dl-cut')
    assert.deepEqual(await calls(page), [])
    await page.evaluate(() => window.world.showInstall('dsh', 'failed', { failureKind: 'disk-space', problemCode: 'P01-ds-ck-disk' }))
    await bar.getByText('P01-ds-ck-disk').waitFor()
    await page.evaluate(() => window.finishCopy())
    assert.equal(await bar.getByText('已复制').count(), 0)
    assert.equal(await copy.evaluate((button) => button.scrollWidth <= button.clientWidth && button.getBoundingClientRect().right <= innerWidth), true)
    await bar.getByRole('button', { name: '重试' }).click()
    await copy.waitFor({ state: 'detached' })
    assert.equal((await calls(page)).length, 1)
  }))

  check('both pages give the same reason and the same button when an install did not work', (shared) => withHost(shared, async (page) => {
    const spaceless = { requiredBytes: 1024 ** 3, availableBytes: 640 * 1024 ** 2, volumeLabel: 'C 盘' }
    const reasons = [
      ['network', { failureKind: 'network' }, '网络连接中断', '重试'],
      ['elevation-declined', { failureKind: 'elevation-declined' }, '未获得 Windows 授权', '重新授权'],
      ['disk-space', { failureKind: 'disk-space', diskSpace: spaceless }, 'C 盘空间不足', '重试'],
      ['antivirus-or-permission', { failureKind: 'antivirus-or-permission' }, '安装文件被安全软件拦截', '重试'],
      ['file-access', { failureKind: 'file-access' }, '无法访问安装文件', '重试'],
      ['file-busy', { failureKind: 'file-busy' }, '安装文件被占用', '重试'],
      ['permission-check', { failureKind: 'permission-check' }, '无法确认安装目录权限', '重试'],
      ['permission-timeout', { failureKind: 'permission-timeout' }, '核对安装权限超时', '重试'],
      ['runtime-timeout', { failureKind: 'runtime-timeout' }, '检查运行环境超时', '重试'],
      ['needs-restart', { phase: 'needs-restart' }, '需要重启电脑', undefined],
    ]
    const buttons = (box) => box.getByRole('button').evaluateAll((all) => all.map((button) => button.textContent).filter((text) => ['重试', '重新授权', '安装', '继续安装'].includes(text)))
    await page.evaluate(() => { window.world.missing('dsh'); window.world.addDesktop() })
    const bar = page.locator('.first-run-bar')
    const home = {}
    for (const [reason, { phase = 'failed', ...extra }, title, button] of reasons) {
      await page.evaluate(([at, more]) => window.world.showInstall('dsh', at, more), [phase, { retryable: true, ...extra }])
      await bar.getByText(title).waitFor({ timeout: 3000 })
      home[reason] = await bar.locator('.first-run-bar-text > span').innerText()
      assert.deepEqual(await buttons(bar), button ? [button] : [], `首页：${title}`)
      await shoot(page, `9-首页-${reason}`)
    }
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    for (const size of [{ width: 1440, height: 900 }, { width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await resize(page, size)
      for (const [reason, { diskSpace }, title, button] of reasons) {
        await page.evaluate(([why, disk]) => {
          return Promise.all(['deepseek', 'codex-desktop'].map((id) => window.world.showAgent(id, { kind: 'failed', task: 'install', reason: why, ...(disk ? { diskSpace: disk } : {}), shortLabel: '安装未完成', title: '安装未完成', detail: '' })))
        }, [reason, diskSpace])
        for (const name of ['DeepSeek', 'Codex 桌面端']) {
          const card = page.getByRole('article', { name, exact: true })
          await card.getByText(title).waitFor({ timeout: 3000 })
          assert.deepEqual(await buttons(card), button ? [button] : [], `${name}：${title}`)
        }
        await shoot(page, `9-智能体-${reason}-${size.width}`)
        assert.deepEqual(await findCut(page.getByRole('article', { name: 'DeepSeek', exact: true })), [], `${size.width} 宽时“${title}”放不下`)
        await page.getByRole('article', { name: 'DeepSeek', exact: true }).getByText(title).click()
        const details = page.getByRole('dialog', { name: 'DeepSeek' })
        await details.getByText(title).waitFor()
        assert.equal((await details.getByRole('alert').locator('p').innerText()).replace(/。$/, ''), home[reason], `${title} 两页说明不一样`)
        assert.deepEqual(await buttons(details), button ? [button] : [])
        if (size.width === 1200) await shoot(page, `9-智能体详情-${reason}`)
        await page.keyboard.press('Escape')
      }
    }
  }))

  check('an installed Codex keeps the terminal shortcut in its details alongside home chat', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => window.world.finish('codex'))
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'Codex', exact: true })
    await page.getByRole('button', { name: '管理 Codex' }).click()
    const details = page.getByRole('dialog', { name: 'Codex' })
    await details.waitFor()
    for (const size of [{ width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await resize(page, size)
      await shoot(page, `开始使用-Codex详情-${size.width}`)
    }
    await page.keyboard.press('Escape')
    await card.getByRole('button', { name: '在星芒里用' }).click()
    await startsWith(page, 'Codex')
    await shoot(page, '开始使用-点完')
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'launch'), [])

    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('button', { name: '管理 Codex' }).click()
    assert.deepEqual(await findCut(details.locator('.agents-dialog-foot')), [])
    await details.getByRole('button', { name: '在终端中打开' }).click()
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'launch'), [['launch', { toolId: 'codex' }]])
  }))

  check('agent cards launch the original tool or start a conversation with it, never both', (shared) => withHost(shared, async (page) => {
    await page.evaluate(async () => {
      window.world.addDesktop()
      window.world.showAgent('codex-desktop', { kind: 'installed', version: '1.0', updateVersion: null })
      await window.world.finish('claude')
    })
    for (const [id, name, provider] of [['codex-desktop', 'Codex 桌面端', 'Codex'], ['claude', 'Claude Code', 'Claude Code'], ['codex', 'Codex', 'Codex']]) {
      if (id === 'codex') await page.evaluate(() => window.world.finish('codex'))
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      const card = page.getByRole('article', { name, exact: true })
      await card.waitFor()
      const before = (await calls(page)).length
      await card.getByRole('button', { name: '打开原版', exact: true }).click({ timeout: 3000 })
      assert.deepEqual((await calls(page)).slice(before), [['launch', { toolId: id }]])
      await card.getByRole('button', { name: '在星芒里用' }).click()
      if (id === 'codex-desktop') {
        // 只装了桌面端，回首页后由客户决定是否装命令行，不能把桌面端当成已经装好的命令行。
        await page.getByRole('button', { name: `切换 AI，当前：${provider}` }).waitFor({ timeout: 3000 })
        await page.getByText('本机尚未安装 Codex').waitFor({ timeout: 3000 })
      } else {
        await startsWith(page, provider)
      }
      // 只是在这里聊，不改首页默认用哪一家。
      assert.deepEqual((await calls(page)).slice(before + 1), [])
    }
  }))

  async function launchOriginalAndGoHome(page) {
    await page.evaluate(() => window.world.finish('claude'))
    const before = await page.evaluate(() => window.world.accountListeners())
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'Claude Code', exact: true })
    await card.getByRole('button', { name: '打开原版', exact: true }).click()
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
    assert.deepEqual(await calls(page), [['launch', { toolId: 'claude' }]])
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 1)
    return before
  }

  const accountWarning = '已打开 Claude Code。该工具可能未使用当前账号，请在「…」（管理）中确认「账号来源」'
  for (const [warning, message] of [
    ['account', accountWarning],
    ['read-only folder', '已打开 Claude Code，所选文件夹为只读，AI 无法修改其中的文件'],
  ]) {
    check(`an agent launch shows the ${warning} warning once on home after a successful open`, (shared) => withHost(shared, async (page) => {
      const before = await launchOriginalAndGoHome(page)
      await page.evaluate((text) => window.world.launchSucceeded('claude', text, true), message)
      const notice = page.getByText(message, { exact: true })
      await notice.waitFor({ timeout: 3000 })
      assert.equal(await notice.count(), 1)
      assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
      // 结果已经收齐，提示还在时只看是否换了账号。提示消失，这份订阅也必须收掉。
      assert.equal(await page.evaluate(() => window.world.accountListeners()), before + 1)
      await notice.waitFor({ state: 'detached' })
      assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
    }))
  }

  check('an agent launch drops the previous account warning after switching accounts on home', (shared) => withHost(shared, async (page) => {
    const before = await launchOriginalAndGoHome(page)
    await page.evaluate(() => window.world.switchAccount())
    await page.getByRole('button', { name: '客户 8 的账号', exact: true }).waitFor({ timeout: 3000 })
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
    assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
    await page.evaluate((text) => window.world.launchSucceeded('claude', text, true), accountWarning)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.getByText(accountWarning, { exact: true }).count(), 0)
  }))

  for (const change of ['switchAccount', 'expire']) {
    check(`an agent launch withdraws an already visible warning on home upon ${change}`, (shared) => withHost(shared, async (page) => {
      const before = await launchOriginalAndGoHome(page)
      await page.evaluate((text) => window.world.launchSucceeded('claude', text, true), accountWarning)
      const notice = page.getByText(accountWarning, { exact: true })
      await notice.waitFor({ timeout: 3000 })
      await page.evaluate((fn) => window.world[fn](), change)
      if (change === 'switchAccount') await page.getByRole('button', { name: '客户 8 的账号', exact: true }).waitFor({ timeout: 3000 })
      else await page.getByText('登录已过期', { exact: true }).first().waitFor({ timeout: 3000 })
      assert.equal(await notice.count(), 0)
      assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
    }))
  }

  check('concurrent agent launches keep both warnings ahead of a plain success and remove queued results on account switch', (shared) => withHost(shared, async (page) => {
    await page.evaluate(async () => {
      window.world.addDesktop()
      window.world.showAgent('codex-desktop', { kind: 'installed', version: '1.0', updateVersion: null })
      await window.world.finish('codex')
      await window.world.finish('claude')
    })
    const before = await page.evaluate(() => window.world.accountListeners())
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    for (const name of ['Claude Code', 'Codex', 'Codex 桌面端']) {
      await page.getByRole('article', { name, exact: true }).getByRole('button', { name: '打开原版' }).click()
    }
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
    const readOnly = '已打开 Codex，所选文件夹为只读，AI 无法修改其中的文件'
    await page.evaluate(([account, folder]) => {
      window.world.launchSucceeded('claude', account, true)
      window.world.launchSucceeded('codex', folder, true)
      window.world.launchSucceeded('codex-desktop', '已打开 Codex 桌面端')
    }, [accountWarning, readOnly])
    await page.getByText(accountWarning, { exact: true }).waitFor({ timeout: 3000 })
    await page.getByText(readOnly, { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
    await page.evaluate(() => window.world.switchAccount())
    await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
    assert.equal(await page.locator('.xm-toast').count(), 0)
    assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
  }))

  async function openKeyForm(page, name, replacing = false) {
    if (replacing) await page.evaluate(() => window.world.replaceKey())
    await page.evaluate(async () => {
      window.world.addDesktop()
      window.world.showAgent('codex-desktop', { kind: 'installed', version: '1.0', updateVersion: null })
      await window.world.finish('codex')
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('button', { name: `管理 ${name}`, exact: true }).click()
    await page.getByRole('dialog', { name, exact: true }).getByRole('radio', { name: /自有 API Key/ }).click()
    const form = page.getByRole('dialog', { name: `${name} 的 API Key` })
    await form.getByRole('heading', { name: replacing ? '更换 API Key' : '使用自有 API Key' }).waitFor()
    await form.getByLabel('API Key', { exact: true }).fill('preview-only')
    await form.getByRole('button', { name: '保存' }).click()
    await form.getByRole('button', { name: '正在验证' }).waitFor()
    return form
  }

  const restartHint = '如果 Codex 桌面端还开着，请在 Codex 窗口中按 ⌘Q 完全退出，再点「打开原版」让新设置生效。'

  async function openOtherAccountCards(page) {
    await page.evaluate(async () => {
      window.world.otherAccounts = new Set(['codex', 'codex-desktop'])
      window.world.addDesktop()
      await window.world.finish('codex')
      await window.world.showAgent('codex-desktop', { kind: 'installed', version: '1.0', updateVersion: null })
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = (name) => page.getByRole('article', { name, exact: true })
    await card('Codex 桌面端').getByText('正在使用另一个账号', { exact: true }).waitFor()
    return [card('Codex'), card('Codex 桌面端')]
  }

  check('account reminders fit large text and both Codex cards wait for the requested switch', (shared) => withHost(shared, async (page) => {
    await resize(page, { width: 960, height: 560 })
    const [cli, desktop] = await openOtherAccountCards(page)
    await page.evaluate(async () => {
      document.querySelector('.xm-app').dataset.largeText = 'true'
      const sizes = [...document.querySelectorAll('.agents-card :is(b, button, .agents-account-reminder)')].map((node) => [node, parseFloat(getComputedStyle(node).fontSize)])
      for (const [node, size] of sizes) if (size <= 20) node.style.fontSize = `${size + 2}px`
      await document.fonts.ready
    })
    const useCurrent = (card) => card.getByRole('button', { name: '换成当前账号' })
    const switching = (card) => card.getByRole('button', { name: '正在切换' })
    for (const card of [cli, desktop]) {
      assert.ok(await card.getByRole('button', { name: '打开原版' }).isEnabled())
      assert.ok(await useCurrent(card).isEnabled())
      assert.deepEqual(await findCut(card), [])
    }
    assert.ok(await page.locator('.agents-page .xm-scroll-view').evaluate((view) => view.scrollWidth <= view.clientWidth))
    await useCurrent(desktop).evaluate((button) => { button.click(); button.click() })
    await page.evaluate(() => window.world.sourceChanged('codex', '其他操作已完成'))
    for (const card of [cli, desktop]) assert.ok(await switching(card).isDisabled())
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'setSource'), [['setSource', { toolId: 'codex-desktop', source: 'account', onlyIfAnotherAccount: true }]])
    await page.evaluate(() => window.world.sourceChanged('codex-desktop', '未能切换，请重试', { tone: 'problem' }))
    await useCurrent(cli).click()
    assert.deepEqual((await calls(page)).at(-1), ['setSource', { toolId: 'codex', source: 'account', onlyIfAnotherAccount: true }])
    await page.evaluate(async () => {
      window.world.otherAccounts.clear()
      await window.world.finish('codex')
      window.world.sourceChanged('codex')
    })
    await page.getByText('正在使用另一个账号', { exact: true }).first().waitFor({ state: 'detached' })
    assert.equal(await page.locator('.agents-account-reminder').count(), 0)
    await desktop.getByRole('button', { name: '打开原版' }).click()
    assert.deepEqual((await calls(page)).at(-1), ['launch', { toolId: 'codex-desktop' }])
  }))

  check('a refused account switch can be retried and a late rejection stays with the old login', (shared) => withHost(shared, async (page) => {
    const [cli] = await openOtherAccountCards(page)
    const switchButton = cli.getByRole('button', { name: '换成当前账号' })
    await page.evaluate(() => {
      window.world.changeSource = () => new Promise((resolve) => {
        window.world.refuse = () => resolve({ ok: false, error: { code: 'TOOL_BUSY', customerMessage: '工具正在使用中，请稍后再试。', retryable: true } })
      })
    })
    await switchButton.click()
    await page.evaluate(() => window.world.refuse())
    await page.getByText('工具正在使用中，请稍后再试。', { exact: true }).waitFor()
    await switchButton.click()
    await page.evaluate(() => {
      window.world.switchAccount()
      window.world.sourceChanged('codex', '旧账号的操作完成了')
    })
    await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
    await page.evaluate(() => window.world.refuse())
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.locator('.xm-toast').count(), 0)
  }))

  check('choosing the account from management still sends an ordinary source change', (shared) => withHost(shared, async (page) => {
    const [cli] = await openOtherAccountCards(page)
    await cli.getByRole('button', { name: '管理 Codex', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Codex', exact: true })
    await dialog.getByRole('radio', { name: /星芒账号/ }).click()
    assert.deepEqual((await calls(page)).at(-1), ['setSource', { toolId: 'codex', source: 'account' }])
  }))

  async function openModels(page) {
    await page.evaluate(() => {
      window.world.codexModel = 'model-a'
      return window.world.finish('codex')
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('button', { name: '管理 Codex', exact: true }).click()
    const model = page.getByRole('button', { name: '默认模型：model-a' })
    await model.click()
    await page.getByRole('menuitemradio', { name: 'model-b' }).waitFor({ timeout: 3000 })
    return model
  }

  check('choosing the current agent model closes the menu without sending a change', (shared) => withHost(shared, async (page) => {
    const model = await openModels(page)
    await page.getByRole('menuitemradio', { name: 'model-a', checked: true }).click()
    await page.getByRole('menu').waitFor({ state: 'detached' })
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'setModel'), [])
    await model.click()
    await page.getByRole('menuitemradio', { name: 'model-b' }).click()
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'setModel'), [['setModel', { toolId: 'codex', modelId: 'model-b' }]])
  }))

  check('expired agent details never request another model list behind the login dialog', (shared) => withHost(shared, async (page) => {
    await openModels(page)
    await page.keyboard.press('Escape')
    await endLogin(page, 'expire')
    await nextPaint(page)
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'listModels'), [['listModels', { toolId: 'codex' }]])
  }))

  async function chooseOfficial(page, reply) {
    await page.evaluate(async (mode) => {
      await window.world.finish('codex')
      window.world.changeSource = () => {
        const failure = { ok: false, error: { code: 'TOOL_BUSY', customerMessage: 'Codex 正在处理上一项操作，请稍后再试。', retryable: true } }
        if (mode === 'busy') return Promise.resolve(failure)
        if (mode === 'unchanged') return Promise.resolve({ ok: true, data: { accepted: true, noChange: true } })
        if (mode === 'throw') throw new Error('unavailable')
        if (mode === 'wait') return new Promise((resolve, reject) => {
          window.world.refuse = () => resolve(failure)
          window.world.rejectChange = () => reject(new Error('unavailable'))
        })
        return Promise.resolve({ ok: true, data: { accepted: true } })
      }
    }, reply)
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('button', { name: '管理 Codex', exact: true }).click()
    await page.getByRole('dialog', { name: 'Codex', exact: true }).getByRole('radio', { name: /官方账号/ }).click()
    assert.deepEqual((await calls(page)).at(-1), ['setSource', { toolId: 'codex', source: 'official' }])
  }

  check('cancelling the native confirmation ends the wait, so the same source can be chosen again', (shared) => withHost(shared, async (page) => {
    const official = page.getByRole('dialog', { name: 'Codex', exact: true }).getByRole('radio', { name: /官方账号/ })
    const asked = async () => (await calls(page)).filter(([name]) => name === 'setSource').length
    await chooseOfficial(page, 'accepted')
    await page.evaluate(() => window.world.cancelChange('codex'))
    await official.click()
    assert.equal(await asked(), 2)
    // 离开这一页以后才取消的，回来照样能再选。
    await page.keyboard.press('Escape')
    await goHome(page)
    await page.evaluate(() => window.world.cancelChange('codex'))
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('button', { name: '管理 Codex', exact: true }).click()
    await official.click()
    assert.equal(await asked(), 3)
    assert.equal(await page.locator('.xm-toast').count(), 0)
  }))

  for (const kind of ['source', 'model']) {
    check(`an accepted ${kind} change follows the customer home exactly once and releases its listener`, (shared) => withHost(shared, async (page) => {
      const before = await page.evaluate(() => window.world.accountListeners())
      if (kind === 'source') await chooseOfficial(page, 'accepted')
      else {
        await openModels(page)
        await page.getByRole('menuitemradio', { name: 'model-b' }).click()
      }
      await page.keyboard.press('Escape')
      await goHome(page)
      const message = kind === 'source' ? '账号未能切换，请重新检查账号来源。' : '默认模型已更改'
      await page.evaluate(([text, hint, kind]) => {
        window.world.sourceChanged('claude', '其他工具的结果')
        window.world.sourceChanged('codex', text, kind === 'source' ? { tone: 'problem' } : { restartHint: hint })
        window.world.sourceChanged('codex', '下一次调整的结果')
      }, [message, restartHint, kind])
      const notice = page.locator('.xm-toast > span')
      await notice.waitFor({ timeout: 3000 })
      assert.equal(await notice.innerText(), kind === 'source' ? message : `${message}\n${restartHint}`)
      assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
      assert.equal(await page.evaluate(() => window.world.accountListeners()), before + 1)
      await endLogin(page, 'switchAccount')
      assert.equal(await page.locator('.xm-toast').count(), 0)
      assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
    }))
  }

  check('a source change already applied by the host does not wait for a notice', (shared) => withHost(shared, async (page) => {
    const before = await page.evaluate(() => window.world.accountListeners())
    await chooseOfficial(page, 'unchanged')
    await page.keyboard.press('Escape')
    await goHome(page)
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
    assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
  }))

  check('returning to agents before a source change finishes keeps a single subscription and toast', (shared) => withHost(shared, async (page) => {
    const before = await page.evaluate(() => window.world.accountListeners())
    await chooseOfficial(page, 'accepted')
    await page.keyboard.press('Escape')
    await goHome(page)
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('article', { name: 'Codex', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 1)
    await page.evaluate(() => window.world.sourceChanged('codex'))
    await page.getByText('账号已切换', { exact: true }).waitFor({ timeout: 3000 })
    await goHome(page)
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
    assert.equal(await page.evaluate(() => window.world.accountListeners()), before + 1)
    await endLogin(page, 'switchAccount')
    assert.equal(await page.locator('.xm-toast').count(), 0)
    assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
  }))

  check('an accepted source change is dropped when the login expires after leaving the page', (shared) => withHost(shared, async (page) => {
    const before = await page.evaluate(() => window.world.accountListeners())
    await chooseOfficial(page, 'accepted')
    await page.keyboard.press('Escape')
    await goHome(page)
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 1)
    await endLogin(page, 'expire')
    await page.evaluate(() => window.world.sourceChanged('codex'))
    await nextPaint(page)
    assert.equal(await page.locator('.xm-toast').count(), 0)
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
    assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
  }))

  check('a source switch refused after leaving the page does not reach a new login', (shared) => withHost(shared, async (page) => {
    const before = await page.evaluate(() => window.world.accountListeners())
    await chooseOfficial(page, 'wait')
    await page.keyboard.press('Escape')
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
    await page.evaluate(() => window.world.switchAccount())
    await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
    assert.equal(await page.evaluate(() => window.world.accountListeners()), before)
    await page.evaluate(() => window.world.refuse())
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.locator('.xm-toast').count(), 0)
  }))

  for (const [change, reply, late] of [['switchAccount', 'busy', 'refuse'], ['expire', 'throw', 'rejectChange']]) {
    check(`a source switch refusal follows the customer home but clears with the queued result upon ${change}`, (shared) => withHost(shared, async (page) => {
      await chooseOfficial(page, reply)
      const refusal = page.getByText(reply === 'busy' ? 'Codex 正在处理上一项操作，请稍后再试。' : '操作未完成，请重试', { exact: true })
      await refusal.waitFor({ timeout: 3000 })
      await page.evaluate(() => window.world.sourceChanged('codex', '上一次切换没有完成。', { tone: 'problem' }))
      await page.keyboard.press('Escape')
      await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
      await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
      assert.ok(await refusal.isVisible())
      await page.evaluate((fn) => window.world[fn](), change)
      if (change === 'switchAccount') await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
      else await page.getByText('登录已过期', { exact: true }).first().waitFor({ timeout: 3000 })
      assert.equal(await page.locator('.xm-toast').count(), 0)
    }))

    check(`a source switch drops both an event at ${change} and a late ${late} after returning to the original customer`, (shared) => withHost(shared, async (page) => {
      await chooseOfficial(page, 'wait')
      await page.keyboard.press('Escape')
      await page.evaluate((fn) => {
        window.world[fn]()
        // 旧页面此时仍有它的订阅，React 还没来得及换到下一次登录。
        window.world.sourceChanged('codex', '旧登录的切换失败。', { tone: 'problem' })
      }, change)
      if (change === 'switchAccount') await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
      else await page.getByText('登录已过期', { exact: true }).first().waitFor({ timeout: 3000 })
      assert.equal(await page.locator('.xm-toast').count(), 0)
      await page.evaluate(() => window.world.switchAccount(7, 3))
      await page.getByRole('button', { name: '客户 7 的账号' }).waitFor({ timeout: 3000 })
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      await page.getByRole('article', { name: 'Codex', exact: true }).waitFor()
      await page.evaluate((finish) => {
        window.world[finish]()
        window.world.sourceChanged('codex', '旧登录的切换失败。', { tone: 'problem' })
      }, late)
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      assert.equal(await page.locator('.xm-toast').count(), 0)
      await page.evaluate(() => window.world.sourceChanged('codex', '这次切换失败。', { tone: 'problem', sessionRevision: 3 }))
      await page.getByText('这次切换失败。', { exact: true }).waitFor({ timeout: 3000 })
      await page.evaluate(() => window.world.switchAccount(8, 4))
      await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
      assert.equal(await page.locator('.xm-toast').count(), 0)
    }))
  }

  check('a source switch keeps a long check result separate from the quit instruction in a small window', (shared) => withHost(shared, async (page) => {
    await resize(page, { width: 960, height: 560 })
    await chooseOfficial(page, 'accepted')
    const message = '已改用当前账号。已经打开的工具仍会使用先前的设置，请保存好工作。当前账号余额不足。请检查账号和用量，确认可用后再试。'
    await page.evaluate(([text, hint]) => window.world.sourceChanged('codex', text, { restartHint: hint }), [message, restartHint])
    const notice = page.locator('.xm-toast > span')
    await notice.waitFor({ timeout: 3000 })
    assert.equal(await notice.innerText(), `${message}\n${restartHint}`)
    const size = await notice.evaluate((node) => ({ shown: node.clientHeight, full: node.scrollHeight, bottom: node.getBoundingClientRect().bottom }))
    assert.ok(size.full <= size.shown + 1 && size.bottom < 560, JSON.stringify(size))
  }, 'macos'))

  check('the whole Codex switch warning and quit instruction fit in a narrow Mac window', (shared) => withHost(shared, async (page) => {
    await resize(page, { width: 960, height: 560 })
    await page.evaluate(() => window.world.finish('codex'))
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('article', { name: 'Codex', exact: true }).waitFor()
    const message = '已改用当前账号，但账号余额不足。请先检查账号和用量，确认可用后再试。Codex 还在运行。已经打开的窗口仍会使用先前的设置，请退出后重新打开。如果桌面端还在运行，也请退出再重新打开，以便让刚设置的账号生效。没有保存的内容请先保存。' + restartHint
    await page.evaluate((text) => window.world.sourceChanged('codex', text), message)
    const notice = page.getByText(message, { exact: true })
    // 12-29 在 Windows 上等不到过一次，慢放三十倍也没重现。再红时带上当时的画面，才知道是没弹、排在后面还是页面卡住了。
    await notice.waitFor({ timeout: 3000 }).catch(async (error) => {
      const seen = page.evaluate(() => JSON.stringify({
        toasts: [...document.querySelectorAll('.xm-toast')].map((node) => node.innerText),
        listeners: window.world.agentListeners(),
        articles: document.querySelectorAll('article').length,
      })).catch(String)
      error.message += `\n当时的画面：${await Promise.race([seen, new Promise((resolve) => setTimeout(resolve, 3000, '页面没有回应'))])}`
      throw error
    })
    const size = await notice.evaluate((node) => ({ shown: node.clientHeight, full: node.scrollHeight, bottom: node.getBoundingClientRect().bottom }))
    assert.ok(size.full <= size.shown + 1 && size.bottom < 560, JSON.stringify(size))
  }, 'macos'))

  for (const name of ['Codex', 'Codex 桌面端']) {
    check(`saving a personal key for ${name} shows the restart guidance with the confirmation`, (shared) => withHost(shared, async (page) => {
      const form = await openKeyForm(page, name, name === 'Codex 桌面端')
      await page.evaluate((hint) => window.world.saved(hint), restartHint)
      await form.waitFor({ state: 'detached' })
      assert.equal(await page.locator('.xm-toast > span').innerText(), `API Key 已保存。\n${restartHint}`)
      await page.evaluate(() => window.world.switchAccount())
      await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
      assert.equal(await page.locator('.xm-toast').count(), 0)
    }, 'macos'))
  }

  check('saving a personal key without a restart instruction keeps the short confirmation', (shared) => withHost(shared, async (page) => {
    const form = await openKeyForm(page, 'Codex')
    await page.evaluate(() => window.world.saved())
    await form.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.xm-toast > span').innerText(), 'API Key 已保存')
  }))

  check('a transient account refusal leaves a useful inline retry in the personal key dialog', (shared) => withHost(shared, async (page) => {
    const form = await openKeyForm(page, 'Codex')
    await page.evaluate(() => window.world.busySaving())
    await form.getByRole('button', { name: '保存', exact: true }).waitFor({ timeout: 3000 })
    assert.match(await form.getByRole('alert').innerText(), /请稍后重试/)
    assert.equal(await form.getByLabel('API Key', { exact: true }).getAttribute('type'), 'password')
    assert.doesNotMatch(await page.locator('body').innerText(), /preview-only/)
    assert.equal(await page.locator('.xm-toast').count(), 0)
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await form.getByRole('button', { name: '正在验证' }).waitFor()
    await page.evaluate(() => window.world.saved())
    await form.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.xm-toast > span').innerText(), 'API Key 已保存')
  }))

  check('the personal key field never echoes the submitted text in a failed validation message', (shared) => withHost(shared, async (page) => {
    const form = await openKeyForm(page, 'Codex')
    await page.evaluate(() => window.world.notSaved('验证失败：preview-only。'))
    await form.getByRole('button', { name: '保存', exact: true }).waitFor({ timeout: 3000 })
    assert.ok(!(await page.locator('body').innerText()).includes('preview-only'))
    assert.match(await form.getByRole('alert').innerText(), /重新检测/)
    assert.equal(await page.locator('.xm-toast').count(), 0)
  }))

  check('a delayed personal key confirmation never reaches another account', (shared) => withHost(shared, async (page) => {
    await openKeyForm(page, 'Codex')
    await page.evaluate(() => window.world.switchAccount())
    await page.getByRole('button', { name: '客户 8 的账号' }).waitFor({ timeout: 3000 })
    await page.evaluate((hint) => window.world.saved(hint), restartHint)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.locator('.xm-toast').count(), 0)
  }))

  check('a visible personal key error and its input disappear when the login expires', (shared) => withHost(shared, async (page) => {
    const form = await openKeyForm(page, 'Codex')
    await page.evaluate(() => window.world.notSaved())
    const error = form.getByText('未能保存，请重新填写。', { exact: true })
    await error.waitFor({ timeout: 3000 })
    await page.evaluate(() => window.world.expire())
    await page.getByText('登录已过期', { exact: true }).first().waitFor({ timeout: 3000 })
    assert.equal(await page.getByText('未能保存，请重新填写。', { exact: true }).count(), 0)
    assert.equal(await page.getByRole('dialog', { name: 'Codex 的 API Key', includeHidden: true }).count(), 0)
  }))

  check('an agent launch failure follows the customer home once and releases its listener', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => window.world.grokUpdateFailed())
    const agents = page.getByRole('button', { name: 'AI 智能体' }).first()
    const open = page.getByRole('article', { name: 'Grok', exact: true }).getByRole('button', { name: '打开', exact: true })
    const home = page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true })
    const reason = '未能打开 Grok，请检查安装位置。'
    await agents.click()
    await open.click()
    await home.click()
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
    assert.deepEqual(await calls(page), [['launch', { toolId: 'grok' }]])
    await page.evaluate((text) => {
      window.world.launchFailed('claude', '其他工具的结果')
      window.world.sourceChanged('grok')
      window.world.launchFailed('grok', text)
    }, reason)
    await page.getByText(reason, { exact: true }).waitFor({ timeout: 3000 })
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
    await agents.click()
    await open.waitFor()
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 1)
    await open.click()
    await page.evaluate(() => window.world.launchFailed('grok', '第二次打开也未成功'))
    await page.getByText('第二次打开也未成功', { exact: true }).waitFor()
    await home.click()
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
    assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
  }))

  check('an agent launch that throws immediately releases its listener and clears the error on expiry', (shared) => withHost(shared, async (page) => {
    await page.evaluate(async () => {
      await window.world.finish('codex')
      window.world.cannotLaunch = true
    })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const before = await page.evaluate(() => window.world.agentListeners())
    await page.getByRole('article', { name: 'Codex', exact: true }).getByRole('button', { name: '打开原版' }).click()
    await page.getByText('操作未完成，请重试', { exact: true }).waitFor({ timeout: 3000 })
    assert.equal(await page.evaluate(() => window.world.agentListeners()), before)
    await page.evaluate(() => window.world.expire())
    await page.getByText('登录已过期', { exact: true }).first().waitFor({ timeout: 3000 })
    assert.equal(await page.locator('.xm-toast').count(), 0)
  }))

  check('an agent launch keeps one listener across repeat clicks and clears it on cancellation or sign-out', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => window.world.finish('codex'))
    const agents = page.getByRole('button', { name: 'AI 智能体' }).first()
    const open = page.getByRole('article', { name: 'Codex', exact: true }).getByRole('button', { name: '打开原版', exact: true })
    for (const cancel of [true, false]) {
      await agents.click()
      await open.dblclick()
      await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
      await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
      assert.equal(await page.evaluate(() => window.world.agentListeners()), 1)
      if (cancel) await page.evaluate(() => window.world.cancelOpen('codex'))
      else await page.evaluate(() => window.world.signOut())
      assert.equal(await page.evaluate(() => window.world.agentListeners()), 0)
    }
    assert.deepEqual(await calls(page), Array(2).fill(['launch', { toolId: 'codex' }]))
  }))

  check('both pages name the same step of an install and write a number only when there is one', (shared) => withHost(shared, async (page) => {
    const steps = [['runtime', null, '正在准备运行环境'], ['download', 37, '正在下载'], ['install', null, '正在安装']]
    async function show([step, percent]) {
      await page.evaluate(([at, done]) => {
        window.world.showInstall('dsh', at === 'runtime' ? 'installing-runtime' : 'installing-tool', { step: at, progressPercent: done })
        return Promise.all(['deepseek', 'codex-desktop'].map((id) => window.world.showAgent(id, { kind: 'running', task: 'install', step: at, percent: done, cancellable: true })))
      }, [step, percent])
    }
    function assertProgress(text, [, percent, words], where) {
      assert.ok(text.includes(words), `${where} 没写“${words}”，写的是：${text}`)
      assert.deepEqual(text.match(/\d+%/g) ?? [], percent === null ? [] : [`${percent}%`], `${where} 的百分比不对：${text}`)
    }
    await page.evaluate(() => { window.world.missing('dsh'); window.world.addDesktop() })
    const bar = page.locator('.first-run-bar')
    for (const step of steps) {
      await show(step)
      await bar.waitFor()
      await shoot(page, `7-首页-${step[0]}`)
      assertProgress(await bar.innerText(), step, '首页')
    }
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    for (const size of [{ width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await resize(page, size)
      for (const step of steps) {
        await show(step)
        await shoot(page, `7-智能体-${step[0]}-${size.width}`)
        for (const name of ['DeepSeek', 'Codex 桌面端']) {
          const card = page.getByRole('article', { name, exact: true })
          await card.getByRole('progressbar').waitFor()
          assertProgress(await card.innerText(), step, name)
          assert.deepEqual(await findCut(card), [], `${size.width} 宽时 ${name} 放不下`)
          assert.ok((await card.getByRole('progressbar').boundingBox()).width >= 24, `${size.width} 宽时 ${name} 的进度条被挤没了`)
        }
      }
    }
  }))
}
