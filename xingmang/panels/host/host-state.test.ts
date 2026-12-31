import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk, type AccountProfileSnapshot, type AccountSessionSnapshot, type UiResult } from '../../core/index'
import { createFakeBalance, createFakeBridge, createFakeSession, fakeWindowState, settle, type FakeBridge } from './fake-bridge'
import { createInitialHostState, followHostAccount, mountHostSession, observeInviteReward, type HostUiState } from './host-state'
import { diagnosisRequest } from './page-request'
import { createObservable } from './observable'

const expiredNotice = { expiredUserId: 7, identifierHint: 'member@example.com', reason: 'sessionExpired', customerMessage: '登录已过期' } as const

function mount({ bridge }: FakeBridge, scheduleReadyFrame = (draw: () => void) => { draw(); return () => undefined }) {
  const view = { state: createInitialHostState() as HostUiState }
  const chat = { disconnect: vi.fn(), connect: vi.fn(() => chat.disconnect), signIn: vi.fn(), catalogSettled: vi.fn(async () => undefined), noteBalance: vi.fn(), unsent: false, listeners: new Set<() => void>(), subscribe(listener: () => void) { chat.listeners.add(listener); return () => { chat.listeners.delete(listener) } }, hasUnsentWords: () => chat.unsent }
  const pages: string[] = []
  const session = mountHostSession(bridge, { updateState: (updater) => { view.state = updater(view.state) }, chat, scheduleReadyFrame, onPageRequested: (page, opened) => { pages.push(page); opened?.() } })
  return { view, chat, session, pages }
}

describe('host session', () => {
  it('ignores old invitation reads and hides the reward while a transfer is unresolved', async () => {
    const answers: Array<(amount: number) => void> = []
    const transferReward = vi.fn(async () => uiErr('TRANSFER_UNCERTAIN' as const, '未收到结果'))
    const { api, reward, clear } = observeInviteReward({
      getSummary: () => new Promise(resolve => {
        answers.push(availableReward => resolve(uiOk({
          accountName: '示例', balance: 1, code: null, qr: null, rebatePercent: null, invitedCount: 2,
          joinedSinceLastVisit: false, availableReward, totalReward: 8, records: null, transferAllOnly: true,
        })))
      }),
      transferReward, subscribe: vi.fn(), copyCode: vi.fn(), copyLink: vi.fn(), copyImage: vi.fn(), saveImage: vi.fn(),
    })
    expect(answers).toHaveLength(0)
    const first = api.getSummary()
    const second = api.getSummary()
    answers[1](3)
    await second
    answers[0](7)
    await first
    expect(reward.getState()).toBe(3)
    const transfer = api.transferReward({ kind: 'all' })
    expect(reward.getState()).toBeNull()
    await expect(transfer).resolves.toMatchObject({ ok: false, error: { code: 'TRANSFER_UNCERTAIN' } })
    expect(transferReward).toHaveBeenCalledExactlyOnceWith({ kind: 'all' })
    const pending = api.getSummary()
    clear()
    answers[2](3)
    await pending
    expect(reward.getState()).toBeNull()
  })

  it('keeps the subscription hint scoped to the current account and login', async () => {
    const fake = createFakeBridge()
    const { session, view } = mount(fake)
    await settle()
    const item = {
      id: 1, planId: 1, planTitle: '套餐', status: 'active', source: 'test',
      remainingQuotaStatus: 'unknown', remainingAmount: null, amountTotal: null, amountUsed: null,
      startedAt: '2026-01-01T00:00:00Z', endsAt: '2027-01-01T00:00:00Z', nextResetAt: null,
    } as const
    function report(sessionRevision: number, active = true) {
      fake.emit.billing({
        type: 'subscription-changed', sessionRevision,
        subscription: {
          state: active ? 'subscribed' : 'unsubscribed', billingPreference: null,
          activeSubscriptions: active ? [item, { ...item, endsAt: 'unknown' }] : [], allSubscriptions: [item],
        },
      })
    }
    report(1)
    expect(view.state.subscriptionEndsAt).toBe(Date.parse(item.endsAt))
    report(1, false)
    expect(view.state.subscriptionEndsAt).toBeUndefined()
    report(1)
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: createFakeSession({ userId: 9, revision: 2 }) })
    report(1)
    expect(view.state.subscriptionEndsAt).toBeUndefined()
    report(2)
    expect(view.state.subscriptionEndsAt).toBe(Date.parse(item.endsAt))
    fake.emit.account({ type: 'session-expired', sessionRevision: 3, notice: expiredNotice })
    report(2)
    expect(view.state.subscriptionEndsAt).toBeUndefined()
    session.dispose()
  })

  it('delivers scale shortcuts without replacing window state or navigating', async () => {
    const fake = createFakeBridge()
    const onScaleRequested = vi.fn()
    const onPageRequested = vi.fn()
    const updateState = vi.fn()
    const session = mountHostSession(fake.bridge, { updateState, onScaleRequested, onPageRequested })
    await settle()
    updateState.mockClear()
    fake.emit.window({ type: 'scale-requested', shortcut: 'larger' })
    session.dispose()
    fake.emit.window({ type: 'scale-requested', shortcut: 'reset' })
    expect(onScaleRequested.mock.calls).toEqual([['larger']])
    expect(onPageRequested).not.toHaveBeenCalled()
    expect(updateState).not.toHaveBeenCalled()
  })

  it('reports a notification for another account without navigating or changing window state', async () => {
    const fake = createFakeBridge()
    const requested = vi.fn()
    const mismatch = vi.fn()
    const updateState = vi.fn()
    const session = mountHostSession(fake.bridge, { updateState, onPageRequested: requested, onNotificationAccountMismatch: mismatch })
    await settle()
    updateState.mockClear()
    fake.emit.window({ type: 'notification-account-mismatch' })
    expect(mismatch).toHaveBeenCalledOnce()
    expect(requested).not.toHaveBeenCalled()
    expect(updateState).not.toHaveBeenCalled()
    session.dispose()
  })

  it('leaves no pending diagnosis when the host cannot leave the current page', async () => {
    const fake = createFakeBridge()
    const requested = vi.fn()
    const session = mountHostSession(fake.bridge, { updateState: () => undefined, onPageRequested: requested })
    await settle()
    fake.emit.window({ type: 'page-requested', page: 'help', source: 'notification' })
    expect(requested).toHaveBeenCalledTimes(1)
    expect(requested).toHaveBeenCalledWith('help', expect.any(Function), 'notification')
    expect(diagnosisRequest.take()).toBeNull()
    session.dispose()
  })

  it('opens diagnostics inside help once for a system notification', async () => {
    const fake = createFakeBridge()
    const { pages, session } = mount(fake)
    await settle()
    fake.emit.window({ type: 'page-requested', page: 'agents', source: 'notification' })
    expect(diagnosisRequest.take()).toBeNull()
    fake.emit.window({ type: 'page-requested', page: 'help', source: 'notification' })
    expect(pages).toEqual(['agents', 'help'])
    expect(diagnosisRequest.take()).toBe(true)
    expect(diagnosisRequest.take()).toBeNull()
    session.dispose()
  })

  it('says it is ready only after the window, the sign-in and the AI list are settled, without waiting for the balance', async () => {
    let answerSession!: (result: UiResult<AccountSessionSnapshot, never>) => void
    let settleCatalog!: () => void
    const reportReady = vi.fn(async () => uiOk({ recorded: true as const }))
    const fake = createFakeBridge({
      window: { reportReady },
      account: { getSession: () => new Promise((resolve) => { answerSession = resolve }) },
      billing: { getBalance: () => new Promise(() => undefined) },
    })
    const { chat, view } = mount(fake)
    chat.catalogSettled.mockImplementation(() => new Promise((resolve) => { settleCatalog = () => resolve(undefined) }))
    await settle()
    expect(reportReady).not.toHaveBeenCalled()
    expect(view.state.phase).toBe('starting')
    answerSession(uiOk(createFakeSession()))
    await settle()
    expect(reportReady).not.toHaveBeenCalled()
    settleCatalog()
    await settle()
    expect(view.state.balanceLoading).toBe(true)
    expect(reportReady).toHaveBeenCalledTimes(1)
    expect(reportReady).toHaveBeenCalledWith({ busy: false, work: [] })
  })

  it('shows the login page when the sign-in cannot be read at all', async () => {
    const { view } = mount(createFakeBridge({ account: { getSession: async () => { throw new Error('gone') } } }))
    await settle()
    expect(view.state.phase).toBe('signed-out')
  })

  it('removes every subscription when disposed', async () => {
    const fake = createFakeBridge()
    const { chat, session } = mount(fake)
    await settle()
    expect(fake.listenerCount()).toBe(3)
    session.dispose()
    expect(fake.listenerCount()).toBe(0)
    expect(chat.disconnect).toHaveBeenCalledOnce()
  })

  it('resets personal UI on every owner change even before the next render, but not on renewal', async () => {
    const fake = createFakeBridge()
    const onOwnerChange = vi.fn()
    const session = mountHostSession(fake.bridge, { updateState: () => undefined, onOwnerChange })
    await settle()
    expect(onOwnerChange).toHaveBeenCalledOnce()
    fake.emit.account({ type: 'session-expired', sessionRevision: 2, notice: expiredNotice })
    session.applySession(createFakeSession({ revision: 3 }))
    expect(onOwnerChange).toHaveBeenCalledOnce()
    session.applySession(createFakeSession({ revision: 4, lease: { userId: 7, siteId: 'api', sessionRevision: 4 } }))
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: 5, lease: null })
    session.applySession(createFakeSession({ revision: 6 }))
    expect(onOwnerChange).toHaveBeenCalledTimes(4)
    session.dispose()
  })

  it('renews work left by a page only for the same owner, including the site, and ends it on disposal', async () => {
    const fake = createFakeBridge()
    const forSession = vi.spyOn(fake.bridge.domains, 'forSession')
    const { session, chat } = mount(fake)
    await settle()
    const renew = vi.fn()
    const owner = followHostAccount(chat, renew)
    session.applySession(createFakeSession({ revision: 2 }))
    expect(forSession).toHaveBeenCalledWith(2)
    expect(renew).toHaveBeenCalledWith(forSession.mock.results[0]!.value)
    expect(owner.aborted).toBe(false)
    session.applySession(createFakeSession({ revision: 3, lease: { userId: 7, siteId: 'api', sessionRevision: 3 } }))
    expect(owner.aborted).toBe(true)
    session.applySession(createFakeSession({ revision: 4 }))
    expect(renew).toHaveBeenCalledOnce()
    const returned = followHostAccount(chat, renew)
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: 5, lease: null })
    expect(returned.aborted).toBe(true)
    session.applySession(createFakeSession({ revision: 6 }))
    const last = followHostAccount(chat, renew)
    session.dispose()
    expect(last.aborted).toBe(true)
    expect(fake.listenerCount()).toBe(0)
  })

  it('shows the name the customer chose although the sign-in only carries the login name', async () => {
    const nameless = createFakeSession()
    const session = { ...nameless, account: { ...nameless.account!, displayName: null } }
    const profile = { userId: 7, username: 'member-7', displayName: '小林' } as AccountProfileSnapshot
    const fake = createFakeBridge({ account: { getSession: async () => uiOk(session), getProfile: async () => uiOk(profile) } })
    const { view } = mount(fake)
    await settle()
    expect(view.state.accountName).toBe('小林')
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: { ...session, sessionRevision: 2 } })
    expect(view.state).toMatchObject({ accountName: '小林', sessionRevision: 2 })
  })

  it('clears the name, the balance and the chats on sign-out', async () => {
    const fake = createFakeBridge()
    const { chat, view } = mount(fake)
    await settle()
    expect(view.state).toMatchObject({ phase: 'signed-in', accountName: '客户甲', balance: '2.50', siteId: 'xm' })
    expect(chat.signIn).toHaveBeenLastCalledWith('xm:7')
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
    expect(view.state).toMatchObject({ phase: 'signed-out', accountName: '未登录', balance: null, accountUserId: null, sessionRevision: null })
    expect(chat.signIn).toHaveBeenLastCalledWith(null)
  })

  it('keeps the window state that arrived by event when the first read is slower', async () => {
    let answerWindow!: (result: UiResult<typeof fakeWindowState, never>) => void
    const fake = createFakeBridge({ window: { getState: () => new Promise((resolve) => { answerWindow = resolve }) } })
    const { view } = mount(fake)
    fake.emit.window({ type: 'state-changed', state: { ...fakeWindowState, maximized: true, theme: 'dark', themeChoice: 'dark' } })
    answerWindow(uiOk(fakeWindowState))
    await settle()
    expect(view.state).toMatchObject({ maximized: true, theme: 'dark', themeChoice: 'dark' })
  })

  it('takes a window that no longer says it is full screen as not full screen', async () => {
    const fake = createFakeBridge({ window: { getState: async () => uiOk({ ...fakeWindowState, fullScreen: true }) } })
    const { view } = mount(fake)
    await settle()
    expect(view.state.fullScreen).toBe(true)
    fake.emit.window({ type: 'state-changed', state: fakeWindowState })
    expect(view.state.fullScreen).toBe(false)
  })

  it('says it is busy while words are waiting to be sent, once per change', async () => {
    const reportReady = vi.fn(async (_activity: { readonly busy: boolean }) => uiOk({ recorded: true as const }))
    const { chat, session } = mount(createFakeBridge({ window: { reportReady } }))
    const type = (unsent: boolean) => { chat.unsent = unsent; for (const listener of [...chat.listeners]) listener() }
    await settle()
    type(true)
    type(true)
    type(false)
    expect(reportReady.mock.calls.map(([{ busy }]) => busy)).toEqual([false, true, false])
    session.dispose()
    type(true)
    expect(reportReady).toHaveBeenCalledTimes(3)
  })

  it('keeps the renderer busy until the last page or conversation is safe to release', async () => {
    const reports: unknown[] = []
    const { bridge } = createFakeBridge({ window: {
      reportReady: async (activity) => { reports.push(activity); return uiOk({ recorded: true as const }) },
    } })
    const pageActivity = createObservable(true)
    const words = createObservable(false)
    const session = mountHostSession(bridge, {
      updateState: () => undefined, scheduleReadyFrame: (draw) => { draw(); return () => undefined },
      pageActivity,
      chat: {
        connect: () => () => undefined, signIn: () => undefined, catalogSettled: async () => undefined, noteBalance: () => undefined,
        subscribe: words.subscribe, hasUnsentWords: words.getState,
      },
    })
    await settle()
    expect(reports).toEqual([{ busy: true, work: [] }])
    words.setState(() => true)
    pageActivity.setState(() => false)
    expect(reports).toHaveLength(1)
    words.setState(() => false)
    pageActivity.setState(() => true)
    session.dispose()
    pageActivity.setState(() => false)
    expect(reports).toEqual([{ busy: true, work: [] }, { busy: false, work: [] }, { busy: true, work: [] }])
  })

  it('passes on the page the tray asks for without touching the window state', async () => {
    const fake = createFakeBridge()
    const { pages, view } = mount(fake)
    await settle()
    const before = view.state
    fake.emit.window({ type: 'page-requested', page: 'recharge' })
    expect(pages).toEqual(['recharge'])
    expect(view.state).toEqual(before)
  })

  it('drops a session and a balance that answer after the customer has signed out', async () => {
    let answerSession!: (result: UiResult<AccountSessionSnapshot, never>) => void
    const fake = createFakeBridge({ account: { getSession: () => new Promise((resolve) => { answerSession = resolve }) } })
    const { chat, view } = mount(fake)
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
    answerSession(uiOk(createFakeSession()))
    await settle()
    expect(view.state).toMatchObject({ phase: 'signed-out', balance: null })
    expect(chat.signIn).not.toHaveBeenCalled()
  })

  it('does not show the previous balance after switching to another person', async () => {
    const answers: Array<(amount: number) => void> = []
    const fake = createFakeBridge({ billing: { getBalance: () => new Promise((resolve) => { answers.push((amount) => resolve(uiOk(createFakeBalance(amount)))) }) } })
    const { chat, view } = mount(fake)
    await settle()
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: createFakeSession({ userId: 8, revision: 2 }) })
    expect(view.state).toMatchObject({ accountName: '客户乙', balance: null, balanceLoading: true })
    expect(chat.signIn).toHaveBeenLastCalledWith('xm:8')
    answers[0]?.(99)
    await settle()
    expect(view.state.balance).toBeNull()
    answers[1]?.(3)
    await settle()
    expect(view.state.balance).toBe('3.00')
  })

  it('keeps the page content when the sign-in expires, and wipes it only when another person signs in', async () => {
    const fake = createFakeBridge()
    const { chat, view } = mount(fake)
    await settle()
    chat.signIn.mockClear()
    fake.emit.account({ type: 'session-expired', sessionRevision: 2, notice: expiredNotice })
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: createFakeSession({ userId: null, revision: 2, expiredNotice }) })
    expect(view.state).toMatchObject({ phase: 'expired', accountName: '客户甲', balance: '2.50', authenticated: false, sessionRevision: null, loginHint: 'member@example.com' })
    expect(chat.signIn).not.toHaveBeenCalled()
    fake.emit.account({ type: 'session-changed', sessionRevision: 3, session: createFakeSession({ revision: 3 }) })
    expect(view.state).toMatchObject({ phase: 'signed-in', balance: '2.50' })
    expect(chat.signIn.mock.calls).toEqual([['xm:7']])
    fake.emit.account({ type: 'session-changed', sessionRevision: 4, session: createFakeSession({ userId: 8, revision: 4 }) })
    expect(chat.signIn).toHaveBeenLastCalledWith('xm:8')
    expect(view.state.balance).toBeNull()
  })

  it('captures warnings before hiding the settings editor and ignores duplicate expiry notifications', async () => {
    const fake = createFakeBridge()
    let state = createInitialHostState()
    const onExpired = vi.fn(() => state.phase)
    const session = mountHostSession(fake.bridge, { updateState: update => { state = update(state) }, onExpired })
    await settle()
    fake.emit.account({ type: 'session-expired', sessionRevision: 2, notice: expiredNotice })
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: createFakeSession({ userId: null, revision: 2, expiredNotice }) })
    expect(onExpired).toHaveBeenCalledOnce()
    expect(onExpired).toHaveReturnedWith('signed-in')
    session.applySession(createFakeSession({ revision: 3 }))
    fake.emit.account({ type: 'session-changed', sessionRevision: 4, session: createFakeSession({ userId: null, revision: 4, expiredNotice }) })
    expect(onExpired).toHaveBeenCalledTimes(2)
    session.dispose()
  })

  it('reports each transition to signed in even if another expiry follows before the UI renders', async () => {
    const fake = createFakeBridge()
    const onAuthenticated = vi.fn()
    const session = mountHostSession(fake.bridge, { updateState: () => undefined, onAuthenticated })
    await settle()
    expect(onAuthenticated).toHaveBeenCalledOnce()
    onAuthenticated.mockClear()

    fake.emit.account({ type: 'session-expired', sessionRevision: 2, notice: expiredNotice })
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
    expect(onAuthenticated).not.toHaveBeenCalled()
    const recovered = createFakeSession({ revision: 3, pendingNewPasswordSetup: true })
    fake.emit.account({ type: 'session-changed', sessionRevision: 3, session: recovered })
    session.applySession(recovered)
    fake.emit.account({ type: 'session-expired', sessionRevision: 4, notice: expiredNotice })
    expect(onAuthenticated).toHaveBeenCalledOnce()
    session.applySession(createFakeSession({ revision: 5 }))
    expect(onAuthenticated).toHaveBeenCalledTimes(2)
    session.dispose()
  })

  it('opens the login page with the account filled in when the sign-in had already expired at start', async () => {
    const { view } = mount(createFakeBridge({ account: { getSession: async () => uiOk(createFakeSession({ userId: null, expiredNotice })) } }))
    await settle()
    expect(view.state).toMatchObject({ phase: 'signed-out', loginHint: 'member@example.com' })
    expect(view.state).toMatchObject({ loginMessage: '登录已过期' })
  })

  it('shows why the startup retry signed out and clears the notice on the next login', async () => {
    const fake = createFakeBridge({ account: { getSession: async () => uiOk(createFakeSession({
      userId: null, restoring: { userId: 7, retrying: true, customerMessage: '正在重试' },
    })) } })
    const { view } = mount(fake)
    await settle()
    expect(view.state).toMatchObject({ phase: 'restoring', loginMessage: null })
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
    expect(view.state.phase).toBe('restoring')
    fake.emit.account({ type: 'session-changed', sessionRevision: 2, session: createFakeSession({ userId: null, revision: 2, expiredNotice }) })
    expect(view.state).toMatchObject({ phase: 'signed-out', loginMessage: '登录已过期' })
    fake.emit.account({ type: 'session-changed', sessionRevision: 3, session: createFakeSession({ revision: 3 }) })
    expect(view.state).toMatchObject({ phase: 'signed-in', loginMessage: null })
  })

  it('goes to the app while the last sign-in is still being restored', async () => {
    const restoring = { userId: 7, retrying: true, customerMessage: '网络恢复后会自动登录' }
    const { chat, view } = mount(createFakeBridge({ account: { getSession: async () => uiOk(createFakeSession({ userId: null, restoring })) } }))
    await settle()
    expect(view.state).toMatchObject({ phase: 'restoring', accountName: '正在登录', restoringMessage: '网络恢复后会自动登录' })
    expect(chat.signIn).not.toHaveBeenCalled()
  })

  it('does nothing to the content when the same sign-in is reported again', async () => {
    const fake = createFakeBridge()
    const { chat, view } = mount(fake)
    await settle()
    chat.signIn.mockClear()
    fake.emit.account({ type: 'session-changed', sessionRevision: 1, session: createFakeSession() })
    expect(chat.signIn).not.toHaveBeenCalled()
    expect(view.state.balanceLoading).toBe(false)
  })

  it('tells the customer why the balance could not be read, except while accounts are being switched', async () => {
    const getBalance = vi.fn(async () => uiErr('NETWORK_ERROR' as const, '网络连接失败'))
    const { session, view } = mount(createFakeBridge({ billing: { getBalance } }))
    await settle()
    expect(view.state).toMatchObject({ balance: null, balanceLoading: false })
    await expect(session.reloadBalance()).resolves.toBe('网络连接失败')
    getBalance.mockImplementation(async () => uiErr('ACCOUNT_SWITCHED' as never, '正在切换账号'))
    await expect(session.reloadBalance()).resolves.toBeUndefined()
    expect(view.state.balanceLoading).toBe(true)
  })

  it('tells the chats about a new balance so a stopped one can go on', async () => {
    const fake = createFakeBridge()
    const { chat, view } = mount(fake)
    await settle()
    fake.emit.billing({ type: 'balance-changed', sessionRevision: 1, balance: createFakeBalance(12.5) })
    expect(view.state.balance).toBe('12.50')
    expect(chat.noteBalance).toHaveBeenLastCalledWith(12.5, '$12.50')
  })

  describe('with a balance that never answers', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('stops spinning after fifteen seconds', async () => {
      const { view } = mount(createFakeBridge({ billing: { getBalance: () => new Promise(() => undefined) } }))
      await vi.advanceTimersByTimeAsync(14_900)
      expect(view.state.balanceLoading).toBe(true)
      await vi.advanceTimersByTimeAsync(200)
      expect(view.state).toMatchObject({ balance: null, balanceLoading: false })
    })
  })
})
