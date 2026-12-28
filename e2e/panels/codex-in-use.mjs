import assert from 'node:assert/strict'

/** Use the production entry point with a local, account-scoped history and no real tool. */
function installChat(mode) {
  const ok = (data) => ({ ok: true, data })
  const fail = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: true } })
  const quiet = () => () => undefined
  const partial = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => fail('UNSUPPORTED', '尚未接入')) })
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const original = setup.then(({ createFakeConversation, createFakeMessage }) => createFakeConversation('original', {
    title: '当前记录', reasoningEffort: 'high', permissionMode: 'auto',
    ...(mode === 'question' ? {
      runState: 'awaiting-answer', activeTurnId: 'previous', hasPendingRequest: true,
      pendingRequest: {
        kind: 'question', conversationId: 'original', requestId: 'request', turnId: 'previous', sessionRevision: 1,
        questions: ['署名', '日期'].map(id => ({ id, question: id, multiSelect: false, allowFreeText: true, options: [] })),
      },
    } : {}),
    messages: [createFakeMessage('prior', 'previous', 'user', '保留的前文')],
  }))
  const state = window.busyChat = { sends: [], copies: [], next: null }
  const listeners = new Set()
  const replacement = async () => {
    const { createFakeProvider, createFakeCatalog } = await setup
    const provider = createFakeProvider('codex')
    return createFakeCatalog([{ ...provider, models: [{ ...provider.models[0], id: 'another', displayName: 'Another' }] }])
  }
  const savedCopy = () => mode === 'reopen' && sessionStorage.getItem('copy')
  if (savedCopy()) state.next = JSON.parse(savedCopy())
  const chat = partial({
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async listProviders() {
      if (savedCopy()) return ok(await replacement())
      const { createFakeProvider, createFakeCatalog } = await setup
      return ok(createFakeCatalog([createFakeProvider('codex')]))
    },
    listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: savedCopy() ? [JSON.parse(sessionStorage.getItem('draft'))] : [] }),
    async saveDraft(draft) {
      if (mode === 'reopen' && draft.conversationId === 'copy') sessionStorage.setItem('draft', JSON.stringify(draft))
      return ok({ kept: true })
    },
    listConversations: async () => ok({ items: [await original, state.next].filter(Boolean), nextCursor: null }),
    async getConversation({ conversationId }) {
      if (conversationId === 'original') return ok(await original)
      if (mode === 'model' || mode === 'reopen') {
        const snapshot = await replacement()
        for (const listener of listeners) listener({ type: 'providers-changed', sessionRevision: 1, snapshot })
      }
      return ok(state.next)
    },
    selectAttachments: async () => ok({ added: [{ attachmentId: 'file1', kind: 'text', name: '清单.txt', sizeBytes: 10 }] }),
    async sendMessage(input) {
      state.sends.push(input)
      if (mode === 'retry-model' && state.sends.length === 1) {
        const snapshot = await replacement()
        for (const listener of listeners) listener({ type: 'providers-changed', sessionRevision: 1, snapshot })
      }
      if (input.conversationId === 'original' && (!['retry', 'retry-model'].includes(mode) || state.sends.length === 1)) return fail('CONVERSATION_IN_USE', '占用')
      const { createFakeMessage } = await setup
      const detail = input.conversationId === 'original' ? await original : state.next
      detail.messages = [...detail.messages, createFakeMessage('asked', 'answer', 'user', input.text), createFakeMessage('reply', 'answer', 'assistant', '已经收到')]
      return ok({ accepted: true, conversationId: input.conversationId, turnId: 'answer', userMessageId: 'asked' })
    },
    async forkConversationToCli(input) {
      state.copies.push(input)
      if (mode === 'fork in progress') await new Promise(resolve => { window.finishCopy = resolve })
      if (mode === 'failed') return fail('CONVERSATION_READ_FAILED', '副本未打开')
      state.next = { ...await original, conversationId: 'copy', title: '新开的记录' }
      if (mode === 'reopen') sessionStorage.setItem('copy', JSON.stringify(state.next))
      for (const listener of listeners) listener({ type: 'conversation-created', sessionRevision: 1, conversation: state.next })
      return ok({ forked: true, originalConversationId: 'original', originalUnchanged: true, forkedSessionRef: 'copy' })
    },
  })
  window.xingmangUi = {
    account: partial({ getSession: async () => ok((await setup).createFakeSession()), subscribe: quiet }),
    window: partial({ getState: async () => ok((await setup).fakeWindowState), subscribe: quiet }),
    billing: partial({ subscribe: quiet }), recovery: partial({}), chat,
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
  }
}

export default function register({ check, visit }) {
  for (const mode of ['question', 'fork in progress']) {
    check(`Codex busy history: reselecting the current conversation preserves the ${mode}`, async (shared) => {
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await page.addInitScript(installChat, mode)
        await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
        const selectOriginal = async () => {
          await page.keyboard.press('Control+k')
          const query = page.locator('.xm-search-input input')
          await query.fill('当前记录')
          await page.getByRole('option', { name: '当前记录' }).click()
          await query.waitFor({ state: 'hidden' })
          await page.getByText('保留的前文').waitFor()
        }
        await selectOriginal()
        if (mode === 'question') {
          const answer = page.getByRole('textbox', { name: '署名' })
          await answer.fill('未提交的答案')
          await selectOriginal()
          assert.equal(await answer.inputValue(), '未提交的答案')
          assert.deepEqual(await page.evaluate(() => window.busyChat.sends), [])
        } else {
          const editor = page.locator('.conversation-composer textarea')
          await editor.fill('按原文继续')
          await editor.press('Enter')
          await page.getByRole('button', { name: '新开一条接着聊' }).click()
          await page.waitForFunction(() => Boolean(window.finishCopy))
          await selectOriginal()
          await page.evaluate(() => window.finishCopy())
          await page.waitForFunction(() => window.busyChat.next !== null)
          assert.deepEqual(await page.evaluate(() => window.busyChat.sends.map(input => input.conversationId)), ['original', 'copy'])
          await page.getByText('已经收到').waitFor()
        }
      } finally {
        await page.close()
      }
    })
  }

  for (const mode of ['fork', 'failed', 'retry', 'search', 'model', 'retry-model', 'reopen']) {
    check(`Codex busy history: ${mode} preserves the question, attachment and selected options`, async (shared) => {
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await page.addInitScript(installChat, mode)
        await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
        const button = (name) => page.getByRole('button', { name, exact: true })
        const history = page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' })
        const openSource = async () => {
          await history.click()
          await page.locator('.history-open').filter({ hasText: '当前记录' }).click()
          await page.getByText('保留的前文').waitFor()
        }
        await openSource()
        if (mode !== 'reopen') {
          await button('添加内容').click()
          await page.getByRole('menuitem', { name: /^上传/ }).click()
          await page.getByText('清单.txt').waitFor()
        }
        const editor = page.locator('.conversation-composer textarea')
        await editor.fill('请接着整理')
        await editor.press('Enter')
        await page.getByText('这段对话正在 Codex 里打开着').waitFor()
        await editor.fill('下一句还没写完')
        const copy = button('新开一条接着聊')
        const retry = button('重试')
        await copy.waitFor()
        await retry.waitFor()
        if (mode === 'retry' || mode === 'retry-model') await retry.click()
        else await copy.evaluate((target) => { target.click(); target.click() })
        if (mode === 'reopen' || mode === 'retry-model') {
          await button('选择模型').waitFor()
          const [first] = await page.evaluate(() => window.busyChat.sends)
          if (mode === 'reopen') {
            await page.reload()
            await history.click()
            await page.locator('.history-open').filter({ hasText: '新开的记录' }).click()
            await button('选择模型').waitFor()
          }
          const draft = mode === 'reopen' ? first.text : '下一句还没写完'
          assert.equal(await editor.inputValue(), draft)
          assert.equal(await button('发送').isDisabled(), true)
          await editor.press('Enter')
          assert.equal(await page.evaluate(() => window.busyChat.sends.length), mode === 'reopen' ? 0 : 1)
          await button('选择模型').click()
          await page.getByText('Another', { exact: true }).click()
          if (mode === 'reopen') await editor.press('Enter')
          else {
            // 重选后是另一次主动点击，先过掉重试按钮原有的一秒防连点。
            await page.waitForTimeout(1050)
            assert.equal(await page.evaluate(() => window.busyChat.sends.length), 1)
            await retry.evaluate(target => { target.click(); target.click() })
          }
          await page.getByText('已经收到').waitFor()
          const after = await page.evaluate(() => window.busyChat.sends)
          assert.equal(after.length, mode === 'reopen' ? 1 : 2)
          assert.deepEqual(after.at(-1), { ...first, modelId: 'another', conversationId: mode === 'reopen' ? 'copy' : 'original', clientRequestId: after.at(-1).clientRequestId })
          if (mode === 'retry-model') assert.equal(await editor.inputValue(), draft)
          return
        }
        if (mode === 'model') {
          await button('选择模型').waitFor()
          assert.equal(await editor.inputValue(), '请接着整理')
          assert.equal(await page.getByText('清单.txt').count(), 1)
          assert.equal(await button('发送').isDisabled(), true)
          await button('选择模型').click()
          await page.getByText('Another', { exact: true }).click()
          assert.equal(await page.evaluate(() => window.busyChat.sends.length), 1)
          await editor.press('Enter')
          await page.getByText('已经收到').waitFor()
          const after = await page.evaluate(() => window.busyChat.sends)
          assert.equal(after.length, 2)
          assert.deepEqual(after[1], { ...after[0], modelId: 'another', conversationId: 'copy', clientRequestId: after[1].clientRequestId })
          await openSource()
        } else if (mode === 'failed') {
          await page.getByText('副本未打开').waitFor()
          await page.getByText('请接着整理').waitFor()
          await page.getByText('清单.txt').waitFor()
          await copy.waitFor()
        } else {
          await page.getByText('已经收到').waitFor()
          await page.getByText('保留的前文').waitFor()
        }
        const { copies, sends } = await page.evaluate(() => window.busyChat)
        assert.deepEqual(copies, mode === 'retry' ? [] : [{ conversationId: 'original' }])
        assert.equal(sends.length, mode === 'failed' ? 1 : 2)
        assert.equal(sends[0].attachments[0].attachmentId, 'file1')
        if (mode === 'retry') assert.deepEqual(sends[1], sends[0])
        if (mode === 'search') {
          const search = async (title, enter) => {
            await page.keyboard.press('Control+k')
            const query = page.locator('.xm-search-input input')
            await query.fill(title)
            const match = page.getByRole('option', { name: title })
            await match.waitFor()
            if (enter) await query.press('Enter')
            else await match.click()
            await query.waitFor({ state: 'hidden' })
            assert.equal(await page.getByText(title, { exact: true }).count(), 1)
            assert.equal(await page.getByText('保留的前文').count(), 1)
          }
          await editor.fill('副本里的草稿')
          await search('当前记录', true)
          assert.equal(await editor.inputValue(), '下一句还没写完')
          assert.equal(await page.getByText('已经收到').count(), 0)
          await search('新开的记录', false)
          assert.equal(await editor.inputValue(), '副本里的草稿')
          assert.equal(await page.getByText('已经收到').count(), 1)
          await search('当前记录', false)
          assert.equal(await editor.inputValue(), '下一句还没写完')
          await editor.press('Enter')
          await page.getByText('这段对话正在 Codex 里打开着').waitFor()
          assert.deepEqual(await page.evaluate(() => window.busyChat.sends.map(({ conversationId }) => conversationId)), ['original', 'copy', 'original'])
          assert.equal(await page.evaluate(() => window.busyChat.sends[2].text), '下一句还没写完')
          return
        }
        if (mode === 'fork') {
          assert.notEqual(sends[1].clientRequestId, sends[0].clientRequestId)
          assert.deepEqual(sends[1], { ...sends[0], conversationId: 'copy', clientRequestId: sends[1].clientRequestId })
          await openSource()
          assert.equal(await page.getByText('已经收到').count(), 0)
          assert.equal(await page.getByText('请接着整理').count(), 0)
        }
        assert.equal(await editor.inputValue(), '下一句还没写完')
      } finally {
        await page.close()
      }
    })
  }
}
