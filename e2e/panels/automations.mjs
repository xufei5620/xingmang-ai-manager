import assert from 'node:assert/strict'

/** 正式入口用的假主程序：登录着谁、什么时候过期由用例说了算。不联网。 */
function installFakeHost(platform) {
  const ok = (data) => ({ ok: true, data })
  const refuse = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: false } })
  const quiet = () => () => undefined
  const listeners = new Set()
  const emit = (event) => { for (const listener of [...listeners]) listener(event) }
  /** 没写的方法一律回“不支持”。 */
  const service = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => refuse('UNSUPPORTED', '当前版本尚未接入')) })
  const sessionOf = (userId, sessionRevision) => ({
    authenticated: true, sessionRevision, lease: { siteId: 'xm', userId, sessionRevision }, account: { userId, username: `member-${userId}`, displayName: `客户 ${userId}`, group: 'default' },
    restoring: null, expiredNotice: null, pendingTwoFactor: null, pendingNewPasswordSetup: false, sessionOnly: false, capabilities: { accountKind: 'xingmang' },
  })
  const domainsOf = new Map()
  window.signInAs = (userId, sessionRevision) => emit({ type: 'session-changed', sessionRevision, session: sessionOf(userId, sessionRevision) })
  window.expireLogin = (sessionRevision) => emit({
    type: 'session-expired', sessionRevision, notice: { expiredUserId: 7, identifierHint: 'member-7', reason: 'expired', customerMessage: '登录已过期' },
  })
  window.xingmangUi = {
    window: service({ subscribe: quiet, getState: async () => ok({ platform, maximized: false, theme: 'light', themeChoice: 'auto' }) }),
    account: service({ getSession: async () => ok(sessionOf(7, 1)), subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    chat: service({ subscribe: quiet, listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] }), saveDraft: async () => ok({ kept: true }) }),
    domains: {
      list: async () => ok({ ready: ['automations', 'settings', 'updates', 'agents'], failed: [] }),
      // 续上登录会换成新的一份，跟真的一样。
      forSession: (revision) => {
        if (!domainsOf.has(revision)) domainsOf.set(revision, {
          automations: service({
            subscribe: quiet,
            getOverview: async () => {
              if (window.newerFile) return refuse('STORAGE_NEWER', '自动任务由新版本的星芒 AI 保存，当前版本无法读取，请更新星芒 AI。')
              const { sampleOverview, emptyOverview } = await import('/xingmang/panels/fixtures/automations.ts')
              if (window.monthEndPlan) {
                const january = new Date(2027, 0, 31, 20)
                const next = Date.now() < january.getTime() ? january : new Date(2027, 1, 28, 20)
                const task = { ...sampleOverview.tasks[0], schedule: { frequency: 'monthly', day: 31, time: '20:00' }, nextRunAt: next.toISOString() }
                return ok({ ...emptyOverview, tasks: [task] })
              }
              if (window.lostFolder) {
                const folder = { folderId: 'lost', displayName: '旧订单' }
                return ok({ ...sampleOverview, tasks: sampleOverview.tasks.map((task, i) => i ? task : { ...task, folder, folderUnavailable: true }) })
              }
              if (!window.missingTools && !window.toolProblems) return ok(sampleOverview)
              const aiOptions = sampleOverview.aiOptions.slice(0, 3).map((tool, index) => ({
                ...tool, available: false,
                unavailableReason: window.toolProblems ? window.toolProblems[index] : '当前对话工具尚未安装或缺少运行文件，请先完成安装。',
              }))
              return ok({ ...emptyOverview, aiOptions })
            },
            chooseFolder: async () => ok(window.newFolder ?? null),
            updateTask: async (input) => {
              window.savedTask = input
              return ok({ taskId: input.taskId, revision: input.revision + 1 })
            },
            createTask: async () => { window.triedToCreate = true; return refuse('UNSUPPORTED', '无法创建') },
            tryTask: async () => { window.triedToRun = true; return refuse('UNSUPPORTED', '无法试运行') },
          }),
          agents: service({ subscribe: quiet }),
          settings: service({ subscribe: quiet }), updates: service({ subscribe: quiet }),
        })
        return domainsOf.get(revision)
      },
    },
  }
}

export default function register({ check, open, visit }) {
  const openPage = (scenario = '自动任务') => open(scenario, '.automations-card')

  /** 从左侧栏点进来：带「选择文件夹」和开机启动那一行，跟真的软件一样。 */
  async function enterFromSidebar(page) {
    await open('首页')
    await page.getByRole('button', { name: /^自动任务/ }).first().click()
    await page.locator('.automations-card').first().waitFor()
  }

  check('the automations page and its editor fit every window size without cutting off the main buttons', async (page) => {
    for (const viewport of [{ width: 960, height: 560 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }]) {
      await page.setViewportSize(viewport)
      await openPage()
      const overflow = await page.locator('.automations .xm-scroll-view').evaluate((view) => view.scrollWidth - view.clientWidth)
      assert.equal(overflow, 0, `${viewport.width} 横向放不下`)
      await page.getByRole('button', { name: '新建任务', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '新建任务' })
      await dialog.getByRole('radio', { name: '每周' }).click()
      for (const button of ['创建', '试运行', '关闭']) {
        const box = await dialog.getByRole('button', { name: button, exact: true }).boundingBox()
        assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, `${viewport.width}×${viewport.height} 看不到「${button}」`)
      }
    }
  })

  check('on Windows the editor says when the AI stops to ask, and still fits the smallest window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await enterFromSidebar(page)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByText('修改文件、运行命令前会先询问，无人确认时会停下等待。', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: 'DeepSeek' }).click()
    await page.getByRole('menuitemradio', { name: 'Codex' }).click()
    await dialog.getByText('在 Windows 上，读取文件、修改文件、运行命令前会先询问，无人确认时会停下等待。', { exact: true }).waitFor()
    for (const button of ['创建', '试运行', '关闭']) {
      const box = await dialog.getByRole('button', { name: button, exact: true }).boundingBox()
      assert.ok(box.y >= 0 && box.y + box.height <= 560, `看不到「${button}」`)
    }
  })

  check('a run that wants to delete a file names it and can only be declined', async (page) => {
    await enterFromSidebar(page)
    const row = page.locator('.automations-run', { hasText: '每周壁纸' })
    await row.getByText('只能拒绝：删除 旧壁纸.png').waitFor()
    assert.deepEqual(await row.getByRole('button').allInnerTexts(), ['拒绝', '查看'])
    assert.equal(await page.getByText('允许').count(), 0)
    await row.getByRole('button', { name: '拒绝' }).click()
    await row.getByText('已停止').waitFor()
  })

  check('an empty task is not created, and the typed one can be created and undone', async (page) => {
    await enterFromSidebar(page)
    const cards = page.locator('.automations-card')
    const before = await cards.count()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    assert.equal(await content.evaluate((element) => element === document.activeElement), true)
    await dialog.getByRole('button', { name: '创建' }).click()
    await page.getByText('请输入任务内容').waitFor()
    assert.equal(await dialog.count(), 1)
    await content.fill('每天整理订单')
    await dialog.getByRole('button', { name: '推后 30 分钟' }).click()
    await dialog.getByRole('button', { name: '创建' }).click()
    await page.getByText('已创建，每天 9:30 首次执行').waitFor()
    assert.equal(await cards.count(), before + 1)
    await page.getByRole('button', { name: '撤销' }).click()
    await page.waitForFunction((count) => document.querySelectorAll('.automations-card').length === count, before)
  })

  check('closing a half-filled task keeps it for next time, and it can be cleared', async (page) => {
    await enterFromSidebar(page)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('每天整理订单')
    await page.keyboard.press('Escape')
    assert.equal(await dialog.count(), 0)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    await dialog.getByText('已恢复未完成的内容').waitFor()
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '每天整理订单')
    await dialog.getByRole('button', { name: '清空' }).click()
    const question = page.getByRole('dialog', { name: '清空草稿' })
    assert.equal(await question.count(), 1)
    assert.match(await question.innerText(), /任务内容.*无法恢复/)
    assert.equal(await question.getByRole('button', { name: '取消' }).evaluate((button) => button === document.activeElement), true)
    await page.keyboard.press('Escape')
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '每天整理订单')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '每天整理订单')
    await dialog.getByRole('button', { name: '清空' }).click()
    await question.getByRole('button', { name: '清空', exact: true }).click()
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '')
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).evaluate((box) => box === document.activeElement), true)
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '')
    assert.equal(await dialog.getByText('已恢复未完成的内容').count(), 0)
  })

  check('deleting a task asks about the saved task and keeps changes on cancel and undo available on delete', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openPage()
    const card = page.getByRole('button', { name: /^编辑 昨日订单检查/ })
    await card.press('Enter')
    const editor = page.getByRole('dialog', { name: '编辑任务' })
    const remove = editor.getByRole('button', { name: '删除', exact: true })
    const question = page.getByRole('dialog', { name: '删除自动任务' })
    await editor.getByRole('textbox', { name: '任务名称' }).fill('还没保存的新名字')
    await remove.click()
    assert.equal(await question.count(), 1)
    assert.match(await question.innerText(), /昨日订单检查.*不再.*执行.*未保存/)
    assert.equal(await question.getByRole('button', { name: '取消' }).evaluate((button) => button === document.activeElement), true)
    await question.getByRole('button', { name: '删除', exact: true }).dispatchEvent('click', { detail: 2 })
    assert.equal(await question.count(), 1)
    await question.getByRole('button', { name: '取消' }).click()
    assert.equal(await editor.getByRole('textbox', { name: '任务名称' }).inputValue(), '还没保存的新名字')
    await remove.click()
    await question.getByRole('button', { name: '删除', exact: true }).click()
    await page.getByText('已删除 昨日订单检查').waitFor()
    assert.equal(await editor.count(), 0)
    assert.equal(await card.count(), 0)
    await page.getByRole('button', { name: '撤销' }).click()
    await card.waitFor()
  })

  check('the switch on a card turns the task off without opening the editor', async (page) => {
    await openPage()
    const toggle = page.getByRole('switch', { name: '启用 昨日订单检查' })
    await toggle.click()
    await page.getByText('已停用 昨日订单检查').waitFor()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.equal(await page.getByRole('dialog').count(), 0)
    await page.getByRole('button', { name: /^编辑 昨日订单检查/ }).click({ position: { x: 20, y: 120 } })
    assert.equal(await page.getByRole('dialog', { name: '编辑任务' }).count(), 1)
  })

  check('turning off the schedule leaves the current run on the card until explicitly stopped', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openPage()
    const card = page.locator('.automations-card', { hasText: '竞品价格监测' })
    const toggle = card.getByRole('switch')
    const stop = card.getByRole('button', { name: '停止本次 竞品价格监测' })
    await toggle.click()
    await page.getByRole('button', { name: '继续 竞品价格监测' }).click()
    await stop.waitFor()
    await toggle.click()
    await page.getByRole('status').getByText('不影响本次运行').waitFor()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    const row = page.locator('.automations-run', { hasText: '竞品价格监测' })
    await row.getByText('进行中').waitFor()
    await stop.click()
    await row.getByText('结果未确认，请查看对话').waitFor()
    assert.equal(await stop.count(), 0)
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.equal(await page.getByRole('dialog').count(), 0)
  })

  check('a disabled schedule keeps the question and a way to stop only this run', async (page) => {
    await openPage('自动任务_待回答')
    const card = page.locator('.automations-card', { hasText: '每日销售报表' })
    const toggle = card.getByRole('switch')
    await toggle.click()
    await page.getByRole('status').getByText('不影响本次运行').waitFor()
    await page.getByRole('button', { name: '回答 每日销售报表' }).waitFor()
    await card.getByRole('button', { name: '停止本次 每日销售报表' }).click()
    await page.locator('.automations-run', { hasText: '每日销售报表' }).getByText('已停止').waitFor()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  })

  check('changes to a saved task are not lost by a click outside the editor', async (page) => {
    await openPage()
    await page.getByRole('button', { name: /^编辑 昨日订单检查/ }).focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: '编辑任务' })
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('改过的内容')
    await page.mouse.click(20, 450)
    await page.keyboard.press('Escape')
    assert.equal(await dialog.getByRole('textbox', { name: '任务内容' }).inputValue(), '改过的内容')
    await dialog.getByRole('button', { name: '保存' }).click()
    await page.getByText('已保存').waitFor()
    await page.getByRole('button', { name: /^编辑 昨日订单检查/ }).focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Escape')
    assert.equal(await dialog.count(), 0)
  })

  check('a recommended task leaves the half-filled new task alone unless it was changed', async (page) => {
    await enterFromSidebar(page)
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    const openNew = () => page.getByRole('button', { name: '新建任务', exact: true }).click()
    const openTemplate = (name) => page.locator('.automations-template', { hasText: name }).click()
    await openNew()
    await content.fill('每天整理订单')
    await page.keyboard.press('Escape')

    await openTemplate('每日单词')
    await page.keyboard.press('Escape')
    await openTemplate('每日单词')
    await dialog.getByRole('button', { name: '创建' }).click()
    await page.getByText(/^已创建/).waitFor()
    await openNew()
    assert.equal(await content.inputValue(), '每天整理订单')
    await page.keyboard.press('Escape')

    await openTemplate('文件整理')
    await content.fill('只整理图片')
    await page.keyboard.press('Escape')
    await openNew()
    assert.equal(await content.inputValue(), '只整理图片')
    await dialog.getByRole('button', { name: '创建' }).click()
    await page.getByText(/^已创建/).waitFor()
    await openNew()
    assert.equal(await content.inputValue(), '')
  })

  check('a run is called stopped only when that was confirmed', async (page) => {
    await openPage()
    await page.getByRole('button', { name: '继续 夜间测试' }).click()
    await page.locator('.automations-run').getByRole('button', { name: '停止本次 夜间测试' }).click()
    await page.getByRole('status').getByText('结果未确认，请查看对话').waitFor()
    await page.getByRole('button', { name: '继续 竞品价格监测' }).waitFor()
    assert.equal(await page.getByText('已停止').count(), 0)

    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('试一次')
    await dialog.getByRole('button', { name: '试运行' }).click()
    await page.getByRole('button', { name: '取消' }).click()
    await page.getByRole('status').getByText('已停止').waitFor()
  })

  check('a trial can still be stopped in the editor after the cancel toast fades', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openPage()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    await content.fill('核对发票')
    await dialog.getByRole('button', { name: '试运行' }).click()
    const toast = page.locator('.xm-toast', { hasText: '正在试运行' })
    await toast.waitFor()
    await content.fill('核对本周发票')
    await toast.waitFor({ state: 'detached' })
    const stop = dialog.getByRole('button', { name: '停止', exact: true })
    assert.equal(await stop.count(), 1)
    const box = await stop.boundingBox()
    assert.ok(box.y >= 0 && box.y + box.height <= 560)
    await stop.click()
    await dialog.getByText(/试运行已停止/).waitFor()
    assert.equal(await stop.count(), 0)
    assert.equal(await content.inputValue(), '核对本周发票')
    assert.match(await page.locator('.automations-run').first().innerText(), /核对发票.*已停止/s)
  })

  check('reopening an edited draft can stop its original trial without sharing it with another draft', async (page) => {
    await enterFromSidebar(page)
    const open = page.getByRole('button', { name: '新建任务', exact: true })
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    const stop = dialog.getByRole('button', { name: '停止', exact: true })
    await open.click()
    await content.fill('核对发票')
    await dialog.getByRole('button', { name: '试运行' }).click()
    await stop.waitFor()
    await content.fill('核对本周发票')
    await page.keyboard.press('Escape')

    await page.locator('.automations-template', { hasText: '每日单词' }).click()
    await dialog.waitFor()
    assert.equal(await stop.count(), 0)
    await page.keyboard.press('Escape')
    await open.click()
    assert.equal(await content.inputValue(), '核对本周发票')
    assert.equal(await stop.count(), 1)
    assert.match(await dialog.locator('.automations-trial-result').innerText(), /修改前/)
    await stop.click()
    await dialog.getByText(/试运行已停止/).waitFor()
    assert.match(await page.locator('.automations-run').first().innerText(), /核对发票.*已停止/s)
  })

  check('clicking try out again and again runs it once and keeps saying it is running', async (page) => {
    await openPage()
    const runs = page.locator('.automations-run')
    const before = await runs.count()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    const tryOut = dialog.getByRole('button', { name: '试运行' })
    await content.fill('试一次')
    for (let click = 0; click < 5; click += 1) {
      await tryOut.click()
      await page.getByRole('status').getByText('正在试运行').waitFor()
      await page.waitForFunction(() => !document.querySelector('.automations-try').disabled)
    }
    // 不带按钮的提示排在带「取消」的后面，要等这条收走才看得出后面有没有排着别的。
    await page.waitForFunction(() => !document.querySelector('.xm-toast')?.textContent.includes('正在试运行'))
    assert.equal(await page.locator('.xm-toast').count(), 0)
    assert.equal(await runs.count(), before + 1)

    // 内容改过就不是同一次了，照旧说清上一次还没结束。
    await content.fill('换个内容')
    await tryOut.click()
    await page.getByText('上一次还没结束').waitFor()
    assert.equal(await runs.count(), before + 1)

    // 停下以后再点，是新的一次。
    await content.fill('试一次')
    await tryOut.click()
    await page.getByRole('button', { name: '取消' }).click()
    await page.getByRole('status').getByText('已停止').waitFor()
    await tryOut.click()
    await page.getByRole('status').getByText('正在试运行').waitFor()
    assert.equal(await runs.count(), before + 2)
  })

  check('a damaged file is only put aside when the customer asks to start over', async (page) => {
    await openPage()
    await visit(page, `${page.url()}&damaged`, '.automations')
    await page.getByText('之前的自动任务和执行记录会看不到').waitFor()
    assert.equal(await page.locator('.automations-card').count(), 0)
    await page.getByRole('button', { name: '重新开始' }).click()
    const question = page.getByRole('dialog', { name: '重新开始自动任务' })
    assert.equal(await question.count(), 1)
    assert.match(await question.innerText(), /自动任务和执行记录/)
    assert.equal(await question.getByRole('button', { name: '取消' }).evaluate(button => button === document.activeElement), true)
    await page.keyboard.press('Escape')
    await page.getByText('之前的自动任务和执行记录会看不到').waitFor()
    await page.getByRole('button', { name: '重新开始' }).click()
    await question.getByRole('button', { name: '取消' }).click()
    await page.getByText('之前的自动任务和执行记录会看不到').waitFor()
    await page.getByRole('button', { name: '重新开始' }).click()
    await question.getByRole('button', { name: '确认重新开始' }).click()
    await page.getByText('暂无自动任务').waitFor()
  })

  check('tasks that a newer version wrote can only be opened by updating', async (page) => {
    await openPage()
    await visit(page, `${page.url()}&newer`, '.automations')
    await page.getByRole('status').getByText('请更新星芒 AI').waitFor()
    assert.deepEqual(await page.locator('.automations').getByRole('button').allInnerTexts(), ['前往更新'])
  })

  /** 用正式入口另开一页，用完关掉。 */
  async function withHost(shared, run, platform = 'windows') {
    await openPage()
    const page = await shared.context().browser().newPage({ viewport: { width: 1200, height: 760 } })
    try {
      const origin = new URL(shared.url()).origin
      await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      await page.addInitScript(installFakeHost, platform)
      await visit(page, '/xingmang/panels/host/index.html', '.xm-sidebar')
      const entry = page.getByRole('button', { name: /^自动任务/ }).first()
      await entry.waitFor()
      await run(page, entry)
    } finally {
      await page.close()
    }
  }

  check('the Mac task editor warns about unattended work without Windows-only reads', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await entry.click()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByRole('button', { name: 'DeepSeek' }).click()
    await page.getByRole('menuitemradio', { name: 'Codex' }).click()
    await dialog.getByText('修改文件、运行命令前会先询问，无人确认时会停下等待。', { exact: true }).waitFor()
    for (const name of ['创建', '试运行', '关闭']) {
      const box = await dialog.getByRole('button', { name, exact: true }).boundingBox()
      assert.ok(box.y >= 0 && box.y + box.height <= 560, name)
    }
  }, 'macos'))

  check('picking a folder for a recommendation leaves the handwritten draft and its folder intact', (shared) => withHost(shared, async (page, entry) => {
    await entry.click()
    const open = page.getByRole('button', { name: '新建任务', exact: true })
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const title = dialog.getByRole('textbox', { name: '任务名称' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    const choose = dialog.getByRole('button', { name: '选择文件夹' })
    await open.click()
    await title.fill('核对订单')
    await content.fill('每天检查未发货的订单')
    await page.evaluate(() => { window.newFolder = { folderId: 'orders', displayName: '订单目录' } })
    await choose.click()
    await dialog.getByText('订单目录').waitFor()
    await page.keyboard.press('Escape')

    await page.locator('.automations-template', { hasText: '磁盘清理' }).click()
    await page.evaluate(() => { window.newFolder = { folderId: 'downloads', displayName: '下载目录' } })
    await choose.click()
    await dialog.getByText('下载目录').waitFor()
    await page.keyboard.press('Escape')

    await open.click()
    assert.equal(await title.inputValue(), '核对订单')
    assert.equal(await content.inputValue(), '每天检查未发货的订单')
    assert.equal(await dialog.getByText('订单目录').count(), 1)
    assert.equal(await dialog.getByText('下载目录').count(), 0)
  }))

  check('a delayed trial receipt reaches the reopened draft and only stops its own run', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const api = window.xingmangUi.domains.forSession(1).automations
      const run = { ...sampleOverview.runs[1], taskId: null, trigger: 'trial', runId: 'delayed', status: 'running', costLabel: null }
      window.newFolder = { folderId: 'orders', displayName: '订单目录' }
      api.tryTask = () => new Promise((resolve) => { window.acceptTrial = () => resolve({ ok: true, data: run }) })
      api.stopRun = async ({ runId }) => {
        window.stoppedTrial = runId
        return { ok: true, data: { ...run, status: 'stopped' } }
      }
    })
    await entry.click()
    const open = page.getByRole('button', { name: '新建任务', exact: true })
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    await open.click()
    await content.fill('检查订单')
    await dialog.getByRole('button', { name: '选择文件夹' }).click()
    await dialog.getByText('订单目录').waitFor()
    await dialog.getByRole('button', { name: '试运行' }).click()
    await content.fill('检查新订单')
    await page.keyboard.press('Escape')
    await open.click()
    await page.evaluate(() => window.acceptTrial())
    await page.getByText('正在试运行', { exact: true }).waitFor()
    assert.equal(await content.inputValue(), '检查新订单')
    assert.equal(await dialog.getByText('订单目录').count(), 1)
    const stop = dialog.getByRole('button', { name: '停止', exact: true })
    assert.equal(await stop.count(), 1)
    await stop.click()
    await dialog.getByText(/试运行已停止/).waitFor()
    assert.equal(await page.evaluate(() => window.stoppedTrial), 'delayed')
  }, 'macos'))

  check('reopening a draft stops the version retried from history without sending again', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const api = window.xingmangUi.domains.forSession(1).automations
      const trials = new Map()
      let report
      api.subscribe = (listener) => {
        report = () => listener({ type: 'overview-changed', overview: { ...sampleOverview, runs: [...trials.values()] } })
        return () => {}
      }
      window.trialActions = []
      function update(runId, status, title) {
        const prior = trials.get(runId)
        const run = {
          ...sampleOverview.runs[1], taskId: null, trigger: 'trial', runId, status, costLabel: null,
          title: title ?? prior.title, resume: status === 'stopped' ? 'retry' : null,
          requestCount: (prior?.requestCount ?? 0) + (status === 'running' ? 1 : 0),
        }
        trials.set(runId, run)
        window.trialActions.push([status, runId])
        report()
        return { ok: true, data: run }
      }
      api.tryTask = async ({ draft }) => update('trial-' + (trials.size + 1), 'running', draft.content)
      api.stopRun = async ({ runId }) => update(runId, 'stopped')
      api.continueRun = async ({ runId }) => update(runId, 'running')
    })
    await entry.click()
    const open = page.getByRole('button', { name: '新建任务', exact: true })
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    const stop = dialog.getByRole('button', { name: '停止', exact: true })
    await open.click()
    for (const text of ['核对发票', '整理订单']) {
      await content.fill(text)
      await dialog.getByRole('button', { name: '试运行' }).click()
      await stop.click()
      await dialog.getByText('试运行已停止', { exact: true }).waitFor()
    }
    await content.fill('核对发票')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '重试 核对发票' }).click()
    await page.locator('.automations-run', { hasText: '核对发票' }).getByText('进行中').waitFor()
    await open.click()
    assert.equal(await content.inputValue(), '核对发票')
    assert.equal(await dialog.locator('.automations-trial-result').innerText(), '试运行中')
    await stop.click()
    await dialog.getByText('试运行已停止', { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.trialActions), [
      ['running', 'trial-1'], ['stopped', 'trial-1'], ['running', 'trial-2'], ['stopped', 'trial-2'],
      ['running', 'trial-1'], ['stopped', 'trial-1'],
    ])
  }))

  check('a repeated trial shows a confirmed send failure and retries on the first click', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const api = window.xingmangUi.domains.forSession(1).automations
      const queued = { ...sampleOverview.runs[1], taskId: null, title: '核对订单', trigger: 'trial', status: 'queued', requestCount: 0, costLabel: null }
      // 同一编号只返回原记录。发送中先记一次，确认没发出去再扣回去。
      window.trials = new Map()
      api.tryTask = async ({ clientRequestId }) => {
        if (!window.trials.has(clientRequestId)) window.trials.set(clientRequestId, { ...queued, runId: clientRequestId })
        return { ok: true, data: window.trials.get(clientRequestId) }
      }
      api.subscribe = (listener) => {
        window.reportTrial = (change) => {
          const [trial] = window.trials.values()
          window.trials.set(trial.runId, { ...trial, ...change })
          listener({ type: 'overview-changed', overview: { ...sampleOverview, runs: [...window.trials.values()] } })
        }
        return () => {}
      }
    })
    await entry.click()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const tryOut = dialog.getByRole('button', { name: '试运行' })
    const stop = dialog.getByRole('button', { name: '停止', exact: true })
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('核对订单')
    await tryOut.click()
    await stop.waitFor()
    await page.evaluate(() => window.reportTrial({ status: 'running', requestCount: 1 }))
    await dialog.getByText('试运行中').waitFor()
    await tryOut.click()
    await page.evaluate(() => window.reportTrial({ status: 'failed', failureReason: 'network', requestCount: 0, resume: 'retry' }))
    await page.locator('.automations-run').getByText('网络中断').waitFor()
    assert.equal(await page.evaluate(() => window.trials.size), 1)
    assert.match(await dialog.innerText(), /试运行未完成，网络中断/)
    assert.equal(await stop.count(), 0)
    await tryOut.click()
    await stop.waitFor()
    assert.equal(await page.evaluate(() => window.trials.size), 2)
  }))

  check('an empty trial does not send or present the last success as the result of new text', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      window.trialContents = []
      window.xingmangUi.domains.forSession(1).automations.tryTask = async ({ draft }) => {
        window.trialContents.push(draft.content)
        return { ok: true, data: { ...sampleOverview.runs[1], taskId: null, runId: 'done', trigger: 'trial', summary: '已整理十份订单' } }
      }
    })
    await entry.click()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    const tryOut = dialog.getByRole('button', { name: '试运行' })
    await content.fill('整理订单')
    await tryOut.click()
    await dialog.getByText(/试运行已完成，已整理十份订单/).waitFor()
    await content.fill('')
    await tryOut.click()
    assert.equal(await content.evaluate((field) => field === document.activeElement), true)
    for (const text of ['', '核对发票']) {
      if (text) await content.fill(text)
      assert.doesNotMatch(await dialog.innerText(), /已完成|已整理十份订单/)
    }
    assert.deepEqual(await page.evaluate(() => window.trialContents), ['整理订单'])
  }))

  check('a reopened new task uses its original folder and shows the result of just its own trial', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const api = window.xingmangUi.domains.forSession(1).automations
      window.newFolder = { folderId: 'chosen-folder', displayName: '本周订单' }
      const trial = { ...sampleOverview.runs[0], taskId: null, runId: 'this-trial', trigger: 'trial', status: 'running', summary: '' }
      api.subscribe = (listener) => {
        window.finishTrial = () => listener({
          type: 'overview-changed',
          overview: { ...sampleOverview, runs: [
            { ...trial, runId: 'another-trial', status: 'completed', summary: '别的任务' },
            { ...trial, status: 'completed', summary: '已整理十份订单' },
          ] },
        })
        return () => {}
      }
      api.tryTask = async ({ draft }) => {
        window.trialDraft = draft
        return { ok: true, data: trial }
      }
    })
    await entry.click()
    const open = page.getByRole('button', { name: '新建任务', exact: true })
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await open.click()
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('整理订单')
    await dialog.getByRole('button', { name: '选择文件夹' }).click()
    await dialog.getByText('本周订单').waitFor()
    await page.keyboard.press('Escape')
    await open.click()
    await dialog.getByText('已恢复未完成的内容').waitFor()
    assert.equal(await dialog.getByText('本周订单').count(), 1)
    await dialog.getByRole('button', { name: '试运行' }).click()
    const stop = dialog.getByRole('button', { name: '停止', exact: true })
    await stop.waitFor()
    const draft = await page.evaluate(() => window.trialDraft)
    assert.equal(draft.folderId, 'chosen-folder')
    assert.equal('folder' in draft, false)
    await page.evaluate(() => window.finishTrial())
    await dialog.getByText(/已整理十份订单/).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /别的任务/)
    assert.equal(await stop.count(), 0)
    // 重开后目录可能已被移走。第二次没能运行，不能还把上次的成功留在这里。
    await page.evaluate(() => {
      window.xingmangUi.domains.forSession(1).automations.tryTask = async () => ({
        ok: false, error: { code: 'INVALID_INPUT', customerMessage: '文件夹找不到了，请重新选择。', retryable: false },
      })
    })
    await dialog.getByRole('button', { name: '试运行' }).click()
    await page.locator('.xm-toast', { hasText: '文件夹找不到了' }).waitFor()
    assert.match(await dialog.innerText(), /文件夹找不到了/)
    assert.doesNotMatch(await dialog.innerText(), /已整理十份订单/)
  }, 'macos'))

  check('a missing automation folder can be rebound without losing the task or falling back to a default folder', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(() => { window.lostFolder = true })
    await entry.click()
    await page.locator('.automations-card').first().waitFor()
    assert.equal(await page.getByText('请重新选择文件夹').count(), 1)
    await page.getByRole('button', { name: /^编辑 昨日订单检查/ }).click()
    const editor = page.getByRole('dialog', { name: '编辑任务' })
    const choose = editor.getByRole('button', { name: '重新选择文件夹' })
    await choose.click()
    await editor.getByRole('button', { name: '试运行' }).click()
    await editor.getByRole('button', { name: '保存' }).click()
    assert.equal(await page.evaluate(() => !!window.triedToRun || !!window.savedTask), false)
    await page.evaluate(() => { window.newFolder = { folderId: 'selected', displayName: '订单' } })
    await choose.click()
    await editor.getByText('订单', { exact: true }).waitFor()
    await editor.getByRole('button', { name: '保存' }).click()
    await editor.waitFor({ state: 'hidden' })
    const saved = await page.evaluate(() => window.savedTask)
    assert.equal(saved.draft.folderId, 'selected')
    assert.equal(saved.taskId, 'order')
    assert.equal(saved.draft.title, '昨日订单检查')
  }))

  check('a restored task has one copy and accepts more typing only after the field is focused', (shared) => withHost(shared, async (page, entry) => {
    await entry.click()
    const open = page.getByRole('button', { name: '新建任务', exact: true })
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    const sentence = '整理订单 📋'
    await open.click()
    await content.fill(sentence)
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await open.click()
    await dialog.getByText('已恢复未完成的内容').waitFor()
    assert.equal(await content.inputValue(), sentence)
    // 刚点完新建就再次输入，不能悄悄拼到恢复的旧稿上。主动点进内容后允许写两遍。
    await page.keyboard.insertText(sentence)
    assert.equal(await content.inputValue(), sentence)
    await content.focus()
    await content.press('End')
    await page.keyboard.insertText(sentence)
    await page.keyboard.press('Escape')
    await open.click()
    assert.equal(await content.inputValue(), sentence.repeat(2))
  }))

  check('an open task card rereads the next month-end time without running the task', (shared) => withHost(shared, async (page, entry) => {
    const time = await page.evaluate(() => {
      window.monthEndPlan = true
      return new Date(2027, 0, 31, 19, 59).getTime()
    })
    await page.clock.install({ time })
    await entry.click()
    const card = page.locator('.automations-card')
    await card.getByText('下次计划 1 月 31 日 20:00').waitFor()
    await page.clock.fastForward(65_000)
    await card.getByText('下次计划 2 月 28 日 20:00').waitFor()
    assert.equal(await page.evaluate(() => !!(window.triedToCreate || window.triedToRun)), false)
  }))

  check('the AI picker offers installation before submission and keeps the new task on return', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(() => { window.missingTools = true })
    await entry.click()
    await page.locator('.automations-empty').getByRole('button', { name: '新建任务' }).click()
    const editor = page.getByRole('dialog', { name: '新建任务' })
    const title = editor.getByRole('textbox', { name: '任务名称' })
    const content = editor.getByRole('textbox', { name: '任务内容' })
    await title.fill('月末整理')
    await content.fill('列出待处理的订单')
    await editor.getByRole('button', { name: '暂无可用 AI' }).click()
    const menu = page.getByRole('menu', { name: '暂无可用 AI' })
    await menu.waitFor()
    const install = menu.getByRole('menuitem', { name: '去安装' })
    assert.equal(await install.count(), 1)
    await install.click()
    await page.locator('.agents-page').waitFor()
    await page.evaluate(() => { window.missingTools = false })
    await entry.click()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    await editor.getByText('已恢复未完成的内容').waitFor()
    assert.equal(await title.inputValue(), '月末整理')
    assert.equal(await content.inputValue(), '列出待处理的订单')
    assert.equal(await page.evaluate(() => !!(window.triedToCreate || window.triedToRun)), false)
  }))

  check('the empty state opens the editor and the install link keeps the draft without creating a task', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(() => { window.missingTools = true })
    await entry.click()
    const empty = page.locator('.automations-empty')
    await empty.waitFor()
    const start = empty.getByRole('button', { name: '新建任务' })
    assert.equal(await start.count(), 1)
    await start.click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const title = dialog.getByRole('textbox', { name: '任务名称' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    await title.fill('检查本周的清单 📝')
    await content.fill('周一整理一次')
    await dialog.getByRole('radio', { name: '每周', exact: true }).click()
    await dialog.getByRole('button', { name: '推后 30 分钟' }).click()
    await dialog.getByRole('button', { name: '创建' }).click()
    assert.equal(await page.evaluate(() => !!window.triedToCreate), false)
    await dialog.getByText('请先安装 DeepSeek、Codex 或 Claude Code 中的一个').waitFor()
    await dialog.getByRole('button', { name: '去安装' }).click()
    await page.locator('.agents-page').waitFor()
    await page.evaluate(() => { window.missingTools = false })
    await entry.click()
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    await dialog.getByText('已恢复未完成的内容').waitFor()
    assert.equal(await title.inputValue(), '检查本周的清单 📝')
    assert.equal(await content.inputValue(), '周一整理一次')
    assert.equal(await dialog.getByRole('radio', { name: '每周', exact: true }).getAttribute('aria-checked'), 'true')
    await dialog.getByText('9:30', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '去安装' }).count(), 0)
    assert.equal(await page.evaluate(() => !!window.triedToCreate), false)
  }))

  check('mixed AI failures explain what to install without creating or running the draft', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(() => {
      window.toolProblems = ['当前对话工具尚未安装或缺少运行文件，请先完成安装。', '当前账号没有可供这个工具使用的模型。', '请在星芒里重新安装 Claude Code。']
    })
    await entry.click()
    const open = page.getByRole('button', { name: '新建任务', exact: true }).first()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    const content = dialog.getByRole('textbox', { name: '任务内容' })
    await open.click()
    await content.fill('整理本周订单')
    await dialog.getByRole('button', { name: '试运行' }).click()
    const notice = dialog.getByRole('status')
    assert.equal(await notice.count(), 1)
    const details = await notice.innerText()
    assert.match(details, /DeepSeek 未安装或缺少运行文件/)
    assert.match(details, /Codex 在当前账号下没有可用模型/)
    assert.match(details, /Claude Code 需要重新安装/)
    assert.equal(await page.getByText('请选择 AI', { exact: true }).count(), 0)
    await dialog.getByRole('button', { name: '暂无可用 AI' }).click()
    const tools = page.getByRole('menuitemradio')
    assert.equal(await tools.count(), 3)
    assert.equal(await tools.evaluateAll((items) => items.every((item) => item.disabled)), true)
    await page.keyboard.press('Escape')
    const install = notice.getByRole('button', { name: '去安装' })
    await install.click()
    await page.locator('.agents-page').waitFor()
    await entry.click()
    await open.click()
    assert.equal(await content.inputValue(), '整理本周订单')
    await dialog.getByRole('button', { name: '创建' }).click()
    await install.waitFor()
    assert.equal(await page.evaluate(() => !!(window.triedToCreate || window.triedToRun)), false)
  }))

  check('unavailable AI without an installation problem leads to tool details instead', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(() => {
      window.toolProblems = ['网络中断', '当前账号与这个工具没有共同可用的模型。', null]
    })
    await entry.click()
    await page.locator('.automations-empty').getByRole('button', { name: '新建任务' }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByRole('textbox', { name: '任务内容' }).fill('整理周报')
    await dialog.getByRole('button', { name: '创建' }).click()
    assert.equal(await dialog.getByRole('status').count(), 1)
    const details = await dialog.getByRole('status').innerText()
    assert.match(details, /DeepSeek 网络中断/)
    assert.match(details, /Codex 在当前账号下没有可用模型/)
    assert.match(details, /Claude Code 暂不可用/)
    assert.equal(await dialog.getByRole('button', { name: '去安装' }).count(), 0)
    await dialog.getByRole('button', { name: '查看工具' }).click()
    await page.locator('.agents-page').waitFor()
    assert.equal(await page.evaluate(() => !!(window.triedToCreate || window.triedToRun)), false)
  }))

  check('the button beside a newer file opens the update page', (shared) => withHost(shared, async (page, entry) => {
    await page.evaluate(() => { window.newerFile = true })
    await entry.click()
    await page.getByRole('button', { name: '前往更新' }).click()
    await page.getByRole('dialog').getByText('版本更新').first().waitFor()
  }))

  check('only retries with a possible earlier charge carry a warning', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const runs = ['首次余额不足', '未转发', '已转发'].map((title, index) => ({
        ...sampleOverview.runs[0], title, runId: String(index), conversationId: String(index), requestCount: 1,
        status: 'failed', failureReason: index === 0 ? 'insufficient-balance' : 'network', resume: 'retry', mayHaveCharged: index === 2,
      }))
      window.xingmangUi.domains.forSession(1).automations.getOverview = async () => ({ ok: true, data: { ...sampleOverview, runs } })
    })
    await entry.click()
    for (const title of ['首次余额不足', '未转发', '已转发']) {
      const row = page.locator('.automations-run', { hasText: title })
      await row.waitFor()
      assert.deepEqual(await row.getByRole('button').allInnerTexts(), ['查看', '重试'])
      const retry = row.getByRole('button', { name: '重试 ' + title })
      assert.equal(await row.getByText('重试可能再次扣费', { exact: true }).count(), title === '已转发' ? 1 : 0)
      assert.equal(await retry.getAttribute('aria-describedby') !== null, title === '已转发')
    }
  }))

  check('viewing a failed run opens its own conversation without retrying at the smallest size', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const { createFakeConversation, createFakeMessage } = await import('/xingmang/panels/host/fake-bridge.ts')
      const api = window.xingmangUi.domains.forSession(1).automations
      const failed = { ...sampleOverview.runs.find(run => run.status === 'failed'), title: '周报', resume: 'retry', conversationId: 'weekly' }
      window.taskActions = []
      api.getOverview = async () => ({ ok: true, data: { ...sampleOverview, runs: [sampleOverview.runs[1], failed] } })
      api.continueRun = async () => { window.taskActions.push('sent') }
      window.xingmangUi.chat.getConversation = async ({ conversationId }) => ({
        ok: true, data: createFakeConversation(conversationId, { messages: [createFakeMessage('a', 't', 'assistant', `原对话内容 ${conversationId}`)] }),
      })
    })
    await entry.click()
    const row = page.locator('.automations-run', { hasText: '周报' })
    await row.waitFor()
    assert.deepEqual(await row.getByRole('button').allInnerTexts(), ['查看', '重试'])
    await row.getByText('重试可能再次扣费', { exact: true }).waitFor()
    assert.equal(await row.evaluate((item) => item.scrollWidth <= item.clientWidth), true)
    await row.getByRole('button', { name: '查看 周报' }).click()
    await page.getByText('原对话内容 weekly', { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.taskActions), [])
  }))

  check('trial timeouts leave the daily schedule enabled and an uncertain result view-only', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const task = { ...sampleOverview.tasks[0], enabled: true, attentionRunId: null, nextRunAt: '2026-12-27T01:00:00.000Z' }
      const runs = ['unconfirmed', 'paused'].map((status) => ({
        ...sampleOverview.runs[0], taskId: task.taskId, title: task.title, trigger: 'trial', runId: status, status,
        pauseReason: 'ran-too-long', resume: status === 'paused' ? 'continue' : null, folderName: '日常汇报'.repeat(30),
      }))
      window.xingmangUi.domains.forSession(1).automations.getOverview = async () => ({
        ok: true, data: { ...sampleOverview, tasks: [task], runs, attentionCount: 0 },
      })
    })
    await entry.click()
    await page.locator('.automations-card').waitFor()
    assert.equal(await page.locator('.automations-card .automations-attention, .automations-resume').count(), 0)
    const rows = page.locator('.automations-run')
    assert.deepEqual(await rows.locator('.automations-run-state').allInnerTexts(), ['试运行结果未确认', '试运行已停止'])
    assert.deepEqual(await rows.first().getByRole('button').allInnerTexts(), ['查看'])
    assert.deepEqual(await rows.last().getByRole('button').allInnerTexts(), ['查看', '继续'])
    for (const row of await rows.all()) {
      assert.match(await row.locator('small').innerText(), /满 1 小时，计划照常执行/)
      assert.equal(await row.locator('.automations-run-state span span').evaluate((label) => label.scrollWidth <= label.clientWidth), true)
    }
  }))

  check('a model failure that pauses a schedule stays readable at the smallest window size', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const task = { ...sampleOverview.tasks[0], enabled: true, attentionRunId: 'last', pause: { id: 'hold', reason: 'failed-repeatedly' } }
      const run = {
        ...sampleOverview.runs[0], taskId: task.taskId, runId: 'last', trigger: 'schedule', status: 'paused',
        pauseReason: 'failed-repeatedly', failureReason: 'model-unavailable', resume: 'continue',
      }
      window.xingmangUi.domains.forSession(1).automations.getOverview = async () => ({
        ok: true, data: { ...sampleOverview, tasks: [task], runs: [run] },
      })
    })
    await entry.click()
    await page.locator('.automations-card').waitFor()
    const hint = '这个模型暂时用不了，换一个模型试试'
    assert.ok((await page.locator('.automations-card').innerText()).includes(hint))
    const state = page.locator('.automations-run-state span span')
    assert.equal(await state.innerText(), `连续 3 次未完成，已暂停。${hint}`)
    assert.equal(await state.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight), true)
    assert.deepEqual(await page.locator('.automations-run').getByRole('button').allInnerTexts(), ['查看', '继续'])
  }))

  check('resuming a paused schedule never retries its unconfirmed run', (shared) => withHost(shared, async (page, entry) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await page.evaluate(async () => {
      const { sampleOverview } = await import('/xingmang/panels/fixtures/automations.ts')
      const api = window.xingmangUi.domains.forSession(1).automations
      const task = { ...sampleOverview.tasks[0], taskId: 'scheduled', enabled: true, attentionRunId: 'last', pause: { id: 'hold', reason: 'ran-too-long' } }
      const run = { ...sampleOverview.runs[0], runId: 'last', taskId: task.taskId, status: 'unconfirmed', pauseReason: 'ran-too-long', resume: null }
      const overview = { ...sampleOverview, tasks: [task], runs: [run] }
      window.taskActions = []
      api.getOverview = async () => ({ ok: true, data: overview })
      api.continueRun = async () => { window.taskActions.push('sent') }
      api.setEnabled = async (input) => {
        window.taskActions.push(input)
        return { ok: true, data: { ...task, pause: undefined, attentionRunId: null } }
      }
    })
    await entry.click()
    await page.locator('.automations-card').waitFor()
    assert.deepEqual(await page.locator('.automations-run').getByRole('button').allInnerTexts(), ['查看'])
    const resume = page.getByRole('button', { name: /^继续计划/ })
    assert.equal(await resume.count(), 1)
    await resume.click()
    await page.getByText('已继续计划，从下次开始执行').waitFor()
    assert.deepEqual(await page.evaluate(() => window.taskActions), [{ taskId: 'scheduled', enabled: true, resumePauseId: 'hold' }])
  }))

  check('a new task left unfinished survives a renewed or expired login of the same person, and never reaches another', (shared) => withHost(shared, async (page, entry) => {
    const text = page.getByRole('dialog', { name: '新建任务' }).getByRole('textbox', { name: '任务内容' })
    const openNew = async () => {
      if (await page.locator('.automations-card').count() === 0) await entry.click()
      await page.getByRole('button', { name: '新建任务', exact: true }).click()
      await text.waitFor()
    }
    const close = async () => {
      await page.keyboard.press('Escape')
      await text.waitFor({ state: 'detached' })
    }
    const goHome = async () => {
      await page.getByRole('button', { name: '首页' }).first().click()
      await page.locator('.automations').waitFor({ state: 'detached' })
    }
    await openNew()
    await page.evaluate(() => { window.newFolder = { folderId: 'orders', displayName: '昨天的订单目录' } })
    await page.getByRole('button', { name: '选择文件夹' }).click()
    const selected = page.getByRole('dialog').getByText('昨天的订单目录')
    await selected.waitFor()
    await text.fill('整理昨天的订单')
    await close()
    await goHome()
    await page.evaluate(() => { window.signInAs(7, 2) })
    await openNew()
    assert.equal(await text.inputValue(), '整理昨天的订单')
    assert.equal(await selected.count(), 1)

    // 填写窗口开着时过期，去登录页那边登回来，整页换过一次。
    await text.fill('整理昨天和今天的订单')
    await page.evaluate(() => { window.expireLogin(2) })
    await page.getByRole('button', { name: /忘记密码/ }).click()
    await page.locator('.automations').waitFor({ state: 'detached' })
    await page.evaluate(() => { window.signInAs(7, 3) })
    await openNew()
    assert.equal(await text.inputValue(), '整理昨天和今天的订单')
    assert.equal(await selected.count(), 1)

    await close()
    await page.evaluate(() => { window.signInAs(8, 4) })
    await openNew()
    assert.equal(await selected.count(), 0)
    assert.equal(await text.inputValue(), '')
    await close()
    await page.evaluate(() => { window.signInAs(7, 5) })
    await openNew()
    assert.equal(await text.inputValue(), '')
  }))

  check('a folder can be chosen and removed, and an AI that is not installed cannot be picked', async (page) => {
    await enterFromSidebar(page)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByRole('button', { name: '选择文件夹' }).click()
    await dialog.getByText('店铺资料').waitFor()
    await dialog.getByRole('button', { name: '移除文件夹' }).click()
    await dialog.getByRole('button', { name: 'DeepSeek' }).click()
    const menu = page.getByRole('menu', { name: '选择 AI' })
    assert.equal(await menu.getByRole('menuitemradio', { name: /Grok/ }).isDisabled(), true)
    await menu.getByRole('menuitemradio', { name: 'Codex' }).click()
    assert.equal(await dialog.getByRole('button', { name: 'Codex' }).count(), 1)
  })
}
