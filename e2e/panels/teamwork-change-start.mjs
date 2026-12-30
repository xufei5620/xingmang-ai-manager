import assert from 'node:assert/strict'

export default function register({ check, open }) {
  // 用真实分工页和会话，调用只记在本页。预览本身只换名字，无法证明没有派活。
  async function openTask(page, status) {
    const modules = {}
    function remember(request) {
      if (/\/deps\/react\.js/.test(request.url())) modules.react = request.url()
      if (/\/deps\/react-dom_client\.js/.test(request.url())) modules.client = request.url()
    }
    page.on('request', remember)
    try { await open('首页') } finally { page.off('request', remember) }
    await page.evaluate(async ({ status, modules }) => {
      const { default: React } = await import(modules.react)
      const { default: ReactDom } = await import(modules.client)
      const { HostTeamwork } = await import('/xingmang/panels/host/pages/teamwork/HostTeamwork.tsx')
      const { OverlayRootContext } = await import('/xingmang/panels/ui/Popover.tsx')
      const ok = (data) => ({ ok: true, data })
      const quiet = () => undefined
      const provider = (providerId, displayName) => ({ providerId, displayName, available: true, canWork: true, unavailableLabel: null, billingSource: 'xingmang-account' })
      const providers = [provider('codex', 'Codex'), provider('claude', 'Claude Code'), provider('deepseek', 'DeepSeek')]
      const task = {
        taskId: 'sales', title: '汇总订单', stage: 1, providerId: 'codex', phase: 'work', status, steps: [], reviews: [],
        interruption: status === 'interrupted' ? { customerMessage: '连接中断', hasProgress: true, switchChoices: providers.slice(1) } : null,
        decision: status === 'needs-decision' ? { customerMessage: '请决定如何继续' } : null,
      }
      let snapshot = {
        teamworkId: 'team', conversationId: 'conversation', revision: 7, coordinatorProviderId: 'claude',
        title: '本周订单', request: '统计订单', folderName: '周报', status: status === 'waiting' ? 'awaiting-start' : 'awaiting-customer',
        providers, tasks: [task], approvals: [], questions: [], entries: [], summary: [],
      }
      const calls = []
      const teamwork = {
        getByConversation: async () => ok(snapshot),
        listFollowUpDrafts: async () => ok([]),
        saveFollowUpDraft: async () => ok(null),
        subscribe(listener) {
          window.teamworkTest = {
            calls,
            update(change) {
              snapshot = { ...snapshot, revision: snapshot.revision + 1, tasks: [{ ...task, ...change }] }
              listener({ type: 'teamwork-updated', snapshot })
            },
          }
          return quiet
        },
        changePlan: async (input) => { calls.push(['plan', input]); return ok(snapshot) },
        actOnTask: async (input) => {
          calls.push(['task', input])
          await new Promise((resolve) => { window.teamworkTest.finish = resolve })
          return ok(snapshot)
        },
        start: async (input) => { calls.push(['start', input]); return ok(snapshot) },
        respondApproval: async (input) => { calls.push(['approval', input]); return ok(snapshot) },
      }
      const taskRollback = { subscribe: () => quiet, getTaskSnapshot: async () => ({ ok: false }) }
      const place = document.createElement('div')
      place.style.cssText = 'position: absolute; inset: 0; z-index: 10; background: var(--panel)'
      document.querySelector('.xm-main').append(place)
      ReactDom.createRoot(place).render(React.createElement(OverlayRootContext.Provider, { value: document.querySelector('.xm-overlay-root') },
        React.createElement(HostTeamwork, { domains: { teamwork, taskRollback }, accountScope: {}, signedIn: true, openedId: 'conversation', back: { label: '首页', onBack: quiet }, showToast: quiet })))
    }, { status, modules })
    if (status !== 'waiting') await page.locator('.teamwork-node[data-task-id="sales"]').click()
  }

  async function choose(page, name) {
    await page.getByRole('button', { name: /^更换 AI/ }).click()
    await page.getByRole('menuitemradio', { name }).click()
  }

  const calls = (page) => page.evaluate(() => window.teamworkTest.calls)

  check('teamwork provider switch waits for Start and sends the chosen task once', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openTask(page, 'interrupted')
    await choose(page, 'Codex')
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.deepEqual(await calls(page), [])
    await choose(page, 'DeepSeek')
    assert.deepEqual(await calls(page), [])
    const dialog = page.getByRole('dialog')
    assert.match(await dialog.textContent(), /DeepSeek/)
    assert.match(await dialog.textContent(), /汇总订单/)
    assert.match(await dialog.textContent(), /费用/)
    assert.equal(await dialog.evaluate((box) => box.contains(document.activeElement) && document.activeElement.textContent), '取消')
    await dialog.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await calls(page), [])
    assert.equal(await page.locator('.teamwork-detail > header small').textContent(), 'Codex')
    await choose(page, 'Claude Code')
    const start = dialog.getByRole('button', { name: '开始', exact: true })
    // 菜单里连点的第二下就算落在「开始」上，也不能派活。
    await start.evaluate((button) => button.click())
    assert.deepEqual(await calls(page), [])
    await start.dblclick()
    assert.deepEqual(await calls(page), [['task', { teamworkId: 'team', revision: 7, taskId: 'sales', action: { kind: 'switch-provider', providerId: 'claude' } }]])
    assert.equal(await dialog.count(), 0)
    await page.getByRole('button', { name: '继续', exact: true }).click()
    assert.equal((await calls(page)).length, 1)
    await page.evaluate(() => window.teamworkTest.finish())
  })

  check('teamwork provider switch discards a choice when the task changes state', async (page) => {
    await openTask(page, 'needs-decision')
    await choose(page, 'DeepSeek')
    assert.deepEqual(await calls(page), [])
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await page.evaluate(() => window.teamworkTest.update({ status: 'awaiting-approval', decision: null }))
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('button', { name: '更换 AI' }).count(), 0)
    await page.evaluate(() => window.teamworkTest.update({}))
    await page.getByRole('button', { name: '更换 AI' }).waitFor()
    assert.equal(await dialog.count(), 0)
    await choose(page, 'Claude Code')
    await page.keyboard.press('Escape')
    assert.equal(await dialog.count(), 0)
    await choose(page, 'DeepSeek')
    await page.evaluate(() => window.teamworkTest.update({
      status: 'interrupted', decision: null,
      interruption: { kind: 'insufficient-balance', customerMessage: '余额不足', allowTopup: true, switchChoices: [] },
    }))
    await dialog.waitFor({ state: 'detached' })
    assert.equal(await page.getByRole('button', { name: '更换 AI' }).count(), 0)
    assert.deepEqual(await calls(page), [])
  })

  check('teamwork provider switch before starting only edits the plan', async (page) => {
    await openTask(page, 'waiting')
    await choose(page, 'DeepSeek')
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.deepEqual(await calls(page), [['plan', { teamworkId: 'team', revision: 7, providerByTaskId: { sales: 'deepseek' } }]])
  })
}
