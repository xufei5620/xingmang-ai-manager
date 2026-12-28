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
    messages: [createFakeMessage('prior', 'previous', 'user', '保留的前文')],
  }))
  const state = window.busyChat = { sends: [], copies: [], next: null }
  const listeners = new Set()
  const chat = partial({
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async listProviders() {
      const { createFakeProvider, createFakeCatalog } = await setup
      return ok(createFakeCatalog([createFakeProvider('codex')]))
    },
    listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [] }),
    saveDraft: async () => ok({ kept: true }),
    listConversations: async () => ok({ items: [await original, state.next].filter(Boolean), nextCursor: null }),
    getConversation: async ({ conversationId }) => ok(conversationId === 'original' ? await original : state.next),
    selectAttachments: async () => ok({ added: [{ attachmentId: 'file1', kind: 'text', name: '清单.txt', sizeBytes: 10 }] }),
    async sendMessage(input) {
      state.sends.push(input)
      if (input.conversationId === 'original' && (mode !== 'retry' || state.sends.length === 1)) return fail('CONVERSATION_IN_USE', '占用')
      const { createFakeMessage } = await setup
      const detail = input.conversationId === 'original' ? await original : state.next
      detail.messages = [...detail.messages, createFakeMessage('asked', 'answer', 'user', input.text), createFakeMessage('reply', 'answer', 'assistant', '已经收到')]
      return ok({ accepted: true, conversationId: input.conversationId, turnId: 'answer', userMessageId: 'asked' })
    },
    async forkConversationToCli(input) {
      state.copies.push(input)
      if (mode === 'failed') return fail('CONVERSATION_READ_FAILED', '副本未打开')
      state.next = { ...await original, conversationId: 'copy', title: '新开的记录' }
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
  for (const mode of ['fork', 'failed', 'retry']) {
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
        await button('添加内容').click()
        await page.getByRole('menuitem', { name: /^上传/ }).click()
        await page.getByText('清单.txt').waitFor()
        const editor = page.locator('.conversation-composer textarea')
        await editor.fill('请接着整理')
        await editor.press('Enter')
        await page.getByText('这段对话正在 Codex 里打开着').waitFor()
        await editor.fill('下一句还没写完')
        const copy = button('新开一条接着聊')
        const retry = button('重试')
        await copy.waitFor()
        await retry.waitFor()
        if (mode === 'retry') await retry.click()
        else await copy.evaluate((target) => { target.click(); target.click() })
        if (mode === 'failed') {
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
