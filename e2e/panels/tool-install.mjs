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
  const agentsSnapshot = () => ({
    accountLabel: '星芒账号',
    tools: Object.entries(agentIds).map(([provider, id]) => ({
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
  /** 首页那一条现在该是什么样。 */
  world.showInstall = (providerId, phase, extra) => {
    firstRun = { ...firstRun, defaultTool: { ...defaultTool, effectiveProviderId: providerId }, installState: installState(providerId, phase, extra) }
    firstRunEvents.emit({ type: 'default-tool-changed', sessionRevision: 1, defaultTool: firstRun.defaultTool })
    firstRunEvents.emit({ type: 'install-state-changed', sessionRevision: 1, installState: firstRun.installState })
  }
  world.showAgent = (id, status) => {
    agentStatus[id] = status
    agentEvents.emit({ type: 'snapshot-changed', sessionRevision: 1, snapshot: agentsSnapshot() })
  }
  world.finish = async (providerId, notice) => {
    installed[providerId] = true
    delete agentStatus[agentIds[providerId]]
    agentEvents.emit({ type: 'snapshot-changed', sessionRevision: 1, snapshot: agentsSnapshot() })
    if (notice) agentEvents.emit({ type: 'notice', sessionRevision: 1, toolId: agentIds[providerId], tone: 'success', message: notice })
    chatEvents.emit({ type: 'providers-changed', sessionRevision: 1, snapshot: await catalog() })
    world.showInstall(firstRun.defaultTool.effectiveProviderId, installed[firstRun.defaultTool.effectiveProviderId] ? 'ready' : 'idle')
  }
  /** 主程序重读了一遍名单：断着网时三家都读不到。 */
  world.readListAgain = async (online) => {
    reachable = online
    chatEvents.emit({ type: 'providers-changed', sessionRevision: 1, snapshot: await catalog() })
  }
  world.missing = (providerId) => { installed[providerId] = false }
  const domains = {
    firstRun: service({
      subscribe: firstRunEvents.subscribe,
      getState: async () => ok(firstRun),
      retryDefaultToolInstall: record('install', async (input) => {
        world.showInstall(input?.providerId ?? firstRun.defaultTool.effectiveProviderId, 'checking')
        return ok(firstRun.installState)
      }),
    }),
    agents: service({ subscribe: agentEvents.subscribe, getSnapshot: async () => ok(agentsSnapshot()), launch: record('launch'), install: record('agents.install') }),
    settings: service({ subscribe: quiet }), updates: service({ subscribe: quiet }),
  }
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(session), subscribe: quiet }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: chatEvents.subscribe, listProviders: async () => ok(await catalog()), setDefaultProvider: record('setDefaultProvider') }),
    domains: { list: async () => ok(Object.keys(domains)), forSession: () => domains },
  }
}

export default function register({ check, open }) {
  /** 用正式入口另开一页，用完关掉。设了 XINGMANG_SHOT_DIR 时顺手截一张，给人看改前改后。 */
  async function withHost(shared, run) {
    await open('首页')
    const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
    try {
      await page.addInitScript(installFakeHost)
      await page.goto(new URL('/xingmang/panels/host/index.html', shared.url()).href)
      await page.getByRole('button', { name: '切换 AI，当前：DeepSeek' }).waitFor()
      await run(page)
    } finally {
      await page.close()
    }
  }

  async function shoot(page, name) {
    if (process.env.XINGMANG_SHOT_DIR) await page.screenshot({ path: `${process.env.XINGMANG_SHOT_DIR}/${name}.png` })
  }

  const calls = (page) => page.evaluate(() => window.world.calls)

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
    await page.evaluate(() => { window.world.missing('dsh'); window.world.showInstall('dsh', 'waiting-elevation') })
    const bar = page.locator('.first-run-bar')
    for (const size of [{ width: 1200, height: 760 }, { width: 960, height: 560 }]) {
      await page.setViewportSize(size)
      await bar.waitFor()
      await shoot(page, `2-授权那一条-${size.width}`)
      const text = await bar.innerText()
      assert.match(text, /安装 DeepSeek 需要 Windows 授权/)
      assert.match(text, /先装好运行环境/)
      assert.match(text, /不安装时，仍可使用其他已安装的 AI/)
      const cut = await bar.evaluate((element) => [element, ...element.querySelectorAll('*')].filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflow === 'hidden').length)
      assert.equal(cut, 0, `${size.width} 宽时字被截断`)
    }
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
}
