import assert from 'node:assert/strict'

/** 假主程序同时交回一条待补截图的消息、几条重复的原话和输入框里另一份草稿。 */
function installUnsentChat() {
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const detail = setup.then(({ createFakeConversation }) => createFakeConversation('talk', { title: '未发消息测试' }))
  const ok = data => ({ ok: true, data })
  const unsupported = async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '未接入', retryable: false } })
  const service = methods => new Proxy(methods, { get: (target, key) => target[key] ?? unsupported })
  const quiet = () => () => undefined
  const listeners = new Set()
  const question = { modelId: 'codex-large', reasoningEffort: 'medium', permissionMode: 'ask', interactionMode: 'default', fastMode: null, retryText: '相同的问题' }
  const original = {
    conversationId: 'talk', text: '下一句草稿',
    continuation: { ...question, retryText: '带截图的问题', retryExtras: [{ kind: 'attachment', name: '截图' }] },
    heldQuestions: [question, { ...question, dismissed: true }, { ...question, modelId: 'codex-small', dismissed: true }],
  }
  const state = window.unsentChat = {
    removed: [], sent: [], draft: original,
    async setRunState(runState) {
      for (const listener of listeners) listener({ type: 'conversation-updated', sessionRevision: 1, conversation: { ...await detail, runState } })
    },
  }
  window.xingmangUi = {
    account: service({ getSession: async () => ok((await setup).createFakeSession()), subscribe: quiet }),
    window: service({ getState: async () => ok((await setup).fakeWindowState), subscribe: quiet }),
    billing: service({ subscribe: quiet }), recovery: service({}),
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
    chat: service({
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      async listProviders() {
        const { createFakeCatalog, createFakeProvider } = await setup
        return ok(createFakeCatalog([createFakeProvider('codex')]))
      },
      listConversations: async () => ok({ items: [await detail], nextCursor: null }),
      getConversation: async () => ok(await detail),
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [original] }),
      async saveDraft(draft) { state.draft = draft; return ok({ kept: true }) },
      async selectAttachments() {
        if (state.delayPaste) await new Promise(resolve => { state.finishPaste = resolve })
        return ok({ added: [{ attachmentId: 'picture', kind: 'image', name: '截图', mimeType: 'image/png', sizeBytes: 10 }] })
      },
      async removeAttachment({ attachmentId }) { state.removed.push(attachmentId); return ok({ removed: true }) },
      async sendMessage(input) { state.sent.push(input); return unsupported() },
    }),
  }
}

export default function register({ check, visit }) {
  function exercise(name, run) {
    check('Unsent confirmation: ' + name, async shared => {
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await page.addInitScript(installUnsentChat)
        await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
        await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
        await page.getByRole('button', { name: '未发消息测试', exact: true }).click()
        const current = page.locator('.conversation-turn', { hasText: '带截图的问题' })
        await current.waitFor()
        const older = page.locator('.conversation-turn', { hasText: '相同的问题' })
        const dialog = page.getByRole('dialog')
        const state = () => page.evaluate(() => {
          const { removed, sent, draft } = window.unsentChat
          return { removed, sent, draft }
        })
        await run({ page, current, older, dialog, state })
        assert.equal(await page.locator('.conversation-composer textarea').inputValue(), '下一句草稿')
        assert.deepEqual((await state()).sent, [])
      } finally {
        await page.close()
      }
    })
  }

  const button = (root, name) => root.getByRole('button', { name, exact: true })
  exercise('keeps the screenshot until a deliberate choice and dismisses only this retry', async ({ page, current, older, dialog, state }) => {
    await button(current, '粘贴图片').click()
    await button(current, '重新发送').waitFor()
    const before = await state()
    const dismiss = button(current, '不重试了')
    await dismiss.dblclick()
    assert.deepEqual((await state()).removed, [])
    assert.equal(await dialog.count(), 1)
    assert.match(await dialog.innerText(), /文字.*复制.*重试/)
    assert.match(await dialog.innerText(), /临时截图.*删除/)
    assert.ok(await button(dialog, '取消').evaluate(element => element === document.activeElement))
    await page.keyboard.press('Escape')
    assert.deepEqual(await state(), before)
    assert.ok(await current.getByText('截图', { exact: true }).isVisible())
    assert.ok(await button(current, '重新发送').isEnabled())
    await dismiss.click()
    await button(dialog, '放弃重试').dblclick()
    await button(current, '复制').waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal(await button(current, '重新发送').count(), 0)
    assert.equal(await older.count(), 3)
    assert.deepEqual((await state()).removed, ['picture'])
  })

  exercise('asks once before removing only the selected copy and keeps another retry with identical text', async ({ older, dialog, state }) => {
    const remove = button(older.nth(1), '移除')
    const before = await state()
    await remove.click()
    assert.equal(await older.count(), 3)
    assert.match(await dialog.innerText(), /无法恢复/)
    await button(dialog, '取消').click()
    assert.deepEqual(await state(), before)
    await remove.click()
    await button(dialog, '移除').dblclick()
    assert.equal(await dialog.count(), 0)
    assert.equal(await older.count(), 2)
    assert.deepEqual((await state()).draft.heldQuestions.map(item => [item.modelId, !!item.dismissed]), [['codex-large', false], ['codex-small', true]])
    await button(older.first(), '不重试了').click()
    assert.doesNotMatch(await dialog.innerText(), /截图/)
    await button(dialog, '放弃重试').click()
    assert.equal(await button(older, '复制').count(), 2)
    assert.deepEqual((await state()).removed, [])
  })

  exercise('invalidates a decision if an image arrives late or a turn begins', async ({ page, current, older, dialog, state }) => {
    await page.evaluate(() => { window.unsentChat.delayPaste = true })
    await button(current, '粘贴图片').click()
    await page.waitForFunction(() => !!window.unsentChat.finishPaste)
    await button(current, '不重试了').click()
    assert.equal(await dialog.count(), 1)
    await page.evaluate(() => window.unsentChat.finishPaste())
    await button(current, '重新发送').waitFor()
    assert.equal(await dialog.count(), 0)
    assert.ok(await current.getByText('截图', { exact: true }).isVisible())
    await button(older.nth(1), '移除').click()
    assert.equal(await dialog.count(), 1)
    await page.evaluate(() => window.unsentChat.setRunState('running'))
    await button(page, '停止').waitFor()
    assert.equal(await dialog.count(), 0)
    await page.evaluate(() => window.unsentChat.setRunState('idle'))
    await button(page, '发送').waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal(await older.count(), 3)
    assert.deepEqual((await state()).removed, [])
  })
}
