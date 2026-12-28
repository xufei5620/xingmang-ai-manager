import assert from 'node:assert/strict'

/** 正式入口用的假主程序：首页和「AI 智能体」两页问的是同一台电脑。装没装、装到哪由用例说了算。不联网。 */
async function installFakeHost() {
  const ok = (data) => ({ ok: true, data })
  const quiet = () => () => undefined
  /** 没写的方法一律回“不支持”。 */
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '当前版本尚未接入', retryable: false } })) })
  function channel() {
    const listeners = new Set()
    return { emit: (event) => { for (const listener of [...listeners]) listener(event) }, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } }
  }
  const chatEvents = channel()
  const firstRunEvents = channel()
  const agentEvents = channel()
  const session = {
    authenticated: true, sessionRevision: 1, lease: { siteId: 'xm', userId: 7, sessionRevision: 1 },
    account: { userId: 7, username: 'member-7', displayName: '客户 7', group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  }
  const names = { dsh: 'DeepSeek', codex: 'Codex', claude: 'Claude Code' }
  const installed = { dsh: true, codex: false, claude: false }
  const world = window.world = { calls: [] }
  const defaultTool = { customerKind: 'new', effectiveProviderId: 'dsh', billingSourceKind: 'xingmang-account', resolutionTier: 'new-builtin-dsh', autoInstallAllowed: false, showInstallAction: false, notice: null }
  const pendingSend = { pendingSendId: null, phase: 'none', draft: null, dispatchedConversationId: null, dispatchedTurnId: null, canEdit: false, canWithdraw: false, canRetryInstall: false, canRetryDispatch: false, failureCode: null, failureMessage: null, actionHint: 'none', restoreToComposer: false, customerMessage: '' }
  const upgradeNotice = { visible: false, previousVersion: null, upgradedForMajor: '1.0', seen: true, seenAt: null, relocationLinks: [], rollbackWindowDays: 7, rollbackTargetVersion: null, customerMessage: '' }
  const installState = (providerId, phase, extra = {}) => ({ providerId, phase, failureKind: null, requiresElevationConfirmation: phase === 'waiting-elevation', elevationPrompt: null, restartRequired: false, retryable: phase === 'waiting-elevation', actionHint: 'none', customerMessage: '', progressPercent: null, updatedAt: '', ...extra })
  let firstRun = { sessionRevision: 1, homeInputReady: true, defaultTool, installState: installState('dsh', 'ready'), pendingSend, upgradeNotice, artifacts: [] }
  const agentIds = { dsh: 'deepseek', codex: 'codex', claude: 'claude' }
  const agentStatus = {}
  /** 桌面应用那一排，要用时才放一个。 */
  const desktopTools = []
  const agentsSnapshot = () => ({
    accountLabel: '星芒账号',
    tools: [...Object.entries(agentIds), ...desktopTools].map(([provider, id]) => ({
      id, status: agentStatus[id] ?? (installed[provider] ? { kind: 'installed', version: '1.0.0', updateVersion: null } : { kind: 'not-installed' }),
      sources: ['account'], source: 'account', needsRestart: false, modelId: null, locationLabel: null, canOpenLocation: false, canReinstall: false, canUninstall: false,
    })),
  })
  let reachable = true
  async function catalog() {
    const { createFakeCatalog, createFakeProvider } = await import('/xingmang/panels/host/fake-bridge.ts')
    return createFakeCatalog(Object.entries(names).map(([id, displayName]) => createFakeProvider(id, {
      displayName, ...(installed[id] && reachable ? {} : { availability: reachable ? 'not-installed' : 'unavailable', models: [], permissionSupport: { supported: false } }),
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
  world.showInstall = (providerId, phase, extra) => {
    firstRun = { ...firstRun, defaultTool: { ...defaultTool, effectiveProviderId: providerId, showInstallAction: extra?.interrupted === true }, installState: installState(providerId, phase, extra) }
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
  const domains = {
    firstRun: service({
      subscribe: firstRunEvents.subscribe,
      getState: async () => ok(firstRun),
      retryDefaultToolInstall: record('install', async (input) => {
        world.showInstall(input?.providerId ?? firstRun.defaultTool.effectiveProviderId, 'installing-runtime', { step: 'runtime' })
        return ok(firstRun.installState)
      }),
    }),
    agents: service({
      subscribe: agentEvents.subscribe, getSnapshot: async () => ok(agentsSnapshot()), launch: record('launch'), install: record('agents.install'),
      recheck: record('agents.recheck'),
      cancelInstall: record('agents.cancelInstall', async ({ toolId }) => {
        await world.showAgent(toolId, { kind: 'not-installed' })
        return ok({ accepted: true })
      }),
    }),
    settings: service({ subscribe: quiet }), updates: service({ subscribe: quiet }),
  }
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(session), subscribe: quiet }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: chatEvents.subscribe, listProviders: async () => ok(await catalog()), setDefaultProvider: record('setDefaultProvider'),
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: { list: async () => ok({ ready: Object.keys(domains), failed: [] }), forSession: () => domains },
  }
}

export default function register({ check, open, visit }) {
  /** 用正式入口另开一页，用完关掉。设了 XINGMANG_SHOT_DIR 时顺手截一张，给人看改前改后。 */
  async function withHost(shared, run) {
    await open('首页')
    const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
    try {
      await page.addInitScript(installFakeHost)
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
    await card.getByRole('button', { name: '开始使用' }).waitFor()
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
    await page.getByText('DeepSeek 暂无可用模型').waitFor()
    assert.equal(await send.isDisabled(), true)
    await shoot(page, '5-断网时名单没读到')
    await page.evaluate(() => window.world.readListAgain(true))
    await page.getByText('DeepSeek 暂无可用模型').waitFor({ state: 'detached' })
    assert.equal(await send.isEnabled(), true)
    assert.equal(await box.inputValue(), '帮我整理订单')
    await shoot(page, '5-恢复以后')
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
    for (const size of [{ width: 1440, height: 900 }, { width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await resize(page, size)
      for (const name of ['DeepSeek Harness', 'Codex 桌面端']) {
        const card = page.getByRole('article', { name, exact: true })
        await card.getByText('需要 Windows 授权').waitFor({ timeout: 3000 })
        await card.getByRole('button', { name: '继续安装' }).waitFor()
        assert.deepEqual(await findCut(card), [], `${size.width} 宽时 ${name} 放不下`)
      }
      await shoot(page, `2-等授权-智能体-${size.width}`)
    }
    await page.evaluate(() => window.world.showAgent('deepseek', { kind: 'checking' }))
    await page.getByRole('article', { name: 'DeepSeek Harness', exact: true }).getByText('正在检测').waitFor()
    await page.getByRole('button', { name: '首页' }).first().click()
    // 在「AI 智能体」装好以后，这一条跟着收掉。
    await page.evaluate(() => window.world.finish('dsh'))
    await page.getByText('需要 Windows 授权').waitFor({ state: 'detached' })
  }))

  check('an installed tool says what to do next, and starting DeepSeek opens the home page with DeepSeek chosen', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => { window.world.missing('dsh') })
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    const card = page.getByRole('article', { name: 'DeepSeek Harness', exact: true })
    await page.evaluate(() => window.world.showAgent('deepseek', { kind: 'running', task: 'install', step: 'install', percent: null, cancellable: true }))
    await card.getByRole('progressbar').waitFor()
    await page.evaluate(() => window.world.finish('dsh', 'DeepSeek Harness 已装好，可以开始对话'))
    await card.getByRole('button').first().waitFor()
    await shoot(page, '6-装好以后')
    await card.getByRole('button', { name: '开始使用' }).click({ timeout: 3000 })
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'launch'), [])
  }))

  check('starting DeepSeek from the tools page takes over from whatever the home page had chosen', (shared) => withHost(shared, async (page) => {
    await page.evaluate(() => window.world.finish('codex'))
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).click()
    await page.getByRole('menuitemradio', { name: /Codex/ }).click()
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor()
    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('article', { name: 'DeepSeek Harness', exact: true }).getByRole('button').first().click()
    await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor({ timeout: 3000 })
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

  check('both pages give the same reason and the same button when an install did not work', (shared) => withHost(shared, async (page) => {
    const spaceless = { requiredBytes: 1024 ** 3, availableBytes: 640 * 1024 ** 2, volumeLabel: 'C 盘' }
    const reasons = [
      ['network', { failureKind: 'network' }, '网络连接中断', '重试'],
      ['elevation-declined', { failureKind: 'elevation-declined' }, '未获得 Windows 授权', '重新授权'],
      ['disk-space', { failureKind: 'disk-space', diskSpace: spaceless }, 'C 盘空间不足', '重试'],
      ['antivirus-or-permission', { failureKind: 'antivirus-or-permission' }, '安装文件被安全软件拦截', '重试'],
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
        for (const name of ['DeepSeek Harness', 'Codex 桌面端']) {
          const card = page.getByRole('article', { name, exact: true })
          await card.getByText(title).waitFor({ timeout: 3000 })
          assert.deepEqual(await buttons(card), button ? [button] : [], `${name}：${title}`)
        }
        await shoot(page, `9-智能体-${reason}-${size.width}`)
        assert.deepEqual(await findCut(page.getByRole('article', { name: 'DeepSeek Harness', exact: true })), [], `${size.width} 宽时“${title}”放不下`)
        await page.getByRole('article', { name: 'DeepSeek Harness', exact: true }).getByText(title).click()
        const details = page.getByRole('dialog', { name: 'DeepSeek Harness' })
        await details.getByText(title).waitFor()
        assert.equal((await details.getByRole('alert').locator('p').innerText()).replace(/。$/, ''), home[reason], `${title} 两页说明不一样`)
        assert.deepEqual(await buttons(details), button ? [button] : [])
        if (size.width === 1200) await shoot(page, `9-智能体详情-${reason}`)
        await page.keyboard.press('Escape')
      }
    }
  }))

  check('an installed Codex starts in a conversation on the home page, and the terminal stays in its details', (shared) => withHost(shared, async (page) => {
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
    await card.getByRole('button', { name: '开始使用' }).click()
    await page.getByRole('button', { name: '切换 AI，当前：Codex' }).waitFor({ timeout: 3000 })
    await shoot(page, '开始使用-点完')
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'launch'), [])

    await page.getByRole('button', { name: 'AI 智能体' }).first().click()
    await page.getByRole('button', { name: '管理 Codex' }).click()
    assert.deepEqual(await findCut(details.locator('.agents-dialog-foot')), [])
    await details.getByRole('button', { name: '在终端中打开' }).click()
    assert.deepEqual((await calls(page)).filter(([name]) => name === 'launch'), [['launch', { toolId: 'codex' }]])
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
        for (const name of ['DeepSeek Harness', 'Codex 桌面端']) {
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
