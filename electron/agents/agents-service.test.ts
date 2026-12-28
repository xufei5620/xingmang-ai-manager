import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { AccountToolSetup, ToolSetupState } from '../account-tool-setup-service'
import { createAccountWorkGate } from '../account-work-gate'
import type { ActiveProviderId } from '../catalog'
import { createInstallAccountCheck, type InstallAccountCheckDependencies } from '../install-account-gate'
import { handOffInstallCancellation, InstallCancellationRegistry, InstallCancelledError } from '../install-cancellation'
import { createIpcHandlerContext, type IpcHandlerContext } from '../ipc/handlers/context'
import { registerExternalClientHandlers } from '../ipc/handlers/external-clients'
import { registerToolHandlers } from '../ipc/handlers/tools'
import type { RendererMessageTarget } from '../system-service'
import { createToolInstallBoard } from '../tool-install-board'
import type { AgentsDomainEvent, AgentToolId } from '../ui-bridge/core/agents-contract'
import { createAgentsService, describeOwnKeyFailure, type ExpiredKeyChoice } from './agents-service'

vi.mock('electron', () => ({ clipboard: {}, shell: {} }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function cli(installed: boolean, extra: object = {}) {
  return { installed, version: installed ? '1.0.0' : null, installDirectory: installed ? '/opt/tools' : null, installSource: 'npm', updateAvailable: false, latestVersion: null, uninstall: { available: installed, reason: null, manualCommand: null }, ...extra }
}

type Handler = (args: readonly unknown[], target: RendererMessageTarget) => unknown

function createFixture(overrides: Record<string, Handler> = {}, window: RendererMessageTarget | null = { isDestroyed: () => false, send: vi.fn() }, extra: Partial<Parameters<typeof createAgentsService>[0]> = {}) {
  const installed = new Set<string>(['claude'])
  const cliInstalled = vi.fn(async (provider: ActiveProviderId) => installed.has(provider))
  const scan = vi.fn(async () => ({ clis: Object.fromEntries(['codex', 'claude', 'grok', 'gemini'].map((id) => [id, cli(installed.has(id))])), desktopApps: { codex: cli(false) } }) as never)
  let toolsChanged = () => {}
  const config = { workspace: '', providers: Object.fromEntries(['codex', 'claude', 'grok', 'gemini'].map((id) => [id, { hasApiKey: true, matchesRelay: true, configurationOwnership: 'account', model: 'model-a' }])) }
  const handlers: Record<string, Handler> = {
    'config:get': () => config,
    'external-clients:scan': () => [],
    'antigravity:inspect': () => ({ supported: true, cliInstalled: false, desktopInstalled: false, configured: false }),
    'cli:install': ([provider]) => { installed.add(String(provider)) },
    'cli:uninstall': ([provider]) => { installed.delete(String(provider)); return { outcome: 'uninstalled', previousVersion: '1.0.0' } },
    'cli:cancel-install': () => ({ cancelled: true, reason: null }),
    'workspace:choose': () => '/work/project',
    'cli:launch': () => ({}),
    'tools:inspect-running': () => ({ running: [], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }),
    ...overrides,
  }
  const run = vi.fn(async (channel: string, args: readonly unknown[], target: RendererMessageTarget) => {
    const handler = handlers[channel]
    if (!handler) throw new Error(`unexpected ${channel}`)
    return handler(args, target)
  })
  let revision = 1
  let userId = 7
  const events: AgentsDomainEvent[] = []
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const whenReady = vi.fn<AccountToolSetup['whenReady']>(async () => ({ status: 'ready' }))
  const retry = vi.fn<AccountToolSetup['retry']>(async () => undefined)
  const confirmReplacement = vi.fn<AccountToolSetup['confirmReplacement']>(async () => undefined)
  const setupStates: Record<ActiveProviderId, ToolSetupState> = { claude: { kind: 'ready' }, codex: { kind: 'ready' }, grok: { kind: 'ready' } }
  const confirmExpiredKey = vi.fn<(name: string) => Promise<ExpiredKeyChoice>>(async () => 'cancel')
  const assertInstallAccount = vi.fn<IpcHandlerContext['assertInstallAccount']>(async () => {})
  const installHarness = vi.fn()
  const service = createAgentsService({
    platform: 'win32',
    homeDirectory: '/home/x',
    operations: { run: run as never, assertInstallAccount },
    system: {
      scan, cliInstalled,
      subscribeToolsChanged(listener) { toolsChanged = listener; return () => { toolsChanged = () => {} } },
      officialProviders: () => [],
      harness: { inspect: async () => ({ installedVersion: null, nodeVersion: null, ready: false }), install: installHarness },
      toolSetup: { whenReady, retry, confirmReplacement, states: () => setupStates },
    },
    captureAccount() {
      const captured = revision
      return { lease: { siteId: 'xm', userId, sessionRevision: captured }, isCurrent: () => captured === revision }
    },
    beginAccountWork: vi.fn(),
    windowTarget: () => window,
    confirmExpiredKey,
    ...extra,
    openDirectory: vi.fn(async () => undefined),
    runtimeLog,
  })
  service.subscribe((event) => events.push(event))
  const statusOf = async (id: AgentToolId) => {
    const result = await service.getSnapshot()
    return result.ok ? result.data.tools.find((tool) => tool.id === id)?.status : undefined
  }
  const notices = () => events.flatMap((event) => (event.type === 'notice' ? [event.message] : []))
  async function ready() {
    await service.getSnapshot()
    await vi.waitFor(async () => expect(await statusOf('claude')).toMatchObject({ kind: 'installed' }))
    await vi.waitFor(() => expect(run.mock.calls.map(([channel]) => channel)).toContain('config:get'))
  }
  return { service, runtimeLog, run, events, notices, statusOf, ready, whenReady, retry, confirmReplacement, setupStates, confirmExpiredKey, assertInstallAccount, installHarness, installed, config, scan, cliInstalled, toolsChanged: () => toolsChanged(), switchUser() { revision += 1; userId += 1; service.accountChanged(true) } }
}

function createCheckedInstallFixture(reads: Pick<InstallAccountCheckDependencies, 'readBalance' | 'readSubscription'>) {
  const install = vi.fn()
  const installAccountCheck = createInstallAccountCheck({
    accountScope: () => 'xm:7', supportsSubscriptions: () => true, sessionSettled: async () => {}, ...reads,
  })
  const handlers: Record<string, Handler> = {
    'external-clients:scan': () => ['claudeDesktop', 'workbuddy'].map((tool) => ({ tool, installed: false })),
  }
  const ctx = createIpcHandlerContext({
    options: {
      installAccountCheck, runtimeLog: { log: vi.fn(), exception: vi.fn() },
      accountService: { getSessionState: vi.fn(), listUsableGroups: vi.fn(), getSubscriptionSelf: vi.fn(), listKeys: vi.fn() },
      systemService: { installCli: install, installCodexDesktop: install, installExternalClient: install },
    } as unknown as IpcHandlerContext['options'],
    startupGate: undefined, accountSessionReady: Promise.resolve(),
    registerTrustedHandler(channel, handler) {
      if (channel === 'cli:install' || channel === 'desktop:install-codex' || channel === 'external-clients:install') {
        handlers[channel] = (args, target) => handler({ sender: target } as Parameters<typeof handler>[0], ...args)
      }
    },
  })
  registerToolHandlers(ctx)
  registerExternalClientHandlers(ctx)
  const gate = createAccountWorkGate({ assertReady() {}, revision: () => 1 })
  const app = createFixture(handlers, undefined, { beginAccountWork: gate.queue })
  app.assertInstallAccount.mockImplementation(ctx.assertInstallAccount)
  app.installHarness.mockImplementation(install)
  onTestFinished(() => { app.service.dispose(); ctx.sensitiveClipboard.dispose() })
  return { ...app, install, installAccountCheck }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('agents service', () => {
  it('installs, waits for the key to be written, then says it is done', async () => {
    const key = deferred<{ status: 'ready' }>()
    const fixture = createFixture({
      'cli:install': (_args, target) => {
        target.send('cli:install-progress', { provider: 'codex', stage: 'download', percent: 30 })
        fixture.installed.add('codex')
      },
    })
    await fixture.ready()
    fixture.whenReady.mockReturnValue(key.promise)
    expect(await fixture.service.install({ toolIds: ['codex'] })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'running', step: 'configure', cancellable: false }))
    expect(fixture.events).toContainEqual(expect.objectContaining({ type: 'snapshot-changed', snapshot: expect.objectContaining({ tools: expect.arrayContaining([expect.objectContaining({ id: 'codex', status: expect.objectContaining({ step: 'download', percent: 30 }) })]) }) }))
    expect(fixture.service.activeCount()).toBe(1)
    expect(fixture.notices()).toEqual([])
    key.resolve({ status: 'ready' })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'installed' }))
    expect(fixture.notices()).toEqual(['Codex 已装好，可以开始对话'])
    expect(fixture.service.activeCount()).toBe(0)
  })

  it('notices DeepSeek being installed from the home page', async () => {
    let changed = () => {}
    let ready = false
    const inspect = vi.fn(async () => ({ installedVersion: ready ? '0.3.0' : null, nodeVersion: 'v24.22.3', ready }))
    const fixture = createFixture({}, undefined, {
      system: {
        scan: async () => ({ clis: {}, desktopApps: {} }) as never, officialProviders: () => [], harness: { inspect, install: vi.fn() },
        subscribeToolsChanged: (listener) => { changed = listener; return () => undefined },
      },
    })
    await fixture.service.getSnapshot()
    await vi.waitFor(async () => expect(await fixture.statusOf('deepseek')).toEqual({ kind: 'not-installed' }))
    ready = true
    changed()
    await vi.waitFor(async () => expect(await fixture.statusOf('deepseek')).toMatchObject({ kind: 'installed' }))
  })

  // 装完喊一声「工具变了」，写完账号配置又喊一声。慢的电脑上看一遍要好几秒，客户只该等装完那一遍。
  it.each(['install', 'update', 'uninstall'] as const)('shows how an %s ended after a single look at the computer', async (task) => {
    let version = task === 'install' ? null : '1.0.0'
    let changed = () => {}
    const looks: (() => void)[] = []
    let slow = false
    const change = (next: string | null) => { version = next; changed() }
    const fixture = createFixture({
      'cli:install': () => change('1.1.0'),
      'cli:uninstall': () => { change(null); return { outcome: 'uninstalled', previousVersion: '1.0.0' } },
    }, undefined, {
      system: {
        scan: async () => {
          const found = version
          if (slow) await new Promise<void>((resolve) => { looks.push(resolve) })
          return { clis: { claude: cli(found !== null, { version: found, updateAvailable: found === '1.0.0', latestVersion: '1.1.0' }) }, desktopApps: {} } as never
        },
        officialProviders: () => [],
        harness: { inspect: async () => ({ installedVersion: null, nodeVersion: null, ready: false }), install: vi.fn() },
        subscribeToolsChanged: (listener) => { changed = listener; return () => undefined },
        toolSetup: { whenReady: async () => { changed(); return { status: 'ready' } }, retry: vi.fn(), confirmReplacement: vi.fn(), states: () => fixture.setupStates },
      },
    })
    await fixture.service.getSnapshot()
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: task === 'install' ? 'not-installed' : 'installed' }))
    slow = true
    if (task === 'install') await fixture.service.install({ toolIds: ['claude'] })
    else await fixture.service[task]({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'running', task, cancellable: false }))
    await vi.waitFor(() => expect(looks).toHaveLength(1))
    looks[0]()
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject(task === 'uninstall' ? { kind: 'not-installed' } : { kind: 'installed', version: '1.1.0' }))
    for (const finish of looks) finish()
  })

  it.each(['claude', 'codex', 'grok', 'codex-desktop', 'claude-desktop', 'workbuddy'] as const)(
    'honours immediate cancellation during the account check for %s and keeps the next install independent',
    async (toolId) => {
      const checking = deferred<void>()
      const writing = deferred<void>()
      const registry = new InstallCancellationRegistry()
      const install = vi.fn(async () => {
        const handle = registry.begin(toolId)
        handle.seal('正在写入程序文件，无法取消。')
        try { await writing.promise } finally { handle.release() }
      })
      const cancel = vi.fn(() => registry.cancel(toolId))
      const operations: Record<string, Handler> = {
        'external-clients:scan': () => ['claudeDesktop', 'workbuddy'].map((tool) => ({ tool, installed: false })),
      }
      const registerTrustedHandler: IpcHandlerContext['registerTrustedHandler'] = (channel, handler) => {
        if (channel.includes('install') && !channel.includes('uninstall')) {
          operations[channel] = (args, target) => handler({ sender: target } as Parameters<typeof handler>[0], ...args)
        }
      }
      const ctx = {
        registerTrustedHandler, assertInstallAccount: () => checking.promise,
        options: { runtimeLog: { log: vi.fn(), exception: vi.fn() } },
        service: {
          installCli: install, installCodexDesktop: install, installExternalClient: install,
          cancelCliInstall: cancel, cancelCodexDesktopInstall: cancel, cancelExternalClientInstall: cancel,
        },
      } as unknown as IpcHandlerContext
      registerToolHandlers(ctx)
      registerExternalClientHandlers(ctx)
      const app = createFixture(operations)
      app.installed.delete('claude')
      await app.service.getSnapshot()
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toMatchObject({ kind: 'not-installed' }))
      try {
        expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
        const result = await app.service.cancelInstall({ toolId })
        expect(app.service.activeCount()).toBe(0)
        expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
        checking.resolve()
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(install).not.toHaveBeenCalled()
        expect(cancel).not.toHaveBeenCalled()
        expect(result).toMatchObject({ ok: true })
        expect(await app.statusOf(toolId)).toMatchObject({ kind: 'not-installed' })
        expect(app.whenReady).not.toHaveBeenCalled()
        expect(app.notices()).toEqual([])

        await app.service.install({ toolIds: [toolId] })
        await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1))
        expect(await app.service.cancelInstall({ toolId })).toMatchObject({
          ok: false, error: { code: 'NOT_CANCELLABLE', customerMessage: '正在写入程序文件，无法取消。' },
        })
      } finally {
        checking.resolve()
        writing.resolve()
        await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
      }
    },
  )

  it.each(['claude', 'codex', 'grok', 'codex-desktop', 'claude-desktop', 'workbuddy', 'deepseek'] as const)(
    'checks the balance again for %s when the cancelled refusal arrives during the retry',
    async (toolId) => {
      const old = deferred<number>()
      const fresh = deferred<number>()
      const readBalance = vi.fn(async () => ({ quota: await fresh.promise, quotaPerUnit: 500_000 }))
        .mockImplementationOnce(async () => ({ quota: await old.promise, quotaPerUnit: 500_000 }))
      const app = createCheckedInstallFixture({ readBalance, readSubscription: async () => ({ billingPreference: null, activeSubscriptions: [] }) })
      app.installed.delete('claude')
      await app.service.getSnapshot()
      await vi.waitFor(async () => expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' }))
      expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(readBalance).toHaveBeenCalledTimes(1))
      expect(await app.service.cancelInstall({ toolId })).toMatchObject({ ok: true })
      expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
      old.resolve(0)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(app.install).not.toHaveBeenCalled()
      expect(app.service.activeCount()).toBe(1)
      fresh.resolve(1)
      await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
      expect(readBalance).toHaveBeenCalledTimes(2)
      expect(app.install).toHaveBeenCalledTimes(1)
      expect(await app.statusOf(toolId)).not.toMatchObject({ kind: 'failed' })
    },
  )

  it('keeps a shared subscription check for the other tool without reusing its late approval for a retry', async () => {
    const old = deferred<void>()
    const readBalance = vi.fn(async () => ({ quota: 0, quotaPerUnit: 500_000 }))
    const readSubscription = vi.fn<InstallAccountCheckDependencies['readSubscription']>(async () => ({ billingPreference: null, activeSubscriptions: [] }))
      .mockImplementationOnce(async () => {
        await old.promise
        return { billingPreference: null, activeSubscriptions: [{
          id: 1, planId: 3, status: 'active', source: 'order', startedAt: '2026-01-01T00:00:00Z',
          endsAt: '2099-01-01T00:00:00Z', amountTotal: 500_000, amountUsed: 0, nextResetAt: null,
        }] }
      })
    const app = createCheckedInstallFixture({ readBalance, readSubscription })
    await app.ready()
    await app.service.install({ toolIds: ['grok', 'codex'] })
    await vi.waitFor(() => expect(readSubscription).toHaveBeenCalledTimes(1))
    expect(await app.service.cancelInstall({ toolId: 'codex' })).toMatchObject({ ok: true })
    await app.service.install({ toolIds: ['codex'] })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const retried = await app.statusOf('codex')
    expect(app.install).not.toHaveBeenCalled()
    old.resolve()
    await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
    expect(retried).toMatchObject({ kind: 'failed', title: '余额不足' })
    expect(await app.statusOf('codex')).toEqual(retried)
    expect(app.install).toHaveBeenCalledTimes(1)
    expect(app.install.mock.calls[0][0]).toBe('grok')
    expect(readBalance).toHaveBeenCalledTimes(2)
    expect(readSubscription).toHaveBeenCalledTimes(2)
    expect(await app.installAccountCheck.allowsBucketObjects()).toBe(false)
  })

  describe.each(['codex', 'deepseek'] as const)('cancelling the account check for %s', (toolId) => {
    async function startCheck() {
      const first = deferred<void>()
      const next = deferred<void>()
      const install = vi.fn()
      const onInstallFinished = vi.fn()
      const gate = createAccountWorkGate({ assertReady() {}, revision: () => 1 })
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-install-check-')))
      const installs = createToolInstallBoard({ filePath: path.join(root, 'unfinished.json') })
      const app = createFixture({
        'cli:install': async (_args, target) => {
          await app.assertInstallAccount(toolId)
          handOffInstallCancellation(target)
          install()
          app.installed.add(toolId)
        },
      }, undefined, { installs, onInstallFinished, beginAccountWork: gate.queue })
      onTestFinished(async () => {
        app.service.dispose()
        await installs.whenSaved()
        await fs.promises.rm(root, { recursive: true, force: true })
      })
      app.installHarness.mockImplementation(install)
      app.assertInstallAccount.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
      await app.ready()
      expect(await app.service.install({ toolIds: [toolId] })).toMatchObject({ ok: true })
      expect(app.assertInstallAccount).toHaveBeenCalledTimes(1)
      expect(installs.current(toolId)).toMatchObject({ page: 'agents', cancellable: true })
      expect(await app.service.cancelInstall({ toolId })).toMatchObject({ ok: true })
      return { ...app, first, next, install, onInstallFinished, installs }
    }

    it('releases the card and the shared install even when the check never answers', async () => {
      const app = await startCheck()
      expect(app.service.activeCount()).toBe(0)
      expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
      expect(app.installs.current(toolId)).toBeNull()
      expect(app.installs.failure(toolId)).toBeNull()
      expect(app.install).not.toHaveBeenCalled()
      expect(app.onInstallFinished).not.toHaveBeenCalled()
    })

    it('ignores an approval one second after cancellation', async () => {
      const app = await startCheck()
      vi.useFakeTimers()
      setTimeout(() => app.first.resolve(), 1000)
      await vi.advanceTimersByTimeAsync(999)
      expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
      await vi.advanceTimersByTimeAsync(1)
      expect(app.install).not.toHaveBeenCalled()
      expect(app.whenReady).not.toHaveBeenCalled()
      expect(app.notices()).toEqual([])
      expect(app.onInstallFinished).not.toHaveBeenCalled()
      expect(await app.statusOf(toolId)).toEqual({ kind: 'not-installed' })
    })

    it('lets a new install start immediately and ignores the first answer while the second check is pending', async () => {
      const app = await startCheck()
      await app.service.install({ toolIds: [toolId] })
      expect(app.assertInstallAccount).toHaveBeenCalledTimes(2)
      app.first.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(app.service.activeCount()).toBe(1)
      expect(app.installs.current(toolId)).toMatchObject({ page: 'agents', cancellable: true })
      expect(app.install).not.toHaveBeenCalled()
      expect(app.notices()).toEqual([])
      app.next.resolve()
      await vi.waitFor(() => expect(app.service.activeCount()).toBe(0))
      expect(app.install).toHaveBeenCalledTimes(1)
      expect(app.onInstallFinished).toHaveBeenCalledTimes(1)
      expect(app.onInstallFinished).toHaveBeenCalledWith(expect.objectContaining({ succeeded: true }))
    })
  })

  it('installs only what is missing, and never starts the same tool twice', async () => {
    const gate = deferred<void>()
    const fixture = createFixture({ 'cli:install': () => gate.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex', 'claude'] })
    await fixture.service.install({ toolIds: ['codex'] })
    const installs = fixture.run.mock.calls.filter(([channel]) => channel === 'cli:install')
    expect(installs.map(([, args]) => args)).toEqual([['codex']])
    expect(await fixture.service.uninstall({ toolId: 'codex' })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    gate.resolve()
  })

  it('starts a failed reinstall again on retry although the old copy is still there', async () => {
    let fails = true
    const fixture = createFixture({ 'cli:install': () => { if (fails) throw new Error('网络断开') } })
    await fixture.ready()
    expect(await fixture.service.install({ toolIds: ['claude'] })).toMatchObject({ ok: false })
    await fixture.service.reinstall({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'failed', task: 'install', installed: true }))
    fails = false
    expect(await fixture.service.install({ toolIds: ['claude'] })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' }))
    expect(fixture.notices()).toEqual(['Claude Code 已装好，可以开始对话'])
  })

  it('keeps the reason on the card when an install fails, and drops it after a cancel', async () => {
    let failure: Error = new Error('C 盘空间不足，只剩 640 MB，请先清理 C 盘再试')
    const fixture = createFixture({ 'cli:install': () => { throw failure } })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex'] })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'failed', task: 'install', reason: 'disk-space' }))
    // 客户把日志发给客服，得查得出是什么原因。
    expect(fixture.runtimeLog.log).toHaveBeenCalledWith('warn', 'maintenance', 'agents.task.stopped', expect.any(String), { tool: 'codex', task: 'install', error: failure })
    fixture.runtimeLog.log.mockClear()
    failure = new InstallCancelledError()
    await fixture.service.install({ toolIds: ['codex'] })
    await vi.waitFor(async () => expect(await fixture.statusOf('codex')).toEqual({ kind: 'not-installed' }))
    expect(fixture.runtimeLog.log).toHaveBeenCalledWith('info', 'maintenance', 'agents.task.stopped', expect.any(String), { tool: 'codex', task: 'install' })
  })

  it('reports how an install or an update ended, but not one the customer cancelled', async () => {
    const onInstallFinished = vi.fn()
    let failure: Error | null = null
    const fixture = createFixture({ 'cli:install': () => { if (failure) throw failure; fixture.installed.add('codex') } }, undefined, { onInstallFinished })
    await fixture.ready()
    const install = async () => {
      await fixture.service.install({ toolIds: ['codex'] })
      await vi.waitFor(() => expect(fixture.service.activeCount()).toBe(0))
    }
    failure = new InstallCancelledError()
    await install()
    expect(onInstallFinished).not.toHaveBeenCalled()
    failure = new Error('网络中断')
    await install()
    failure = null
    await install()
    expect(onInstallFinished.mock.calls).toEqual([
      [{ name: 'Codex', task: 'install', succeeded: false }], [{ name: 'Codex', task: 'install', succeeded: true }],
    ])
  })

  it('opens a tool in the remembered project, and stays silent when the customer backs out', async () => {
    const fixture = createFixture()
    await fixture.ready()
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已打开 Claude Code']))
    expect(fixture.run).toHaveBeenCalledWith('cli:launch', ['claude', '/work/project', 'new'], expect.anything())
    const declined = createFixture({ 'cli:launch': () => ({ declined: true }) })
    await declined.ready()
    await declined.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(declined.run).toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything()))
    await Promise.resolve()
    expect(declined.notices()).toEqual([])
    const noWindow = createFixture({}, null)
    await noWindow.ready()
    expect(await noWindow.service.launch({ toolId: 'claude' })).toMatchObject({ ok: false })
  })

  it('opens nothing once the account changed while the key or the folder was still being settled', async () => {
    const waiting = createFixture()
    await waiting.ready()
    const key = deferred<{ status: 'ready' }>()
    waiting.whenReady.mockReturnValueOnce(key.promise)
    await waiting.service.launch({ toolId: 'claude' })
    waiting.switchUser()
    key.resolve({ status: 'ready' })
    await vi.waitFor(() => expect(waiting.notices()).toEqual([expect.stringContaining('账号已更换，请重新打开')]))
    expect(waiting.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())

    const folder = deferred<string>()
    const choosing = createFixture({ 'workspace:choose': () => folder.promise })
    await choosing.ready()
    await choosing.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(choosing.run).toHaveBeenCalledWith('workspace:choose', expect.anything(), expect.anything()))
    choosing.switchUser()
    folder.resolve('/work/other')
    await vi.waitFor(() => expect(choosing.notices()).toEqual([expect.stringContaining('账号已更换，请重新打开')]))
    expect(choosing.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())
  })

  it('does not open a desktop app for the next account when the switch comes while the settings are being read again', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.whenReady.mockResolvedValueOnce({ status: 'needs-attention', reason: '文件被占用，请重试。', action: 'retry' })
    const reading = deferred<unknown>()
    fixture.retry.mockImplementationOnce(async () => { fixture.run.mockImplementationOnce(() => reading.promise as never) })
    const reads = fixture.run.mock.calls.length
    await fixture.service.launch({ toolId: 'codex-desktop' })
    await vi.waitFor(() => expect(fixture.run.mock.calls.length).toBeGreaterThan(reads))
    expect(fixture.run.mock.calls.at(-1)?.[0]).toBe('config:get')
    fixture.switchUser()
    reading.resolve(fixture.config)
    await vi.waitFor(() => expect(fixture.notices()).toEqual([expect.stringContaining('账号已更换，请重新打开')]))
    expect(fixture.run).not.toHaveBeenCalledWith('desktop:launch-codex', expect.anything(), expect.anything())
  })

  it('connects the account again on open when the last attempt failed, then opens the tool', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.config.providers.claude.hasApiKey = false
    fixture.whenReady.mockResolvedValueOnce({ status: 'needs-attention', reason: '文件被占用，请重试。', action: 'retry' })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已打开 Claude Code']))
    expect(fixture.retry).toHaveBeenCalledWith('claude')
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '文件被占用，请重试。', action: 'retry' })
    fixture.run.mockClear()
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toHaveLength(2))
    expect(fixture.notices()[1]).toContain('文件被占用')
    expect(fixture.run).not.toHaveBeenCalledWith('cli:launch', expect.anything(), expect.anything())
  })

  it('replaces an expired key only when the customer says so on open', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '原密钥已到期。', action: 'confirm-key' })
    const launches = () => fixture.run.mock.calls.filter(([channel]) => channel === 'cli:launch').length
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(launches()).toBe(0)
    expect(fixture.confirmReplacement).not.toHaveBeenCalled()

    fixture.confirmExpiredKey.mockResolvedValue('replace')
    fixture.confirmReplacement.mockImplementationOnce(async () => { fixture.whenReady.mockResolvedValueOnce({ status: 'ready' }) })
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(launches()).toBe(1))
    expect(fixture.confirmReplacement).toHaveBeenCalledWith('claude')

    fixture.confirmExpiredKey.mockClear().mockResolvedValue('keep')
    for (const count of [2, 3]) {
      await vi.waitFor(async () => {
        await fixture.service.launch({ toolId: 'claude' })
        expect(launches()).toBe(count)
      })
    }
    expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(1)
    expect(fixture.confirmReplacement).toHaveBeenCalledTimes(1)
  })

  it.each(['missing-key', 'launch-failed', 'declined', 'no-folder', 'desktop'])(
    'offers to replace the expired key again after an unsuccessful direct open (%s)',
    async problem => {
      const toolId = problem === 'desktop' ? 'codex-desktop' : 'claude'
      const provider = problem === 'desktop' ? 'codex' : 'claude'
      let first = true
      const launch = vi.fn(() => {
        if (first && (problem === 'launch-failed' || problem === 'desktop')) throw new Error('未能打开工具。')
        return { declined: first && problem === 'declined' }
      })
      const fixture = createFixture({
        'workspace:choose': () => first && problem === 'no-folder' ? null : '/work/project',
        'cli:launch': launch,
        'desktop:launch-codex': launch,
      })
      await fixture.ready()
      if (problem === 'missing-key') fixture.config.providers.claude.hasApiKey = false
      fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '原密钥已到期。', action: 'confirm-key' })
      fixture.confirmExpiredKey.mockResolvedValueOnce('keep').mockResolvedValueOnce('replace')
      fixture.confirmReplacement.mockImplementationOnce(async () => { fixture.whenReady.mockResolvedValueOnce({ status: 'ready' }) })
      await fixture.service.launch({ toolId })
      // launch accepts immediately. Drain the mocked picker and launch before the next click.
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(1)
      expect(fixture.confirmReplacement).not.toHaveBeenCalled()
      first = false
      await fixture.service.launch({ toolId })
      await vi.waitFor(() => expect(fixture.notices()).toHaveLength(problem === 'declined' || problem === 'no-folder' ? 1 : 2))
      expect(fixture.confirmExpiredKey).toHaveBeenCalledTimes(2)
      expect(fixture.confirmReplacement).toHaveBeenCalledWith(provider)
      expect(fixture.notices().at(-1)).toContain('已打开')
    },
  )

  it('leaves an expired key alone when the account changed while the customer was being asked', async () => {
    const fixture = createFixture()
    await fixture.ready()
    const answer = deferred<ExpiredKeyChoice>()
    fixture.whenReady.mockResolvedValue({ status: 'needs-attention', reason: '原密钥已到期。', action: 'confirm-key' })
    fixture.confirmExpiredKey.mockReturnValueOnce(answer.promise)
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.confirmExpiredKey).toHaveBeenCalled())
    fixture.switchUser()
    answer.resolve('replace')
    await vi.waitFor(() => expect(fixture.notices()).toEqual([expect.stringContaining('账号已更换')]))
    expect(fixture.confirmReplacement).not.toHaveBeenCalled()
  })

  it('connects what is still missing when the customer checks again', async () => {
    const fixture = createFixture()
    await fixture.ready()
    fixture.installed.add('grok')
    fixture.setupStates.claude = { kind: 'needs-attention', reason: '文件被占用', action: 'retry' }
    fixture.setupStates.codex = { kind: 'not-installed' }
    fixture.setupStates.grok = { kind: 'not-installed' }
    await fixture.service.recheck()
    await vi.waitFor(() => expect(fixture.retry.mock.calls.flat().sort()).toEqual(['claude', 'grok']))
  })

  it('asks once before installing command line tools with administrator rights, and installs nothing when refused', async () => {
    const answers = [false, true]
    const confirmElevatedInstall = vi.fn(async () => answers.shift() ?? false)
    const fixture = createFixture({}, undefined, { confirmElevatedInstall })
    await fixture.ready()
    const installs = () => fixture.run.mock.calls.filter(([channel]) => channel === 'cli:install').map(([, args]) => args[0])
    await fixture.service.install({ toolIds: ['codex'] })
    await fixture.service.install({ toolIds: ['codex'] })
    expect(confirmElevatedInstall).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(installs()).toEqual([])
    await fixture.service.install({ toolIds: ['codex'] })
    await vi.waitFor(() => expect(installs()).toEqual(['codex']))
    await fixture.service.install({ toolIds: ['grok'] })
    await vi.waitFor(() => expect(installs()).toEqual(['codex', 'grok']))
    expect(confirmElevatedInstall).toHaveBeenCalledTimes(2)
  })

  it('installs a desktop app without waiting for the administrator question', async () => {
    const answer = deferred<boolean>()
    const fixture = createFixture({ 'desktop:install-codex': () => undefined }, undefined, { confirmElevatedInstall: () => answer.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex', 'codex-desktop'] })
    await vi.waitFor(() => expect(fixture.run.mock.calls.map(([channel]) => channel)).toContain('desktop:install-codex'))
    answer.resolve(false)
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(fixture.run.mock.calls.map(([channel]) => channel)).not.toContain('cli:install')
  })

  it('says so when an opened tool may still spend another account, and changes nothing by itself', async () => {
    const fixture = createFixture()
    fixture.config.providers.claude = { ...fixture.config.providers.claude, configurationOwnership: 'unknown' }
    await fixture.ready()
    await fixture.service.launch({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已打开 Claude Code。该工具可能未使用当前账号，请在「…」（管理）中确认「账号来源」']))
    expect(fixture.run.mock.calls.map(([channel]) => channel)).not.toContain('config:switch-account-source')
  })

  it('switches the account source through the one path that backs up and rolls back', async () => {
    const fixture = createFixture({
      'config:switch-account-source': () => ({ message: '已切换到官方账号', runningTools: { running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false } }),
    })
    await fixture.ready()
    await vi.waitFor(async () => expect(await fixture.service.setSource({ toolId: 'claude', source: 'account' })).toMatchObject({ ok: true }))
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'config:switch-account-source')).toBe(false)
    expect(await fixture.service.setSource({ toolId: 'claude', source: 'official' })).toMatchObject({ ok: true })
    expect(await fixture.service.setSource({ toolId: 'claude', source: 'official' })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['已切换到官方账号']))
    const result = await fixture.service.getSnapshot()
    expect(result.ok && result.data.tools.find(({ id }) => id === 'claude')?.needsRestart).toBe(true)
  })

  it('leaves a customer-owned key alone when asked to change the model', async () => {
    const fixture = createFixture()
    fixture.config.providers.claude.configurationOwnership = 'manual'
    await fixture.ready()
    expect(await fixture.service.setModel({ toolId: 'claude', modelId: 'x' })).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } })
    expect(await fixture.service.listModels({ toolId: 'claude' })).toEqual({ ok: true, data: [] })
    expect(fixture.run.mock.calls.some(([channel]) => String(channel).startsWith('account:') || String(channel).startsWith('models:'))).toBe(false)
  })

  it('changes only the model, keeping the key already in the config', async () => {
    const fixture = createFixture({ 'account:configure-managed-clis': () => ({ configured: ['claude'], failed: [] }) })
    await fixture.ready()
    await vi.waitFor(async () => expect(await fixture.service.setModel({ toolId: 'claude', modelId: 'claude-b' })).toMatchObject({ ok: true }))
    await vi.waitFor(() => expect(fixture.notices()).toEqual(['默认模型已更改']))
    expect(fixture.run).toHaveBeenCalledWith('account:configure-managed-clis', [{ providers: ['claude'], preferredModels: { claude: 'claude-b' }, keepKeys: ['claude'] }], expect.anything())
  })

  it('saves a customer key through the config writer and never says it back', async () => {
    const key = 'sk-customer-secret-value-0001'
    const saved: unknown[] = []
    const fixture = createFixture({
      'models:list': () => ['gpt-x', 'claude-a', 'claude-b'],
      'config:save': ([input]) => { saved.push(input); fixture.config.providers.claude = { ...fixture.config.providers.claude, configurationOwnership: 'manual' } },
      'tools:inspect-running': () => ({ running: ['claude'], unknown: [], codexDesktopRunning: false, canRestartCodexDesktop: false }),
    })
    fixture.config.providers.claude.model = 'claude-b'
    await fixture.ready()
    const outcome = await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: ` ${key}\u200b` })
    expect(outcome).toMatchObject({ ok: true })
    expect(saved).toEqual([{ provider: 'claude', apiKey: key, model: 'claude-b', mode: 'merge' }])
    const result = await fixture.service.getSnapshot()
    expect(result.ok && result.data.tools.find(({ id }) => id === 'claude')).toMatchObject({ source: 'customer-own-credential', modelId: null, needsRestart: true })
    expect(JSON.stringify([outcome, result, fixture.events, fixture.runtimeLog.log.mock.calls, fixture.runtimeLog.exception.mock.calls])).not.toContain(key)
  })

  it('writes nothing for a key that is empty, masked, unusable or refused, and keeps it out of the message and the log', async () => {
    const key = 'sk-customer-secret-value-0002'
    let answer: () => unknown = () => ['gpt-x']
    const fixture = createFixture({ 'models:list': () => answer() })
    await fixture.ready()
    const attempts = [
      await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: '\u200b \u200b' }),
      await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: 'sk-abcd**********wxyz' }),
      await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: key }),
    ]
    answer = () => { throw new Error(`模型查询失败，服务返回 401：无效的令牌 ${key}`) }
    attempts.push(await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: key }))
    for (const attempt of attempts) expect(attempt).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_NOT_SAVED' } })
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'config:save')).toBe(false)
    expect(fixture.runtimeLog.log).toHaveBeenCalledTimes(1)
    expect(JSON.stringify([attempts, fixture.events, fixture.runtimeLog.log.mock.calls, fixture.runtimeLog.exception.mock.calls])).not.toContain(key)
  })

  it('does not write a key checked for the previous account', async () => {
    const models = deferred<string[]>()
    const fixture = createFixture({ 'models:list': () => models.promise })
    await fixture.ready()
    const saving = fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: 'sk-customer-secret-value-0003' })
    expect(await fixture.service.saveOwnKey({ toolId: 'claude', ownApiKey: 'sk-customer-secret-value-0004' })).toMatchObject({ ok: false, error: { code: 'TOOL_BUSY' } })
    fixture.switchUser()
    models.resolve(['claude-a'])
    expect(await saving).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_NOT_SAVED' } })
    expect(fixture.run.mock.calls.some(([channel]) => channel === 'config:save')).toBe(false)
  })

  it('names the button that sets the account up again when Antigravity was installed without it', async () => {
    const fixture = createFixture({ 'antigravity:install': () => ({ configureError: '写入失败' }) })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['antigravity'] })
    await vi.waitFor(() => expect(JSON.stringify(fixture.events)).toContain('Antigravity 已安装，开始使用时会再次配置账号。'))
  })

  it('takes a customer key only for tools whose config it writes', async () => {
    const fixture = createFixture()
    await fixture.ready()
    for (const toolId of ['deepseek', 'claude-desktop', 'workbuddy', 'antigravity', 'antigravity-desktop'] as const) {
      expect(await fixture.service.saveOwnKey({ toolId, ownApiKey: 'sk-customer-secret-value-0005' }), toolId).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } })
    }
  })

  it('tells an empty balance, a used-up limit and a refused group apart from a dead key', () => {
    const describeProbe = (answer: string) => describeOwnKeyFailure(new Error(`模型查询失败，服务返回 ${answer}`), 'sk-customer-secret-value-0006')
    expect(describeProbe('403：用户额度不足, 剩余额度: 0')).toContain('余额不足')
    expect(describeProbe('403：token quota is not enough, token remain quota: 1')).toContain('请调高额度')
    expect(describeProbe('403：无权访问 vip 分组')).toContain('分组不可用')
    expect(describeProbe('401：无效的令牌')).toContain('API Key 无效')
    for (const answer of ['403：用户额度不足', '403：token quota is not enough', '403：无权访问 vip 分组', '403：别的原因', '500']) expect(describeProbe(answer)).not.toContain('无效')
  })

  it('never repeats the key in a failure message, whatever the failure says', () => {
    const words = fc.string({ maxLength: 40 })
    fc.assert(fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{16,60}$/), words, words, (key, before, after) => {
      for (const text of [`${before}${key}${after}`, `保存失败：${before}${key}${after}`, `模型查询失败，服务返回 401：${key}`]) {
        expect(describeOwnKeyFailure(new Error(text), key)).not.toContain(key)
      }
    }))
  })

  it('drops a config read for the previous account', async () => {
    const slow = deferred<unknown>()
    let reads = 0
    const fixture = createFixture({ 'config:get': () => { reads += 1; return reads === 1 ? slow.promise : { workspace: '', providers: {} } } })
    await fixture.service.getSnapshot()
    await vi.waitFor(() => expect(reads).toBe(1))
    fixture.switchUser()
    slow.resolve(fixture.config)
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' }))
    const result = await fixture.service.getSnapshot()
    expect(result.ok && result.data.tools.find(({ id }) => id === 'claude')?.source).toBeNull()
  })

  it('uninstalls the program, and says so when the customer has to finish it', async () => {
    const fixture = createFixture()
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' }))
    expect(fixture.notices()).toEqual(['Claude Code 已卸载'])
    const manual = createFixture({ 'cli:uninstall': () => ({ outcome: 'manual-required', previousVersion: null, error: 'EPERM', manualHelp: { reason: 'EPERM C:\\Users\\zhang', manualCommand: null } }) })
    await manual.ready()
    await manual.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(manual.notices()).toEqual(['Claude Code 未能自动卸载：请联系客服协助处理。']))
    for (const { service, cliInstalled } of [fixture, manual]) {
      service.foreground()
      expect(cliInstalled).not.toHaveBeenCalled()
    }
  })

  async function delegate() {
    vi.useFakeTimers()
    const fixture = createFixture({ 'cli:uninstall': () => ({ outcome: 'delegated', previousVersion: '1.0.0' }) })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.service.activeCount()).toBe(0)
    expect(fixture.cliInstalled).not.toHaveBeenCalled()
    fixture.run.mockClear()
    fixture.scan.mockClear()
    return fixture
  }

  it('pushes a delegated uninstall on return without scanning all tools or retrying setup', async () => {
    const fixture = await delegate()
    fixture.installed.delete('claude')
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(0)
    const latest = fixture.events.at(-1)
    expect(latest?.type === 'snapshot-changed' && latest.snapshot.tools.find(({ id }) => id === 'claude')?.status).toEqual({ kind: 'not-installed' })
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fixture.cliInstalled.mock.calls).toEqual([['claude']])
    expect(fixture.notices()).toEqual(['请在打开的窗口中完成卸载。返回星芒后会自动检查是否已卸载。'])
    expect(fixture.scan).not.toHaveBeenCalled()
    expect(fixture.run).not.toHaveBeenCalled()
    expect(fixture.retry).not.toHaveBeenCalled()
  })

  it('still confirms removal when the customer retries a delegated uninstall', async () => {
    let removed = false
    const fixture = createFixture({ 'cli:uninstall': () => removed ? { outcome: 'not-installed', previousVersion: null } : { outcome: 'delegated', previousVersion: '1.0.0' } })
    await fixture.ready()
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(() => expect(fixture.service.activeCount()).toBe(0))
    removed = true
    fixture.installed.delete('claude')
    await fixture.service.uninstall({ toolId: 'claude' })
    await vi.waitFor(async () => expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' }))
    expect(fixture.notices().at(-1)).toBe('Claude Code 已卸载')
    fixture.service.foreground()
    expect(fixture.cliInstalled).not.toHaveBeenCalled()
  })

  it('remembers an early return and rejects an older installed snapshot after a delegated uninstall', async () => {
    vi.useFakeTimers()
    const handoff = deferred<void>()
    const stale = deferred<void>()
    const fixture = createFixture({ 'cli:uninstall': async () => {
      await handoff.promise
      fixture.toolsChanged()
      return { outcome: 'delegated', previousVersion: '1.0.0' }
    } })
    await fixture.ready()
    fixture.scan.mockImplementationOnce(async () => {
      await stale.promise
      return { clis: { claude: cli(true), codex: cli(true) }, desktopApps: { codex: cli(false) } } as never
    })
    await fixture.service.uninstall({ toolId: 'claude' })
    fixture.service.foreground()
    expect(fixture.cliInstalled).not.toHaveBeenCalled()
    fixture.installed.delete('claude')
    handoff.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(fixture.cliInstalled.mock.calls).toEqual([['claude']])
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    stale.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    expect(await fixture.statusOf('codex')).toMatchObject({ kind: 'installed' })
  })

  it('retries a running delegated uninstall and a failed read without overlapping checks', async () => {
    const fixture = await delegate()
    const slow = deferred<boolean>()
    fixture.cliInstalled.mockReturnValueOnce(slow.promise).mockRejectedValueOnce(new Error('检测未完成'))
    fixture.service.foreground()
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.cliInstalled).toHaveBeenCalledTimes(1)
    slow.resolve(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.cliInstalled.mock.calls.length).toBeGreaterThan(1)
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
    fixture.installed.delete('claude')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await fixture.statusOf('claude')).toEqual({ kind: 'not-installed' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['switch', 'quit', 'dispose', 'timeout'])('drops an in-flight delegated uninstall check after %s', async (end) => {
    const fixture = await delegate()
    const slow = deferred<boolean>()
    fixture.cliInstalled.mockReturnValueOnce(slow.promise)
    fixture.service.foreground()
    if (end === 'switch') fixture.switchUser()
    if (end === 'quit') fixture.service.stopUninstallChecks()
    if (end === 'dispose') fixture.service.dispose()
    if (end === 'timeout') await vi.advanceTimersByTimeAsync(120_000)
    const before = fixture.events.length
    slow.resolve(false)
    await vi.advanceTimersByTimeAsync(0)
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.events).toHaveLength(before)
    expect(fixture.cliInstalled).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never extends a delegated uninstall beyond two minutes on repeated focus', async () => {
    const fixture = await delegate()
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(90_000)
    fixture.service.foreground()
    await vi.advanceTimersByTimeAsync(30_000)
    const count = fixture.cliInstalled.mock.calls.length
    expect(count).toBeGreaterThan(2)
    expect(vi.getTimerCount()).toBe(0)
    fixture.service.foreground()
    expect(fixture.cliInstalled).toHaveBeenCalledTimes(count)
    expect(await fixture.statusOf('claude')).toMatchObject({ kind: 'installed' })
  })

  it('goes quiet after dispose', async () => {
    const gate = deferred<void>()
    const fixture = createFixture({ 'cli:install': () => gate.promise })
    await fixture.ready()
    await fixture.service.install({ toolIds: ['codex'] })
    fixture.service.dispose()
    const before = fixture.events.length
    gate.resolve()
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    expect(fixture.events).toHaveLength(before)
  })
})
