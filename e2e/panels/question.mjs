import assert from 'node:assert/strict'

// 两段对话故意给出相同的题号、请求号、轮次和题目，只有对话编号不同。
function installQuestionHost() {
  if (location.search !== '?question-drafts' && location.search !== '?question-late') return
  const ok = (data) => ({ ok: true, data })
  const sample = import('/xingmang/panels/host/fake-bridge.ts')
  const quiet = () => () => undefined
  const service = (known) => new Proxy({ subscribe: quiet, ...known }, {
    get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '暂不可用' } })),
  })
  const details = sample.then(({ createFakeConversation, createFakeMessage }) => ['甲', '乙'].map((conversationId) => createFakeConversation(conversationId, {
    title: conversationId + '的通知',
    runState: 'awaiting-answer', activeTurnId: 'turn', hasPendingRequest: true,
    messages: [createFakeMessage('prior', 'turn', 'user', '写一份通知')],
    pendingRequest: {
      kind: 'question', conversationId, requestId: 'ask', turnId: 'turn', sessionRevision: 1,
      questions: [
        { id: 'format', question: '选格式', multiSelect: true, allowFreeText: true, options: [{ label: '图片' }, { label: '文档' }] },
        { id: 'private', question: '保密内容', secretInput: true, multiSelect: false, options: [] },
        { id: 'name', question: '落款', multiSelect: false, options: [] },
      ],
    },
  })))
  if (location.search === '?question-late') void details.then(([first]) => {
    first.runState = 'idle'
    first.activeTurnId = null
    first.hasPendingRequest = false
    first.pendingRequest = null
    first.messages.push({
      ...first.messages[0], messageId: 'record', role: 'system', content: '',
      question: { state: 'skipped', requestId: 'ask', items: [{ question: '落款', selected: [] }] },
    })
  })
  const listeners = new Set()
  window.removeQuestionConversation = (conversationId, sessionRevision = 1) => {
    for (const listener of listeners) listener({ type: 'conversation-removed', sessionRevision, conversationId })
  }
  window.questionWrites = []
  window.questionActivity = []
  window.xingmangUi = {
    account: service({ getSession: async () => ok((await sample).createFakeSession()) }),
    window: service({
      getState: async () => ok((await sample).fakeWindowState),
      reportReady: async ({ busy }) => { window.questionActivity.push(busy); return ok({ recorded: true }) },
    }),
    billing: service({}), recovery: service({}),
    chat: service({
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      async listProviders() {
        const { createFakeProvider, createFakeCatalog } = await sample
        return ok(createFakeCatalog([createFakeProvider('codex')]))
      },
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [] }),
      listConversations: async () => ok({ items: await details, nextCursor: null }),
      getConversation: async ({ conversationId }) => ok(structuredClone((await details).find(item => item.conversationId === conversationId))),
      async sendMessage({ conversationId, text }) {
        const item = (await details).find(item => item.conversationId === conversationId)
        item.messages.push((await sample).createFakeMessage('next', 'next-turn', 'user', text))
        return ok({ accepted: true, conversationId, turnId: 'next-turn', userMessageId: 'next' })
      },
      saveDraft: async (draft) => { window.questionWrites.push(draft); return ok({ kept: true }) },
      respondInteractiveRequest: async (answer) => { window.questionWrites.push(answer); return ok(null) },
    }),
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
  }
}

export default function register({ check, open, visit }) {
  const openQuestion = (scenario) => open(scenario, '.question')
  const focused = (locator) => locator.evaluate((element) => element === document.activeElement)

  async function openFirst(page) {
    await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
    await page.locator('.history-open').filter({ hasText: '甲的通知' }).click()
  }

  check('a new message retires the abandoned late answer and lets the window idle', async (page) => {
    await page.addInitScript(installQuestionHost)
    await visit(page, '/xingmang/panels/host/index.html?question-late', '.composer-model-bar .model')
    await openFirst(page)
    const reopen = page.getByRole('button', { name: '补充回答' })
    await reopen.click()
    await page.locator('.question input').fill('草稿')
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await openFirst(page)
    await reopen.waitFor()
    assert.deepEqual(await page.evaluate(() => window.questionActivity), [false, true])
    const composer = page.locator('.conversation textarea')
    await composer.fill('另发一条')
    await composer.press('Enter')
    await page.locator('.conversation-turn[data-turn="next-turn"]').waitFor()
    assert.equal(await reopen.count(), 0)
    assert.equal(await page.evaluate(() => window.questionActivity.at(-1)), false)
  })

  check('removing the right conversation lets the window idle after switching pages', async (page) => {
    await page.addInitScript(installQuestionHost)
    await visit(page, '/xingmang/panels/host/index.html?question-drafts', '.composer-model-bar .model')
    await openFirst(page)
    await page.locator('.question input').fill('待答')
    await page.locator('.xm-sidebar').getByRole('button', { name: '首页', exact: true }).click()
    await page.locator('.question').waitFor({ state: 'detached' })
    await page.evaluate(() => {
      window.removeQuestionConversation('乙')
      window.removeQuestionConversation('甲', 0)
    })
    assert.deepEqual(await page.evaluate(() => window.questionActivity), [false, true])
    await page.evaluate(() => window.removeQuestionConversation('甲'))
    assert.deepEqual(await page.evaluate(() => window.questionActivity), [false, true, false])
  })

  check('question drafts follow the conversation and current step without retaining private answers', async (page) => {
    await page.addInitScript(installQuestionHost)
    await visit(page, '/xingmang/panels/host/index.html?question-drafts', '.composer-model-bar .model')
    async function select(title) {
      await page.locator('.xm-sidebar').getByRole('button', { name: '历史对话' }).click()
      await page.locator('.history-open').filter({ hasText: title }).click()
      await page.locator('.question').waitFor()
    }
    const step = (index) => page.locator('.question-steps button').nth(index)
    const option = page.getByRole('checkbox', { name: /图片/ })
    const input = page.locator('.question input')
    await select('甲的通知')
    await option.click()
    await input.fill('再附一份表格')
    await step(1).click()
    await input.fill('不应带回来')
    await step(2).click()
    await input.fill('编辑部')
    await select('乙的通知')
    assert.equal(await option.getAttribute('aria-checked'), 'false')
    assert.equal(await input.inputValue(), '')
    await input.fill('乙的文字')
    await select('甲的通知')
    assert.equal(await step(2).getAttribute('aria-current'), 'step')
    assert.equal(await input.inputValue(), '编辑部')
    await step(1).click()
    assert.equal(await input.inputValue(), '')
    await step(0).click()
    assert.equal(await option.getAttribute('aria-checked'), 'true')
    assert.equal(await input.inputValue(), '再附一份表格')
    await select('乙的通知')
    assert.equal(await input.inputValue(), '乙的文字')
    assert.deepEqual(await page.evaluate(() => window.questionWrites), [])
  })

  check('a question is answered from the keyboard, and keys typed before the card has focus are ignored', async (page) => {
    await openQuestion('AI提问01_单选')
    const card = page.locator('.question')
    assert.equal(await focused(card), true)
    await page.keyboard.press('2')
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('.question-option[aria-checked="true"]').count(), 0)

    await page.locator('.question-option').first().focus()
    await page.keyboard.press('2')
    assert.equal(await page.locator('.question-option').nth(1).getAttribute('aria-checked'), 'true')
    await page.keyboard.press('ArrowDown')
    assert.equal(await focused(page.locator('.question-option').nth(2)), true)
    await page.keyboard.press('ArrowUp')
    await page.waitForTimeout(500)
    await page.keyboard.press('Enter')
    await page.locator('.question-record', { hasText: 'PDF' }).waitFor()
    // 答完输入框回来，光标也回来。
    await page.locator('.conversation textarea').waitFor()
    assert.equal(await focused(page.locator('.conversation textarea')), true)
  })

  check('several questions move on by themselves, keep earlier answers, and send skipped ones as skipped', async (page) => {
    await openQuestion('AI提问05_仅填写')
    // 示例页是一步步点到第三题的，机器忙时这里会比它快。
    await page.getByText('落款使用哪个名称？').waitFor()
    assert.equal(await page.locator('.question-steps .done').count(), 2)
    await page.locator('.question-steps button').first().click()
    await page.locator('.question-option', { hasText: 'PDF' }).click()
    await page.getByText('落款使用哪个名称？').waitFor()
    await page.waitForTimeout(500)
    await page.getByRole('button', { name: '跳过', exact: true }).click()
    const record = page.locator('.question-record')
    await record.waitFor()
    assert.equal(await record.locator('dl').innerText().then((text) => text.replace(/\s+/g, ' ')), '格式 PDF 内容 放假与返岗日期、值班安排 落款 已跳过')
  })

  check('stopping leaves the question to be answered later as a new message, exactly once', async (page) => {
    await openQuestion('AI提问01_单选')
    await page.locator('.question').getByRole('button', { name: '停止' }).click()
    const reopen = page.getByRole('button', { name: '回答并继续' })
    await reopen.click()
    await page.locator('.question-option', { hasText: '图片' }).click()
    await page.waitForTimeout(500)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.locator('.conversation-turn', { hasText: '通知使用哪种格式：图片' }).waitFor()
    assert.equal(await page.locator('.conversation-turn').count(), 2)
    assert.equal(await reopen.count(), 0)
  })

  check('the buttons of a question stay in reach at 960x560', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    for (const scenario of ['AI提问01_单选', 'AI提问03_多题多选', 'AI提问05_仅填写']) {
      await openQuestion(scenario)
      const boxes = await page.locator('.question .conversation-prompt-actions button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().bottom))
      assert.ok(boxes.every((bottom) => bottom <= 560), `${scenario}：${boxes}`)
      assert.ok(await page.locator('.conversation-view').evaluate((element) => element.clientHeight) >= 60, scenario)
    }
  })
}
