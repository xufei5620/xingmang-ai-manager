import { describe, expect, it, vi } from 'vitest'
import { InstallCancelledError } from '../install-cancellation'
import { InstallAccountGateError } from '../install-account-gate'
import { npmDownloadTimedOutReason } from '../npm-failure-reasons'
import { buildProblemCode } from '../problem-reports/codes'
import type { FirstRunCustomerProfile, FirstRunProvider } from './default-tool'
import { createFirstRunDispatcher, type FirstRunChatPort, type FirstRunDispatchOutcome, type FirstRunToolReadiness } from './dispatch'
import { createFirstRunService, type FirstRunServiceOptions } from './first-run-service'
import { createCliInstaller, type FirstRunInstaller, type FirstRunInstallProgress } from './installers'
import type { UiAccountLease } from '../ui-bridge/core/common'
import type { FirstRunDomainEvent, FirstRunEnqueuePendingSendInput } from '../ui-bridge/core/first-run-contract'
import { createInstallFailureObserver, noteCliFailureStage, type UsageOperation } from '../usage-stats'

const gib = 1024 ** 3
const message: FirstRunEnqueuePendingSendInput = {
  text: '帮我整理这份会议记录', attachmentIds: ['att-1'], skillIds: ['周报整理', 'PDF 处理'], folderId: 'folder-1',
  modelId: 'model-1', reasoningEffort: 'high', permissionMode: 'ask', interactionMode: null, fastMode: false,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve()
}

function reportedInstallCode(operations: readonly UsageOperation[]) {
  expect(operations).toHaveLength(1)
  const [event] = operations
  if (!('kind' in event) || !event.detail || event.target === 'opencode' || event.toolUpdate) throw new Error('expected an install failure')
  return buildProblemCode({ kind: 'install', target: event.target, ...event.detail })
}

function createWorld(overrides: Partial<FirstRunServiceOptions> = {}) {
  const world = {
    lease: { siteId: 'xm', userId: 7, sessionRevision: 1 } as UiAccountLease | null,
    balance: 100,
    availability: { dsh: 'not-installed', codex: 'not-installed', claude: 'not-installed' } as Record<string, FirstRunProvider['availability']>,
    billing: { dsh: 'xingmang-account' } as Record<string, 'xingmang-account' | 'customer-own-credential'>,
    profile: { customerKind: 'new', explicitDefaultProviderId: null, lastUsedProviderId: null } as FirstRunCustomerProfile,
    needsElevation: false,
    confirmInstall: undefined as FirstRunInstaller['confirmInstall'],
    installs: [] as Array<{ id: string; signal: AbortSignal; progress(value: FirstRunInstallProgress): void; done: ReturnType<typeof deferred<void>> }>,
    /** 站点真正收下、会扣钱的请求。 */
    paid: [] as Array<{ clientRequestId: string; text: string; attachments: string[] }>,
    attempts: [] as string[],
    chatReady: Promise.resolve(),
    permissions: undefined as FirstRunProvider['permissionSupport'],
    models: undefined as FirstRunProvider['models'],
    conversations: 0,
    created: [] as Array<Parameters<FirstRunChatPort['createConversation']>[0]>,
    events: [] as FirstRunDomainEvent[],
  }
  const chat: FirstRunChatPort = {
    async createConversation(input) {
      world.created.push(input)
      world.conversations += 1
      return { ok: true, data: { conversationId: `chat-${world.conversations}` } }
    },
    async submitTurn(input) {
      world.attempts.push(input.clientRequestId)
      if (world.balance <= 0) {
        return { outcome: 'not-sent', error: { code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足，请充值后再发送。', actionHint: 'topup' } }
      }
      world.paid.push({ clientRequestId: input.clientRequestId, text: input.text, attachments: input.attachments.map((item) => item.attachmentId) })
      return { outcome: 'accepted', turnId: `turn-${world.paid.length}` }
    },
  }
  function installerFor(id: string): FirstRunInstaller {
    return {
      needsElevation: async () => world.needsElevation,
      confirmInstall: world.confirmInstall,
      install({ signal, onProgress }) {
        const done = deferred<void>()
        world.installs.push({ id, signal, progress: onProgress, done })
        return done.promise
      },
    }
  }
  const whenToolReady = overrides.whenToolReady ?? (async () => ({ status: 'ready' as const }))
  const host = createFirstRunService({
    getLease: () => world.lease,
    listProviders: async () => Object.entries(world.availability).map(([id, availability]) => ({
      id, displayName: id === 'dsh' ? 'DeepSeek' : id, homepageFeatured: true, availability,
      billingSource: { activeSource: world.billing[id] ?? 'xingmang-account' }, models: world.models,
      permissionSupport: world.permissions ?? (availability === 'ready' && (id === 'codex' || id === 'claude')
        ? { supported: true, modes: ['ask'], defaultMode: 'ask' } : undefined),
    })),
    readProfile: async () => world.profile,
    saveExplicitDefault: async (_lease, explicitDefaultProviderId) => { world.profile = { ...world.profile, explicitDefaultProviderId } },
    installerFor,
    readInstallDiskSpace: async () => ({ availableBytes: 50 * gib, totalBytes: 100 * gib, measuredPath: 'C:\\Users\\someone', deviceId: 1 }),
    whenChatReady: () => world.chatReady,
    whenToolReady,
    retryToolSetup: async () => undefined,
    dispatch: createFirstRunDispatcher({
      chat,
      whenToolReady,
      resolveAttachments: (ids) => ids.map((attachmentId) => ({ attachmentId, name: 'a.txt', kind: 'text', sizeBytes: 3 })),
    }),
    upgradeNotice: {
      snapshot: () => ({
        visible: false, previousVersion: null, upgradedForMajor: '1.0', seen: false, seenAt: null, relocationLinks: [],
        rollbackWindowDays: 7, rollbackTargetVersion: null, customerMessage: '',
      }),
      markSeen: async () => { throw new Error('not expected') },
      whenSaved: async () => undefined,
    },
    artifacts: { register: () => { throw new Error('not expected') }, list: () => [], open: async () => { throw new Error('not expected') } },
    ...overrides,
  })
  host.service.subscribe((event) => world.events.push(event))

  async function finishInstall(id = 'dsh'): Promise<void> {
    world.availability[id] = 'ready'
    world.installs.at(-1)?.done.resolve()
    await settle()
  }
  /** 跟真的一样：先叫停，再换登录，再说换没换人，最后收尾。 */
  async function switchAccount(lease: UiAccountLease | null, userChanged: boolean): Promise<void> {
    const stopped = host.quiesce()
    world.lease = lease
    host.onAccountChanged({ userChanged })
    void stopped
    host.transitionSettled()
    await settle()
  }
  async function state() {
    const result = await host.service.getState()
    if (!result.ok) throw new Error(result.error.code)
    await settle()
    return result.data
  }
  async function enqueue(input: FirstRunEnqueuePendingSendInput = message): Promise<string> {
    const result = await host.service.enqueuePendingSend(input)
    if (!result.ok || !result.data.pendingSendId) throw new Error(result.ok ? 'missing id' : result.error.code)
    return result.data.pendingSendId
  }
  return { world, host, service: host.service, state, finishInstall, enqueue, switchAccount }
}

describe('first run journey', () => {
  it.each(['codex', 'claude'])('uses the displayed permission from the pending controller through %s conversation creation', async (id) => {
    const whenToolReady = vi.fn<() => Promise<FirstRunToolReadiness>>()
      .mockResolvedValueOnce({ status: 'needs-attention', reason: '重新选择来源', action: 'switch-source' })
      .mockResolvedValue({ status: 'ready' })
    const { world, state, enqueue, service, finishInstall } = createWorld({ whenToolReady })
    world.profile = { ...world.profile, explicitDefaultProviderId: id }
    await state()
    await enqueue({ ...message, permissionMode: 'full-access' })
    world.permissions = { supported: true, modes: ['full-access', 'ask'], defaultMode: 'full-access' }
    await finishInstall(id)
    const snapshot = await state()
    const choice = { permissionMode: 'ask' as const }
    const providers = [{ id, permissions: [{ id: 'ask' }, { id: 'full-access' }] }]
    const ports = {
      firstRun: service, getSnapshot: () => snapshot,
      chat: {
        getState: () => ({ providerId: id, providers, choices: { [id]: choice } }),
        sendFromHome: vi.fn(), reloadCatalog: vi.fn(), clearHome: vi.fn(), returnToHome: vi.fn(),
      },
      notify: vi.fn(), onOpenConversation: vi.fn(), onOpenPending: vi.fn(), onLeavePending: vi.fn(),
    }
    // 跑真正的界面控制器，但不把整个 JSX 组件树并进主进程的编译范围。
    const { createPendingControl } = await vi.importActual<{
      createPendingControl(input: typeof ports): { install(): Promise<void> }
    }>('../../xingmang/panels/host/first-run/pending-control')
    const control = createPendingControl(ports)
    await Promise.all([control.install(), control.install()])
    await settle()
    expect(world.created).toEqual([expect.objectContaining({ providerId: id, permissionMode: 'ask' })])
    expect(world.paid).toHaveLength(1)
  })

  it.each(['codex', 'claude'])('requires a fresh selection if the queued %s permission disappeared', async (id) => {
    const { world, state, enqueue, finishInstall } = createWorld()
    world.profile = { ...world.profile, explicitDefaultProviderId: id }
    await state()
    await enqueue({ ...message, permissionMode: 'full-access' })
    world.permissions = { supported: true, modes: ['ask'], defaultMode: 'ask' }
    await finishInstall(id)
    expect((await state()).pendingSend).toMatchObject({ phase: 'dispatch-failed', failureCode: 'PERMISSION_MODE_REQUIRED' })
    expect(world.created).toEqual([])
  })

  it('stops when an installed tool cannot confirm any permissions', async () => {
    const { world, state, enqueue, finishInstall } = createWorld()
    world.profile = { ...world.profile, explicitDefaultProviderId: 'codex' }
    await state()
    await enqueue()
    world.permissions = { supported: false }
    await finishInstall('codex')
    expect((await state()).pendingSend.failureCode).toBe('PERMISSION_MODE_REQUIRED')
    expect(world.created).toEqual([])
  })

  it.each(['offline', 'empty', 'unavailable'])('only rereads the catalog after configuration succeeds but the catalog is %s', async (failure) => {
    const whenToolReady = vi.fn<() => Promise<FirstRunToolReadiness>>()
      .mockResolvedValueOnce({ status: 'needs-attention', reason: '重试', action: 'retry' })
      .mockResolvedValue({ status: 'ready' })
    const retryToolSetup = vi.fn(async () => undefined)
    const { world, state, service, enqueue, finishInstall } = createWorld({ whenToolReady, retryToolSetup })
    world.profile = { ...world.profile, explicitDefaultProviderId: 'codex' }
    await state()
    await enqueue()
    await finishInstall('codex')
    const catalog = deferred<void>()
    world.chatReady = catalog.promise
    if (failure === 'empty') world.models = []
    if (failure === 'unavailable') world.availability.codex = 'unavailable'
    await service.retryDefaultToolInstall()
    if (failure === 'offline') catalog.reject(new Error('ECONNRESET'))
    else catalog.resolve()
    await settle()
    expect((await state()).installState).toMatchObject({ phase: 'failed', catalogUnavailable: true, customerMessage: expect.stringContaining('模型') })
    expect(world.created).toEqual([])
    world.chatReady = Promise.resolve()
    world.models = [{ id: 'model-1', isDefault: true }]
    world.availability.codex = 'ready'
    await service.retryDefaultToolInstall()
    await settle()
    expect(world.installs).toHaveLength(1)
    expect(retryToolSetup).toHaveBeenCalledOnce()
    expect(world.paid).toHaveLength(1)
  })

  it.each(['codex', 'claude'])('waits for %s configuration before reporting success and retries without reinstalling', async (id) => {
    const initial = deferred<FirstRunToolReadiness>()
    const repair = deferred<void>()
    let configured = false
    const whenToolReady = vi.fn(async (): Promise<FirstRunToolReadiness> => configured ? { status: 'ready' } : initial.promise)
    const retryToolSetup = vi.fn(async () => { await repair.promise; configured = true })
    const onInstallFinished = vi.fn()
    const { world, state, host, service, enqueue, finishInstall } = createWorld({ whenToolReady, retryToolSetup, onInstallFinished })
    world.profile = { customerKind: 'new', explicitDefaultProviderId: id, lastUsedProviderId: null }
    await state()
    const pendingSendId = await enqueue()
    await finishInstall(id)
    await host.onToolsChanged()
    expect((await state()).installState).toMatchObject({ providerId: id, phase: 'verifying', step: 'configure' })
    expect(whenToolReady).toHaveBeenCalledWith(id)
    initial.resolve({ status: 'needs-attention', reason: '请重试。', action: 'retry' })
    await settle()
    await host.onToolsChanged()
    expect(await state()).toMatchObject({
      installState: { phase: 'failed', actionHint: 'configure-tool', retryable: true },
      pendingSend: { pendingSendId, phase: 'paused-on-install-failed', draft: { text: message.text } },
    })
    expect(world.events.some(event => event.type === 'install-state-changed' && event.installState.phase === 'ready')).toBe(false)
    expect(retryToolSetup).not.toHaveBeenCalled()
    expect(onInstallFinished).not.toHaveBeenCalled()
    const clicks = await Promise.all([service.retryDefaultToolInstall(), service.retryDefaultToolInstall()])
    expect(clicks.filter(result => result.ok)).toHaveLength(1)
    await settle()
    expect(retryToolSetup).toHaveBeenCalledExactlyOnceWith(id)
    expect(world.conversations).toBe(0)
    repair.resolve()
    await settle()
    expect((await state()).pendingSend.phase).toBe('dispatched')
    expect(world.installs).toHaveLength(1)
    expect(world.paid).toEqual([{ clientRequestId: world.attempts[0], text: message.text, attachments: ['att-1'] }])
  })

  it('keeps a manual setup choice intact and only reports ready after a successful recheck', async () => {
    const whenToolReady = vi.fn<() => Promise<FirstRunToolReadiness>>()
      .mockResolvedValueOnce({ status: 'needs-attention', reason: '请重新选择账号来源。', action: 'switch-source' })
      .mockResolvedValue({ status: 'ready' })
    const retryToolSetup = vi.fn()
    const onInstallFinished = vi.fn()
    const { world, state, service, finishInstall } = createWorld({ whenToolReady, retryToolSetup, onInstallFinished })
    world.profile = { customerKind: 'new', explicitDefaultProviderId: 'codex', lastUsedProviderId: null }
    await state()
    await finishInstall('codex')
    expect((await state()).installState).toMatchObject({ phase: 'failed', actionHint: 'configure-tool', retryable: false, customerMessage: '请重新选择账号来源。' })
    expect(onInstallFinished).not.toHaveBeenCalled()
    await service.retryDefaultToolInstall()
    await settle()
    expect((await state()).installState.phase).toBe('ready')
    expect(retryToolSetup).not.toHaveBeenCalled()
    expect(world.installs).toHaveLength(1)
    expect(onInstallFinished).toHaveBeenCalledExactlyOnceWith({ name: 'codex', task: 'install', succeeded: true })
  })

  it.each([false, true])('retries a setup failure at dispatch before resending, edited=%s', async (edited) => {
    let checks = 0
    let repaired = false
    const whenToolReady = async (): Promise<FirstRunToolReadiness> => ++checks === 1 || repaired
      ? { status: 'ready' }
      : { status: 'needs-attention', reason: '配置未完成。', action: 'retry' }
    const retryToolSetup = vi.fn(async () => { repaired = true })
    const { world, state, service, enqueue, finishInstall } = createWorld({ whenToolReady, retryToolSetup })
    world.profile = { customerKind: 'new', explicitDefaultProviderId: 'claude', lastUsedProviderId: null }
    await state()
    const pendingSendId = await enqueue()
    await finishInstall('claude')
    expect((await state()).pendingSend).toMatchObject({ phase: 'dispatch-failed', failureCode: 'TOOL_NOT_CONFIGURED' })
    expect(world.conversations).toBe(0)
    expect(retryToolSetup).not.toHaveBeenCalled()
    if (edited) {
      await service.beginEditPendingSend({ pendingSendId })
      await service.commitEditPendingSend({ pendingSendId, text: '补上日期' })
    } else {
      await service.retryDispatchPendingSend({ pendingSendId })
    }
    expect(retryToolSetup).toHaveBeenCalledExactlyOnceWith('claude')
    expect(world.paid.map(item => item.text)).toEqual([edited ? '补上日期' : message.text])
  })

  it.each(['codex', 'claude'])('stops before creation if %s loses the chosen permission during a dispatch repair', async (id) => {
    const whenToolReady = vi.fn<() => Promise<FirstRunToolReadiness>>()
      .mockResolvedValueOnce({ status: 'ready' })
      .mockResolvedValueOnce({ status: 'needs-attention', reason: '配置未完成。', action: 'retry' })
      .mockResolvedValueOnce({ status: 'needs-attention', reason: '配置未完成。', action: 'retry' })
      .mockResolvedValue({ status: 'ready' })
    const { world, state, enqueue, finishInstall, service } = createWorld({
      whenToolReady, retryToolSetup: async () => {
        world.permissions = { supported: true, modes: ['ask'], defaultMode: 'ask' }
      },
    })
    world.profile = { ...world.profile, explicitDefaultProviderId: id }
    await state()
    const pendingSendId = await enqueue({ ...message, permissionMode: 'auto' })
    world.permissions = { supported: true, modes: ['auto', 'ask'], defaultMode: 'ask' }
    await finishInstall(id)
    expect((await state()).pendingSend.failureCode).toBe('TOOL_NOT_CONFIGURED')
    await service.retryDispatchPendingSend({ pendingSendId })
    expect((await state()).pendingSend.failureCode).toBe('PERMISSION_MODE_REQUIRED')
    expect(world.created).toEqual([])
    await service.beginEditPendingSend({ pendingSendId })
    await service.commitEditPendingSend({ pendingSendId, text: message.text, permissionMode: 'ask' })
    expect(world.created).toEqual([expect.objectContaining({ permissionMode: 'ask' })])
    expect(world.paid).toHaveLength(1)
  })

  it.each(['codex', 'claude'])('checks the latest %s list even if the customer fixed the source before resending', async (id) => {
    const whenToolReady = vi.fn<() => Promise<FirstRunToolReadiness>>()
      .mockResolvedValueOnce({ status: 'ready' })
      .mockResolvedValueOnce({ status: 'needs-attention', reason: '请重新选择来源。', action: 'switch-source' })
      .mockResolvedValue({ status: 'ready' })
    const retryToolSetup = vi.fn()
    const { world, state, enqueue, finishInstall, service } = createWorld({ whenToolReady, retryToolSetup })
    world.profile = { ...world.profile, explicitDefaultProviderId: id }
    await state()
    const pendingSendId = await enqueue({ ...message, permissionMode: 'auto' })
    world.permissions = { supported: true, modes: ['auto', 'ask'], defaultMode: 'ask' }
    await finishInstall(id)
    expect((await state()).pendingSend.failureCode).toBe('TOOL_NOT_CONFIGURED')
    world.permissions = { supported: true, modes: ['ask'], defaultMode: 'ask' }
    await service.retryDispatchPendingSend({ pendingSendId })
    expect(retryToolSetup).not.toHaveBeenCalled()
    expect((await state()).pendingSend.failureCode).toBe('PERMISSION_MODE_REQUIRED')
    expect(world.created).toEqual([])
  })

  it('never dispatches a withdrawn draft or the previous account message after a delayed setup retry', async () => {
    for (const withdraw of [true, false]) {
      const repair = deferred<void>()
      const whenToolReady = vi.fn<() => Promise<FirstRunToolReadiness>>()
        .mockResolvedValueOnce({ status: 'needs-attention', reason: '配置未完成。', action: 'retry' })
        .mockResolvedValue({ status: 'ready' })
      const retryToolSetup = vi.fn(() => repair.promise)
      const { world, state, service, enqueue, finishInstall, switchAccount } = createWorld({ whenToolReady, retryToolSetup })
      world.profile = { customerKind: 'new', explicitDefaultProviderId: 'codex', lastUsedProviderId: null }
      await state()
      const pendingSendId = await enqueue()
      await finishInstall('codex')
      await service.retryDefaultToolInstall()
      await settle()
      expect(retryToolSetup).toHaveBeenCalledExactlyOnceWith('codex')
      if (withdraw) {
        expect(await service.withdrawPendingSend({ pendingSendId })).toMatchObject({
          ok: true, data: { snapshot: { phase: 'withdrawn' }, returnedDraft: { text: message.text } },
        })
      } else await switchAccount({ siteId: 'xm', userId: 9, sessionRevision: 2 }, true)
      repair.resolve()
      await settle()
      expect(world.paid).toEqual([])
      expect((await state()).pendingSend.phase).toBe('none')
    }
  })

  it('keeps a failed repair paused through a refresh and checks the billing source after recovery', async () => {
    let attempts = 0
    const { world, host, service, state, finishInstall, enqueue } = createWorld({
      whenToolReady: async () => attempts === 2 ? { status: 'ready' } : { status: 'needs-attention', action: 'retry', reason: '请重试。' },
      retryToolSetup: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('unavailable')
        world.billing.codex = 'customer-own-credential'
      },
    })
    world.profile = { customerKind: 'new', explicitDefaultProviderId: 'codex', lastUsedProviderId: null }
    await state()
    await enqueue()
    await finishInstall('codex')
    await service.retryDefaultToolInstall()
    await host.onToolsChanged()
    expect(await state()).toMatchObject({
      installState: { phase: 'failed', actionHint: 'configure-tool' },
      pendingSend: { phase: 'paused-on-install-failed', draft: { text: message.text } },
    })
    await service.retryDefaultToolInstall()
    await settle()
    expect((await state()).pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true, draft: { text: message.text } })
    expect(attempts).toBe(2)
    expect(world.installs).toHaveLength(1)
    expect(world.attempts).toEqual([])
  })

  it('checks the current billing source after the first setup finishes', async () => {
    const setup = deferred<FirstRunToolReadiness>()
    const { world, state, enqueue, finishInstall } = createWorld({ whenToolReady: () => setup.promise })
    world.profile = { customerKind: 'new', explicitDefaultProviderId: 'codex', lastUsedProviderId: null }
    await state()
    await enqueue()
    await finishInstall('codex')
    world.billing.codex = 'customer-own-credential'
    setup.resolve({ status: 'ready' })
    await settle()
    expect(world.attempts).toEqual([])
    expect((await state()).pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true, draft: { text: message.text } })
  })

  it('returns the message if the payer changes during an explicit setup retry at dispatch', async () => {
    let checks = 0
    let configured = false
    const { world, state, service, enqueue, finishInstall } = createWorld({
      whenToolReady: async () => ++checks === 1 || configured
        ? { status: 'ready' }
        : { status: 'needs-attention', reason: '请重试。', action: 'retry' },
      retryToolSetup: async () => {
        world.billing.claude = 'customer-own-credential'
        configured = true
      },
    })
    world.profile = { customerKind: 'new', explicitDefaultProviderId: 'claude', lastUsedProviderId: null }
    await state()
    const pendingSendId = await enqueue()
    await finishInstall('claude')
    await service.retryDispatchPendingSend({ pendingSendId })
    expect(world.attempts).toEqual([])
    expect((await state()).pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true, draft: { text: message.text } })
  })

  it('does not lose a failed setup when a second setup check throws at dispatch', async () => {
    const retryToolSetup = vi.fn(async () => { throw new Error('unavailable') })
    const whenToolReady = vi.fn<() => Promise<FirstRunToolReadiness>>()
      .mockResolvedValueOnce({ status: 'ready' })
      .mockResolvedValue({ status: 'needs-attention', reason: '请重试。', action: 'retry' })
    const { world, state, service, enqueue, finishInstall } = createWorld({ whenToolReady, retryToolSetup })
    world.profile = { customerKind: 'new', explicitDefaultProviderId: 'claude', lastUsedProviderId: null }
    await state()
    const pendingSendId = await enqueue()
    await finishInstall('claude')
    await service.retryDispatchPendingSend({ pendingSendId })
    expect(retryToolSetup).toHaveBeenCalledExactlyOnceWith('claude')
    expect(world.attempts).toEqual([])
    expect((await state()).pendingSend).toMatchObject({ phase: 'dispatch-failed', failureCode: 'TOOL_NOT_CONFIGURED' })
  })

  it('keeps the queued first message and checks permission again before continuing after credit', async () => {
    const checking = deferred<void>()
    const assertInstallAllowed = vi.fn(async () => {}).mockReturnValueOnce(checking.promise)
    const { world, service, state, enqueue, finishInstall } = createWorld({ assertInstallAllowed })
    await state()
    const id = await enqueue()
    checking.reject(new InstallAccountGateError('recharge'))
    await settle()
    const blocked = await state()
    expect(blocked.installState).toMatchObject({ phase: 'failed', actionHint: 'topup' })
    expect(blocked.pendingSend).toMatchObject({ pendingSendId: id, phase: 'paused-on-install-failed', draft: message })
    expect(world.installs).toHaveLength(0)
    expect(world.attempts).toHaveLength(0)
    await service.retryDefaultToolInstall({ providerId: 'dsh' })
    await settle()
    expect(assertInstallAllowed).toHaveBeenCalledTimes(2)
    expect(world.installs).toHaveLength(1)
    expect((await state()).pendingSend).toMatchObject({ pendingSendId: id, phase: 'queued-for-install', draft: message })
    await finishInstall()
    expect(world.paid).toMatchObject([{ text: message.text, attachments: message.attachmentIds }])
  })

  it('walks a zero-balance customer from sign-in through a top-up to exactly one paid message', async () => {
    const { world, host, service, state, finishInstall, enqueue } = createWorld()
    world.balance = 0
    host.onAccountChanged({ userChanged: true })
    await settle()
    expect((await state()).homeInputReady).toBe(true)
    expect(world.installs.map((install) => install.id)).toEqual(['dsh'])

    const pendingSendId = await enqueue()
    await finishInstall()
    let pending = (await state()).pendingSend
    expect(pending).toMatchObject({
      phase: 'dispatch-failed', failureCode: 'INSUFFICIENT_BALANCE', actionHint: 'topup', canRetryDispatch: true,
      draft: { text: message.text, attachmentIds: ['att-1'], skillIds: ['周报整理', 'PDF 处理'], folderId: 'folder-1' },
    })
    expect(world.paid).toEqual([])

    world.balance = 50
    await host.onToolsChanged()
    pending = (await state()).pendingSend
    expect(pending.phase).toBe('dispatch-failed')
    expect(world.paid).toEqual([])

    const results = await Promise.all([
      service.retryDispatchPendingSend({ pendingSendId }), service.retryDispatchPendingSend({ pendingSendId }),
    ])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(world.paid).toEqual([{ clientRequestId: world.attempts[0], text: message.text, attachments: ['att-1'] }])
    expect(world.conversations).toBe(1)
    expect((await state()).pendingSend).toMatchObject({ phase: 'dispatched', dispatchedConversationId: 'chat-1', dispatchedTurnId: 'turn-1' })
  })

  it('sends the waiting message once when the install finishes', async () => {
    const { world, state, finishInstall, enqueue, host } = createWorld()
    await state()
    await enqueue()
    expect((await host.service.enqueuePendingSend(message))).toMatchObject({ ok: false, error: { code: 'PENDING_SEND_SLOT_OCCUPIED' } })
    await finishInstall()
    await host.onToolsChanged()
    await host.onToolsChanged()
    await settle()
    expect(world.paid).toHaveLength(1)
  })

  it('never sends while the customer is still editing', async () => {
    const { world, service, state, finishInstall, enqueue } = createWorld()
    await state()
    const pendingSendId = await enqueue()
    await service.beginEditPendingSend({ pendingSendId })
    await finishInstall()
    expect(world.attempts).toEqual([])
    const committed = await service.commitEditPendingSend({ pendingSendId, text: '改好的一句' })
    expect(committed).toMatchObject({ ok: true, data: { phase: 'dispatched' } })
    expect(world.paid.map((item) => item.text)).toEqual(['改好的一句'])
  })

  it('returns a withdrawn message whole and sends nothing afterwards', async () => {
    const { world, service, state, finishInstall, enqueue } = createWorld()
    await state()
    const pendingSendId = await enqueue()
    expect(await service.withdrawPendingSend({ pendingSendId })).toMatchObject({
      ok: true, data: { returnedDraft: { text: message.text, attachmentIds: ['att-1'] } },
    })
    await finishInstall()
    expect(world.attempts).toEqual([])
  })

  it('reports a finished install, unless the message that waits for it goes out next', async () => {
    const onInstallFinished = vi.fn()
    const alone = createWorld({ onInstallFinished })
    await alone.state()
    await alone.finishInstall()
    expect(onInstallFinished.mock.calls).toEqual([[{ name: 'DeepSeek', task: 'install', succeeded: true }]])

    onInstallFinished.mockClear()
    const waiting = createWorld({ onInstallFinished })
    await waiting.state()
    await waiting.enqueue()
    waiting.world.installs[0].done.reject(new Error('getaddrinfo ENOTFOUND registry'))
    await settle()
    expect(onInstallFinished.mock.calls).toEqual([[{ name: 'DeepSeek', task: 'install', succeeded: false }]])
    expect((await waiting.service.retryDefaultToolInstall()).ok).toBe(true)
    await settle()
    await waiting.finishInstall()
    expect(waiting.world.attempts).toHaveLength(1)
    expect(onInstallFinished).toHaveBeenCalledTimes(1)
  })

  it.each([
    'Codex CLI 安装失败：安装前需先在 npm 官方源核对安装清单，此步骤连接失败（错误码 ETIMEDOUT）。请更换网络（如手机热点）后重试。',
    'ETIMEDOUT',
    npmDownloadTimedOutReason,
    'npm error code ERESPONSETIMEOUT',
  ])('reports a Codex download timeout without claiming files were damaged or cleaned up (%#)', async (message) => {
    const installer = createCliInstaller({
      provider: 'codex', needsElevation: async () => false, cancel: () => ({ cancelled: true, reason: null }),
      installCli: async (provider, target) => {
        target.send('cli:install-progress', { provider, state: 'output', stage: 'download' })
        throw new Error(message)
      },
    })
    const { world, state } = createWorld({ installerFor: (id) => id === 'codex' ? installer : null })
    world.profile = { ...world.profile, explicitDefaultProviderId: 'codex' }
    await state()
    const { installState } = await state()
    expect(world.events).toContainEqual(expect.objectContaining({
      type: 'install-state-changed', installState: expect.objectContaining({ providerId: 'codex', step: 'download' }),
    }))
    expect(installState).toMatchObject({
      phase: 'failed', providerId: 'codex', failureKind: 'network', problemCode: 'P01-cx-dl-time', retryable: true,
    })
    expect(installState.customerMessage).toContain('网络')
    expect(installState).toHaveProperty('networkTimeout', true)
    expect(installState.customerMessage).toContain('连接超时')
    expect(installState.customerMessage).not.toMatch(/不完整|清理|ETIMEDOUT|npm/)
    expect(world.events).toContainEqual(expect.objectContaining({ type: 'install-state-changed', installState }))
  })

  it.each([
    ['codex', 'download', new Error('下载超时'), 'P01-cx-dl-time'],
    ['codex', 'download', new Error('HTTP 503'), 'P01-cx-dl-net'],
    ['codex', 'download', new Error('网络不通'), 'P01-cx-dl-net'],
    ['codex', 'download', new Error('HTTP 504'), 'P01-cx-dl-net'],
    ['dsh', 'download', new Error('下载源出错：HTTP 503', { cause: new Error('ETIMEDOUT') }), 'P01-ds-dl-net'],
    ['dsh', 'download', new Error('下载源出错：HTTP 504', { cause: new Error('ETIMEDOUT') }), 'P01-ds-dl-net'],
    ['dsh', 'install', new Error('安装文件被安全软件拦截'), 'P01-ds-in-blk'],
    ['dsh', 'install', new Error('无法确认 DeepSeek Harness 安装目录权限'), 'P01-ds-in-perm'],
    ['dsh', 'download', new Error('ECONNRESET private-registry'), 'P01-ds-dl-cut'],
    ['dsh', 'download', new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }), 'P01-ds-dl-cut'],
    ['codex', 'download', new Error('net::ERR_CONNECTION_RESET'), 'P01-cx-dl-cut'],
    ['codex', 'download', new Error('getaddrinfo ENOTFOUND private-registry'), 'P01-cx-dl-net'],
    ['codex', 'download', new Error('ETIMEDOUT'), 'P01-cx-dl-time'],
    ['codex', 'download', new Error('下载的文件未通过校验，已丢弃（错误码 EINTEGRITY）', { cause: new Error('ETIMEDOUT') }), 'P01-cx-vf-hash'],
    ['codex', 'install', new Error('EINTEGRITY private-file'), 'P01-cx-vf-hash'],
    ['claude', 'install', new Error('EPERM private-file'), 'P01-cc-in-perm'],
    ['claude', 'install', new Error('EBUSY private-file'), 'P01-cc-in-busy'],
    ['claude', 'configure', new Error('ENOSPC private-file'), 'P01-cc-cf-disk'],
    ['claude', 'install', { stderr: 'npm error code EPERM private-file' }, 'P01-cc-in-perm'],
    ['claude', 'install', new Error('安装未完成', { cause: new Error('EACCES private-file') }), 'P01-cc-in-perm'],
    ['codex', 'install', new Error('安装未完成', { cause: { stderr: 'EBUSY private-file' } }), 'P01-cx-in-busy'],
    ['codex', 'install', { stderr: 'npm error code ETXTBSY private-file' }, 'P01-cx-in-busy'],
    ['codex', 'download', { stderr: 'npm error code ETIMEDOUT private-file' }, 'P01-cx-dl-time'],
    ['codex', 'download', new Error('安装未完成', { cause: { stderr: 'ENOTFOUND private-host' } }), 'P01-cx-dl-net'],
    ['codex', 'download', new Error('安装未完成', { cause: { stderr: 'net::ERR_CONNECTION_RESET private-host' } }), 'P01-cx-dl-cut'],
    ['codex', 'download', new TypeError('fetch failed', { cause: new Error('ECONNRESET private-host') }), 'P01-cx-dl-cut'],
    ['codex', 'install', new Error('ECONNRESET'), 'P01-cx-in-cut'],
    ['dsh', 'configure', new Error('EPERM', { cause: { code: 'EBUSY' } }), 'P01-ds-cf-perm'],
    ['codex', 'download', new Error('npm 官方源：下载源出错（错误码 E503）', { cause: { code: 'ETIMEDOUT' } }), 'P01-cx-dl-net'],
    ['claude', 'install', new Error('文件被占用', { cause: { code: 'EPERM' } }), 'P01-cc-in-busy'],
  ] as const)('uses the same short problem code in reports, events and snapshots for %s at %s (%#)', async (providerId, step, error, problemCode) => {
    const operations: UsageOperation[] = []
    const { world, service, state } = createWorld({ onInstallFailure: createInstallFailureObserver(event => operations.push(event)) })
    world.profile = { ...world.profile, explicitDefaultProviderId: providerId }
    await state()
    world.installs[0].progress({ phase: step === 'configure' ? 'verifying' : 'installing-tool', step })
    world.installs[0].done.reject(error)
    await settle()
    const { installState } = await state()
    expect(installState).toMatchObject({ phase: 'failed', providerId, problemCode })
    expect(reportedInstallCode(operations)).toBe(installState.problemCode)
    expect(JSON.stringify(installState)).not.toContain('private-')
    expect(world.events).toContainEqual(expect.objectContaining({ type: 'install-state-changed', installState }))
    expect((await service.retryDefaultToolInstall()).ok).toBe(true)
    expect((await state()).installState).not.toHaveProperty('problemCode')
  })

  it.each([
    ['permission-timeout', 'DeepSeek Harness 安装目录权限核对超时', '核对安装权限超时，请稍后重试。', 'P01-ds-in-time'],
    ['runtime-timeout', 'DeepSeek Harness 运行环境版本检查超时', '检查运行环境超时，请稍后重试。', 'P01-ds-in-time'],
    ['network', '下载安装包时请求超时', '网络连接超时，请检查网络后重试。', 'P01-ds-dl-time'],
  ])('distinguishes %s from other timeouts during runtime setup', async (failureKind, text, customerMessage, problemCode) => {
    const operations: UsageOperation[] = []
    const { world, state, service } = createWorld({ onInstallFailure: createInstallFailureObserver(event => operations.push(event)) })
    await state()
    world.installs[0].progress({ phase: 'installing-runtime', step: 'runtime' })
    world.installs[0].done.reject(new Error(text, { cause: { code: 'ETIMEDOUT' } }))
    await settle()
    const { installState } = await state()
    expect(installState).toMatchObject({ phase: 'failed', failureKind, customerMessage, problemCode, retryable: true, actionHint: 'retry' })
    expect(reportedInstallCode(operations)).toBe(installState.problemCode)
    if (failureKind === 'network') expect(installState).toHaveProperty('networkTimeout', true)
    else expect(installState).not.toHaveProperty('networkTimeout')
    expect(world.events).toContainEqual(expect.objectContaining({ type: 'install-state-changed', installState }))
    expect((await service.retryDefaultToolInstall()).ok).toBe(true)
    expect((await state()).installState).not.toHaveProperty('networkTimeout')
  })

  it('uses the precise CLI stage for both the code on screen and the reported failure', async () => {
    const operations: UsageOperation[] = []
    const { world, state } = createWorld({ onInstallFailure: createInstallFailureObserver(event => operations.push(event)) })
    world.profile = { ...world.profile, explicitDefaultProviderId: 'codex' }
    await state()
    world.installs[0].progress({ phase: 'installing-tool', step: 'install' })
    const error = new Error('EACCES')
    noteCliFailureStage(error, 'final-check')
    world.installs[0].done.reject(error)
    await settle()
    const { installState } = await state()
    expect(installState.problemCode).toBe('P01-cx-vf-perm')
    expect(reportedInstallCode(operations)).toBe(installState.problemCode)
  })

  it('keeps the outer network error ahead of an earlier timeout in the cause', async () => {
    const { world, state } = createWorld()
    await state()
    world.installs[0].progress({ phase: 'installing-tool', step: 'download' })
    world.installs[0].done.reject(new Error('ECONNRESET', { cause: { code: 'ETIMEDOUT' } }))
    await settle()
    const { installState } = await state()
    expect(installState).toMatchObject({ failureKind: 'network', problemCode: 'P01-ds-dl-cut' })
    expect(installState).not.toHaveProperty('networkTimeout')
    expect(installState.customerMessage).not.toContain('超时')
  })

  it('does not attribute a runtime network failure to running the system installer', async () => {
    const { world, state } = createWorld()
    await state()
    world.installs[0].progress({ phase: 'installing-runtime', step: 'runtime' })
    world.installs[0].done.reject(new Error('Node.js 自动安装失败：下载安装包时网络不通。请检查网络后点击「重试」。'))
    await settle()
    expect((await state()).installState).toMatchObject({ failureKind: 'network', problemCode: 'P01-ds-dl-net' })
  })

  it.each(['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EINTEGRITY'])('does not guess an unreported install step from %s', async (message) => {
    const { world, state } = createWorld()
    await state()
    world.installs[0].progress({ phase: 'installing-tool' })
    world.installs[0].done.reject(new Error(message))
    await settle()
    const { installState } = await state()
    expect(installState.phase).toBe('failed')
    expect(installState).not.toHaveProperty('problemCode')
    if (message === 'ETIMEDOUT') expect(installState.customerMessage).toContain('连接超时')
  })

  it.each([
    new InstallCancelledError('ECONNRESET'), new Error('已取消管理员授权'), new Error('请重启电脑后再安装 DeepSeek Harness'),
  ])('omits problem codes when installation was cancelled or needs a restart (%s)', async (error) => {
    const { world, state } = createWorld()
    await state()
    world.installs[0].progress({ phase: 'installing-runtime', step: 'runtime' })
    world.installs[0].done.reject(error)
    await settle()
    expect((await state()).installState).not.toHaveProperty('problemCode')
  })

  it('does not label a pre-install prompt error as a failed download', async () => {
    const observe = vi.fn()
    const { world, state } = createWorld({ onInstallFailure: createInstallFailureObserver(observe) })
    world.confirmInstall = async () => { throw new Error('ECONNRESET') }
    await state()
    const { installState } = await state()
    expect(installState.phase).toBe('failed')
    expect(installState).not.toHaveProperty('problemCode')
    expect(world.installs).toEqual([])
    expect(observe).not.toHaveBeenCalled()
  })

  it('omits codes while waiting in the queue and when reloading after a successful install', async () => {
    const observe = vi.fn()
    const { world, state, service } = createWorld({ onInstallFailure: createInstallFailureObserver(observe) })
    await state()
    world.installs[0].progress({ phase: 'queued', step: 'runtime' })
    world.installs[0].done.reject(new Error('ECONNRESET'))
    await settle()
    expect((await state()).installState).not.toHaveProperty('problemCode')

    expect((await service.retryDefaultToolInstall()).ok).toBe(true)
    await settle()
    const reload = deferred<void>()
    world.chatReady = reload.promise
    world.installs[1].progress({ phase: 'installing-tool', step: 'download' })
    world.installs[1].done.resolve()
    await settle()
    reload.reject(new Error('ECONNRESET'))
    await settle()
    const { installState } = await state()
    expect(installState).toMatchObject({ phase: 'failed', failureKind: 'network' })
    expect(installState).not.toHaveProperty('problemCode')
    expect(observe).not.toHaveBeenCalled()
  })

  it('does not infer a step or code from an install failure shared by the agents page', async () => {
    const { state } = createWorld({
      installs: {
        current: () => null, interrupted: () => false, deepSeekCancelled: () => false,
        failure: (id) => id === 'codex' ? { reason: 'network', detail: '网络连接中断' } : null,
        forget() {}, start: () => null, prepare() {}, subscribe: () => () => {},
      },
    })
    const { otherInstalls } = await state()
    expect(otherInstalls).toMatchObject([{ providerId: 'codex', phase: 'failed', retryPage: 'agents' }])
    expect(otherInstalls?.[0]).not.toHaveProperty('problemCode')
  })

  it('pauses the message when the install fails and resumes it after a retry', async () => {
    const { world, service, state, finishInstall, enqueue } = createWorld()
    await state()
    await enqueue()
    world.installs[0].done.reject(new Error('getaddrinfo ENOTFOUND registry'))
    await settle()
    let snapshot = await state()
    expect(snapshot.installState).toMatchObject({ phase: 'failed', failureKind: 'network', retryable: true })
    expect(snapshot.installState.customerMessage).not.toMatch(/ENOTFOUND|registry/)
    expect(snapshot.pendingSend).toMatchObject({ phase: 'paused-on-install-failed', canRetryInstall: true })
    expect(world.attempts).toEqual([])

    expect((await service.retryDefaultToolInstall()).ok).toBe(true)
    await settle()
    await finishInstall()
    snapshot = await state()
    expect(snapshot.pendingSend.phase).toBe('dispatched')
    expect(world.paid).toHaveLength(1)
  })

  it('installs nothing after a refusal, keeps the message, and goes on once the customer asks for it', async () => {
    const answer = deferred<boolean>()
    const { world, host, service, state, enqueue, finishInstall } = createWorld()
    world.confirmInstall = () => answer.promise
    await state()
    await enqueue()
    answer.resolve(false)
    await settle()
    expect(await state()).toMatchObject({
      defaultTool: { effectiveProviderId: 'dsh', autoInstallAllowed: false, showInstallAction: true },
      installState: { phase: 'idle' },
      pendingSend: { phase: 'paused-on-install-failed', canWithdraw: true, draft: { text: message.text } },
    })
    await host.onToolsChanged()
    expect(world.installs).toEqual([])

    world.confirmInstall = async () => true
    expect((await service.retryDefaultToolInstall()).ok).toBe(true)
    await settle()
    await finishInstall()
    expect((await state()).pendingSend.phase).toBe('dispatched')
    expect(world.paid).toHaveLength(1)
  })

  it('ignores an answer given after another customer signed in', async () => {
    const answer = deferred<boolean>()
    const { world, state, switchAccount } = createWorld()
    world.confirmInstall = () => answer.promise
    await state()
    await switchAccount(null, true)
    answer.resolve(true)
    await settle()
    expect(world.installs).toEqual([])
  })

  it('sends the paused message once the tool turns up installed from somewhere else', async () => {
    const { world, host, state, enqueue } = createWorld()
    await state()
    await enqueue()
    world.installs[0].done.reject(new Error('something else'))
    await settle()
    expect((await state()).pendingSend.phase).toBe('paused-on-install-failed')
    expect(host.pendingMessage()).toBe('unsent')
    world.availability.dsh = 'ready'
    await host.onToolsChanged()
    expect((await state()).pendingSend.phase).toBe('dispatched')
    expect(world.paid).toHaveLength(1)
    expect(host.pendingMessage()).toBeNull()
  })

  it('returns a message that failed on its way after the customer had moved to another tool', async () => {
    const answer = deferred<FirstRunDispatchOutcome>()
    const { world, service, state, finishInstall, enqueue } = createWorld({ dispatch: () => answer.promise })
    world.availability.codex = 'ready'
    await state()
    await enqueue()
    await finishInstall()
    expect((await state()).pendingSend.phase).toBe('auto-dispatching')
    expect(await service.retryDefaultToolInstall({ providerId: 'codex' })).toMatchObject({ ok: true, data: { providerId: 'codex', phase: 'ready' } })
    answer.resolve({ ok: false, code: 'INSUFFICIENT_BALANCE', customerMessage: '余额不足', actionHint: 'topup', conversationId: 'chat-1' })
    await settle()
    expect((await state()).pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true, draft: { text: message.text } })
  })

  it('downloads nothing while the chosen tool is out of reach and picks it up again afterwards', async () => {
    const { world, host, service, state, enqueue } = createWorld()
    world.profile = { customerKind: 'returning', explicitDefaultProviderId: 'codex', lastUsedProviderId: 'codex' }
    world.availability.codex = 'unavailable'
    expect((await state()).defaultTool).toMatchObject({ effectiveProviderId: 'codex', notice: 'codex 暂时无法连接，请稍后重试。' })
    expect(await service.retryDefaultToolInstall()).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
    expect((await state()).installState).toMatchObject({ phase: 'idle', retryable: true, actionHint: 'retry' })
    await expect(enqueue()).rejects.toThrow('SERVER_ERROR')
    world.availability.codex = 'ready'
    await host.onToolsChanged()
    expect(await state()).toMatchObject({ defaultTool: { notice: null }, installState: { phase: 'ready' } })
    expect(world.installs).toEqual([])
  })

  it('reads the tools again when the customer sends instead of refusing on an old answer', async () => {
    const { world, state, enqueue } = createWorld()
    world.profile = { customerKind: 'returning', explicitDefaultProviderId: 'codex', lastUsedProviderId: 'codex' }
    world.availability.codex = 'unavailable'
    await state()
    world.availability.codex = 'ready'
    await expect(enqueue()).rejects.toThrow('TOOL_ALREADY_READY')
    expect(await state()).toMatchObject({ defaultTool: { notice: null }, installState: { phase: 'ready' } })
  })

  it('waits for a click when the tool it falls back to is not installed', async () => {
    const { world, service, state } = createWorld()
    world.availability = { dsh: 'unavailable', codex: 'not-installed', claude: 'not-installed' }
    await state()
    world.availability.dsh = 'not-configured'
    await service.retryDefaultToolInstall()
    await settle()
    expect((await state()).defaultTool).toMatchObject({ effectiveProviderId: 'codex', autoInstallAllowed: false, showInstallAction: true })
    expect(world.installs).toEqual([])
    expect((await service.retryDefaultToolInstall()).ok).toBe(true)
    await settle()
    expect(world.installs.map(({ id }) => id)).toEqual(['codex'])
  })

  it('sends with the default model and asks for every permission when nothing could be chosen before the install', async () => {
    const { world, state, enqueue, finishInstall } = createWorld()
    await state()
    await enqueue({ text: message.text })
    world.models = [{ id: 'other', isDefault: false }, { id: 'usual', isDefault: true }]
    world.permissions = { supported: true, modes: ['full-access', 'ask'], defaultMode: 'full-access' }
    await finishInstall()
    expect((await state()).pendingSend).toMatchObject({ phase: 'dispatched', draft: { modelId: 'usual', permissionMode: 'ask' } })
    expect(world.paid).toHaveLength(1)
  })

  it('never picks a wider permission for the customer', async () => {
    const { world, state, enqueue, finishInstall } = createWorld()
    await state()
    await enqueue({ text: message.text, modelId: 'model-1' })
    world.permissions = { supported: true, modes: ['full-access'], defaultMode: 'full-access' }
    await finishInstall()
    expect((await state()).pendingSend).toMatchObject({ phase: 'dispatch-failed', failureCode: 'PERMISSION_MODE_REQUIRED' })
    expect(world.paid).toEqual([])
  })

  it('prepares the first tool once a new customer who started offline is back', async () => {
    const { world, host, state } = createWorld()
    world.availability = { dsh: 'unavailable', codex: 'unavailable', claude: 'unavailable' }
    expect((await state()).defaultTool).toMatchObject({ effectiveProviderId: 'dsh', notice: 'DeepSeek 暂时无法连接，请稍后重试。' })
    world.availability = { dsh: 'not-installed', codex: 'not-installed', claude: 'not-installed' }
    await host.onToolsChanged()
    await settle()
    expect((await state()).defaultTool.notice).toBeNull()
    expect(world.installs.map(({ id }) => id)).toEqual(['dsh'])
  })

  it('follows a default chosen in the settings while another tool is still installing', async () => {
    const { world, host, state, enqueue, finishInstall } = createWorld()
    await state()
    await enqueue()
    world.availability.codex = 'ready'
    await host.onToolsChanged()
    expect((await state()).defaultTool.effectiveProviderId).toBe('dsh')
    world.profile = { ...world.profile, explicitDefaultProviderId: 'codex' }
    await host.onToolsChanged()
    await finishInstall()
    expect(await state()).toMatchObject({ defaultTool: { effectiveProviderId: 'codex' }, pendingSend: { phase: 'withdrawn' } })
    expect(world.attempts).toEqual([])
  })

  it.each(['dsh', 'claude'])('uses the latest install result with a delayed explicit choice of %s', async (providerId) => {
    const choice = deferred<FirstRunCustomerProfile>()
    const readProfile = vi.fn<FirstRunServiceOptions['readProfile']>()
      .mockResolvedValueOnce({ customerKind: 'new', explicitDefaultProviderId: null, lastUsedProviderId: null })
      .mockReturnValueOnce(choice.promise)
    const { world, host, state, finishInstall } = createWorld({ readProfile })
    await state()
    world.availability.claude = 'ready'
    const change = host.onToolsChanged()
    await settle()
    expect(readProfile).toHaveBeenCalledTimes(2)
    await finishInstall()
    expect((await state()).installState).toMatchObject({ providerId: 'dsh', phase: 'ready' })
    choice.resolve({ customerKind: 'new', explicitDefaultProviderId: providerId, lastUsedProviderId: null })
    await change
    expect((await state()).installState).toMatchObject({ providerId, phase: 'ready' })
    expect(world.installs).toHaveLength(1)
  })

  it('keeps the last step of a background install without changing the selected tool', async () => {
    const onInstallFailure = vi.fn()
    const { world, service, state } = createWorld({ onInstallFailure })
    await state()
    const [first] = world.installs
    await service.retryDefaultToolInstall({ providerId: 'codex' })
    await settle()
    first.progress({ phase: 'installing-tool', step: 'download' })
    const error = new Error('read ECONNRESET')
    first.done.reject(error)
    await settle()
    expect(onInstallFailure.mock.calls).toEqual([['dsh', error, 'download', 'install', { step: 'download', reason: 'interrupted' }]])
    expect((await state()).installState).toMatchObject({ providerId: 'codex', phase: 'checking' })
  })

  it.each(['queued', 'signed-out'] as const)('ignores a late background install error after it was stopped or the account changed (%s)', async (reason) => {
    const onInstallFailure = vi.fn()
    const { world, service, state, switchAccount } = createWorld({ onInstallFailure })
    await state()
    const [first] = world.installs
    if (reason === 'queued') first.progress({ phase: 'queued', step: 'runtime' })
    await service.retryDefaultToolInstall({ providerId: 'codex' })
    if (reason === 'signed-out') await switchAccount(null, true)
    else expect(first.signal.aborted).toBe(true)
    first.done.reject(new Error('read ECONNRESET'))
    await settle()
    expect(onInstallFailure).not.toHaveBeenCalled()
  })

  it('checks the billing source again when the customer sends once more', async () => {
    const { world, host, service, state, enqueue, finishInstall } = createWorld()
    world.balance = 0
    await state()
    const pendingSendId = await enqueue()
    await finishInstall()
    expect((await state()).pendingSend.phase).toBe('dispatch-failed')
    expect(host.pendingMessage()).toBe('unsent')
    world.balance = 100
    world.billing.dsh = 'customer-own-credential'
    await host.onToolsChanged()
    await service.retryDispatchPendingSend({ pendingSendId })
    expect((await state()).pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true })
    expect(world.paid).toEqual([])
  })

  it('lets go of a waiting request as soon as a switch begins', async () => {
    const { world, host, service, state, enqueue, finishInstall } = createWorld()
    world.balance = 0
    await state()
    const pendingSendId = await enqueue()
    await finishInstall()
    const ready = deferred<void>()
    world.chatReady = ready.promise
    const sending = service.retryDispatchPendingSend({ pendingSendId })
    await settle()
    await host.quiesce()
    expect(await sending).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    world.balance = 100
    world.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    host.onAccountChanged({ userChanged: false })
    host.transitionSettled()
    ready.resolve()
    await settle()
    expect((await state()).pendingSend.phase).toBe('dispatched')
    expect(world.paid).toHaveLength(1)
  })

  it('takes the message while waiting for permission and asks for a model right away', async () => {
    const { world, service, state, enqueue, finishInstall } = createWorld()
    world.needsElevation = true
    world.models = [{ id: 'model-1', isDefault: true }]
    await state()
    await settle()
    await expect(enqueue({ ...message, modelId: undefined })).rejects.toThrow('INVALID_INPUT')
    await enqueue()
    await service.retryDefaultToolInstall({ elevationConfirmed: true })
    await settle()
    await finishInstall()
    expect(world.paid).toHaveLength(1)
  })

  it('does not call the tool ready when it is still missing after the installer reports success', async () => {
    const { world, state, enqueue } = createWorld()
    await state()
    await enqueue()
    world.installs[0].done.resolve()
    await settle()
    expect((await state()).installState).toMatchObject({
      phase: 'failed', failureKind: 'unknown', customerMessage: '安装后仍未检测到工具，请重试。', retryable: true,
    })
    expect(world.attempts).toEqual([])
  })

  it('keeps the restart requirement across accounts and sends nothing', async () => {
    const { world, host, state, enqueue } = createWorld()
    await state()
    await enqueue()
    world.installs[0].done.reject(new Error('请重启电脑后再安装 DeepSeek Harness'))
    await settle()
    expect(await state()).toMatchObject({
      installState: { phase: 'needs-restart', restartRequired: true },
      pendingSend: { customerMessage: '消息尚未发送，重启后会放回输入框。' },
    })
    world.lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    host.onAccountChanged({ userChanged: true })
    await settle()
    const next = await state()
    expect(next.installState.phase).toBe('needs-restart')
    expect(next.pendingSend.phase).toBe('none')
    expect(world.installs).toHaveLength(1)
    expect(world.attempts).toEqual([])
  })

  it('stops the install at once when a switch begins and carries on when nobody was switched', async () => {
    const { world, host, state, finishInstall, enqueue } = createWorld()
    await state()
    const pendingSendId = await enqueue()
    let stopped = false
    const quiesced = host.quiesce().then(() => { stopped = true })
    expect(world.installs[0].signal.aborted).toBe(true)
    await settle()
    expect(stopped).toBe(false)
    world.installs[0].done.reject(new Error('stopped'))
    await quiesced
    // 密码输错：登录的代次变了，人没变。
    world.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    host.onAccountChanged({ userChanged: false })
    await settle()
    expect(world.installs).toHaveLength(1)
    host.transitionSettled()
    await settle()
    expect(world.installs).toHaveLength(2)
    expect((await state()).installState.phase).not.toBe('failed')
    expect((await state()).pendingSend).toMatchObject({ pendingSendId, phase: 'queued-for-install' })
    await finishInstall()
    expect((await state()).pendingSend).toMatchObject({ pendingSendId, phase: 'dispatched' })
    expect(world.paid).toHaveLength(1)
  })

  it('keeps an install running through a renewal of the same sign-in', async () => {
    const { world, host, state, finishInstall, enqueue } = createWorld()
    await state()
    await enqueue()
    world.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    host.onAccountChanged({ userChanged: false })
    expect(world.installs[0].signal.aborted).toBe(false)
    await finishInstall()
    expect(world.installs).toHaveLength(1)
    expect(world.paid).toHaveLength(1)
  })

  it('gives another customer neither the waiting message nor the stopped install', async () => {
    const { world, host, state, finishInstall, enqueue, switchAccount } = createWorld()
    await state()
    await enqueue()
    await switchAccount({ siteId: 'xm', userId: 8, sessionRevision: 2 }, true)
    // 上一次还没收尾：等它，不撞上去，也不显示「安装未完成」。
    expect(world.installs).toHaveLength(1)
    expect((await state()).installState.phase).toBe('queued')
    world.installs[0].done.reject(new Error('stopped'))
    await settle()
    expect(world.installs).toHaveLength(2)
    await finishInstall()
    expect((await state()).installState.phase).toBe('ready')
    expect((await state()).pendingSend.phase).toBe('none')
    expect(world.attempts).toEqual([])
    await switchAccount({ siteId: 'xm', userId: 7, sessionRevision: 3 }, true)
    expect((await state()).pendingSend.phase).toBe('none')
    expect(world.attempts).toEqual([])
    host.dispose()
  })

  it('reads the tools again once a switch is over when the first read failed', async () => {
    const list = vi.fn<FirstRunServiceOptions['listProviders']>()
    const { world, host, state, switchAccount } = createWorld({ listProviders: list })
    list.mockRejectedValueOnce(new Error('账号已切换')).mockResolvedValue([{
      id: 'dsh', displayName: 'DeepSeek', homepageFeatured: true, availability: 'not-installed', billingSource: { activeSource: 'xingmang-account' },
    }])
    // 打开软件时先读一次，没读到；接着登录，收尾以后要自己再读。
    host.onAccountChanged({ userChanged: true })
    await settle()
    expect(world.installs).toHaveLength(0)
    await switchAccount({ siteId: 'xm', userId: 8, sessionRevision: 2 }, true)
    expect(world.installs).toHaveLength(1)
    expect((await state()).installState.phase).toBe('checking')
  })

  it('ignores a read that started before the switch', async () => {
    const slow = deferred<FirstRunProvider[]>()
    const tool: FirstRunProvider = {
      id: 'dsh', displayName: 'DeepSeek', homepageFeatured: true, availability: 'not-installed', billingSource: { activeSource: 'xingmang-account' },
    }
    const listProviders = vi.fn<FirstRunServiceOptions['listProviders']>().mockReturnValueOnce(slow.promise).mockResolvedValue([tool])
    const { world, host } = createWorld({ listProviders })
    host.onAccountChanged({ userChanged: true })
    await settle()
    void host.quiesce()
    host.transitionSettled()
    await settle()
    expect(world.installs).toHaveLength(1)
    slow.resolve([{ ...tool, id: 'codex' }])
    await settle()
    expect(world.installs).toHaveLength(1)
  })

  it('waits for the chat to come back before reading tools or sending', async () => {
    const back = deferred<void>()
    const { world, host, state, enqueue, finishInstall } = createWorld()
    await state()
    await enqueue()
    const quiesced = host.quiesce()
    world.chatReady = back.promise
    world.installs[0].done.reject(new Error('stopped'))
    await quiesced
    world.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    host.onAccountChanged({ userChanged: false })
    host.transitionSettled()
    await settle()
    await finishInstall()
    expect(world.attempts).toEqual([])
    back.resolve()
    await settle()
    expect(world.paid).toHaveLength(1)
    expect(new Set(world.attempts).size).toBe(1)
  })

  it('does not hold up a switch while an installed tool waits for the chat', async () => {
    const { world, host, state, finishInstall } = createWorld()
    await state()
    world.chatReady = new Promise(() => undefined)
    await finishInstall()
    let stopped = false
    void host.quiesce().then(() => { stopped = true })
    await settle()
    expect(stopped).toBe(true)
    // 其实已经装完了：接着做的时候不再装一遍。
    world.chatReady = Promise.resolve()
    host.transitionSettled()
    await settle()
    expect((await state()).installState.phase).toBe('ready')
    expect(world.installs).toHaveLength(1)
  })

  it('does not install again when the stopped install had already finished', async () => {
    const { world, state, switchAccount } = createWorld()
    await state()
    await switchAccount({ siteId: 'xm', userId: 8, sessionRevision: 2 }, true)
    world.availability.dsh = 'ready'
    world.installs[0].done.reject(new Error('stopped'))
    await settle()
    expect((await state()).installState.phase).toBe('ready')
    expect(world.installs).toHaveLength(1)
  })

  it('remembers what happened to a message that was on its way when a switch failed', async () => {
    const answer = deferred<FirstRunDispatchOutcome>()
    const { world, host, state, finishInstall, enqueue } = createWorld({ dispatch: () => answer.promise })
    await state()
    await enqueue()
    await finishInstall()
    const quiesced = host.quiesce()
    answer.resolve({ ok: false, code: 'DISPATCH_UNCONFIRMED', customerMessage: '未能确认', actionHint: 'none', conversationId: 'chat-1' })
    await quiesced
    world.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    host.onAccountChanged({ userChanged: false })
    host.transitionSettled()
    await settle()
    expect((await state()).pendingSend).toMatchObject({ phase: 'dispatch-failed', failureCode: 'DISPATCH_UNCONFIRMED' })
  })

  it('does not reach the site when the account changes after the conversation was created', async () => {
    const { world, state, finishInstall, enqueue } = createWorld()
    await state()
    await enqueue()
    const originalLease = world.lease
    const conversations = world.conversations
    const finished = finishInstall()
    // 新建对话那一步之后、交出消息之前换了账号。
    while (world.conversations === conversations) await Promise.resolve()
    world.lease = { ...originalLease!, sessionRevision: 9 }
    await finished
    expect(world.attempts).toEqual([])
  })

  it('returns the message to the composer when the customer switches tools', async () => {
    const { world, service, state, finishInstall, enqueue } = createWorld()
    await state()
    const pendingSendId = await enqueue()
    expect((await service.retryDefaultToolInstall({ providerId: 'codex' })).ok).toBe(true)
    await settle()
    let snapshot = await state()
    expect(snapshot.defaultTool.effectiveProviderId).toBe('codex')
    expect(snapshot.pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true, draft: { text: message.text } })
    world.availability.dsh = 'ready'
    world.installs[0].done.resolve()
    await finishInstall('codex')
    expect(world.attempts).toEqual([])
    expect((await service.withdrawPendingSend({ pendingSendId })).ok).toBe(true)
    snapshot = await state()
    expect(snapshot.pendingSend.phase).toBe('none')
  })

  it('asks again instead of sending when the billing source changed while installing', async () => {
    const { world, state, finishInstall, enqueue } = createWorld()
    await state()
    await enqueue()
    world.billing.dsh = 'customer-own-credential'
    await finishInstall()
    expect((await state()).pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true })
    expect(world.attempts).toEqual([])
  })

  it('explains the system prompt first and installs only after the customer agrees', async () => {
    const { world, service, state } = createWorld()
    world.needsElevation = true
    await state()
    await settle()
    expect((await state()).installState).toMatchObject({ phase: 'waiting-elevation', requiresElevationConfirmation: true })
    expect(world.installs).toEqual([])
    expect(await service.retryDefaultToolInstall()).toMatchObject({ ok: false, error: { code: 'ELEVATION_CONFIRMATION_REQUIRED' } })
    expect((await service.retryDefaultToolInstall({ elevationConfirmed: true })).ok).toBe(true)
    await settle()
    expect(world.installs).toHaveLength(1)
  })

  it('goes on by itself once installing another tool has put the runtime in place', async () => {
    const { world, host, state, enqueue, finishInstall } = createWorld()
    world.needsElevation = true
    await state()
    await settle()
    await enqueue()
    world.availability.codex = 'ready'
    await host.onToolsChanged()
    await settle()
    expect((await state()).installState.phase).toBe('waiting-elevation')
    expect(world.installs).toEqual([])

    world.needsElevation = false
    await host.onToolsChanged()
    await settle()
    expect((await state()).installState).toMatchObject({ providerId: 'dsh', requiresElevationConfirmation: false })
    expect(world.installs.map(({ id }) => id)).toEqual(['dsh'])
    await finishInstall()
    expect(world.paid).toHaveLength(1)
  })

  it('takes back the missing permission without installing against a refusal once none is needed', async () => {
    const { world, host, service, state } = createWorld()
    world.needsElevation = true
    await state()
    await settle()
    await service.retryDefaultToolInstall({ elevationConfirmed: true })
    await settle()
    world.installs[0].done.reject(new Error('已取消管理员授权'))
    await settle()
    expect((await state()).installState).toMatchObject({ phase: 'failed', failureKind: 'elevation-declined' })

    world.needsElevation = false
    await host.onToolsChanged()
    await settle()
    const { installState, defaultTool } = await state()
    expect(installState).toMatchObject({ phase: 'idle', failureKind: null })
    expect(defaultTool.showInstallAction).toBe(true)
    expect(world.installs).toHaveLength(1)
  })

  it('stops before downloading when the disk is too full and shows no path', async () => {
    const observe = vi.fn()
    const { world, state } = createWorld({
      onInstallFailure: createInstallFailureObserver(observe),
      readInstallDiskSpace: async () => ({ availableBytes: gib / 4, totalBytes: 10 * gib, measuredPath: 'C:\\Users\\someone', deviceId: 1 }),
    })
    await state()
    await settle()
    const { installState } = await state()
    expect(installState).toMatchObject({ phase: 'failed', failureKind: 'disk-space', diskSpace: { requiredBytes: gib, availableBytes: gib / 4, volumeLabel: 'C 盘' } })
    expect(installState).toHaveProperty('problemCode', 'P01-ds-ck-disk')
    expect(JSON.stringify(installState)).not.toContain('someone')
    expect(world.installs).toEqual([])
    expect(observe.mock.calls).toEqual([[{
      kind: 'install', target: 'deepseek', category: 'machine', detail: { step: 'check', reason: 'disk-full' },
    }]])
  })

  it('does not treat a required restart as a failed installation', async () => {
    const observe = vi.fn()
    const { world, state } = createWorld({ onInstallFailure: createInstallFailureObserver(observe) })
    await state()
    world.installs[0].done.reject(new Error('请重启电脑后再安装 DeepSeek Harness'))
    await settle()
    expect((await state()).installState.phase).toBe('needs-restart')
    expect(observe).not.toHaveBeenCalled()
  })

  it('never downloads for a returning customer who already has a tool', async () => {
    const { world, state } = createWorld()
    world.profile = { customerKind: 'returning', explicitDefaultProviderId: null, lastUsedProviderId: 'codex' }
    world.availability.codex = 'ready'
    expect((await state()).defaultTool).toMatchObject({ effectiveProviderId: 'codex', autoInstallAllowed: false })
    await settle()
    expect(world.installs).toEqual([])
  })

  it('only checks an unconfirmed message again under the same id and never offers to edit it', async () => {
    const requests: Array<{ id: string; conversationId: string | null }> = []
    const { service, state, finishInstall, enqueue } = createWorld({
      dispatch: async (request) => {
        requests.push({ id: request.clientRequestId, conversationId: request.conversationId })
        return { ok: false, code: 'DISPATCH_UNCONFIRMED', customerMessage: '未能确认', actionHint: 'none', conversationId: 'chat-1' }
      },
    })
    await state()
    const pendingSendId = await enqueue()
    await finishInstall()
    expect(requests).toHaveLength(1)
    expect((await state()).pendingSend).toMatchObject({ canEdit: false, canRetryDispatch: true, dispatchedConversationId: 'chat-1' })
    expect(await service.beginEditPendingSend({ pendingSendId })).toMatchObject({ ok: false, error: { code: 'PENDING_SEND_INVALID_STATE' } })
    await service.retryDispatchPendingSend({ pendingSendId })
    expect(requests[1]).toEqual({ id: requests[0].id, conversationId: 'chat-1' })
    const withdrawn = await service.withdrawPendingSend({ pendingSendId })
    expect(withdrawn).toMatchObject({ ok: true, data: { snapshot: { customerMessage: '内容已退回输入框。上一条可能已经发出，请先查看对话。' } } })
  })

  it('stays unconfirmed under one id whatever goes wrong while checking, until the chat accepts it', async () => {
    const ids: string[] = []
    const answers: Array<FirstRunDispatchOutcome | Error> = [
      { ok: false, code: 'DISPATCH_UNCONFIRMED', customerMessage: '未能确认', actionHint: 'none', conversationId: 'chat-1' },
      { ok: false, code: 'TOOL_NOT_CONFIGURED', customerMessage: '密钥没写好', actionHint: 'configure-tool', conversationId: 'chat-1' },
      new Error('broken'),
      { ok: false, code: 'NETWORK_ERROR', customerMessage: '网络中断', actionHint: 'retry', conversationId: 'chat-1' },
      { ok: false, code: 'ACCOUNT_SWITCHED', customerMessage: '账号已切换', actionHint: 'none', conversationId: 'chat-1' },
      { ok: true, conversationId: 'chat-1', turnId: 'turn-1' },
    ]
    const { world, host, service, state, finishInstall, enqueue } = createWorld({
      dispatch: async (request) => {
        ids.push(request.clientRequestId)
        const answer = answers[ids.length - 1]
        if (answer instanceof Error) throw answer
        // 核对到一半换账号没换成：登录的代次变了，人没变。
        if (!answer.ok && answer.code === 'ACCOUNT_SWITCHED') world.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
        return answer
      },
    })
    await state()
    const pendingSendId = await enqueue()
    await finishInstall()
    for (let round = 0; round < 4; round += 1) {
      await service.retryDispatchPendingSend({ pendingSendId })
      host.onAccountChanged({ userChanged: false })
      await settle()
      const { pendingSend } = await state()
      expect(pendingSend).toMatchObject({ phase: 'dispatch-failed', failureCode: 'DISPATCH_UNCONFIRMED', canEdit: false, canRetryDispatch: true })
      expect(await service.beginEditPendingSend({ pendingSendId })).toMatchObject({ ok: false })
    }
    await service.retryDispatchPendingSend({ pendingSendId })
    expect((await state()).pendingSend.phase).toBe('dispatched')
    expect(ids).toHaveLength(6)
    expect(new Set(ids).size).toBe(1)
  })

  it('takes a new request id after an edited message that was certainly not sent', async () => {
    const { world, service, state, finishInstall, enqueue } = createWorld()
    world.balance = 0
    await state()
    const pendingSendId = await enqueue()
    await finishInstall()
    await service.beginEditPendingSend({ pendingSendId })
    await service.commitEditPendingSend({ pendingSendId, text: '换一句' })
    expect(world.attempts).toHaveLength(2)
    expect(world.attempts[1]).not.toBe(world.attempts[0])
    expect(world.conversations).toBe(1)
  })

  it('rejects malformed input without changing anything', async () => {
    const { service, state } = createWorld()
    await state()
    const hostile = [
      null, { text: 3 }, { text: 'x', attachmentIds: ['../../secret'] }, { text: 'x', folderId: 'C:\\Users' },
      { text: 'x', permissionMode: 'root' }, { text: 'x', billingSourceKind: 'free' }, { text: 'x', attachmentIds: new Array(3) }, { text: '  ' },
    ]
    for (const input of hostile) {
      expect(await service.enqueuePendingSend(input as unknown as FirstRunEnqueuePendingSendInput), JSON.stringify(input)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
    expect((await state()).pendingSend.phase).toBe('none')
  })

  it('retries loading after the tool list could not be read', async () => {
    const listProviders = vi.fn<FirstRunServiceOptions['listProviders']>()
      .mockRejectedValueOnce(new Error('net::ERR_FAILED https://example.invalid'))
      .mockResolvedValue([])
    const { service } = createWorld({ listProviders })
    const first = await service.getState()
    expect(first).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', retryable: true } })
    expect(JSON.stringify(first)).not.toContain('example')
    expect(await service.getState()).toMatchObject({ ok: true, data: { defaultTool: { effectiveProviderId: null } } })
  })

  function createUnsent(left: { id: string; text: string }[] = []) {
    const kept = new Map(left.map(({ id, text }) => [id, { text, skillIds: [], folderId: null }] as [string, { text: string; skillIds: readonly string[]; folderId: string | null }]))
    return {
      kept,
      texts: () => [...kept.values()].map(({ text }) => text),
      store: {
        read: vi.fn(async () => [...kept].map(([id, draft]) => ({ id, ...draft }))),
        keep: vi.fn(async (_owner: unknown, id: string, draft: { text: string; skillIds: readonly string[]; folderId: string | null }) => { kept.set(id, draft) }),
        drop: vi.fn(async (_owner: unknown, id: string) => { kept.delete(id); return true }),
        isKept: (_owner: unknown, id: string) => kept.has(id),
        flush: async () => undefined,
      },
    }
  }

  it('keeps the stored copy in step with the message until it is sent', async () => {
    const unsent = createUnsent()
    const { world, host, service, state, finishInstall, enqueue } = createWorld({ unsent: unsent.store })
    await state()
    const pendingSendId = await enqueue()
    expect(unsent.texts()).toEqual([message.text])
    expect(host.pendingMessage()).toBeNull()
    await service.beginEditPendingSend({ pendingSendId })
    await service.commitEditPendingSend({ pendingSendId, text: '改好的一句' })
    expect(unsent.texts()).toEqual(['改好的一句'])
    world.balance = 0
    await finishInstall()
    expect((await state()).pendingSend.phase).toBe('dispatch-failed')
    expect(unsent.texts()).toEqual(['改好的一句'])
    world.balance = 10
    await service.retryDispatchPendingSend({ pendingSendId })
    expect(world.paid).toHaveLength(1)
    expect(unsent.texts()).toEqual([])
  })

  it('gives the message back to the same customer after signing out, and to nobody else', async () => {
    const unsent = createUnsent()
    const { world, state, enqueue, switchAccount } = createWorld({ unsent: unsent.store })
    await state()
    await enqueue()
    await switchAccount(null, true)
    await switchAccount({ siteId: 'xm', userId: 7, sessionRevision: 3 }, true)
    expect((await state()).pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true, draft: { text: message.text, folderId: 'folder-1' } })
    expect(unsent.store.read).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 7 }))
    expect(world.attempts).toEqual([])
  })

  it('forgets a returned message once the composer has it, also when the next one is already waiting', async () => {
    const unsent = createUnsent([{ id: 'a', text: '第一句' }, { id: 'b', text: '第二句' }])
    const { service, state, enqueue } = createWorld({ unsent: unsent.store })
    const { pendingSend } = await state()
    expect(pendingSend.draft?.text).toBe('第一句\n第二句')
    expect(unsent.texts()).toHaveLength(2)
    await enqueue({ ...message, text: '新的一句' })
    expect(unsent.texts()).toEqual(['新的一句'])
    expect(await service.withdrawPendingSend({ pendingSendId: pendingSend.pendingSendId! })).toMatchObject({ ok: false })
    expect(unsent.texts()).toEqual(['新的一句'])
  })

  it('does not offer a message again that may have been sent', async () => {
    const unsent = createUnsent()
    const { host, state, finishInstall, enqueue } = createWorld({
      unsent: unsent.store,
      dispatch: async ({ held }) => {
        await held?.release()
        return { ok: false, code: 'DISPATCH_UNCONFIRMED', customerMessage: '说不准', actionHint: 'none', conversationId: 'chat-1' }
      },
    })
    await state()
    await enqueue()
    await finishInstall()
    expect(unsent.texts()).toEqual([])
    expect(host.pendingMessage()).toBe('maybe-sent')
    expect((await state()).pendingSend).not.toHaveProperty('savedForReturn')
  })

  it('tells the page the wording is stored only once the copy really is on disk', async () => {
    const unsent = createUnsent()
    let finishWriting = () => undefined as void
    unsent.store.keep.mockImplementation(async (_owner, id, draft) => {
      await new Promise<void>((resolve) => { finishWriting = resolve })
      unsent.kept.set(id, draft)
    })
    unsent.store.isKept = (_owner, id) => unsent.kept.get(id)?.text === current
    let current = message.text
    const { world, service, state, finishInstall, enqueue } = createWorld({ unsent: unsent.store })
    await state()
    const pendingSendId = await enqueue()
    const told = () => world.events.flatMap((event) => event.type === 'pending-send-changed' ? [event.pendingSend.savedForReturn ?? false] : [])
    expect(told()).toEqual([false])
    finishWriting()
    await vi.waitFor(() => expect(told()).toEqual([false, true]))
    expect((await state()).pendingSend.savedForReturn).toBe(true)

    current = '改好的一句'
    await service.beginEditPendingSend({ pendingSendId })
    await service.commitEditPendingSend({ pendingSendId, text: current })
    expect((await state()).pendingSend).not.toHaveProperty('savedForReturn')
    finishWriting()
    await vi.waitFor(async () => expect((await state()).pendingSend.savedForReturn).toBe(true))

    // 明确被拒的照样留着原文；真发出去以后就没有这句话了。
    world.balance = 0
    await finishInstall()
    finishWriting()
    await vi.waitFor(async () => expect((await state()).pendingSend).toMatchObject({ phase: 'dispatch-failed', savedForReturn: true }))
    world.balance = 10
    await service.retryDispatchPendingSend({ pendingSendId })
    expect((await state()).pendingSend).not.toHaveProperty('savedForReturn')
  })

  it('still warns before leaving while the copy could not be written', async () => {
    const unsent = createUnsent()
    unsent.store.keep.mockImplementation(async () => undefined)
    const { host, state, enqueue } = createWorld({ unsent: unsent.store })
    await state()
    await enqueue()
    expect(host.pendingMessage()).toBe('unsent')
  })
})
