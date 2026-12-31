import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeHostedChatPort } from '../native-chat/internal/fake.test-support'
import { failure } from '../native-chat/service-scope'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createHostedConversations } from './hosted-conversations'
import { createAutomationService } from './service'
import { normalizeTitle } from './session'
import type { AutomationState } from './store'
import { createUnattendedRateLimiter } from './unattended-rate-limiter'

const account: UiAccountLease = { siteId: 'xm', userId: 1, sessionRevision: 1 }

async function startTrial() {
  vi.useFakeTimers()
  const chats = createFakeHostedChatPort({ origin: 'automation', lease: account })
  const files = new Map<string, AutomationState>()
  const notify = vi.fn()
  const service = createAutomationService({
    store: {
      read: async owner => files.get(owner.userId) ?? { tasks: [], runs: [] },
      write: async (owner, state) => { files.set(owner.userId, structuredClone(state)) },
      refreshPrevious: async () => {},
    },
    conversations: createHostedConversations(() => chats.port, { pathOf: async () => null }),
    host: {
      notify,
      chooseFolder: async () => null,
      resolveFolder: async () => null,
      readLaunchAtLogin: async () => null,
      writeLaunchAtLogin: async () => {},
    },
    limiter: createUnattendedRateLimiter(),
    now: () => new Date(),
    setTimer(callback, delayMs) {
      const timer = setTimeout(callback, delayMs)
      return () => clearTimeout(timer)
    },
    onError: vi.fn(),
  })
  await service.switchAccount(account)
  const result = await service.tryTask({
    clientRequestId: 'trial', taskId: null,
    draft: {
      templateId: null, title: '日报', content: '整理日报', schedule: { frequency: 'daily', time: '09:00' },
      providerId: 'codex', folderId: null, notifyOnCompletion: true,
    },
  })
  if (!result.ok) throw new Error(result.error.customerMessage)
  await vi.advanceTimersByTimeAsync(0)
  const [turn] = chats.turns
  turn.text('整理好了。共 12 单。')
  async function signIn() {
    const renewed = { ...account, sessionRevision: 2 }
    chats.changeLease(renewed)
    await service.switchAccount(renewed)
    return service.getOverview()
  }
  return { chats, notify, service, turn, signIn, runId: result.data.runId }
}

afterEach(() => { vi.useRealTimers() })

describe('normalizeTitle', () => {
  it.each([
    ['用一句话告诉我今天是星期几，再说说适合做什么', '用一句话告诉我今天是星期几'],
    ['整理日报', '整理日报'],
    ['早上，把昨天的销售表汇总成一张发给我看', '早上，把昨天的销售表汇总成一张发'],
    ['把昨天的销售表汇总成一张发给店里每个人看看', '把昨天的销售表汇总成一张发给店里'],
    ['先查天气，再查路况，最后告诉我几点出门', '先查天气，再查路况'],
    ['统计销售额超过1,000元的订单并按地区汇总', '统计销售额超过1,000元的订单'],
    ['提醒我在9：30以前，把昨天的报表发出去', '提醒我在9：30以前'],
  ])('names a task without a title after what it says (%s)', (content, title) => {
    expect(normalizeTitle('', content)).toBe(title)
  })

  it('keeps the title the customer wrote', () => {
    expect(normalizeTitle(' 晨报，每天 ', '用一句话告诉我今天是星期几，再说说适合做什么')).toBe('晨报，每天')
  })
})

describe('automation quota failures', () => {
  it.each([
    ['CHAT_ALLOWANCE_LIMIT', 'chat-allowance-limit', '对话密钥额度不足，任务未完成'],
    ['SUBSCRIPTION_LIMIT', 'subscription-limit', '订阅额度暂不可用，任务未完成'],
  ] as const)('reports %s once and preserves progress without exposing provider text', async (code, failureReason, body) => {
    const { chats, notify, service, turn, runId } = await startTrial()
    turn.fail(failure(code, '上游返回的原文'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await service.getOverview()).toMatchObject({
      data: { runs: [{ runId, status: 'failed', failureReason, resume: 'continue', requestCount: 1 }] },
    })
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'failed', body }))
    expect(chats.turns).toHaveLength(1)
    await service.dispose()
  })
})

describe('automation receipts during an account switch', () => {
  it.each(['running', 'approval'])('refuses to continue while the tool is still open (%s)', async (phase) => {
    const { chats, service, turn, signIn, runId } = await startTrial()
    if (phase === 'approval') {
      void turn.askApproval()
      await vi.advanceTimersByTimeAsync(0)
    }
    chats.loseTool()
    chats.changeLease(null)
    const switching = service.switchAccount(null)
    await vi.advanceTimersByTimeAsync(700)
    chats.accountSwitched(null)
    await switching
    expect(await signIn()).toMatchObject({
      data: { runs: [{ runId, status: 'unconfirmed', pendingRequestId: null, resume: null }] },
    })
    expect(await service.continueRun({ runId, clientRequestId: 'again' })).toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
    expect(chats.turns).toHaveLength(1)
    await service.dispose()
  })

  it('keeps a missing switch receipt unconfirmed and ignores it after the stop deadline', async () => {
    const { chats, service, signIn, runId } = await startTrial()
    chats.changeLease(null)
    const switching = service.switchAccount(null)
    await vi.advanceTimersByTimeAsync(20_000)
    await switching
    chats.accountSwitched(null)
    expect(await signIn()).toMatchObject({ data: { runs: [{ runId, status: 'unconfirmed', resume: null }] } })
    expect(chats.turns).toHaveLength(1)
    await service.dispose()
  })
})

describe('automation receipts after an aborted update', () => {
  it.each(['same login', 'new login', 'other site', 'other user', 'disposed'])('limits a late receipt to the same login: %s', async (scenario) => {
    const { service, chats, turn, runId } = await startTrial()
    const quitting = service.suspend({ chatStopped: Promise.resolve(), updateFrom: '1.0.0' })
    await vi.advanceTimersByTimeAsync(1_001)
    await quitting
    const next: UiAccountLease = {
      ...account,
      ...(scenario === 'new login' ? { sessionRevision: 2 } : {}),
      ...(scenario === 'other site' ? { siteId: 'api' as const } : {}),
      ...(scenario === 'other user' ? { userId: 2 } : {}),
    }
    chats.changeLease(next)
    await service.switchAccount(next)
    if (scenario === 'disposed') await service.dispose()
    turn.complete('原来的回答。')
    await vi.advanceTimersByTimeAsync(0)
    const result = await service.getOverview()
    if (scenario === 'disposed') {
      expect(result).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    } else if (scenario === 'other user') {
      expect(result).toMatchObject({ ok: true, data: { runs: [] } })
    } else {
      // 夹具按用户编号读，故意让两站读到相同的运行编号，验证旧监听确实断开。
      const expected = scenario === 'same login' ? { status: 'completed', summary: '原来的回答' } : { status: 'unconfirmed', summary: '' }
      expect(result).toMatchObject({ ok: true, data: { runs: [{ runId, ...expected, requestCount: 1, resume: null }] } })
    }
    expect(chats.turns).toHaveLength(1)
    await service.dispose()
  })
})

describe('automation receipts at sign-in expiry', () => {
  it.each(['before', 'after'])('keeps a trial completed when sign-in expires %s the receipt', async (when) => {
    const { chats, notify, service, turn, signIn, runId } = await startTrial()
    // 对话已经答完，工具关掉才报完成。这时失效的登录连停止请求也会被拒绝。
    if (when === 'after') turn.complete()
    chats.changeLease(null)
    const expired = service.expireAccount()
    if (when === 'before') {
      await vi.advanceTimersByTimeAsync(700)
      turn.complete()
    }
    await expired
    expect(await signIn()).toMatchObject({
      ok: true, data: { runs: [{ runId, status: 'completed', summary: '整理好了', resume: null, requestCount: 1 }] },
    })
    expect(await service.continueRun({ runId, clientRequestId: 'again' })).toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
    expect(chats.turns).toHaveLength(1)
    expect(notify).not.toHaveBeenCalled()
    await service.dispose()
  })

  it('does not offer to send again when the expired sign-in cannot confirm a result', async () => {
    const { chats, service, turn, signIn, runId } = await startTrial()
    chats.changeLease(null)
    const expired = service.expireAccount()
    await vi.advanceTimersByTimeAsync(20_000)
    await expired
    expect(await signIn()).toMatchObject({ ok: true, data: { runs: [{ runId, status: 'unconfirmed', resume: null }] } })
    turn.complete('上一次登录的旧回执')
    await vi.advanceTimersByTimeAsync(0)
    expect(await service.getOverview()).toMatchObject({ data: { runs: [{ runId, status: 'unconfirmed', summary: '' }] } })
    expect(await service.continueRun({ runId, clientRequestId: 'again' })).toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
    expect(chats.turns).toHaveLength(1)
    await service.dispose()
  })

  it.each([true, false])('only offers to continue a stopped trial when the tool closed (%s)', async (closed) => {
    const { chats, service, signIn, runId } = await startTrial()
    if (!closed) chats.loseTool()
    chats.changeLease(null)
    const expired = service.expireAccount()
    await vi.advanceTimersByTimeAsync(700)
    chats.accountSwitched(null)
    await expired
    const expected = closed ? { status: 'stopped', resume: 'continue' } : { status: 'unconfirmed', resume: null }
    expect(await signIn()).toMatchObject({ ok: true, data: { runs: [{ runId, ...expected }] } })
    await service.dispose()
  })

  it('does not treat a lost approval prompt as proof the tool has stopped', async () => {
    const { chats, service, turn, signIn, runId } = await startTrial()
    void turn.askApproval()
    await vi.advanceTimersByTimeAsync(0)
    chats.loseTool()
    chats.changeLease(null)
    const expired = service.expireAccount()
    chats.accountSwitched(null)
    await expired
    expect(await signIn()).toMatchObject({
      data: { runs: [{ runId, status: 'unconfirmed', resume: null, pendingRequestId: null }] },
    })
    await service.dispose()
  })

  it('keeps the answer with its original owner while the next account signs in', async () => {
    const { chats, notify, service, turn, signIn, runId } = await startTrial()
    chats.changeLease(null)
    const expired = service.expireAccount()
    const other = { ...account, userId: 2, sessionRevision: 3 }
    chats.changeLease(other)
    const switching = service.switchAccount(other)
    await vi.advanceTimersByTimeAsync(700)
    turn.complete()
    await Promise.all([expired, switching])
    expect(await service.getOverview()).toMatchObject({ ok: true, data: { runs: [] } })
    expect(await signIn()).toMatchObject({ data: { runs: [{ runId, status: 'completed', summary: '整理好了' }] } })
    expect(notify).not.toHaveBeenCalled()
    expect(chats.turns).toHaveLength(1)
    await service.dispose()
  })
})
