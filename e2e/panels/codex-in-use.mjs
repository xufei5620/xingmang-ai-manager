import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'
import { actionTimeoutMs, withBrowserFixture } from '../harness.mjs'

/** Use the production entry point with a local, account-scoped history and no real tool. */
function installChat(mode) {
  const ok = (data) => ({ ok: true, data })
  const fail = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: true } })
  const quiet = () => () => undefined
  const partial = (known) => new Proxy(known, { get: (target, name) => target[name] ?? (async () => fail('UNSUPPORTED', '尚未接入')) })
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const original = mode === 'model-retry' ? window.readRetryConversation() : setup.then(({ createFakeConversation, createFakeMessage }) => createFakeConversation('original', {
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
  const keepOriginal = ['late-draft', 'late-receipt', 'reopen-file', 'coding', 'screenshot', 'two-images', 'same-prefix', 'identical-names'].includes(mode)
  const savedOriginal = keepOriginal && sessionStorage.getItem('originalDraft')
  let fileNumber = 0
  if (mode === 'retry-image') {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { state.clipboard = text } } })
  }
  const replacement = async () => {
    const { createFakeProvider, createFakeCatalog } = await setup
    const provider = createFakeProvider('codex')
    return createFakeCatalog([{ ...provider, models: [{ ...provider.models[0], id: 'another', displayName: 'Another', supportsImages: mode !== 'retry-image' }] }])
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
    async listDrafts() {
      if (mode === 'late-receipt' && !savedOriginal) {
        await new Promise(resolve => { window.finishDrafts = resolve })
        const draft = { conversationId: 'original', text: '', unconfirmedText: '上次的问题', unconfirmedExtras: [{ kind: 'attachment', name: '上次.txt' }] }
        return ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [draft] })
      }
      if (savedOriginal && mode === 'late-draft') await new Promise(resolve => { window.finishDrafts = resolve })
      const saved = savedOriginal || (savedCopy() && sessionStorage.getItem('draft'))
      return ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: saved ? [JSON.parse(saved)] : [] })
    },
    async saveDraft(draft) {
      if (keepOriginal && draft.conversationId === 'original') sessionStorage.setItem('originalDraft', JSON.stringify(draft))
      if (mode === 'reopen' && draft.conversationId === 'copy') sessionStorage.setItem('draft', JSON.stringify(draft))
      return ok({ kept: true })
    },
    listConversations: async () => ok({ items: [await original, state.next].filter(Boolean), nextCursor: null }),
    async getConversation({ conversationId }) {
      if (mode === 'model-retry') return ok(await window.readRetryConversation())
      if (conversationId === 'original') return ok(await original)
      if (mode === 'model' || mode === 'reopen') {
        const snapshot = await replacement()
        for (const listener of listeners) listener({ type: 'providers-changed', sessionRevision: 1, snapshot })
      }
      return ok(state.next)
    },
    async selectAttachments({ source, allowedKinds }) {
      if (mode === 'identical-names') {
        const labels = savedOriginal ? [['乙', '甲'], ['甲'], ['乙']][fileNumber++] : ['甲', '乙']
        return ok({ added: labels.map(label => ({
          attachmentId: label + fileNumber, name: '图'.repeat(115) + '….png', kind: 'image', mimeType: 'image/png', sizeBytes: 10,
        })) })
      }
      if (mode === 'same-prefix') {
        const labels = savedOriginal && fileNumber++ === 0 ? ['乙', '甲'] : ['甲', '乙']
        return ok({ added: labels.map(label => ({
          attachmentId: label + fileNumber, name: '图'.repeat(120) + label + '.png', kind: 'image', mimeType: 'image/png', sizeBytes: 10,
        })) })
      }
      if (mode === 'two-images') {
        const names = savedOriginal ? ['甲.png', '乙.png'] : ['原图.png', '乙.png']
        const chosen = allowedKinds ? names.slice(0, 1) : names
        return ok({ added: chosen.map(name => ({ attachmentId: 'image-' + name, name, kind: 'image', mimeType: 'image/png', sizeBytes: 10 })) })
      }
      if (mode === 'screenshot') {
        const name = source === 'paste' ? '截图' : '替换.png'
        return ok({ added: [{ attachmentId: 'picture-' + source, kind: 'image', name, mimeType: 'image/png', sizeBytes: 10 }] })
      }
      if (mode === 'coding' && savedOriginal && fileNumber === 0) {
        fileNumber += 1
        return ok({ canceled: true, added: [] })
      }
      if (mode === 'balance-pictures') {
        const count = state.sends.length > 1 ? 1 : 2
        return ok({ added: Array.from({ length: count }, () => ({
          attachmentId: 'shot-' + ++fileNumber, kind: 'image', name: '截图', mimeType: 'image/png', sizeBytes: 10,
        })) })
      }
      if (mode === 'retry-image') return ok({ added: [{ attachmentId: 'picture', kind: 'image', name: '示意图.png', mimeType: 'image/png', sizeBytes: 10 }] })
      const attachmentId = savedOriginal ? ['next-file', 'original-file'][fileNumber++] : 'file1'
      return ok({ added: [{ attachmentId, kind: 'text', name: '清单.txt', sizeBytes: 10 }] })
    },
    async sendMessage(input) {
      state.sends.push(input)
      if (mode === 'model-retry') return window.sendRetryMessage(input)
      if (mode === 'screenshot' && savedOriginal) return fail('SEND_UNCONFIRMED', '请先核对对话内容')
      if (mode === 'retry-switch' && state.sends.length === 2) return fail('MODEL_TEMPORARILY_UNAVAILABLE', '模型暂不可用')
      if ((mode === 'retry-model' || mode === 'retry-image') && state.sends.length === 1) {
        const snapshot = await replacement()
        for (const listener of listeners) listener({ type: 'providers-changed', sessionRevision: 1, snapshot })
      }
      const released = (['reopen-file', 'coding', 'two-images', 'same-prefix', 'identical-names'].includes(mode) && savedOriginal)
        || (['retry', 'retry-model', 'retry-image', 'retry-switch'].includes(mode) && state.sends.length > 1)
      if (input.conversationId === 'original' && !released) return fail('CONVERSATION_IN_USE', '占用')
      if (mode === 'balance' && state.sends.length === 2) return fail('INSUFFICIENT_BALANCE', '余额不足')
      const { createFakeMessage } = await setup
      const detail = input.conversationId === 'original' ? await original : state.next
      const turnId = 'answer-' + state.sends.length
      const userMessageId = 'asked-' + state.sends.length
      if (mode === 'balance-pictures' && state.sends.length === 2) {
        detail.lastStopReason = 'insufficient-balance'
        detail.messages = [...detail.messages, { ...createFakeMessage(userMessageId, turnId, 'user', input.text), attachments: input.attachments }, {
          ...createFakeMessage('stop', turnId, 'system', ''), status: 'failed', requestSent: true, hasProgress: false,
          stopReason: 'insufficient-balance', failure: fail('INSUFFICIENT_BALANCE', '余额不足').error,
        }]
        return ok({ accepted: true, conversationId: input.conversationId, turnId, userMessageId })
      }
      detail.messages = [...detail.messages, createFakeMessage(userMessageId, turnId, 'user', input.text), createFakeMessage('reply-' + state.sends.length, turnId, 'assistant', '已经收到')]
      return ok({ accepted: true, conversationId: input.conversationId, turnId, userMessageId })
    },
    async forkConversationToCli(input) {
      state.copies.push(input)
      if (mode === 'fork in progress') await new Promise(resolve => { window.finishCopy = resolve })
      if (mode === 'failed') return fail('CONVERSATION_READ_FAILED', '副本未打开')
      state.next = { ...await original, conversationId: 'copy', title: '新开的记录' }
      if (mode === 'balance') {
        const { createFakeMessage } = await setup
        state.next.lastStopReason = 'insufficient-balance'
        state.next.messages = [...state.next.messages, {
          ...createFakeMessage('stop', 'previous', 'system', ''), status: 'failed', requestSent: true, hasProgress: false,
          stopReason: 'insufficient-balance', failure: fail('INSUFFICIENT_BALANCE', '余额不足').error,
        }]
      }
      if (mode === 'reopen') sessionStorage.setItem('copy', JSON.stringify(state.next))
      for (const listener of listeners) listener({ type: 'conversation-created', sessionRevision: 1, conversation: state.next })
      return ok({ forked: true, originalConversationId: 'original', originalUnchanged: true, forkedSessionRef: 'copy' })
    },
  })
  const time = '2026-12-28T00:00:00Z'
  const coding = partial({
    subscribe: quiet,
    getWorkspace: async () => ok({ tasks: [], projects: [{
      projectId: 'project', name: '资料', folderLabel: '资料', lastUsedAt: time, layout: null,
      conversations: [{ conversationId: 'original', title: '当前记录', providerId: 'codex', state: 'idle', createdAt: time, updatedAt: time }],
    }] }),
    openConversation: async () => ok({ resumed: true }),
    saveLayout: async () => ok({ saved: true }),
  })
  window.xingmangUi = {
    account: partial({ getSession: async () => ok((await setup).createFakeSession()), subscribe: quiet }),
    window: partial({ getState: async () => ok((await setup).fakeWindowState), subscribe: quiet }),
    billing: partial({ subscribe: quiet }), recovery: partial({}), chat,
    domains: mode === 'coding'
      ? { list: async () => ok({ ready: ['coding'], failed: [] }), forSession: () => ({ coding }) }
      : { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
  }
}

// The native chat test owns the service and checks what reached the simulated tool.
export async function retryFromConversation(read, send) {
  return withBrowserFixture({ sameOriginOnly: true, actionTimeoutMs }, async fixture => {
    const page = await fixture.newPage()
    await page.exposeFunction('readRetryConversation', read)
    await page.exposeFunction('sendRetryMessage', send)
    await page.addInitScript(installChat, 'model-retry')
    await openFixturePage(page, fixture.baseUrl + '/xingmang/panels/host/index.html',
      timeout => page.locator('.composer-model-bar .model').waitFor({ timeout }), { label: 'model retry' })
    const button = name => page.getByRole('button', { name, exact: true })
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
    await button('当前记录').click()
    const editor = page.getByRole('textbox', { name: '向 Codex 发送消息' })
    await button('Large').click()
    await page.getByRole('menuitemradio', { name: /Small/ }).click()
    await editor.fill('先看报告')
    await editor.press('Enter')
    const retry = button('重试')
    await retry.waitFor()
    const refused = await page.getByText(/暂不可用$/).textContent()
    await editor.fill('下一句')
    await button('请求审批').click()
    await page.getByRole('menuitemradio', { name: /替我审批/ }).click()
    await button('更换模型').click()
    await page.getByRole('menuitemradio', { name: /Large/ }).click()
    await retry.evaluate(target => { target.click(); target.click() })
    await retry.waitFor({ state: 'detached' })
    await page.getByText('模拟回复', { exact: true }).waitFor()
    return {
      refused, draft: await editor.inputValue(),
      permission: await page.locator('.conversation-composer-toolbar .composer-permission').textContent(),
      model: await page.locator('.conversation-composer-toolbar .model').textContent(),
    }
  })
}

export default function register({ check, visit }) {
  check('Codex busy recovery: a coding cell can retry, reselect after restart and send just once', async shared => {
    const page = await shared.context().browser().newPage({ viewport: { width: 1280, height: 800 } })
    try {
      await page.addInitScript(installChat, 'coding')
      const button = name => page.getByRole('button', { name, exact: true })
      const editor = page.locator('.code-window textarea')
      const open = async () => {
        await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
        await page.getByRole('button', { name: '智能编程' }).first().click()
        await editor.waitFor()
      }
      await open()
      await button('添加内容').click()
      await page.getByRole('menuitem', { name: /^上传/ }).click()
      await button('移除 清单.txt').waitFor()
      await editor.fill('请整理清单')
      await editor.press('Enter')
      await page.getByText('这段对话正在 Codex 里打开着').waitFor()
      assert.equal(await button('新开一条接着聊').count(), 0)
      assert.equal(await page.getByText('完全退出 Codex 后可以重试', { exact: true }).count(), 1)
      await button('重试').click()
      await page.waitForFunction(() => window.busyChat.sends.length === 2)
      const attempts = await page.evaluate(() => window.busyChat.sends)
      assert.deepEqual(attempts[1], attempts[0])
      await page.getByText('这段对话正在 Codex 里打开着').waitFor()
      await editor.fill('下一句')
      await open()
      await page.getByText('请整理清单', { exact: true }).waitFor()
      const choose = button('重新选择附件')
      assert.equal(await choose.count(), 1)
      await choose.click()
      assert.equal(await button('重新发送').count(), 0)
      await choose.click()
      await button('重新发送').waitFor()
      assert.deepEqual(await page.evaluate(() => window.busyChat.sends), [])
      await button('重新发送').evaluate(button => { button.click(); button.click() })
      await page.getByText('已经收到').waitFor()
      const { sends, copies } = await page.evaluate(() => window.busyChat)
      assert.deepEqual(sends.map(input => [input.text, input.attachments.map(file => file.attachmentId)]), [['请整理清单', ['original-file']]])
      assert.deepEqual(copies, [])
      assert.equal(await editor.inputValue(), '下一句')
    } finally {
      await page.close()
    }
  })

  function recovery(mode, name, run) {
    check('Codex busy recovery: ' + name, async shared => {
      const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
      try {
        await page.addInitScript(installChat, mode)
        await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
        const button = name => page.getByRole('button', { name, exact: true })
        const editor = page.getByRole('textbox', { name: '向 Codex 发送消息' })
        const sends = () => page.evaluate(() => window.busyChat.sends)
        const open = async () => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
          await button('当前记录').click()
          await page.getByText('保留的前文').waitFor()
        }
        const upload = async () => {
          await button('添加内容').click()
          await page.getByRole('menuitem', { name: /^上传/ }).click()
          if (mode === 'identical-names') return button('移除 ' + '图'.repeat(115) + '….png').nth(1).waitFor()
          const file = { 'retry-image': '示意图.png', 'two-images': '原图.png', 'same-prefix': '图'.repeat(120) + '甲.png' }[mode] ?? '清单.txt'
          await button('移除 ' + file).waitFor()
        }
        const blocked = async text => {
          await editor.fill(text)
          await editor.press('Enter')
          await page.getByText('这段对话正在 Codex 里打开着').waitFor()
        }
        await open()
        if (mode === 'screenshot') {
          await editor.evaluate(input => {
            const clipboardData = new DataTransfer()
            clipboardData.items.add(new File([], '截图.png', { type: 'image/png' }))
            input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
          })
          await button('移除 截图').waitFor()
        } else if (mode !== 'late-draft') await upload()
        await blocked('请整理原始材料')
        await editor.fill('另一份草稿')
        if (!['retry-image', 'retry-switch', 'late-receipt'].includes(mode)) {
          await page.reload()
          await open()
        }
        await run({ page, button, editor, sends, upload, blocked, open })
      } finally {
        await page.close()
      }
    })
  }

  recovery('screenshot', 'pastes onto the original card and removes a dismissed question without losing the draft', async ({ page, button, editor, sends }) => {
    await button('重新选择附件').waitFor()
    assert.equal(await button('粘贴图片').count(), 1)
    assert.equal(await button('选择其他图片').count(), 1)
    await button('粘贴图片').click()
    await button('重新发送').waitFor()
    assert.equal(await button('移除 截图').count(), 0)
    await button('不重试了').click()
    await page.getByRole('dialog', { name: '放弃重试' }).getByRole('button', { name: '放弃重试', exact: true }).click()
    await button('复制').waitFor()
    await button('移除').click()
    await page.getByRole('dialog', { name: '移除未发送的消息' }).getByRole('button', { name: '移除', exact: true }).click()
    assert.equal(await page.getByText('请整理原始材料', { exact: true }).count(), 0)
    assert.equal(await editor.inputValue(), '另一份草稿')
    assert.deepEqual(await sends(), [])
    assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem('originalDraft')).heldQuestions ?? []), [])
  })

  recovery('screenshot', 'requires an explicit resend after replacing a screenshot and retains a missing receipt', async ({ page, button, editor, sends, open }) => {
    await button('选择其他图片').click()
    await page.getByText('替换.png', { exact: true }).waitFor()
    assert.deepEqual(await sends(), [])
    await button('重新发送').click()
    await page.getByText('发送结果未确认').waitFor()
    assert.deepEqual((await sends()).map(input => input.attachments.map(file => file.name)), [['替换.png']])
    await page.reload()
    await open()
    await page.getByText('发送结果未确认').waitFor()
    assert.equal(await page.getByText('替换.png（未保留）', { exact: true }).count(), 1)
    assert.equal(await button('重新发送').count(), 0)
    assert.equal(await button('重试').count(), 0)
    assert.equal(await editor.inputValue(), '另一份草稿')
    assert.deepEqual(await sends(), [])
  })

  recovery('same-prefix', 'requires confirmation of the order when shortened attachment names coincide', async ({ page, button, sends, editor }) => {
    await button('重新选择附件').click()
    await page.getByText(/乙\.png$/).first().waitFor()
    assert.equal(await button('重新发送').count(), 0)
    const order = page.getByRole('list', { name: '附件发送顺序' })
    const ends = () => order.getByRole('listitem').evaluateAll(items => items.map(item => item.textContent.slice(-5)))
    assert.deepEqual(await ends(), ['乙.png', '甲.png'])
    await button('重选顺序').click()
    await button('重新选择附件').click()
    await button('确认附件顺序').waitFor()
    assert.deepEqual(await ends(), ['甲.png', '乙.png'])
    await button('确认附件顺序').click()
    await button('重新发送').waitFor()
    assert.deepEqual(await sends(), [])
    await button('重新发送').click()
    await page.getByText('已经收到').waitFor()
    assert.deepEqual((await sends()).map(input => input.attachments.map(file => file.attachmentId)), [['甲2', '乙2']])
    assert.equal(await editor.inputValue(), '另一份草稿')
  })

  recovery('identical-names', 'assigns indistinguishable pictures one by one before confirmation and a separate resend', async ({ page, button, sends, editor }) => {
    await button('重新选择附件').click()
    await page.getByRole('list', { name: '附件发送顺序' }).waitFor()
    for (const position of [1, 2]) {
      assert.equal(await button('确认附件顺序').count(), 0)
      assert.equal(await button('重新发送').count(), 0)
      await button(`选择第 ${position} 个附件`).click()
    }
    await button('确认附件顺序').click()
    await button('重新发送').waitFor()
    assert.deepEqual(await sends(), [])
    await button('重新发送').evaluate(button => { button.click(); button.click() })
    await page.getByText('已经收到').waitFor()
    assert.deepEqual((await sends()).map(input => input.attachments.map(file => file.attachmentId)), [['甲2', '乙3']])
    assert.equal(await editor.inputValue(), '另一份草稿')
  })

  recovery('two-images', 'keeps the image order when closing after only the first replacement', async ({ page, button, editor, sends, open }) => {
    await button('选择其他图片').click()
    await page.getByText('甲.png', { exact: true }).waitFor()
    assert.deepEqual(await sends(), [])
    await page.reload()
    await open()
    await button('重新选择附件').click()
    await page.getByText('乙.png', { exact: true }).waitFor()
    assert.deepEqual(await sends(), [])
    await button('重新发送').click()
    await page.getByText('已经收到').waitFor()
    assert.deepEqual((await sends()).map(input => input.attachments.map(file => file.name)), [['甲.png', '乙.png']])
    assert.equal(await editor.inputValue(), '另一份草稿')
  })

  recovery('late-draft', 'keeps both blocked questions when an earlier draft arrives late', async ({ page, editor, sends, blocked }) => {
    await blocked('再列一份提纲')
    await page.evaluate(() => window.finishDrafts())
    await page.waitForFunction(input => input.value.includes('另一份草稿'), await editor.elementHandle())
    assert.equal(await editor.inputValue(), '另一份草稿')
    assert.ok(await page.getByText('请整理原始材料', { exact: true }).isVisible(), 'the first blocked question remains available')
    assert.ok(await page.getByText('再列一份提纲', { exact: true }).isVisible())
    assert.deepEqual((await sends()).map(input => input.text), ['再列一份提纲'])
  })

  recovery('late-receipt', 'keeps a late unconfirmed question copy-only across a restart', async ({ page, editor, sends, open }) => {
    await page.evaluate(() => window.finishDrafts())
    const previous = page.locator('.conversation-turn', { hasText: '上次的问题' })
    const checkReceipt = async () => {
      await previous.getByText(/发送结果未确认/).waitFor()
      assert.ok(await previous.getByText(/上次\.txt/).isVisible())
      assert.deepEqual(await previous.getByRole('button').allTextContents(), ['复制', '移除'])
      assert.ok(await page.getByText('请整理原始材料', { exact: true }).isVisible())
      assert.equal(await editor.inputValue(), '另一份草稿')
    }
    await checkReceipt()
    assert.equal((await sends()).length, 1)
    await page.reload()
    await open()
    await checkReceipt()
    await previous.getByRole('button', { name: '移除' }).click()
    await page.getByRole('dialog', { name: '移除消息' }).getByRole('button', { name: '移除', exact: true }).click()
    await previous.waitFor({ state: 'detached' })
    assert.deepEqual(await sends(), [])
    assert.equal(await editor.inputValue(), '另一份草稿')
  })

  recovery('retry-switch', 'retries the original question once with the replacement model and keeps the next draft', async ({ page, editor, sends }) => {
    const question = page.locator('.conversation-turn', { hasText: '请整理原始材料' })
    const retry = question.getByRole('button', { name: '重试', exact: true })
    await retry.click()
    await question.getByRole('button', { name: '更换模型', exact: true }).click()
    await page.getByRole('menuitemradio', { name: /Small/ }).click()
    // 同一张卡片上的第二次主动重试，等上一次点击的一秒防连点结束。
    await page.waitForTimeout(1050)
    const attempts = await sends()
    assert.equal(attempts.length, 2)
    assert.deepEqual(attempts[1], attempts[0])
    assert.equal(attempts[0].modelId, 'codex-large')
    await retry.evaluate(target => { target.click(); target.click() })
    await page.getByText('已经收到').waitFor()
    const after = await sends()
    assert.equal(after.length, 3)
    assert.equal(after[2].modelId, 'codex-small')
    assert.equal(after[2].text, '请整理原始材料')
    assert.deepEqual(after[2].attachments, attempts[0].attachments)
    assert.equal(await editor.inputValue(), '另一份草稿')
  })

  recovery('retry-image', 'can leave an incompatible model retry, copy the question and send the next draft alone', async ({ page, button, editor, sends }) => {
    // 首发刚把“停止”换回“发送”，先等这次防连点结束，取消重试后就能立即核对和发送下一句。
    await page.getByRole('button', { name: '发送', exact: true, disabled: false }).waitFor()
    await button('重试').click()
    await button('选择模型').click()
    await page.getByText('Another', { exact: true }).click()
    const question = page.locator('.conversation-turn', { hasText: '请整理原始材料' })
    await question.getByText('这个模型看不了图片').waitFor()
    assert.ok(await question.getByText('这段对话正在 Codex 里打开着', { exact: true }).isVisible())
    assert.ok(await question.getByRole('button', { name: '新开一条接着聊', exact: true }).isVisible())
    await question.getByRole('button', { name: '换一个模型', exact: true }).click()
    const menu = page.getByRole('menu', { name: '模型', exact: true })
    await menu.getByRole('menuitemradio', { name: /Another/ }).waitFor()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    assert.ok(await question.getByText('示意图.png').isVisible())
    await question.getByRole('button', { name: '不重试了', exact: true }).click()
    await page.getByRole('dialog', { name: '放弃重试' }).getByRole('button', { name: '放弃重试', exact: true }).click()
    await question.getByRole('button', { name: '复制', exact: true }).click()
    assert.equal(await page.evaluate(() => window.busyChat.clipboard), '请整理原始材料')
    assert.equal(await editor.inputValue(), '另一份草稿')
    assert.equal(await button('发送').isEnabled(), true)
    await editor.press('Enter')
    await page.getByText('已经收到').waitFor()
    const requests = await sends()
    assert.deepEqual(requests.map(request => request.text), ['请整理原始材料', '另一份草稿'])
    assert.equal(requests[0].attachments[0].attachmentId, 'picture')
    assert.deepEqual(requests[1].attachments ?? [], [])
  })

  recovery('reopen-file', 'requires an explicit file choice for the old question even with a same-named file on the next draft', async ({ page, button, editor, sends, upload }) => {
    await page.getByText('请整理原始材料', { exact: true }).waitFor()
    await upload()
    const resend = button('重新发送')
    if (await resend.isVisible() && await resend.isEnabled()) await resend.click()
    assert.deepEqual(await sends(), [], 'the new draft file cannot satisfy the old request')
    await button('重新选择附件').click()
    await resend.waitFor()
    assert.deepEqual(await sends(), [], 'selecting a file must not send the question')
    await resend.click()
    await page.getByText('已经收到').waitFor()
    assert.equal(await editor.inputValue(), '另一份草稿')
    assert.equal(await button('移除 清单.txt').isVisible(), true)
    await editor.press('Enter')
    await page.getByText('另一份草稿', { exact: true }).waitFor()
    assert.deepEqual((await sends()).map(({ text, attachments = [] }) => [text, attachments.map(item => item.attachmentId)]), [
      ['请整理原始材料', ['original-file']],
      ['另一份草稿', ['next-file']],
    ])
  })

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

  check('Codex busy history: an accepted copy stopped by the balance asks for both screenshots back', async (shared) => {
    const page = await shared.context().browser().newPage({ viewport: { width: 960, height: 560 } })
    try {
      await page.addInitScript(installChat, 'balance-pictures')
      await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
      const button = (name) => page.getByRole('button', { name, exact: true })
      const addPictures = async () => {
        await button('添加内容').click()
        await page.getByRole('menuitem', { name: /^上传/ }).click()
      }
      await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
      await page.locator('.history-open').filter({ hasText: '当前记录' }).click()
      await page.getByText('保留的前文').waitFor()
      await addPictures()
      const editor = page.locator('.conversation-composer textarea')
      await editor.fill('对比两张图片')
      await editor.press('Enter')
      await button('新开一条接着聊').click()
      const missing = page.getByText('附件“截图”没有保留，请重新选择')
      await missing.waitFor()
      assert.equal(await editor.inputValue(), '对比两张图片')
      await addPictures()
      await page.locator('.conversation-composer').getByText('截图', { exact: true }).waitFor()
      await missing.waitFor()
      await editor.press('Enter')
      assert.equal(await page.evaluate(() => window.busyChat.sends.length), 2)
      await addPictures()
      await missing.waitFor({ state: 'detached' })
      await editor.press('Enter')
      await page.getByText('已经收到').waitFor()
      const { sends, copies } = await page.evaluate(() => window.busyChat)
      assert.deepEqual(copies, [{ conversationId: 'original' }])
      assert.equal(sends.length, 3)
      assert.equal(sends[2].text, '对比两张图片')
      assert.deepEqual(sends[2].attachments.map(({ attachmentId }) => attachmentId), ['shot-3', 'shot-4'])
    } finally {
      await page.close()
    }
  })

  for (const mode of ['fork', 'failed', 'retry', 'search', 'model', 'retry-model', 'reopen', 'balance']) {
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
        if (mode === 'balance') {
          await page.getByText('余额不足', { exact: true }).waitFor()
          assert.equal(await editor.inputValue(), '请接着整理')
          assert.equal(await page.getByText('清单.txt', { exact: true }).count(), 1)
          const { sends, copies } = await page.evaluate(() => window.busyChat)
          assert.deepEqual(copies, [{ conversationId: 'original' }])
          assert.equal(sends.length, 2)
          assert.deepEqual(sends[1], { ...sends[0], conversationId: 'copy', clientRequestId: sends[1].clientRequestId })
          await editor.press('Enter')
          await page.getByText('已经收到').waitFor()
          assert.deepEqual(await page.evaluate(() => window.busyChat.sends), [...sends, sends[1]])
          await openSource()
          assert.equal(await editor.inputValue(), '下一句还没写完')
          return
        }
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
