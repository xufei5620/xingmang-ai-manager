import assert from 'node:assert/strict'

function installChat(mode) {
  const ok = data => ({ ok: true, data })
  const error = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: false } })
  const quiet = () => () => undefined
  const partial = known => new Proxy(known, { get: (target, name) => target[name] ?? (async () => error('UNSUPPORTED', '尚未接入')) })
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const flash = 'deepseek-flash'
  const pro = 'deepseek-v4-pro'
  const original = setup.then(({ createFakeConversation }) => createFakeConversation('old', { title: '原对话', providerId: 'dsh', modelId: flash }))
  const sends = window.modelSends = []
  const options = async ids => (await setup).createFakeProvider('dsh', {
    displayName: 'DeepSeek',
    models: ids.map(id => ({ id, displayName: id === flash ? 'Flash' : 'Pro', isDefault: id === ids[0], supportsImages: false, supportsReasoningEffort: false })),
  })
  const chat = partial({
    subscribe: quiet,
    async listProviders() {
      const { createFakeCatalog } = await setup
      const ids = mode === 'only' ? [flash] : mode === 'cancel' ? [pro] : [flash, pro]
      return ok(createFakeCatalog([await options(ids)]))
    },
    getDefaults: async () => ok({ providerId: 'dsh', modelId: mode === 'cancel' ? pro : flash, permissionMode: 'ask', missingNotices: [] }),
    getProviderOptions: async ({ conversationId }) => conversationId === 'old' && mode === 'cancel'
      ? ok({ ...await options([flash, pro]), providerId: 'dsh', selectedModelId: flash })
      : error('MODEL_UNAVAILABLE', '暂无其他模型'),
    listConversations: async () => ok({ items: [await original], nextCursor: null, hasMore: false }),
    getConversation: async () => ok(await original),
    selectAttachments: async () => ok({ added: [{ attachmentId: 'file-1', kind: 'text', name: '清单.txt', sizeBytes: 10 }] }),
    async sendMessage(input) {
      sends.push(input)
      if (sends.length === 1 && mode === 'cancel') {
        return { ok: false, error: { code: 'MODEL_TEMPORARILY_UNAVAILABLE', customerMessage: '未选择付款分组', retryable: false, actionHint: 'choose-other-payment' } }
      }
      if (sends.length === 1) return error('MODEL_UNAVAILABLE', '原模型的付款分组不可用')
      const { createFakeMessage } = await setup
      const detail = await original
      detail.messages = [createFakeMessage('asked', 'answer', 'user', input.text), createFakeMessage('done', 'answer', 'assistant', '已收到清单')]
      return ok({ accepted: true, conversationId: 'old', turnId: 'answer', userMessageId: 'asked' })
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
  for (const mode of ['replace', 'only', 'cancel']) {
    check('DeepSeek model retry keeps the original text and file (' + mode + ')', async shared => {
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await page.addInitScript(installChat, mode)
        await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
        const button = name => page.getByRole('button', { name, exact: true })
        await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
        await button('原对话').click()
        const editor = page.locator('.conversation-composer textarea')
        if (mode === 'cancel') await page.locator('.conversation-composer .model').filter({ hasText: 'Flash' }).waitFor()
        await button('添加内容').click()
        await page.getByRole('menuitem', { name: /^上传/ }).click()
        await button('移除 清单.txt').waitFor()
        await editor.fill('请核对附件')
        await editor.press('Enter')
        await page.waitForFunction(() => window.modelSends.length === 1)
        await page.locator('.conversation-retry').waitFor()
        const note = page.locator('.conversation-retry')
        if (mode === 'cancel') {
          assert.match(await note.innerText(), /未发送/)
          await button('重新发送').click()
          await page.getByText('已收到清单').waitFor()
          const attempts = await page.evaluate(() => window.modelSends)
          assert.equal(attempts.length, 2)
          assert.equal(attempts[1].modelId, 'deepseek-flash')
          assert.deepEqual(attempts[1].attachments, attempts[0].attachments)
          return
        }
        assert.match(await note.innerText(), /付款分组/)
        if (mode === 'only') {
          assert.match(await note.innerText(), /没有其他可用模型/)
          assert.equal(await button('更换模型').count(), 0)
          assert.equal(await page.locator('.conversation-composer .model').count(), 0)
          assert.equal(await button('重试').count(), 0)
          return
        }
        await editor.fill('下一句草稿')
        await button('更换模型').click()
        const options = page.getByRole('menuitemradio')
        await options.first().waitFor()
        assert.deepEqual(await options.allTextContents(), ['Pro'])
        await options.first().click()
        assert.equal(await page.evaluate(() => window.modelSends.length), 1)
        await button('重试').evaluate(node => {
          node.click()
          node.click()
        })
        await page.getByText('已收到清单').waitFor()
        const sends = await page.evaluate(() => window.modelSends)
        assert.equal(sends.length, 2)
        assert.equal(sends[1].modelId, 'deepseek-v4-pro')
        assert.equal(sends[1].text, '请核对附件')
        assert.deepEqual(sends[1].attachments, sends[0].attachments)
        assert.equal(sends[1].attachments[0].attachmentId, 'file-1')
        assert.equal(await editor.inputValue(), '下一句草稿')
      } finally {
        await page.close()
      }
    })
  }
}
