import assert from 'node:assert/strict'
import { actionTimeoutMs } from '../harness.mjs'

async function prepareAgentPage(page, origin) {
  page.setDefaultTimeout(actionTimeoutMs)
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
}

function installModelsHost(scene = 'models') {
  const desktopUpdates = scene === 'desktop-updates'
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const ok = (data) => ({ ok: true, data })
  const service = (methods) => new Proxy({ subscribe: () => () => undefined, ...methods }, {
    get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '未接入' } })),
  })
  window.modelReads = []
  window.agentLaunches = []
  const agents = service({
    getSnapshot: async () => ok({
      accountLabel: '星芒账号',
      tools: (desktopUpdates ? ['deepseek-desktop', 'codex-desktop', 'claude-desktop', 'workbuddy'] : ['codex', 'claude']).map((id) => ({
        id, status: { kind: 'installed', version: '1.0', updateVersion: ['codex-desktop', 'claude-desktop'].includes(id) ? '1.1' : null },
        sources: ['account', 'official'], source: 'account', modelId: id + '-current',
      })).concat(desktopUpdates ? [] : {
        id: 'claude-desktop', status: { kind: 'installed', version: '1.0', updateVersion: null },
        sources: ['account', 'official'], source: 'account', modelId: null, needsRestart: true,
      }),
    }),
    launch: async ({ toolId }) => { window.agentLaunches.push(toolId); return ok({ accepted: true }) },
    update: async ({ toolId }) => {
      window.updatedTool = toolId
      return ok({ noChange: true })
    },
    listModels: ({ toolId }) => new Promise((resolve, reject) => window.modelReads.push({ toolId, resolve, reject })),
  })
  if (scene === 'restored-codex') {
    const snapshot = source => ({
      accountLabel: '星芒账号',
      tools: ['codex', 'codex-desktop'].map(id => ({
        id, status: { kind: 'installed', version: '1.0', updateVersion: null },
        sources: ['account', 'official'], source, modelId: source === 'account' ? 'model-a' : null,
      })),
    })
    agents.getSnapshot = async () => ok(snapshot('official'))
    agents.subscribe = send => {
      agents.listModels = async ({ toolId }) => {
        window.modelReads.push(toolId)
        send({ type: 'snapshot-changed', snapshot: snapshot(window.restored ? 'account' : 'official') })
        return ok(window.restored ? ['model-a', 'model-b'] : [])
      }
      return () => undefined
    }
    agents.setModel = async input => {
      window.chosenModel = input
      return ok({ accepted: true })
    }
  } else if (scene === 'skill') {
    window.skillRequests = []
    window.sourceRequests = []
    const snapshot = (imageSkillAccount) => ({
      accountLabel: '当前账号',
      imageSkillAccount,
      tools: ['antigravity', 'antigravity-desktop'].map(id => ({
        id, status: { kind: 'installed', version: '1.0', updateVersion: null },
        sources: ['account', 'official'], source: null, usesAnotherAccount: true, modelId: null,
      })),
    })
    agents.getSnapshot = async () => ok(snapshot('paused'))
    agents.subscribe = (send) => {
      window.skillStatus = state => send({ type: 'snapshot-changed', snapshot: snapshot(state) })
      return () => undefined
    }
    agents.switchImageSkillAccount = async (...args) => {
      window.skillRequests.push(args)
      window.skillStatus('switching')
      return ok({ accepted: true })
    }
    agents.setSource = async input => {
      window.sourceRequests.push(input)
      return ok({ accepted: true })
    }
  } else if (scene === 'uninstall') {
    const snapshot = (targetId, uninstallExternal) => ({
      accountLabel: '星芒账号',
      tools: [{
        id: 'codex', status: { kind: 'installed', version: '1.0', updateVersion: null }, sources: [], source: null, modelId: null,
        canUninstall: true, uninstallTargetId: targetId, uninstallExternal, locationLabel: '用户文件夹\\' + 'long-folder'.repeat(12) + '\\npm',
      }],
    })
    window.uninstalls = []
    agents.getSnapshot = async () => ok(snapshot('a'.repeat(64), true))
    agents.subscribe = (send) => {
      window.showInstallation = (id, external) => send({ type: 'snapshot-changed', snapshot: snapshot(id, external) })
      return () => undefined
    }
    agents.uninstall = async (input) => {
      window.uninstalls.push(input)
      return ok({ accepted: true })
    }
  } else if (scene === 'update') {
    const snapshot = (changes = {}) => ({
      accountLabel: '星芒账号',
      tools: [{
        id: 'claude', status: { kind: 'installed', version: '1.0', updateVersion: '2.0' }, sources: [], source: null, modelId: null,
        canUninstall: true, updateRequiresUninstall: true, uninstallTargetId: 'a'.repeat(64), uninstallExternal: true,
        locationLabel: '用户文件夹\\' + 'long-folder'.repeat(12) + '\\npm', ...changes,
      }],
    })
    window.agentActions = []
    agents.getSnapshot = async () => ok(snapshot())
    agents.subscribe = (send) => {
      window.showUpdate = (changes) => send({ type: 'snapshot-changed', snapshot: snapshot(changes) })
      return () => undefined
    }
    for (const action of ['install', 'update', 'uninstall', 'recheck']) {
      agents[action] = async (input) => {
        window.agentActions.push({ action, input })
        return ok({ accepted: true })
      }
    }
  } else if (scene === 'workbuddy') {
    const snapshot = (source, usesAnotherAccount) => ({
      accountLabel: '星芒账号',
      tools: [{ id: 'workbuddy', status: { kind: 'installed', version: '1.0', updateVersion: null }, sources: ['account'], source, usesAnotherAccount, modelId: null }],
    })
    window.sourceRequests = []
    agents.getSnapshot = async () => ok(snapshot(null, false))
    agents.subscribe = (send) => {
      window.showWorkBuddy = (source, another = false) => send({ type: 'snapshot-changed', snapshot: snapshot(source, another) })
      return () => undefined
    }
    agents.setSource = async (input) => {
      window.sourceRequests.push(input)
      return { ok: false, error: { code: 'READ_FAILED', customerMessage: '暂时没有可用的模型' } }
    }
  }
  window.xingmangUi = {
    window: service({ getState: async () => ok((await setup).fakeWindowState) }),
    account: service({ getSession: async () => ok((await setup).createFakeSession()) }),
    billing: service({}), recovery: service({}),
    chat: service({ listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }) }),
    domains: { list: async () => ok({ ready: ['agents'], failed: [] }), forSession: () => ({ agents }) },
  }
}

export default function register({ check, open, visit }) {
  const openAgents = (scenario) => open(scenario, '.agents-page')

  check('shared image skill and both Antigravity cards require separate account choices', async (shared) => {
    await openAgents('AI智能体')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      page.setDefaultTimeout(actionTimeoutMs)
      await page.route(url => url.origin !== origin, route => route.abort())
      await page.addInitScript(installModelsHost, 'skill')
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      const skill = page.getByRole('status', { name: '画图技能' })
      await skill.getByText(/上一个账号/).waitFor()
      assert.deepEqual(await page.evaluate(() => [window.skillRequests, window.sourceRequests]), [[], []])
      await skill.getByRole('button', { name: '换成当前账号' }).click()
      assert.equal(await skill.getByRole('button', { name: '正在切换' }).isDisabled(), true)
      assert.deepEqual(await page.evaluate(() => [window.skillRequests, window.sourceRequests]), [[[]], []])
      await page.evaluate(() => window.skillStatus(undefined))
      await skill.waitFor({ state: 'hidden' })
      for (const toolId of ['antigravity', 'antigravity-desktop']) {
        const card = page.locator('[data-tool="' + toolId + '"]')
        await card.getByText('正在使用另一个账号').waitFor()
        await card.getByRole('button', { name: '换成当前账号' }).click()
        assert.deepEqual(await page.evaluate(() => window.sourceRequests.at(-1)), { toolId, source: 'account', onlyIfAnotherAccount: true })
      }
      assert.deepEqual(await page.evaluate(() => window.skillRequests), [[]])
    } finally {
      await page.close()
    }
  })

  check('Claude Desktop explains how to quit and offers a single open action after switching accounts', async (shared) => {
    await openAgents('AI智能体')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await prepareAgentPage(page, origin)
      await page.addInitScript(installModelsHost)
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      await page.getByRole('button', { name: '管理 Claude 桌面端', exact: true }).click()
      const dialog = page.getByRole('dialog')
      assert.match(await dialog.locator('.agents-restart').innerText(), /完全退出.*「打开」/)
      assert.equal(await dialog.getByRole('button', { name: '重新打开', exact: true }).count(), 0)
      await dialog.getByRole('button', { name: '打开', exact: true }).click()
      assert.deepEqual(await page.evaluate(() => window.agentLaunches), ['claude-desktop'])
    } finally {
      await page.close()
    }
  })

  check('WorkBuddy details distinguish an available account from a connected account', async (shared) => {
    await openAgents('AI智能体')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await prepareAgentPage(page, origin)
      await page.addInitScript(installModelsHost, 'workbuddy')
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      await page.getByRole('button', { name: '管理 WorkBuddy' }).click()
      const dialog = page.getByRole('dialog', { name: 'WorkBuddy' })
      const connect = dialog.getByRole('button', { name: '连接星芒账号' })
      assert.match(await dialog.innerText(), /未连接/)
      await connect.click()
      await page.getByText('暂时没有可用的模型', { exact: true }).first().waitFor()
      assert.deepEqual(await page.evaluate(() => window.sourceRequests), [{ toolId: 'workbuddy', source: 'account' }])
      assert.match(await dialog.innerText(), /未连接/)
      await page.evaluate(() => window.showWorkBuddy(null, true))
      await dialog.getByText('正在使用另一个账号').waitFor()
      assert.equal(await connect.count(), 0)
      await page.evaluate(() => window.showWorkBuddy('account'))
      await dialog.getByText('星芒账号', { exact: true }).waitFor()
      assert.doesNotMatch(await dialog.innerText(), /未连接|另一个账号/)
      assert.equal(await connect.count(), 0)
    } finally {
      await page.close()
    }
  })

  check('desktop update buttons reach the right tool without opening management', async (shared) => {
    await openAgents('AI智能体')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      page.setDefaultTimeout(actionTimeoutMs)
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installModelsHost, 'desktop-updates')
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      for (const id of ['codex-desktop', 'claude-desktop']) {
        const card = page.locator(`[data-tool="${id}"]`)
        await card.getByTitle('管理').waitFor()
        const update = card.getByRole('button', { name: '更新', exact: true })
        assert.equal(await update.count(), 1)
        await update.click()
        assert.equal(await page.evaluate(() => window.updatedTool), id)
        assert.equal(await page.getByRole('dialog').count(), 0)
      }
      assert.equal(await page.locator('.agents-desktop .agents-update').count(), 2)
      for (const width of [960, 1210, 1440]) {
        await page.setViewportSize({ width, height: 560 })
        assert.equal(await page.locator('.agents-page .xm-scroll-view').evaluate((view) => view.scrollWidth - view.clientWidth), 0)
      }
    } finally {
      await page.close()
    }
  })

  check('opening either Codex dialog checks a cached official source again before choosing a model', async (shared) => {
    await openAgents('AI智能体')
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await prepareAgentPage(page, new URL(shared.url()).origin)
      await page.addInitScript(installModelsHost, 'restored-codex')
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      const dialog = page.getByRole('dialog')
      for (const id of ['codex', 'codex-desktop']) {
        const manage = page.locator('[data-tool="' + id + '"]').getByRole('button', { name: /^管理/ })
        await manage.click()
        await dialog.getByRole('radio', { name: /官方账号/, checked: true }).waitFor()
        await page.keyboard.press('Escape')
        await page.evaluate(() => { window.restored = true })
        await manage.click()
        await dialog.getByRole('radio', { name: /星芒账号/, checked: true }).waitFor()
        await dialog.getByRole('button', { name: '默认模型：model-a' }).click()
        await page.getByRole('menuitemradio', { name: 'model-b' }).click()
        assert.deepEqual(await page.evaluate(() => window.chosenModel), { toolId: id, modelId: 'model-b' })
        await page.evaluate(() => {
          window.restored = false
          window.dispatchEvent(new Event('focus'))
        })
        await dialog.getByRole('radio', { name: /官方账号/, checked: true }).waitFor()
        assert.equal(await dialog.getByRole('button', { name: /^默认模型/ }).count(), 0)
        await page.keyboard.press('Escape')
      }
      assert.deepEqual(await page.evaluate(() => window.modelReads), ['codex', 'codex', 'codex', 'codex-desktop', 'codex-desktop', 'codex-desktop'])
    } finally {
      await page.close()
    }
  })

  check('agent model list failures keep the selection, retry in place and ignore late replies', async (shared) => {
    await openAgents('AI智能体')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    try {
      await prepareAgentPage(page, origin)
      await page.addInitScript(installModelsHost)
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      const dialog = page.getByRole('dialog')
      const retry = dialog.getByRole('button', { name: '重试' })
      const waitForRead = (count) => page.waitForFunction((n) => window.modelReads.length === n, count)
      const openCodex = page.getByRole('button', { name: '管理 Codex', exact: true })
      await openCodex.click()
      await waitForRead(1)
      await page.evaluate(() => window.modelReads[0].resolve({ ok: false, error: { code: 'READ_FAILED', customerMessage: '暂时连不上模型服务' } }))
      await dialog.getByRole('alert').filter({ hasText: '暂时连不上模型服务' }).waitFor()
      const selected = dialog.getByRole('button', { name: '默认模型：codex-current' })
      assert.ok(await selected.isVisible())
      await retry.click()
      await waitForRead(2)
      // 记下请求在前，换掉旧提示在后，中间隔一次重画。
      await retry.waitFor({ state: 'detached' })
      await page.evaluate(() => window.modelReads[1].reject(new Error('internal failure')))
      await dialog.getByRole('alert').filter({ hasText: '暂时无法读取模型列表' }).waitFor()
      assert.doesNotMatch(await dialog.innerText(), /internal failure/)
      await retry.click()
      await waitForRead(3)
      await page.evaluate(() => window.modelReads[2].resolve({ ok: true, data: ['codex-new'] }))
      await selected.click()
      await page.getByRole('menuitemradio', { name: 'codex-new' }).waitFor()
      assert.equal(await page.getByRole('menuitemradio', { name: 'codex-current' }).getAttribute('aria-checked'), 'true')
      await page.keyboard.press('Escape')
      assert.equal(await dialog.getByRole('alert').count(), 0)

      // 再打开时，就算刷新失败也保留已读的列表。
      await page.keyboard.press('Escape')
      await openCodex.click()
      await waitForRead(4)
      await page.evaluate(() => window.modelReads[3].resolve({ ok: false, error: { code: 'READ_FAILED', customerMessage: '无法刷新模型列表' } }))
      await dialog.getByRole('alert').filter({ hasText: '无法刷新模型列表' }).waitFor()
      await selected.click()
      await page.getByRole('menuitemradio', { name: 'codex-new' }).waitFor()
      await page.keyboard.press('Escape')

      // 离开后才回来的重试结果不能盖住另一家的结果。
      await retry.click()
      await waitForRead(5)
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: '管理 Claude Code', exact: true }).click()
      await waitForRead(6)
      await page.evaluate(() => {
        window.modelReads[5].resolve({ ok: true, data: ['claude-new'] })
        window.modelReads[4].resolve({ ok: false, error: { code: 'READ_FAILED', customerMessage: '上一家的错误' } })
      })
      await dialog.getByRole('button', { name: '默认模型：claude-current' }).click()
      await page.getByRole('menuitemradio', { name: 'claude-new' }).waitFor()
      await page.keyboard.press('Escape')
      assert.equal(await dialog.getByRole('alert').count(), 0)
      assert.deepEqual(await page.evaluate(() => window.modelReads.map(({ toolId }) => toolId)), ['codex', 'codex', 'codex', 'codex', 'codex', 'claude'])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('installed agent cards keep both destinations on one line with large text in a small window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openAgents('AI智能体')
    await page.evaluate(async () => {
      // 预览服务器没走打包时的大字处理，按同样的规则把卡片上的小字放大 2px。
      document.querySelector('.xm-app').dataset.largeText = 'true'
      const sizes = [...document.querySelectorAll('.agents-card :is(b, button)')].map((node) => [node, parseFloat(getComputedStyle(node).fontSize)])
      for (const [node, size] of sizes) if (size <= 20) node.style.fontSize = `${size + 2}px`
      await document.fonts.ready
    })
    for (const name of ['DeepSeek Harness', 'Codex', 'Claude Code', 'Codex 桌面端']) {
      const card = page.getByRole('article', { name, exact: true })
      const bounds = await card.evaluate((item) => {
        const rect = item.getBoundingClientRect()
        const buttons = [...item.querySelectorAll('button')].filter((node) => ['在星芒里用', '打开原版'].includes(node.textContent))
        return buttons.map((node) => {
          const box = node.getBoundingClientRect()
          const range = document.createRange()
          range.selectNodeContents(node)
          return { left: box.left - rect.left, right: box.right - rect.left, top: box.top, fits: box.right <= rect.right && box.bottom <= rect.bottom && node.scrollWidth <= node.clientWidth && range.getClientRects().length === 1 }
        })
      })
      assert.equal(bounds.length, 2, name)
      const [home, original] = bounds
      assert.ok(home.fits && original.fits && home.left >= 0 && home.right < original.left && home.top === original.top, `${name} ${JSON.stringify(bounds)}`)
    }
    assert.ok(await page.locator('.agents-page .xm-scroll-view').evaluate((view) => view.scrollWidth <= view.clientWidth))
  })

  check('command-line details tell customers where the original tool opens', async (page) => {
    await openAgents('AI智能体')
    for (const name of ['Codex', 'Claude Code', 'Grok']) {
      await page.getByRole('button', { name: `管理 ${name}`, exact: true }).click()
      const dialog = page.getByRole('dialog', { name, exact: true })
      await dialog.waitFor()
      assert.match(await dialog.innerText(), /没有单独的应用图标.*终端/)
      await page.keyboard.press('Escape')
    }
  })

  check('agents page fits every window size without sideways scrolling or squeezed cards', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1210, height: 760 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await openAgents('AI智能体_安装中')
      // 字体没加载完时先用系统的字，宽窄不一样，量出来不算数。
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      const squeezed = await page.evaluate(() => {
        const view = document.querySelector('.agents-page .xm-scroll-view')
        const cards = [...document.querySelectorAll('.agents-page .agents-card')]
        return [
          ...(view.scrollWidth > view.clientWidth ? ['page'] : []),
          ...cards.filter((card) => {
            const buttons = [...card.querySelectorAll('button')].map((button) => button.getBoundingClientRect())
            const name = card.querySelector('b')
            const range = document.createRange()
            if (name) range.selectNodeContents(name)
            const text = name && range.getBoundingClientRect()
            return card.scrollWidth > card.clientWidth + 1 || (text && buttons.some((box) => box.left < text.right && box.right > text.left && box.top < text.bottom && box.bottom > text.top))
          }).map((card) => card.getAttribute('aria-label') ?? card.textContent),
        ]
      })
      assert.deepEqual(squeezed, [], `${viewport.width}x${viewport.height}`)
    }
  })

  check('agent details keep their buttons reachable in the smallest window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openAgents('AI智能体_工具详情_卸载')
    const box = await page.locator('.agents-dialog-foot').boundingBox()
    assert.ok(box && box.y + box.height <= 560)
    assert.ok(await page.locator('.agents-uninstall').isVisible())
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消')
  })

  check('CLI uninstall confirms only the displayed copy and never transfers approval to another installation', async (shared) => {
    await openAgents('AI智能体')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await prepareAgentPage(page, origin)
      await page.addInitScript(installModelsHost, 'uninstall')
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      await page.getByRole('button', { name: '管理 Codex', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Codex', exact: true })
      const openConfirm = dialog.getByRole('button', { name: '卸载', exact: true })
      const confirm = dialog.getByRole('group', { name: '卸载 Codex' })
      const remove = confirm.getByRole('button', { name: '只卸载这一份' })
      const consent = confirm.getByRole('checkbox', { name: /外部安装/ })
      await openConfirm.click()
      await consent.waitFor()
      assert.match(await confirm.innerText(), /其他安装.*配置.*历史对话/)
      assert.equal(await confirm.locator('code').textContent(), '用户文件夹\\' + 'long-folder'.repeat(12) + '\\npm')
      assert.ok(await confirm.evaluate((node) => node.scrollWidth <= node.clientWidth))
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消')
      assert.ok(!await consent.isChecked() && await remove.isDisabled())
      await consent.check()
      assert.ok(await remove.isEnabled())

      // 两次检测的显示位置相同，目标编号已经变了。
      await page.evaluate(() => window.showInstallation('b'.repeat(64), true))
      await confirm.waitFor({ state: 'detached' })
      await openConfirm.click()
      assert.ok(!await consent.isChecked() && await remove.isDisabled())
      await consent.check()
      await confirm.getByRole('button', { name: '取消' }).click()
      assert.deepEqual(await page.evaluate(() => window.uninstalls), [])
      await openConfirm.click()
      assert.ok(!await consent.isChecked())
      await page.evaluate(() => window.showInstallation(undefined, true))
      await confirm.waitFor({ state: 'detached' })
      await openConfirm.click()
      await confirm.getByRole('alert').waitFor()
      assert.ok(await remove.isDisabled())
      assert.deepEqual(await page.evaluate(() => window.uninstalls), [])
      await page.evaluate(() => window.showInstallation('b'.repeat(64), true))
      await confirm.waitFor({ state: 'detached' })
      await openConfirm.click()
      await consent.check()
      await remove.click()
      assert.deepEqual(await page.evaluate(() => window.uninstalls), [{ toolId: 'codex', targetId: 'b'.repeat(64) }])

      await page.evaluate(() => window.showInstallation('c'.repeat(64), false))
      await openConfirm.click()
      await remove.waitFor()
      assert.equal(await consent.count(), 0)
      await remove.click()
      assert.deepEqual(await page.evaluate(() => window.uninstalls), [
        { toolId: 'codex', targetId: 'b'.repeat(64) }, { toolId: 'codex', targetId: 'c'.repeat(64) },
      ])
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('CLI updates and retries from the card and details confirm the displayed installation each time', async (shared) => {
    await openAgents('AI智能体')
    const origin = new URL(shared.url()).origin
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await prepareAgentPage(page, origin)
      await page.addInitScript(installModelsHost, 'update')
      await visit(page, '/xingmang/panels/host/index.html', '.composer')
      await page.getByRole('button', { name: 'AI 智能体' }).first().click()
      const card = page.getByRole('article', { name: 'Claude Code', exact: true })
      const details = page.getByRole('dialog', { name: 'Claude Code', exact: true })
      const confirm = page.getByRole('dialog', { name: '更新 Claude Code', exact: true })
      const button = (scope, name) => scope.getByRole('button', { name, exact: true })
      const consent = confirm.getByRole('checkbox', { name: /确认.*卸载/ })
      const submit = button(confirm, '卸载并更新')
      const actions = () => page.evaluate(() => window.agentActions)
      const change = (changes) => page.evaluate((input) => window.showUpdate(input), changes)
      const update = { action: 'update', input: { toolId: 'claude', targetId: 'b'.repeat(64) } }
      const replacement = { uninstallTargetId: update.input.targetId, uninstallExternal: false, locationLabel: 'D:\\other' }
      const retry = {
        ...replacement, canUninstall: false,
        status: { kind: 'failed', task: 'update', installed: true, shortLabel: '更新失败', title: '更新未完成', detail: '请重试' },
      }

      await button(card, '更新').click()
      assert.deepEqual(await actions(), [])
      await consent.waitFor()
      assert.match(await confirm.innerText(), /先卸载.*外部安装/s)
      assert.equal(await confirm.locator('code').textContent(), '用户文件夹\\' + 'long-folder'.repeat(12) + '\\npm')
      assert.ok(await confirm.evaluate((node) => node.scrollWidth <= node.clientWidth))
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消')
      assert.ok(!await consent.isChecked() && await submit.isDisabled())
      if (process.env.XINGMANG_SHOT_DIR) {
        await page.evaluate(() => document.fonts.ready.then(() => undefined))
        for (const theme of ['dark', 'light']) {
          await page.locator('.xm-app').evaluate((app, value) => { app.dataset.theme = value }, theme)
          await page.screenshot({ path: process.env.XINGMANG_SHOT_DIR + '/x422-update-' + theme + '.png', animations: 'disabled' })
        }
      }
      await consent.check()
      await button(confirm, '取消').click()
      await button(card, '更新').click()
      assert.ok(!await consent.isChecked() && await submit.isDisabled())
      await consent.check()
      // 更新事件与确认落在同一轮，旧按钮还没来得及消失也不能把请求发出去。
      await submit.evaluate((button, uninstallTargetId) => { window.showUpdate({ uninstallTargetId }); button.click() }, replacement.uninstallTargetId)
      await confirm.waitFor({ state: 'detached' })
      assert.deepEqual(await actions(), [])

      await button(card, '管理 Claude Code').click()
      await button(details, '更新').click()
      await consent.check()
      await change({ ...replacement, uninstallExternal: true })
      await confirm.waitFor({ state: 'detached' })
      await button(details, '更新').click()
      await consent.check()
      await change(replacement)
      await confirm.waitFor({ state: 'detached' })
      await button(details, '更新').click()
      assert.equal(await confirm.locator('code').textContent(), replacement.locationLabel)
      assert.ok(!await consent.isChecked() && await submit.isDisabled())
      await consent.check()
      await submit.click()
      assert.deepEqual(await actions(), [update])

      await change(retry)
      await button(details, '重试').click()
      assert.ok(!await consent.isChecked() && await submit.isDisabled())
      await consent.check()
      await page.keyboard.press('Escape')
      await confirm.waitFor({ state: 'detached' })
      await button(details, '重试').click()
      await consent.check()
      await submit.click()
      await page.keyboard.press('Escape')
      await button(card, '重试').click()
      assert.ok(!await consent.isChecked() && await submit.isDisabled())
      assert.equal(await confirm.locator('code').textContent(), replacement.locationLabel)
      await consent.check()
      await submit.click()
      assert.deepEqual(await actions(), [update, update, update])

      await change({ ...retry, uninstallTargetId: undefined })
      await button(card, '重试').click()
      await confirm.getByRole('alert').waitFor()
      assert.ok(await submit.isDisabled())
      await change({ ...replacement, locationLabel: null })
      await confirm.waitFor({ state: 'detached' })
      await button(card, '更新').click()
      await confirm.getByRole('alert').waitFor()
      assert.ok(await submit.isDisabled())
      await change({ ...replacement, updateRequiresUninstall: undefined })
      await confirm.waitFor({ state: 'detached' })
      assert.deepEqual(await actions(), [update, update, update])
      await button(card, '更新').click()
      await change({ ...retry, updateRequiresUninstall: undefined })
      await button(card, '重试').click()
      const plain = { action: 'update', input: { toolId: 'claude' } }
      assert.deepEqual(await actions(), [update, update, update, plain, plain])
      // 卸掉一份后重新检测到另一份，仍能管理它。没检测清楚时只允许重新检测。
      await change({ ...replacement, updateRequiresUninstall: undefined, status: { kind: 'installed', version: '0.9', updateVersion: null } })
      await button(card, '管理 Claude Code').click()
      await button(details, '卸载').click()
      assert.equal(await details.getByRole('group', { name: '卸载 Claude Code' }).locator('code').textContent(), replacement.locationLabel)
      await change({ status: { kind: 'unknown' } })
      await button(details, '重新检测').waitFor()
      assert.equal(await details.getByRole('button', { name: /卸载|安装|更新|重试/ }).count(), 0)
      await page.keyboard.press('Escape')
      assert.equal(await card.getByRole('button', { name: /卸载|安装|更新|重试/ }).count(), 0)
      await button(card, '重新检测').click()
      assert.deepEqual((await actions()).map(({ action }) => action), ['update', 'update', 'update', 'update', 'update', 'recheck'])
      assert.deepEqual((await actions()).at(-1).input, { toolId: 'claude' })
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  check('DeepSeek desktop keeps the uninstall warning and candidate notice readable in a small window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openAgents('AI智能体')
    const card = page.getByRole('article', { name: 'DeepSeek 桌面端', exact: true })
    await card.getByRole('button', { name: '管理 DeepSeek 桌面端' }).click()
    const dialog = page.getByRole('dialog', { name: 'DeepSeek 桌面端', exact: true })
    await dialog.getByRole('button', { name: '卸载', exact: true }).click()
    const confirm = dialog.getByRole('group', { name: '卸载 DeepSeek 桌面端' })
    await confirm.getByText('只卸载程序，保留设置和历史对话。', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消')
    await confirm.getByRole('button', { name: '卸载', exact: true }).click()
    const notice = card.getByText('DeepSeek 目前提供的是候选版', { exact: true })
    await notice.waitFor()
    await notice.evaluate(async (node) => {
      node.style.fontSize = `${parseFloat(getComputedStyle(node).fontSize) + 2}px`
      await document.fonts.ready
    })
    assert.ok(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight))
    assert.ok(await card.evaluate((node) => node.scrollWidth <= node.clientWidth))
    await card.getByRole('button', { name: '安装', exact: true }).click()
    await card.getByRole('button', { name: '取消安装 DeepSeek 桌面端' }).click()
    await notice.waitFor()
  })

  check('changing the account source asks for a restart, but an own API key changes nothing until it is saved', async (page) => {
    await openAgents('AI智能体_工具详情')
    const dialog = page.getByRole('dialog', { name: 'Codex', exact: true })
    const account = dialog.getByRole('radio', { name: /星芒账号/ })
    await dialog.getByRole('radio', { name: /自有 API Key/ }).click()
    const form = page.getByRole('dialog', { name: 'Codex 的 API Key' })
    await form.getByLabel('API Key', { exact: true }).fill('wrong')
    await form.getByRole('button', { name: '保存' }).click()
    await form.getByText('API Key 无效或已停用，请核对后重新填写。', { exact: true }).waitFor()
    assert.equal(await form.getByLabel('API Key', { exact: true }).getAttribute('type'), 'password')
    await form.getByRole('button', { name: '取消' }).click()
    await form.waitFor({ state: 'detached' })
    assert.equal(await account.getAttribute('aria-checked'), 'true')
    assert.equal(await dialog.getByText('重新打开后生效').count(), 0)
    await dialog.getByRole('radio', { name: /官方账号/ }).click()
    assert.equal(await account.getAttribute('aria-checked'), 'false')
    await dialog.getByText('重新打开后生效').waitFor()
    await dialog.getByRole('button', { name: '重新打开', exact: true }).waitFor()
    await dialog.getByRole('button', { name: '在终端中打开' }).waitFor()
  })

  check('a saved own API key is marked as the source, and replacing it starts from an empty field', async (page) => {
    await openAgents('AI智能体_工具详情')
    const own = page.getByRole('dialog', { name: 'Codex', exact: true }).getByRole('radio', { name: /自有 API Key/ })
    const form = page.getByRole('dialog', { name: 'Codex 的 API Key' })
    const field = form.getByLabel('API Key', { exact: true })
    await own.click()
    await field.fill('sk-preview')
    await page.keyboard.press('Enter')
    await form.waitFor({ state: 'detached' })
    assert.equal(await own.getAttribute('aria-checked'), 'true')
    await own.click()
    await form.getByRole('heading', { name: '更换 API Key' }).waitFor()
    assert.equal(await field.inputValue(), '')
    await page.keyboard.press('Escape')
    await form.waitFor({ state: 'detached' })
    assert.equal(await own.getAttribute('aria-checked'), 'true')
  })

  check('escape closes the menu first, then the details, and search finds tools in both lists', async (page) => {
    await openAgents('AI智能体')
    await page.getByRole('button', { name: '管理 Codex', exact: true }).click()
    await page.getByRole('button', { name: /^默认模型/ }).click()
    await page.getByRole('menuitemradio', { name: 'GPT-6.2-Luna' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('menu').count(), 0)
    assert.equal(await page.getByRole('dialog').count(), 1)
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(), 0)
    const search = page.getByLabel('搜索 AI 工具')
    await search.fill('code')
    assert.ok(await page.getByRole('article', { name: 'Claude Code' }).isVisible())
    assert.ok(await page.getByRole('button', { name: 'Qwen Code' }).isVisible())
    await search.fill('没有这个')
    await page.getByText('未找到相关工具').waitFor()
  })
}
