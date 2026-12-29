import assert from 'node:assert/strict'
import { actionTimeoutMs } from '../harness.mjs'

/** 让正式对话页收到同一轮的分段回答，记录有没有人替客户停止或重发。 */
function installChat() {
  const ok = data => ({ ok: true, data })
  const partial = known => new Proxy(known, { get: (target, name) => target[name] ?? (async () => ({ ok: false, error: { code: 'UNSUPPORTED', customerMessage: '尚未接入', retryable: false } })) })
  const quiet = () => () => undefined
  const setup = import('/xingmang/panels/host/fake-bridge.ts')
  const detail = setup.then(({ createFakeConversation, createFakeMessage }) => createFakeConversation('chat', {
    title: '整理订单', runState: 'running', activeTurnId: 'turn',
    messages: [createFakeMessage('ask', 'turn', 'user', '请按月汇总')],
  }))
  const listeners = new Set()
  window.calls = []
  window.deliver = event => {
    for (const listener of listeners) listener({ sessionRevision: 1, conversationId: 'chat', turnId: 'turn', ...event })
  }
  window.xingmangUi = {
    account: partial({ getSession: async () => ok((await setup).createFakeSession()), subscribe: quiet }),
    window: partial({ getState: async () => ok((await setup).fakeWindowState), subscribe: quiet }),
    billing: partial({ subscribe: quiet }), recovery: partial({}),
    domains: { list: async () => ok({ ready: [], failed: [] }), forSession: () => ({}) },
    chat: partial({
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      async listProviders() {
        const { createFakeCatalog, createFakeProvider } = await setup
        return ok(createFakeCatalog([createFakeProvider('codex')]))
      },
      listDrafts: async () => ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 200, drafts: [] }),
      saveDraft: async () => ok({ kept: true }),
      listConversations: async () => ok({ items: [await detail], nextCursor: null }),
      getConversation: async () => ok(await detail),
      sendMessage: async () => ok(window.calls.push('send')),
      stopTurn: async () => {
        window.calls.push('stop')
        return new Promise(() => undefined)
      },
    }),
  }
}

export default function register({ check, visit }) {
  async function withReply(shared, run, expectedCalls = []) {
    // 虚拟时钟属于整个浏览器上下文，别让其他页面也跟着走。
    const page = await shared.context().browser().newPage()
    try {
      page.setDefaultTimeout(actionTimeoutMs)
      await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
      await page.clock.install({ time: new Date('2026-12-29T00:00:00Z') })
      await page.addInitScript(installChat)
      await visit(page, '/xingmang/panels/host/index.html', '.composer-model-bar .model')
      await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '历史对话' }).click()
      await page.getByRole('button', { name: '整理订单', exact: true }).click()
      await page.getByText('请按月汇总').waitFor()
      const hint = page.getByText('还没收到新内容，网络可能断了', { exact: true })
      const emit = event => page.evaluate(data => window.deliver(data), event)
      const more = async (delta, expected, messageId = 'answer') => {
        await emit({ type: 'message-delta', messageId, delta })
        // 连同刚才缓存的字一起交给界面，不依赖分段缓冲的时长。
        await emit({ type: 'context-usage-updated', contextUsage: { status: 'unknown', reason: 'before-first-reply' } })
        await page.getByText(expected, { exact: true }).waitFor()
      }
      await page.clock.pauseAt(new Date('2026-12-29T01:00:00Z'))
      await run({ page, hint, emit, more })
      assert.deepEqual(await page.evaluate(() => window.calls), expectedCalls)
    } finally {
      await page.close()
    }
  }

  check('a stalled reply only warns after 30 seconds without new text and never stops or resends', shared => withReply(shared, async ({ page, hint, emit, more }) => {
    assert.equal(await hint.count(), 0, 'waiting for the first word')
    await more('一月', '一月')
    await page.clock.fastForward(15_000)
    await more('二月', '一月二月')
    await page.clock.fastForward(15_000)
    await page.locator('.conversation textarea').fill('下一句')
    await page.clock.fastForward(14_999)
    assert.equal(await hint.count(), 0)
    await page.clock.fastForward(1)
    await hint.waitFor()
    assert.equal(await page.getByRole('button', { name: '停止', exact: true }).count(), 1)
    await more('三月', '一月二月三月')
    assert.equal(await hint.count(), 0)
    await page.clock.fastForward(30_000)
    await hint.waitFor()
    await emit({ type: 'turn-completed', message: {
      messageId: 'answer', turnId: 'turn', role: 'assistant', content: '一月二月三月', status: 'completed', createdAt: '2026-12-29T01:01:15Z',
    } })
    await page.locator('.conversation-reply-footer').waitFor()
    await page.clock.fastForward(60_000)
    assert.equal(await hint.count(), 0)
    assert.equal(await page.locator('.conversation textarea').inputValue(), '下一句')
  }))

  for (const kind of ['command', 'subagent']) {
    check(`a stalled reply stops timing the previous text on a ${kind} activity`, shared => withReply(shared, async ({ page, hint, emit, more }) => {
      // 主程序交给帮手时只给活动类型，不一定有能在页面上画出一行的帮手资料。
      const activity = (sequence, status) => emit({ type: 'tool-activity', message: {
        messageId: `turn-activity-${sequence}`, turnId: 'turn', role: 'tool', content: '核对资料', createdAt: '2026-12-29T01:00:30Z',
        status: status === 'running' ? 'streaming' : 'completed',
        activity: { activityId: `turn-activity-${sequence}`, sequence, kind, status },
      } })
      await more('先核对资料', '先核对资料')
      await page.clock.fastForward(30_000)
      await hint.waitFor()
      await activity(1, 'running')
      await hint.waitFor({ state: 'detached' })
      await page.clock.fastForward(31_000)
      assert.equal(await hint.count(), 0)
      await activity(1, 'completed')
      await page.clock.fastForward(31_000)
      assert.equal(await hint.count(), 0)
      // 主对话也能在工具完成前说一句进度。完成回执会更新原来的那条活动。
      await activity(2, 'running')
      await more('还在核对', '还在核对', 'answer-2')
      await page.clock.fastForward(31_000)
      assert.equal(await hint.count(), 0, 'the tool is still working')
      await activity(2, 'completed')
      await more('。核对结果', '还在核对。核对结果', 'answer-2')
      await page.clock.fastForward(29_999)
      assert.equal(await hint.count(), 0)
      await page.clock.fastForward(1)
      await hint.waitFor()
    }))
  }

  check('a stalled reply clears its warning on leaving, waiting for the customer or stopping', shared => withReply(shared, async ({ page, hint, emit, more }) => {
    await more('一月', '一月')
    await page.clock.fastForward(30_000)
    await hint.waitFor()
    await page.getByRole('button', { name: '返回历史对话' }).click()
    await page.getByRole('button', { name: '整理订单', exact: true }).click()
    await page.getByText('一月', { exact: true }).waitFor()
    assert.equal(await hint.count(), 0)
    await page.clock.fastForward(30_000)
    await hint.waitFor()
    await emit({ type: 'interactive-request-opened', request: {
      kind: 'question', conversationId: 'chat', requestId: 'question', turnId: 'turn', sessionRevision: 1,
      questions: [{ id: 'year', question: '哪一年？', multiSelect: false, allowFreeText: true, options: [] }],
    } })
    await page.locator('.question').waitFor()
    assert.equal(await hint.count(), 0)
    await page.clock.fastForward(60_000)
    assert.equal(await hint.count(), 0)
    await emit({ type: 'interactive-request-resolved', requestId: 'question' })
    await page.locator('.conversation textarea').waitFor()
    await page.clock.fastForward(29_999)
    assert.equal(await hint.count(), 0)
    await page.clock.fastForward(1)
    await hint.waitFor()
    await emit({ type: 'turn-stopped', reason: 'user-stopped', hasProgress: true })
    await page.getByText('已停止', { exact: true }).waitFor()
    await page.clock.fastForward(60_000)
    assert.equal(await hint.count(), 0)
  }))

  check('a stalled reply no longer warns while the stop request awaits confirmation', shared => withReply(shared, async ({ page, hint, more }) => {
    await more('一月', '一月')
    await page.clock.fastForward(30_000)
    await hint.waitFor()
    // 浏览器原生点击事件的时间戳不随虚拟时钟跳动，等按钮的半秒防误触期过去。
    await page.waitForTimeout(550)
    await page.getByRole('button', { name: '停止', exact: true }).click()
    await page.getByRole('button', { name: '正在停止', exact: true }).waitFor()
    assert.equal(await hint.count(), 0, 'hide the warning before the host acknowledges the stop')
    await more('二月', '一月二月')
    await page.clock.fastForward(60_000)
    assert.equal(await hint.count(), 0)
  }, ['stop']))
}
